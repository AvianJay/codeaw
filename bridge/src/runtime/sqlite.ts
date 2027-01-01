import { createRequire } from "node:module";
import path from "node:path";
import { createDeliveryTables } from "./deliveries.js";

// Only use the synchronous subset common to Node and the compiled Bun bridge.
type Value = string | number;
export interface Database {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...args: Value[]): unknown;
    get(...args: Value[]): Record<string, unknown> | undefined | null;
    all(...args: Value[]): Record<string, unknown>[];
  };
  close(): void;
}

export function openDatabase(dataDir: string, name = "runtime.sqlite"): Database {
  const file = path.join(dataDir, name);
  if (process.versions.bun) {
    const { Database } = createRequire(import.meta.url)("bun:sqlite");
    const db = new Database(file, { create: true });
    // Bun's built-in cache can overflow with the full set of runtime queries.
    // Own all prepared statements so GC cannot delay release of the writer lock.
    type Statement = ReturnType<Database["prepare"]> & { finalize(): void };
    const statements = new Map<string, Statement>();
    return {
      exec: sql => db.exec(sql),
      prepare(sql) {
        const cached = statements.get(sql);
        if (cached) return cached;
        const statement: Statement = db.prepare(sql);
        statements.set(sql, statement);
        return statement;
      },
      close() {
        for (const statement of statements.values()) statement.finalize();
        statements.clear();
        db.close(true);
      },
    };
  }
  const sqlite = process.getBuiltinModule("node:sqlite");
  if (!sqlite) throw new Error("Node 22.12 needs --experimental-sqlite; use Node 22.13+ or the packaged bridge");
  return new sqlite.DatabaseSync(file);
}

export function transaction<T>(db: Database, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// A second bridge must never reconcile a live writer's in-flight runs. Hold the
// SQLite lock until close (also released by the OS on a crash).
export function migrate(db: Database): void {
  db.exec("PRAGMA locking_mode=EXCLUSIVE; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=100");
  transaction(db, () => {
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (version !== 2) {
      if (version === 0) initialize(db);
      else if (version !== 1) throw new Error(`Unsupported runtime schema ${version}`);
      upgradeControls(db);
    }
    // Additive extension: older standalone Bridges can still open this ledger.
    db.exec(`
      CREATE TABLE IF NOT EXISTS peer_requests (
        id TEXT PRIMARY KEY, digest TEXT NOT NULL, receipt TEXT
      );
      CREATE TABLE IF NOT EXISTS peer_children (
        id TEXT PRIMARY KEY, digest TEXT NOT NULL, parent TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        child TEXT, session TEXT
      );
      CREATE INDEX IF NOT EXISTS peer_parent ON peer_children(parent);
      CREATE TABLE IF NOT EXISTS delegation_policies (
        id TEXT PRIMARY KEY, destination TEXT NOT NULL, source TEXT NOT NULL, generation TEXT NOT NULL,
        policy TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0
      );
      CREATE UNIQUE INDEX IF NOT EXISTS delegation_policy ON delegation_policies(source,destination) WHERE revoked=0;
      CREATE TABLE IF NOT EXISTS delegation_events (entry TEXT NOT NULL);
    `);
    createDeliveryTables(db);
    const columns = db.prepare("PRAGMA table_info(peer_children)").all();
    if (!columns.some(c => c.name === "status")) {
      db.exec(`
        ALTER TABLE peer_children ADD COLUMN status TEXT NOT NULL DEFAULT 'uncertain';
        ALTER TABLE peer_children ADD COLUMN policy TEXT;
        ALTER TABLE peer_children ADD COLUMN fingerprint TEXT;
        UPDATE peer_children SET status='admitted' WHERE child IS NOT NULL;
        CREATE INDEX IF NOT EXISTS peer_active ON peer_children(policy,status);
      `);
    }
    if (!columns.some(c => c.name === "generation")) {
      db.exec("ALTER TABLE peer_children ADD COLUMN generation TEXT NOT NULL DEFAULT 'legacy'");
    }
  });
}

function initialize(db: Database) {
  db.exec(`
    CREATE TABLE runtime (owner TEXT NOT NULL);
    CREATE TABLE runs (
      ordinal INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
      session TEXT NOT NULL, state TEXT NOT NULL, snapshot TEXT NOT NULL
    );
    CREATE INDEX session_runs ON runs(session, ordinal);
    CREATE INDEX active_runs ON runs(state);
    CREATE TABLE inputs (
      session TEXT NOT NULL, prompt TEXT NOT NULL, run TEXT REFERENCES runs(id) ON DELETE CASCADE,
      PRIMARY KEY(session, prompt)
    );
    CREATE INDEX run_inputs ON inputs(run);
    CREATE TABLE events (
      run TEXT REFERENCES runs(id) ON DELETE CASCADE, seq INTEGER NOT NULL, envelope TEXT NOT NULL,
      PRIMARY KEY(run, seq)
    );
    PRAGMA user_version=1;
  `);
  db.prepare("INSERT INTO runtime VALUES (?)").run(crypto.randomUUID());
}

function upgradeControls(db: Database) {
  db.exec(`
    CREATE TABLE approvals (
      requestId TEXT PRIMARY KEY, sessionId TEXT NOT NULL, runId TEXT, operationId TEXT,
      kind TEXT NOT NULL, digest TEXT NOT NULL, expiresAt INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', revision INTEGER NOT NULL DEFAULT 1,
      decision TEXT, decidedAt INTEGER
    );
    CREATE INDEX pending_approvals ON approvals(status, expiresAt);
    CREATE TABLE operations (
      operationId TEXT PRIMARY KEY, sessionId TEXT NOT NULL, runId TEXT NOT NULL,
      callId TEXT NOT NULL, capability TEXT NOT NULL, digest TEXT NOT NULL,
      status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, updatedAt INTEGER NOT NULL,
      UNIQUE(runId, callId)
    );
    CREATE INDEX uncertain_operations ON operations(status, updatedAt);
    CREATE TABLE budgets (
      id TEXT PRIMARY KEY, profile TEXT NOT NULL, deadline INTEGER NOT NULL DEFAULT 0,
      children INTEGER NOT NULL DEFAULT 0, models INTEGER NOT NULL DEFAULT 0,
      tools INTEGER NOT NULL DEFAULT 0, tokens INTEGER NOT NULL DEFAULT 0,
      reports INTEGER NOT NULL DEFAULT 0, unknown INTEGER NOT NULL DEFAULT 0,
      cancelled INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE allocations (
      run TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE, budget TEXT NOT NULL REFERENCES budgets(id),
      parent TEXT, high INTEGER NOT NULL, worker INTEGER NOT NULL, background INTEGER NOT NULL,
      reserved INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX worker_budget ON allocations(budget, worker);
    CREATE INDEX child_runs ON allocations(parent);
    CREATE TABLE background_usage (day TEXT PRIMARY KEY, calls INTEGER NOT NULL);
    PRAGMA user_version=2;
  `);
}
