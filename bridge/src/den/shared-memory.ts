import { z } from "zod";
import { ConnectionStore, serviceGrant } from "./connection.js";
import { DenError } from "./publisher.js";
import { serviceRequest } from "./services.js";

const uuid = z.uuidv4().refine(s => s === s.toLowerCase());
const grantId = z.string().regex(/^[a-z0-9]{21}$/);
const kind = z.enum(["memory", "preference", "identity"]);
const side = z.enum(["codeaw", "tako"]);
const revision = z.int().min(1).max(33);
const time = z.int().positive().max(8_640_000_000_000_000);
const text = z.string().min(1).max(480).refine(s => s === s.trim() &&
  !/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/.test(s));
const record = z.strictObject({
  id: uuid, revision, kind, value: text.nullable(), author: side, origin: side, linked: z.boolean(), updatedAt: time,
}).refine(r => (r.kind !== "identity" || (r.value?.length ?? 0) <= 40) && (!r.linked || r.value !== null));
const listing = z.strictObject({
  v: z.literal(1), grantId, deviceId: grantId, expiresAt: time,
  records: z.array(record).max(64),
}).refine(d => new Set(d.records.map(r => r.id)).size === d.records.length);
const audit = z.strictObject({
  v: z.literal(1), grantId, id: uuid, history: z.array(z.strictObject({
    revision, author: side, updatedAt: time, action: z.enum(["put", "delete"]),
  })).min(1).max(33),
});
const common = { v: z.literal(1), grantId, id: uuid };
const edit = z.discriminatedUnion("action", [
  z.strictObject({ ...common, action: z.literal("put"), expected: z.int().min(0).max(31), operation: uuid, kind, value: text }),
  z.strictObject({ ...common, action: z.literal("delete"), expected: z.int().min(1).max(32), operation: uuid }),
  z.strictObject({ ...common, action: z.literal("accept"), expected: z.int().min(1).max(32) }),
]).refine(v => v.action !== "put" || v.kind !== "identity" || v.value.length <= 40);
const ack = z.strictObject({ ...common, revision });
const fail = (): never => { throw new Error("Shared item unavailable"); };

/** Foreground user RPCs only. The shared collection has no filesystem, local
 * memory, persona or model privileges. Never replay an uncertain write. */
export class DenSharedMemory {
  private readonly store: ConnectionStore;
  private readonly controller = new AbortController();

  constructor(home: string, private readonly fetchImpl = fetch) {
    this.store = new ConnectionStore(home);
  }

  stop() { this.controller.abort(); }

  private active() {
    const c = this.store.read();
    const grant = serviceGrant(c, "memory:sync");
    if (!c || !grant || this.controller.signal.aborted) return fail();
    return { grant, server: c.server };
  }

  async rpc(method: "status" | "list" | "history" | "change", params: unknown) {
    const { grant, server } = this.active();
    const { grantId: id, deviceId, expiresAt, token } = grant;
    if (method === "status") {
      z.strictObject({}).parse(params);
      return { server, deviceId, grantId: id, expiresAt };
    }
    const change = method === "change" ? edit.parse(params) : undefined;
    const history = method === "history" ? z.strictObject({ grantId, id: uuid }).parse(params) : undefined;
    const request = change ?? history ?? z.strictObject({ grantId }).parse(params);
    if (request.grantId !== id) return fail();
    const endpoint = history ? "memory/" + history.id + "/history" : "memory";
    let result: unknown;
    try {
      result = await serviceRequest(server, endpoint, token, change ? "POST" : "GET",
        change, this.fetchImpl, this.controller.signal, 196608);
    } catch (e) {
      if (e instanceof DenError && e.reason === "conflict") return { conflict: true };
      return fail();
    }
    const current = this.active();
    if (current.server !== server || current.grant.grantId !== id || current.grant.deviceId !== deviceId ||
        current.grant.token !== token) return fail();
    if (change) {
      const response = ack.parse(result);
      if (response.grantId !== id || response.id !== change.id ||
          response.revision !== change.expected + (change.action === "accept" ? 0 : 1)) return fail();
      return response;
    }
    if (history) {
      const data = audit.parse(result);
      if (data.grantId !== id || data.id !== history.id) return fail();
      return data;
    }
    const data = listing.parse(result);
    if (data.grantId !== id || data.deviceId !== deviceId || data.expiresAt !== expiresAt) return fail();
    return data;
  }
}
