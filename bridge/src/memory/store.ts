import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readJson, writeFileAtomic } from "../util/paths.js";
import { logger } from "../util/log.js";
import { isCorrupt, quarantine, Sqlite } from "./db.js";
import { defaultPolicy, PolicySchema, type Policy } from "./policy.js";
import { contentHash, redact, redactDeep, similarity } from "./text.js";
import { SCOPES, TYPES, type MemoryKind, type Scope } from "./types.js";
import { z } from "zod";

const log = logger("memory");
const SCHEMA = 1;
export const MAX_BODY = 20_000;
const MAX_TITLE = 200;
const DAY = 86_400_000;
const TRASH_DAYS = 30;
const MAX_REVISIONS = 50;
const MAX_ACCESS = 20_000;
const MAX_PENDING = 200;

/** Who changed something, for display and undo; permissions were decided before this is written. */
export interface Author {
  /** Agent id, or `user`. */
  agent: string;
  session?: string;
  prompt?: string;
  /** Another computer, when the change came from there. */
  bridge?: string;
  name?: string;
}

export interface Memory {
  id: string;
  scope: Scope;
  /** Agent that created it, or `user`. */
  owner: string;
  project: string;
  projectName: string;
  session?: string;
  type: MemoryKind;
  title: string;
  body: string;
  tags: string[];
  /** `*`, `agent:<id>`, `project:<key>` or `bridge:<id>`. */
  audience: string[];
  confidence?: "low" | "medium" | "high";
  status: "active" | "archived" | "deleted";
  revision: number;
  created: number;
  updated: number;
  /** After this it is no longer recalled, but still listed. */
  expires?: number;
  author: Author;
  /** What it was learned from: refs of conversations or other memories. */
  sources: string[];
  pinned: boolean;
  uses: number;
  lastUsed?: number;
  /** Set on read-only copies kept from another bridge. */
  origin?: { bridge: string; id: string; syncedAt: number };
}

export interface MemoryInput {
  scope: Scope;
  type?: string;
  title?: string;
  body: string;
  tags?: string[];
  audience?: string[];
  confidence?: string;
  expires?: number | null;
  project?: string;
  projectName?: string;
  session?: string;
  sources?: string[];
  pinned?: boolean;
}

export interface Proposal {
  id: string;
  kind: "create" | "update" | "delete" | "share" | "conflict";
  memory?: string;
  baseRevision?: number;
  input?: Partial<MemoryInput>;
  reason?: string;
  author: Author;
  created: number;
}

export interface AccessRecord {
  at: number;
  actor: "user" | "agent" | "peer";
  agent: string;
  session?: string;
  prompt?: string;
  bridge?: string;
  action: "recall" | "search" | "read" | "write" | "handoff" | "share" | "sync" | "denied";
  ref: string;
  title: string;
}

export interface Handoff {
  id: string;
  kind: "checkpoint" | "handoff";
  created: number;
  agent: string;
  session: string;
  project: string;
  title: string;
  body: HandoffBody;
}

export interface HandoffBody {
  goal?: string;
  status?: string;
  summary?: string;
  decisions?: string[];
  failed?: string[];
  next?: string[];
  files?: string[];
  branch?: string;
  commits?: string[];
  prs?: string[];
  /** `agent`: written by the agent. `transcript`: taken from the visible conversation, without a model. */
  by: "agent" | "transcript";
}

export const SettingsSchema = z.strictObject({
  /** Off: no tools, no recall, no indexing. */
  enabled: z.boolean().default(true),
  recall: z.strictObject({
    /** `smart` recalls when a chat starts and when a message refers to earlier or others' work. */
    mode: z.enum(["off", "start", "smart", "always"]).default("smart"),
    startTokens: z.int().min(100).max(8000).default(900),
    turnTokens: z.int().min(100).max(8000).default(500),
    afterCompaction: z.boolean().default(true),
    /** Agents that never get automatic recall. */
    skipAgents: z.array(z.string().max(128)).max(64).default([]),
  }).prefault({}),
  /** Default size of one tool answer. */
  queryTokens: z.int().min(300).max(20_000).default(2500),
  checkpoints: z.boolean().default(true),
  /** Extract lessons after longer turns with the Companion's utility model. Costs model calls, so off by default. */
  learn: z.enum(["off", "review", "auto"]).default("off"),
  index: z.strictObject({
    native: z.boolean().default(true),
    disabled: z.array(z.string().max(128)).max(64).default([]),
    maxMb: z.int().min(16).max(16_384).default(1024),
  }).prefault({}),
  semantic: z.strictObject({
    enabled: z.boolean().default(false),
    /** OpenAI-compatible embeddings endpoint, e.g. Ollama's http://127.0.0.1:11434/v1 */
    baseUrl: z.string().max(512).default("http://127.0.0.1:11434/v1"),
    model: z.string().max(200).default("bge-m3"),
    apiKey: z.string().max(500).optional(),
    /** Text leaves this computer when the endpoint is not local; needs a deliberate yes. */
    allowRemote: z.boolean().default(false),
  }).prefault({}),
  sync: z.strictObject({
    /** Bridges whose shared memories are copied here. */
    from: z.array(z.string().regex(/^b_[0-9a-f]{32}$/)).max(64).default([]),
    minutes: z.int().min(5).max(1440).default(30),
    keepDays: z.int().min(1).max(90).default(7),
  }).prefault({}),
  sources: z.array(z.strictObject({
    id: z.string().regex(/^custom-[a-z0-9-]{1,40}$/),
    name: z.string().min(1).max(80),
    path: z.string().min(1).max(1024),
    /** Agent these memories belong to for permissions. */
    agent: z.string().min(1).max(128).default("user"),
    /** Folder they apply to; empty for all projects. */
    cwd: z.string().max(1024).optional(),
  })).max(32).default([]),
});
export type Settings = z.infer<typeof SettingsSchema>;

