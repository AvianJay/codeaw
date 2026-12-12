import { createRequire } from "node:module";
import path from "node:path";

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

export function openDatabase(dataDir: string): Database {
  const file = path.join(dataDir, "runtime.sqlite");
  if (process.versions.bun) {
    const { Database } = createRequire(import.meta.url)("bun:sqlite");
    const db = new Database(file, { create: true });
    // Bun's prepare() leaves unfinalized statements holding the exclusive lock
    // until GC. query() caches our fixed SQL set and finalizes it on close().
    return { exec: sql => db.exec(sql), prepare: sql => db.query(sql), close: () => db.close(true) };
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
    if (version === 1) return;
    if (version !== 0) throw new Error(`Unsupported runtime schema ${version}`);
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
  });
}
