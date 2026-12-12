import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { writeFileAtomic } from "../util/paths.js";

export const MEMORY_TYPES = ["user", "feedback", "project", "reference", "event"] as const;
export type MemoryType = typeof MEMORY_TYPES[number];

export interface MemoryEntry {
  name: string;
  description: string;
  type: MemoryType;
  created: string;
  updated: string;
  /** The chat a memory came from, when known. */
  source?: string;
  /** For events: when it happens (ISO date or date-time), so briefings can find what is due. */
  when?: string;
}

export interface MemoryWrite {
  name: string;
  description: string;
  type?: string;
  body: string;
  source?: string;
  when?: string;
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

  constructor(root: string) {
    this.dir = path.join(root, "memory");
    this.journalDir = path.join(this.dir, "journal");
  }

  private file(name: string): string {
    if (name === PROFILE || name === "memory") throw new Error("Reserved memory name");
    if (!NAME.test(name)) throw new Error(`Invalid memory name "${name}": use lower-case letters, digits and dashes`);
    return path.join(this.dir, `${name}.md`);
  }

  private parse(name: string, raw: string): { entry: MemoryEntry; body: string } | undefined {
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
    if (!match) return undefined;
    let front: any;
    try { front = YAML.parse(match[1]) ?? {}; } catch { return undefined; }
    const type = MEMORY_TYPES.includes(front.type) ? front.type : "user";
    return {
      entry: {
        name, type,
        description: String(front.description ?? "").slice(0, 300),
        created: String(front.created ?? ""),
        updated: String(front.updated ?? front.created ?? ""),
        ...(front.source ? { source: String(front.source) } : {}),
        ...(front.when ? { when: String(front.when) } : {}),
      },
      body: match[2].trim(),
    };
  }

  list(): MemoryEntry[] {
    let names: string[];
    try { names = fs.readdirSync(this.dir); } catch { return []; }
    const entries: MemoryEntry[] = [];
    for (const file of names) {
      if (!file.endsWith(".md") || file === "MEMORY.md") continue;
      const name = file.slice(0, -3);
      if (name === PROFILE || name === "memory" || !NAME.test(name)) continue;
      try {
        const parsed = this.parse(name, fs.readFileSync(path.join(this.dir, file), "utf8"));
        if (parsed) entries.push(parsed.entry);
      } catch { /* unreadable: skip */ }
    }
    return entries.sort((a, b) => b.updated.localeCompare(a.updated) || a.name.localeCompare(b.name));
  }

  read(name: string): { entry: MemoryEntry; body: string } | undefined {
    try { return this.parse(name, fs.readFileSync(this.file(name), "utf8")); }
    catch { return undefined; }
  }

  private normalize(input: MemoryWrite): MemoryWrite {
    const name = NAME.test(input.name) ? input.name : memorySlug(input.name);
    this.file(name);
    const body = String(input.body ?? "").trim();
    if (!body) throw new Error("A memory needs a body");
    if (body.length > MAX_BODY) throw new Error(`A memory body is limited to ${MAX_BODY} characters`);
    return { ...input, name, body, description: String(input.description ?? "").slice(0, 300),
      type: MEMORY_TYPES.includes(input.type as MemoryType) ? input.type : undefined, when: input.when?.slice(0, 64) };
  }

