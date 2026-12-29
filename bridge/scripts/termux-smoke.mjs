// Run inside Termux from a host-built checkout. No npm, network provider,
// existing pairing, user repository or system-wide configuration is needed.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { requestControl, runningStatus } from "../dist/desktop/control.js";
import { bridgeInvocation } from "../dist/desktop/process.js";
import { RunLedger } from "../dist/runtime/runs.js";
import { DeviceStore } from "../dist/server/auth.js";
import { setLogSilent } from "../dist/util/log.js";
import { termux } from "../dist/util/termux.js";

if (!termux) throw new Error("Run this smoke test in native Termux on Android");
const root = fs.mkdtempSync(path.join(os.homedir(), ".codeaw-smoke-"));
const home = path.join(root, ".codeaw"), file = path.join(home, "config.yaml");
const cwd = path.join(root, "projects"), host = "127.0.0.1";
const { executable, args } = bridgeInvocation();
const env = { HOME: root, CODEAW_HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
for (const key of ["PATH", "PREFIX", "TMPDIR", "LD_PRELOAD", "TERMUX__PREFIX", "LANG", "ANDROID_ROOT", "ANDROID_DATA"]) {
  if (process.env[key]) env[key] = process.env[key];
}
const cli = (...cmd) => execFileSync(executable, [...args, ...cmd], { env, cwd: root, stdio: "ignore", timeout: 15000 });
async function waitFor(test, label) {
  for (let i = 0; i < 200; i++) {
    const value = await test();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timeout: ${label}`);
}

// The provider only emits deterministic fixture operations, never caller input.
const steps = [];
let holding = false, calls = 0;
const provider = http.createServer((req, res) => {
  req.resume();
  if (req.url.endsWith("/models")) return res.end(JSON.stringify({ data: [{ id: "fixture" }] }));
  if (!req.url.endsWith("/responses")) return res.writeHead(404).end();
  calls++;
  const step = steps.shift();
  if (step?.hold) { holding = true; return; }
  const item = step ? { type: "function_call", call_id: crypto.randomUUID(), name: step.name,
    arguments: JSON.stringify(step.args) } : { type: "message", role: "assistant", content: [{ type: "output_text", text: "測試成功" }] };
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const send = event => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  if (!step) for (const delta of ["測試", "成功"]) send({ type: "response.output_text.delta", delta });
  send({ type: "response.output_item.done", output_index: 0, item });
  send({ type: "response.completed", response: { status: "completed", output: [item] } });
  res.end();
});

let child, origin, ws, device;
async function start() {
  child = spawn(executable, [...args, "start", "--headless", "--port", "0"], { env, cwd: root, stdio: "ignore" });
  const status = await waitFor(async () => {
    assert.equal(child.exitCode, null, "Bridge exited during startup");
    const s = await runningStatus(file);
    return s?.state === "running" && s;
  }, "Bridge start");
  assert.deepEqual(status.addresses, [`${host}:${status.port}`]);
  origin = `http://${host}:${status.port}`;
  assert.equal((await fetch(origin + "/api/health")).status, 200);
  cli("status");
}
async function stop() {
  ws?.terminate();
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  try { cli("stop"); } catch { child.kill("SIGKILL"); throw new Error("Bridge stop failed"); }
  assert.equal((await exited)[0], 0);
}
function pair(code) {
  return fetch(origin + "/api/pair", { method: "POST", redirect: "error",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, deviceName: "Termux smoke" }) });
}

