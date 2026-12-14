import { z } from "zod";
import { type AgentRequest, type AgentState, type AgentStatus } from "../runtime/agent-links.js";
import { open, seal } from "./commands.js";
import type { ServiceGrant } from "./connection.js";

const id = z.uuidv4().refine(s => s === s.toLowerCase());
const box = z.string().min(40).max(16384).base64()
  .refine(s => Buffer.from(s, "base64").toString("base64") === s);
const text = (limit: number) => z.string().max(limit).refine(s => !!s.trim() && !s.includes("\0"));
export const task = z.strictObject({ kind: z.enum(["text","question"]), text: text(1000) });
export const envelope = z.strictObject({
  key:id, parent:id, root:id, child:id, direction:z.enum(["toTako","toCodeaw"]),
  depth:z.literal(1), expiresAt:z.int().positive(), budget:z.literal(1), box,
});
const row = envelope.extend({
  state:z.enum(["pending","running","completed","declined","unknown","cancelled","expired","cancelling"]),
  revision:z.int().min(1).max(4), result:box.nullable(),
});
const response = (g:ServiceGrant) => z.strictObject({v:z.literal(1), grantId:z.literal(g.grantId)});
export const pageSchema = (g:ServiceGrant) => response(g).extend({items:z.array(row).max(8)});
export const itemSchema = (g:ServiceGrant) => response(g).extend({item:row});

export function fields(e:Omit<AgentRequest,"box">, state?:AgentState) {
  return [state ? "delegate-result" : "delegate",e.key,e.parent,e.root,e.child,e.direction,e.depth,
    e.expiresAt,e.budget,...(state ? [state]:[])];
}
export function sealResult(g:ServiceGrant,e:AgentRequest,state:AgentState,answer="") {
  return box.parse(seal(g,fields(e,state),{text:answer}));
}
export function readTask(g:ServiceGrant,e:AgentRequest) {
  const data = task.parse(open(g,fields(e),e.box));
  if (e.direction === "toCodeaw" && data.kind !== "text") throw new Error("Unsupported leaf");
  return data;
}
export function readResult(g:ServiceGrant,e:AgentRequest,status:AgentStatus) {
  if (!status.result) return;
  const data = open(g,fields(e,status.state),status.result);
  return z.strictObject({text:status.state === "completed" ? text(4096) : z.literal("")}).parse(data).text;
}
export type Observed = ReturnType<typeof verify>;
export function verify(g:ServiceGrant,r:z.infer<typeof row>,expected?:AgentRequest) {
  const {state,revision,result,...e} = r;
  if (e.root !== e.parent || new Set([e.key,e.parent,e.child]).size !== 3 ||
      e.expiresAt > Math.min(g.expiresAt,Date.now()+120000) ||
      (expected && JSON.stringify(e)!==JSON.stringify(expected))) throw new Error("Invalid agent envelope");
  const valid = {pending:[1], running:[2], completed:[3], declined:[2], unknown:[3,4], cancelling:[3],
    cancelled:[2,4], expired:[2]};
  const signed = state === "completed" || state === "declined" || (state === "cancelled" && revision === 4);
  if (!valid[state].includes(revision) || (state !== "unknown" && !!result !== signed)) throw new Error("Invalid receipt");
  const status = {state,revision,result};
  readTask(g,e);
  readResult(g,e,status);
  return { e, status };
}