  write(raw: MemoryWrite): MemoryEntry {
    const input = this.normalize(raw);
    const { name, body } = input;
    const previous = this.read(name);
    const now = new Date().toISOString();
    const type: MemoryType = MEMORY_TYPES.includes(input.type as MemoryType) ? input.type as MemoryType : previous?.entry.type ?? "user";
    const entry: MemoryEntry = {
      name, type,
      description: String(input.description || previous?.entry.description || body.split("\n")[0]).slice(0, 300),
      created: previous?.entry.created || now,
      updated: now,
      ...(input.source ?? previous?.entry.source ? { source: input.source ?? previous?.entry.source } : {}),
      ...(input.when ?? previous?.entry.when ? { when: input.when ?? previous?.entry.when } : {}),
    };
    fs.mkdirSync(this.dir, { recursive: true });
    writeFileAtomic(this.file(name), `---\n${YAML.stringify(entry).trim()}\n---\n\n${body}\n`);
    this.writeIndex();
    return entry;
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

  propose(change: MemoryChange, source: string, origin: Proposal["origin"] = "tool"): Proposal {
    if (origin === "extraction" && change.op !== "write") throw new Error("Extraction can only suggest writes");
    if (change.op === "write") change = { op: "write", input: this.normalize({ ...change.input, source }) };
    if (change.op === "profile" && (!change.text.trim() || change.text.length > MAX_BODY)) throw new Error("Invalid profile length");
    const baseRevision = this.revision(change);
    if (change.op === "delete" && !baseRevision) throw new Error("No such memory");
    const items = this.proposals();
    if (items.length >= 32) throw new Error("Review pending memory suggestions first");
    const item = { ...change, id: crypto.randomUUID(), source, origin, created: new Date().toISOString(), baseRevision };
    writeFileAtomic(this.queueFile, JSON.stringify([...items, item]));
    return item;
  }

  review(id: string, accept: boolean): void {
    const items = this.proposals();
    const item = items.find((p) => p.id === id);
    if (!item) throw new Error("No such pending suggestion");
    if (accept) {
      if (this.revision(item) !== item.baseRevision) throw new Error("The original changed. Discard this suggestion and review the current memory.");
      if (item.op === "write") this.write(item.input);
      else if (item.op === "profile") this.setProfile(item.text);
      else this.delete(item.name);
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
    fs.unlinkSync(from);
    this.writeIndex();
  }

  delete(name: string): boolean {
    const file = this.file(name);
    if (!fs.existsSync(file)) return false;
    fs.mkdirSync(this.trashDir, { recursive: true });
    fs.renameSync(file, path.join(this.trashDir, `${name}.${Date.now()}.${crypto.randomUUID()}.md`));
    this.writeIndex();
    return true;
  }

  profile(): string {
    try { return fs.readFileSync(path.join(this.dir, `${PROFILE}.md`), "utf8").trim(); }
    catch { return ""; }
  }

  setProfile(text: string): void {
    const body = text.trim();
    if (body.length > MAX_BODY) throw new Error(`The profile is limited to ${MAX_BODY} characters`);
    fs.mkdirSync(this.dir, { recursive: true });
    writeFileAtomic(path.join(this.dir, `${PROFILE}.md`), body + "\n");
  }

  /** One line per memory, newest first, for the system prompt. */
  index(limit = 12_000): string {
    const lines: string[] = [];
    let size = 0;
    for (const e of this.list()) {
      const line = `- ${e.name} [${e.type}${e.when ? ` ${e.when}` : ""}]: ${e.description}`;
      if (size + line.length > limit) { lines.push(`- … ${this.list().length - lines.length} more (use memory_search)`); break; }
      lines.push(line);
      size += line.length + 1;
    }
    return lines.join("\n");
  }

  private writeIndex(): void {
    try { writeFileAtomic(path.join(this.dir, "MEMORY.md"), `# Memory index\n\n${this.index(200_000)}\n`); }
    catch { /* the index is a convenience for people reading the folder */ }
  }

  /** Events whose `when` falls on the given local date (YYYY-MM-DD) or within `days` after it. */
  upcoming(today: string, days = 7): MemoryEntry[] {
    const end = new Date(`${today}T00:00:00`);
    end.setDate(end.getDate() + days);
    const last = `${end.getFullYear()}-${String(end.getMonth() + 1).padStart(2, "0")}-${String(end.getDate()).padStart(2, "0")}`;
    return this.list().filter((e) => e.when && e.when.slice(0, 10) >= today && e.when.slice(0, 10) <= last)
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

  search(query: string, limit = 10): SearchHit[] {
    const words = terms(query);
    if (!words.length) return [];
    const hits: SearchHit[] = [];
    for (const e of this.list()) {
      const memory = this.read(e.name);
      if (!memory) continue;
      const s = score(`${e.name} ${e.description}`, words) * 3 + score(memory.body, words);
      if (s > 0) hits.push({ kind: "memory", name: e.name, description: e.description, excerpt: excerpt(memory.body, words), score: s });
    }
    let journals: string[] = [];
    try { journals = fs.readdirSync(this.journalDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort().reverse().slice(0, 365); }
    catch { /* no journal yet */ }
    for (const file of journals) {
      const text = fs.readFileSync(path.join(this.journalDir, file), "utf8");
      const s = score(text, words);
      if (s > 0) hits.push({ kind: "journal", name: file.slice(0, -3), description: "journal", excerpt: excerpt(text, words), score: s });
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, limit);
  }
}
