import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../util/paths.js";

type Value = string | number;
interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...args: Value[]): unknown;
    get(...args: Value[]): Record<string, unknown> | undefined | null;
    all(...args: Value[]): Record<string, unknown>[];
  };
  close(): void;
}

export interface IndexedDoc {
  kind: "memory" | "journal";
  name: string;
  scope: string;
  sessionId: string;
  type: string;
  description: string;
  topic: string;
  body: string;
}

export interface FtsHit {
  kind: "memory" | "journal";
  name: string;
  rank: number;
}

/** Splits text into lowercase words plus CJK bigrams for reliable FTS5 matching. */
export function tokenizeForFts(text: string): string {
  const out: string[] = [];
  for (const word of text.toLowerCase().split(/[^a-z0-9_\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]+/).filter(Boolean)) {
    out.push(word);
    const cjk = [...word].filter((ch) => /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(ch));
    if (cjk.length >= 2) {
      for (let i = 0; i < cjk.length - 1; i++) out.push(cjk[i] + cjk[i + 1]);
    }
  }
  return out.slice(0, 4000).join(" ");
}

function openMemorySqlite(): SqliteDb | undefined {
  try {
    if (process.versions.bun) {
      const { Database } = createRequire(import.meta.url)("bun:sqlite");
      const db = new Database(":memory:");
      return {
        exec: sql => db.exec(sql),
        prepare: sql => db.prepare(sql),
        close: () => db.close(true),
      };
    }
    const sqlite = (process as any).getBuiltinModule?.("node:sqlite");
    if (!sqlite) return undefined;
    return new sqlite.DatabaseSync(":memory:");
  } catch {
    return undefined;
  }
}

/**
 * In-memory SQLite FTS5 search index (zero disk lock contention across platforms)
 * plus a lightweight JSON sidecar for `lastUsed` timestamps.
 * Markdown files remain the authoritative source of truth.
 */
export class MemoryFtsIndex {
  private db?: SqliteDb;
  private disabled = false;
  private signature = "";
  private readonly usageFile: string;

  constructor(private readonly dir: string) {
    this.usageFile = path.join(dir, ".usage.json");
  }

  private ensure(): SqliteDb | undefined {
    if (this.disabled) return undefined;
    if (this.db) return this.db;
    try {
      const db = openMemorySqlite();
      if (!db) { this.disabled = true; return undefined; }
      db.exec(`
        CREATE VIRTUAL TABLE mem_fts USING fts5(
          kind UNINDEXED,
          name UNINDEXED,
          scope UNINDEXED,
          sessionId UNINDEXED,
          type UNINDEXED,
          meta_tokens,
          body_tokens,
          tokenize='unicode61'
        );
      `);
      this.db = db;
      return db;
    } catch {
      this.disabled = true;
      return undefined;
    }
  }

  sync(docs: IndexedDoc[], sig: string): boolean {
    const db = this.ensure();
    if (!db) return false;
    if (sig === this.signature) return true;
    try {
      db.exec("BEGIN");
      db.exec("DELETE FROM mem_fts");
      const insert = db.prepare(
        "INSERT INTO mem_fts(kind, name, scope, sessionId, type, meta_tokens, body_tokens) VALUES (?, ?, ?, ?, ?, ?, ?)"
      );
      for (const d of docs) {
        const meta = tokenizeForFts(`${d.name} ${d.description} ${d.topic} ${d.type}`);
        const body = tokenizeForFts(d.body.slice(0, 20_000));
        insert.run(d.kind, d.name, d.scope, d.sessionId, d.type, meta, body);
      }
      db.exec("COMMIT");
      this.signature = sig;
      return true;
    } catch {
      try { db.exec("ROLLBACK"); } catch { /* ignore */ }
      return false;
    }
  }

  search(query: string, sessionId: string | undefined, limit: number, includeJournals: boolean): FtsHit[] | undefined {
    const db = this.ensure();
    if (!db) return undefined;
    const rawTokens = [...new Set(tokenizeForFts(query.slice(0, 2000)).split(" ").filter(t => t.length > 0))].slice(0, 32);
    if (!rawTokens.length) return [];
    const match = rawTokens.map(t => `"${t.replace(/"/g, "")}"`).join(" OR ");
    try {
      const sql = includeJournals
        ? `SELECT kind, name, bm25(mem_fts, 0, 0, 0, 0, 0, 6.0, 2.0) AS r
           FROM mem_fts
           WHERE mem_fts MATCH ? AND (kind = 'journal' OR ? = '__ALL__' OR scope = 'local_private' OR sessionId = ?)
           ORDER BY r ASC LIMIT ?`
        : `SELECT kind, name, bm25(mem_fts, 0, 0, 0, 0, 0, 6.0, 2.0) AS r
           FROM mem_fts
           WHERE mem_fts MATCH ? AND kind = 'memory' AND (? = '__ALL__' OR scope = 'local_private' OR sessionId = ?)
           ORDER BY r ASC LIMIT ?`;
      const sid = sessionId === undefined ? "__ALL__" : sessionId;
      const rows = db.prepare(sql).all(match, sid, sid, limit);
      return rows.map(row => ({
        kind: row.kind === "journal" ? "journal" : "memory",
        name: String(row.name),
        rank: Math.max(0.1, -Number(row.r ?? 0)),
      }));
    } catch {
      return undefined;
    }
  }

  private readUsage(): Record<string, string> {
    try {
      const raw = JSON.parse(fs.readFileSync(this.usageFile, "utf8"));
      return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    } catch {
      return {};
    }
  }

  touch(name: string): void {
    try {
      const data = this.readUsage();
      data[name] = new Date().toISOString();
      fs.mkdirSync(this.dir, { recursive: true });
      writeFileAtomic(this.usageFile, JSON.stringify(data));
    } catch { /* non-fatal */ }
  }

  lastUsed(name: string): string | undefined {
    const val = this.readUsage()[name];
    return typeof val === "string" ? val : undefined;
  }

  allLastUsed(): Map<string, string> {
    const map = new Map<string, string>();
    for (const [k, v] of Object.entries(this.readUsage())) {
      if (typeof v === "string") map.set(k, v);
    }
    return map;
  }

  close(): void {
    try { this.db?.close(); } catch { /* ignore */ }
    this.db = undefined;
  }
}
