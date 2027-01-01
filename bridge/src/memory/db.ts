import fs from "node:fs";
import path from "node:path";
import { openDatabase, transaction, type Database } from "../runtime/sqlite.js";

type Row = Record<string, unknown>;

/** One SQLite file with cached statements. Both Node and the compiled Bun bridge use it. */
export class Sqlite {
  private readonly db: Database;
  private readonly statements = new Map<string, ReturnType<Database["prepare"]>>();
  private depth = 0;

  constructor(readonly file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = openDatabase(path.dirname(file), path.basename(file));
    try {
      this.db.exec("PRAGMA busy_timeout=2000; PRAGMA foreign_keys=ON");
      // Some network and FUSE file systems have no WAL; the default journal still works there.
      try { this.db.exec("PRAGMA journal_mode=WAL"); } catch { /* keep the default */ }
      this.db.exec("PRAGMA synchronous=NORMAL");
    } catch (error) { this.close(); throw error; }
  }

  exec(sql: string): void { this.db.exec(sql); }

  private statement(sql: string) {
    let found = this.statements.get(sql);
    if (!found) {
      found = this.db.prepare(sql);
      // Queries with inlined id lists would otherwise grow this without bound.
      if (this.statements.size < 200) this.statements.set(sql, found);
    }
    return found;
  }

  run(sql: string, ...args: (string | number)[]): void { this.statement(sql).run(...args); }
  get(sql: string, ...args: (string | number)[]): Row | undefined { return this.statement(sql).get(...args) ?? undefined; }
  all(sql: string, ...args: (string | number)[]): Row[] { return this.statement(sql).all(...args); }

  tx<T>(fn: () => T): T {
    if (this.depth) return fn();
    this.depth++;
    try { return transaction(this.db, fn); }
    finally { this.depth--; }
  }

  lastId(): number { return Number(this.get("SELECT last_insert_rowid() AS id")!.id); }

  close(): void {
    this.statements.clear();
    try { this.db.close(); } catch { /* already closed */ }
  }
}

/** Damage to the file itself, as opposed to a locked database or a mistake in a query. */
export function isCorrupt(error: unknown): boolean {
  const text = error instanceof Error ? `${error.message} ${(error as { code?: string }).code ?? ""}` : String(error);
  return /malformed|not a database|SQLITE_CORRUPT|SQLITE_NOTADB|database corruption|fts5: corrupt/i.test(text);
}

/** Moves a damaged database (and its journal files) aside and returns where it went. */
export function quarantine(file: string, now = Date.now()): string {
  const target = `${file}.damaged-${now}`;
  for (const suffix of ["", "-wal", "-shm"]) {
    try { fs.renameSync(file + suffix, target + suffix); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") fs.rmSync(file + suffix, { force: true }); }
  }
  return target;
}
