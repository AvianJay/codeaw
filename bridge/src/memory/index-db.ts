import fs from "node:fs";
import path from "node:path";
import { logger } from "../util/log.js";
import { isCorrupt, quarantine, Sqlite } from "./db.js";
import { hash, matchTerm, queryTerms, snippet, tokens, TOKENIZER_VERSION } from "./text.js";
import type { NativeMemory, TranscriptDoc, TranscriptInfo } from "./types.js";

const log = logger("memory-index");
const SCHEMA = 1;
export const MAX_DOC = 32_000;

export interface Conversation {
  id: number;
  /** Codeaw session id: `<agent>:<agent's own id>`. */
  key: string;
  agent: string;
  provider: string;
  /** `codeaw`: read from the bridge's own log. `native`: from the agent's history. */
  source: "codeaw" | "native";
  file: string;
  title: string;
  cwd: string;
  project: string;
  projectName: string;
  branch: string;
  parent: string;
  archived: boolean;
  created: number;
  updated: number;
  offset: number;
  line: number;
  /** From this message on the conversation is read again, because it was still growing; -1 for none. */
  tail: number;
  size: number;
  mtime: number;
  sig: string;
  docs: number;
}

export interface IndexedMemory {
  ref: string;
  provider: string;
  agent: string;
  title: string;
  body: string;
  form: string;
  scope: string;
  type: string;
  project: string;
  projectName: string;
  file: string;
  session: string;
  created: number;
  updated: number;
  /** Counts observed changes; agents keep no revisions of their own. */
  revision: number;
}

export interface DocHit { conversation: Conversation; seq: number; role: TranscriptDoc["role"]; t: number; text: string; score: number }
export interface MemoryHit { memory: IndexedMemory; score: number }
export type Reference = { kind: "file" | "commit" | "pr" | "branch"; value: string; seq: number };

const num = Number;
const ROLE_WEIGHT: Record<string, number> = { user: 1.15, assistant: 1, summary: 1.1, tool: 0.55 };

/**
 * The search index over conversations and memories. Everything in it is derived: it is
 * discarded and rebuilt whenever it is damaged or its format changes.
 */
export class SearchIndex {
  private db!: Sqlite;
  readonly file: string;
  /** Why the index had to start over, for the status page. */
  rebuilt?: "damaged" | "upgraded" | "requested";
  private conversations?: Map<string, Conversation>;

  constructor(dir: string) {
    this.file = path.join(dir, "index.sqlite");
    try { this.open(); }
    catch (error) {
      log.warn(`starting a new search index: ${(error as Error).message}`);
      this.discard();
      this.open();
      this.rebuilt = isCorrupt(error) ? "damaged" : "upgraded";
    }
  }

  private open(): void {
    this.db = new Sqlite(this.file);
    const version = `${SCHEMA}.${TOKENIZER_VERSION}`;
    try {
      const fresh = !this.db.get("SELECT 1 FROM sqlite_master WHERE name='meta'");
      if (fresh) this.db.tx(() => this.create(version));
      else if (this.db.get("SELECT value FROM meta WHERE key='version'")?.value !== version) throw new Error("index format changed");
      this.db.get("SELECT rowid FROM docs_fts WHERE docs_fts MATCH '\"a\"' LIMIT 1");
    } catch (error) { this.db.close(); throw error; }
  }

