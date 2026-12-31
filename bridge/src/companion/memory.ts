import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MemoryHistory, type Provenance } from "./memory-history.js";
import { MemoryFtsIndex, type IndexedDoc } from "./memory-index.js";
import YAML from "yaml";
import { writeFileAtomic } from "../util/paths.js";

export const MEMORY_TYPES = ["user", "feedback", "project", "reference", "event"] as const;
export type MemoryType = typeof MEMORY_TYPES[number];
export const MEMORY_CONFIDENCE = ["low", "medium", "high"] as const;
type Confidence = typeof MEMORY_CONFIDENCE[number];
const isConfidence = (value: unknown): value is Confidence => MEMORY_CONFIDENCE.includes(value as Confidence);

export interface MemoryEntry {
  memoryId: string;
  revision: number;
  origin: Provenance["origin"];
  scope: "local_private" | "session";
  sessionId?: string;
  name: string;
  description: string;
  type: MemoryType;
  created: string;
  updated: string;
  /** The chat a memory came from, when known. */
  source?: string;
  /** For events: when it happens (ISO date or date-time), so briefings can find what is due. */
  when?: string;
  confidence?: Confidence;
  lastUsed?: string;
  topic?: string;
}

export interface MemoryWrite {
  scope?: "local_private" | "session";
  name: string;
  description: string;
  type?: string;
  body: string;
  source?: string;
  when?: string;
  confidence?: Confidence;
  lastUsed?: string;
  topic?: string;
}

type MemoryChange =
  | { op: "write"; input: MemoryWrite }
  | { op: "delete"; name: string }
  | { op: "profile"; text: string };

type Proposal = MemoryChange & {
  id: string;
  source: string;
  origin: "tool" | "extraction";
  created: string;
  baseRevision: string | null;
  runId?: string;
};

const TRASH_TTL = 30 * 86_400_000;

export interface SearchHit { kind: "memory" | "journal"; name: string; description: string; excerpt: string; score: number }

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_BODY = 20_000;
const PROFILE = "profile";

/** Lower-case, dash-separated, ASCII only; non-ASCII names get a stable fallback. */
export function memorySlug(name: string): string {
  const slug = name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64).replace(/-+$/g, "");
  if (slug && NAME.test(slug)) return slug;
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.codePointAt(0)!) >>> 0;
  return `memory-${hash.toString(36)}`;
}

function terms(query: string): string[] {
  const out = new Set<string>();
  for (const word of query.toLowerCase().split(/[\s,.;:!?，。；：！？、]+/).filter(Boolean)) {
    out.add(word);
    // CJK text has no spaces: also match its two-character pieces.
    const cjk = [...word].filter((ch) => /[぀-ヿ㐀-鿿가-힯]/.test(ch));
    if (cjk.length >= 2) for (let i = 0; i < cjk.length - 1; i++) out.add(cjk[i] + cjk[i + 1]);
  }
  return [...out].filter((t) => t.length > 0);
}

function score(text: string, words: string[]): number {
  const lower = text.toLowerCase();
  let total = 0;
  for (const w of words) {
    let index = lower.indexOf(w);
    let hits = 0;
    while (index >= 0 && hits < 20) { hits++; index = lower.indexOf(w, index + w.length); }
    total += hits * Math.min(4, w.length);
  }
  return total;
}

function excerpt(text: string, words: string[], width = 220): string {
  const lower = text.toLowerCase();
  const at = words.map((w) => lower.indexOf(w)).filter((i) => i >= 0).sort((a, b) => a - b)[0] ?? 0;
  const start = Math.max(0, at - 60);
  return (start > 0 ? "…" : "") + text.slice(start, start + width).replace(/\s+/g, " ").trim() + (start + width < text.length ? "…" : "");
}

/**
 * Long-term memory as Markdown files, one fact per file with YAML front matter, like
 * Devin's and Claude Code's memory. `profile.md` is the always-loaded core profile.
 */
