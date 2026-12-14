// npm run build && node scripts/den-commands-smoke.mjs /path/to/tako/den
// Requires Dart, pub get in Den + Flutter pub get in Tako. Synthetic account.
// Real local Den, Bridge, CLI and Tako; only the chat-completions provider
// is mocked. No non-loopback requests, real credentials or raw key logging.
import { createInterface } from "node:readline";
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

const den = path.resolve(process.argv[2] ?? "");
assert(fs.existsSync(path.join(den, "bin/tako_den.dart")), "Pass the Tako den/ checkout");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "den-smoke-"));
const env = Object.fromEntries(["PATH", "SystemRoot", "TEMP", "TMP", "PUB_CACHE"].filter(k => process.env[k]).map(k => [k, process.env[k]]));
Object.assign(env, { HOME: home, USERPROFILE: home, CI: "true", CODEAW_HOME: home });
const userPassword = randomUUID();
const config = path.join(home, "config.yaml");
const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const denBin = process.argv.find(x => x.startsWith("--den-bin="))?.slice(10);
let mobile;
let dart;
let runtime;
let viewer;
let url;

async function startDen(port) {
  const child = spawn(denBin ?? "dart", denBin ? ["serve"] : ["run", "bin/tako_den.dart", "serve"], {
    cwd: den, stdio: ["ignore", "pipe", "pipe"],
    env: { ...env, TAKO_HOST: "127.0.0.1", TAKO_PORT: String(port), TAKO_CODEAW_READ_ONLY: "true", TAKO_CODEAW_COMMANDS: "true",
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
  fs.writeFileSync(config, JSON.stringify({
    agents:{}, mcp:{enabled:false}, autoUpdateAgents:false,
    companion:{ enabled:true, baseUrl:"https://fixture.invalid/v1", protocol:"chat", apiKey:"mock-model",
      model:"fake", mode:"full", importClaudeMcp:false, briefing:{enabled:false}, checkins:{enabled:false} },
  }));
  await command(["pair"], url + "\n" + (await pair()).code + "\n");
  const device = (await devices())[0].deviceId;
  const base = "codeaw/devices/" + device;
  await api("GET", base + "/commands", null, 403);
  const service = await api("POST", base + "/services", {v:1, scope:"commands:execute"});
  await command(["authorize","commands:execute"], service.code + "\n");
  const {grantId,commandKey} = new ConnectionStore(home).read().services[0];
  assert.ok(grantId && commandKey);
  let calls=0;
  const start = async () => {
    runtime = await startBridge(loadConfig(config), {
      hosts:["127.0.0.1"], port:0, autoUpdate:false,
      fetchImpl:async (target,opts) => {
        if(String(target).startsWith(url+"/")) return fetch(target,opts);
        assert.equal(String(target), "https://fixture.invalid/v1/chat/completions");
        calls++;
        const body=JSON.parse(opts.body);
        assert.deepEqual(body.tools.map(t=>t.function.name).sort(),["ask_user","now"]);
        const last=body.messages.at(-1);
        const tool=last.role==="user" && (last.content.includes("CLOCK")?"now":last.content.includes("QUESTION")?"ask_user":null);
        const message={role:"assistant",content:"PRIVATE RESULT"};
        if (tool) {
          message.content=null;
          message.tool_calls=[{id:"call_"+calls,type:"function",function:{
            name:tool, arguments:tool==="now"?"{}":JSON.stringify({question:"PRIVATE QUESTION?"}),
          }}];
        } else if (last.role==="user" && last.content.includes("FOLLOWUP")) {
          assert.equal(body.messages.at(-2).content,"PRIVATE RESULT");
        } else if (last.role==="tool" && last.content==="ANSWER") {
          message.content="SELECTED";
        }
        return Response.json({choices:[{message, finish_reason:tool?"tool_calls":"stop"}]});
      },
    });
    await runtime.manager.remote.refresh();
    const status = runtime.manager.remote.status();
    assert.equal(status.health,"connected");
    assert.equal(status.personal,true);
  };
  await start();
  mobile = spawn("dart", ["--packages=.dart_tool/package_config.json", "tool/codeaw_commands_smoke.dart"], {
    cwd:path.dirname(den), stdio:["pipe","pipe","pipe"],env,timeout:180000,
  });
  mobile.stderr.pipe(process.stderr);
  const responses = createInterface({input:mobile.stdout})[Symbol.asyncIterator]();
  async function interact(data={}) {
    mobile.stdin.write(JSON.stringify(data)+"\n");
    const result = await responses.next();
    assert(!result.done, "Tako transport failed");
    return JSON.parse(result.value);
  }
  async function observe(key,state) {
    for (let i=0;i<20;i++) {
      await runtime.manager.remote.refresh();
      const task=(await interact()).items.find(item=>item.key===key);
      if(task?.state===state)return task;
      if (task?.delivery==="rejected" || i===19) {
        throw new Error("Expected "+state+", got "+task?.delivery+"/"+task?.state+" ("+runtime.manager.remote.status().health+")");
      }
      await new Promise(r=>setTimeout(r,60));
    }
  }
  async function respond(task,choice) {
    const {requestId,operationId,digest,expiresAt,revision}=task.view.question;
    return interact({
      kind:choice==="answer"?"answer":"approve", resource:task.runId, revision:task.revision,
      expiresAt:Math.min(expiresAt,Date.now()+60000),
      content:{requestId,operationId,digest,expiresAt,revision,choice,...(choice==="answer"?{answer:"ANSWER"}:{})},
      duplicate:true,
    });
  }
  assert.equal((await interact({port, viewer, grantId, key:commandKey})).personal,true);
  await runtime.stop();
  runtime=undefined;
  const unused=await interact({kind:"create",content:{prompt:"PRIVATE DISCARDED"}});
  const withdrawn=await interact({kind:"withdraw",key:unused.submitted});
  assert.equal(withdrawn.items.find(e=>e.key===unused.submitted).delivery,"withdrawn");
  const queued=await interact({kind:"create",content:{prompt:"PRIVATE CLOCK"},duplicate:true});
  assert.equal(queued.items.filter(e=>e.key===queued.submitted).length,1);
  assert.equal(queued.items.find(e=>e.key===queued.submitted).delivery,"pending");
  assert.equal(calls,0);
  await stopDen();
  await startDen(port);
  await start();
  const pending=await observe(queued.submitted,"waiting");
  assert.equal(pending.view.question.kind,"permission");
  assert.equal(calls,1);
  assert.equal(runtime.manager.remote.status().tasks.length,1);
  assert.notEqual(runtime.manager.remote.status().tasks[0].runId,pending.runId);
  await respond(pending,"allow");
  const done = await observe(queued.submitted,"completed");
  assert.equal(done.view.text,"PRIVATE RESULT");
  assert.equal(calls,2);
  console.log("PASS: paired CLI + scoped grant; offline queue, withdrawal, deduplication, Den/Bridge restart, explicit approval, verified result");
  const linked=await interact({kind:"followup",resource:done.runId,revision:done.revision,content:{prompt:"FOLLOWUP"}});
  const link=await observe(linked.submitted,"completed");
  assert.notEqual(link.runId,done.runId);
  const ask=await interact({kind:"create",content:{prompt:"PRIVATE QUESTION"}});
  const question=await observe(ask.submitted,"waiting");
  await respond(question,"answer");
  assert.equal((await observe(ask.submitted,"completed")).view.text,"SELECTED");
  const cancelled=await interact({kind:"create",content:{prompt:"PRIVATE CLOCK"}});
  const stopping=await observe(cancelled.submitted,"waiting");
  await interact({kind:"cancel",resource:stopping.runId,revision:stopping.revision,content:{}});
  await observe(cancelled.submitted,"cancelled");
  assert.equal(calls,6);
  const records=JSON.stringify(await api("GET",base+"/commands"));
  assert(!records.includes("PRIVATE")&&!records.includes("ANSWER")&&!records.includes(commandKey));
  assert.equal((await devices())[0].runs.length,0);
  console.log("PASS: linked follow-up, question, confirmed waiting cancellation; no cleartext results or v1 work sharing");
  const live=await interact({kind:"create",content:{prompt:"PRIVATE QUESTION"}});
  await observe(live.submitted,"waiting");
  await api("DELETE",base+"/services/"+grantId);
  await runtime.manager.remote.refresh();
  assert.equal(runtime.manager.remote.status().health,"revoked");
  assert.equal(calls,7);
  console.log("PASS: live revocation stops the Bridge before a second provider call");
} finally {
  mobile?.stdin.end();
  mobile?.kill();
  await runtime?.stop();
  await stopDen();
  fs.rmSync(home,{recursive:true,force:true});
}