  private create(version: string): void {
    this.db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE conversations (
        id INTEGER PRIMARY KEY, key TEXT UNIQUE NOT NULL, agent TEXT NOT NULL, provider TEXT NOT NULL, source TEXT NOT NULL,
        file TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', cwd TEXT NOT NULL DEFAULT '', project TEXT NOT NULL DEFAULT '', projectName TEXT NOT NULL DEFAULT '',
        branch TEXT NOT NULL DEFAULT '', parent TEXT NOT NULL DEFAULT '', archived INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL DEFAULT 0,
        updated INTEGER NOT NULL DEFAULT 0, offset INTEGER NOT NULL DEFAULT 0, line INTEGER NOT NULL DEFAULT 0, tail INTEGER NOT NULL DEFAULT -1, size INTEGER NOT NULL DEFAULT 0,
        mtime INTEGER NOT NULL DEFAULT 0, sig TEXT NOT NULL DEFAULT '', docs INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE docs (id INTEGER PRIMARY KEY, conv INTEGER NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL, t INTEGER NOT NULL, text TEXT NOT NULL);
      CREATE INDEX doc_seq ON docs(conv, seq);
      CREATE VIRTUAL TABLE docs_fts USING fts5(body, content='', detail=column, tokenize='porter unicode61');
      CREATE TABLE refs (conv INTEGER NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(conv, kind, value)) WITHOUT ROWID;
      CREATE TABLE memories (
        id INTEGER PRIMARY KEY, ref TEXT UNIQUE NOT NULL, provider TEXT NOT NULL, agent TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
        form TEXT NOT NULL, scope TEXT NOT NULL, type TEXT NOT NULL, project TEXT NOT NULL, projectName TEXT NOT NULL, file TEXT NOT NULL,
        session TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL, revision INTEGER NOT NULL, hash TEXT NOT NULL
      );
      CREATE INDEX memory_provider ON memories(provider);
      CREATE VIRTUAL TABLE memory_fts USING fts5(title, body, content='', detail=column, tokenize='porter unicode61');
      CREATE TABLE native_history (ref TEXT NOT NULL, revision INTEGER NOT NULL, at INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(ref, revision));
      CREATE TABLE vectors (ref TEXT PRIMARY KEY, model TEXT NOT NULL, hash TEXT NOT NULL, data TEXT NOT NULL);
    `);
    this.db.run("INSERT INTO meta VALUES('version', ?)", version);
  }

  private discard(): void {
    for (const suffix of ["", "-wal", "-shm"]) {
      try { fs.rmSync(this.file + suffix, { force: true }); }
      catch { quarantine(this.file); return; } // Held open elsewhere: set it aside instead.
    }
  }

  rebuild(why: SearchIndex["rebuilt"] = "requested"): void {
    this.db.close();
    this.conversations = undefined;
    this.discard();
    this.open();
    this.rebuilt = why;
  }

  /** Runs work on the index; a damaged file is replaced once and the caller told to start over. */
  guard<T>(work: () => T, fallback: T): T {
    try { return work(); }
    catch (error) {
      if (!isCorrupt(error)) throw error;
      log.warn("search index damaged; rebuilding it");
      this.rebuild("damaged");
      return fallback;
    }
  }

  close(): void { this.db.close(); }

  sizeBytes(): number {
    let size = 0;
    for (const suffix of ["", "-wal"]) try { size += fs.statSync(this.file + suffix).size; } catch { /* absent */ }
    return size;
  }

  // ───────────────────────────── conversations ─────────────────────────────

  private conversationOf(r: Record<string, unknown>): Conversation {
    return { ...(r as unknown as Conversation), id: num(r.id), archived: r.archived === 1, created: num(r.created), updated: num(r.updated),
      offset: num(r.offset), line: num(r.line), tail: num(r.tail), size: num(r.size), mtime: num(r.mtime), docs: num(r.docs) };
  }

  /** All conversations by key, kept in memory: permissions are decided on every one of them per search. */
  all(): Map<string, Conversation> {
    if (!this.conversations) {
      this.conversations = new Map(this.db.all("SELECT * FROM conversations").map(r => { const c = this.conversationOf(r); return [c.key, c]; }));
    }
    return this.conversations;
  }

  conversation(key: string): Conversation | undefined { return this.all().get(key); }

  upsert(c: Omit<Conversation, "id" | "docs"> & { id?: number }): Conversation {
    const known = this.all().get(c.key);
    const values = [c.agent, c.provider, c.source, c.file, c.title, c.cwd, c.project, c.projectName, c.branch, c.parent, c.archived ? 1 : 0,
      Math.floor(c.created), Math.floor(c.updated), c.offset, c.line, c.tail, c.size, Math.floor(c.mtime), c.sig];
    if (known) {
      this.db.run(`UPDATE conversations SET agent=?,provider=?,source=?,file=?,title=?,cwd=?,project=?,projectName=?,branch=?,parent=?,archived=?,created=?,updated=?,
        offset=?,line=?,tail=?,size=?,mtime=?,sig=? WHERE id=?`, ...values, known.id);
      const next = { ...known, ...c, id: known.id, mtime: Math.floor(c.mtime) };
      this.all().set(c.key, next);
      return next;
    }
    this.db.run(`INSERT INTO conversations(agent,provider,source,file,title,cwd,project,projectName,branch,parent,archived,created,updated,offset,line,tail,size,mtime,sig,key)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, ...values, c.key);
    const next = { ...c, id: this.db.lastId(), docs: 0, mtime: Math.floor(c.mtime) };
    this.all().set(c.key, next);
    return next;
  }

