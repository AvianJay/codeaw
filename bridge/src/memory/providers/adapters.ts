import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentConfig } from "../../config.js";
import { claudeProjectSlug, transcriptKind } from "../../session/native-activity.js";
import { expandHome, readJson } from "../../util/paths.js";
import { memorySlug, type MemoryStore } from "../../companion/memory.js";

import type { LineParser, MemoryProvider, NativeConversation, NativeMemory, TranscriptDoc, TranscriptInfo } from "../types.js";
import { visibleText } from "../text.js";
import { firstHeading, frontMatter, plainText, readText, signatureOf, time, walk, type FileStat } from "./files.js";
import { AgyParser, ClaudeParser, CodexParser, DshParser, GeminiParser, KimiParser, OmpParser } from "./parsers.js";
import { openReadOnly, type ReadOnlyDb } from "./readonly.js";

type Env = Record<string, string | undefined>;
export interface AdapterContext {
  /** Agent ids of the bridge configuration that keep their data in this home. */
  agents: string[];
  env: Env;
  home: string;
  /** Working directories the bridge knows, to undo lossy folder names. */
  cwds(): string[];
}

const exists = (p: string | undefined): p is string => !!p && fs.existsSync(p);


abstract class Adapter implements MemoryProvider {
  abstract readonly id: string;
  abstract readonly name: string;
  abstract readonly capabilities: { memory: boolean; conversations: boolean; summaries: boolean };
  notes?: string;
  readonly agents: string[];
  constructor(protected readonly ctx: AdapterContext) { this.agents = ctx.agents; }
  abstract root(): string;
  installed(): boolean { return exists(this.root()); }
}

// ───────────────────────────── Claude Code ─────────────────────────────

/** `<config>/projects/<project>/memory/*.md`: auto memory, one topic per file, with MEMORY.md as its table of contents. */
export class ClaudeAdapter extends Adapter {
  readonly id = "claude";
  readonly name = "Claude Code";
  readonly capabilities = { memory: true, conversations: true, summaries: true };
  notes = "CLAUDE.md, rules and AGENTS.md are instructions you wrote, not memories; they are not shared.";
  private folders = new Map<string, string | undefined>();

  root() { return this.ctx.env.CLAUDE_CONFIG_DIR || path.join(this.ctx.home, ".claude"); }
  private projects() { return path.join(this.root(), "projects"); }
  override installed() { return exists(this.projects()); }

  private customDirectory(): string | undefined {
    const dir = readJson<{ autoMemoryDirectory?: unknown }>(path.join(this.root(), "settings.json"), {}).autoMemoryDirectory;
    return typeof dir === "string" && dir ? path.resolve(expandHome(dir)) : undefined;
  }

  private async files(): Promise<FileStat[]> {
    const custom = this.customDirectory();
    const md = (name: string) => name.endsWith(".md");
    const [projects, agents, extra] = await Promise.all([
      this.projectMemories(),
      walk(path.join(this.root(), "agent-memory"), 1, md),
      custom ? walk(custom, 2, md) : [],
    ]);
    return [...projects, ...agents, ...extra];
  }

  private async projectMemories(): Promise<FileStat[]> {
    let names: string[];
    try { names = await fsp.readdir(this.projects()); } catch { return []; }
    const out = await Promise.all(names.map(name => walk(path.join(this.projects(), name, "memory"), 1, n => n.endsWith(".md"))));
    return out.flat();
  }

  async signature() { return signatureOf(await this.files()); }

