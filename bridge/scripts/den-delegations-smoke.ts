// node --import tsx scripts/den-delegations-smoke.ts ../../tako/den
// Run from bridge/ after npm run build and installing both apps and Den deps. Only test
// accounts and synthetic consent examples. No personal data, real provider or deployment.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { ConnectionStore } from "../src/den/connection.js";


import { startTestBridge, TestClient, type TestBridge } from "../test/helpers.js";

const den = path.resolve(process.argv[2] ?? "../../tako/den");
assert(fs.existsSync(path.join(den, "bin/tako_den.dart")));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "den-delegations-test-"));
const home = path.join(root, "bridge");
fs.mkdirSync(home, { recursive: true });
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
  TAKO_CODEAW_READ_ONLY: "true", TAKO_CODEAW_DELEGATION: "true",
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
let mobile:ChildProcess|undefined;
async function cli(args:string[],input:string) {
  const config=path.join(home,"config.yaml");
  fs.writeFileSync(config,"agents: {}\n");
  const script=fileURLToPath(new URL("../dist/index.js",import.meta.url));
  const setup=spawn(process.execPath,[script,"--config",config,"den",...args],{
    env:{PATH:env.PATH,HOME:home,USERPROFILE:home,CODEAW_HOME:home,CI:"true"},
    timeout:60000,stdio:["pipe","ignore","ignore"]});
  const done=once(setup,"close");
  setup.stdin.end(input);
  assert.equal((await done)[0],0);
}
const rpc="_codeaw/connected/delegation";
const list=()=>client!.request(rpc,{action:"list"});
let taskName="tako_agent_delegate";
let taskArgs:unknown={kind:"question",text:"PRIVATE ASK"};
let permissions=0;
let executions=0;
let posts=0;
let finishes=0;
let approved=true;
let lastReceipt:any;

async function startAgent() {
  agent=await startTestBridge({home,mcp:{enabled:false},autoAccept:{default:"all"},
    companion:{enabled:true,mode:"full",model:"test",baseUrl:"https://model.test/v1",
      apiKey:"test-only",protocol:"chat",importClaudeMcp:false,briefing:{enabled:false},checkins:{enabled:false}},
    fetchImpl:async(input,init)=>{
      const target=String(input);
      if (target.startsWith(url+"/")) {
        const response=await fetch(input,init);
        if (init?.method==="POST" && target.endsWith("/delegations") && ++posts===1) {
          await response.body?.cancel();
          throw new Error("Simulated loss after successful submission");
        }
        if (target.endsWith("/finish") && ++finishes===1) {
          await response.body?.cancel();
          throw new Error("Simulated loss after successful completion");
        }
        return response;
      }
      if (target!=="https://model.test/v1/chat/completions") return new Response(null,{status:404});
      const body=JSON.parse(String(init?.body));
      const last=body.messages.at(-1);
      let message:any={role:"assistant",content:"sent"};
      if (!body.tools) {
        executions++;
        assert.equal(last.content,"PRIVATE QUESTION");
        assert.equal(body.messages.length,2);
        assert.equal(body.max_completion_tokens,512);
        message.content="PRIVATE RESULT";
      } else if (last.role==="user") {
        assert(body.tools.find((t:any)=>t.function.name===taskName));
        message={role:"assistant",content:null,tool_calls:[{id:"call_"+randomUUID(),type:"function",
          function:{name:taskName,arguments:JSON.stringify(taskArgs)}}]};
      } else if (last.role==="tool" && approved) {
        lastReceipt=JSON.parse(last.content).untrustedData;
      }
      return Response.json({choices:[{message,finish_reason:message.tool_calls?"tool_calls":"stop"}]});
    }});
  client=await TestClient.connect(agent.url,agent.tokenFor("local-app"));
  client.permissionAnswer=(params:any)=>{
    permissions++;
    assert.deepEqual(params.options.map((o:any)=>o.kind),["allow_once","reject_once"]);
    return {outcome:{outcome:"selected",optionId:approved?"allow_once":"reject_once"}};
  };
  const {sessionId}=await client.request("_codeaw/companion/home",{});
  await client.request("session/load",{sessionId,cwd:"",mcpServers:[]});
  return (text:string)=>client!.request("session/prompt",{sessionId,prompt:[{type:"text",text}]});
}