  tx<T>(fn: () => T): T {
    try { return this.db.tx(fn); }
    catch (error) { this.conversations = undefined; throw error; } // The cached rows may be ahead of what was rolled back.
  }

  addDocs(conv: Conversation, docs: TranscriptDoc[], references: Reference[] = []): void {
    for (const doc of docs) {
      const text = doc.text.slice(0, MAX_DOC);
      this.db.run("INSERT INTO docs(conv,seq,role,t,text) VALUES(?,?,?,?,?)", conv.id, doc.seq, doc.role, Math.floor(doc.t), text);
      this.db.run("INSERT INTO docs_fts(rowid,body) VALUES(?,?)", this.db.lastId(), tokens(text).join(" "));
    }
    for (const r of references) this.db.run("INSERT INTO refs VALUES(?,?,?,?) ON CONFLICT DO UPDATE SET seq=excluded.seq", conv.id, r.kind, r.value.slice(0, 600), r.seq);
    conv.docs += docs.length;
    this.db.run("UPDATE conversations SET docs=? WHERE id=?", conv.docs, conv.id);
  }

  dropDocs(conv: Conversation, from = 0): void {
    const rows = this.db.all("SELECT id, text FROM docs WHERE conv=? AND seq>=?", conv.id, from);
    // A contentless index is told what to remove; the same tokens come out of the same text.
    for (const row of rows) this.db.run("INSERT INTO docs_fts(docs_fts,rowid,body) VALUES('delete',?,?)", num(row.id), tokens(String(row.text)).join(" "));
    this.db.run("DELETE FROM docs WHERE conv=? AND seq>=?", conv.id, from);
    this.db.run("DELETE FROM refs WHERE conv=? AND seq>=?", conv.id, from);
    conv.docs = Math.max(0, conv.docs - rows.length);
  }

  removeConversation(key: string): void {
    const conv = this.all().get(key);
    if (!conv) return;
    this.db.tx(() => {
      this.dropDocs(conv);
      this.db.run("DELETE FROM conversations WHERE id=?", conv.id);
      this.db.run("DELETE FROM vectors WHERE ref=?", `conv:${key}`);
    });
    this.all().delete(key);
  }

  docs(conv: Conversation, opts: { from?: number; before?: number; limit: number; roles?: string[] }): TranscriptDoc[] {
    const role = opts.roles ? ` AND role IN (${opts.roles.map(r => `'${r.replace(/[^a-z]/g, "")}'`).join(",")})` : "";
    const rows = opts.before !== undefined
      ? this.db.all(`SELECT * FROM docs WHERE conv=? AND seq<?${role} ORDER BY seq DESC, id DESC LIMIT ?`, conv.id, opts.before, opts.limit).reverse()
      : this.db.all(`SELECT * FROM docs WHERE conv=? AND seq>=?${role} ORDER BY seq, id LIMIT ?`, conv.id, opts.from ?? 0, opts.limit);
    return rows.map(r => ({ seq: num(r.seq), role: r.role as TranscriptDoc["role"], t: num(r.t), text: String(r.text) }));
  }

