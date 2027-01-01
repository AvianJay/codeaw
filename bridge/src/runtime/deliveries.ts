import type { Database } from "./sqlite.js";
import type { Delegation } from "./delegation.js";
import type { Run } from "./runs.js";

/**
 * Messages that wait for a turn to end, and questions that wait for the user.
 *
 * A message is pending exactly as long as its run is `queued`. Starting the run is one
 * transaction, so a message can never start twice, and one that did start is not sent again
 * after a crash. Its text is dropped here once the run leaves the queue.
 */
export type HoldReason = "failed" | "restart";
/** These stop a specific run, not the conversation. */
export type LimitedStop = "delegator" | "targeted" | "timeout";
export const isLimitedStop = (reason: Run["reason"]): reason is LimitedStop =>
  reason === "delegator" || reason === "targeted" || reason === "timeout";
export interface StopPlan {
  /** A scoped stop withdraws this run's open questions and only the named sender's messages. */
  scope?: { runId: string; source?: string };
  pausedRun?: string;
  /** Only these refused insertions belong to an older, already replaced turn. */
  only?: ReadonlySet<string>;
}
export interface StopResult {
  cancelled: Set<string>;
  held: Set<string>;
  withdrawn: Question[];
}

export interface DeliveryRow {
  runId: string;
  promptId: string;
  sessionId: string;
  source: string;
  hash: string;
  attempt: number;
  held?: HoldReason;
  /** Empty once the run has left the queue. */
  payload?: Record<string, any>;
  state: Run["state"];
  reason?: Run["reason"];
}

export type QuestionState = "pending" | "answered" | "declined" | "cancelled" | "expired";
/** `attempting` is stored before an answer is handed to a running turn: without an acknowledgement it may have arrived. */
export type AnswerState = "waiting" | "attempting" | "sent" | "uncertain" | "failed" | "cancelled";

export interface Question {
  id: string;
  sessionId: string;
  state: QuestionState;
  createdAt: number;
  expiresAt: number;
  question: string;
  request: Record<string, any>;
  responseDelivery: "auto" | "after_turn";
  /** The turn that asked. */
  runId?: string;
  promptId: string;
  /** Set when the asking turn was another chat's work: the turn an answer starts stays as limited as that one. */
  delegation?: { source: string; policy?: Delegation };
  settledAt?: number;
  by?: string;
  reason?: string;
  answer?: string | string[];
  /** The message that carries the answer. */
  answerPromptId?: string;
  delivery?: AnswerState;
  /** Preserve a limited stop if the process exits between settlement/refusal and queue admission. */
  answerHold?: HoldReason;
  /** The target of a pending or refused insertion, which need not be the turn that asked. */
  steeringRunId?: string;
}

