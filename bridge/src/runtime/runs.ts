import { RuntimeDenied, reserve, budgetView, startAttempt, charge, report, type Policy, type providerFailure } from "./budget.js";
import { Controls, reconcileLost } from "./controls.js";
import { logger } from "../util/log.js";
import type { SessionMeta } from "../session/types.js";
import { migrate, openDatabase, transaction, type Database } from "./sqlite.js";

const log = logger("runs");
type Kind = "interactive" | "scheduled" | "background" | "delegated" | "observed";
type State = "queued" | "running" | "waiting" | "paused" | "cancelling" | "completed" | "failed" | "cancelled" | "interrupted";
type Reason = ReturnType<typeof providerFailure> | "budget" | "timeout" | "approval" | "input" | "quota" | "blocked" | "superseded" | "shutdown" | "restart" | "disconnected";
type Session = Pick<SessionMeta, "id" | "agentId" | "backendId">;
interface Links {
  parentRunId?: string;
  /** A qualified parent on another Bridge. Not a local FK or a local authority. */
  peerSourceSessionId?: string;
  originRunId?: string;
  scheduleId?: string;
  taskId?: string;
  occurrenceId?: string;
  nativeTurnId?: string;
}
export interface Run extends Links {
  schemaVersion: 1;
  ownerRuntimeId: string;
  runId: string;
  rootRunId: string;
  kind: Kind;
  sessionId: string;
  agentId: string;
  backendId: string;
  promptId: string;
  turnId?: string;
  attempt: number;
  state: State;
  reason?: Reason;
  revision: number;
  delivery?: "silent";
  createdAt: number;
  startedAt?: number;
  updatedAt: number;
  endedAt?: number;
}
export interface RunEvent {
  v: 1;
  eventId: string;
  type: `run.${Exclude<State, "queued" | "running"> | "created" | "started" | "resumed" | "steered"}`;
  ownerRuntimeId: string;
  runId: string;
  rootRunId: string;
  parentRunId?: string;
  sessionId: string;
  turnId?: string;
  seq: number;
  revision: number;
  occurredAt: number;
  visibility: "local";
  payload: Pick<Run, "kind" | "state" | "reason" | "delivery" | "promptId" | "attempt">;
}

const transitions: Record<State, State[]> = {
  queued: ["running", "cancelled", "failed", "interrupted"],
  running: ["waiting", "paused", "cancelling", "completed", "cancelled", "failed", "interrupted"],
  waiting: ["running", "paused", "cancelling", "completed", "cancelled", "failed", "interrupted"],
  paused: ["running", "cancelled", "failed"],
  cancelling: ["completed", "cancelled", "failed", "interrupted"],
  completed: [], failed: [], cancelled: [], interrupted: [],
};

/** Single writer for run state, reservations and decisions. No provider calls from transactions. */
export class RunLedger {
  private db?: Database;
  private owner = "";
  get available(): boolean { return !!this.db; }

  readonly controls = new Controls(fn => this.access(db => transaction(db, () => fn(db))));

  constructor(dataDir: string, private readonly policy: Policy = {}) {
    try {
      const db = this.db = openDatabase(dataDir);
      migrate(db);
      const owner = db.prepare("SELECT owner FROM runtime").get()?.owner;
      if (typeof owner !== "string" || !owner) throw new Error("Missing runtime identity");
      this.owner = owner;
      this.interrupt("restart");
    } catch (error) { this.disable(error); }
  }

  private disable(error: unknown): void {
    log.warn(`Run recording unavailable: ${error instanceof Error ? error.message : "storage error"}`);
    this.close();
  }

  private access<T>(fn: (db: Database) => T): T | undefined {
    if (!this.db) return;
    try { return fn(this.db); }
    catch (error) {
      if (error instanceof RuntimeDenied) throw error;
      this.disable(error);
    }
  }