  references(conv: Conversation): Reference[] {
    return this.db.all("SELECT kind, value, seq FROM refs WHERE conv=? ORDER BY seq DESC", conv.id).map(r => ({ kind: r.kind as Reference["kind"], value: String(r.value), seq: num(r.seq) }));
  }

  // ───────────────────────────── memories ─────────────────────────────

  private memoryOf(r: Record<string, unknown>): IndexedMemory {
    return { ref: String(r.ref), provider: String(r.provider), agent: String(r.agent), title: String(r.title), body: String(r.body), form: String(r.form),
      scope: String(r.scope), type: String(r.type), project: String(r.project), projectName: String(r.projectName), file: String(r.file), session: String(r.session),
      created: num(r.created), updated: num(r.updated), revision: num(r.revision) };
  }

  memory(ref: string): IndexedMemory | undefined {
    const row = this.db.get("SELECT * FROM memories WHERE ref=?", ref);
    return row && this.memoryOf(row);
  }

  memories(provider?: string): IndexedMemory[] {
    return (provider ? this.db.all("SELECT * FROM memories WHERE provider=? ORDER BY updated DESC", provider)
      : this.db.all("SELECT * FROM memories ORDER BY updated DESC")).map(r => this.memoryOf(r));
  }

  nativeHistory(ref: string): { revision: number; at: number; title: string; body: string }[] {
    return this.db.all("SELECT * FROM native_history WHERE ref=? ORDER BY revision DESC", ref)
      .map(r => ({ revision: num(r.revision), at: num(r.at), title: String(r.title), body: String(r.body) }));
  }

  private dropMemory(row: Record<string, unknown>): void {
    this.db.run("INSERT INTO memory_fts(memory_fts,rowid,title,body) VALUES('delete',?,?,?)", num(row.id), tokens(String(row.title)).join(" "), tokens(String(row.body)).join(" "));
    this.db.run("DELETE FROM memories WHERE id=?", num(row.id));
  }