export class MemoryStore {
  readonly dir: string;
  readonly journalDir: string;

  private readonly versions: MemoryHistory;
  private readonly fts: MemoryFtsIndex;

  constructor(root: string) {
    this.dir = path.join(root, "memory");
    this.versions = new MemoryHistory(this.dir);
    this.fts = new MemoryFtsIndex(this.dir);
    this.journalDir = path.join(this.dir, "journal");
  }

  close(): void {
    this.fts.close();
  }

  private file(name: string): string {
    if (name === PROFILE || name === "memory") throw new Error("Reserved memory name");
    if (!NAME.test(name)) throw new Error(`Invalid memory name "${name}": use lower-case letters, digits and dashes`);
    return path.join(this.dir, `${name}.md`);
  }

  private parse(name: string, raw: string, provenance?: Provenance): { entry: MemoryEntry; body: string } | undefined {
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
    if (!match) return undefined;
    let front: any;
    try { front = YAML.parse(match[1]) ?? {}; } catch { return undefined; }
    if (front.scope && !["local_private", "session"].includes(front.scope)) return;
    if (front.scope === "session" && (typeof front.sessionId !== "string" || !front.sessionId)) return;
    const type = MEMORY_TYPES.includes(front.type) ? front.type : "user";
    const fields = {
      name, type,
      description: String(front.description ?? "").slice(0, 300),
      created: String(front.created ?? ""),
      updated: String(front.updated ?? front.created ?? ""),
      ...(front.source ? { source: String(front.source) } : {}),
      ...(front.when ? { when: String(front.when) } : {}),
      ...(isConfidence(front.confidence) ? { confidence: front.confidence } : {}),
      ...(typeof front.lastUsed === "string" ? { lastUsed: front.lastUsed.slice(0, 64) } : {}),
      ...(typeof front.topic === "string" ? { topic: front.topic.slice(0, 120) } : {}),
      sessionId: front.scope === "session" ? front.sessionId : undefined,
    };
    const body = match[2].trim();
    const version = this.versions.observe(name, raw, body, fields, provenance,
      typeof front.memoryId === "string" && /^[a-f0-9-]{36}$/.test(front.memoryId) ? front.memoryId : undefined);
    return { entry: { ...fields, ...version }, body };
  }

  list(sessionId?: string): MemoryEntry[] {
    let names: string[];
    try { names = fs.readdirSync(this.dir); } catch { return []; }
    const usage = this.fts.allLastUsed();
    const entries: MemoryEntry[] = [];
    for (const file of names) {
      if (!file.endsWith(".md") || file === "MEMORY.md") continue;
      const name = file.slice(0, -3);
      if (name === PROFILE || name === "memory" || !NAME.test(name)) continue;
      try {
        const parsed = this.parse(name, fs.readFileSync(path.join(this.dir, file), "utf8"));
        if (parsed && this.visible(parsed.entry, sessionId)) {
          const used = usage.get(name);
          if (used && (!parsed.entry.lastUsed || used > parsed.entry.lastUsed)) parsed.entry.lastUsed = used;
          entries.push(parsed.entry);
        }
      } catch { /* unreadable: skip */ }
    }
    return entries.sort((a, b) => b.updated.localeCompare(a.updated) || a.name.localeCompare(b.name));
  }

  // Undefined is the paired-device management view; empty string is a scheduled run.
  private visible(entry: MemoryEntry, sessionId?: string) {
    return sessionId === undefined || entry.scope === "local_private" || entry.sessionId === sessionId;
  }

  read(name: string, sessionId?: string, trackUse = false): { entry: MemoryEntry; body: string } | undefined {
    if (!NAME.test(name) || name === PROFILE || name === "memory") return;
    const file = this.file(name);
    if (!fs.existsSync(file)) return;
    const result = this.parse(name, fs.readFileSync(file, "utf8"));
    if (!result || !this.visible(result.entry, sessionId)) return;
    if (trackUse) this.fts.touch(name);
    const used = this.fts.lastUsed(name);
    if (used && (!result.entry.lastUsed || used > result.entry.lastUsed)) result.entry.lastUsed = used;
    return result;
  }