  private interrupt(reason: "restart" | "shutdown"): void {
    this.access(db => transaction(db, () => {
      reconcileLost(db);
      const active = db.prepare("SELECT snapshot FROM runs WHERE state IN ('queued','running','waiting','cancelling')").all();
      for (const row of active) {
        const run: Run = JSON.parse(String(row.snapshot));
        this.change(db, run, "interrupted", reason);
      }
    }));
  }

  close(): void {
    const db = this.db;
    this.db = undefined;
    try { db?.close(); } catch { log.warn("Could not close runtime storage"); }
  }

  shutdown(): void { this.interrupt("shutdown"); this.close(); }

  private read(db: Database, id: string): Run | undefined {
    const row = db.prepare("SELECT snapshot FROM runs WHERE id=?").get(id);
    return row ? JSON.parse(String(row.snapshot)) : undefined;
  }

  private input(db: Database, session: string, prompt: string): Run | undefined {
    const row = db.prepare("SELECT run FROM inputs WHERE session=? AND prompt=?").get(session, prompt);
    return row ? this.read(db, String(row.run)) : undefined;
  }

  find(session: string, prompt: string): Run | undefined {
    return this.access(db => this.input(db, session, prompt));
  }

  private write(db: Database, run: Run, type: RunEvent["type"], input?: string): void {
    run.revision++;
    db.prepare(`INSERT INTO runs(id,session,state,snapshot) VALUES (?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET state=excluded.state,snapshot=excluded.snapshot`)
      .run(run.runId, run.sessionId, run.state, JSON.stringify(run));
    if (input) db.prepare("INSERT INTO inputs VALUES (?,?,?)").run(run.sessionId, input, run.runId);
    const { ownerRuntimeId, runId, rootRunId, parentRunId, sessionId, turnId, revision, kind, state, reason, delivery, attempt } = run;
    const event: RunEvent = {
      v: 1, eventId: crypto.randomUUID(), type, ownerRuntimeId, runId, rootRunId, parentRunId, sessionId, turnId,
      seq: revision, revision, occurredAt: run.updatedAt, visibility: "local",
      payload: { kind, state, reason, delivery, attempt, promptId: input ?? run.promptId },
    };
    db.prepare("INSERT INTO events VALUES (?,?,?)").run(runId, revision, JSON.stringify(event));
  }

  create(session: Session, promptId: string, kind: Kind, links: Links = {}, high?: boolean, source?: string): string | undefined {
    return this.access(db => transaction(db, () => {
      const existing = this.input(db, session.id, promptId);
      if (existing) return existing.runId;
      if (links.peerSourceSessionId && (kind !== "delegated" || !links.parentRunId ||
        !/^b_[0-9a-f]{32}\/[0-9a-f-]{36}$/.test(links.parentRunId) ||
        !links.peerSourceSessionId.startsWith(links.parentRunId.slice(0, 35)))) {
        throw new RuntimeDenied("Invalid remote parent");
      }
      const parent = links.parentRunId && !links.peerSourceSessionId ? this.read(db, links.parentRunId) : undefined;
      const runId = crypto.randomUUID(), now = Date.now();
      const run: Run = {
        ...links, schemaVersion: 1, ownerRuntimeId: this.owner, runId,
        rootRunId: parent?.rootRunId ?? (links.peerSourceSessionId ? links.parentRunId : undefined) ?? runId,
        sessionId: session.id, agentId: session.agentId, backendId: session.backendId, promptId, kind,
        attempt: 0, revision: 0, state: "queued", createdAt: now, updatedAt: now,
      };
      this.write(db, run, "run.created", promptId);
      reserve(db, run, parent, this.policy, high, source);
      return runId;
    }));
  }

  private change(db: Database, run: Run, state: Exclude<State, "queued">, reason?: Reason, silent?: boolean, retry?: string): void {
    const previous = run.state;
    if (!transitions[previous].includes(state)) return;
    const now = Date.now();
    if (state === "running" && previous !== "waiting") {
      run.turnId = crypto.randomUUID();
      run.startedAt ??= now;
      run.attempt++;
      if (retry) run.promptId = retry;
    }
    run.state = state;
    run.reason = reason;
    run.updatedAt = now;
    if (!transitions[state].length || state === "paused") reconcileLost(db, run.runId);
    if (!transitions[state].length) run.endedAt = now;
    if (silent) run.delivery = "silent";
    this.write(db, run, state === "running" ? previous === "queued" ? "run.started" : "run.resumed" : `run.${state}`, retry);
  }

