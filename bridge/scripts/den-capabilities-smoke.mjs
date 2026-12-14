// npm run build && node scripts/den-capabilities-smoke.mjs /path/to/tako/den
// Requires Dart, pub get in Den + Flutter pub get in Tako. Synthetic account.
// Real local Den, Bridge, CLI and Tako; the MCP upstream and conscious
// user actions are test fixtures. No non-loopback requests, real credentials or raw key logging.
import { createInterface } from "node:readline";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import { toolRegistry } from "../dist/companion/registry.js";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startBridge } from "../dist/bridge.js";
import { ProviderCredentials } from "../dist/companion/providers.js";
import { ConnectionStore } from "../dist/den/connection.js";
import { loadConfig } from "../dist/config.js";

const den = path.resolve(process.argv[2] ?? "");
assert(fs.existsSync(path.join(den, "bin/tako_den.dart")), "Pass the Tako den/ checkout");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "den-smoke-"));
const env = Object.fromEntries(["PATH", "SystemRoot", "TEMP", "TMP", "PUB_CACHE"].filter(k => process.env[k]).map(k => [k, process.env[k]]));
Object.assign(env, { HOME: home, USERPROFILE: home, CI: "true", CODEAW_HOME: home });
const userPassword = randomUUID();
const config = path.join(home, "config.yaml");
const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
let mobile;
let dart;
let runtime;
let viewer;
let url;

async function startDen(port) {
  const child = spawn("dart", ["--packages=.dart_tool/package_config.json","test/codeaw_capabilities_fixture.dart"], {
    cwd: den, stdio: ["pipe","pipe","pipe"], env, timeout:120000,
  });
  child.stdin.end(JSON.stringify({port,password:userPassword})+"\n");
  dart = child;
  child.stderr.pipe(process.stderr);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Den startup timeout")), 240000);
    const done = () => { clearTimeout(timer); resolve(); };
    child.once("error", err => { clearTimeout(timer); reject(err); });
    child.once("exit", () => { clearTimeout(timer); reject(new Error("Den exited before ready")); });
    let log = "";
    child.stdout.on("data", text => {
      log = (log + text).slice(-2048);
      if (log.includes("READY")) done();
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
  const pair = () => api("POST", "codeaw/codes", { v: 1, name: "Fixture", shareRuns: false });
  const devices = async () => (await api("GET", "codeaw/devices")).devices;
  fs.writeFileSync(config, JSON.stringify({
    agents:{}, mcp:{enabled:false}, autoUpdateAgents:false,
    companion:{ enabled:true, baseUrl:"https://fixture.invalid/v1", protocol:"chat", apiKey:"mock-model",
      model:"fake", mode:"full", importClaudeMcp:false, briefing:{enabled:false}, checkins:{enabled:false} },
  }));
  await command(["pair"], url + "\n" + (await pair()).code + "\n");
  const device = (await devices())[0].deviceId;
  const base = "codeaw/devices/" + device;
  for (const scope of ["connectors:invoke","mobile:request","gateway:models"]) {
    const auth=await api("POST",base+"/services",{v:1,scope});
    await command(["authorize",scope],auth.code+"\n");
  }
  const [connector,phone]=new ConnectionStore(home).read().services;
  runtime=await startBridge(loadConfig(config),{hosts:["127.0.0.1"],port:0,autoUpdate:false,fetchImpl:async(target,opts)=>{
    assert(String(target).startsWith(url+"/"));
    return fetch(target,opts);
  }});
  const credentials=new ProviderCredentials(home,fetch);
  const draft={provider:"den",baseUrl:url,apiKey:"connected:gateway"};
  assert.deepEqual((await credentials.discover(runtime.companion.config,draft)).models,["fixture/mock"]);
  await command(["deauthorize","gateway:models"]);
  await assert.rejects(credentials.discover(runtime.companion.config,draft));
  console.log("PASS: explicit scoped model list via existing gateway, revocation without other grants");
  const tools=runtime.companion.connectedTools();
  const {entries}=toolRegistry(tools,[],"fake",false);
  assert.equal(entries.size,7);
  assert.equal(toolRegistry(tools,[],"fake",true).entries.size,0);
  const context={signal:new AbortController().signal,runId:randomUUID(),sessionId:"local:fixture"};
  async function use(name,args={}) {
    const entry=entries.get(name);
    assert.equal(entry.descriptor.approval,"always");
    const answer=await entry.tool.run(args,context);
    return JSON.parse(answer.text).untrustedData;
  }
  mobile=spawn("dart",["--packages=.dart_tool/package_config.json","tool/codeaw_capabilities_smoke.dart"],{
    cwd:path.dirname(den),stdio:["pipe","pipe","pipe"],env,timeout:120000});
  mobile.stderr.pipe(process.stderr);
  const replies=createInterface({input:mobile.stdout})[Symbol.asyncIterator]();
  async function interact(action,fields={}) {
    mobile.stdin.write(JSON.stringify({action,...fields})+"\n");
    assert.equal((await replies.next()).value,"PASS");
  }
  await interact("open",{port,viewer,connector:connector.grantId,mobile:phone.grantId,key:phone.mobileKey,expiry:phone.expiresAt});
  const [{id:connectorId}]=await use("den_connectors");
  const catalog=await use("den_connector_tools",{connectorId});
  const {tool,signature}=catalog.tools.find(t=>t.tool==="echo");
  const req=await use("den_connector_request",{connectorId,tool,signature,arguments:{text:"mock query"}});
  assert.equal(req.state,"pending");
  await interact("connector");
  const result=await use("den_connector_status",{ticket:req.ticket});
  assert.equal(result.state,"returned");
  assert(result.result.text.includes("mock query"));
  assert(!result.result.text.includes("mock-secret"));
  console.log("PASS: issued connector grant -> Companion registry -> Den -> real Tako client decision -> mocked MCP -> verified ticket");
  assert.deepEqual((await use("tako_capabilities")).shortcuts,["Fixture"]);
  const task=await use("tako_request",{kind:"question",text:"PRIVATE ASK"});
  assert.equal(task.state,"pending");
  assert(!JSON.stringify(await api("GET",base+"/mobile")).includes("PRIVATE"));
  await interact("mobile");
  const response=await use("tako_request_status",{ticket:task.ticket});
  assert.equal(response.result.answer,"PRIVATE REPLY");
  const declined=await use("tako_request",{kind:"notify",text:"hello"});
  await interact("decline");
  assert.equal((await use("tako_request_status",{ticket:declined.ticket})).state,"declined");
  await api("DELETE",base+"/services/"+phone.grantId);
  await assert.rejects(use("tako_request_status",{ticket:task.ticket}));
  assert.equal((await use("den_connector_status",{ticket:req.ticket})).state,"returned");
  console.log("PASS: sealed phone capability menu, question, answer, rejection and independent grant revocation");
}finally{
  mobile?.stdin.end();
  mobile?.kill();
  await runtime?.stop();
  await stopDen();
  fs.rmSync(home,{recursive:true,force:true});
}
