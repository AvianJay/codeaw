import { activeLink, linkRow, storeLink, type AgentRequest, type AgentStatus } from "./agent-links.js";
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
  originRunId?: string;
  scheduleId?: string;
  taskId?: string;
  occurrenceId?: string;
  nativeTurnId?: string;
}
export interface RemoteWork {
  device: string; grantId: string; request: string; fingerprint: string;
  alias: string; run: string; expiresAt: number; revision: number; box: string;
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
        // A foreign-owned leaf is observation-only. Resume reconciliation,
        // never execution; sweepAgentLinks bounds the local wait.
        if (run.backendId !== "connected-tako") this.change(db, run, "interrupted", reason);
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
      const parent = links.parentRunId ? this.read(db, links.parentRunId) : undefined;
      const runId = crypto.randomUUID(), now = Date.now();
      const run: Run = {
        ...links, schemaVersion: 1, ownerRuntimeId: this.owner, runId, rootRunId: parent?.rootRunId ?? runId,
        sessionId: session.id, agentId: session.agentId, backendId: session.backendId, promptId, kind,
        attempt: 0, revision: 0, state: "queued", createdAt: now, updatedAt: now,
      };
      this.write(db, run, "run.created", promptId);
      reserve(db, run, parent, this.policy, high, source);
      return runId;
    }));
  }

  /** Deduplication, local budget reservation and run.created share a commit.
   * No network call, local file, model dispatch or tool inside this transaction.
   * A deleted/interrupted Run never makes an old receipt dispatchable again. */
  admitRemote(identity: Pick<RemoteWork, "device" | "grantId" | "request" | "fingerprint" | "expiresAt">,
    deadline: number, origin?: { alias: string; revision: number }, agent?: AgentRequest) {
    return this.access(db => transaction(db, () => {
      const { device, grantId, request, fingerprint, expiresAt } = identity;
      const old = db.prepare("SELECT * FROM remote_work WHERE device=? AND grantId=? AND request=?")
        .get(device, grantId, request) as unknown as RemoteWork | undefined;
      if (old) {
        if (old.fingerprint !== fingerprint) throw new RuntimeDenied("Idempotency conflict");
        return { work: old, created: false };
      }
      const now = Date.now();
      if (Math.min(expiresAt, deadline) <= now) throw new RuntimeDenied("Expired command");
      if (db.prepare("SELECT 1 FROM remote_work w JOIN runs r ON w.run=r.id WHERE r.state IN ('queued','running','waiting','cancelling')").get()) {
        throw new RuntimeDenied("Only one active connected task at a time");
      }
      const prev = origin && db.prepare("SELECT run FROM remote_work WHERE device=? AND grantId=? AND alias=?")
        .get(device, grantId, origin.alias);
      const linked = prev && this.read(db, String(prev.run));
      if (origin && (!linked || linked.state !== "completed" || linked.revision !== origin.revision)) {
        throw new RuntimeDenied("Continuation target is stale");
      }
      if (agent && (origin || agent.key !== request || agent.expiresAt !== deadline || expiresAt < deadline ||
          db.prepare("SELECT 1 FROM remote_work WHERE alias=?").get(agent.child))) throw new RuntimeDenied("Invalid agent link");
      const alias = agent?.child ?? crypto.randomUUID(), runId = crypto.randomUUID();
      if (agent) storeLink(db,grantId,device,agent,runId);
      const run: Run = {
        schemaVersion: 1, ownerRuntimeId: this.owner, runId, rootRunId: runId, originRunId: linked?.runId,
        sessionId: linked?.sessionId ?? "connected:" + crypto.randomUUID(), agentId: "companion",
        backendId: "connected-text", kind: "background", promptId: request, attempt: 0,
        revision: 0, state: "queued", createdAt: now, updatedAt: now,
      };
      this.write(db, run, "run.created", request);
      reserve(db, run, undefined, { ...this.policy, modelCalls: Math.min(agent ? 1 : 3, this.policy.modelCalls ?? 3),
        toolCalls: Math.min(agent ? 0 : 2, this.policy.toolCalls ?? 2), minutes: Math.min(agent ? 2 : 5, this.policy.minutes ?? 5),
        allowBackgroundDelegation: false });
      if (agent) db.prepare("UPDATE budgets SET deadline=? WHERE id=?")
        .run(Math.min(deadline, now + (this.policy.minutes ?? 2)*60_000),runId);
      db.prepare("INSERT INTO remote_work(device,grantId,request,fingerprint,alias,run,expiresAt) VALUES (?,?,?,?,?,?,?)")
        .run(device,grantId,request,fingerprint,alias,runId,expiresAt);
      return { created: true, work: { ...identity, alias, run: runId, revision: 0, box: "" } };
    }));
  }

  /** Sender side: the leaf here is a charged projection, not another executor.
   * One slot is debited up front even for a question, a denial or a lost ACK.
   * The opaque aliases never disclose the real parent/session to the relay. */
  issueAgentLink(parentId: string, session: string, device: string, grantId: string, expiresAt: number,
    seal: (identity: Omit<AgentRequest,"box">) => string) {
    return this.access(db => transaction(db, () => {
      const parent = this.read(db,parentId);
      const now = Date.now();
      if (!parent || parent.kind !== "interactive" || parent.agentId !== "companion" || parent.sessionId !== session ||
          parent.parentRunId || parent.rootRunId !== parentId || !["running","waiting"].includes(parent.state)) {
        throw new RuntimeDenied("Only a live root Companion turn can delegate");
      }
      const end = Math.min(now + 110_000, expiresAt, Number(budgetView(db,parentId)?.deadline ?? 0));
      if (end <= now) throw new RuntimeDenied("Parent budget expired");
      const root = crypto.randomUUID();
      const identity: Omit<AgentRequest,"box"> = {
        key: crypto.randomUUID(), parent: root, root, child: crypto.randomUUID(),
        direction: "toTako", depth: 1, expiresAt: end, budget: 1,
      };
      const envelope: AgentRequest = { ...identity, box: seal(identity) };
      const run: Run = {
        schemaVersion: 1, ownerRuntimeId: this.owner, runId: crypto.randomUUID(), rootRunId: parentId,
        parentRunId: parentId, sessionId: "connected:" + crypto.randomUUID(), agentId: "tako",
        backendId: "connected-tako", promptId: identity.key, kind: "delegated", attempt: 0, revision: 0,
        state: "queued", createdAt: now, updatedAt: now,
      };
      storeLink(db,grantId,device,envelope,run.runId,parentId);
      this.write(db,run,"run.created",identity.key);
      reserve(db,run,parent,this.policy,true);
      startAttempt(db,run,this.policy);
      this.change(db,run,"running");
      charge(db,run.runId,"models",this.policy);
      this.change(db,run,"waiting","approval");
      return envelope;
    }));
  }

  agentLinks(grantId: string) {
    return this.access(db => db.prepare("SELECT * FROM agent_links WHERE grantId=? ORDER BY rowid LIMIT 8")
      .all(grantId).map(linkRow));
  }

  declineAgentLink(device: string, grantId: string, e: AgentRequest) {
    return this.access(db => transaction(db, () => {
      storeLink(db,grantId,device,e,"");
      return true;
    }));
  }

  /** Only authenticated envelopes reach this method. Stale relay snapshots
   * cannot erase a newer state, replace a decision, or resurrect a terminal. */
  observeAgentLink(grantId: string, e: AgentRequest, status: AgentStatus) {
    return this.access(db => transaction(db, () => {
      const row = db.prepare("SELECT * FROM agent_links WHERE grantId=? AND key=?").get(grantId,e.key);
      if (!row || row.envelope !== JSON.stringify(e)) throw new RuntimeDenied("Changed agent link");
      const link = linkRow(row);
      if (status.revision < link.revision ||
          (status.revision === link.revision && (link.state !== status.state || link.result !== status.result)) ||
          (!activeLink(link.state) && status.revision !== link.revision)) throw new RuntimeDenied("Stale agent state");
      if (status.revision === link.revision) return false;
      db.prepare("UPDATE agent_links SET state=?,revision=?,result=NULLIF(?,'') WHERE key=?")
        .run(status.state,status.revision,status.result ?? "",e.key);
      const run = this.read(db,link.run);
      if (link.localParent && run) {
        switch (status.state) {
          case "pending": break;
          case "running": if (run.state === "waiting") this.change(db,run,"running"); break;
          case "completed": this.change(db,run,"completed"); break;
          case "cancelling": this.change(db,run,"cancelling"); break;
          case "cancelled": this.change(db,run,"cancelled"); break;
          case "declined": this.change(db,run,"failed","blocked"); break;
          case "expired": this.change(db,run,"failed","timeout"); break;
          case "unknown": this.change(db,run,"interrupted","disconnected"); break;
        }
      }
      return true;
    }));
  }

  /** End the local wait, never claim a delivery/remote cancellation from timeout.
   * An authenticated late result may still reconcile in agent_links. */
  sweepAgentLinks(grantId?: string) {
    this.access(db => transaction(db, () => {
      const rows = db.prepare(`SELECT r.snapshot FROM runs r JOIN agent_links a ON a.run=r.id
        WHERE a.localParent IS NOT NULL AND (a.expiresAt<=? OR a.grantId!=?)
        AND r.state IN ('queued','running','waiting','cancelling')`).all(Date.now(),grantId ?? "");
      for (const row of rows) this.change(db,JSON.parse(String(row.snapshot)),"interrupted","disconnected");
    }));
  }

  cancelAgentLink(runId: string) {
    return this.access(db => transaction(db, () => {
      const run = this.read(db,runId);
      if (!run || run.backendId !== "connected-tako") return false;
      db.prepare("UPDATE agent_links SET cancel=1 WHERE run=? AND localParent IS NOT NULL").run(runId);
      this.change(db,run,"cancelling");
      return true;
    }));
  }

  remoteWorks(grant: string) {
    return this.access(db => db.prepare("SELECT * FROM remote_work WHERE grantId=? LIMIT 64").all(grant) as unknown as RemoteWork[]);
  }

  remoteWork(runId: string) {
    return this.access(db => db.prepare("SELECT * FROM remote_work WHERE run=?").get(runId) as unknown as RemoteWork | undefined);
  }

  remoteDecision(grantId: string, key: string, fingerprint: string, accepted?: string) {
    return this.access(db => transaction(db, () => {
      if (accepted) db.prepare("INSERT OR IGNORE INTO remote_decisions VALUES (?,?,?,?)").run(grantId, key, fingerprint, accepted);
      const row = db.prepare("SELECT * FROM remote_decisions WHERE grantId=? AND request=?").get(grantId, key);
      if (row && row.fingerprint !== fingerprint) throw new RuntimeDenied("Idempotency conflict");
      return row?.alias as string | undefined;
    }));
  }

  /** Persist a single authenticated view for each owner revision. Retrying
   * publication must not generate a second ciphertext under the same version. */
  remoteView(id: string, seal: (run: Run) => string, terminal?: "completed" | "interrupted" | "cancelled" | "failed") {
    return this.access(db => transaction(db, () => {
      const run = this.read(db, id);
      const row = db.prepare("SELECT * FROM remote_work WHERE run=?").get(id);
      if (!run || !row) return;
      if (terminal) this.change(db, run, terminal);
      if (row.revision === run.revision && row.box) return { run, box: String(row.box) };
      const box = seal(run);
      db.prepare("UPDATE remote_work SET revision=?,box=? WHERE run=?").run(run.revision, box, id);
      return { run, box };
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
      return { parent, origin, children };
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
