import { randomBytes,randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CompanionSchema } from "../src/config.js";
import { ResponsesClient } from "../src/companion/llm.js";
import { toolRegistry } from "../src/companion/registry.js";
import type { ToolContext } from "../src/companion/tools.js";
import { ConnectionStore, type ServiceGrant } from "../src/den/connection.js";
import { seal } from "../src/den/commands.js";
import { fields, pageSchema, sealResult, verify } from "../src/den/delegation-wire.js";
import { AgentDelegations } from "../src/den/delegations.js";
import type { AgentRequest } from "../src/runtime/agent-links.js";
import { RuntimeDenied } from "../src/runtime/budget.js";
import { RunLedger } from "../src/runtime/runs.js";

let home:string, ledger:RunLedger;
let service:AgentDelegations|undefined;
const g:ServiceGrant={
  v:1,scope:"agents:delegate",grantId:"a".repeat(21),deviceId:"b".repeat(21),
  commandKey:randomBytes(32).toString("base64url"),token:"codsvc_"+"g".repeat(43),expiresAt:Date.now()+3600000,
};
const session={id:"session-one",backendId:"one",agentId:"companion"};
const ctx={sessionId:session.id, signal:new AbortController().signal} as ToolContext;
const message={kind:"text",text:"Test private request"};
function createParent(kind:"interactive"|"background"="interactive") {
  const prompt=randomUUID(), id=ledger.create(session,prompt,kind)!;
  ledger.start(id,prompt);
  return id;
}
function issue(parent:string) {
  return ledger.issueAgentLink(parent,session.id,g.deviceId,g.grantId,g.expiresAt,
    identity=>seal(g,fields(identity),message))!;
}
function incoming(parent=randomUUID()):AgentRequest {
  const identity={key:randomUUID(),parent,root:parent,child:randomUUID(),direction:"toCodeaw",depth:1,
    expiresAt:Date.now()+90000,budget:1} as const;
  return {...identity,box:seal(g,fields(identity),message)};
}
function admit(e:AgentRequest) {
  return ledger.admitRemote({device:g.deviceId,grantId:g.grantId,request:e.key,fingerprint:e.box,expiresAt:g.expiresAt},
    e.expiresAt,undefined,e)!;
}
beforeEach(()=>{
  home=fs.mkdtempSync(path.join(os.tmpdir(),"agent-delegation-"));
  ledger=new RunLedger(home,{modelCalls:2,minutes:1});
});
afterEach(async()=>{
  await service?.stop();
  service=undefined;
  ledger.close();
  fs.rmSync(home,{recursive:true,force:true});
});

it("debits the original root exactly once; inherits the strictest deadline, child and model caps",()=>{
  const parent=createParent();
  ledger.consume(parent,"models");
  const e=issue(parent);
  expect(JSON.stringify(e)).not.toContain(session.id);
  expect(JSON.stringify(e)).not.toContain(parent);
  expect(e.root).toEqual(e.parent);
  expect(e.expiresAt).toEqual(ledger.budget(parent)?.deadline);
  expect(ledger.budget(parent)).toMatchObject({models:2,children:1});
  expect(()=>ledger.consume(parent,"models")).toThrow(RuntimeDenied);
  const link=ledger.agentLinks(g.grantId)![0];
  expect(ledger.related(ledger.get(link.run)!)?.parent?.runId).toBe(parent);
  expect(()=>issue(parent)).toThrow(RuntimeDenied);
  expect(ledger.agentLinks(g.grantId)).toHaveLength(1);
  ledger.observeAgentLink(g.grantId,e,{state:"declined",revision:2,result:sealResult(g,e,"declined")});
  expect(()=>issue(parent)).toThrow(RuntimeDenied); // no second child from a new model call ID
  expect(ledger.budget(parent)).toMatchObject({models:2,children:1});
});