export function createDeliveryTables(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS deliveries (
      run TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
      session TEXT NOT NULL, source TEXT NOT NULL, hash TEXT NOT NULL,
      held TEXT NOT NULL DEFAULT '', payload TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS session_deliveries ON deliveries(session, source);
    CREATE TABLE IF NOT EXISTS questions (
      id TEXT PRIMARY KEY, session TEXT NOT NULL, state TEXT NOT NULL, value TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS session_questions ON questions(session, state);
    CREATE TABLE IF NOT EXISTS stops (session TEXT PRIMARY KEY, turn INTEGER NOT NULL);
  `);
}

const delivery = (row: Record<string, unknown>): DeliveryRow => {
  const run: Run = JSON.parse(String(row.snapshot));
  return {
    runId: run.runId, promptId: run.promptId, sessionId: run.sessionId, source: String(row.source), hash: String(row.hash),
    held: (String(row.held) || undefined) as HoldReason | undefined,
    payload: row.payload ? JSON.parse(String(row.payload)) : undefined, state: run.state, reason: run.reason, attempt: run.attempt,
  };
};

const stopped = (run: Run) => !isLimitedStop(run.reason) && (run.state === "cancelled" || run.state === "cancelling");

const COLUMNS = "d.source,d.hash,d.held,d.payload,r.snapshot FROM deliveries d JOIN runs r ON r.id=d.run";

const OPEN_OR_WAITING = `(q.state='pending' OR (q.state IN ('answered','declined') AND json_extract(q.value,'$.delivery')='waiting'))`;

function stopQuestion(db: Database, q: Question): Question {
  if (q.state === "pending") {
    q.state = "cancelled";
    q.settledAt = Date.now();
    q.reason = "stopped";
  } else {
    // An answer committed just before its delivery was created. Keep what the user said.
    q.delivery = "cancelled";
  }
  db.prepare("UPDATE questions SET state=?,value=? WHERE id=?").run(q.state, JSON.stringify(q), q.id);
  return q;
}

export class Deliveries {
  constructor(private readonly atomic: <T>(fn: (db: Database) => T) => T | undefined) {}

  /** Everything still waiting, in the order it was accepted. */
  pending(session?: string): DeliveryRow[] {
    return this.atomic(db => db.prepare(`SELECT ${COLUMNS} WHERE r.state='queued' AND (?='' OR d.session=?) ORDER BY r.ordinal`)
      .all(session ?? "", session ?? "").map(delivery)) ?? [];
  }

  /** Reconstruct the late-stop chain from committed event order, including older queues
   * that did not store parent boundaries. Only turns that actually ran and ended after
   * admission count. A separate device/root turn breaks the chain. */
  predecessors(row: DeliveryRow): Set<string> {
    return this.atomic(db => {
      const turns = db.prepare(`SELECT e.run, d.run AS follower FROM events e
        JOIN runs r ON r.id=e.run LEFT JOIN deliveries d ON d.run=r.id
        WHERE r.session=? AND e.rowid>(SELECT rowid FROM events WHERE run=? AND seq=1)
          AND json_extract(e.envelope,'$.payload.attempt')>0
          AND json_extract(e.envelope,'$.type') IN ('run.completed','run.cancelled','run.failed','run.interrupted','run.paused')
          AND NOT EXISTS (SELECT 1 FROM events p WHERE p.run=e.run AND p.seq<e.seq
            AND json_extract(p.envelope,'$.type')='run.paused'
            AND json_extract(p.envelope,'$.payload.attempt')=json_extract(e.envelope,'$.payload.attempt'))
        ORDER BY e.rowid DESC`).all(row.sessionId, row.runId);
      const after = new Set<string>();
      let independent = false;
      for (const turn of turns) {
        after.add(String(turn.run));
        if (!turn.follower) { independent = true; break; }
      }
      const expected = row.payload?.followUp?.predecessor;
      if (!independent && typeof expected === "string") after.add(expected);
      return after;
    }) ?? new Set();
  }

  get(run: string): DeliveryRow | undefined {
    return this.atomic(db => {
      const row = db.prepare(`SELECT ${COLUMNS} WHERE d.run=?`).get(run);
      return row ? delivery(row) : undefined;
    });
  }

  /** What one source sent to a chat this way: all that waits, and how the latest others went. */
  from(session: string, source: string, settled = 5): DeliveryRow[] {
    return this.atomic(db => {
      const rows = (where: string, limit: number) => db.prepare(`SELECT ${COLUMNS} WHERE d.session=? AND d.source=? AND ${where}
        ORDER BY r.ordinal DESC LIMIT ?`).all(session, source, limit).reverse().map(delivery);
      return [...rows("r.state!='queued'", settled), ...rows("r.state='queued'", 100)];
    }) ?? [];
  }

  hold(run: string, reason: HoldReason | undefined): void {
    this.atomic(db => { db.prepare("UPDATE deliveries SET held=? WHERE run=?").run(reason ?? "", run); });
  }

  /** The turn of a chat that began last, which is not always the one accepted last. What still waits or was withdrawn never began. */
  private began(db: Database, session: string) {
    return db.prepare(`SELECT e.rowid AS at, r.snapshot FROM events e JOIN runs r ON r.id=e.run
      WHERE r.session=? AND json_extract(e.envelope,'$.type') IN ('run.started','run.resumed') ORDER BY e.rowid DESC LIMIT 1`).get(session);
  }

  lastTurn(session: string): Run | undefined {
    return this.atomic(db => { const row = this.began(db, session); return row ? JSON.parse(String(row.snapshot)) as Run : undefined; });
  }

  /** Must run inside the ledger's cancellation transaction, including its root budget fence. */
  stopInTransaction(db: Database, session: string, { scope, pausedRun, only }: StopPlan, cancel: (run: Run) => void): StopResult {
    const cancelled = new Set<string>(), held = new Set<string>(), withdrawn: Question[] = [];
    if (pausedRun && (!scope || scope.runId === pausedRun)) {
      const row = db.prepare("SELECT snapshot FROM runs WHERE id=? AND session=? AND state='paused'").get(pausedRun, session);
      if (row) cancel(JSON.parse(String(row.snapshot)));
    }
    const waiting = db.prepare(`SELECT d.source,r.snapshot FROM deliveries d JOIN runs r ON r.id=d.run
      WHERE d.session=? AND r.state='queued'`).all(session);
    for (const row of waiting) {
      const run: Run = JSON.parse(String(row.snapshot));
      if (only && !only.has(run.runId)) continue;
      // Answers have no sender, even when the new turn inherits a worker's limits.
      if (scope && (!scope.source || row.source !== scope.source)) {
        db.prepare("UPDATE deliveries SET held='failed' WHERE run=? AND held=''").run(run.runId);
        held.add(run.runId);
      } else {
        cancel(run);
        cancelled.add(run.runId);
      }
    }
    if (only) return { cancelled, held, withdrawn };
    const questions = db.prepare(`SELECT q.value FROM questions q WHERE q.session=? AND (${OPEN_OR_WAITING}
      OR (q.state IN ('answered','declined') AND json_extract(q.value,'$.delivery')='attempting'))`).all(session);
    for (const row of questions) {
      const q: Question = JSON.parse(String(row.value));
      if (scope && q.state !== "pending") {
        // A refusal can arrive after the turn that was stopped. Never retry an
        // unacknowledged insertion; if it is definitively refused, hold the fallback.
        db.prepare("UPDATE questions SET value=? WHERE id=?").run(JSON.stringify({ ...q, answerHold: "failed" }), q.id);
        continue;
      }
      if (q.delivery === "attempting" || (scope && q.runId !== scope.runId)) continue;
      if (stopQuestion(db, q).state === "cancelled") withdrawn.push(q);
    }
    if (!scope) {
      const row = this.began(db, session);
      // Zero fences delayed requests until the first real start (event rowids begin at one).
      db.prepare("INSERT INTO stops VALUES (?,?) ON CONFLICT(session) DO UPDATE SET turn=excluded.turn").run(session, Number(row?.at ?? 0));
    }
    return { cancelled, held, withdrawn };
  }

  /** Older writers could die between committing a chat stop and withdrawing its questions.
   * Compare the asking turn, not timestamps: a later turn may legitimately ask again. */
  reconcileStops(): void {
    this.atomic(db => {
      const rows = db.prepare(`SELECT q.value FROM questions q JOIN stops s ON s.session=q.session
        JOIN inputs i ON i.session=q.session AND i.prompt=json_extract(q.value,'$.promptId')
        WHERE ${OPEN_OR_WAITING} AND EXISTS (
          SELECT 1 FROM events e WHERE e.run=i.run AND e.rowid<=s.turn
          AND json_extract(e.envelope,'$.type') IN ('run.started','run.resumed')
          AND json_extract(e.envelope,'$.payload.promptId')=i.prompt
        )`).all();
      for (const row of rows) stopQuestion(db, JSON.parse(String(row.value)));
    });
  }

  /** Whether someone stopped this turn, or one that began after it. */
  stoppedSince(run: Run): boolean {
    return stopped(run) || this.chatStoppedSince(run.sessionId, run.runId);
  }

  stoppedBeforeFirstTurn(session: string): boolean {
    return this.atomic(db => !!db.prepare("SELECT 1 FROM stops WHERE session=? AND turn=0").get(session)) ?? true;
  }

  /** A stop of a later turn also cancels earlier insertions still waiting for an acknowledgement. */
  chatStoppedSince(session: string, runId: string): boolean {
    return this.atomic(db => !!db.prepare(`SELECT 1 FROM stops WHERE session=? AND turn>=
      (SELECT MIN(rowid) FROM events WHERE run=? AND json_extract(envelope,'$.type')='run.started')`).get(session, runId)) ?? true;
  }

  addQuestion(q: Question): boolean {
    return this.atomic(db => {
      db.prepare("INSERT INTO questions(id,session,state,value) VALUES (?,?,?,?)").run(q.id, q.sessionId, q.state, JSON.stringify(q));
      return true;
    }) ?? false;
  }

  /** Only the first of several answers, a cancellation and an expiry wins. */
  settleQuestion(id: string, patch: Partial<Question> & { state: Exclude<QuestionState, "pending"> }): Question | undefined {
    return this.atomic(db => {
      const row = db.prepare("SELECT value FROM questions WHERE id=? AND state='pending'").get(id);
      if (!row) return undefined;
      const q: Question = { ...JSON.parse(String(row.value)), ...patch, settledAt: Date.now() };
      db.prepare("UPDATE questions SET state=?,value=? WHERE id=?").run(q.state, JSON.stringify(q), id);
      return q;
    });
  }

  answerDelivery(id: string, state: AnswerState, answerHold?: HoldReason, steeringRunId?: string): boolean {
    return this.atomic(db => {
      const row = db.prepare("SELECT value FROM questions WHERE id=?").get(id);
      if (!row) return false;
      const q: Question = JSON.parse(String(row.value));
      if (state === "attempting" && q.delivery !== "waiting" && q.reason !== "user") return false;
      db.prepare("UPDATE questions SET value=? WHERE id=?").run(JSON.stringify({
        ...q, delivery: state, answerHold, ...(steeringRunId ? { steeringRunId } : {}),
      }), id);
      return true;
    }) ?? false;
  }

  question(id: string): Question | undefined {
    return this.atomic(db => {
      const row = db.prepare("SELECT value FROM questions WHERE id=?").get(id);
      return row ? JSON.parse(String(row.value)) as Question : undefined;
    });
  }

  /** One chat's questions, or all open ones. */
  questions(session?: string, limit = 1000): Question[] {
    return this.atomic(db => (session === undefined
      ? db.prepare("SELECT value FROM questions WHERE state='pending' ORDER BY rowid").all()
      : db.prepare("SELECT value FROM questions WHERE session=? ORDER BY state='pending' DESC, rowid DESC LIMIT ?").all(session, limit))
      .map(row => JSON.parse(String(row.value)) as Question)) ?? [];
  }

  /** Answers that were given but had not been handed to the agent when the bridge stopped. */
  undelivered(session?: string): Question[] {
    return this.atomic(db => db.prepare(`SELECT value FROM questions WHERE state IN ('answered','declined')
      AND (?='' OR session=?) ORDER BY rowid`).all(session ?? "", session ?? "")
      .map(row => JSON.parse(String(row.value)) as Question).filter(q => q.delivery === "waiting" || q.delivery === "attempting")) ?? [];
  }
}