export class MemoryError extends Error {}
/** The memory changed since the caller read it. */
export class RevisionConflict extends MemoryError {
  constructor(readonly current: Memory) {
    super(`The memory changed: it is now revision ${current.revision}, last edited by ${current.author.agent}. Read it, merge, and update with expectedRevision ${current.revision}.`);
  }
}
/** Something that says nearly the same is already stored. */
export class DuplicateMemory extends MemoryError {
  constructor(readonly existing: Memory) { super(`A similar memory exists: ${existing.id} "${existing.title}". Update that one instead.`); }
}

const json = <T>(value: unknown, fallback: T): T => {
  try { return JSON.parse(String(value)) as T; } catch { return fallback; }
};
const newId = (prefix: string) => `${prefix}_${crypto.randomBytes(8).toString("hex")}`;

/**
 * Codeaw's own memories: the authoritative copy, with every earlier version, who wrote it,
 * and what waits for the user. The search index is separate and can always be rebuilt.
 */
export class SharedStore {
  private db!: Sqlite;
  private readonly file: string;
  readonly backupDir: string;
  /** Why the last database was set aside, shown once to the user. */
  recovered?: string;
  private cachedPolicy?: Policy;
  private cachedSettings?: Settings;
  onChange?: (memory: Memory) => void;

  constructor(readonly dir: string, private readonly now: () => number = Date.now) {
    this.file = path.join(dir, "memory.sqlite");
    this.backupDir = path.join(dir, "backups");
    try { this.open(); }
    catch (error) {
      if (!isCorrupt(error)) throw error;
      const damaged = quarantine(this.file, now());
      log.error(`memory database damaged; kept as ${path.basename(damaged)}`);
      this.open();
      const restored = this.restoreNewestBackup();
      this.recovered = restored === undefined ? "damaged-empty" : "damaged-restored";
    }
  }

  private open(): void {
    this.db = new Sqlite(this.file);
    try {
      const check = this.db.get("PRAGMA quick_check(1)");
      if (Object.values(check ?? {})[0] !== "ok") throw new Error("database disk image is malformed");
      const version = Number(this.db.get("PRAGMA user_version")!.user_version);
      if (version > SCHEMA) throw new Error(`Memory database schema ${version} is newer than this bridge supports`);
      if (version < SCHEMA) this.db.tx(() => this.migrate(version));
    } catch (error) { this.db.close(); throw error; }
  }

  private migrate(from: number): void {
    if (from < 1) this.db.exec(`
      CREATE TABLE memories (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, owner TEXT NOT NULL, project TEXT NOT NULL DEFAULT '', session TEXT NOT NULL DEFAULT '',
        type TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL,
        created INTEGER NOT NULL, updated INTEGER NOT NULL, expires INTEGER NOT NULL DEFAULT 0, hash TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0, uses INTEGER NOT NULL DEFAULT 0, lastUsed INTEGER NOT NULL DEFAULT 0,
        origin TEXT NOT NULL DEFAULT '', originId TEXT NOT NULL DEFAULT '', syncedAt INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL
      );
      CREATE INDEX memory_list ON memories(status, updated);
      CREATE INDEX memory_hash ON memories(hash);
      CREATE INDEX memory_origin ON memories(origin, originId);
      CREATE TABLE revisions (
        memory TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE, revision INTEGER NOT NULL, at INTEGER NOT NULL,
        op TEXT NOT NULL, author TEXT NOT NULL, snapshot TEXT NOT NULL, PRIMARY KEY(memory, revision)
      );
      CREATE TABLE proposals (id TEXT PRIMARY KEY, memory TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL, created INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE access (
        id INTEGER PRIMARY KEY, at INTEGER NOT NULL, actor TEXT NOT NULL, agent TEXT NOT NULL, session TEXT NOT NULL DEFAULT '',
        prompt TEXT NOT NULL DEFAULT '', bridge TEXT NOT NULL DEFAULT '', action TEXT NOT NULL, ref TEXT NOT NULL, title TEXT NOT NULL
      );
      CREATE INDEX access_ref ON access(ref, at);
      CREATE INDEX access_session ON access(session, at);
      CREATE TABLE handoffs (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, created INTEGER NOT NULL, agent TEXT NOT NULL, session TEXT NOT NULL,
        project TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL
      );
      CREATE INDEX handoff_project ON handoffs(project, created);
      CREATE INDEX handoff_session ON handoffs(session, created);
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE given (session TEXT NOT NULL, ref TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(session, ref));
    `);
    this.db.exec(`PRAGMA user_version=${SCHEMA}`);
  }

