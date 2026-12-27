import { createHash, randomUUID } from "node:crypto";
import type { Database } from "./sqlite.js";
import { RuntimeDenied } from "./budget.js";

export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export interface Approval {
  requestId: string;
  sessionId: string;
  runId?: string;
  kind: "permission" | "elicitation";
  digest: string;
  expiresAt: number;
  operationId?: string;
}

/** All writes use the ledger's transaction and exclusive writer. Never persist
 * answers, URLs, commands or raw arguments. Provider callbacks stay in memory. */
export class Controls {
  constructor(private readonly atomic: <T>(fn: (db: Database) => T) => T | undefined) {}

  request(a: Approval) {
    return this.atomic(db => {
      db.prepare(`INSERT INTO approvals(requestId,sessionId,runId,operationId,kind,digest,expiresAt)
        VALUES (?,?,?,?,?,?,?)`).run(a.requestId, a.sessionId, a.runId ?? "", a.operationId ?? "", a.kind, a.digest, a.expiresAt);
      return true;
    });
  }

  decide(a: Approval, decision: string, expired: boolean) {
    return this.atomic(db => {
      const now = Date.now();
      const status = expired || now >= a.expiresAt ? "expired" : "resolved";
      const accepted = db.prepare(`UPDATE approvals SET status=?,decision=?,decidedAt=?,revision=revision+1
        WHERE requestId=? AND sessionId=? AND digest=? AND runId=? AND operationId=? AND kind=? AND expiresAt=?
          AND revision=1 AND status='pending' RETURNING requestId`)
        .get(status, status === "expired" ? "cancel" : decision, now, a.requestId, a.sessionId, a.digest,
          a.runId ?? "", a.operationId ?? "", a.kind, a.expiresAt);
      return !!accepted && status === "resolved";
    });
  }

  inbox() {
    return this.atomic(db => ({
      pending: db.prepare(`SELECT requestId,sessionId,runId,kind,expiresAt,revision FROM approvals
        WHERE status='pending' AND expiresAt>? ORDER BY expiresAt`).all(Date.now()),
      uncertain: db.prepare(`SELECT sessionId,runId,operationId,capability,updatedAt,revision FROM operations
        WHERE status='unknown' ORDER BY updatedAt`).all(),
    }));
  }

  prepare(session: string, run: string, call: string, capability: string, fingerprint: string) {
    return this.atomic(db => {
      const id = randomUUID();
      const saved = db.prepare(`INSERT INTO operations(operationId,sessionId,runId,callId,capability,digest,status,updatedAt)
        SELECT ?,?,?,?,?,?,'prepared',? WHERE EXISTS (SELECT 1 FROM runs WHERE id=? AND session=? AND state IN ('running','waiting'))
        ON CONFLICT(runId,callId) DO NOTHING RETURNING operationId`)
        .get(id, session, run, call, capability, fingerprint, Date.now(), run, session);
      if (!saved) throw new RuntimeDenied("Duplicate operation or inactive run; not dispatched");
      return id;
    });
  }

  dispatch(id: string, fingerprint: string) {
    return this.atomic(db => !!db.prepare(`UPDATE operations SET status='dispatching',revision=revision+1,updatedAt=?
      WHERE operationId=? AND digest=? AND status='prepared' AND EXISTS
      (SELECT 1 FROM runs r JOIN allocations a ON r.id=a.run JOIN budgets b ON b.id=a.budget
        WHERE r.id=operations.runId AND r.state IN ('running','waiting') AND b.cancelled=0 AND (b.deadline=0 OR b.deadline>?)) RETURNING operationId`)
      .get(Date.now(), id, fingerprint, Date.now()));
  }

  finish(id: string, status: "confirmed" | "failed" | "unknown") {
    return this.atomic(db => !!db.prepare(`UPDATE operations SET status=?,revision=revision+1,updatedAt=?
      WHERE operationId=? AND (status='dispatching' OR (status='prepared' AND ?='failed')) RETURNING operationId`)
      .get(status, Date.now(), id, status));
  }

  reconcile(sessionId: string, id: string, revision: number) {
    return this.atomic(db => !!db.prepare(`UPDATE operations SET status='reconciled',revision=revision+1,updatedAt=?
      WHERE operationId=? AND sessionId=? AND revision=? AND status='unknown' RETURNING operationId`)
      .get(Date.now(), id, sessionId, revision));
  }

  uncertain(run: string) {
    return this.atomic(db => !!db.prepare(`SELECT 1 FROM operations WHERE runId IN (
      SELECT run FROM allocations WHERE budget=(SELECT budget FROM allocations WHERE run=?)
    ) AND status IN ('dispatching','unknown')`).get(run));
  }

  receipts(session: string, run: string) {
    return this.atomic(db => db.prepare(`SELECT o.operationId,o.callId,o.capability,o.status,o.revision,o.updatedAt,
      (SELECT requestId FROM approvals WHERE operationId=o.operationId LIMIT 1) AS requestId
      FROM operations o WHERE o.sessionId=? AND o.runId=? ORDER BY o.rowid`).all(session, run));
  }
}

export function reconcileLost(db: Database, run?: string) {
  const now = Date.now();
  db.prepare(`UPDATE operations SET status=CASE WHEN status='prepared' THEN 'failed' ELSE 'unknown' END,
    updatedAt=?,revision=revision+1 WHERE status IN ('prepared','dispatching') AND (?='' OR runId=?)`)
    .run(now, run ?? "", run ?? "");
  if (!run) db.prepare(`UPDATE approvals SET status='expired',revision=revision+1,decidedAt=? WHERE status='pending'`).run(now);
}
