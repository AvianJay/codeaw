import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { normalizeSessionCwd, readJson, safeName, writeFileAtomic } from "../util/paths.js";
import { logger } from "../util/log.js";
import { codeawMeta, isActivity, type LogEntry, type SessionMeta } from "./types.js";

const log = logger("store");

/**
 * On-disk layout under `dataDir`:
 *   sessions/<safe id>/meta.json     SessionMeta
 *   sessions/<safe id>/events.jsonl  one LogEntry per line, append-only
 *   blobs/<sha256>                   image bytes, blobs/<sha256>.mime holds the MIME type
 *   chats/<uuid>/                    working files for a projectless conversation
 */
export class SessionStore {
  private readonly sessionsDir: string;
  private readonly blobsDir: string;
  private readonly deletedDir: string;
  private readonly deleted = new Set<string>();
  private readonly fds = new Map<string, number>();

  constructor(readonly dataDir: string) {
    this.sessionsDir = path.join(dataDir, "sessions");
    this.blobsDir = path.join(dataDir, "blobs");
    this.deletedDir = path.join(dataDir, "deleted-sessions");
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    fs.mkdirSync(this.blobsDir, { recursive: true });
    fs.mkdirSync(this.deletedDir, { recursive: true });
    for (const name of fs.readdirSync(this.deletedDir)) {
      const record = readJson<{ id?: string }>(path.join(this.deletedDir, name), {});
      if (typeof record.id === "string") this.deleted.add(record.id);
    }
  }

  private dir(id: string): string {
    return path.join(this.sessionsDir, safeName(id));
  }

  readMeta(id: string): SessionMeta | undefined {
    if (this.isDeleted(id)) return undefined;
    const meta = readJson<SessionMeta | undefined>(path.join(this.dir(id), "meta.json"), undefined);
    if (meta && typeof meta.cwd === "string") meta.cwd = normalizeSessionCwd(meta.cwd);
    return meta;
  }

  writeMeta(meta: SessionMeta): void {
    if (this.isDeleted(meta.id)) return;
    writeFileAtomic(path.join(this.dir(meta.id), "meta.json"), JSON.stringify(meta, null, 1));
  }

  listMetas(): SessionMeta[] {
    const out: SessionMeta[] = [];
    for (const name of fs.readdirSync(this.sessionsDir)) {
      const meta = readJson<SessionMeta | undefined>(path.join(this.sessionsDir, name, "meta.json"), undefined);
      if (meta?.id && !this.isDeleted(meta.id)) {
        if (typeof meta.cwd === "string") meta.cwd = normalizeSessionCwd(meta.cwd);
        out.push(meta);
      }
    }
    return out;
  }

  createChatDirectory(): string {
    const root = path.resolve(this.dataDir, "chats");
    fs.mkdirSync(root, { recursive: true });
    const cwd = path.join(root, crypto.randomUUID());
    fs.mkdirSync(cwd);
    return cwd;
  }

  /** Creation failed: remove only our empty allocation, never agent-created files. */
  discardEmptyChatDirectory(cwd: string): void {
    if (path.dirname(cwd) !== path.resolve(this.dataDir, "chats") || !/^[0-9a-f-]{36}$/.test(path.basename(cwd))) return;
    try { fs.rmdirSync(cwd); } catch { /* Preserve nonempty directories. */ }
  }

