import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import type { SessionStore } from "../session/store.js";
import type { SessionMeta } from "../session/types.js";
import { logger } from "../util/log.js";
import { safeName } from "../util/paths.js";
import { isCorrupt } from "./db.js";
import type { Conversation, Reference, SearchIndex } from "./index-db.js";
import { nativeRef } from "./index-db.js";
import { NO_PROJECT, type Projects } from "./project.js";
import { CodeawParser } from "./providers/parsers.js";
import { hash, redact } from "./text.js";
import type { LineParser, MemoryProvider, NativeConversation, ProviderStatus, TranscriptDoc } from "./types.js";

const log = logger("memory-index");
const CHUNK = 256 * 1024;
/** Longest stretch of synchronous work before other bridge traffic gets a turn. */
const SLICE_MS = 12;
/** Pause between slices: indexing a large history must not occupy the computer. */
const REST_MS = 6;
const HEAD = 512;
const MAX_LINE = 16 * 1024 * 1024;
const MAX_UNPACKED = 1024 * 1024 * 1024;

const PATH_LIKE = /\b(?:[\w.-]+\/)+[\w.-]+\.[a-z0-9]{1,8}\b/i;

/** File paths in prose. Looks at one word at a time, so that long unbroken text cannot make it slow. */
function* pathsIn(text: string): Generator<string> {
  for (const [word] of text.matchAll(/[\w./-]+/g)) {
    const path = word.length <= 300 && word.includes("/") ? PATH_LIKE.exec(word)?.[0] : undefined;
    if (path) yield path;
  }
}