try {
  await startDen();
  viewer=(await api("auth/login",{username:"fixture",password})).token;
  const pair=await api("codeaw/codes",{v:1,name:"test",shareRuns:false});
  await cli(["pair"],url+"\n"+pair.code+"\n");
  const store=new ConnectionStore(home);
  const {deviceId}=store.read()!;
  const base="codeaw/devices/"+deviceId;
  const service=await api(base+"/services",{v:1,scope:"agents:delegate"});
  await cli(["authorize","agents:delegate"],service.code+"\n");
  const {grantId,commandKey:key}=store.read()!.services![0];
  assert.ok(key);
  mobile=spawn("dart",["--packages=.dart_tool/package_config.json","tool/codeaw_delegation_smoke.dart"],
    {cwd:path.dirname(den),env,stdio:["pipe","pipe","pipe"],timeout:180000});
  mobile.stderr!.pipe(process.stderr);
  const replies=createInterface({input:mobile.stdout!})[Symbol.asyncIterator]();
  async function interact(data:object={}) {
    mobile!.stdin!.write(JSON.stringify(data)+"\n");
    const row=await replies.next();
    assert(!row.done,"Tako transport failed");
    return JSON.parse(row.value);
  }
  assert.equal((await interact({port,viewer,grantId,key,deviceId})).ready,true);
  const prompt=await startAgent();
  assert.equal((await list()).outgoing,false);
  assert.equal(agent!.bridge.manager.delegations!.tools().length,0);
  for (const [revision,direction] of ["outgoing","incoming"].entries()) {
    await client!.request(rpc,{action:"set",grantId,revision,direction,enabled:true});
  }
  approved=false;
  await prompt("reject a task");
  assert.equal(permissions,1);
  assert.equal(posts,0);
  approved=true;
  await prompt("ask Tako");
  assert.equal(permissions,2);
  assert.equal(posts,1);
  const {ticket}=lastReceipt;
  assert.equal(lastReceipt.state,"unconfirmed");
  client!.close();
  await agent!.stop();
  await stopDen();
  await startDen();
  const afterRestart=await startAgent();
  const pending=(await list()).items[0];
  assert.equal(pending.key,ticket);
  assert.equal(pending.state,"pending");
  assert.equal(posts,1);
  assert.equal((await interact({answer:ticket,text:"PRIVATE ANSWER"})).state,"completed");
  taskName="tako_agent_status";
  taskArgs={ticket};
  await afterRestart("check ticket");
  assert.equal(lastReceipt.answer,"PRIVATE ANSWER");
  const done=await client!.request("_codeaw/runs/get",{sessionId:pending.sessionId,runId:pending.runId});
  assert.equal(done.parent.runId,pending.localParent);
  assert.equal(done.run.state,"completed");
  assert.equal(done.budget.children,1);
  assert.equal(done.budget.models,3);
  console.log("PASS Codeaw native chat, per-call approval, one charged leaf, lost dispatch ACK, Den + Bridge restart, Tako answer");
  const {key:incoming}=await interact({send:"PRIVATE QUESTION"});
  const a=(await list()).review[0];
  assert.equal(a.text,"PRIVATE QUESTION");
  assert.equal(a.key,incoming);
  assert.equal(executions,0);
  const approve={action:"accept",grantId,review:a.review,key:a.key};
  await client!.request(rpc,approve);
  await assert.rejects(client!.request(rpc,approve));
  let result:any;
  for (let i=0;i<30;i++) {
    const snapshot=await list();
    result=snapshot.items.find((item:any)=>item.key===incoming);
    if (result?.state==="completed") break;
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  assert.equal(executions,1);
  assert.equal(result?.state,"completed");
  assert.equal(result.answer,"PRIVATE RESULT");
  assert.equal((await interact()).items.find((i:any)=>i.key===incoming).text,"PRIVATE RESULT");
  const run=await client!.request("_codeaw/runs/get",{sessionId:result.sessionId,runId:result.runId});
  assert.equal(run.budget.models,1);
  assert.equal(run.budget.limits.tools,0);
  assert(!JSON.stringify(await api(base+"/delegations")).includes("PRIVATE"));
  const waiting=await interact({send:"PRIVATE QUESTION"});
  assert.equal((await interact({cancel:waiting.key})).state,"cancelled");
  assert.equal((await list()).review.length,0);
  assert.equal(executions,1);
  await client!.request(rpc,{action:"revoke",grantId});
  assert.equal((await list()).active,false);
  assert.equal(agent!.bridge.manager.delegations!.tools().length,0);
  console.log("PASS Tako request, Codeaw one-shot review, no tools, secure result after lost ACK, pending cancellation, scope revocation");
} finally {
  mobile?.stdin?.end();
  mobile?.kill();
  client?.close();
  await agent?.stop();
  await stopDen();
  fs.rmSync(root,{recursive:true,force:true});
}