  readEntries(id: string): LogEntry[] {
    if (this.isDeleted(id)) return [];
    const file = path.join(this.dir(id), "events.jsonl");
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      return [];
    }
    const out: LogEntry[] = [];
    const requeued = new Map<string, number>();
    for (const line of text.split("\n")) {
      if (!line) continue;
      try {
        const entry = JSON.parse(line) as LogEntry;
        if (entry.kind === "update" && entry.update.sessionUpdate === "user_message_chunk") {
          const meta = codeawMeta(entry.update);
          if (meta.requeued === true && meta.held && meta.promptId) requeued.set(meta.promptId, out.length);
        }
        out.push(entry);
      } catch {
        // A crash can leave a torn last line; everything before it is still valid.
        log.warn(`skipping corrupt log line in ${id}`);
      }
    }
    if (!requeued.size) return out;
    // A repair is append-only. Hide just the premature start from older Bridges, never a
    // withdrawal or a real start after the repair. This also keeps compact replay consistent.
    return out.filter((entry, index) => {
      if (entry.kind !== "event") return true;
      const e = entry.event;
      const id = e.type === "dequeued" && !e.cancelled ? e.promptId : e.type === "state" ? e.turnPromptId : undefined;
      return !id || index >= (requeued.get(id) ?? 0);
    });
  }

  /** Time of the newest conversation entry, for sessions saved before `activityAt` existed. */
  lastActivityAt(id: string): string | undefined {
    if (this.isDeleted(id)) return undefined;
    let text: string;
    try {
      text = fs.readFileSync(path.join(this.dir(id), "events.jsonl"), "utf8");
    } catch {
      return undefined;
    }
    for (let end = text.length; end > 0;) {
      const start = text.lastIndexOf("\n", end - 1);
      const line = text.slice(start + 1, end);
      end = start;
      if (!line) continue;
      try {
        const entry = JSON.parse(line) as LogEntry;
        if (isActivity(entry) && Number.isFinite(entry.t)) return new Date(entry.t).toISOString();
      } catch {
        // torn line
      }
    }
    return undefined;
  }

  append(id: string, entry: LogEntry): void {
    if (this.isDeleted(id)) return;
    let fd = this.fds.get(id);
    if (fd === undefined) {
      fs.mkdirSync(this.dir(id), { recursive: true });
      fd = fs.openSync(path.join(this.dir(id), "events.jsonl"), "a+");
      try {
        // Leave a torn final line intact, but never concatenate the first recovery
        // record to it. Otherwise the next read loses that valid record too.
        const size = fs.fstatSync(fd).size;
        if (size) {
          const last = Buffer.alloc(1);
          fs.readSync(fd, last, 0, 1, size - 1);
          if (last[0] !== 10) fs.writeSync(fd, "\n");
        }
      } catch (error) {
        fs.closeSync(fd);
        throw error;
      }
      this.fds.set(id, fd);
    }
    fs.writeSync(fd, JSON.stringify(entry) + "\n");
  }

  /** Publish a complete native replay without destroying the readable log on a failed load or write. */
  replaceEntries(id: string, entries: LogEntry[]): void {
    if (this.isDeleted(id)) throw new Error("Cannot replace a deleted session");
    const file = path.join(this.dir(id), "events.jsonl");
    const tmp = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      const fd = fs.openSync(tmp, "wx");
      try {
        for (const entry of entries) fs.writeFileSync(fd, JSON.stringify(entry) + "\n");
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      this.close(id);
      fs.renameSync(tmp, file);
    } catch (error) {
      fs.rmSync(tmp, { force: true });
      throw error;
    }
  }

  /** Drops the log (used when re-importing a session). */
  truncate(id: string): void {
    this.close(id);
    try {
      fs.rmSync(path.join(this.dir(id), "events.jsonl"), { force: true });
    } catch {
      // nothing to drop
    }
  }

  delete(id: string): void {
    const directory = path.resolve(this.dir(id));
    if (path.dirname(directory) !== path.resolve(this.sessionsDir)) throw new Error("Invalid session deletion path");
    // Retained native histories must not reappear after refresh or bridge restart.
    writeFileAtomic(path.join(this.deletedDir, safeName(id) + ".json"), JSON.stringify({ id, deletedAt: new Date().toISOString() }));
    this.deleted.add(id);
    this.close(id);
    fs.rmSync(directory, { recursive: true, force: true });
  }

  isDeleted(id: string): boolean { return this.deleted.has(id); }

  close(id: string): void {
    const fd = this.fds.get(id);
    if (fd !== undefined) {
      fs.closeSync(fd);
      this.fds.delete(id);
    }
  }

  closeAll(): void {
    for (const id of [...this.fds.keys()]) this.close(id);
  }

  /** Stores base64 data once; returns its SHA-256 hex digest. */
  putBlob(base64: string, mimeType: string): string {
    const bytes = Buffer.from(base64, "base64");
    const sha = crypto.createHash("sha256").update(bytes).digest("hex");
    const file = path.join(this.blobsDir, sha);
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, bytes);
      fs.writeFileSync(file + ".mime", mimeType);
    }
    return sha;
  }

  blob(sha: string): { file: string; mimeType: string } | undefined {
    if (!/^[0-9a-f]{64}$/.test(sha)) return undefined;
    const file = path.join(this.blobsDir, sha);
    if (!fs.existsSync(file)) return undefined;
    let mimeType = "application/octet-stream";
    try {
      mimeType = fs.readFileSync(file + ".mime", "utf8").trim() || mimeType;
    } catch {
      // unknown type
    }
    return { file, mimeType };
  }
}

export function newEpoch(): string {
  return crypto.randomBytes(6).toString("hex");
}