  history(name: string) {
    if (name === PROFILE) {
      if (!fs.existsSync(path.join(this.dir, "profile.md"))) return;
      this.profile();
    } else if (!this.read(name)) return;
    return this.versions.load(name);
  }

  private normalize(input: MemoryWrite): MemoryWrite {
    const name = NAME.test(input.name) ? input.name : memorySlug(input.name);
    this.file(name);
    if (input.scope !== undefined && input.scope !== "session" && input.scope !== "local_private") throw new Error("Invalid memory scope");
    const body = String(input.body ?? "").trim();
    if (!body) throw new Error("A memory needs a body");
    if (body.length > MAX_BODY) throw new Error(`A memory body is limited to ${MAX_BODY} characters`);
    if (input.confidence !== undefined && !isConfidence(input.confidence)) throw new Error("Invalid memory confidence");
    if (input.lastUsed !== undefined && (typeof input.lastUsed !== "string" || !Number.isFinite(Date.parse(input.lastUsed)))) {
      throw new Error("Invalid memory lastUsed date");
    }
    if (input.topic !== undefined && (typeof input.topic !== "string" || !input.topic.trim())) throw new Error("Invalid memory topic");
    return { ...input, name, body, description: String(input.description ?? "").slice(0, 300),
      lastUsed: input.lastUsed === undefined ? undefined : new Date(input.lastUsed).toISOString(),
      topic: input.topic?.trim().replace(/\s+/g, " ").slice(0, 120),
      type: MEMORY_TYPES.includes(input.type as MemoryType) ? input.type : undefined, when: input.when?.slice(0, 64) };
  }

  write(raw: MemoryWrite, provenance: Provenance = { origin: "app", source: "app" }): MemoryEntry {
    const input = this.normalize(raw);
    const { name, body } = input;
    const previous = this.read(name);
    if (!previous && fs.existsSync(this.file(name))) throw new Error("Cannot replace unreadable memory");
    const scope = previous?.entry.scope ?? input.scope ?? "local_private";
    const sessionId = previous?.entry.sessionId ?? (scope === "session" ? input.source : undefined);
    if (scope === "session" && !sessionId?.startsWith("companion:")) throw new Error("Session memory needs a chat");
    const now = new Date().toISOString();
    const type: MemoryType = MEMORY_TYPES.includes(input.type as MemoryType) ? input.type as MemoryType : previous?.entry.type ?? "user";
    const entry = {
      memoryId: previous?.entry.memoryId ?? crypto.randomUUID(), scope, ...(sessionId ? { sessionId } : {}),
      name, type,
      description: String(input.description || previous?.entry.description || body.split("\n")[0]).slice(0, 300),
      created: previous?.entry.created || now,
      updated: now,
      ...(input.source ?? previous?.entry.source ? { source: input.source ?? previous?.entry.source } : {}),
      ...(input.when ?? previous?.entry.when ? { when: input.when ?? previous?.entry.when } : {}),
      ...(input.confidence ?? previous?.entry.confidence ? { confidence: input.confidence ?? previous?.entry.confidence } : {}),
      ...(input.lastUsed ?? previous?.entry.lastUsed ? { lastUsed: input.lastUsed ?? previous?.entry.lastUsed } : {}),
      ...(input.topic ?? previous?.entry.topic ? { topic: input.topic ?? previous?.entry.topic } : {}),
    };
    fs.mkdirSync(this.dir, { recursive: true });
    const markdown = `---\n${YAML.stringify(entry).trim()}\n---\n\n${body}\n`;
    writeFileAtomic(this.file(name), markdown);
    const saved = this.parse(name, markdown, provenance)!;
    this.writeIndex();
    return saved.entry;
  }

