import { RuntimeDenied, reserve, changeEffort, hasSlot, budgetView, startAttempt, charge, recordTools, report, type Policy, type providerFailure } from "./budget.js";
import { Controls, reconcileLost } from "./controls.js";
import { Delegations, PEER_SLOT, audit, type Delegation } from "./delegation.js";
import { Deliveries, type HoldReason, type LimitedStop, type StopPlan, type StopResult } from "./deliveries.js";
import { logger } from "../util/log.js";
import type { SessionMeta } from "../session/types.js";
import { migrate, openDatabase, transaction, type Database } from "./sqlite.js";

const log = logger("runs");
const PEER_CHILD_PAGE_SIZE = 64;
export interface PeerChildCursor { after: number; through: number }
type Kind = "interactive" | "scheduled" | "background" | "delegated" | "observed";
type State = "queued" | "running" | "waiting" | "paused" | "cancelling" | "completed" | "failed" | "cancelled" | "interrupted";
type Reason = ReturnType<typeof providerFailure> | LimitedStop | "budget" | "approval" | "input" | "quota" | "blocked" | "superseded" | "shutdown" | "restart" | "disconnected" | "incomplete";
type Session = Pick<SessionMeta, "id" | "agentId" | "backendId">;
interface Links {
  parentRunId?: string;
  /** A qualified parent on another Bridge. Not a local FK or a local authority. */
  peerSourceSessionId?: string;
  delegationPolicyId?: string;
  delegationDeadline?: number;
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
  /** Terminal transcript reason, committed with the run before publishing the end event. */
  stopReason?: string;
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
  readonly delegations = new Delegations(fn => this.access(db => transaction(db, () => fn(db))));

  readonly deliveries = new Deliveries(fn => this.access(db => transaction(db, () => fn(db))));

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
      // A message that had not started keeps waiting; nothing of it ran.
      const active = db.prepare(`SELECT snapshot FROM runs WHERE state IN ('queued','running','waiting','cancelling')
        AND NOT (state='queued' AND id IN (SELECT run FROM deliveries))`).all();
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

