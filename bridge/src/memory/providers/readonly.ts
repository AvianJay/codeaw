import { createRequire } from "node:module";

type Row = Record<string, unknown>;
export interface ReadOnlyDb { all(sql: string, ...args: (string | number)[]): Row[]; get(sql: string, ...args: (string | number)[]): Row | undefined; close(): void }

/** Another program's database: opened read-only, briefly, and never waited on for long. */
export function openReadOnly(file: string): ReadOnlyDb {
  let db: any;
  if (process.versions.bun) db = new (createRequire(import.meta.url)("bun:sqlite").Database)(file, { readonly: true });
  else {
    const sqlite = process.getBuiltinModule("node:sqlite");
    if (!sqlite) throw new Error("SQLite is not available");
    db = new sqlite.DatabaseSync(file, { readOnly: true });
  }
  try { db.exec("PRAGMA busy_timeout=250"); } catch { /* a default is fine */ }
  return {
    all: (sql, ...args) => db.prepare(sql).all(...args) as Row[],
    get: (sql, ...args) => (db.prepare(sql).get(...args) ?? undefined) as Row | undefined,
    close: () => { try { db.close(); } catch { /* already closed */ } },
  };
}