  close(): void { this.db.close(); }

  // ───────────────────────────── settings ─────────────────────────────

  private setting(key: string): unknown { return json(this.db.get("SELECT value FROM settings WHERE key=?", key)?.value, undefined); }
  private setSetting(key: string, value: unknown): void {
    this.db.run("INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", key, JSON.stringify(value));
  }

  get policy(): Policy {
    if (!this.cachedPolicy) {
      const saved = this.setting("policy");
      const parsed = PolicySchema.safeParse(saved ?? {});
      // An unreadable policy must close access, never fall back to a wider default.
      this.cachedPolicy = parsed.success ? parsed.data : { ...defaultPolicy(), preset: "isolated", write: "review", conversations: "off" };
    }
    return this.cachedPolicy;
  }
  setPolicy(value: unknown): Policy {
    const policy = PolicySchema.parse(value);
    this.setSetting("policy", policy);
    return this.cachedPolicy = policy;
  }

  get settings(): Settings {
    if (!this.cachedSettings) {
      const parsed = SettingsSchema.safeParse(this.setting("settings") ?? {});
      this.cachedSettings = parsed.success ? parsed.data : SettingsSchema.parse({});
    }
    return this.cachedSettings;
  }
  setSettings(value: unknown): Settings {
    const settings = SettingsSchema.parse(value);
    this.setSetting("settings", settings);
    return this.cachedSettings = settings;
  }

  // ───────────────────────────── memories ─────────────────────────────

  private row(row: Record<string, unknown> | undefined): Memory | undefined {
    if (!row) return undefined;
    const data = json<Record<string, any>>(row.data, {});
    return {
      id: String(row.id), scope: row.scope as Scope, owner: String(row.owner), project: String(row.project),
      projectName: String(data.projectName ?? ""), ...(row.session ? { session: String(row.session) } : {}),
      type: row.type as MemoryKind, title: String(row.title), body: String(row.body), tags: data.tags ?? [], audience: data.audience ?? [],
      ...(data.confidence ? { confidence: data.confidence } : {}), status: row.status as Memory["status"], revision: Number(row.revision),
      created: Number(row.created), updated: Number(row.updated), ...(row.expires ? { expires: Number(row.expires) } : {}),
      author: data.author ?? { agent: String(row.owner) }, sources: data.sources ?? [], pinned: row.pinned === 1, uses: Number(row.uses),
      ...(row.lastUsed ? { lastUsed: Number(row.lastUsed) } : {}),
      ...(row.origin ? { origin: { bridge: String(row.origin), id: String(row.originId), syncedAt: Number(row.syncedAt) } } : {}),
    };
  }

  get(id: string): Memory | undefined { return this.row(this.db.get("SELECT * FROM memories WHERE id=?", id)); }

  list(filter: { status?: Memory["status"]; project?: string; scope?: Scope; owner?: string; before?: number; limit?: number } = {}): Memory[] {
    const where = ["status=?"], args: (string | number)[] = [filter.status ?? "active"];
    if (filter.project !== undefined) { where.push("project=?"); args.push(filter.project); }
    if (filter.scope) { where.push("scope=?"); args.push(filter.scope); }
    if (filter.owner) { where.push("owner=?"); args.push(filter.owner); }
    if (filter.before) { where.push("updated<?"); args.push(filter.before); }
    args.push(Math.min(filter.limit ?? 5000, 20_000));
    return this.db.all(`SELECT * FROM memories WHERE ${where.join(" AND ")} ORDER BY pinned DESC, updated DESC LIMIT ?`, ...args).map(r => this.row(r)!);
  }

  counts(): { active: number; archived: number; deleted: number; proposals: number } {
    const by = Object.fromEntries(this.db.all("SELECT status, COUNT(*) AS n FROM memories GROUP BY status").map(r => [String(r.status), Number(r.n)]));
    return { active: by.active ?? 0, archived: by.archived ?? 0, deleted: by.deleted ?? 0,
      proposals: Number(this.db.get("SELECT COUNT(*) AS n FROM proposals")!.n) };
  }

