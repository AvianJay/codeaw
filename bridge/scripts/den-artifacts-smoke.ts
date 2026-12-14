// node --import tsx scripts/den-artifacts-smoke.ts ../../tako/den
// Run from bridge/ after installing both app and Den dependencies. The fake
// ACP agent produces a file card. No personal data, real provider or deployment.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { ConnectionStore } from "../src/den/connection.js";
import { claim } from "../src/den/publisher.js";
import { authorizeService } from "../src/den/services.js";
import { newFakeSession, promptText, startTestBridge, TestClient, type TestBridge } from "../test/helpers.js";

const den = path.resolve(process.argv[2] ?? "../../tako/den");
assert(fs.existsSync(path.join(den, "bin/tako_den.dart")));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "den-artifact-test-"));
const home = path.join(root, "bridge");
const work = path.join(home, "data", "chats", randomUUID());
fs.mkdirSync(work, { recursive: true });
const probe = net.createServer();
probe.listen(0, "127.0.0.1");
await once(probe, "listening");
const port = (probe.address() as net.AddressInfo).port;
await new Promise<void>(resolve => probe.close(() => resolve()));
const url = "http://127.0.0.1:" + port;
const password = randomUUID();
const env = {
  PATH: process.env.PATH, PUB_CACHE: process.env.PUB_CACHE ?? path.join(os.homedir(), ".pub-cache"),
  HOME: root, USERPROFILE: root, CI: "true", TAKO_HOST: "127.0.0.1", TAKO_PORT: String(port),
  TAKO_CONFIG: path.join(root, "absent.yaml"), TAKO_DATA: path.join(root, "den"),
  TAKO_CODEAW_READ_ONLY: "true", TAKO_CODEAW_ARTIFACTS: "true",
  TAKO_ADMIN_USERNAME: "fixture", TAKO_ADMIN_PASSWORD: password,
};
let agent: TestBridge | undefined;
let client: TestClient | undefined;
let daemon: ChildProcess | undefined;
let viewer = "";
async function startDen() {
  const child = daemon = spawn("dart", ["run", "bin/tako_den.dart", "serve"], { cwd: den, env, stdio: ["ignore","pipe","pipe"] });
  child.stderr.resume();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Den timeout")), 120000);
    const fail = () => { clearTimeout(timer); reject(new Error("Den failed to start")); };
    child.once("error", fail);
    child.once("exit", fail);
    let log = "";
    child.stdout.on("data", text => {
      log = (log + text).slice(-2048);
      if (log.includes("Enabled shared providers: 0.")) { clearTimeout(timer); resolve(); }
    });
  });
}
async function stopDen() {
  if (!daemon || daemon.exitCode !== null || daemon.signalCode !== null) return;
  const done = once(daemon, "close");
  daemon.kill();
  await done;
}
async function api(route: string, body?: unknown) {
  const response = await fetch(url + "/v1/" + route, {
    method: body === undefined ? "GET" : "POST", redirect: "error",
    headers: { "content-type": "application/json", ...(viewer ? { authorization: "Bearer " + viewer } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000),
  });
  assert.equal(response.status, 200, "Fixture API " + route.split("/")[0]);
  return await response.json() as Record<string, any>;
}
const loseAck = process.argv.includes("--lose-ack");
const metadata: string[] = [];
async function startAgent(drop?: "PUT" | "DELETE") {
  agent = await startTestBridge({ home, mcpHttp: true, fetchImpl: async (input, init) => {
    const response = await fetch(input, init);
    if (response.ok && /\/self\/artifacts\/[a-f0-9-]{36}$/.test(String(input))) {
      if (init?.method === "PUT") metadata.push(String(init.body));
      if (loseAck && drop && init?.method === drop) {
        // Only the acknowledgement is lost. Den has already durably committed.
        drop = undefined;
        await response.body?.cancel();
        throw new Error("Fixture connection dropped");
      }
    }
    return response;
  } });
  client = await TestClient.connect(agent.url, agent.tokenFor("artifact-phone"));
  return { agent, client };
}
try {
  await startDen();
  viewer = (await api("auth/login", { username: "fixture", password })).token;
  const pair = await api("codeaw/codes", { v: 1, name: "Test", shareRuns: true });
  const c = await claim(url, pair.code);
  const store = new ConnectionStore(home);
  await store.edit(async (_, save) => save(c));
  const first = await startAgent("PUT");
  fs.writeFileSync(path.join(work, "report.md"), "Connected fixture report");
  const { sessionId } = await newFakeSession(first.client, work);
  await first.client.request("session/prompt", promptText(sessionId, 'mcp show_files {"files":["report.md"]}'));
  const runId = (await first.client.request("_codeaw/runs/list", { sessionId })).runs[0].runId;
  c.shares.push({ runId, alias: randomUUID() });
  c.selection++;
  await store.edit(async (_, save) => save(c));
  await first.agent.bridge.den.refresh();
  const offerArgs = { sessionId, runId, index: 0 };
  await assert.rejects(first.client.request("_codeaw/artifacts/prepare", offerArgs));
  const prefix = "codeaw/devices/" + c.deviceId;
  const auth = await api(prefix + "/services", { v: 1, scope: "artifacts:share" });
  c.services = [await authorizeService(c, "artifacts:share", auth.code)];
  await store.edit(async (_, save) => save(c));
  const offer = await first.client.request("_codeaw/artifacts/prepare", offerArgs);
  assert.equal((await api(prefix + "/artifacts")).artifacts.length, 0);
  const { artifactId } = offer;
  const publishing = first.client.request("_codeaw/artifacts/publish", { offerId: offer.offerId });
  if (loseAck) await assert.rejects(publishing);
  else assert.equal((await publishing).artifactId, artifactId);
  const manifest = await api(prefix + "/artifacts");
  for (const marker of [home, runId, sessionId, "Connected fixture report"]) assert(!JSON.stringify(manifest).includes(marker));
  assert.equal(manifest.artifacts[0].runId, c.shares[0].alias);
  console.log("PASS: isolated ACP Run + file card, separate service grant, metadata-only publication");
  first.client.close();
  await first.agent.stop();
  await stopDen();
  await startDen();
  const second = await startAgent("DELETE");
  const reader = spawn("dart", ["--packages=.dart_tool/package_config.json", "tool/codeaw_artifact_smoke.dart"], {
    cwd: path.dirname(den), env, stdio: ["pipe","pipe","pipe"], timeout: 60000,
  });
  const done = once(reader, "close");
  let output = "";
  reader.stdout.on("data", part => { output += part; });
  reader.stderr.resume();
  reader.stdin.end(JSON.stringify({ port, token: viewer, artifactId }));
  assert.equal((await done)[0], 0, "Tako reader failed");
  assert.equal(output.trim(), "PASS");
  console.log("PASS: restarted Den and Bridge -> Tako DenClient requested and verified exact report bytes");
  assert.equal(metadata.length, loseAck ? 2 : 1);
  assert.equal(metadata[0], metadata.at(-1));
  const revoking = second.client.request("_codeaw/artifacts/revoke", { artifactId });
  if (loseAck) {
    await assert.rejects(revoking);
    second.client.close();
    await second.agent.stop();
    const third = await startAgent();
    const until = Date.now() + 15000;
    for (;;) {
      const local = await third.client.request("_codeaw/artifacts/list", { sessionId, runId });
      if (local.shares.length === 0) break;
      assert.equal(local.shares[0].state, "withdrawing");
      assert(Date.now() < until, "Unreconciled withdrawal");
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    console.log("PASS: dropped metadata PUT and DELETE ACKs, restarted, no duplicate or revived share");
  } else await revoking;
  assert.deepEqual((await api(prefix + "/artifacts")).artifacts, []);
  assert.equal((await api("sync/pull")).changes.length, 0);
  console.log("PASS: revoke removed access, account sync unchanged");
} finally {
  client?.close();
  await agent?.stop();
  await stopDen();
  fs.rmSync(root, { recursive: true, force: true });
}