  transition(id: string | undefined, state: Exclude<State, "queued">, reason?: Reason, silent?: boolean): void {
    if (!id) return;
    this.access(db => transaction(db, () => {
      const run = this.read(db, id);
      if (state === "running" && run?.state !== "waiting") return;
      if (run) this.change(db, run, state, reason, silent);
    }));
  }

  start(id: string, prompt: string, retryOf?: string): string | undefined {
    return this.access(db => transaction(db, () => {
      const run = this.read(db, id);
      if (run?.state !== (retryOf ? "paused" : "queued") || run.promptId !== (retryOf ?? prompt)) return;
      // v1 only stored lifecycle events. Backfill paused roots on first use;
      // never give an orphaned delegated run a new independent allocation.
      if (!db.prepare("SELECT 1 FROM allocations WHERE run=?").get(id)) {
        if (run.kind === "delegated") throw new RuntimeDenied("Missing parent budget");
        reserve(db, run, undefined, this.policy);
      }
      startAttempt(db, run, this.policy);
      this.change(db, run, "running", undefined, false, retryOf ? prompt : undefined);
      return run.runId;
    }));
  }

  steer(id: string | undefined, prompt: string): void {
    if (!id) return;
    this.access(db => transaction(db, () => {
      const run = this.read(db, id);
      if (!run || this.input(db, run.sessionId, prompt)) return;
      // A provider may acknowledge injection after the turn already settled.
      run.updatedAt = Date.now();
      this.write(db, run, "run.steered", prompt);
    }));
  }

  forget(session: string): void {
    this.access(db => transaction(db, () => {
      db.prepare("DELETE FROM approvals WHERE sessionId=?").run(session);
      db.prepare("DELETE FROM operations WHERE sessionId=? AND status!='unknown'").run(session);
      db.prepare("DELETE FROM runs WHERE session=?").run(session);
      db.exec("DELETE FROM budgets WHERE id NOT LIKE 'legacy:%' AND NOT EXISTS (SELECT 1 FROM allocations WHERE budget=budgets.id)");
    }));
  }

  get(id: string) { return this.access(db => this.read(db, id)); }

  latest(session: string): Run | undefined {
    return this.access(db => {
      const row = db.prepare("SELECT snapshot FROM runs WHERE session=? ORDER BY ordinal DESC LIMIT 1").get(session);
      return row ? JSON.parse(String(row.snapshot)) : undefined;
    });
  }

  /** Commit BEFORE dispatch. Ambiguous outcomes stay reserved even across restarts. */
  beginPeerRequest(id: string, hash: string) {
    return this.access(db => transaction(db, () => {
      const previous = db.prepare("SELECT digest,receipt FROM peer_requests WHERE id=?").get(id);
      if (previous) {
        if (previous.digest !== hash) throw new RuntimeDenied("Remote mutationId reused for different arguments");
        if (!previous.receipt) throw new RuntimeDenied("Remote request already attempted; inspect before retrying");
        return { receipt: JSON.parse(String(previous.receipt)) as Record<string, unknown> };
      }
      db.prepare("INSERT INTO peer_requests(id,digest) VALUES (?,?)").run(id, hash);
      return { receipt: undefined };
    }));
  }

  completePeerRequest(id: string, receipt: Record<string, unknown>) {
    return this.access(db => {
      db.prepare("UPDATE peer_requests SET receipt=? WHERE id=?").run(JSON.stringify(receipt), id);
      return true;
    });
  }