  /** Applies limits and removes credentials; every path into the store goes through here. */
  private clean(input: MemoryInput): Required<Pick<MemoryInput, "scope" | "title" | "body" | "tags" | "audience" | "sources">> & MemoryInput & { type: MemoryKind } {
    if (!SCOPES.includes(input.scope)) throw new MemoryError(`scope must be one of ${SCOPES.join(", ")}`);
    const body = redact(String(input.body ?? "")).trim();
    if (!body) throw new MemoryError("A memory needs content");
    if (body.length > MAX_BODY) throw new MemoryError(`A memory is limited to ${MAX_BODY} characters; keep one fact per memory`);
    const title = redact(String(input.title ?? "").replace(/\s+/g, " ")).trim() || body.split("\n")[0].replace(/^#+\s*/, "");
    const list = (values: string[] | undefined, max: number, size: number) =>
      [...new Set((values ?? []).filter(v => typeof v === "string").map(v => v.trim().slice(0, size)).filter(Boolean))].slice(0, max);
    const audience = list(input.audience, 32, 1100);
    if (audience.some(a => a !== "*" && !/^(agent|project|bridge):.+/.test(a))) throw new MemoryError("shareWith entries are \"*\", agent:<id>, project:<key> or bridge:<id>");
    const type = TYPES.includes(input.type as MemoryKind) ? input.type as MemoryKind : "fact";
    if (input.scope === "project" && !input.project) throw new MemoryError("This chat has no project folder; use another scope");
    if (input.scope === "session" && !input.session) throw new MemoryError("Session memory needs a chat");
    return { ...input, title: title.slice(0, MAX_TITLE), body, type, tags: list(input.tags, 12, 40), audience, sources: list(input.sources, 20, 600),
      confidence: input.confidence && ["low", "medium", "high"].includes(input.confidence) ? input.confidence : undefined };
  }

  private save(memory: Memory, op: string, insert: boolean): Memory {
    const data = JSON.stringify({ projectName: memory.projectName, tags: memory.tags, audience: memory.audience,
      confidence: memory.confidence, author: memory.author, sources: memory.sources });
    const values = [memory.scope, memory.owner, memory.project, memory.session ?? "", memory.type, memory.title, memory.body, memory.status,
      memory.revision, memory.created, memory.updated, memory.expires ?? 0, contentHash(memory.body), memory.pinned ? 1 : 0,
      memory.origin?.bridge ?? "", memory.origin?.id ?? "", memory.origin?.syncedAt ?? 0, data] as (string | number)[];
    if (insert) this.db.run(`INSERT INTO memories(scope,owner,project,session,type,title,body,status,revision,created,updated,expires,hash,pinned,origin,originId,syncedAt,data,id)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, ...values, memory.id);
    else this.db.run(`UPDATE memories SET scope=?,owner=?,project=?,session=?,type=?,title=?,body=?,status=?,revision=?,created=?,updated=?,expires=?,hash=?,pinned=?,
      origin=?,originId=?,syncedAt=?,data=? WHERE id=?`, ...values, memory.id);
    // Copies from another bridge keep their history there.
    if (!memory.origin) {
      const { uses: _u, lastUsed: _l, ...snapshot } = memory;
      this.db.run("INSERT INTO revisions VALUES(?,?,?,?,?,?)", memory.id, memory.revision, memory.updated, op, JSON.stringify(memory.author), JSON.stringify(snapshot));
      this.db.run("DELETE FROM revisions WHERE memory=? AND revision<=?", memory.id, memory.revision - MAX_REVISIONS);
    }
    return memory;
  }

  /** An active memory of the same scope that already says this, among those the caller may know about. */
  similar(input: { scope: Scope; project?: string; session?: string; title?: string; body: string }, visible: (memory: Memory) => boolean = () => true): { memory: Memory; exact: boolean } | undefined {
    const body = redact(input.body).trim();
    const same = this.db.all("SELECT * FROM memories WHERE hash=? AND status='active' AND origin=''", contentHash(body)).map(r => this.row(r)!)
      .find(m => m.scope === input.scope && m.project === (input.project ?? "") && (m.scope !== "session" || m.session === input.session) && visible(m));
    if (same) return { memory: same, exact: true };
    const text = `${input.title ?? ""} ${body}`;
    let best: { memory: Memory; score: number } | undefined;
    for (const row of this.db.all("SELECT * FROM memories WHERE status='active' AND origin='' AND scope=? AND project=? ORDER BY updated DESC LIMIT 400", input.scope, input.project ?? "")) {
      const memory = this.row(row)!;
      if ((memory.scope === "session" && memory.session !== input.session) || !visible(memory)) continue;
      const score = Math.max(similarity(text, `${memory.title} ${memory.body}`), similarity(body, memory.body));
      if (score >= 0.72 && score > (best?.score ?? 0)) best = { memory, score };
    }
    return best && { memory: best.memory, exact: false };
  }

  create(input: MemoryInput, author: Author, opts: { allowSimilar?: boolean; op?: string; visible?: (memory: Memory) => boolean } = {}): Memory {
    const clean = this.clean(input);
    const memory = this.db.tx(() => {
      const found = opts.allowSimilar ? undefined : this.similar(clean, opts.visible);
      if (found) throw new DuplicateMemory(found.memory);
      const now = this.now();
      return this.save({
        id: newId("mem"), scope: clean.scope, owner: author.agent, project: clean.scope === "personal" ? "" : clean.project ?? "", projectName: clean.projectName ?? "",
        ...(clean.scope === "session" ? { session: clean.session } : {}), type: clean.type, title: clean.title, body: clean.body, tags: clean.tags,
        audience: clean.audience.length || clean.scope !== "shared" ? clean.audience : ["*"],
        ...(clean.confidence ? { confidence: clean.confidence as Memory["confidence"] } : {}), status: "active", revision: 1,
        created: now, updated: now, ...(clean.expires ? { expires: clean.expires } : {}), author, sources: clean.sources, pinned: clean.pinned === true, uses: 0,
      }, opts.op ?? "create", true);
    });
    this.onChange?.(memory);
    return memory;
  }

  update(id: string, patch: Partial<MemoryInput>, author: Author, expectedRevision?: number, op = "update"): Memory {
    const memory = this.db.tx(() => {
      const current = this.get(id);
      if (!current || current.status === "deleted") throw new MemoryError("No such memory");
      if (current.origin) throw new MemoryError("This is a copy from another bridge; change it there");
      if (expectedRevision !== undefined && expectedRevision !== current.revision) throw new RevisionConflict(current);
      const given = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) as Partial<MemoryInput>;
      const clean = this.clean({ ...current, expires: current.expires ?? null, ...given });
      return this.save({
        ...current, scope: clean.scope, type: clean.type, title: clean.title, body: clean.body, tags: clean.tags, sources: clean.sources,
        project: clean.scope === "personal" ? "" : clean.project ?? "", projectName: clean.projectName ?? "",
        audience: clean.audience.length || clean.scope !== "shared" ? clean.audience : ["*"],
        confidence: clean.confidence as Memory["confidence"], expires: clean.expires ?? undefined, pinned: clean.pinned === true,
        session: clean.scope === "session" ? clean.session : undefined, author, revision: current.revision + 1, updated: this.now(),
      }, op, false);
    });
    this.onChange?.(memory);
    return memory;
  }

  setStatus(id: string, status: Memory["status"], author: Author, expectedRevision?: number): Memory {
    const memory = this.db.tx(() => {
      const current = this.get(id);
      if (!current) throw new MemoryError("No such memory");
      if (current.origin) throw new MemoryError("This is a copy from another bridge; change it there");
      if (expectedRevision !== undefined && expectedRevision !== current.revision) throw new RevisionConflict(current);
      if (current.status === status) return current;
      const op = status === "active" ? "restore" : status === "archived" ? "archive" : "delete";
      return this.save({ ...current, status, author, revision: current.revision + 1, updated: this.now() }, op, false);
    });
    this.onChange?.(memory);
    return memory;
  }

  history(id: string): { revision: number; at: number; op: string; author: Author; memory: Memory }[] {
    return this.db.all("SELECT * FROM revisions WHERE memory=? ORDER BY revision DESC", id).map(r => ({
      revision: Number(r.revision), at: Number(r.at), op: String(r.op), author: json(r.author, { agent: "?" }), memory: json(r.snapshot, {} as Memory),
    }));
  }

  /** Brings an earlier version back as a new revision, so that undoing can itself be undone. */
  revert(id: string, revision: number, author: Author): Memory {
    const old = this.history(id).find(h => h.revision === revision)?.memory;
    if (!old) throw new MemoryError("That version is no longer kept");
    const current = this.get(id)!;
    if (current.status === "deleted") this.setStatus(id, "active", author);
    const { title, body, type, tags, audience, scope, confidence, project, projectName, session, sources, pinned } = old;
    return this.update(id, { title, body, type, tags, audience, scope, confidence, project, projectName, session, sources, pinned, expires: old.expires ?? null }, author, undefined, "revert");
  }

  /** Removes a deleted memory and its history for good. */
  purge(id: string): boolean {
    const memory = this.get(id);
    if (!memory || memory.status !== "deleted") return false;
    this.db.tx(() => {
      this.db.run("DELETE FROM memories WHERE id=?", id);
      this.db.run("DELETE FROM proposals WHERE memory=?", id);
      this.db.run("UPDATE access SET title='' WHERE ref=?", id);
    });
    this.onChange?.(memory);
    return true;
  }

  /** Two entries that say the same thing: one keeps living, the other is archived and named as its source. */
  merge(keep: string, drop: string, body: string | undefined, author: Author): Memory {
    if (keep === drop) throw new MemoryError("Choose two different memories");
    const other = this.get(drop), kept = this.get(keep);
    if (!other || !kept) throw new MemoryError("No such memory");
    return this.db.tx(() => {
      const merged = this.update(keep, { ...(body ? { body } : {}), sources: [...kept.sources, drop, ...other.sources], tags: [...kept.tags, ...other.tags] }, author, undefined, "merge");
      this.setStatus(drop, "archived", author);
      return merged;
    });
  }

  duplicates(limit = 50): { a: Memory; b: Memory; score: number }[] {
    const out: { a: Memory; b: Memory; score: number }[] = [];
    const groups = new Map<string, Memory[]>();
    for (const m of this.list({ limit: 2000 })) {
      if (m.origin) continue;
      const key = `${m.scope}|${m.project}|${m.session ?? ""}`;
      const group = groups.get(key) ?? [];
      // Newest first; comparing every pair of a very large group is not worth the time.
      if (group.length < 250) group.push(m);
      groups.set(key, group);
    }
    for (const group of groups.values()) for (let i = 0; i < group.length; i++) for (let j = i + 1; j < group.length; j++) {
      const score = similarity(`${group[i].title} ${group[i].body}`, `${group[j].title} ${group[j].body}`);
      if (score >= 0.55) out.push({ a: group[i], b: group[j], score });
    }
    return out.sort((x, y) => y.score - x.score).slice(0, limit);
  }

  used(ids: string[]): void {
    for (const id of ids) this.db.run("UPDATE memories SET uses=uses+1, lastUsed=? WHERE id=?", this.now(), id);
  }

  // ───────────────────────────── review queue ─────────────────────────────

  proposals(): Proposal[] {
    return this.db.all("SELECT * FROM proposals ORDER BY created DESC").map(r => ({
      ...json<Omit<Proposal, "id">>(r.data, {} as Omit<Proposal, "id">), id: String(r.id), kind: r.kind as Proposal["kind"], created: Number(r.created),
      ...(r.memory ? { memory: String(r.memory) } : {}),
    }));
  }

  propose(p: Omit<Proposal, "id" | "created">): Proposal {
    if (p.input?.body !== undefined) this.clean({ scope: "personal", ...this.get(p.memory ?? ""), ...p.input } as MemoryInput);
    const input = p.input && { ...p.input, ...(p.input.body !== undefined ? { body: redact(p.input.body) } : {}), ...(p.input.title !== undefined ? { title: redact(p.input.title) } : {}) };
    return this.db.tx(() => {
      const pending = this.proposals();
      const same = pending.find(q => q.kind === p.kind && q.memory === p.memory && q.author.agent === p.author.agent &&
        contentHash(q.input?.body ?? "") === contentHash(input?.body ?? "") && q.input?.scope === input?.scope);
      if (same) return same;
      if (pending.length >= MAX_PENDING) throw new MemoryError("Too many suggestions are waiting for the user; try again after they review some");
      const proposal: Proposal = { ...p, input, id: newId("prop"), created: this.now() };
      const { id, kind, memory, created, ...data } = proposal;
      this.db.run("INSERT INTO proposals VALUES(?,?,?,?,?)", id, memory ?? "", kind, created, JSON.stringify(data));
      return proposal;
    });
  }

  dropProposals(memory: string, kind: Proposal["kind"], agent: string): void {
    for (const p of this.proposals()) if (p.memory === memory && p.kind === kind && p.author.agent === agent) this.db.run("DELETE FROM proposals WHERE id=?", p.id);
  }

  review(id: string, accept: boolean, reviewer: Author, edit?: Partial<MemoryInput>): Memory | undefined {
    return this.db.tx(() => {
      const p = this.proposals().find(q => q.id === id);
      if (!p) throw new MemoryError("No such suggestion");
      let result: Memory | undefined;
      if (accept) {
        const current = p.memory ? this.get(p.memory) : undefined;
        if (p.memory && !current) throw new MemoryError("The memory no longer exists; discard this suggestion");
        const input = { ...p.input, ...edit };
        if (p.kind === "create") result = this.create(input as MemoryInput, p.author, { allowSimilar: true });
        else if (p.kind === "delete") result = this.setStatus(p.memory!, "deleted", reviewer);
        else {
          // A conflict is accepted knowingly; any other suggestion must still fit what it was made for.
          if (p.kind !== "conflict" && p.baseRevision !== undefined && p.baseRevision !== current!.revision && !edit) throw new RevisionConflict(current!);
          result = this.update(p.memory!, input, p.author, undefined, p.kind);
        }
      }
      this.db.run("DELETE FROM proposals WHERE id=?", id);
      return result;
    });
  }

  // ───────────────────────────── access log ─────────────────────────────

  logAccess(record: Omit<AccessRecord, "at">): void {
    this.db.run("INSERT INTO access(at,actor,agent,session,prompt,bridge,action,ref,title) VALUES(?,?,?,?,?,?,?,?,?)", this.now(), record.actor, record.agent,
      record.session ?? "", record.prompt ?? "", record.bridge ?? "", record.action, record.ref.slice(0, 700), record.title.slice(0, 200));
  }

  access(filter: { ref?: string; session?: string; prompt?: string; before?: number; limit?: number } = {}): (AccessRecord & { id: number })[] {
    const where = ["1=1"], args: (string | number)[] = [];
    if (filter.ref) { where.push("ref=?"); args.push(filter.ref); }
    if (filter.session) { where.push("session=?"); args.push(filter.session); }
    if (filter.prompt) { where.push("prompt=?"); args.push(filter.prompt); }
    if (filter.before) { where.push("id<?"); args.push(filter.before); }
    args.push(Math.min(filter.limit ?? 100, 500));
    return this.db.all(`SELECT * FROM access WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`, ...args).map(r => ({
      id: Number(r.id), at: Number(r.at), actor: r.actor as AccessRecord["actor"], agent: String(r.agent), action: r.action as AccessRecord["action"],
      ref: String(r.ref), title: String(r.title), ...(r.session ? { session: String(r.session) } : {}),
      ...(r.prompt ? { prompt: String(r.prompt) } : {}), ...(r.bridge ? { bridge: String(r.bridge) } : {}),
    }));
  }

  // ───────────────────────────── handoffs and what a chat was already given ─────────────────────────────

  saveHandoff(h: Omit<Handoff, "id" | "created">): Handoff {
    const clean = redactDeep(h.body);
    return this.db.tx(() => {
      // An automatic checkpoint replaces the previous one of its chat; what an agent wrote is kept.
      if (h.kind === "checkpoint") this.db.run("DELETE FROM handoffs WHERE session=? AND kind='checkpoint'", h.session);
      const saved: Handoff = { ...h, title: redact(h.title).slice(0, MAX_TITLE), body: clean, id: newId("hand"), created: this.now() };
      this.db.run("INSERT INTO handoffs VALUES(?,?,?,?,?,?,?,?)", saved.id, saved.kind, saved.created, saved.agent, saved.session, saved.project, saved.title, JSON.stringify(clean));
      this.db.run("DELETE FROM handoffs WHERE session=? AND kind='handoff' AND id NOT IN (SELECT id FROM handoffs WHERE session=? AND kind='handoff' ORDER BY created DESC LIMIT 5)", h.session, h.session);
      return saved;
    });
  }

  handoffs(filter: { project?: string; session?: string; limit?: number }): Handoff[] {
    const where = filter.session ? "session=?" : "project=?";
    return this.db.all(`SELECT * FROM handoffs WHERE ${where} ORDER BY kind='handoff' DESC, created DESC LIMIT ?`, filter.session ?? filter.project ?? "", filter.limit ?? 20)
      .map(r => ({ id: String(r.id), kind: r.kind as Handoff["kind"], created: Number(r.created), agent: String(r.agent), session: String(r.session),
        project: String(r.project), title: String(r.title), body: json(r.body, { by: "transcript" } as HandoffBody) }));
  }
  handoff(id: string): Handoff | undefined {
    const row = this.db.get("SELECT session FROM handoffs WHERE id=?", id);
    return row && this.handoffs({ session: String(row.session), limit: 10 }).find(h => h.id === id);
  }

  given(session: string): Set<string> { return new Set(this.db.all("SELECT ref FROM given WHERE session=?", session).map(r => String(r.ref))); }
  give(session: string, refs: string[]): void { for (const ref of refs) this.db.run("INSERT OR REPLACE INTO given VALUES(?,?,?)", session, ref, this.now()); }
  forgetGiven(session: string): void { this.db.run("DELETE FROM given WHERE session=?", session); }

  /** A deleted chat takes its private memories, checkpoints and access records with it. */
  forgetSession(session: string): void {
    const gone: Memory[] = [];
    this.db.tx(() => {
      for (const row of this.db.all("SELECT * FROM memories WHERE scope='session' AND session=?", session)) {
        gone.push({ ...this.row(row)!, status: "deleted" });
        this.db.run("DELETE FROM memories WHERE id=?", String(row.id));
      }
      this.db.run("DELETE FROM handoffs WHERE session=?", session);
      this.db.run("DELETE FROM given WHERE session=?", session);
      this.db.run("DELETE FROM access WHERE session=?", session);
      this.db.run("DELETE FROM access WHERE ref LIKE ? ESCAPE '\\'", `conv:${session.replace(/[\\%_]/g, "\\$&")}%`);
    });
    for (const memory of gone) this.onChange?.(memory);
  }

  // ───────────────────────────── copies from other bridges ─────────────────────────────

  /** Replaces what is cached from a bridge; entries it no longer offers disappear here. */
  syncCopies(bridge: string, items: Memory[]): { added: number; removed: number } {
    const now = this.now();
    const changed: Memory[] = [];
    const result = this.db.tx(() => {
      const have = new Map(this.db.all("SELECT * FROM memories WHERE origin=?", bridge).map(r => [String(r.originId), this.row(r)!]));
      let added = 0;
      for (const item of items) {
        const old = have.get(item.id);
        have.delete(item.id);
        if (old && old.revision === item.revision) { this.db.run("UPDATE memories SET syncedAt=? WHERE id=?", now, old.id); continue; }
        const { uses: _u, lastUsed: _l, ...rest } = item;
        const clean = this.clean({ ...item, session: undefined, scope: item.scope === "session" ? "project" : item.scope, expires: item.expires });
        const copy: Memory = { ...rest, title: clean.title, body: clean.body, tags: clean.tags, id: old?.id ?? newId("mem"), pinned: false, uses: old?.uses ?? 0,
          origin: { bridge, id: item.id, syncedAt: now } };
        changed.push(this.save(copy, "sync", !old));
        if (!old) added++;
      }
      for (const old of have.values()) { this.db.run("DELETE FROM memories WHERE id=?", old.id); changed.push({ ...old, status: "deleted" }); }
      return { added, removed: have.size };
    });
    for (const memory of changed) this.onChange?.(memory);
    return result;
  }

  copies(): { bridge: string; count: number; syncedAt: number }[] {
    return this.db.all("SELECT origin, COUNT(*) AS n, MAX(syncedAt) AS at FROM memories WHERE origin<>'' GROUP BY origin")
      .map(r => ({ bridge: String(r.origin), count: Number(r.n), syncedAt: Number(r.at) }));
  }

  // ───────────────────────────── housekeeping, export and backup ─────────────────────────────

  housekeep(): void {
    const now = this.now();
    this.db.tx(() => {
      for (const r of this.db.all("SELECT * FROM memories WHERE status='deleted' AND origin='' AND updated<?", now - TRASH_DAYS * DAY)) {
        this.db.run("DELETE FROM memories WHERE id=?", String(r.id));
      }
      this.db.run("DELETE FROM access WHERE at<? OR id<=(SELECT MAX(id) FROM access)-?", now - 90 * DAY, MAX_ACCESS);
      this.db.run("DELETE FROM given WHERE at<?", now - 60 * DAY);
      this.db.run("DELETE FROM handoffs WHERE kind='checkpoint' AND created<?", now - 180 * DAY);
    });
    const policy = this.policy;
    const rules = policy.rules.filter(r => r.expires === undefined || r.expires > now);
    if (rules.length !== policy.rules.length) this.setPolicy({ ...policy, rules });
    for (const { bridge, syncedAt } of this.copies()) if (syncedAt < now - this.settings.sync.keepDays * DAY) this.syncCopies(bridge, []);
    this.backup(false);
  }

  /** Everything needed to rebuild the store, without credentials or the access log. */
  export(): Record<string, unknown> {
    const memories = [...this.list({ limit: 20_000 }), ...this.list({ status: "archived", limit: 20_000 })].filter(m => !m.origin);
    return { format: "codeaw-memory", version: 1, exportedAt: new Date(this.now()).toISOString(),
      memories: memories.map(({ uses: _u, lastUsed: _l, ...m }) => ({ ...m, history: this.history(m.id).map(({ revision, at, op, author, memory }) =>
        ({ revision, at, op, author, title: memory.title, body: memory.body })) })) };
  }

  import(data: unknown, author: Author, opts: { keepIds?: boolean } = {}): { imported: number; skipped: number } {
    const file = z.object({ format: z.literal("codeaw-memory"), version: z.literal(1), memories: z.array(z.record(z.string(), z.unknown())).max(20_000) }).safeParse(data);
    if (!file.success) throw new MemoryError("Not a Codeaw memory export");
    let imported = 0, skipped = 0;
    const saved: Memory[] = [];
    this.db.tx(() => {
      for (const raw of file.data.memories as (Partial<Memory> & Record<string, unknown>)[]) {
        try {
          const clean = this.clean(raw as unknown as MemoryInput);
          const id = typeof raw.id === "string" && /^mem_[0-9a-f]{16}$/.test(raw.id) ? raw.id : undefined;
          if ((id && this.get(id)) || this.similar(clean)?.exact) { skipped++; continue; }
          const time = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0 && v <= this.now() ? v : this.now();
          saved.push(this.save({ id: id ?? newId("mem"), scope: clean.scope, owner: typeof raw.owner === "string" ? raw.owner.slice(0, 128) : author.agent,
            project: clean.project ?? "", projectName: String(clean.projectName ?? "").slice(0, 200), ...(clean.scope === "session" ? { session: clean.session } : {}),
            type: clean.type, title: clean.title, body: clean.body, tags: clean.tags, audience: opts.keepIds ? clean.audience : clean.audience.filter(a => !a.startsWith("bridge:")),
            ...(clean.confidence ? { confidence: clean.confidence as Memory["confidence"] } : {}), status: raw.status === "archived" ? "archived" : "active",
            revision: 1, created: time(raw.created), updated: time(raw.updated), ...(typeof raw.expires === "number" ? { expires: raw.expires } : {}),
            author: opts.keepIds && raw.author ? raw.author : author, sources: clean.sources, pinned: raw.pinned === true, uses: 0 }, "import", true));
          imported++;
        } catch (error) {
          if (!(error instanceof MemoryError)) throw error;
          skipped++;
        }
      }
    });
    for (const memory of saved) this.onChange?.(memory);
    return { imported, skipped };
  }

  /** A readable JSON copy, at most one a day unless asked for; seven are kept. */
  backup(force: boolean): string | undefined {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    const file = path.join(this.backupDir, `memory-${day}.json`);
    if (!force && (fs.existsSync(file) || !this.db.get("SELECT 1 FROM memories WHERE origin='' LIMIT 1"))) return undefined;
    writeFileAtomic(file, JSON.stringify({ ...this.export(), policy: this.policy }), 0o600);
    for (const old of this.backups().slice(7)) fs.rmSync(path.join(this.backupDir, old), { force: true });
    return file;
  }

  backups(): string[] {
    try { return fs.readdirSync(this.backupDir).filter(f => /^memory-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().reverse(); }
    catch { return []; }
  }

  /** Brings back what a backup has and the store no longer does; nothing that exists is changed. */
  restoreBackup(name: string, author: Author): { imported: number; skipped: number } {
    const data = this.backups().includes(name) ? readJson<unknown>(path.join(this.backupDir, name), undefined) : undefined;
    if (!data) throw new MemoryError("No such backup");
    return this.import(data, author);
  }

  private restoreNewestBackup(): number | undefined {
    for (const name of this.backups()) {
      const data = readJson<Record<string, unknown> | undefined>(path.join(this.backupDir, name), undefined);
      if (!data) continue;
      try {
        const { imported } = this.import(data, { agent: "user", name: "backup" }, { keepIds: true });
        const policy = PolicySchema.safeParse(data.policy);
        // Lost permissions must not reopen anything: without a saved policy everything stays private.
        this.setPolicy(policy.success ? policy.data : { preset: "isolated" });
        return imported;
      } catch { /* try an older one */ }
    }
    this.setPolicy({ preset: "isolated" });
    return undefined;
  }
}