/** Commits, pull requests and branches mentioned in a message, so that a handoff can name them. */
export function referencesIn(doc: TranscriptDoc): Reference[] {
  const out: Reference[] = [], { text, seq } = doc;
  for (const m of text.matchAll(/https:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+\/(?:pull|merge_requests)\/\d+/g)) out.push({ kind: "pr", value: m[0], seq });
  for (const m of text.matchAll(/\b(?:PR|pull request)\s*#(\d{1,6})\b/gi)) out.push({ kind: "pr", value: `#${m[1]}`, seq });
  for (const m of text.matchAll(/\/commit\/([0-9a-f]{7,40})\b/g)) out.push({ kind: "commit", value: m[1], seq });
  // A bare hex word is a commit only where the text talks about one.
  for (const m of text.matchAll(/(?:commit(?:ted)?|提交|revision|cherry-pick|HEAD(?: is now at)?)[^\n]{0,40}?\b([0-9a-f]{7,40})\b/gi)) if (/\d/.test(m[1]) && /[a-f]/.test(m[1])) out.push({ kind: "commit", value: m[1], seq });
  for (const m of text.matchAll(/\bgit (?:checkout -b|switch -c|worktree add[^\n]{0,300}? -b)\s+([\w./-]{2,120})/g)) out.push({ kind: "branch", value: m[1], seq });
  if (doc.role === "assistant") {
    let n = 0;
    for (const value of pathsIn(text)) { if (n++ >= 20) break; out.push({ kind: "file", value, seq }); }
  }
  return out;
}

class Pacer {
  private started = performance.now();
  constructor(private readonly signal: AbortSignal, private readonly fast: boolean) {}
  check(): void { this.signal.throwIfAborted(); }
  async rest(): Promise<void> {
    this.check();
    if (performance.now() - this.started < SLICE_MS) return;
    await new Promise<void>(r => this.fast ? setImmediate(r) : setTimeout(r, REST_MS));
    this.started = performance.now();
    this.check();
  }
}

export interface IndexState {
  phase: "idle" | "scanning" | "indexing" | "off";
  /** Conversations still waiting in this pass. */
  pending: number;
  total: number;
  current?: string;
  lastPass?: number;
  full: boolean;
  bytes: number;
  rebuilt?: string;
  errors: number;
}

/** Keeps the search index current, reading only what was added since the last look. */
export class Indexer {
  private readonly checked = new Map<string, number>();
  private running?: Promise<void>;
  private again = false;
  private work = new AbortController();
  private stopped = false;
  private timer?: NodeJS.Timeout;
  private readonly dirty = new Map<string, string>();
  private flushing?: Promise<void>;
  /** The last job of each conversation: a search and a pass may want the same one at once, and both would add its messages. */
  private readonly queue = new Map<string, Promise<void>>();
  private readonly signatures = new Map<string, string>();
  readonly statuses = new Map<string, ProviderStatus>();
  readonly state: IndexState = { phase: "idle", pending: 0, total: 0, full: false, bytes: 0, errors: 0 };
  onProgress?: () => void;

  constructor(private readonly index: SearchIndex, private readonly sessions: SessionStore, private readonly projects: Projects,
    private providers: MemoryProvider[], private readonly options: () => { native: boolean; disabled: string[]; maxBytes: number },
    private readonly live: (id: string) => SessionMeta | undefined = () => undefined) { for (const p of providers) this.note(p, {}); }

  setProviders(providers: MemoryProvider[]): void {
    const ids = new Set(providers.map(p => p.id));
    for (const old of this.providers) if (!ids.has(old.id)) { this.index.removeProvider(old.id); this.statuses.delete(old.id); }
    this.providers = providers;
    for (const p of providers) this.note(p, {});
    this.signatures.clear();
    this.checked.clear();
  }

  /** One signal per enabled period, so a quick off/on cannot revive old work. */
  get signal(): AbortSignal { return this.work.signal; }

  setEnabled(enabled: boolean): void {
    if (enabled && !this.stopped) {
      if (this.signal.aborted) {
        this.work = new AbortController();
        this.state.phase = "idle";
      }
    } else {
      this.work.abort();
      this.again = false;
      clearTimeout(this.timer);
      this.timer = undefined;
      this.state.phase = "off";
      this.state.pending = 0;
      this.state.current = undefined;
    }
  }

  start(delayMs = 5000, everyMs = 5 * 60_000): void {
    const signal = this.signal;
    if (signal.aborted || this.timer) return;
    const next = (wait: number) => {
      this.timer = setTimeout(() => { void this.pass().finally(() => { if (!signal.aborted) next(everyMs); }); }, wait);
      this.timer.unref();
    };
    next(delayMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.setEnabled(false);
    await Promise.allSettled([this.running, this.flushing]);
  }

  /** A chat that just changed; indexed before the next search and by the next pass at the latest. */
  touch(sessionId: string): void { if (!this.signal.aborted) this.dirty.set(sessionId, sessionId); }

  private exclusive(key: string, job: () => Promise<void>): Promise<void> {
    const run = (this.queue.get(key) ?? Promise.resolve()).then(job, job);
    this.queue.set(key, run);
    const done = () => { if (this.queue.get(key) === run) this.queue.delete(key); };
    run.then(done, done);
    return run;
  }

  /** The source an agent id of the configuration belongs to; several may share one. */
  providerOf(agent: string): string { return this.providers.find(p => p.agents.includes(agent))?.id ?? agent; }

  private enabled(id: string): boolean {
    const { native, disabled } = this.options();
    return (native || id === "companion") && !disabled.includes(id);
  }

  /** Brings the chats that changed since the last pass up to date, for a search that is about to run. */
  async flush(maxMs = 1500): Promise<void> {
    const signal = this.signal;
    if (signal.aborted || !this.dirty.size) return;
    this.flushing ??= (async () => {
      const pacer = new Pacer(signal, true);
      for (const id of [...this.dirty.keys()]) {
        if (signal.aborted) break;
        this.dirty.delete(id);
        try { await this.codeawSession(id, pacer); } catch (error) { if (!signal.aborted) this.failed(id, error); }
      }
    })().finally(() => { this.flushing = undefined; });
    await Promise.race([this.flushing, new Promise(r => setTimeout(r, maxMs).unref())]);
  }

  /** One look at every source. A call during a pass makes it run once more afterwards. */
  async pass(fast = false): Promise<void> {
    if (this.signal.aborted) return;
    if (this.running) { this.again = true; return this.running; }
    this.running = (async () => {
      do {
        this.again = false;
        const signal = this.signal;
        try { await this.once(fast, signal); }
        catch (error) {
          if (!signal.aborted) {
            this.failed("pass", error);
            if (isCorrupt(error)) { this.index.rebuild("damaged"); this.signatures.clear(); this.again = true; }
          }
        }
      } while (this.again && !this.signal.aborted);
    })().finally(() => { this.running = undefined; this.state.phase = this.signal.aborted ? "off" : "idle"; this.state.pending = 0; this.state.current = undefined; this.onProgress?.(); });
    return this.running;
  }

  private failed(what: string, error: unknown): void {
    if (this.signal.aborted) return;
    this.state.errors++;
    log.warn(`${what}: ${(error as Error).message}`);
    if (isCorrupt(error) && what !== "pass") { this.index.rebuild("damaged"); this.signatures.clear(); this.again = true; }
  }

  async rebuild(): Promise<void> {
    const signal = this.signal;
    if (signal.aborted) return;
    if (this.running) await this.running;
    if (signal.aborted) return;
    this.index.rebuild("requested");
    this.signatures.clear();
    this.state.errors = 0;
    void this.pass();
  }

  private async once(fast: boolean, signal: AbortSignal): Promise<void> {
    const pacer = new Pacer(signal, fast);
    this.state.phase = "scanning";
    this.onProgress?.();
    await this.memories(true, signal);
    pacer.check();

    type Job = { at: number; key: string; run: () => Promise<void> };
    const jobs: Job[] = [];
    const seen = new Set<string>();
    const metas = new Map<string, SessionMeta>();
    for (const meta of await this.listMetas(pacer)) metas.set(meta.id, meta);
    pacer.check();

    // A chat known to Codeaw is read from its own log, unless the agent went on elsewhere since.
    const natives = new Map<string, { provider: MemoryProvider; c: NativeConversation; agent: string }>();
    for (const provider of this.providers) {
      if (!provider.conversations || !provider.capabilities.conversations || !this.enabled(provider.id) || !provider.installed()) continue;
      let found: NativeConversation[];
      try { found = await provider.conversations(); }
      catch (error) { pacer.check(); this.note(provider, { error: (error as Error).message }); this.keep(provider.id, seen); continue; }
      pacer.check();
      const byId = new Map(found.map(c => [c.backendId, c]));
      for (const c of found) {
        const agent = provider.agents.find(a => metas.has(`${a}:${c.backendId}`)) ?? provider.agents[0];
        natives.set(`${agent}:${c.backendId}`, { provider, c: { ...c, parent: c.parent && byId.has(c.parent) ? c.parent : undefined }, agent });
      }
      this.note(provider, { conversations: found.length });
      await pacer.rest();
    }
    for (const [id, meta] of metas) {
      const native = natives.get(id);
      const moved = native && native.c.mtime > Date.parse(meta.updatedAt) + 120_000;
      if (moved) continue;
      natives.delete(id);
      seen.add(id);
      jobs.push({ at: Date.parse(meta.activityAt ?? meta.updatedAt) || 0, key: id, run: () => this.codeawSession(id, pacer, meta) });
    }
    for (const [key, { provider, c, agent }] of natives) {
      // Deleting a chat in Codeaw is a wish to forget it, even where the agent keeps its file.
      if (this.sessions.isDeleted(key)) continue;
      seen.add(key);
      jobs.push({ at: c.mtime, key, run: () => this.native(key, agent, provider, c, pacer) });
    }
    for (const key of [...this.index.all().keys()]) if (!seen.has(key)) {
      // A chat opened while this pass was listing them is new, not gone.
      if (!this.sessions.isDeleted(key) && this.sessions.readMeta(key) && !metas.has(key)) continue;
      this.index.removeConversation(key);
      await pacer.rest();
    }

    // Newest first: recent work becomes searchable at once, and old work is what a full index leaves out.
    jobs.sort((a, b) => b.at - a.at);
    this.state.phase = "indexing";
    this.state.total = jobs.length;
    this.state.pending = jobs.length;
    this.state.full = false;
    for (const job of jobs) {
      this.state.pending--;
      if (this.index.sizeBytes() > this.options().maxBytes) {
        this.state.full = true;
        if (!this.index.conversation(job.key)) continue;
      }
      this.state.current = job.key;
      try { await job.run(); }
      catch (error) {
        pacer.check();
        this.failed(job.key, error);
      }
      await pacer.rest();
    }
    this.index.optimize();
    this.state.bytes = this.index.sizeBytes();
    this.state.lastPass = Date.now();
  }

  private keep(provider: string, seen: Set<string>): void {
    for (const c of this.index.all().values()) if (c.provider === provider) seen.add(c.key);
  }

  /** Like SessionStore.listMetas, but without holding up the bridge for hundreds of files. */
  private async listMetas(pacer: Pacer): Promise<SessionMeta[]> {
    const root = path.join(this.sessions.dataDir, "sessions"), out: SessionMeta[] = [];
    for (const name of await fsp.readdir(root).catch(() => [] as string[])) {
      pacer.check();
      try {
        const meta = JSON.parse(await fsp.readFile(path.join(root, name, "meta.json"), "utf8")) as SessionMeta;
        if (meta?.id && !this.sessions.isDeleted(meta.id)) out.push(this.live(meta.id) ?? meta);
      } catch { /* being created or removed */ }
      await pacer.rest();
    }
    return out;
  }

  // ───────────────────────────── native memories ─────────────────────────────

  private note(provider: MemoryProvider, patch: Partial<ProviderStatus>): void {
    const { id, name, agents, capabilities, notes, custom } = provider;
    let installed = false;
    try { installed = provider.installed(); } catch { /* treated as absent */ }
    this.statuses.set(id, { ...this.statuses.get(id), id, name, agents, capabilities, notes, custom, installed, root: provider.root(), error: undefined, checkedAt: this.checked.get(id), ...patch });
  }

  /** Reads memory files again where their fingerprint changed. Cheap enough to run before a search. */
  async memories(force = false, signal = this.signal): Promise<void> {
    for (const provider of this.providers) {
      if (signal.aborted) return;
      if (!provider.memories) { this.note(provider, {}); continue; }
      if (!force && Date.now() - (this.checked.get(provider.id) ?? 0) < 5000) continue;
      this.checked.set(provider.id, Date.now());
      if (!this.enabled(provider.id) || !provider.installed()) {
        if (this.signatures.has(provider.id) || !this.enabled(provider.id)) this.index.removeProvider(provider.id);
        this.signatures.delete(provider.id);
        this.note(provider, { entries: 0 });
        // Uninstalled since the last run: its entries are gone with it.
        if (!provider.installed()) this.index.removeProvider(provider.id);
        continue;
      }
      try {
        const signature = await provider.signature!();
        if (signal.aborted) return;
        if (signature === this.signatures.get(provider.id)) continue;
        const memories = await provider.memories();
        if (signal.aborted) return;
        const entries = memories.map(m => {
          const unknown = m.cwd?.startsWith("unknown:");
          const project = m.scope === "project" ? unknown ? { key: m.cwd!, name: m.cwd!.slice(8) } : this.projects.of(m.cwd) : NO_PROJECT;
          return { ref: nativeRef(provider.id, m.locator), agent: provider.agents[0], title: redact(m.title), body: redact(m.body), form: m.form,
            scope: m.scope, type: m.type ?? "fact", project: project.key, projectName: project.name, file: m.file,
            session: m.session ? `${provider.agents[0]}:${m.session}` : "", created: m.created ?? 0, updated: m.updated };
        });
        this.index.syncProvider(provider.id, [...new Map(entries.map(e => [e.ref, e])).values()]);
        this.signatures.set(provider.id, signature);
        this.note(provider, { entries: entries.length });
      } catch (error) {
        if (signal.aborted) return;
        if (isCorrupt(error)) throw error;
        // Keep what was read before; a locked file is usually back a moment later.
        this.note(provider, { error: (error as Error).message });
      }
    }
  }

  // ───────────────────────────── conversations ─────────────────────────────

  private codeawSession(id: string, pacer: Pacer, known?: SessionMeta): Promise<void> { return this.exclusive(id, () => this.ownLog(id, pacer, known)); }
  private native(...args: Parameters<Indexer["nativeLog"]>): Promise<void> { return this.exclusive(args[0], () => this.nativeLog(...args)); }

  private async ownLog(id: string, pacer: Pacer, known?: SessionMeta): Promise<void> {
    pacer.check();
    const meta = this.live(id) ?? known ?? this.sessions.readMeta(id);
    if (!meta || this.sessions.isDeleted(id)) { this.index.removeConversation(id); return; }
    const file = path.join(this.sessions.dataDir, "sessions", safeName(id), "events.jsonl");
    const project = meta.projectless ? NO_PROJECT : this.projects.of(meta.cwd);
    const base = { key: id, agent: meta.agentId, provider: this.providerOf(meta.agentId), source: "codeaw" as const, file, title: redact(meta.title ?? ""), cwd: meta.cwd,
      project: project.key, projectName: project.name, archived: false, parent: "", created: Date.parse(meta.createdAt) || 0, updated: Date.parse(meta.activityAt ?? meta.updatedAt) || 0 };
    await this.lines(base, () => new CodeawParser(), pacer, meta.epoch);
  }

  private async nativeLog(key: string, agent: string, provider: MemoryProvider, c: NativeConversation, pacer: Pacer): Promise<void> {
    pacer.check();
    const project = this.projects.of(c.cwd);
    const base = { key, agent, provider: provider.id, source: "native" as const, file: c.file, title: redact(c.title ?? ""), cwd: c.cwd ?? "", project: project.key, projectName: project.name,
      archived: c.archived === true, parent: c.parent ? `${agent}:${c.parent}` : "", created: 0, updated: c.mtime };
    if (provider.parser) return this.lines(base, () => provider.parser!(c), pacer);
    if (!provider.read) return;
    let conv = this.index.conversation(key);
    if (conv?.source !== "native") { if (conv) this.index.removeConversation(key); conv = undefined; }
    if (conv && conv.size === c.size && conv.mtime === Math.floor(c.mtime) && (!c.title || conv.title === base.title)) return;
    // Fewer messages than before: some were taken back, and must not stay searchable.
    if (conv && c.size < conv.size) { this.index.removeConversation(key); conv = undefined; }
    for (;;) {
      const page = await provider.read(c, conv?.offset ?? 0);
      pacer.check();
      if (page.reset) { this.index.removeConversation(key); conv = undefined; continue; }
      const more = page.next > (conv?.offset ?? 0);
      this.index.tx(() => {
        const place = this.projects.of(page.info.cwd ?? c.cwd);
        conv = this.index.upsert({ ...(conv ?? { branch: "", line: 0, tail: -1, sig: "" }), ...base, project: place.key, projectName: place.name, cwd: page.info.cwd ?? base.cwd,
          branch: page.info.branch ?? conv?.branch ?? "", created: page.info.created ?? conv?.created ?? 0, title: base.title || conv?.title || titleFrom(page.docs),
          offset: page.next, size: c.size, mtime: c.mtime });
        this.index.addDocs(conv, page.docs, [...page.docs.flatMap(referencesIn), ...(page.files ?? []).map(value => ({ kind: "file" as const, value, seq: page.next }))]);
      });
      await pacer.rest();
      if (!more) return;
    }
  }

  /** Indexes a line file from where the last look ended; starts over when the file was rewritten. */
  private async lines(base: Omit<Conversation, "id" | "docs" | "branch" | "offset" | "line" | "tail" | "size" | "mtime" | "sig">, makeParser: () => LineParser, pacer: Pacer, epoch = ""): Promise<void> {
    let stat;
    try { stat = await fsp.stat(base.file); } catch { pacer.check(); this.index.removeConversation(base.key); return; }
    pacer.check();
    let conv = this.index.conversation(base.key);
    const packed = /\.zst(d)?$/.test(base.file);
    const same = conv && conv.file === base.file && conv.source === base.source;
    if (same && conv!.size === stat.size && conv!.mtime === Math.floor(stat.mtimeMs)) {
      if ((base.title && conv!.title !== base.title) || conv!.archived !== base.archived || conv!.updated < Math.floor(base.updated)) {
        this.index.upsert({ ...conv!, title: base.title || conv!.title, archived: base.archived, updated: Math.max(conv!.updated, base.updated) });
      }
      return;
    }
    const handle = packed ? undefined : await fsp.open(base.file, "r");
    try {
      pacer.check();
      const unpacked = packed ? await unzstd(base.file, stat.size) : undefined;
      pacer.check();
      const size = unpacked?.length ?? stat.size;
      const start = unpacked ? unpacked.subarray(0, HEAD) : await readAt(handle!, 0, Math.min(HEAD, size));
      pacer.check();
      // The first line never changes while a file only grows. Hash only as much as was there before.
      const sigOf = (length: number) => hash(epoch + "|" + start.subarray(0, length).toString("latin1")).slice(0, 24) + `:${length}`;
      const before = Number(conv?.sig.split(":")[1] ?? 0);
      const append = same && size >= conv!.offset && conv!.sig === sigOf(before);
      if (conv && !append) { this.index.removeConversation(base.key); conv = undefined; }
      const parser = makeParser();
      if (conv) parser.info = { title: conv.title, cwd: conv.cwd, branch: conv.branch, created: conv.created };

      const sigLength = before || Math.min(HEAD, size);
      let resume = conv && conv.tail >= 0 ? conv.tail : -1;
      let docs: TranscriptDoc[] = [];
      let offset = conv?.offset ?? 0, line = conv?.line ?? 0;
      /** Where the message that may still be growing began. */
      let growing: { seq: number; offset: number; line: number } | undefined;

      const commit = (done: boolean) => {
        const open = parser.open?.(done);
        const at = open && growing ? growing : { offset, line };
        const { info } = parser;
        this.index.tx(() => {
          const known = conv;
          const place = info.cwd && base.source === "native" ? this.projects.of(info.cwd, info.remote) : { key: base.project, name: base.projectName };
          conv = this.index.upsert({ ...base, project: place.key || known?.project || "", projectName: place.name || known?.projectName || "", cwd: info.cwd || base.cwd,
            title: base.title || redact(info.title ?? "") || known?.title || titleFrom(docs), branch: info.branch ?? known?.branch ?? "",
            parent: info.parent ? `${base.agent}:${info.parent}` : base.parent || known?.parent || "",
            created: base.created || known?.created || info.created || 0, updated: base.updated, offset: at.offset, line: at.line,
            tail: done && open ? open.since : -1, size: done ? stat.size : 0, mtime: done ? stat.mtimeMs : 0, sig: sigOf(sigLength) });
          if (resume >= 0) { this.index.dropDocs(conv, resume); resume = -1; }
          // The growing message is searchable now and read again from its start next time.
          const all = done && open?.doc ? [...docs, open.doc] : docs;
          this.index.addDocs(conv, all, [...all.flatMap(referencesIn),
            ...(parser.files ?? []).splice(0).map(value => ({ kind: "file" as const, value, seq: all.at(-1)?.seq ?? line }))]);
        });
        docs = [];
      };

      let rest: Buffer = Buffer.alloc(0), skipped = 0, position = offset;
      while (position < size) {
        const chunk = unpacked ? unpacked.subarray(position, Math.min(size, position + CHUNK)) : await readAt(handle!, position, Math.min(CHUNK, size - position));
        pacer.check();
        if (!chunk.length) break;
        position += chunk.length;
        let from = 0;
        for (let at = chunk.indexOf(10); at >= 0; at = chunk.indexOf(10, from)) {
          const piece = chunk.subarray(from, at);
          from = at + 1;
          const begin = { offset, line };
          offset += skipped + rest.length + piece.length + 1;
          line++;
          if (skipped) { skipped = 0; continue; }
          const raw = rest.length ? Buffer.concat([rest, piece]) : piece;
          rest = Buffer.alloc(0);
          const found = raw.length ? parser.line(raw, begin.line) : undefined;
          if (found) docs.push(...found);
          const open = parser.open?.();
          if (open && growing?.seq !== open.since) growing = { seq: open.since, ...begin };
          else if (!open) growing = undefined;
          if (docs.length >= 64) commit(false);
        }
        const tail = chunk.subarray(from);
        if (skipped || rest.length + tail.length > MAX_LINE) { skipped += rest.length + tail.length; rest = Buffer.alloc(0); }
        else if (tail.length) rest = rest.length ? Buffer.concat([rest, tail]) : Buffer.from(tail);
        await pacer.rest();
      }
      pacer.check();
      commit(true);
    } finally { await handle?.close(); }
  }
}

async function readAt(handle: fsp.FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
}

function titleFrom(docs: TranscriptDoc[]): string {
  return (docs.find(d => d.role === "user")?.text ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
}

/** Codex and DeepSeek compress finished conversations, the latter as many small frames. */
async function unzstd(file: string, size: number): Promise<Buffer> {
  if (size > MAX_UNPACKED / 4) throw new Error("compressed conversation too large");
  const { zstdDecompress } = zlib as unknown as { zstdDecompress?: (data: Buffer, opts: object, done: (e: Error | null, out: Buffer) => void) => void };
  if (!zstdDecompress) throw new Error("this runtime cannot read zstd files");
  const data = await fsp.readFile(file);
  return new Promise((resolve, reject) => zstdDecompress(data, { maxOutputLength: MAX_UNPACKED }, (error, out) => error ? reject(error) : resolve(out)));
}