  /** The folder name replaces every special character, so the real path comes from a transcript beside it. */
  private async cwdOf(folder: string): Promise<string | undefined> {
    if (this.folders.has(folder)) return this.folders.get(folder);
    let cwd = this.ctx.cwds().find(c => claudeProjectSlug(c).toLowerCase() === folder.toLowerCase());
    if (!cwd) {
      const dir = path.join(this.projects(), folder);
      let names: string[] = [];
      try { names = (await fsp.readdir(dir)).filter(n => n.endsWith(".jsonl")).slice(0, 5); } catch { /* gone */ }
      for (const name of names) {
        const handle = await fsp.open(path.join(dir, name), "r").catch(() => undefined);
        if (!handle) continue;
        try {
          const { buffer, bytesRead } = await handle.read(Buffer.alloc(256 * 1024), 0, 256 * 1024, 0);
          const found = /"cwd":"((?:[^"\\]|\\.)+)"/.exec(buffer.toString("utf8", 0, bytesRead))?.[1];
          if (found) { cwd = JSON.parse(`"${found}"`) as string; break; }
        } catch { /* try the next one */ } finally { await handle.close(); }
      }
    }
    this.folders.set(folder, cwd);
    return cwd;
  }

  async memories(): Promise<NativeMemory[]> {
    const out: NativeMemory[] = [];
    const files = await this.files();
    const count = new Map<string, number>();
    for (const f of files) count.set(path.dirname(f.file), (count.get(path.dirname(f.file)) ?? 0) + 1);
    for (const f of files) {
      const base = path.basename(f.file), dir = path.dirname(f.file);
      // The table of contents repeats the topic files; it only counts where it holds the notes itself.
      if (base === "MEMORY.md" && count.get(dir)! > 1) continue;
      const text = await readText(f.file);
      if (!text) continue;
      const { data, body } = frontMatter(text);
      if (!body) continue;
      const inside = path.relative(this.projects(), f.file).split(path.sep);
      const project = inside[0] !== ".." && inside[1] === "memory" ? inside[0] : undefined;
      const meta = data.metadata && typeof data.metadata === "object" ? data.metadata : data;
      const cwd = project ? await this.cwdOf(project) : undefined;
      out.push({
        locator: path.relative(this.root(), f.file).split(path.sep).join("/"),
        title: String(data.description || data.name || firstHeading(body) || base.replace(/\.md$/, "")).slice(0, 200), body,
        form: "memory", scope: project ? "project" : "agent", ...(cwd ? { cwd } : project ? { cwd: `unknown:${project}` } : {}),
        type: typeof meta.type === "string" ? meta.type : "fact", file: f.file,
        ...(typeof meta.originSessionId === "string" ? { session: meta.originSessionId } : {}),
        created: time(data.created), updated: time(meta.modified ?? data.modified) ?? f.mtime,
      });
    }
    return out;
  }

  async conversations(): Promise<NativeConversation[]> {
    let names: string[];
    try { names = await fsp.readdir(this.projects()); } catch { return []; }
    const out: NativeConversation[] = [];
    for (const name of names) {
      // Subagent transcripts live one level deeper; their results are part of the parent conversation.
      for (const f of await walk(path.join(this.projects(), name), 0, n => /^[0-9a-f-]{36}\.jsonl$/i.test(n))) {
        out.push({ backendId: path.basename(f.file, ".jsonl"), file: f.file, size: f.size, mtime: f.mtime });
      }
    }
    return out.sort((a, b) => b.mtime - a.mtime);
  }

  parser(): LineParser { return new ClaudeParser(); }
}

// ───────────────────────────── Codex ─────────────────────────────

/** `<CODEX_HOME>/memories`: MEMORY.md grouped by task, memory_summary.md and one summary per conversation. */
export class CodexAdapter extends Adapter {
  readonly id = "codex";
  readonly name = "Codex";
  readonly capabilities = { memory: true, conversations: true, summaries: true };
  notes = "AGENTS.md is an instruction file and raw_memories.md is Codex's own working draft; neither is shared.";

  root() { return this.ctx.env.CODEX_HOME || path.join(this.ctx.home, ".codex"); }
  private get dir() { return path.join(this.root(), "memories"); }

  private async files(): Promise<FileStat[]> {
    const top = await walk(this.dir, 0, n => n === "MEMORY.md" || n === "memory_summary.md");
    const notes = await walk(path.join(this.dir, "extensions", "ad_hoc", "notes"), 0, n => n.endsWith(".md"));
    return [...top, ...notes, ...await walk(path.join(this.dir, "rollout_summaries"), 0, n => n.endsWith(".md"))];
  }
  async signature() { return signatureOf(await this.files()); }

  async memories(): Promise<NativeMemory[]> {
    const out: NativeMemory[] = [];
    for (const f of await this.files()) {
      const text = await readText(f.file);
      if (!text?.trim()) continue;
      const base = path.basename(f.file);
      const relative = path.relative(this.dir, f.file).split(path.sep).join("/");
      if (base === "MEMORY.md") out.push(...this.groups(text, f));
      else if (base === "memory_summary.md") out.push({ locator: relative, title: "Codex memory summary", body: text.trim(), form: "profile", scope: "global", type: "profile", file: f.file, updated: f.mtime });
      else if (relative.startsWith("rollout_summaries/")) {
        const header = /^([\s\S]*?)\n\s*\n([\s\S]*)$/.exec(text);
        const field = (name: string) => new RegExp(`^${name}:\\s*(.+?)\\s*$`, "m").exec(header?.[1] ?? "")?.[1];
        const body = (header && field("thread_id") ? header[2] : text).trim();
        const cwd = field("cwd")?.replace(/^\\\\\?\\/, "");
        out.push({ locator: relative, title: firstHeading(body) ?? base.replace(/\.md$/, ""), body, form: "summary", scope: cwd ? "project" : "global",
          ...(cwd ? { cwd } : {}), type: "progress", file: f.file, session: field("thread_id"), created: time(field("updated_at")), updated: time(field("updated_at")) ?? f.mtime });
      } else out.push({ locator: relative, title: firstHeading(text) ?? base.replace(/\.md$/, ""), body: text.trim(), form: "memory", scope: "global", type: "fact", file: f.file, updated: f.mtime });
    }
    return out;
  }