  putMemory(m: Omit<IndexedMemory, "revision"> & { revision?: number }): "same" | "added" | "changed" {
    const digest = hash(JSON.stringify([m.title, m.body, m.agent, m.form, m.scope, m.type, m.project, m.file, m.session, m.revision ?? 0]));
    const old = this.db.get("SELECT * FROM memories WHERE ref=?", m.ref);
    if (old?.hash === digest) return "same";
    let revision = m.revision ?? 1;
    if (old) {
      if (m.revision === undefined) {
        revision = num(old.revision) + (old.body === m.body && old.title === m.title ? 0 : 1);
        if (revision !== num(old.revision)) {
          this.db.run("INSERT OR REPLACE INTO native_history VALUES(?,?,?,?,?)", m.ref, num(old.revision), num(old.updated), String(old.title), String(old.body));
          this.db.run("DELETE FROM native_history WHERE ref=? AND revision<?", m.ref, revision - 20);
        }
      }
      this.dropMemory(old);
    }
    this.db.run(`INSERT INTO memories(ref,provider,agent,title,body,form,scope,type,project,projectName,file,session,created,updated,revision,hash)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, m.ref, m.provider, m.agent, m.title, m.body, m.form, m.scope, m.type, m.project, m.projectName, m.file, m.session,
      Math.floor(m.created), Math.floor(m.updated), revision, digest);
    this.db.run("INSERT INTO memory_fts(rowid,title,body) VALUES(?,?,?)", this.db.lastId(), tokens(m.title).join(" "), tokens(m.body).join(" "));
    return old ? "changed" : "added";
  }

  removeMemory(ref: string): void {
    const row = this.db.get("SELECT * FROM memories WHERE ref=?", ref);
    if (!row) return;
    this.db.tx(() => {
      this.dropMemory(row);
      this.db.run("DELETE FROM native_history WHERE ref=?", ref);
      this.db.run("DELETE FROM vectors WHERE ref=?", ref);
    });
  }

  /** Makes the index hold exactly these entries of a provider. */
  syncProvider(provider: string, entries: (Omit<IndexedMemory, "revision" | "provider">)[]): { added: number; changed: number; removed: number } {
    return this.db.tx(() => {
      const gone = new Set(this.db.all("SELECT ref FROM memories WHERE provider=?", provider).map(r => String(r.ref)));
      let added = 0, changed = 0;
      for (const entry of entries) {
        gone.delete(entry.ref);
        const result = this.putMemory({ ...entry, provider });
        if (result === "added") added++;
        if (result === "changed") changed++;
      }
      for (const ref of gone) this.removeMemory(ref);
      return { added, changed, removed: gone.size };
    });
  }

  removeProvider(provider: string): void { this.syncProvider(provider, []); }

  // ───────────────────────────── search ─────────────────────────────

  /** Words worth searching: the rarest that occur at all, since common ones only add noise and time. */
  /** The words worth ranking by, rarest first; `common` when every one of them is in a great many entries. */
  private useful(table: "docs_fts" | "memory_fts", terms: string[]): { terms: string[]; common: boolean } {
    const MANY = 10_000;
    const counted = terms.map(term => ({ term, n: num(this.db.get(`SELECT COUNT(*) AS n FROM (SELECT rowid FROM ${table} WHERE ${table} MATCH ? LIMIT ${MANY})`, matchTerm(term))!.n) }))
      .filter(t => t.n > 0).sort((a, b) => a.n - b.n);
    // Scoring every message with an everyday word is slow and says little; those words still count in the final score.
    const rare = counted.filter(t => t.n < MANY);
    return { terms: (rare.length ? rare : counted).slice(0, 12).map(t => t.term), common: !rare.length };
  }

  searchDocs(query: string, allowed: Conversation[] | undefined, opts: { limit: number; since?: number; until?: number; roles?: string[] }): DocHit[] {
    const terms = queryTerms(query);
    if (!terms.length || (allowed && !allowed.length)) return [];
    const useful = this.useful("docs_fts", terms);
    if (!useful.terms.length) return [];
    const where = ["docs_fts MATCH ?"], args: (string | number)[] = [useful.terms.map(matchTerm).join(" OR ")];
    if (allowed) where.push(`d.conv IN (${allowed.map(c => c.id).join(",")})`);
    if (opts.since) { where.push("d.t>=?"); args.push(opts.since); }
    if (opts.until) { where.push("d.t<=?"); args.push(opts.until); }
    if (opts.roles) where.push(`d.role IN (${opts.roles.map(r => `'${r.replace(/[^a-z]/g, "")}'`).join(",")})`);
    const want = Math.max(60, opts.limit);
    const find = (match: string) => this.db.all(`SELECT d.id, d.conv, d.seq, d.role, d.t, d.text, bm25(docs_fts) AS rank FROM docs_fts JOIN docs d ON d.id=docs_fts.rowid
      WHERE ${where.join(" AND ")} ORDER BY rank LIMIT ?`, match, ...args.slice(1), want);
    // Everyday words only: messages with all of them come first, and usually suffice.
    let rows = useful.common && useful.terms.length > 1 ? find(useful.terms.map(matchTerm).join(" AND ")) : [];
    if (rows.length < Math.min(20, opts.limit)) rows = find(String(args[0]));
    const byId = new Map([...this.all().values()].map(c => [c.id, c]));
    const phrase = query.trim().toLowerCase();
    const hits: DocHit[] = [];
    for (const r of rows) {
      const conversation = byId.get(num(r.conv));
      if (!conversation) continue;
      const text = String(r.text);
      hits.push({ conversation, seq: num(r.seq), role: r.role as TranscriptDoc["role"], t: num(r.t), text,
        score: this.score(-num(r.rank), text, conversation.title, terms, phrase) * (ROLE_WEIGHT[String(r.role)] ?? 1) });
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, opts.limit);
  }

  /** Ranks the first `pool` readable matches. */
  searchMemories(query: string, allow: (m: IndexedMemory) => boolean, pool: number): MemoryHit[] {
    const terms = queryTerms(query);
    if (!terms.length) return [];
    const { terms: useful } = this.useful("memory_fts", terms);
    if (!useful.length) return [];
    const phrase = query.trim().toLowerCase();
    // Permissions come before the cut-off, so that hidden entries never push visible ones out.
    const rows = this.db.all(`SELECT m.*, bm25(memory_fts, 4.0, 1.0) AS rank FROM memory_fts JOIN memories m ON m.id=memory_fts.rowid
      WHERE memory_fts MATCH ? ORDER BY rank LIMIT 2000`, useful.map(matchTerm).join(" OR "));
    const hits: MemoryHit[] = [];
    for (const r of rows) {
      const memory = this.memoryOf(r);
      if (!allow(memory)) continue;
      hits.push({ memory, score: this.score(-num(r.rank), memory.body, memory.title, terms, phrase) });
      if (hits.length >= pool) break;
    }
    return hits.sort((a, b) => b.score - a.score);
  }

  /** BM25 alone ranks a text repeating one word above a text that has them all. */
  private score(bm25: number, text: string, title: string, terms: string[], phrase: string): number {
    const body = new Set(tokens(text.slice(0, 8000))), head = new Set(tokens(title));
    const has = (set: Set<string>, term: string) => set.has(term) || (term.length > 4 && set.has(term.replace(/(?:ing|ed|es|s)$/, "")));
    let covered = 0, titled = 0;
    for (const term of terms) { const inTitle = has(head, term); if (inTitle) titled++; if (inTitle || has(body, term)) covered++; }
    const coverage = covered / terms.length;
    const exact = phrase.length > 3 && (text.toLowerCase().includes(phrase) || title.toLowerCase().includes(phrase)) ? 1.35 : 1;
    // In a small collection every word is common and BM25 says almost nothing, so covering the query has to count by itself.
    return (0.35 + 0.8 * bm25 / (bm25 + 6)) * (0.25 + 0.75 * coverage) * (1 + 0.35 * (titled / terms.length)) * exact;
  }

  excerpt(text: string, query: string, width?: number): string { return snippet(text, queryTerms(query), width); }

  // ───────────────────────────── vectors ─────────────────────────────

  vector(ref: string): { model: string; hash: string } | undefined {
    const row = this.db.get("SELECT model, hash FROM vectors WHERE ref=?", ref);
    return row && { model: String(row.model), hash: String(row.hash) };
  }
  putVector(ref: string, model: string, digest: string, values: Float32Array): void {
    this.db.run("INSERT OR REPLACE INTO vectors VALUES(?,?,?,?)", ref, model, digest, Buffer.from(values.buffer, values.byteOffset, values.byteLength).toString("base64"));
  }
  vectors(model: string): { ref: string; values: Float32Array }[] {
    return this.db.all("SELECT ref, data FROM vectors WHERE model=?", model).map(r => {
      const bytes = Buffer.from(String(r.data), "base64");
      return { ref: String(r.ref), values: new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)) };
    });
  }
  vectorCount(): number { return num(this.db.get("SELECT COUNT(*) AS n FROM vectors")!.n); }
  dropVectors(): void { this.db.run("DELETE FROM vectors"); }

  counts(): { conversations: number; messages: number; memories: number } {
    let messages = 0;
    for (const c of this.all().values()) messages += c.docs;
    return { conversations: this.all().size, messages, memories: num(this.db.get("SELECT COUNT(*) AS n FROM memories")!.n) };
  }

  optimize(): void { this.db.exec("INSERT INTO docs_fts(docs_fts,rank) VALUES('merge',200)"); }
}

export function nativeRef(provider: string, locator: string): string { return `nat:${provider}:${hash(`${provider}\n${locator}`).slice(0, 16)}`; }

export type { NativeMemory, TranscriptInfo };