// Match the native client's authenticated route discovery. Check the certificate
// before handing the socket to ws, so no bearer is sent to an unverified peer.
async function connect() {
  const nonce = crypto.randomBytes(32).toString("hex");
  const key = crypto.createHash("sha256").update(device.token).digest();
  const mac = data => crypto.createHmac("sha256", key).update(`codeaw.tls.v1:${data}`).digest("hex");
  const response = await fetch(origin + "/api/device/tls", { method: "POST", redirect: "error", headers: {
    "X-Codeaw-Id": device.deviceId, "X-Codeaw-Nonce": nonce, "X-Codeaw-Proof": mac(`client:${device.deviceId}:${nonce}`),
  } });
  if (response.status !== 200) throw new Error(`Discovery status ${response.status}`);
  const route = await response.json();
  assert.equal(route.bridgeId, device.bridge.bridgeId);
  assert.ok(route.mac === mac(`server:${device.deviceId}:${nonce}:${route.bridgeId}:${route.port}:${route.pin}`));
  const socket = tls.connect({ host, port: route.port, rejectUnauthorized: false });
  await once(socket, "secureConnect");
  if (crypto.createHash("sha256").update(socket.getPeerCertificate().raw).digest("hex") !== route.pin) {
    socket.destroy();
    throw new Error("Certificate mismatch");
  }
  const client = ws = new WebSocket(`wss://${host}:${route.port}/acp`, {
    createConnection: () => socket, headers: { Authorization: `Bearer ${device.token}` },
  });
  await once(client, "open");
  const pending = new Map();
  let next = 0;
  const messages = [], approvals = [];
  const send = data => client.send(JSON.stringify({ jsonrpc: "2.0", ...data }));
  client.once("close", () => {
    for (const done of pending.values()) done({ error: { code: "closed" } });
  });
  client.on("message", data => {
    const msg = JSON.parse(data.toString());
    if (msg.method === "session/request_permission") {
      const optionId = approvals.shift() ?? "reject_once";
      return send({ id: msg.id, result: { outcome: { outcome: "selected", optionId } } });
    }
    if (msg.method) return messages.push(msg);
    pending.get(msg.id)?.(msg);
  });
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++next;
    const timer = setTimeout(() => reject(new Error(`Timeout: ${method}`)), 25000);
    pending.set(id, msg => {
      clearTimeout(timer);
      pending.delete(id);
      if (msg.error) reject(new Error(`RPC failed: ${method} (${msg.error.code})`));
      else resolve(msg.result);
    });
    send({ id, method, params });
  });
  const meta = (await request("initialize", { protocolVersion: 1, clientCapabilities: {} }))._meta.codeaw;
  assert.equal(meta.bridgeId, route.bridgeId);
  assert.equal(meta.runActivity, true);
  assert.equal(meta.terminal, false);
  assert.equal(meta.remoteDesktop, false);
  assert.equal(meta.bridgeUpdate, undefined);
  return { request, messages, approvals, send };
}