it("rejects a second active leaf, recycled aliases, and recursion from either side",()=>{
  const parent=createParent();
  const e=issue(parent);
  const leaf=ledger.agentLinks(g.grantId)![0];
  expect(()=>ledger.issueAgentLink(leaf.run,ledger.get(leaf.run)!.sessionId,g.deviceId,g.grantId,g.expiresAt,()=>"")).toThrow(RuntimeDenied);
  expect(()=>issue(createParent())).toThrow(RuntimeDenied);
  expect(()=>admit(incoming())).toThrow(RuntimeDenied);
  ledger.observeAgentLink(g.grantId,e,{state:"expired",revision:2,result:null});
  expect(()=>admit(incoming(e.child as ReturnType<typeof randomUUID>))).toThrow(RuntimeDenied);
  const rec=admit(incoming()).work;
  expect(ledger.start(rec.run,rec.request)).toBe(rec.run);
  expect(ledger.budget(rec.run)).toMatchObject({limits:{models:1,tools:0,children:0}});
  expect(()=>ledger.issueAgentLink(rec.run,ledger.get(rec.run)!.sessionId,g.deviceId,g.grantId,g.expiresAt,()=>"")).toThrow(RuntimeDenied);
  expect(()=>ledger.consume(rec.run,"tools")).toThrow(RuntimeDenied);
  ledger.consume(rec.run,"models");
  expect(()=>ledger.consume(rec.run,"models")).toThrow(RuntimeDenied);
});

it("rolls back before dispatch on denied runtime budget; scheduled and cancelled roots cannot delegate",()=>{
  const parent=createParent();
  ledger.consume(parent,"models",2);
  expect(()=>issue(parent)).toThrow(RuntimeDenied);
  expect(()=>issue(createParent("background"))).toThrow(RuntimeDenied);
  const stopped=createParent();
  ledger.cancelTree(stopped);
  expect(()=>issue(stopped)).toThrow(RuntimeDenied);
  expect(ledger.related(ledger.get(parent)!)?.children).toEqual([]);
  expect(ledger.agentLinks(g.grantId)).toEqual([]);
});

it("tracks a requested stop across restart without executing a second child or accepting stale status",()=>{
  const parent=createParent();
  const e=issue(parent);
  const {run}=ledger.agentLinks(g.grantId)![0];
  ledger.cancelAgentLink(run);
  ledger.shutdown();
  ledger=new RunLedger(home);
  expect(ledger.get(run)?.state).toBe("cancelling");
  expect(ledger.agentLinks(g.grantId)![0]).toMatchObject({cancel:1,state:"unconfirmed"});
  ledger.observeAgentLink(g.grantId,e,{state:"running",revision:2,result:null});
  expect(ledger.get(run)?.state).toBe("cancelling");
  expect(()=>ledger.observeAgentLink(g.grantId,e,{state:"pending",revision:1,result:null})).toThrow(RuntimeDenied);
  ledger.observeAgentLink(g.grantId,e,{state:"unknown",revision:3,result:null});
  expect(ledger.get(run)?.state).toBe("interrupted");
  expect(()=>ledger.observeAgentLink(g.grantId,e,{state:"cancelled",revision:4,result:sealResult(g,e,"cancelled")})).toThrow(RuntimeDenied);
  expect(ledger.available).toBe(true);
});

it("binds the request and result to aliases, direction, grant and budget; unsigned completion is impossible",()=>{
  const e=incoming();
  const row={...e,state:"completed" as const,revision:3,result:sealResult(g,e,"completed","Private result")};
  expect(verify(g,row).status.state).toBe("completed");
  expect(()=>verify(g,{...row,result:null})).toThrow();
  expect(()=>verify(g,{...row,state:"unknown"})).toThrow();
  expect(()=>verify(g,{...row,direction:"toTako"})).toThrow();
  expect(()=>verify(g,{...row,child:randomUUID()})).toThrow();
  expect(()=>verify({...g,grantId:"c".repeat(21)},row)).toThrow();
  for (const changed of [{depth:2},{budget:3},{session:"private"},{grantId:g.grantId}]) {
    expect(pageSchema(g).safeParse({v:1,grantId:g.grantId,items:[{...row,...changed}]}).success).toBe(false);
  }
});