  create(session: Session, promptId: string, kind: Kind, links: Links = {}, high?: boolean, source?: string,
    peer?: { bridgeId: string; key: string }, delivery?: { hash: string; payload: object; held?: HoldReason }): string | undefined {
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
        rootRunId: parent?.rootRunId ?? (links.peerSourceSessionId && !links.originRunId ? links.parentRunId : undefined) ?? runId,
        sessionId: session.id, agentId: session.agentId, backendId: session.backendId, promptId, kind,
        attempt: 0, revision: 0, state: "queued", createdAt: now, updatedAt: now,
      };
      this.write(db, run, "run.created", promptId);
      reserve(db, run, parent, this.policy, high, source, !!delivery);
      if (delivery) db.prepare("INSERT INTO deliveries(run,session,source,hash,payload,held) VALUES (?,?,?,?,?,?)")
        .run(runId, session.id, source ?? "", delivery.hash, JSON.stringify(delivery.payload), delivery.held ?? "");
      if (peer) {
        // The admission receipt and the run commit together. A crash before the
        // transcript cursor is written must never lose proof of execution.
        const receipt = { bridgeId: peer.bridgeId, runId: `${peer.bridgeId}/${runId}`,
          sessionId: `${peer.bridgeId}/${session.id}`, promptId, parentRunId: links.parentRunId };
        if (!db.prepare("UPDATE peer_requests SET receipt=? WHERE id=? AND receipt IS NULL RETURNING id")
          .get(JSON.stringify(receipt), peer.key)) throw new RuntimeDenied("Missing or duplicate admission");
      }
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
    if (previous === "queued") db.prepare("UPDATE deliveries SET payload='',held='' WHERE run=?").run(run.runId);
    this.write(db, run, state === "running" ? previous === "queued" ? "run.started" : "run.resumed" : `run.${state}`, retry);
  }

  private stopInTransaction(db: Database, session: string, plan: StopPlan) {
    return this.deliveries.stopInTransaction(db, session, plan, run =>
      this.change(db, run, "cancelled", plan.scope && run.state === "paused" ? "delegator" : undefined));
  }

  /** An idle or observed chat has no managed root to cancel. */
  stop(session: string) {
    return this.access(db => transaction(db, () => this.stopInTransaction(db, session, {})));
  }

  /** Whether a waiting message may start now as far as worker slots go. */
  hasSlot(id: string, high: boolean): boolean {
    return this.access(db => { const run = this.read(db, id); return !run || hasSlot(db, run, this.policy, high); }) ?? true;
  }

  /** The chat's reasoning effort may have changed since its work was admitted. */
  effort(id: string, high: boolean): void {
    this.access(db => transaction(db, () => { const run = this.read(db, id); if (run) changeEffort(db, run, this.policy, high); }));
  }

  transition(id: string | undefined, state: Exclude<State, "queued">, reason?: Reason, silent?: boolean, stopReason?: string): void {
    if (!id) return;
    this.access(db => transaction(db, () => {
      const run = this.read(db, id);
      if (state === "running" && run?.state !== "waiting") return;
      if (run) {
        if (stopReason && !transitions[state].length) run.stopReason = stopReason;
        this.change(db, run, state, reason, silent);
      }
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
      startAttempt(db, run, this.policy, !!retryOf);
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
      const expired = db.prepare("UPDATE delegation_policies SET revoked=1 WHERE source=? AND revoked=0 RETURNING id").all(session);
      for (const p of expired) audit(db, { event: "source-deleted", policyId: String(p.id), sourceSessionId: session });
      db.prepare("DELETE FROM questions WHERE session=?").run(session);
      db.prepare("DELETE FROM stops WHERE session=?").run(session);
      db.prepare("DELETE FROM runs WHERE session=?").run(session);
      db.exec("DELETE FROM budgets WHERE id NOT LIKE 'legacy:%' AND NOT EXISTS (SELECT 1 FROM allocations WHERE budget=budgets.id)");
    }));
  }

  get(id: string) { return this.access(db => this.read(db, id)); }

  /** The chat's last turn that ended because the bridge did. */
  interrupted(session: string): Run | undefined {
    return this.access(db => {
      const row = db.prepare("SELECT snapshot FROM runs WHERE session=? AND state='interrupted' ORDER BY ordinal DESC LIMIT 1").get(session);
      return row ? JSON.parse(String(row.snapshot)) : undefined;
    });
  }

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

  rejectPeerRequest(id: string, reason: string) {
    return this.access(db => !!db.prepare(`UPDATE peer_requests SET receipt=?
      WHERE id=? AND receipt IS NULL RETURNING id`).get(JSON.stringify({ rejected: reason }), id));
  }

  peerReceipt(id: string, fingerprint: string) {
    return this.access(db => {
      const row = db.prepare("SELECT receipt FROM peer_requests WHERE id=? AND digest=?").get(id, fingerprint);
      if (!row?.receipt) return { outcome: "uncertain" };
      const receipt = JSON.parse(String(row.receipt));
      if (receipt.rejected) return { outcome: "rejected" };
      if (!receipt.runId || !receipt.parentRunId) return { outcome: "uncertain" };
      const run = this.read(db, receipt.runId.slice(receipt.bridgeId.length + 1));
      const finished = !run || transitions[run.state].length === 0 || run.state === "paused";
      return { ...receipt, outcome: finished ? "settled" : "admitted" };
    });
  }

  pendingPeerChildren(policyId?: string, cursor?: PeerChildCursor) {
    return this.access(db => {
      // A fixed upper bound lets the scan wrap and retry older rows even as new work arrives.
      const through = cursor?.through ?? Number(db.prepare("SELECT MAX(rowid) AS last FROM peer_children").get()?.last ?? 0);
      const rows = db.prepare(`SELECT rowid AS ordinal, id, fingerprint, generation FROM peer_children
        WHERE rowid>? AND rowid<=? AND fingerprint IS NOT NULL
        AND (status='uncertain' OR (status='admitted' AND policy IS NOT NULL))
        AND (?='' OR policy=?) ORDER BY rowid LIMIT ?`)
        .all(cursor?.after ?? 0, through, policyId ?? "", policyId ?? "", PEER_CHILD_PAGE_SIZE + 1);
      const next: PeerChildCursor | undefined = rows.length > PEER_CHILD_PAGE_SIZE
        ? { after: Number(rows[PEER_CHILD_PAGE_SIZE - 1].ordinal), through } : undefined;
      return { rows: rows.slice(0, PEER_CHILD_PAGE_SIZE), next };
    });
  }

  /** Charge the initiating root for a child even if contact is lost during admission.
   * Concurrency, time and actual model/tool consumption belong to the executing node. */
  reservePeerChild(parent: string, id: string, hash: string, fingerprint?: string, policy?: Delegation, generation = "legacy", behind?: string) {
    return this.access(db => transaction(db, () => {
      const prior = db.prepare("SELECT parent,digest,status,policy,generation FROM peer_children WHERE id=?").get(id);
      if (prior) {
        if (prior.digest !== hash) throw new RuntimeDenied("Remote mutationId already used");
        if (prior.generation !== generation) throw new RuntimeDenied("Peer link changed; inspect the previous request");
        if (prior.status === "rejected") throw new RuntimeDenied("Remote request definitively rejected; use a new mutationId");
        if ((prior.policy || undefined) !== policy?.id) throw new RuntimeDenied("Policy changed; inspect the previous request");
        return String(prior.parent);
      }
      const run = this.read(db, parent);
      if (!run || run.kind !== "interactive" || !["running", "waiting"].includes(run.state)) {
        throw new RuntimeDenied("Expected an active interactive root");
      }
      if (policy) {
        // All work in one known chat is serialized. Each unconfirmed admission still
        // occupies a separate slot until its destination is known.
        const counts = db.prepare(`SELECT COUNT(*) AS used, COUNT(DISTINCT CASE
          WHEN status IN ('uncertain','admitted') AND (session IS NULL OR session<>?)
          THEN ${PEER_SLOT} END) AS active
          FROM peer_children c WHERE policy=? AND status!='rejected'`).get(behind ?? "", policy.id)!;
        if (Number(counts.used) >= policy.maxTasks) throw new RuntimeDenied("Delegation policy task limit reached");
        if (Number(counts.active) >= policy.maxConcurrency) throw new RuntimeDenied("Delegation policy concurrency limit reached");
      }
      if (!db.prepare(`UPDATE budgets SET children=children+1
          WHERE id=? AND cancelled=0 AND (deadline=0 OR deadline>?) RETURNING id`).get(parent, Date.now())) {
        throw new RuntimeDenied("Root budget cancelled or expired");
      }
      db.prepare("INSERT INTO peer_children(id,digest,parent,policy,fingerprint,generation) VALUES (?,?,?,NULLIF(?,''),NULLIF(?,''),?)")
        .run(id, hash, parent, policy?.id ?? "", fingerprint ?? "", generation);
      return parent;
    }));
  }

  rejectPeerChild(id: string) {
    return this.access(db => transaction(db, () => {
      const released = db.prepare(`UPDATE peer_children SET status='rejected' WHERE id=? AND status='uncertain'
        AND child IS NULL RETURNING parent,policy`).get(id);
      if (!released) return false;
      if (!db.prepare("UPDATE budgets SET children=children-1 WHERE id=? AND children>0 RETURNING id")
        .get(String(released.parent))) throw new RuntimeDenied("Missing child reservation");
      const [bridgeId, mutationId] = id.split("/");
      audit(db, { event: "rejected", bridgeId, mutationId, parentRunId: String(released.parent),
        policyId: released.policy ? String(released.policy) : undefined });
      return true;
    }));
  }

  acceptPeerChild(id: string, runId: string, sessionId: string, settled = false) {
    return this.access(db => transaction(db, () => {
      const status = settled ? "settled" : "admitted";
      const row = db.prepare(`UPDATE peer_children SET child=?,session=?,status=? WHERE id=?
        AND (status='uncertain' OR (status='admitted' AND child=? AND session=? AND ?='settled'))
        RETURNING parent,policy`).get(runId, sessionId, status, id, runId, sessionId, status);
      if (row) {
        const [bridgeId, mutationId] = id.split("/");
        audit(db, { event: status, bridgeId, mutationId, parentRunId: String(row.parent),
          policyId: row.policy ? String(row.policy) : undefined });
      }
      return true;
    }));
  }

  budget(id: string) { return this.access(db => budgetView(db, id)); }

  consume(id: string, dimension: "models" | "tools", count = 1) {
    const ok = this.access(db => transaction(db, () => { charge(db, id, dimension, this.policy, count); return true; }));
    if (!ok) throw new RuntimeDenied("Runtime storage unavailable");
  }

  report(id: string, tokens?: number) { this.access(db => report(db, id, tokens)); }

  /** Provider events describe work already in progress, not requests to authorize it. */
  reportTool(id: string) { this.access(db => recordTools(db, id, 1)); }

  /** Mark all root budgets, queues and forms in one commit. The selector reads
   * in-memory ownership only. No transcript, network or provider effects here. */
  cancelTree(id: string, options?: { successor?: string; select(run: Run): StopPlan | undefined }) {
    return this.access(db => transaction(db, () => {
      const tree = new Map<string, Run & { stopped?: StopResult; scope?: StopPlan["scope"] }>();
      for (const root of options?.successor ? [id, options.successor] : [id]) {
        const run = this.read(db, root);
        if (!run) continue;
        if (run.kind !== "delegated") db.prepare("UPDATE budgets SET cancelled=1 WHERE id=?").run(root);
        tree.set(root, run);
        const children = db.prepare("SELECT snapshot FROM runs JOIN allocations ON allocations.run=runs.id WHERE parent=?").all(root);
        for (const row of children) {
          const child: Run = JSON.parse(String(row.snapshot));
          tree.set(child.runId, child);
        }
      }
      if (options) {
        for (const run of tree.values()) {
          const plan = options.select(run);
          if (!plan) continue;
          run.scope = plan.scope;
          run.stopped = this.stopInTransaction(db, run.sessionId, plan);
        }
        // A queued child can be on a chat with no active child turn of this tree.
        for (const run of tree.values()) if (run.state === "queued" || run.state === "paused") {
          const pending = this.read(db, run.runId);
          if (pending?.state === run.state) this.change(db, pending, "cancelled");
        }
      }
      return [...tree.values()];
    }));
  }

  related(run: Run) {
    return this.access(db => {
      const parent = run.parentRunId ? this.read(db, run.parentRunId) : undefined;
      const origin = run.originRunId ? this.read(db, run.originRunId) : undefined;
      const children = db.prepare(`SELECT snapshot FROM runs JOIN allocations ON allocations.run=runs.id
        WHERE parent=? ORDER BY ordinal`).all(run.runId).map((row): Run => JSON.parse(String(row.snapshot)));
      const peerChildren = db.prepare(`SELECT id AS request,child AS runId,session AS sessionId,status,policy AS policyId
        FROM peer_children WHERE parent=?`).all(run.runId);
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
