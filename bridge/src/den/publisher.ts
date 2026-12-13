import { z } from "zod";
import type { Run } from "../runtime/runs.js";
import { ConnectionStore, denServer, grantSchema, type Connection } from "./connection.js";

export type VisibleRun = Pick<Run, "kind" | "state" | "revision" | "attempt" | "createdAt" | "updatedAt"> & { attention?: "input" | "approval" | "quota" };
const fields = z.strictObject({
  id: z.uuidv4(),
  kind: z.enum(["interactive", "scheduled", "background", "delegated", "observed"]),
  state: z.enum(["queued", "running", "waiting", "paused", "cancelling", "completed", "failed", "cancelled", "interrupted"]),
  attention: z.enum(["input", "approval", "quota"]).optional(),
  revision: z.int().positive(), attempt: z.int().nonnegative(),
  createdAt: z.int().nonnegative(), updatedAt: z.int().nonnegative(),
});

/** Explicit allow-list on both sides. A later addition to Run or RunEvent is
 * local by default, including titles, reasons, tool or memory data and IDs. */
export function projection(c: Connection, agents: string[], read: (id: string) => VisibleRun | undefined) {
  if (c.disconnecting || (c.shares.length && c.scopes.length !== 2)) throw new Error("No grant");
  const runs = [];
  for (const { alias, runId } of c.shares) {
    const local = read(runId);
    if (!local) continue; // forgotten locally; the full snapshot withdraws it
    const { kind, state, revision, attempt, createdAt, updatedAt } = local;
    const safe = fields.safeParse({ id: alias, kind, state, revision, attempt, createdAt, updatedAt,
      ...(local.attention ? { attention: local.attention } : {}) });
    if (!safe.success) throw new Error("Invalid run summary");
    runs.push(safe.data);
  }
  return {
    v: 1, selection: c.selection, runs,
    agents: ["companion", "claude", "codex"].filter(id => agents.includes(id)).map(id => id === "companion" ? "personal" : id),
  };
}

type Result = "disabled" | "pending" | "published" | "expired" | "revoked" | "conflict" | "unreachable" | "rejected" | "invalid-local";
export class DenError extends Error {
  constructor(readonly reason: Result) { super("Den: " + reason); }
}

async function request(server: string, operation: "claim" | "publish" | "withdraw" | "revoke", body: unknown,
  token: string | undefined, fetchImpl: typeof fetch, signal?: AbortSignal) {
  const method = { claim: "POST", publish: "PUT", withdraw: "POST", revoke: "DELETE" }[operation];
  const endpoint = { claim: "claim", publish: "self", withdraw: "self/withdraw", revoke: "self" }[operation];
  const timeout = AbortSignal.timeout(8_000);
  try {
    const res = await fetchImpl(denServer(server) + "/v1/codeaw/" + endpoint, {
      method, redirect: "error", cache: "no-store", signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    // Never interpolate a response, server-supplied exception, URL or token in
    // diagnostics. Even a well-formed response is data, never a command.
    if (res.status !== 200 || !res.body) {
      await res.body?.cancel();
      throw new DenError(res.status === 401 ? "revoked" : res.status === 409 ? "conflict" :
        res.status >= 500 || res.status === 429 ? "unreachable" : "rejected");
    }
    const reader = res.body.getReader();
    let size = 0;
    const chunks: Uint8Array[] = [];
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        if (size > 4096) throw new DenError("rejected");
        chunks.push(part.value);
      }
    } finally { await reader.cancel(); }
    const json: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (operation !== "claim" && !z.strictObject({ v: z.literal(1), ok: z.literal(true) }).safeParse(json).success) {
      throw new DenError("rejected");
    }
    return json;
  } catch (e) { throw e instanceof DenError ? e : new DenError("unreachable"); }
}

export async function claim(server: string, code: string, fetchImpl = fetch): Promise<Connection> {
  server = denServer(server);
  code = code.toUpperCase().replace(/[- ]/g, "");
  if (!/^[A-HJ-NP-Z2-9]{12}$/.test(code)) throw new Error("Expected a one-time Codeaw code from Tako");
  const grant = grantSchema.safeParse(await request(server, "claim", { v: 1, code }, undefined, fetchImpl));
  if (!grant.success || grant.data.expiresAt <= Date.now()) throw new DenError("rejected");
  return { ...grant.data, server, selection: 0, shares: [], disconnecting: false };
}

export async function withdraw(c: Connection, fetchImpl = fetch) {
  await request(c.server, "withdraw", { v: 1, selection: c.selection, keep: c.shares.map(s => s.alias) }, c.token, fetchImpl);
}

export async function revoke(c: Connection, fetchImpl = fetch) {
  try { await request(c.server, "revoke", undefined, c.token, fetchImpl); }
  catch (e) { if (!(e instanceof DenError && e.reason === "revoked")) throw e; }
}

/** An optional outbound-only publisher. It has no admission, control, ACP,
 * filesystem, MCP or provider methods and cannot start a model turn. */
export class DenPublisher {
  private readonly store: ConnectionStore;
  private readonly stopSignal = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  private pending?: Promise<void>;
  private refreshRequested = false;
  private failures = 0;
  private result: Result = "disabled";
  private readonly trace: { at: number; result: Result; runs: number }[] = [];
  private lastSuccess?: number;

  constructor(home: string, private agents: () => string[], private read: (runId: string) => VisibleRun | undefined,
    private fetchImpl: typeof fetch = fetch) {
    this.store = new ConnectionStore(home);
  }

  /** Bounded, device-local transport diagnostics, separate from Run outcome. */
  status() {
    return { result: this.result, lastSuccess: this.lastSuccess, recent: this.trace.slice() };
  }

  refresh(): Promise<void> {
    if (this.stopSignal.signal.aborted) return Promise.resolve();
    if (this.pending) {
      this.refreshRequested = true;
      return this.pending;
    }
    this.pending = this.flush().finally(() => { this.pending = undefined; });
    return this.pending;
  }

  // A CLI grant edit racing an older heartbeat must observe its own snapshot,
  // not falsely report success from the already in-flight request.
  private async flush() {
    do {
      clearTimeout(this.timer);
      this.refreshRequested = false;
      await this.publish();
    } while (this.refreshRequested && !this.stopSignal.signal.aborted);
  }

  stop(): void {
    clearTimeout(this.timer);
    this.stopSignal.abort();
  }

  private record(result: Result, runs = 0) {
    this.result = result;
    if (result === "published") this.lastSuccess = Date.now();
    this.trace.push({ at: Date.now(), result, runs });
    if (this.trace.length > 16) this.trace.shift();
  }

  private async publish() {
    const signal = this.stopSignal.signal;
    try {
      const c = this.store.read();
      if (!c || c.disconnecting) { this.record("disabled"); return; }
      if (c.expiresAt <= Date.now()) { this.record("expired"); return; }
      this.result = "pending";
      const payload = projection(c, this.agents(), this.read);
      await request(c.server, "publish", payload, c.token, this.fetchImpl, signal);
      this.failures = 0;
      this.record("published", payload.runs.length);
    } catch (e) {
      if (signal.aborted) return;
      this.record(e instanceof DenError ? e.reason : "invalid-local");
      if (this.result === "revoked" || this.result === "expired") return;
      this.failures = Math.min(5, this.failures + 1);
    }
    // Full, idempotent projection after a gap. No replay of prompts or effects.
    if (!signal.aborted) {
      this.timer = setTimeout(() => void this.refresh(), this.failures ? 5_000 * 2 ** this.failures : 30_000);
      this.timer.unref();
    }
  }
}
