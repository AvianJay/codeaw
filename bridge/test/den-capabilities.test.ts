import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { toolRegistry } from "../src/companion/registry.js";
import type { ToolContext } from "../src/companion/tools.js";
import { connectedTools } from "../src/den/capabilities.js";
import { ConnectionStore,type Connection,type ServiceGrant } from "../src/den/connection.js";

const roots:string[]=[];
const expiresAt=Date.now()+3600000;
const service:ServiceGrant={v:1,deviceId:"d".repeat(21),grantId:"c".repeat(21),scope:"connectors:invoke",expiresAt,token:"codsvc_"+"c".repeat(43)};
const mobile:ServiceGrant={...service,grantId:"m".repeat(21),scope:"mobile:request",mobileKey:"a".repeat(43),token:"codsvc_"+"m".repeat(43)};
const ctx={runId:randomUUID(),sessionId:"session:one",signal:new AbortController().signal} as ToolContext;
async function fixture(services:ServiceGrant[]=[]){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"codeaw-capabilities-"));
  roots.push(home);
  const c:Connection={v:1,deviceId:service.deviceId,server:"https://relay.invalid",shares:[],
    selection:0,disconnecting:false,scopes:["presence:publish"],expiresAt,token:"codeaw_"+"p".repeat(43),services};
  const store=new ConnectionStore(home);
  await store.edit(async(_,save)=>{save(c);});
  return {home,c,store};
}
afterEach(()=>{for(const dir of roots.splice(0))fs.rmSync(dir,{recursive:true,force:true});});

it("advertises no implicit tools; each grant is separate, requires one-shot review and never enters scheduled runs",async()=>{
  const {home,c,store}=await fixture();
  const transport=vi.fn<typeof fetch>();
  expect(connectedTools(home,transport)).toEqual([]);
  await store.edit(async(_,save)=>{save({...c,services:[mobile]});});
  const list=connectedTools(home,transport);
  expect(list.map(t=>t.name)).toEqual(["tako_capabilities","tako_request","tako_request_status"]);
  expect(toolRegistry(list,[],"chat",true).entries.size).toBe(0);
  expect([...toolRegistry(list,[],"chat",false).entries.values()].every(e=>e.descriptor.approval==="always")).toBe(true);
  await store.edit(async(_,save)=>{save(c);});
  await expect(list[0].run({},ctx)).rejects.toThrow(/unconfirmed/);
  expect(transport).not.toHaveBeenCalled();
});

it("uses only a scoped endpoint and current grant; tickets are isolated by local chat",async()=>{
  const {home}=await fixture([service]);
  let key="",expiresAt=0;
  const transport=vi.fn<typeof fetch>(async(url,opts)=>{
    expect(String(url)).toMatch(/^https:\/\/relay\.invalid\/v1\/codeaw\/self\/connectors/);
    expect(opts?.redirect).toEqual("error");
    expect(new Headers(opts?.headers).get("authorization")).toEqual("Bearer "+service.token);
    if(opts?.method==="POST"){
      const data=JSON.parse(String(opts.body));
      expect(opts.body).not.toContain(ctx.sessionId);
      expect(opts.body).not.toContain(ctx.runId);
      key=data.key;expiresAt=data.expiresAt;
    }
    return Response.json({v:1,grantId:service.grantId,key,expiresAt,digest:"a".repeat(64),revision:1,state:"pending"});
  });
  const tools=connectedTools(home,transport);
  const submit=tools.find(t=>t.name==="den_connector_request")!;
  const read=tools.find(t=>t.name==="den_connector_status")!;
  const data={connectorId:"notes",tool:"echo",signature:"a".repeat(64),arguments:{text:"hello"}};
  await expect(submit.run({...data,endpoint:"https://invalid"},ctx)).rejects.toThrow();
  await expect(submit.run(data,{...ctx,scheduled:true})).rejects.toThrow();
  expect(transport).not.toHaveBeenCalled();
  const {ticket}=JSON.parse((await submit.run(data,ctx)).text).untrustedData;
  await expect(read.run({ticket},{...ctx,sessionId:"session:two"})).rejects.toThrow();
  expect(transport).toHaveBeenCalledTimes(1);
  expect((await read.run({ticket},ctx)).text).toContain("pending");
  expect(transport).toHaveBeenCalledTimes(2);
});