  /** `# Task Group: …` sections say which folder they apply to; anything before the first one is global. */
  private groups(text: string, f: FileStat): NativeMemory[] {
    const seen = new Map<string, number>();
    return text.split(/^(?=# )/m).map(s => s.trim()).filter(Boolean).map(section => {
      const heading = /^# (.+)$/m.exec(section)?.[1]?.trim() ?? "Codex memory";
      const applies = /^applies_to:\s*(.+)$/m.exec(section)?.[1] ?? "";
      const cwd = /cwd\s*=\s*([^;\n]+)/.exec(applies)?.[1]?.replace(/^\\\\\?\\/, "").replace(/\s+(?:and|or)\s+.*$/i, "").replace(/[`"']/g, "").trim();
      const usable = cwd && path.isAbsolute(cwd) ? cwd : undefined;
      const title = heading.replace(/^Task Group:\s*/i, "");
      const nth = (seen.get(title) ?? 0) + 1;
      seen.set(title, nth);
      return { locator: `MEMORY.md#${title}${nth > 1 ? `#${nth}` : ""}`, title: title.slice(0, 200), body: section, form: "memory", scope: usable ? "project" : "global",
        ...(usable ? { cwd: usable } : {}), type: "howto", file: f.file, updated: f.mtime } satisfies NativeMemory;
    });
  }

  async conversations(): Promise<NativeConversation[]> {
    const names = new Map<string, string>();
    for (const line of (await readLines(path.join(this.root(), "session_index.jsonl")))) {
      try { const e = JSON.parse(line); if (typeof e.id === "string" && typeof e.thread_name === "string") names.set(e.id, e.thread_name); } catch { /* torn line */ }
    }
    const want = (n: string) => /^rollout-.*\.jsonl(\.zst)?$/.test(n);
    const live = await walk(path.join(this.root(), "sessions"), 3, want);
    const archived = await walk(path.join(this.root(), "archived_sessions"), 0, want);
    const all = new Map<string, NativeConversation>();
    for (const [files, isArchived] of [[archived, true], [live, false]] as const) for (const f of files) {
      const id = /([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/i.exec(f.file)?.[1];
      if (id) all.set(id, { backendId: id, file: f.file, size: f.size, mtime: f.mtime, archived: isArchived, title: names.get(id) });
    }
    return [...all.values()].sort((a, b) => b.mtime - a.mtime);
  }

  parser(): LineParser { return new CodexParser(); }
}

async function readLines(file: string): Promise<string[]> {
  return (await readText(file))?.split("\n").filter(Boolean) ?? [];
}

// ───────────────────────────── Hermes Agent ─────────────────────────────

/** `<HERMES_HOME>/memories/{MEMORY,USER}.md` hold short entries separated by a § line; history is in state.db. */
export class HermesAdapter extends Adapter {
  readonly id = "hermes";
  readonly name = "Hermes Agent";
  readonly capabilities = { memory: true, conversations: true, summaries: false };
  notes = "SOUL.md, AGENTS.md and skills are identity and instructions, not memories. External memory plugins (mem0, Honcho, …) are not read.";

  root(): string {
    const { env, home } = this.ctx;
    const base = env.HERMES_HOME ? path.resolve(expandHome(env.HERMES_HOME))
      : process.platform === "win32" ? path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "hermes") : path.join(home, ".hermes");
    return env.HERMES_DATA_DIR_SUFFIX ? base + env.HERMES_DATA_DIR_SUFFIX : base;
  }

  /** The default profile is the root itself; named ones are complete homes below `profiles/`. */
  private homes(): { name: string; dir: string }[] {
    const root = this.root();
    const out = [{ name: "", dir: root }];
    try {
      for (const e of fs.readdirSync(path.join(root, "profiles"), { withFileTypes: true })) if (e.isDirectory()) out.push({ name: e.name, dir: path.join(root, "profiles", e.name) });
    } catch { /* no profiles */ }
    return out;
  }

  private async files() {
    return (await Promise.all(this.homes().map(h => walk(path.join(h.dir, "memories"), 0, n => n === "MEMORY.md" || n === "USER.md")))).flat();
  }
  async signature() { return signatureOf(await this.files()); }

  async memories(): Promise<NativeMemory[]> {
    const out: NativeMemory[] = [];
    for (const home of this.homes()) for (const base of ["MEMORY.md", "USER.md"]) {
      const file = path.join(home.dir, "memories", base);
      const text = await readText(file);
      if (!text) continue;
      const { mtimeMs } = await fsp.stat(file);
      const entries = [...new Set(text.split("\n§\n").map(e => e.trim()).filter(Boolean))];
      for (const body of entries) {
        // Entries have no ids; the opening words survive most edits better than a position would.
        const lead = body.replace(/\s+/g, " ").slice(0, 80);
        out.push({ locator: `${home.name}/${base}#${lead}`, title: lead, body, form: base === "USER.md" ? "profile" : "memory", scope: "global",
          type: base === "USER.md" ? "preference" : "fact", file, updated: mtimeMs });
      }
    }
    return out;
  }

  private database(file: string): ReadOnlyDb | undefined { return exists(file) ? openReadOnly(file) : undefined; }

  async conversations(): Promise<NativeConversation[]> {
    const out: NativeConversation[] = [];
    for (const home of this.homes()) {
      const file = path.join(home.dir, "state.db");
      const db = this.database(file);
      if (!db) continue;
      try {
        const columns = new Set(db.all("PRAGMA table_info(sessions)").map(c => String(c.name)));
        const pick = (name: string, fallback = "''") => columns.has(name) ? `s.${name}` : fallback;
        const own = new Set(db.all("PRAGMA table_info(messages)").map(c => String(c.name)));
        const visible = own.has("active") ? ` AND (m.active=1${own.has("compacted") ? " OR m.compacted=1" : ""})` : "";
        for (const r of db.all(`SELECT s.id, ${pick("title")} AS title, ${pick("cwd")} AS cwd, ${pick("model_config")} AS config, ${pick("archived", "0")} AS archived,
            ${pick("hidden", "0")} AS hidden, ${pick("parent_session_id")} AS parent, ${pick("source")} AS source,
            (SELECT COUNT(*) FROM messages m WHERE m.session_id=s.id${visible}) AS n,
            (SELECT MAX(timestamp) FROM messages m WHERE m.session_id=s.id) AS at FROM sessions s ORDER BY at DESC LIMIT 20000`)) {
          if (!r.n || r.hidden === 1 || r.source === "tool") continue;
          let cwd = String(r.cwd ?? "");
          if (!cwd) try { cwd = String(JSON.parse(String(r.config))?.cwd ?? ""); } catch { /* none recorded */ }
          out.push({ backendId: String(r.id), file, size: Number(r.n), mtime: (Number(r.at) || 0) * 1000, archived: r.archived === 1,
            ...(r.title ? { title: String(r.title) } : {}), ...(cwd ? { cwd } : {}), ...(r.parent ? { parent: String(r.parent) } : {}) });
        }
      } finally { db.close(); }
    }
    return out;
  }

  async read(c: NativeConversation, after: number) {
    const db = this.database(c.file);
    const info: TranscriptInfo = { title: c.title, cwd: c.cwd, parent: c.parent };
    if (!db) return { docs: [], info, next: after };
    try {
      const columns = new Set(db.all("PRAGMA table_info(messages)").map(col => String(col.name)));
      const has = (name: string) => columns.has(name);
      // Rewound messages were taken back by the user; compacted ones are still part of what was said.
      const visible = has("active") ? `AND (active=1${has("compacted") ? " OR compacted=1" : ""})` : "";
      const session = db.get("SELECT started_at, * FROM sessions WHERE id=?", c.backendId);
      info.created = time(session?.started_at);
      if (typeof session?.git_branch === "string" && session.git_branch) info.branch = session.git_branch;
      const rows = db.all(`SELECT id, role, content, timestamp${has("tool_calls") ? ", tool_calls" : ""}${has("_compressed_summary") ? ", _compressed_summary AS summary" : ""}
        FROM messages WHERE session_id=? AND id>? ${visible} ORDER BY id LIMIT 2000`, c.backendId, after);
      const docs: TranscriptDoc[] = [], files: string[] = [];
      let next = after;
      for (const r of rows) {
        next = Number(r.id);
        if (r.role !== "user" && r.role !== "assistant") continue;
        let content: unknown = r.content;
        if (typeof content === "string" && content.startsWith("\u0000json:")) try { content = JSON.parse(content.slice(6)); } catch { content = ""; }
        const t = (Number(r.timestamp) || 0) * 1000;
        const text = visibleText(plainText(content));
        if (text) docs.push({ seq: next, role: r.summary ? "summary" : r.role, t, text });
        else if (r.tool_calls) try {
          const call = JSON.parse(String(r.tool_calls))[0]?.function;
          const args = JSON.parse(call?.arguments ?? "{}");
          if (typeof args.path === "string" && /write|patch|edit/.test(call.name)) files.push(args.path);
          docs.push({ seq: next, role: "tool", t, text: visibleText(`${call.name}: ${args.command ?? args.path ?? args.query ?? ""}`).slice(0, 500) });
        } catch { /* not a call we can show */ }
      }
      return { docs, info, next, files, reset: rows.length === 0 && after > 0 && Number(db.get("SELECT MAX(id) AS last FROM messages WHERE session_id=?", c.backendId)?.last ?? 0) < after };
    } finally { db.close(); }
  }
}

// ───────────────────────────── agents with a history but little or no memory of their own ─────────────────────────────

export class OmpAdapter extends Adapter {
  readonly id = "omp";
  readonly name = "Oh My Pi";
  readonly capabilities = { memory: true, conversations: true, summaries: true };
  notes = "Memory is read from its \"local\" backend only; the mnemopi and hosted backends are not read.";
  root() { return this.ctx.env.PI_CODING_AGENT_DIR || path.join(this.ctx.home, this.ctx.env.PI_CONFIG_DIR || ".omp", "agent"); }

  private files() { return walk(path.join(this.root(), "memories"), 2, n => ["MEMORY.md", "memory_summary.md", "learned.md"].includes(n) || /^\d{4}-.*\.md$/.test(n), n => n !== "skills" && n !== "mnemopi"); }
  async signature() { return signatureOf(await this.files()); }
  async memories(): Promise<NativeMemory[]> {
    const out: NativeMemory[] = [];
    for (const f of await this.files()) {
      const body = (await readText(f.file))?.trim();
      if (!body) continue;
      const relative = path.relative(path.join(this.root(), "memories"), f.file).split(path.sep);
      const folder = relative.length > 1 ? relative[0] : undefined;
      const cwd = folder && this.ctx.cwds().find(c => `--${c.replace(/^[\\/]+/, "").replace(/[\\/:]+/g, "-")}--`.toLowerCase() === folder.toLowerCase());
      out.push({ locator: relative.join("/"), title: firstHeading(body) ?? `Oh My Pi ${path.basename(f.file, ".md")}`, body,
        form: relative.includes("rollout_summaries") || path.basename(f.file) === "memory_summary.md" ? "summary" : "memory",
        scope: folder ? "project" : "global", ...(folder ? { cwd: cwd ?? `unknown:${folder}` } : {}), type: "fact", file: f.file, updated: f.mtime });
    }
    return out;
  }
  async conversations(): Promise<NativeConversation[]> {
    const files = await walk(path.join(this.root(), "sessions"), 1, n => /_[0-9a-f-]{36}\.jsonl$/i.test(n));
    return files.map(f => ({ backendId: /_([0-9a-f-]{36})\.jsonl$/i.exec(f.file)![1], file: f.file, size: f.size, mtime: f.mtime })).sort((a, b) => b.mtime - a.mtime);
  }
  parser(): LineParser { return new OmpParser(); }
}

export class KimiAdapter extends Adapter {
  readonly id = "kimi";
  readonly name = "Kimi Code";
  readonly capabilities = { memory: false, conversations: true, summaries: false };
  notes = "Kimi Code keeps no memory of its own; only its conversations can be searched.";
  root() { return this.ctx.env.KIMI_CODE_HOME || path.join(this.ctx.home, ".kimi-code"); }
  async conversations(): Promise<NativeConversation[]> {
    const out: NativeConversation[] = [];
    for (const f of await walk(path.join(this.root(), "sessions"), 4, (n, dir) => n === "wire.jsonl" && dir.endsWith(path.join("agents", "main")))) {
      const dir = path.resolve(path.dirname(f.file), "..", "..");
      const state = readJson<{ title?: string; workDir?: string }>(path.join(dir, "state.json"), {});
      out.push({ backendId: path.basename(dir), file: f.file, size: f.size, mtime: f.mtime, title: state.title, cwd: state.workDir });
    }
    return out.sort((a, b) => b.mtime - a.mtime);
  }
  parser(): LineParser { return new KimiParser(); }
}

export class DshAdapter extends Adapter {
  readonly id = "deepseek";
  readonly name = "DeepSeek Harness";
  readonly capabilities = { memory: false, conversations: true, summaries: false };
  notes = "DeepSeek Harness keeps no memory of its own; only its conversations can be searched.";
  root() { return this.ctx.env.DSH_HOME || path.join(this.ctx.home, ".dsh"); }
  async conversations(): Promise<NativeConversation[]> {
    const best = new Map<string, NativeConversation & { v: number }>();
    for (const f of await walk(path.join(this.root(), "sessions"), 2, n => /^session\.v\d+\.jsonl(\.zstd)?$/.test(n))) {
      const id = path.basename(path.dirname(f.file)), v = Number(/\.v(\d+)\./.exec(path.basename(f.file))![1]);
      if ((best.get(id)?.v ?? -1) < v) best.set(id, { backendId: id, file: f.file, size: f.size, mtime: f.mtime, v });
    }
    return [...best.values()].map(({ v: _v, ...c }) => c).sort((a, b) => b.mtime - a.mtime);
  }
  parser(): LineParser { return new DshParser(); }
}

export class AntigravityAdapter extends Adapter {
  readonly id = "antigravity";
  readonly name = "Antigravity";
  readonly capabilities = { memory: true, conversations: true, summaries: false };
  notes = "Knowledge items come from the Antigravity app, if it made any. GEMINI.md is an instruction file and is not shared.";
  root() { return path.join(this.ctx.home, ".gemini"); }
  override installed() { return exists(path.join(this.root(), "antigravity-cli")) || exists(path.join(this.root(), "antigravity")); }
  private files() { return walk(path.join(this.root(), "antigravity", "knowledge"), 4, n => n.endsWith(".md")); }
  async signature() { return signatureOf(await this.files()); }
  async memories(): Promise<NativeMemory[]> {
    const out: NativeMemory[] = [];
    for (const f of await this.files()) {
      const text = await readText(f.file);
      if (!text?.trim()) continue;
      const { data, body } = frontMatter(text);
      const relative = path.relative(path.join(this.root(), "antigravity", "knowledge"), f.file).split(path.sep).join("/");
      out.push({ locator: relative, title: String(data.title ?? firstHeading(body) ?? relative).slice(0, 200), body, form: "memory", scope: "global", type: "fact", file: f.file, updated: f.mtime });
    }
    return out;
  }
  async conversations(): Promise<NativeConversation[]> {
    const out: NativeConversation[] = [];
    const file = path.join(this.root(), "antigravity-cli", "conversation_summaries.db");
    const known = new Map<string, { title?: string; cwd?: string }>();
    if (exists(file)) try {
      const db = openReadOnly(file);
      try {
        const table = db?.get("SELECT name FROM sqlite_master WHERE type='table' AND sql LIKE '%workspace_uris%'")?.name;
        if (db && typeof table === "string") {
          const columns = db.all(`PRAGMA table_info("${table.replace(/"/g, "")}")`).map(c => String(c.name));
          const id = columns.find(c => /^(conversation_id|cascade_id|id)$/.test(c));
          if (id) for (const r of db.all(`SELECT "${id}" AS id, title, workspace_uris AS uris FROM "${table.replace(/"/g, "")}"`)) {
            const uri = /file:\/\/\/?([^"\],\s]+)/.exec(String(r.uris ?? ""))?.[1];
            known.set(String(r.id), { ...(r.title ? { title: String(r.title) } : {}), ...(uri ? { cwd: decodeURIComponent(process.platform === "win32" ? uri : `/${uri.replace(/^\/+/, "")}`) } : {}) });
          }
        }
      } finally { db?.close(); }
    } catch { /* titles and folders are optional */ }
    for (const f of await walk(path.join(this.root(), "antigravity-cli", "brain"), 3, n => n === "transcript_full.jsonl")) {
      const id = path.relative(path.join(this.root(), "antigravity-cli", "brain"), f.file).split(path.sep)[0];
      out.push({ backendId: id, file: f.file, size: f.size, mtime: f.mtime, ...known.get(id) });
    }
    return out.sort((a, b) => b.mtime - a.mtime);
  }
  parser(): LineParser { return new AgyParser(); }
}

export class GeminiAdapter extends Adapter {
  readonly id = "gemini";
  readonly name = "Gemini CLI";
  readonly capabilities = { memory: true, conversations: true, summaries: false };
  notes = "Only private project memory is read. The global GEMINI.md mixes your instructions with saved facts and is not shared.";
  root() { return path.join(this.ctx.env.GEMINI_CLI_HOME || this.ctx.home, ".gemini"); }
  override installed() { return exists(path.join(this.root(), "tmp")) && exists(path.join(this.root(), "projects.json")); }
  private cwds(): Map<string, string> {
    const { projects = {} } = readJson<{ projects?: Record<string, string> }>(path.join(this.root(), "projects.json"), {});
    return new Map(Object.entries(projects).map(([cwd, slug]) => [slug, cwd]));
  }
  private files() { return walk(path.join(this.root(), "tmp"), 2, (n, dir) => n.endsWith(".md") && path.basename(dir) === "memory"); }
  async signature() { return signatureOf(await this.files()); }
  async memories(): Promise<NativeMemory[]> {
    const cwds = this.cwds(), out: NativeMemory[] = [];
    for (const f of await this.files()) {
      const body = (await readText(f.file))?.trim();
      const slug = path.relative(path.join(this.root(), "tmp"), f.file).split(path.sep)[0];
      if (body) out.push({ locator: `${slug}/${path.basename(f.file)}`, title: firstHeading(body) ?? path.basename(f.file, ".md"), body, form: "memory", scope: "project",
        cwd: cwds.get(slug) ?? `unknown:${slug}`, type: "fact", file: f.file, updated: f.mtime });
    }
    return out;
  }
  async conversations(): Promise<NativeConversation[]> {
    const cwds = this.cwds();
    return (await walk(path.join(this.root(), "tmp"), 2, (n, dir) => /^session-.*\.jsonl$/.test(n) && path.basename(dir) === "chats")).map(f => ({
      backendId: path.basename(f.file, ".jsonl"), file: f.file, size: f.size, mtime: f.mtime,
      cwd: cwds.get(path.relative(path.join(this.root(), "tmp"), f.file).split(path.sep)[0]),
    })).sort((a, b) => b.mtime - a.mtime);
  }
  parser(): LineParser { return new GeminiParser(); }
}

/** Agents whose memory is a folder of Markdown files and whose history format is not read. */
export class MarkdownAdapter extends Adapter {
  readonly capabilities = { memory: true, conversations: false, summaries: false };
  constructor(ctx: AdapterContext, readonly id: string, readonly name: string, private readonly base: string, private readonly pattern: RegExp, override notes?: string) { super(ctx); }
  root() { return this.base; }
  private files() { return walk(this.base, 4, (n, dir) => n.endsWith(".md") && this.pattern.test(path.relative(this.base, dir).split(path.sep).join("/") + "/")); }
  async signature() { return signatureOf(await this.files()); }
  async memories(): Promise<NativeMemory[]> {
    const out: NativeMemory[] = [];
    for (const f of await this.files()) {
      const text = await readText(f.file);
      if (!text?.trim()) continue;
      const { data, body } = frontMatter(text);
      const relative = path.relative(this.base, f.file).split(path.sep).join("/");
      const folder = relative.split("/").slice(0, -1).find(part => this.ctx.cwds().some(c => part.toLowerCase().startsWith(path.basename(c).toLowerCase())));
      const nested = relative.split("/").length > 2;
      out.push({ locator: relative, title: String(data.description ?? firstHeading(body) ?? relative).slice(0, 200), body, form: "memory",
        scope: nested ? "project" : "global", ...(nested ? { cwd: `unknown:${folder ?? relative.split("/").at(-2)}` } : {}), type: "fact", file: f.file, updated: f.mtime });
    }
    return out;
  }
}

/** A folder or file the user added in the Memory Center. */
export class CustomAdapter implements MemoryProvider {
  readonly capabilities = { memory: true, conversations: false, summaries: false };
  readonly custom = true;
  readonly agents: string[];
  readonly id: string;
  readonly name: string;
  constructor(private readonly spec: { id: string; name: string; path: string; agent: string; cwd?: string }) {
    this.id = spec.id; this.name = spec.name; this.agents = [spec.agent];
  }
  root() { return path.resolve(expandHome(this.spec.path)); }
  installed() { return exists(this.root()); }
  private async files(): Promise<FileStat[]> {
    try {
      const s = await fsp.stat(this.root());
      if (s.isFile()) return [{ file: this.root(), size: s.size, mtime: s.mtimeMs }];
    } catch { return []; }
    return (await walk(this.root(), 4, n => /\.(md|markdown|txt)$/i.test(n), n => !n.startsWith(".") && n !== "node_modules")).slice(0, 2000);
  }
  async signature() { return signatureOf(await this.files()); }
  async memories(): Promise<NativeMemory[]> {
    const out: NativeMemory[] = [];
    for (const f of await this.files()) {
      const text = await readText(f.file);
      if (!text?.trim()) continue;
      const { data, body } = frontMatter(text);
      out.push({ locator: path.relative(this.root(), f.file).split(path.sep).join("/") || path.basename(f.file), title: String(data.title ?? data.description ?? firstHeading(body) ?? path.basename(f.file)).slice(0, 200),
        body, form: "memory", scope: this.spec.cwd ? "project" : "global", ...(this.spec.cwd ? { cwd: this.spec.cwd } : {}), type: typeof data.type === "string" ? data.type : "fact", file: f.file, updated: time(data.updated) ?? f.mtime });
    }
    return out;
  }
}

/** The Companion's own memory, through its store so that proposals and session scopes stay in force. */
export class CompanionAdapter implements MemoryProvider {
  readonly id = "companion";
  readonly name = "Codeaw Companion";
  readonly agents = ["companion"];
  readonly capabilities = { memory: true, conversations: true, summaries: false };
  readonly notes = "Suggestions waiting for review and chat-only memories are never shared.";
  constructor(private readonly store: MemoryStore) {}
  root() { return this.store.dir; }
  installed() { return exists(this.store.dir); }
  async signature() { return signatureOf(await walk(this.store.dir, 0, n => n.endsWith(".md") && n !== "MEMORY.md")); }
  async memories(): Promise<NativeMemory[]> {
    // An empty session id leaves out memories that belong to one chat.
    const out: NativeMemory[] = this.store.list("").flatMap(entry => {
      const found = this.store.read(entry.name, "");
      return found ? [{ locator: `${memorySlug(entry.name)}.md`, title: entry.description || entry.name, body: found.body + (entry.when ? `\n\nWhen: ${entry.when}` : ""), form: "memory" as const,
        scope: "global" as const, type: entry.type, file: path.join(this.store.dir, `${entry.name}.md`),
        ...(entry.source?.startsWith("companion:") ? { session: entry.source.slice("companion:".length) } : {}), created: time(entry.created), updated: time(entry.updated) ?? Date.now() }] : [];
    });
    const profile = this.store.profile();
    if (profile) out.push({ locator: "profile.md", title: "Companion: user profile", body: profile, form: "profile", scope: "global", type: "preference", file: path.join(this.store.dir, "profile.md"),
      updated: fs.statSync(path.join(this.store.dir, "profile.md")).mtimeMs });
    return out;
  }
}

const BY_NAME: [RegExp, string][] = [[/hermes/, "hermes"], [/(^|[^a-z])omp|oh-my-pi|pi-acp|^pi$/, "omp"], [/kimi/, "kimi"], [/dsh|deepseek/, "deepseek"], [/agy|antigravity/, "antigravity"], [/gemini/, "gemini"], [/qwen/, "qwen"], [/grok/, "grok"]];

/** Which native store an agent of the configuration uses, by its id or command as elsewhere in the bridge. */
export function providerOf(agentId: string, config: Pick<AgentConfig, "command" | "transport">): string | undefined {
  if (config.transport === "companion") return "companion";
  if (config.transport === "agy") return "antigravity";
  const known = transcriptKind(agentId, config);
  if (known) return known;
  const name = `${agentId} ${path.win32.basename(config.command)}`.toLowerCase();
  return BY_NAME.find(([pattern]) => pattern.test(name))?.[1];
}

/** All adapters, for the configured agents' homes and for agents that are installed without being configured. */
export function createProviders(agents: Record<string, Pick<AgentConfig, "command" | "transport" | "env" | "enabled">>, opts: {
  env?: Env; home?: string; cwds(): string[]; companion?: MemoryStore; custom?: { id: string; name: string; path: string; agent: string; cwd?: string }[];
}): MemoryProvider[] {
  const env = opts.env ?? process.env, home = opts.home ?? os.homedir();
  const grouped = new Map<string, { agents: string[]; env: Env }>();
  for (const [id, config] of Object.entries(agents)) {
    const provider = providerOf(id, config);
    if (!provider || provider === "companion") continue;
    const known = grouped.get(provider);
    if (known) known.agents.push(id);
    else grouped.set(provider, { agents: [id], env: { ...env, ...config.env } });
  }
  const context = (id: string): AdapterContext => ({ agents: grouped.get(id)?.agents ?? [id], env: grouped.get(id)?.env ?? env, home, cwds: opts.cwds });
  const qwen = context("qwen"), grok = context("grok");
  const providers: MemoryProvider[] = [
    new ClaudeAdapter(context("claude")), new CodexAdapter(context("codex")), new HermesAdapter(context("hermes")),
    ...(opts.companion ? [new CompanionAdapter(opts.companion)] : []),
    new OmpAdapter(context("omp")), new KimiAdapter(context("kimi")), new DshAdapter(context("deepseek")), new AntigravityAdapter(context("antigravity")), new GeminiAdapter(context("gemini")),
    new MarkdownAdapter(qwen, "qwen", "Qwen Code", qwen.env.QWEN_HOME || path.join(home, ".qwen"), /(^|\/)memor(y|ies)\//, "Conversations made outside Codeaw are not read."),
    new MarkdownAdapter(grok, "grok", "Grok Build", path.join(home, ".grok"), /^memory\//, "Conversations made outside Codeaw are not read."),
    ...(opts.custom ?? []).map(spec => new CustomAdapter(spec)),
  ];
  return providers;
}