try {
  console.log(`Termux ${process.arch}, Node ${process.version}, SQLite ${process.versions.sqlite}`);
  try { os.networkInterfaces(); console.log("Interface enumeration available"); }
  catch { console.log("Interface enumeration restricted"); }
  let ledger = new RunLedger(root);
  const session = { id: "fixture:session", agentId: "fixture", backendId: "session" };
  const run = ledger.create(session, "one", "interactive");
  assert.ok(run && ledger.start(run, "one"));
  setLogSilent(true); // The second writer must fail; suppress its expected warning.
  const contender = new RunLedger(root);
  setLogSilent(false);
  assert.equal(contender.available, false, "second writer should be excluded");
  contender.close();
  ledger.close();
  ledger = new RunLedger(root);
  assert.equal(ledger.events(session.id, run).events.at(-1).type, "run.interrupted");
  assert.equal(ledger.create(session, "one", "interactive"), run);
  assert.equal(ledger.list(session.id).runs.length, 1);
  ledger.shutdown();
  console.log("PASS SQLite locking, migrations and recovery");

  cli("init");
  assert.ok(fs.statSync(cwd).isDirectory());
  assert.equal(fs.statSync(file).mode & 0o077, 0);
  execFileSync("git", ["init", "-q"], { cwd, env, stdio: "ignore" });
  const fixture = fileURLToPath(new URL("../test/fixtures/acp-lifecycle.mjs", import.meta.url));
  // An older auto configuration must stay on loopback too.
  fs.writeFileSync(file, JSON.stringify({ listen: { hosts: "auto" }, workspaces: [cwd],
    agents: { fixture: { name: "Fixture", command: executable, args: [fixture], env: { ACP_FIXTURE_ROOT: root } } },
    companion: { enabled: true, dailyMemoryCalls: 0, briefing: { enabled: false }, checkins: { enabled: false } } }));
  provider.listen(0, host);
  await once(provider, "listening");
  await start();
  const pairing = await requestControl(file, { command: "pair" });
  assert.deepEqual(pairing.urls, [origin.replace("http:", "ws:") + "/acp"]);
  const expired = new DeviceStore(home).createPairingCode(Date.now() - 360000);
  assert.equal((await pair(expired)).status, 403);
  const accepted = await pair(pairing.code);
  assert.equal(accepted.status, 200);
  device = await accepted.json();
  assert.equal((await pair(pairing.code)).status, 403);
  const c = await connect();
  await assert.rejects(c.request("_codeaw/terminal/open", { cwd }), /RPC failed/);
  await assert.rejects(c.request("_codeaw/fs/list", { path: root }), /RPC failed/);
  await c.request("_codeaw/agents/restart", { agentId: "fixture" });
  console.log("PASS loopback, one-time pairing, TLS + ACP, workspace and PTY restrictions");

  await c.request("_codeaw/companion/configure", { settings: { provider: "custom", enabled: true, model: "fixture",
    baseUrl: `http://${host}:${provider.address().port}/v1`, apiKey: crypto.randomUUID(), mode: "ask" } });
  const { sessionId } = await c.request("session/new", { cwd, mcpServers: [], _meta: { codeaw: { agentId: "companion" } } });
  const turn = (name, args, approval = "allow_once") => {
    steps.push({ name, args });
    c.approvals.push(approval);
    return c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: `Test ${name}` }] });
  };
  await turn("shell", { command: "touch denied" }, "reject_once");
  assert.ok(!fs.existsSync(path.join(cwd, "denied")));
  await turn("shell", { command: "printf ok > approved" });
  assert.equal(fs.readFileSync(path.join(cwd, "approved"), "utf8"), "ok");
  await turn("write_file", { path: "notes.txt", content: "hello\n" });
  assert.equal(c.approvals.length, 0);
  const notes = path.join(cwd, "notes.txt");
  assert.equal((await c.request("_codeaw/fs/read", { path: notes })).text, "hello\n");
  assert.match((await c.request("_codeaw/git/diff", { cwd, path: notes })).diff, /\+hello/);
  assert.ok(c.messages.some(m => m.params?.update?.sessionUpdate === "agent_message_chunk"));
  const saved = (await c.request("_codeaw/runs/list", { sessionId })).runs[0];
  assert.equal(saved.state, "completed");
  console.log("PASS Companion fixture streaming, shell approval/denial, file and Git diff");
  const long = turn("shell", { command: "echo $$ > running; sleep 30" });
  const marker = path.join(cwd, "running");
  await waitFor(() => fs.existsSync(marker) && fs.statSync(marker).size, "running shell");
  const pid = Number(fs.readFileSync(marker, "utf8"));
  c.send({ method: "session/cancel", params: { sessionId } });
  await long;
  await waitFor(() => {
    try { process.kill(pid, 0); return false; } catch (error) { return error.code === "ESRCH"; }
  }, "shell cancellation");
  console.log("PASS shell cancellation");
  // Simulate Android reclaiming the process while a model call is in flight.
  // The next start must not send a duplicate turn or need a new pairing.
  steps.push({ hold: true });
  const interrupted = c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "interrupt" }] })
    .catch(error => error.message);
  await waitFor(() => holding, "in-flight request");
  const active = (await c.request("_codeaw/runs/list", { sessionId })).runs[0];
  assert.equal(active.state, "running");
  const sent = calls;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
  assert.match(await interrupted, /closed/);
  await start();
  const reopened = await connect();
  await reopened.request("session/load", { sessionId, cwd, mcpServers: [] });
  assert.ok(reopened.messages.some(m => m.params?.update?.sessionUpdate === "agent_message_chunk"));
  const history = (await reopened.request("_codeaw/runs/list", { sessionId })).runs;
  assert.ok(history.some(r => r.runId === saved.runId && r.state === "completed"));
  assert.ok(history.some(r => r.runId === active.runId && r.state === "interrupted"));
  assert.equal(calls, sent);
  ws.terminate();
  await requestControl(file, { command: "revoke", id: device.deviceId });
  await assert.rejects(connect(), /Discovery status 401/);
  console.log("PASS abrupt process loss, no duplicate request, chat replay, run persistence and revocation");
} finally {
  provider.closeAllConnections();
  provider.close();
  try { await stop(); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
}
