// node --import tsx scripts/den-memory-smoke.ts ../../tako/den
// Run from bridge/ after installing both app and Den dependencies. Only test
// accounts and synthetic consent examples. No personal data, real provider or deployment.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { MemoryStore } from "../src/companion/memory.js";
import { ConnectionStore } from "../src/den/connection.js";
import { claim } from "../src/den/publisher.js";
import { authorizeService } from "../src/den/services.js";
import { startTestBridge, TestClient, type TestBridge } from "../test/helpers.js";

const den = path.resolve(process.argv[2] ?? "../../tako/den");
assert(fs.existsSync(path.join(den, "bin/tako_den.dart")));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "den-memory-test-"));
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
  TAKO_CODEAW_READ_ONLY: "true", TAKO_CODEAW_MEMORY: "true",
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
const providerCalls: any[] = [];
async function startAgent() {
  agent = await startTestBridge({ home, mcpHttp: true,
    companion: { enabled:true, model:"fixture", apiKey:"test-only", baseUrl:"https://model.test/v1" },
    fetchImpl: async (input, init) => {
      if (String(input).startsWith(url + "/")) return fetch(input,init);
      if (String(input) !== "https://model.test/v1/responses") return new Response(null,{status:404});
      providerCalls.push(JSON.parse(String(init?.body)));
      const item = { type:"message", role:"assistant", content:[{type:"output_text",text:"Example reply"}] };
      const events = [
        { type:"response.output_text.delta", delta:"Example reply" },
        { type:"response.output_item.done", output_index:0, item },
        { type:"response.completed", response:{status:"completed",output:[item]} },
      ];
      return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''),
        {headers:{"content-type":"text/event-stream"}});
    },
  });
  client = await TestClient.connect(agent.url, agent.tokenFor("memory-phone"));
  return { agent, client };
}
try {
  await startDen();
  viewer = (await api("auth/login", { username: "fixture", password })).token;
  const pair = await api("codeaw/codes", { v: 1, name: "Test", shareRuns: false });
  const c = await claim(url, pair.code);
  const store = new ConnectionStore(home);
  await store.edit(async (_, save) => save(c));
  const first = await startAgent();
  const memory = new MemoryStore(path.join(home,"data","companion"));
  memory.write({ name:"private", description:"Private summary", body:"First local fixture" });
  memory.write({ name:"private", description:"Private summary", body:"Second local fixture" });
  memory.write({ name:"session-only", description:"Chat only", body:"Chat fixture", scope:"session", source:"companion:test" });
  const localHistory = memory.history("private");
  const sessionHistory = memory.history("session-only");
  const marker = path.join(work, "do-not-share.md");
  fs.writeFileSync(marker,"Local fixture only");
  const prefix = "_codeaw/sharedMemory/";
  await assert.rejects(first.client.request(prefix+"status", {}));
  const issued = await api("codeaw/devices/" + c.deviceId + "/services", { v: 1, scope: "memory:sync" });
  const service = await authorizeService(c, "memory:sync", issued.code);
  c.services = [service];
  await store.edit(async (_, save) => save(c));
  const status = await first.client.request(prefix+"status", {});
  const grantId = service.grantId, id = randomUUID();
  assert.equal(status.grantId,grantId);
  assert(!JSON.stringify(status).includes(service.token));
  const create = { v:1, grantId, action:"put", id, kind:"memory", value:"Fixture", operation:randomUUID(), expected:0 };
  await assert.rejects(first.client.request(prefix+"change", {...create,source:marker}));
  assert.deepEqual((await first.client.request(prefix+"list",{grantId})).records,[]);
  assert.equal((await first.client.request(prefix+"change",create)).revision,1);
  console.log("PASS: no projection grant required; read-only rejected; explicit item only");
  first.client.close();
  await first.agent.stop();
  await stopDen();
  await startDen();
  const second = await startAgent();
  async function phone(stage: string){
    const reader = spawn("dart",["--packages=.dart_tool/package_config.json","tool/codeaw_memory_smoke.dart"],{
      cwd:path.dirname(den),env,stdio:["pipe","pipe","pipe"],timeout:60000,
    });
    const done = once(reader, "close");
    let output = "";
    reader.stdout.on("data", part => { output += part; });
    reader.stderr.resume();
    reader.stdin.end(JSON.stringify({port,token:viewer,grantId,id,stage}));
    assert.equal((await done)[0],0,"Tako memory client failed");
    assert.equal(output.trim(),"PASS");
  }
  await phone("edit");
  const {records} = await second.client.request(prefix+"list",{grantId});
  const item = records.find((r: any) => r.id === id);
  const identity = records.find((r: any) => r.kind==="identity");
  assert.equal(item.value,"Edited");
  assert.equal(item.origin,"codeaw");
  assert.equal(item.author,"tako");
  assert.equal(item.revision,2);
  assert.equal(item.linked,false);
  assert.equal((await second.client.request(prefix+"change",create)).conflict,true);
  const picked = {grantId,deviceId:c.deviceId,id,expected:2,kind:"memory",value:item.value};
  const ask = async (ticket: string) => second.client.request(prefix+"ask",{ticket,question:"Question"});
  const preview = async () => second.client.request(prefix+"prepareQuestion",picked);
  await assert.rejects(ask((await preview()).ticket)); // not accepted
  assert.equal(providerCalls.length,0);
  await second.client.request(prefix+"change",{v:1,grantId,id,action:"accept",expected:2});
  const consent = await preview();
  assert.equal(consent.destination,"https://model.test · fixture");
  assert.equal(providerCalls.length,0);
  assert.equal((await ask(consent.ticket)).answer,"Example reply");
  await assert.rejects(ask(consent.ticket));
  assert.equal(providerCalls.length,1);
  assert.equal(providerCalls[0].tools,undefined);
  assert.equal(providerCalls[0].store,false);
  assert.deepEqual(JSON.parse(providerCalls[0].input[0].content),
    {question:"Question",sharedContext:{kind:"memory",value:"Edited"}});
  assert(!JSON.stringify(providerCalls).includes("Private summary"));
  assert(!JSON.stringify(providerCalls).includes("Sky"));
  const stale = await preview();
  await second.client.request(prefix+"change",{v:1,grantId,id:identity.id,action:"accept",expected:1});
  await second.client.request(prefix+"change",{v:1,grantId,id,action:"delete",operation:randomUUID(),expected:2});
  await assert.rejects(ask(stale.ticket));
  assert.equal(providerCalls.length,1);
  console.log("PASS: one-shot ACP consent, unlinked, replay and stale versions refused (mock provider)");
  const audit = await second.client.request(prefix+"history",{grantId,id});
  assert.deepEqual(audit.history.map((r:any)=>r.author),["codeaw","tako","codeaw"]);
  console.log("PASS: Bridge + Den restart, Tako review/edit, stale write rejected, linked identity and provenance");
  await phone("remove");
  await assert.rejects(second.client.request(prefix+"list",{grantId}));
  const renewal = await api("codeaw/devices/" + c.deviceId + "/services",{v:1,scope:"memory:sync"});
  const fresh = await authorizeService(c,"memory:sync",renewal.code);
  c.services = [fresh];
  await store.edit(async (_, save) => save(c));
  await assert.rejects(second.client.request(prefix+"list",{grantId}));
  const renewed = await second.client.request(prefix+"list",{grantId:fresh.grantId});
  assert.equal(renewed.records.find((r:any)=>r.id===id).value,null);
  assert.equal(renewed.records.find((r:any)=>r.id===identity.id).linked,true);
  assert.equal((await second.client.request(prefix+"history",{grantId:fresh.grantId,id})).history.length,3);
  console.log("PASS: credential replacement retained encrypted history, tombstone and linked nickname");
  assert.equal(fs.readFileSync(marker,"utf8"),"Local fixture only");
  assert.deepEqual(memory.history("private"),localHistory);
  assert.deepEqual(memory.history("session-only"),sessionHistory);
  assert.equal(memory.read("session-only","companion:other"),undefined);
  assert.equal(memory.read("private")?.entry.scope,"local_private");
  assert.equal((await api("sync/pull")).changes.length,0);
  console.log("PASS: tombstone reached Tako; revoke denied subsequent lookup; local source and sync untouched");
} finally {
  client?.close();
  await agent?.stop();
  await stopDen();
  fs.rmSync(root,{recursive:true,force:true});
}
