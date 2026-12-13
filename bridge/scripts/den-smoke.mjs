// npm run build && node scripts/den-smoke.mjs /path/to/tako/den
// Pass --no-ipc in a sandbox which forbids Unix sockets. The grant is then
// selected via the same local ConnectionStore, not through the desktop CLI.
// Optional: --den-bin=/path/to/built/tako_den. With --viewer, also run
// Tako's real DenClient (requires flutter pub get in the Tako app).
// Requires "dart pub get" in Den. Synthetic data only; binds numeric loopback,
// empty agent list, no MCP, no updater, no existing Den account or config.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startBridge } from "../dist/bridge.js";
import { ConnectionStore } from "../dist/den/connection.js";
import { loadConfig } from "../dist/config.js";
import { BridgeRuntime } from "../dist/desktop/runtime.js";
import { RunLedger } from "../dist/runtime/runs.js";

const den = path.resolve(process.argv[2] ?? "");
assert(fs.existsSync(path.join(den, "bin/tako_den.dart")), "Pass the Tako den/ checkout");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "den-smoke-"));
const env = Object.fromEntries(["PATH", "SystemRoot", "TEMP", "TMP", "PUB_CACHE"].filter(k => process.env[k]).map(k => [k, process.env[k]]));
Object.assign(env, { HOME: home, USERPROFILE: home, CI: "true", CODEAW_HOME: home });
const userPassword = randomUUID();
const config = path.join(home, "config.yaml");
const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const noIpc = process.argv.includes("--no-ipc");
const denBin = process.argv.find(x => x.startsWith("--den-bin="))?.slice(10);
let dart;
let runtime;
let viewer;
let url;

async function startDen(port) {
  const child = spawn(denBin ?? "dart", denBin ? ["serve"] : ["run", "bin/tako_den.dart", "serve"], {
    cwd: den, stdio: ["ignore", "pipe", "pipe"],
    env: { ...env, TAKO_HOST: "127.0.0.1", TAKO_PORT: String(port), TAKO_CODEAW_READ_ONLY: "true",
      TAKO_CONFIG: path.join(home, "absent.yaml"), TAKO_DATA: path.join(home, "den"),
      TAKO_ADMIN_PASSWORD: userPassword, TAKO_ADMIN_USERNAME: "fixture" },
  });
  dart = child;
  child.stderr.resume();
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Den startup timeout")), 240000);
    const done = () => { clearTimeout(timer); resolve(); };
    child.once("error", err => { clearTimeout(timer); reject(err); });
    child.once("exit", () => { clearTimeout(timer); reject(new Error("Den exited before ready")); });
    let log = "";
    child.stdout.on("data", text => {
      log = (log + text).slice(-2048);
      if (log.includes("Enabled shared providers: 0.")) done();
    });
  });
}

async function stopDen() {
  if (!dart || dart.exitCode !== null || dart.signalCode !== null) return;
  const closed = once(dart, "close");
  dart.kill();
  await closed;
}

async function api(method, endpoint, data, status = 200) {
  const res = await fetch(url + "/v1/" + endpoint, {
    method, redirect: "error", signal: AbortSignal.timeout(30000),
    headers: { "content-type": "application/json", ...(viewer ? { authorization: "Bearer " + viewer } : {}) },
    body: data && JSON.stringify(data),
  });
  assert.equal(res.status, status, method + " " + endpoint + ": " + res.status);
  return res.json();
}

async function verifyTako(port) {
  const app = path.dirname(den);
  const probe = spawn("dart", ["--packages=.dart_tool/package_config.json", "tool/codeaw_smoke.dart"], {
    cwd: app, env, stdio: ["pipe", "pipe", "pipe"], timeout: 120000,
  });
  let output = "";
  probe.stdout.on("data", chunk => { output += chunk; });
  probe.stderr.resume();
  const exit = once(probe, "close");
  probe.stdin.end(JSON.stringify({ port, viewer }));
  assert.equal((await exit)[0], 0, "Tako fixture reader failed");
  assert.equal(output.trim(), "PASS");
  console.log("PASS: Tako DenClient negotiated the feature, opened SSE and read the authorized summary and detail");
}

async function command(args, stdin = "") {
  const proc = spawn(process.execPath, [cli, "--config", config, "den", ...args], {
    env, stdio: ["pipe", "pipe", "pipe"], timeout: 60000,
  });
  let result = "";
  proc.stdout.on("data", chunk => { result += chunk; });
  proc.stderr.resume();
  const exit = once(proc, "close");
  proc.stdin.end(stdin);
  assert.equal((await exit)[0], 0, "den " + args[0] + " failed");
  assert(!result.includes("codeaw_") && !result.includes("tako_") && !result.includes(userPassword));
  return result;
}