async function fixture(fetchImpl:typeof fetch=vi.fn<typeof fetch>()) {
  const store=new ConnectionStore(home);
  const [deviceId,expiresAt]=[g.deviceId,g.expiresAt];
  await store.edit(async(_,save)=>save({v:1,deviceId,expiresAt,token:"codeaw_"+"d".repeat(43),server:"https://relay.test",
    scopes:["presence:publish"],shares:[],selection:0,disconnecting:false,
    services:[{...g,scope:"commands:execute",grantId:"c".repeat(21)}]}));
  const config=CompanionSchema.parse({enabled:true,model:"example",baseUrl:"https://model.test",apiKey:"test-only"});
  const stream=vi.fn<typeof fetch>();
  const client=new ResponsesClient({baseUrl:config.baseUrl,apiKey:config.apiKey!,fetchImpl:stream});
  service=new AgentDelegations(home,ledger,{enabled:true,config,client:()=>client},
    (sessionId,run)=>sessionId===session.id && ledger.get(run)?.kind==="interactive",()=>{},fetchImpl);
  const agents=service;
  expect(agents.tools()).toEqual([]);
  await store.edit(async(c,save)=>save({...c!,services:[g]}));
  expect(agents.tools()).toEqual([]);
  const rpc=(body:object,id="paired"):Promise<any>=>agents.rpc(body,()=>true,id);
  return {store,agents,rpc,stream,config};
}

it("no elevation of a commands grant; sender-only, one-shot, fresh and non-scheduled tool registration",async()=>{
  const transport=vi.fn<typeof fetch>(async()=>Response.json({v:1,grantId:g.grantId,items:[]}));
  const {agents,rpc}=await fixture(transport);
  await rpc({action:"set",grantId:g.grantId,direction:"outgoing",enabled:true,revision:0});
  const tools=agents.tools();
  expect(tools).toHaveLength(4);
  expect(toolRegistry(tools,[],"chat",true).entries.size).toBe(0);
  expect([...toolRegistry(tools,[],"chat",false).entries.values()].every(t=>t.descriptor.approval==="always")).toBe(true);
  const submit=tools.find(t=>t.name==="tako_agent_delegate")!;
  const runId=createParent();
  transport.mockClear();
  await expect(submit.run({...message,budget:4},{...ctx,runId})).rejects.toThrow();
  await expect(submit.run(message,{...ctx,runId,scheduled:true})).rejects.toThrow();
  await expect(submit.run(message,{...ctx,runId:randomUUID()})).rejects.toThrow();
  expect(transport).not.toHaveBeenCalled();
  await rpc({action:"set",grantId:g.grantId,direction:"outgoing",enabled:false,revision:1});
  await expect(submit.run(message,{...ctx,runId})).rejects.toThrow();
});

it("burns a lost claim; no model call after stale preview, changed client, network interruption or duplicate approval",async()=>{
  const e=incoming();
  let claims=0;
  let state="pending",revision=1,result=null as string|null;
  const page=()=>({v:1,grantId:g.grantId,items:[{...e,state,revision,result}]});
  const {rpc,stream,config}=await fixture(async(url,init)=>{
    if (String(url).endsWith("/claim")) {
      claims++; state="running"; revision=2;
      throw new Error("receipt lost");
    }
    if (String(url).endsWith("/finish")) {
      const finish=JSON.parse(String(init?.body));
      state=finish.state; result=finish.result; revision++;
      return Response.json({v:1,grantId:g.grantId,item:page().items[0]});
    }
    return Response.json(page());
  });
  await rpc({action:"set",grantId:g.grantId,direction:"incoming",enabled:true,revision:0});
  const item=(await rpc({action:"list"})).review[0];
  const accept={action:"accept",key:e.key,grantId:g.grantId,review:item.review};
  await expect(rpc(accept,"different-client")).rejects.toThrow();
  config.model="changed";
  await expect(rpc(accept)).rejects.toThrow();
  config.model="example";
  await rpc(accept);
  await rpc({action:"list"});
  await expect(rpc(accept)).rejects.toThrow();
  expect(claims).toBe(1);
  expect(state).toBe("unknown");
  expect(stream).not.toHaveBeenCalled();
  expect(ledger.remoteWorks(g.grantId)).toHaveLength(1);
});
