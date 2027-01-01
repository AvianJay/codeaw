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

export interface DeliveryRow {
  runId: string;
  promptId: string;
  sessionId: string;
  source: string;
  hash: string;
  held?: HoldReason;
  /** Empty once the run has left the queue. */
  payload?: Record<string, any>;
  state: Run["state"];
  reason?: Run["reason"];
}

export type QuestionState = "pending" | "answered" | "declined" | "cancelled" | "expired";
/** `attempting` is stored before an answer is handed to a running turn: without an acknowledgement it may have arrived. */
export type AnswerState = "waiting" | "attempting" | "sent" | "uncertain" | "failed";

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
    payload: row.payload ? JSON.parse(String(row.payload)) : undefined, state: run.state, reason: run.reason,
  };
};

/** Running out of time is not a decision to stop. */
const stopped = (run: Run) => run.reason !== "timeout" && (run.state === "cancelled" || run.state === "cancelling");

const COLUMNS = "d.source,d.hash,d.held,d.payload,r.snapshot FROM deliveries d JOIN runs r ON r.id=d.run";

export class Deliveries {
  constructor(private readonly atomic: <T>(fn: (db: Database) => T) => T | undefined) {}

  /** Everything still waiting, in the order it was accepted. */
  pending(): DeliveryRow[] {
    return this.atomic(db => db.prepare(`SELECT ${COLUMNS} WHERE r.state='queued' ORDER BY r.ordinal`).all().map(delivery)) ?? [];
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

  /** Remembers that the work so far was stopped, however the provider then reports its end, and cancels what waits, all at once. */
  stop(session: string, cancel: (db: Database) => void): void {
    this.atomic(db => {
      cancel(db);
      const row = this.began(db, session);
      if (row) db.prepare("INSERT INTO stops VALUES (?,?) ON CONFLICT(session) DO UPDATE SET turn=excluded.turn").run(session, Number(row.at));
    });
  }

  /** Whether someone stopped this turn, or one that began after it. */
  stoppedSince(run: Run): boolean {
    return stopped(run) || (this.atomic(db => !!db.prepare(`SELECT 1 FROM stops WHERE session=? AND turn>=
      (SELECT MIN(rowid) FROM events WHERE run=? AND json_extract(envelope,'$.type')='run.started')`).get(run.sessionId, run.runId)) ?? false);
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

  answerDelivery(id: string, state: AnswerState): void {
    this.atomic(db => {
      const row = db.prepare("SELECT value FROM questions WHERE id=?").get(id);
      if (row) db.prepare("UPDATE questions SET value=? WHERE id=?").run(JSON.stringify({ ...JSON.parse(String(row.value)), delivery: state }), id);
    });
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
  undelivered(): Question[] {
    return this.atomic(db => db.prepare("SELECT value FROM questions WHERE state IN ('answered','declined') ORDER BY rowid").all()
      .map(row => JSON.parse(String(row.value)) as Question).filter(q => q.delivery === "waiting" || q.delivery === "attempting")) ?? [];
  }
}