try {
  const probe = net.createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  url = "http://127.0.0.1:" + port;
  await new Promise(resolve => probe.close(resolve));
  await startDen(port);
  viewer = (await api("POST", "auth/login", { username: "fixture", password: userPassword })).token;
  const pair = () => api("POST", "codeaw/codes", { v: 1, name: "Fixture", shareRuns: true });
  const devices = async () => (await api("GET", "codeaw/devices")).devices;
  fs.writeFileSync(config, "agents: {}\nmcp: { enabled: false }\nautoUpdateAgents: false\n");
  fs.mkdirSync(path.join(home, "data"));
  const ledger = new RunLedger(path.join(home, "data"));
  const id = ledger.create({ id: "fake:PRIVATE", agentId: "fake", backendId: "PRIVATE" }, "PRIVATE", "interactive");
  ledger.start(id, "PRIVATE");
  ledger.transition(id, "completed");
  ledger.close();

  const options = { autoUpdate: false, hosts: ["127.0.0.1"], port: 0 };
  if (noIpc) {
    const bridge = await startBridge(loadConfig(config), options);
    runtime = { bridge, stop: () => bridge.stop() };
  } else {
    runtime = new BridgeRuntime(loadConfig(config), options);
    await runtime.start();
    assert.equal(JSON.parse(await command(["runs"]))[0].runId, id);
  }
  async function share() {
    if (!noIpc) return command(["share", id]);
    await new ConnectionStore(home).edit(async (c, save) => {
      assert.equal(runtime.bridge.manager.denRun(id).runId, id);
      c.shares.push({ runId: id, alias: randomUUID() });
      c.selection++;
      save(c);
    });
    await runtime.bridge.den.refresh();
  }
  const memory = runtime.bridge.companion.memory;
  const local = memory.write({
    scope: "local_private", name: "local-fixture", description: "PRIVATE", body: "PRIVATE: stays here",
  });
  assert.equal((await devices()).length, 0);
  await command(["pair"], url + "\n" + (await pair()).code + "\n");
  assert.deepEqual((await devices())[0].runs, []);
  await share();
  const device = (await devices())[0];
  assert(device.online && device.runs.length === 1 && device.runs[0].state === "completed");
  for (const marker of ["PRIVATE", id, local.memoryId, local.name]) {
    assert(!JSON.stringify(device).includes(marker));
  }
  const detail = "codeaw/devices/" + device.deviceId + "/runs/" + device.runs[0].id;
  assert.equal((await api("GET", detail)).run.attempt, 1);
  assert.equal((await api("GET", "sync/pull")).changes.length, 0);
  console.log("PASS: " + (noIpc ? "local selection (IPC skipped)" : "CLI/IPC") + " -> Bridge -> Den HTTP -> authorized alias and detail, sync untouched");

  if (process.argv.includes("--viewer")) await verifyTako(port);
  await stopDen();
  await runtime.bridge.den.refresh();
  assert.equal(runtime.bridge.den.status().result, "unreachable");
  assert.equal(runtime.bridge.manager.denRun(id).state, "completed");
  await startDen(port);
  assert.equal((await api("GET", detail)).run.state, "completed");
  await runtime.bridge.den.refresh();
  const transport = noIpc ? runtime.bridge.den.status() : JSON.parse(await command(["doctor"])).transport;
  assert.equal(transport.result, "published");
  console.log("PASS: Den restart and offline transport did not alter terminal execution state");

  await command(["unshare", id]);
  await api("GET", detail, undefined, 404);
  await share();
  assert.notEqual((await devices())[0].runs[0].id, device.runs[0].id);
  await api("DELETE", "codeaw/devices/" + device.deviceId);
  await runtime.bridge.den.refresh();
  assert.equal(runtime.bridge.den.status().result, "revoked");
  await command(["disconnect"]);
  assert.equal((await devices()).length, 0);
  assert.equal(memory.read(local.name).entry.memoryId, local.memoryId);
  assert.equal(memory.read(local.name).entry.scope, "local_private");
  console.log("PASS: withdrawal, new alias, viewer revoke, local disconnect, private memory untouched; no remote commands");
} finally {
  await runtime?.stop();
  await stopDen();
  fs.rmSync(home, { recursive: true, force: true });
}