  /** Charge the initiating root for a child even if contact is lost during admission.
   * Concurrency, time and actual model/tool consumption belong to the executing node. */
  reservePeerChild(parent: string, id: string, hash: string) {
    return this.access(db => transaction(db, () => {
      const prior = db.prepare("SELECT parent,digest FROM peer_children WHERE id=?").get(id);
      if (prior) {
        if (prior.digest !== hash) throw new RuntimeDenied("Remote mutationId already used");
        return String(prior.parent);
      }
      const run = this.read(db, parent);
      if (!run || run.kind !== "interactive" || !["running", "waiting"].includes(run.state)) {
        throw new RuntimeDenied("Expected an active interactive root");
      }
      const max = this.policy.children ?? 3;
      if (this.policy.workers === 0 || !db.prepare(`UPDATE budgets SET children=children+1
          WHERE id=? AND children<? AND cancelled=0 AND deadline>? RETURNING id`).get(parent, max, Date.now())) {
        throw new RuntimeDenied("Root child budget exhausted, disabled or expired");
      }
      db.prepare("INSERT INTO peer_children(id,digest,parent) VALUES (?,?,?)").run(id, hash, parent);
      return parent;
    }));
  }

  acceptPeerChild(id: string, runId: string, sessionId: string) {
    return this.access(db => {
      db.prepare("UPDATE peer_children SET child=?,session=? WHERE id=?").run(runId, sessionId, id);
      return true;
    });
  }

  budget(id: string) { return this.access(db => budgetView(db, id)); }

  consume(id: string, dimension: "models" | "tools", count = 1) {
    const ok = this.access(db => transaction(db, () => { charge(db, id, dimension, this.policy, count); return true; }));
    if (!ok) throw new RuntimeDenied("Runtime storage unavailable");
  }

  report(id: string, tokens?: number) { this.access(db => report(db, id, tokens)); }

  cancelTree(id: string) {
    return this.access(db => transaction(db, () => {
      const run = this.read(db, id);
      if (!run) return [];
      if (run.kind !== "delegated") db.prepare("UPDATE budgets SET cancelled=1 WHERE id=?").run(id);
      const children = db.prepare("SELECT snapshot FROM runs JOIN allocations ON allocations.run=runs.id WHERE parent=?").all(id);
      return [run, ...children.map((r): Run => JSON.parse(String(r.snapshot)))];
    }));
  }

  related(run: Run) {
    return this.access(db => {
      const parent = run.parentRunId ? this.read(db, run.parentRunId) : undefined;
      const origin = run.originRunId ? this.read(db, run.originRunId) : undefined;
      const children = db.prepare(`SELECT snapshot FROM runs JOIN allocations ON allocations.run=runs.id
        WHERE parent=? ORDER BY ordinal`).all(run.runId).map((row): Run => JSON.parse(String(row.snapshot)));
      const peerChildren = db.prepare("SELECT id AS request,child AS runId,session AS sessionId FROM peer_children WHERE parent=?").all(run.runId);
      return { parent, origin, children, ...(peerChildren.length && { peerChildren }) };
    });
  }

  list(session: string | undefined, before = Number.MAX_SAFE_INTEGER) {
    return this.access(db => {
      const rows = session === undefined
        ? db.prepare("SELECT ordinal,snapshot FROM runs WHERE ordinal<? ORDER BY ordinal DESC LIMIT 51").all(before)
        : db.prepare("SELECT ordinal,snapshot FROM runs WHERE session=? AND ordinal<? ORDER BY ordinal DESC LIMIT 51").all(session, before);
      return { runs: rows.slice(0, 50).map((row): Run => JSON.parse(String(row.snapshot))),
        nextBefore: rows.length > 50 ? Number(rows[49].ordinal) : null };
    });
  }

  events(session: string, id: string, after = 0) {
    return this.access(db => {
      const rows = db.prepare(`SELECT envelope FROM events JOIN runs ON runs.id=events.run
        WHERE session=? AND run=? AND seq>? ORDER BY seq LIMIT 101`).all(session, id, after);
      const events = rows.slice(0, 100).map((row): RunEvent => JSON.parse(String(row.envelope)));
      return { events, nextAfter: rows.length > 100 ? events[99].seq : null };
    });
  }
}