  writeDirect(raw: MemoryWrite, provenance: Provenance = { origin: "app", source: "app" }): MemoryEntry {
    const input = this.normalize(raw);
    const current = this.read(input.name);
    if (current && !this.visible(current.entry, input.source ?? "")) throw new Error("Memory name unavailable");
    if (current && input.scope && input.scope !== current.entry.scope) throw new Error("Use a new name for a different memory scope");
    return this.write(input, provenance);
  }

  revisionSnapshot(): (input: MemoryWrite) => boolean {
    const entries = new Map(this.list().map(entry => [entry.name, entry]));
    return input => {
      const { name } = this.normalize(input);
      const before = entries.get(name);
      const current = this.read(name)?.entry;
      return before?.memoryId === current?.memoryId && before?.revision === current?.revision;
    };
  }

  private revision(change: MemoryChange): string | null {
    const file = change.op === "profile" ? path.join(this.dir, "profile.md")
      : this.file(change.op === "write" ? change.input.name : change.name);
    try {
      return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  // Pending suggestions are deliberately absent from list, index, search and model context.
  private get queueFile(): string { return path.join(this.dir, "proposals.json"); }

  proposals(): Proposal[] {
    if (!fs.existsSync(this.queueFile)) return [];
    const items = JSON.parse(fs.readFileSync(this.queueFile, "utf8"));
    if (!Array.isArray(items)) throw new Error("Invalid memory proposal queue");
    return items;
  }

  propose(change: MemoryChange, source: string, origin: Proposal["origin"] = "tool", runId?: string): Proposal {
    if (origin === "extraction" && change.op !== "write") throw new Error("Extraction can only suggest writes");
    if (change.op === "write") change = { op: "write", input: this.normalize({ ...change.input, source }) };
    if (change.op === "profile" && (!change.text.trim() || change.text.length > MAX_BODY)) throw new Error("Invalid profile length");
    if (change.op === "profile") this.profile();
    else {
      const name = change.op === "write" ? change.input.name : change.name;
      const current = this.read(name);
      if (current && !this.visible(current.entry, source)) throw new Error("Memory name unavailable");
      if (change.op === "write") {
        if (current && change.input.scope && change.input.scope !== current.entry.scope) throw new Error("Use a new name for a different memory scope");
        change.input.scope = current?.entry.scope ?? change.input.scope ?? "local_private";
      }
    }
    const baseRevision = this.revision(change);
    if (change.op === "delete" && !baseRevision) throw new Error("No such memory");
    const items = this.proposals();
    if (items.length >= 32) throw new Error("Review pending memory suggestions first");
    const item = { ...change, id: crypto.randomUUID(), source, origin, runId, created: new Date().toISOString(), baseRevision };
    writeFileAtomic(this.queueFile, JSON.stringify([...items, item]));
    return item;
  }

  review(id: string, accept: boolean): void {
    const items = this.proposals();
    const item = items.find((p) => p.id === id);
    if (!item) throw new Error("No such pending suggestion");
    if (accept) {
      if (this.revision(item) !== item.baseRevision) throw new Error("The original changed. Discard this suggestion and review the current memory.");
      const provenance = { origin: item.origin, source: item.source, runId: item.runId, proposalId: item.id };
      if (item.op === "write") this.write(item.input, provenance);
      else if (item.op === "profile") this.setProfile(item.text, provenance);
      else this.delete(item.name, provenance);
    }
    writeFileAtomic(this.queueFile, JSON.stringify(items.filter((p) => p.id !== id)));
  }

  private get trashDir(): string { return path.join(this.dir, ".trash"); }

  deleted(): Array<{ id: string; name: string; deletedAt: string }> {
    if (!fs.existsSync(this.trashDir)) return [];
    const result = [];
    for (const file of fs.readdirSync(this.trashDir, { withFileTypes: true })) {
      const match = /^([a-z0-9-]+)\.(\d{13})\.([a-f0-9-]{36})\.md$/.exec(file.name);
      if (!file.isFile() || !match) continue;
      const [, name, stamp, id] = match;
      if (Date.now() - Number(stamp) >= TRASH_TTL) {
        fs.rmSync(path.join(this.trashDir, file.name + ".json"), { force: true });
        fs.rmSync(path.join(this.trashDir, file.name), { force: true });
        continue;
      }
      result.push({ id, name, deletedAt: new Date(Number(stamp)).toISOString() });
    }
    return result.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
  }

  restore(id: string): void {
    const item = this.deleted().find((d) => d.id === id);
    if (!item) throw new Error("No such deleted memory");
    const from = path.join(this.trashDir, `${item.name}.${Date.parse(item.deletedAt)}.${item.id}.md`);
    const dest = this.file(item.name);
    if (fs.existsSync(dest)) throw new Error("A memory with this name already exists");
    fs.copyFileSync(from, dest, fs.constants.COPYFILE_EXCL);
    try { this.versions.transfer(item.name, from, true); }
    catch (error) { fs.unlinkSync(dest); throw error; }
    fs.unlinkSync(from);
    this.parse(item.name, fs.readFileSync(dest, "utf8"), { origin: "restore", source: "app" });
    this.writeIndex();
  }

  delete(name: string, provenance: Provenance = { origin: "app", source: "app" }): boolean {
    const file = this.file(name);
    if (!fs.existsSync(file)) return false;
    fs.mkdirSync(this.trashDir, { recursive: true });
    const trash = path.join(this.trashDir, `${name}.${Date.now()}.${crypto.randomUUID()}.md`);
    const current = this.read(name);
    if (!current) throw new Error("Unreadable memory");
    this.versions.observe(name, fs.readFileSync(file, "utf8"), "", current.entry, { ...provenance, origin: "delete" });
    fs.renameSync(file, trash);
    try { this.versions.transfer(name, trash, false); }
    catch (error) { fs.renameSync(trash, file); throw error; }
    this.writeIndex();
    return true;
  }

  hasProfile() { return fs.existsSync(path.join(this.dir, "profile.md")); }

  profile(): string {
    const file = path.join(this.dir, "profile.md");
    if (!fs.existsSync(file)) return "";
    const raw = fs.readFileSync(file, "utf8");
    this.versions.observe(PROFILE, raw, raw.trim(), {});
    return raw.trim();
  }

  setProfile(text: string, provenance: Provenance = { origin: "app", source: "app" }): void {
    this.profile();
    const body = text.trim();
    if (body.length > MAX_BODY) throw new Error(`The profile is limited to ${MAX_BODY} characters`);
    fs.mkdirSync(this.dir, { recursive: true });
    writeFileAtomic(path.join(this.dir, `${PROFILE}.md`), body + "\n");
    this.versions.observe(PROFILE, body + "\n", body, {}, provenance);
  }

  private syncFts(): { docsByKey: Map<string, { entry?: MemoryEntry; body: string }>; ok: boolean } {
    const docs: IndexedDoc[] = [];
    const docsByKey = new Map<string, { entry?: MemoryEntry; body: string }>();
    const sigParts: string[] = [];
    let names: string[] = [];
    try { names = fs.readdirSync(this.dir); } catch { /* empty */ }
    for (const file of names) {
      if (!file.endsWith(".md") || file === "MEMORY.md") continue;
      const name = file.slice(0, -3);
      if (name === PROFILE || name === "memory" || !NAME.test(name)) continue;
      try {
        const full = path.join(this.dir, file);
        const st = fs.statSync(full);
        const parsed = this.parse(name, fs.readFileSync(full, "utf8"));
        if (!parsed) continue;
        sigParts.push(`m:${name}:${st.mtimeMs}:${st.size}`);
        docs.push({
          kind: "memory", name, scope: parsed.entry.scope, sessionId: parsed.entry.sessionId ?? "",
          type: parsed.entry.type, description: parsed.entry.description, topic: parsed.entry.topic ?? "", body: parsed.body,
        });
        docsByKey.set(`memory:${name}`, { entry: parsed.entry, body: parsed.body });
      } catch { /* skip unreadable */ }
    }
    let journals: string[] = [];
    try { journals = fs.readdirSync(this.journalDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort().reverse().slice(0, 365); }
    catch { /* no journal yet */ }
    for (const file of journals) {
      try {
        const full = path.join(this.journalDir, file);
        const st = fs.statSync(full);
        const body = fs.readFileSync(full, "utf8");
        const name = file.slice(0, -3);
        sigParts.push(`j:${name}:${st.mtimeMs}:${st.size}`);
        docs.push({ kind: "journal", name, scope: "local_private", sessionId: "", type: "journal", description: "journal", topic: "", body });
        docsByKey.set(`journal:${name}`, { body });
      } catch { /* skip */ }
    }
    const ok = this.fts.sync(docs, sigParts.join("|"));
    return { docsByKey, ok };
  }

  /** Rank visible memories locally using SQLite FTS5 (including body) with fallback scoring.
   * Only index summaries (never full body, pending suggestions or archived versions) are injected. */
  relevant(query: string, sessionId: string, limit = 12): string {
    const words = terms(query.slice(0, 2000)).filter(w => w.length > 1).slice(0, 48);
    const eventQuery = /考試|日程|什麼時候|提醒|截止|行程|約會|明天|今天|deadline|when|exam|schedule|appointment|event|remind/i.test(query);
    const entries = this.list(sessionId);
    if (!entries.length) return "";
    const byName = new Map(entries.map(e => [e.name, e]));
    const ftsScores = new Map<string, number>();
    const { docsByKey, ok } = this.syncFts();
    if (ok && words.length) {
      const ftsHits = this.fts.search(query, sessionId, Math.max(limit * 2, 24), false);
      if (ftsHits) for (const hit of ftsHits) ftsScores.set(hit.name, hit.rank);
    }
    const ranked = entries.map(entry => {
      const doc = docsByKey.get(`memory:${entry.name}`);
      const metaScore = score(`${entry.name} ${entry.description}${entry.topic ? " " + entry.topic : ""}`, words) * 5;
      const bodyScore = doc ? score(doc.body.slice(0, 8000), words) : 0;
      const ftsBonus = (ftsScores.get(entry.name) ?? 0) * 6;
      const kindBonus = sessionId && (entry.type === "feedback" || (entry.type === "event" && eventQuery)) ? 1 : 0;
      const confBonus = entry.confidence === "high" ? 0.5 : 0;
      const base = metaScore + bodyScore + ftsBonus;
      return { entry, rank: base > 0 ? base + kindBonus + confBonus : kindBonus };
    }).filter(r => r.rank > 0).sort((a, b) => b.rank - a.rank);
    // Fallback: include entries matched via FTS even if exact token terms differed.
    for (const [name, rank] of ftsScores) {
      const entry = byName.get(name);
      if (entry && !ranked.some(r => r.entry.name === name)) ranked.push({ entry, rank });
    }
    return ranked.slice(0, limit).map(({ entry: e }) =>
      `- ${e.name} [${e.type}${e.when ? ` ${e.when}` : ""}]: ${e.description}`).join("\n").slice(0, 3200);
  }

  /** Human-readable index. */
  index(limit = 12_000): string {
    return this.indexLines(limit, this.list());
  }

  renderIndex(limit = 12_000, sessionId?: string): string {
    return `# Memory index\n\n${this.indexLines(limit, this.list(sessionId))}\n`;
  }

  private indexLines(limit: number, entries: MemoryEntry[]): string {
    const lines: string[] = [];
    let size = 0;
    for (const e of entries) {
      const metadata = [e.topic, e.confidence && `${e.confidence} confidence`].filter(Boolean).join(", ");
      const line = `- ${e.name} [${e.type}${e.when ? ` ${e.when}` : ""}]: ${e.description}${metadata ? ` (${metadata})` : ""}`;
      if (size + line.length > limit) { lines.push(`- … ${entries.length - lines.length} more (use memory_search)`); break; }
      lines.push(line);
      size += line.length + 1;
    }
    return lines.join("\n");
  }

  private writeIndex(): void {
    try { writeFileAtomic(path.join(this.dir, "MEMORY.md"), this.renderIndex(200_000)); }
    catch { /* the index is a convenience for people reading the folder */ }
  }

  /** Events whose `when` falls on the given local date (YYYY-MM-DD) or within `days` after it. */
  upcoming(today: string, days = 7, sessionId?: string): MemoryEntry[] {
    const end = new Date(`${today}T00:00:00`);
    end.setDate(end.getDate() + days);
    const last = `${end.getFullYear()}-${String(end.getMonth() + 1).padStart(2, "0")}-${String(end.getDate()).padStart(2, "0")}`;
    return this.list(sessionId).filter((e) => e.when && e.when.slice(0, 10) >= today && e.when.slice(0, 10) <= last)
      .sort((a, b) => (a.when ?? "").localeCompare(b.when ?? ""));
  }

  appendJournal(date: string, text: string): void {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Invalid journal date");
    fs.mkdirSync(this.journalDir, { recursive: true });
    fs.appendFileSync(path.join(this.journalDir, `${date}.md`), text.trim() + "\n\n");
  }

  journal(date: string): string {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return "";
    try { return fs.readFileSync(path.join(this.journalDir, `${date}.md`), "utf8"); }
    catch { return ""; }
  }

  search(query: string, limit = 10, sessionId?: string): SearchHit[] {
    const words = terms(query.slice(0, 2000)).slice(0, 64);
    if (!words.length) return [];
    const { docsByKey, ok } = this.syncFts();
    const hits = new Map<string, SearchHit>();
    if (ok) {
      const ftsHits = this.fts.search(query, sessionId, Math.max(limit * 2, 20), true);
      if (ftsHits) {
        for (const hit of ftsHits) {
          const key = `${hit.kind}:${hit.name}`;
          const doc = docsByKey.get(key);
          if (!doc) continue;
          if (hit.kind === "memory" && doc.entry && !this.visible(doc.entry, sessionId)) continue;
          hits.set(key, {
            kind: hit.kind,
            name: hit.name,
            description: hit.kind === "memory" ? (doc.entry?.description ?? "") : "journal",
            excerpt: excerpt(doc.body, words),
            score: hit.rank * 10,
          });
        }
      }
    }
    for (const e of this.list(sessionId)) {
      const key = `memory:${e.name}`;
      const doc = docsByKey.get(key) ?? this.read(e.name, sessionId);
      if (!doc) continue;
      const s = score(`${e.name} ${e.description}${e.topic ? " " + e.topic : ""}`, words) * 3 + score(doc.body, words);
      if (s > 0) {
        const existing = hits.get(key);
        hits.set(key, {
          kind: "memory", name: e.name, description: e.description, excerpt: excerpt(doc.body, words),
          score: (existing?.score ?? 0) + s,
        });
      }
    }
    let journals: string[] = [];
    try { journals = fs.readdirSync(this.journalDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort().reverse().slice(0, 365); }
    catch { /* no journal yet */ }
    for (const file of journals) {
      const name = file.slice(0, -3);
      const key = `journal:${name}`;
      const text = docsByKey.get(key)?.body ?? fs.readFileSync(path.join(this.journalDir, file), "utf8");
      const s = score(text, words);
      if (s > 0) {
        const existing = hits.get(key);
        hits.set(key, { kind: "journal", name, description: "journal", excerpt: excerpt(text, words), score: (existing?.score ?? 0) + s });
      }
    }
    const sorted = [...hits.values()].sort((a, b) => b.score - a.score).slice(0, limit);
    for (const h of sorted) if (h.kind === "memory") this.fts.touch(h.name);
    return sorted;
  }
}
