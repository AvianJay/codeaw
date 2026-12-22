import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import nacl from "tweetnacl";
import { z } from "zod";
import { writeFileAtomic } from "../util/paths.js";
import { bridgeId, type Identity, type Link } from "./identity.js";

export const RPC_PATH = "/api/subbridges/rpc";
export const MAX_BOX = 2 * 1024 * 1024;
const windowMs = 60_000;
const packet = z.object({ from: bridgeId, nonce: z.string().regex(/^[a-f0-9]{48}$/), box: z.string().max(MAX_BOX) });
const message = z.object({
  protocol: z.literal("codeaw.peer/1"), from: bridgeId, to: bridgeId, id: z.string().uuid(),
  kind: z.enum(["request", "response"]), generation: z.uuid().optional(), time: z.int(), body: z.unknown(),
});
type Message = z.infer<typeof message>;

function seal(identity: Identity, peer: Link, id: string, kind: Message["kind"], body: unknown) {
  const nonce = crypto.randomBytes(nacl.box.nonceLength);
  const from = identity.bridgeId;
  const clear = Buffer.from(JSON.stringify({
    protocol: "codeaw.peer/1", from, to: peer.bridgeId, id, kind, generation: peer.generation, time: Date.now(), body,
  }));
  if (clear.length > 1_500_000) throw new Error("Peer message too large");
  const bytes = nacl.box(clear, nonce, Buffer.from(peer.publicKey, "hex"), identity.keys.secretKey);
  return { from, nonce: nonce.toString("hex"), box: Buffer.from(bytes).toString("base64") };
}

function open(identity: Identity, peer: Link, data: z.infer<typeof packet>, kind: Message["kind"]) {
  if (data.from !== peer.bridgeId) throw new Error("Invalid sender");
  const bytes = nacl.box.open(Buffer.from(data.box, "base64"), Buffer.from(data.nonce, "hex"),
    Buffer.from(peer.publicKey, "hex"), identity.keys.secretKey);
  if (!bytes) throw new Error("Unauthenticated");
  const value = message.parse(JSON.parse(Buffer.from(bytes).toString("utf8")));
  if (value.kind !== kind || value.from !== peer.bridgeId || value.to !== identity.bridgeId || value.generation !== peer.generation ||
      Math.abs(value.time - Date.now()) > windowMs) throw new Error("Invalid peer message");
  return value;
}

// Claim before dispatch, including across a Bridge restart. Application-level
// retries get a new transport id but reuse the MCP mutation id.
function claim(identity: Identity, request: Message) {
  const file = path.join(identity.directory, `${request.from}.seen`);
  const seen: Record<string, number> = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  const now = Date.now();
  for (const [key, expires] of Object.entries(seen)) if (expires < now) delete seen[key];
  if (seen[request.id] || Object.keys(seen).length >= 2048) throw new Error("Duplicate or too many requests");
  seen[request.id] = request.time + windowMs;
  writeFileAtomic(file, JSON.stringify(seen));
}

export async function receive(identity: Identity, input: unknown, dispatch: (peer: Link, body: unknown) => Promise<unknown>) {
  const data = packet.parse(input);
  const current = identity.find(data.from);
  const peer = current ?? identity.withdrawn(data.from);
  if (!peer) throw new Error("Untrusted");
  const request = open(identity, peer, data, "request");
  if (!current) {
    z.strictObject({ op: z.literal("unlink"), version: z.literal(1) }).parse(request.body);
    return seal(identity, peer, request.id, "response", {});
  }
  claim(identity, request);
  const result = await dispatch(peer, request.body);
  return seal(identity, peer, request.id, "response", result);
}

async function boundedJson(res: Response): Promise<unknown> {
  if (!res.ok || !res.body) throw new Error("Peer unavailable or not authorized");
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if ((size += value.length) > MAX_BOX) {
      await reader.cancel();
      throw new Error("Peer response too large");
    }
    chunks.push(value);
  }
}

export async function send(identity: Identity, peer: Link, body: unknown, timeout: number, stopping: AbortSignal) {
  const id = crypto.randomUUID();
  const packetBody = seal(identity, peer, id, "request", body);
  const url = new URL(peer.urls[0]);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  url.pathname = RPC_PATH;
  const res = await fetch(url, {
    method: "POST", redirect: "error", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(packetBody), signal: AbortSignal.any([stopping, AbortSignal.timeout(timeout)]),
  });
  const reply = open(identity, peer, packet.parse(await boundedJson(res)), "response");
  if (reply.id !== id) throw new Error("Mismatched response");
  return reply.body;
}
