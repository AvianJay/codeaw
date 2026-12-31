import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, type ChildProcess } from "node:child_process";
import spawn from "cross-spawn";
import type * as acp from "@agentclientprotocol/sdk";
import { isInside, realPath } from "../util/paths.js";
import type { LoadedConfig } from "../config.js";
import { desktopEnvironment } from "../util/environment.js";
import { termux } from "../util/termux.js";
import { nativeFiles } from "./native-files.js";
import { scriptTools } from "./scripts.js";
import { imageTool } from "./image-tool.js";
import { personaTool } from "./persona.js";
import { artTools, creativeTools, skillTools, type ArtContext } from "./skills.js";
import { MEMORY_CONFIDENCE, type MemoryStore } from "./memory.js";
import type { Scheduler, ScheduleInput } from "./scheduler.js";
import type { OrchestratorStore } from "./orchestrator.js";
import { orchestratorTools, type OrchestratorHost } from "./orchestrator-tools.js";
import { channelSendTool, type ChannelManager } from "./channels/manager.js";
import type { ResponsesRequest } from "./llm.js";

export interface ToolImage { data: string; mimeType: string }

export interface ToolOutput {
  text: string;
  source?: { url: string; fetchedAt: string; status: number; sha256: string };
  images?: ToolImage[];
  diff?: { path: string; oldText: string | null; newText: string };
  /** Shell output shown as a terminal-like block in the app. */
  terminal?: string;
  isError?: boolean;
}

export interface ToolContext {
  cwd: string;
  filePath: (input: string, write?: boolean) => string;
  sessionId: string;
  runId?: string;
  modelMeter?: NonNullable<ResponsesRequest["meter"]>;
  signal: AbortSignal;
  memory: MemoryStore;
  autoApproveMemory?: boolean;
  /** Memories and conversations of all agents, under the user's memory policy. Absent in scheduled turns. */
  everyone?(tool: string, args: Record<string, unknown>): Promise<string>;
  orchestrator?: OrchestratorStore;
  orchestratorHost?: OrchestratorHost;
  channels?: ChannelManager;
  scheduled?: boolean;
  createImage?(): Promise<ToolOutput>;
  updatePersona?(): ToolOutput;
  art?: ArtContext;
  scheduler?: Scheduler;
  /** Root directory of companion state (used to load user Markdown skills). */
  skillsRoot?: string;
  /** The companion's home chat, where schedules run by default. */
  homeSessionId?: string;
  /** Emits an inline review card in the chat when a memory proposal is queued. */
  onMemoryProposal?(proposal: { id: string; op: "write" | "delete" | "profile"; name: string; description?: string; memoryType?: string; body?: string; when?: string }): void;
  /** Emits an inline approval card in the chat when a schedule draft is queued. */
  onScheduleDraft?(draft: { id: string; reviewId: string; label: string; whenText: string; prompt: string; silentAllowed?: boolean }): void;
  /** Reports output while a long tool runs. */
  progress?(text: string): void;
}

export interface BuiltinTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  kind: acp.ToolKind;
  /** Canonical resources bound to the operation before and after approval. */
  resources?(args: any, resolve: ToolContext["filePath"]): string[];
  title(args: any): string;
  locations?(args: any, ctx: ToolContext): acp.ToolCallLocation[];
  run(args: any, ctx: ToolContext): Promise<ToolOutput>;
}

const MAX_OUTPUT = 30_000;
const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
const SKIP_DIRS = new Set(["node_modules", ".git", ".hg", ".svn", "build", "dist", ".dart_tool", ".next", "target", "__pycache__", ".venv", "venv", ".gradle", "Pods"]);

class ToolFailure extends Error {}

function str(args: any, key: string, required = true): string | undefined {
  const value = args?.[key];
  if (value === undefined || value === null || value === "") {
    if (required) throw new ToolFailure(`${key} is required`);
    return undefined;
  }
  if (typeof value !== "string") throw new ToolFailure(`${key} must be a string`);
  return value;
}

function expand(p: string): string {
  return p === "~" ? os.homedir() : p.startsWith("~/") || p.startsWith("~\\") ? path.join(os.homedir(), p.slice(2)) : p;
}

export function resolvePath(p: string, cwd: string): string {
  const expanded = expand(p.trim());
  return path.resolve(cwd || os.homedir(), expanded);
}

/** Native file tools have narrower access than the paired device's file browser.
 * Resolve the nearest existing ancestor before creating files through a symlink.
 * This is a path policy, not isolation against arbitrary shell commands. */
export function companionPaths(loaded: LoadedConfig, cwd: string): ToolContext["filePath"] {
  const chat = realPath(cwd);
  const roots = [chat, ...loaded.config.workspaces.map(realPath)];
  const data = realPath(loaded.dataDir);
  const home = realPath(loaded.home);
  const uploads = path.join(data, "uploads");
  const credentials = [".ssh", ".aws", ".gnupg", ".claude.json", ".codex/auth.json"].map((name) => realPath(path.join(os.homedir(), name)));
  const privateChat = path.dirname(chat) === path.join(data, "chats") && /^[a-f0-9-]{36}$/i.test(path.basename(chat));
  const check = (file: string, write: boolean) => {
    if (credentials.some((root) => isInside(root, file)) || /^\.env(?:\.|$)/i.test(path.basename(file))) {
      throw new ToolFailure("Credential files are outside the companion's allowed working folders");
    }
    if (privateChat && isInside(chat, file)) return;
    if (!write && isInside(uploads, file) && fs.statSync(file).isFile()) return;
    if (isInside(data, file) || isInside(home, file) || !roots.some((root) => isInside(root, file))) {
      throw new ToolFailure("Path is outside the companion's allowed working folders");
    }
  };
  return (input, write = false) => {
    const file = resolvePath(input, cwd);
    if (process.platform === "win32" && (file.startsWith("\\\\") || file.slice(2).includes(":"))) {
      throw new ToolFailure("Unsupported network path or file stream");
    }
    let ancestor = file;
    while (write && !fs.lstatSync(ancestor, { throwIfNoEntry: false })) {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw new ToolFailure("No accessible parent folder");
      ancestor = parent;
    }
    if (write && ancestor === file && fs.lstatSync(file).isSymbolicLink()) throw new ToolFailure("Cannot modify a symbolic link");
    const canonical = path.resolve(fs.realpathSync.native(ancestor), path.relative(ancestor, file));
    check(canonical, write);
    if (ancestor === file) {
      const stat = fs.statSync(canonical);
      if ((!stat.isDirectory() && !stat.isFile()) || (stat.isFile() && stat.nlink > 1)) throw new ToolFailure("Unsupported file type or hard link");
    }
    return canonical;
  };
}

/** Keeps the start and the end of long output. */
export function clip(text: string, max = MAX_OUTPUT): string {
  if (text.length <= max) return text;
  const head = Math.floor(max / 3);
  return `${text.slice(0, head)}\n\n… [${text.length - max} characters omitted] …\n\n${text.slice(text.length - (max - head))}`;
}

function decode(buf: Buffer): string {
  return buf.toString("utf8").replace(/\r\n/g, "\n");
}

// ───────────────────────────── shell ─────────────────────────────

interface Job { id: string; runId?: string; owner: string; command: string; child: ChildProcess; output: string; exitCode?: number | null; started: number; ended?: number }
const jobs = new Map<string, Job>();

function shellInvocation(command: string): { file: string; args: string[] } {
  // Termux supplies PATH and the execution environment. A login shell can
  // replace them, run interactive startup files or change the project's cwd.
  if (termux) return { file: path.join(termux, "bin/bash"), args: ["-c", command] };
  if (process.platform === "win32") {
    // UTF-8 output keeps Chinese text intact on Windows PowerShell 5.1.
    const prefix = "[Console]::OutputEncoding=[Text.Encoding]::UTF8;$OutputEncoding=[Text.Encoding]::UTF8;$ProgressPreference='SilentlyContinue';";
    return { file: "powershell.exe", args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", prefix + command] };
  }
  return { file: process.env.SHELL && /bash|zsh/.test(process.env.SHELL) ? process.env.SHELL : "/bin/bash", args: ["-lc", command] };
}

function killTree(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
  else {
    try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
  }
}

function startShell(command: string, cwd: string, owner: string): Job {
  const { file, args } = shellInvocation(command);
  const child = spawn(file, args, { cwd: fs.existsSync(cwd) ? cwd : os.homedir(), env: desktopEnvironment(), windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
  const job: Job = { owner, id: "j_" + crypto.randomBytes(4).toString("hex"), command, child, output: "", started: Date.now() };
  const add = (chunk: Buffer) => {
    job.output += decode(chunk);
    if (job.output.length > 400_000) job.output = job.output.slice(0, 50_000) + "\n… [output trimmed] …\n" + job.output.slice(-300_000);
  };
  child.stdout?.on("data", add);
  child.stderr?.on("data", add);
  child.once("error", (error) => { job.output += `\n${error.message}`; job.exitCode = -1; job.ended = Date.now(); });
  child.once("close", (code) => { job.exitCode = code; job.ended = Date.now(); });
  return job;
}

function jobSummary(job: Job): string {
  const state = job.ended ? `exited with code ${job.exitCode}` : `running for ${Math.round((Date.now() - job.started) / 1000)} s`;
  return `[${job.id}] ${job.runId ? `run ${job.runId} · ` : ""}${state}\n${clip(job.output.trim() || "(no output yet)")}`;
}

const shell: BuiltinTool = {
  name: "shell",
  description: "Run a command on the user's PC (Windows PowerShell on Windows, bash elsewhere) and return its output. Full access to the PC. " +
    "Explicit background:true requires separate approval. Timeout requests a stop for foreground and background jobs. Check background jobs with shell_status. Avoid interactive commands.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "The command line" },
      cwd: { type: "string", description: "Working directory (default: the chat's folder)" },
      timeoutSeconds: { type: "number", description: "Default 120, max 1800" },
      background: { type: "boolean", description: "Return immediately with a job id" },
    },
    required: ["command"],
  },
  kind: "execute",
  title: (a) => (a?.background === true ? "[背景] " : "") + String(a?.command ?? "shell").slice(0, 200),
  async run(args, ctx) {
    const command = str(args, "command")!;
    const cwd = args.cwd ? resolvePath(String(args.cwd), ctx.cwd) : ctx.cwd;
    const timeout = Math.min(1800, Math.max(1, Number(args.timeoutSeconds) || 120)) * 1000;
    if (ctx.signal.aborted) throw new ToolFailure("Cancelled");
    if ([...jobs.values()].filter((j) => !j.ended).length >= 4) {
      throw new ToolFailure("Too many active shell jobs");
    }
    const job = startShell(command, cwd, ctx.sessionId);
    job.runId = ctx.runId;
    jobs.set(job.id, job);
    if (args.background === true) {
      const abort = () => killTree(job.child);
      ctx.signal.addEventListener("abort", abort, { once: true });
      const timer = setTimeout(abort, timeout);
      timer.unref();
      job.child.once("close", () => {
        clearTimeout(timer);
        ctx.signal.removeEventListener("abort", abort);
        setTimeout(() => jobs.delete(job.id), 10 * 60_000).unref();
      });
      return { text: `Started in the background.\n${jobSummary(job)}`, terminal: job.output };
    }
    const ended = await new Promise<"done" | "timeout" | "cancelled">((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      let progress: NodeJS.Timeout | undefined;
      const finish = (result: "done" | "timeout" | "cancelled") => {
        clearTimeout(timer);
        clearInterval(progress);
        ctx.signal.removeEventListener("abort", abort);
        resolve(result);
      };
      const abort = () => finish("cancelled");
      if (job.ended) return finish("done");
      if (ctx.signal.aborted) return finish("cancelled");
      timer = setTimeout(() => finish("timeout"), timeout);
      progress = setInterval(() => ctx.progress?.(job.output), 2000);
      ctx.signal.addEventListener("abort", abort, { once: true });
      job.child.once("close", () => finish("done"));
      job.child.once("error", () => finish("done"));
    });
    if (ended === "cancelled") { killTree(job.child); jobs.delete(job.id); return { text: "Cancelled", isError: true, terminal: job.output }; }
    if (ended === "timeout") {
      killTree(job.child);
      jobs.delete(job.id);
      return { text: `Timeout after ${timeout / 1000} s. Stop requested.`, terminal: job.output, isError: true };
    }
    jobs.delete(job.id);
    const output = clip(job.output.trim());
    return { text: `${output || "(no output)"}\n[exit code ${job.exitCode}]`, terminal: job.output, isError: job.exitCode !== 0 };
  },
};

const shellStatus: BuiltinTool = {
  name: "shell_status",
  description: "Show the output so far of background shell jobs (all jobs when id is omitted).",
  parameters: { type: "object", properties: { id: { type: "string" } } },
  kind: "read",
  title: (a) => `shell_status ${a?.id ?? ""}`.trim(),
  async run(args, ctx) {
    if (args?.id) {
      const job = jobs.get(String(args.id));
      if (!job || job.owner !== ctx.sessionId) return { text: `No job ${args.id}`, isError: true };
      return { text: jobSummary(job) };
    }
    const owned = [...jobs.values()].filter((j) => j.owner === ctx.sessionId);
    if (!owned.length) return { text: "No background jobs." };
    return { text: owned.map((j) => `${j.id}${j.runId ? ` (run ${j.runId})` : ""}: ${j.command.slice(0, 120)} — ${j.ended ? `exit ${j.exitCode}` : "running"}`).join("\n") };
  },
};

const shellKill: BuiltinTool = {
  name: "shell_kill",
  description: "Stop a background shell job and its child processes.",
  parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  kind: "execute",
  title: (a) => `shell_kill ${a?.id ?? ""}`,
  async run(args, ctx) {
    const job = jobs.get(str(args, "id")!);
    if (!job || job.owner !== ctx.sessionId) return { text: `No job ${args.id}`, isError: true };
    killTree(job.child);
    jobs.delete(job.id);
    return { text: `Stopped ${job.id}.\n${clip(job.output, 4000)}` };
  },
};

// ───────────────────────────── files ─────────────────────────────

const readFile: BuiltinTool = {
  name: "read_file",
  description: "Read a text file (optionally a line range), or look at an image file (png, jpg, gif, webp).",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Absolute, or relative to the chat's folder" },
      offset: { type: "number", description: "First line, 1-based" },
      limit: { type: "number", description: "Number of lines (default 2000)" },
    },
    required: ["path"],
  },
  kind: "read",
  title: (a) => `Read ${a?.path ?? ""}`,
  locations: (a, ctx) => a?.path ? [{ path: resolvePath(String(a.path), ctx.cwd) }] : [],
  async run(args, ctx) {
    const file = ctx.filePath(str(args, "path")!);
    const st = fs.statSync(file);
    if (st.isDirectory()) return { text: `${file} is a folder; use list_dir`, isError: true };
    const mime = IMAGE_TYPES[path.extname(file).toLowerCase()];
    if (mime) {
      if (st.size > MAX_IMAGE_BYTES) return { text: `Image is ${st.size} bytes, too large to view`, isError: true };
      return { text: `${file} (${st.size} bytes)`, images: [{ data: fs.readFileSync(file).toString("base64"), mimeType: mime }] };
    }
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(Math.min(st.size, MAX_READ_BYTES));
    try { fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
    if (buf.subarray(0, 8000).includes(0)) return { text: `${file} is a binary file (${st.size} bytes)` };
    const lines = decode(buf).split("\n");
    const offset = Math.max(1, Math.floor(Number(args.offset) || 1));
    const limit = Math.max(1, Math.floor(Number(args.limit) || 2000));
    const slice = lines.slice(offset - 1, offset - 1 + limit);
    const numbered = slice.map((line, i) => `${String(offset + i).padStart(5)}\t${line}`).join("\n");
    const more = offset - 1 + limit < lines.length ? `\n… ${lines.length - (offset - 1 + limit)} more lines` : "";
    return { text: clip(numbered + more + (st.size > MAX_READ_BYTES ? `\n[only the first ${MAX_READ_BYTES} bytes were read]` : "")) };
  },
};

// Exclusive sibling staging prevents partial edits and preserves POSIX permissions.
function replaceText(file: string, text: string) {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (stat) fs.accessSync(file, fs.constants.W_OK);
  const mode = stat ? stat.mode & 0o777 : 0o600;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.codeaw-${crypto.randomUUID()}.tmp`);
  const fd = fs.openSync(tmp, "wx", mode);
  try {
    try { fs.writeFileSync(fd, text); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } catch (err) { fs.rmSync(tmp, { force: true }); throw err; }
}

const writeFile: BuiltinTool = {
  name: "write_file",
  resources(args, resolve) {
    if (typeof args.content !== "string") throw new ToolFailure("content must be a string");
    return [resolve(str(args, "path")!, true)];
  },
  description: "Create or overwrite a file with the given content (folders are created).",
  parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
  kind: "edit",
  title: (a) => `Write ${a?.path ?? ""}`,
  locations: (a, ctx) => a?.path ? [{ path: resolvePath(String(a.path), ctx.cwd) }] : [],
  async run(args, ctx) {
    const file = ctx.filePath(str(args, "path")!, true);
    if (typeof args.content !== "string") throw new ToolFailure("content must be a string");
    const content = args.content;
    const oldText = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    replaceText(file, content);
    return { text: `${oldText === null ? "Created" : "Wrote"} ${file} (${Buffer.byteLength(content)} bytes)`, diff: { path: file, oldText, newText: content } };
  },
};

const editFile: BuiltinTool = {
  name: "edit_file",
  resources(args, resolve) {
    if (typeof args.new_string !== "string") throw new ToolFailure("new_string must be a string");
    str(args, "old_string");
    return [resolve(str(args, "path")!, true)];
  },
  description: "Replace exact text in a file. old_string must match exactly once unless replace_all is true.",
  parameters: {
    type: "object",
    properties: { path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" }, replace_all: { type: "boolean" } },
    required: ["path", "old_string", "new_string"],
  },
  kind: "edit",
  title: (a) => `Edit ${a?.path ?? ""}`,
  locations: (a, ctx) => a?.path ? [{ path: resolvePath(String(a.path), ctx.cwd) }] : [],
  async run(args, ctx) {
    const file = ctx.filePath(str(args, "path")!, true);
    const oldString = typeof args.old_string === "string" ? args.old_string : "";
    if (typeof args.new_string !== "string") throw new ToolFailure("new_string must be a string");
    const newString = args.new_string;
    if (!oldString) return { text: "old_string must not be empty; use write_file to create files", isError: true };
    const text = fs.readFileSync(file, "utf8");
    // Files with Windows line endings still match strings written with \n.
    const crlf = text.includes("\r\n") && !oldString.includes("\r\n");
    const find = crlf ? oldString.replace(/\n/g, "\r\n") : oldString;
    const replace = crlf ? newString.replace(/\n/g, "\r\n") : newString;
    const count = text.split(find).length - 1;
    if (count === 0) return { text: "old_string was not found in the file", isError: true };
    if (count > 1 && args.replace_all !== true) return { text: `old_string matches ${count} places; add context or set replace_all`, isError: true };
    const next = args.replace_all === true ? text.split(find).join(replace) : text.replace(find, () => replace);
    replaceText(file, next);
    return { text: `Edited ${file} (${count} replacement${count > 1 ? "s" : ""})`, diff: { path: file, oldText: text, newText: next } };
  },
};

const listDir: BuiltinTool = {
  name: "list_dir",
  description: "List a folder's entries with type, size and modification time.",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  kind: "read",
  title: (a) => `List ${a?.path ?? ""}`,
  async run(args, ctx) {
    const dir = ctx.filePath(str(args, "path")!);
    const entries = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => {
      try { ctx.filePath(path.join(dir, e.name)); return true; } catch { return false; }
    });
    const lines = entries.slice(0, 500).map((e) => {
      let info = "";
      try {
        const st = fs.statSync(path.join(dir, e.name));
        info = e.isDirectory() ? "" : ` ${st.size} B`;
        info += ` ${st.mtime.toISOString().slice(0, 16).replace("T", " ")}`;
      } catch { /* unreadable */ }
      return `${e.isDirectory() ? "[dir] " : ""}${e.name}${info}`;
    });
    return { text: `${dir}\n${lines.join("\n")}${entries.length > 500 ? `\n… ${entries.length - 500} more` : ""}` };
  },
};

function globToRegex(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/\\\\]*").replace(/\?/g, ".").replace(/\u0000/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

const searchFiles: BuiltinTool = {
  name: "search_files",
  description: "Find files under a folder by name (glob like *.pdf or a substring) and/or by content (regular expression). Skips node_modules, .git and build folders.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Folder to search (default: the chat's folder)" },
      name: { type: "string", description: "Glob or substring of the file name" },
      content: { type: "string", description: "Regular expression to search in text files" },
      limit: { type: "number", description: "Max results (default 100)" },
    },
  },
  kind: "search",
  title: (a) => `Search ${a?.name ?? ""} ${a?.content ?? ""}`.trim(),
  async run(args, ctx) {
    const root = ctx.filePath(args.path ? String(args.path) : ".");
    const name = typeof args.name === "string" && args.name ? args.name : undefined;
    const nameTest = name ? (/[*?]/.test(name) ? globToRegex(name) : undefined) : undefined;
    let pattern: RegExp | undefined;
    if (typeof args.content === "string" && args.content) {
      try { pattern = new RegExp(args.content, "i"); } catch (error) { return { text: `Invalid regular expression: ${(error as Error).message}`, isError: true }; }
    }
    if (!name && !pattern) return { text: "Give name and/or content", isError: true };
    const limit = Math.min(500, Math.max(1, Number(args.limit) || 100));
    const results: string[] = [];
    const deadline = Date.now() + 15_000;
    let scanned = 0;
    const walk = (dir: string, depth: number) => {
      if (results.length >= limit || Date.now() > deadline || depth > 25 || ctx.signal.aborted) return;
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (results.length >= limit || Date.now() > deadline) return;
        if (e.isSymbolicLink()) continue;
        let full: string;
        try { full = ctx.filePath(path.join(dir, e.name)); } catch { continue; }
        if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !e.name.startsWith("$")) walk(full, depth + 1); continue; }
        if (!e.isFile()) continue;
        scanned++;
        if (name && !(nameTest ? nameTest.test(e.name) : e.name.toLowerCase().includes(name.toLowerCase()))) continue;
        if (!pattern) { results.push(full); continue; }
        try {
          const st = fs.statSync(full);
          if (st.size > 2 * 1024 * 1024) continue;
          const buf = fs.readFileSync(full);
          if (buf.subarray(0, 4000).includes(0)) continue;
          const lines = decode(buf).split("\n");
          for (let i = 0; i < lines.length && results.length < limit; i++) {
            if (pattern.test(lines[i])) results.push(`${full}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
          }
        } catch { /* unreadable */ }
      }
    };
    walk(root, 0);
    const note = Date.now() > deadline ? "\n[stopped after 15 s; narrow the search]" : "";
    return { text: results.length ? results.join("\n") + note : `No matches in ${root} (${scanned} files checked)${note}` };
  },
};

// ───────────────────────────── web ─────────────────────────────

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n\n").trim();
}

export function searchWebTool(fetchImpl: typeof fetch = fetch): BuiltinTool {
  return {
    name: "search_web",
    description: "Search the web for current information and return top titles, URLs and snippets. Use fetch_url to inspect a promising result page.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
        limit: { type: "number", description: "Max results (default 6, max 12)" },
      },
      required: ["query"],
    },
    kind: "search",
    title: (a) => `Web search: ${String(a?.query ?? "").slice(0, 140)}`,
    async run(args, ctx) {
      const query = str(args, "query")!.trim();
      const limit = Math.min(12, Math.max(1, Math.floor(Number(args?.limit) || 6)));
      const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
      const res = await fetchImpl(url, {
        signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(20_000)]),
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
          Accept: "text/html,application/xhtml+xml",
        },
        redirect: "follow",
      });
      if (!res.ok) return { text: `Web search failed (HTTP ${res.status})`, isError: true };
      const html = (await res.text()).slice(0, 1_000_000);
      const results: Array<{ title: string; url: string; snippet: string }> = [];
      const linkRe = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
      const snippetRe = /<(?:a|div|span)[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/gi;
      const snippets: string[] = [];
      let sm: RegExpExecArray | null;
      while ((sm = snippetRe.exec(html)) !== null && snippets.length < limit * 2) {
        snippets.push(htmlToText(sm[1]));
      }
      let m: RegExpExecArray | null;
      let idx = 0;
      while ((m = linkRe.exec(html)) !== null && results.length < limit) {
        let href = m[1].replace(/&amp;/g, "&");
        const uddg = /[?&]uddg=([^&]+)/.exec(href);
        if (uddg) {
          try { href = decodeURIComponent(uddg[1]); } catch { /* keep raw */ }
        }
        if (!/^https?:\/\//i.test(href)) { idx++; continue; }
        const title = htmlToText(m[2]);
        const snippet = snippets[idx++] ?? "";
        if (title) results.push({ title, url: href, snippet });
      }
      if (!results.length) return { text: `No web results found for "${query}".` };
      return {
        text: results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ""}`).join("\n\n"),
      };
    },
  };
}

export function fetchUrlTool(fetchImpl: typeof fetch = fetch): BuiltinTool {
  return {
    name: "fetch_url",
    description: "Download a web page (as readable text) or an image from a URL.",
    parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
    kind: "fetch",
    title: (a) => `Fetch ${a?.url ?? ""}`,
    async run(args, ctx) {
      const url = str(args, "url")!;
      if (!/^https?:\/\//i.test(url)) return { text: "Only http and https URLs are supported", isError: true };
      const parsed = new URL(url);
      if (parsed.username || parsed.password) throw new ToolFailure("Credentials in URLs are not supported");
      const res = await fetchImpl(url, { signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)]), headers: { "User-Agent": "Mozilla/5.0 (codeaw companion)", Accept: "text/html,application/json,text/plain,image/*;q=0.9,*/*;q=0.5" }, redirect: "error" });
      const type = res.headers.get("content-type") ?? "";
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      if (res.body) {
        const reader = res.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value.byteLength;
            if (bytes > MAX_IMAGE_BYTES) {
              await reader.cancel();
              throw new ToolFailure("Response exceeds 8 MiB");
            }
            chunks.push(value);
          }
        } finally { reader.releaseLock(); }
      }
      const buf = Buffer.concat(chunks);
      // Keep provenance without persisting signed query strings in metadata.
      const source = { url: parsed.origin + parsed.pathname, fetchedAt: new Date().toISOString(), status: res.status, sha256: crypto.createHash("sha256").update(buf).digest("hex") };
      const label = `${source.url} · ${source.fetchedAt} · HTTP ${res.status}`;
      if (/^image\/(png|jpeg|gif|webp)/.test(type) && buf.length <= MAX_IMAGE_BYTES) {
        return { source, isError: !res.ok, text: `${label} (${buf.length} bytes)`, images: [{ data: buf.toString("base64"), mimeType: type.split(";")[0] }] };
      }
      const raw = buf.subarray(0, 3 * 1024 * 1024).toString("utf8");
      const text = /html/.test(type) ? htmlToText(raw) : raw;
      return { source, text: `${label} ${type}\n\n${clip(text, 40_000)}`, isError: !res.ok };
    },
  };
}

// ───────────────────────────── memory ─────────────────────────────

const memorySearch: BuiltinTool = {
  name: "memory_search",
  description: "Search your long-term memory and journal by keywords. With everyone: true, search what all agents (Claude Code, Codex, Hermes…) remember and their past conversations instead; agent narrows it to one.",
  parameters: { type: "object", properties: { query: { type: "string" }, limit: { type: "number" }, everyone: { type: "boolean" }, agent: { type: "string" } }, required: ["query"] },
  kind: "search",
  title: (a) => `Recall "${a?.query ?? ""}"`,
  async run(args, ctx) {
    if ((args.everyone === true || args.agent) && ctx.everyone) {
      return { text: await ctx.everyone("memory_search", { query: str(args, "query")!, limit: Math.min(30, Math.max(1, Math.floor(Number(args.limit)) || 8)), ...(str(args, "agent", false) ? { agent: str(args, "agent", false) } : {}) }) };
    }
    const hits = ctx.memory.search(str(args, "query")!, Math.min(30, Math.max(1, Number(args.limit) || 10)), ctx.scheduled ? "" : ctx.sessionId);
    if (!hits.length) return { text: "Nothing found." };
    return { text: hits.map((h) => `[${h.kind}] ${h.name} — ${h.description}\n  ${h.excerpt}`).join("\n") };
  },
};

const memoryRead: BuiltinTool = {
  name: "memory_read",
  description: "Read one memory in full by name, a day's journal with name journal/YYYY-MM-DD, or an id found with everyone: true (mem_…, nat:…, conv:…).",
  parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  kind: "read",
  title: (a) => `Recall ${a?.name ?? ""}`,
  async run(args, ctx) {
    const name = str(args, "name")!;
    if (/^(?:b_[0-9a-f]{32}\/)?(?:mem_|nat:|conv:|hand_)/.test(name) && ctx.everyone) return { text: await ctx.everyone("memory_read", { id: name }) };
    if (name.startsWith("journal/")) return { text: ctx.memory.journal(name.slice(8)) || "No journal for that day." };
    const m = ctx.memory.read(name, ctx.scheduled ? "" : ctx.sessionId, true);
    if (!m) return { text: `No memory named ${name}`, isError: true };
    return { text: `${m.entry.name} [${m.entry.type}${m.entry.when ? ` ${m.entry.when}` : ""}] ${m.entry.description}\nupdated ${m.entry.updated}\n\n${m.body}` };
  },
};

const memoryWrite: BuiltinTool = {
  name: "memory_write",
  description: "Record a long-term memory (one fact per memory; normally requires user approval). Types: user (who they are, preferences), feedback (how they want you to act), " +
    "project (ongoing work, goals), reference (where things are), event (dated: deadlines, exams, appointments — set `when`). Reuse an existing name to update it.",
  parameters: {
    type: "object",
    properties: {
      scope: { type: "string", enum: ["local_private", "session"], description: "For new facts only: session restricts recall to this chat. Default local_private." },
      name: { type: "string", description: "kebab-case id, e.g. exam-2026-12-20" },
      description: { type: "string", description: "One line used to decide relevance later" },
      type: { type: "string", enum: ["user", "feedback", "project", "reference", "event"] },
      body: { type: "string", description: "The fact, with why it matters" },
      when: { type: "string", description: "For events: YYYY-MM-DD or ISO date-time (local)" },
      confidence: { type: "string", enum: MEMORY_CONFIDENCE },
      topic: { type: "string", description: "Short topic for finding this later" },
      lastUsed: { type: "string", description: "Known most recent use, as an ISO date or timestamp" },
    },
    required: ["name", "description", "type", "body"],
  },
  kind: "edit",
  title: (a) => `Remember ${a?.name ?? ""}`,
  async run(args, ctx) {
    const scope = str(args, "scope", false);
    if (scope !== undefined && scope !== "session" && scope !== "local_private") throw new ToolFailure("Invalid memory scope");
    const confidence = str(args, "confidence", false);
    const level = MEMORY_CONFIDENCE.find(value => value === confidence);
    if (confidence && !level) throw new ToolFailure("Invalid memory confidence");
    const input = {
      scope, name: str(args, "name")!, description: str(args, "description")!, type: str(args, "type", false),
      body: str(args, "body")!, when: str(args, "when", false), topic: str(args, "topic", false),
      confidence: level, lastUsed: str(args, "lastUsed", false),
    } as const;
    if (ctx.autoApproveMemory && !ctx.scheduled) {
      ctx.memory.writeDirect({ ...input, source: ctx.sessionId }, { origin: "tool", source: ctx.sessionId, runId: ctx.runId });
      return { text: "Memory saved." };
    }
    const proposal = ctx.memory.propose({ op: "write", input }, ctx.sessionId, "tool", ctx.runId);
    ctx.onMemoryProposal?.({
      id: proposal.id, op: "write", name: input.name, description: input.description,
      memoryType: input.type, body: input.body, when: input.when,
    });
    return { text: "Memory suggestion pending user review (shown in chat and the Memory tab)." };
  },
};

const memoryDelete: BuiltinTool = {
  name: "memory_delete",
  description: "Propose deleting a memory that is wrong or no longer true.",
  parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  kind: "delete",
  title: (a) => `Forget ${a?.name ?? ""}`,
  async run(args, ctx) {
    const name = str(args, "name")!;
    const proposal = ctx.memory.propose({ op: "delete", name }, ctx.sessionId, "tool", ctx.runId);
    ctx.onMemoryProposal?.({ id: proposal.id, op: "delete", name });
    return { text: "Deletion suggestion shown in chat for review (also in the Memory tab)." };
  },
};

const memoryShare: BuiltinTool = {
  name: "memory_share",
  description: "Save a fact for all agents, not only yourself: a decision, solution, failed approach or preference. scope project needs a chat with a project folder; personal is about the user.",
  parameters: { type: "object", properties: { title: { type: "string" }, content: { type: "string" }, scope: { type: "string", enum: ["project", "personal", "shared"] },
    type: { type: "string", enum: ["preference", "decision", "solution", "failure", "environment", "progress", "howto", "fact", "event"] } }, required: ["title", "content", "scope"] },
  kind: "edit",
  title: (a) => `Share ${a?.title ?? ""}`,
  async run(args, ctx) {
    if (!ctx.everyone) throw new ToolFailure("Shared memory is not available here");
    return { text: await ctx.everyone("memory_write", { title: str(args, "title")!, content: str(args, "content")!, scope: str(args, "scope")!, ...(str(args, "type", false) ? { type: str(args, "type", false) } : {}) }) };
  },
};

const memoryHandoff: BuiltinTool = {
  name: "memory_handoff",
  description: "Get the state of another agent's work (goal, status, decisions, failed attempts, files, branch, next steps) by description or conversation id, e.g. to brief or continue it.",
  parameters: { type: "object", properties: { query: { type: "string" }, agent: { type: "string" }, id: { type: "string" } } },
  kind: "read",
  title: (a) => `Handoff ${a?.query ?? a?.id ?? ""}`,
  async run(args, ctx) {
    if (!ctx.everyone) throw new ToolFailure("Shared memory is not available here");
    return { text: await ctx.everyone("memory_handoff", Object.fromEntries(["query", "agent", "id"].map(k => [k, str(args, k, false)]).filter(([, v]) => v))) };
  },
};

const profileUpdate: BuiltinTool = {
  name: "profile_update",
  description: "Propose rewriting the user's core profile: the short, always-loaded summary of who they are (name, school/work, language, timezone, key preferences). Keep it under 40 lines.",
  parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  kind: "edit",
  title: () => "Update profile",
  async run(args, ctx) {
    const text = str(args, "text")!;
    const proposal = ctx.memory.propose({ op: "profile", text }, ctx.sessionId, "tool", ctx.runId);
    ctx.onMemoryProposal?.({ id: proposal.id, op: "profile", name: "核心檔案", body: text });
    return { text: "Profile suggestion shown in chat for review (also in the Memory tab)." };
  },
};

// ───────────────────────────── schedules ─────────────────────────────

function describeSchedule(s: { id: string; label: string; kind: string; at?: string; time?: string; days?: number[]; everyMinutes?: number; from?: string; to?: string; cron?: string; enabled: boolean; nextRun?: string; silentAllowed: boolean; builtin?: string }): string {
  const when = s.kind === "once" ? `once at ${s.at}` : s.kind === "daily" ? `daily ${s.time}` : s.kind === "weekly" ? `weekly ${s.days?.join(",")} ${s.time}` :
    s.kind === "interval" ? `every ${s.everyMinutes} min${s.from ? ` ${s.from}-${s.to}` : ""}` : `cron ${s.cron}`;
  return `${s.id}: ${s.label} — ${when}${s.enabled ? "" : " (off)"}${s.nextRun ? `, next ${s.nextRun}` : ""}${s.silentAllowed ? ", may stay silent" : ""}${s.builtin ? ` [built-in ${s.builtin}]` : ""}`;
}

const scheduleCreate: BuiltinTool = {
  name: "schedule_create",
  description: "Propose a wake-up for user approval: a reminder for the user, a follow-up check (e.g. on a delegated coding chat), or a routine. " +
    "When it fires you get `prompt` as a message from the system and answer in this chat; the user is notified. " +
    "kind: once (at = ISO date-time with offset, or inMinutes), daily (time HH:MM), weekly (time + days 0=Sun…6), interval (everyMinutes, optional from/to HH:MM window), cron (5 fields). " +
    "Times are the PC's local time. Set silent:true for routine checks where you may decide there is nothing worth saying.",
  parameters: {
    type: "object",
    properties: {
      label: { type: "string", description: "Short label the user sees, e.g. 喝水提醒" },
      prompt: { type: "string", description: "What you should do when it fires, with enough context" },
      kind: { type: "string", enum: ["once", "daily", "weekly", "interval", "cron"] },
      at: { type: "string" },
      inMinutes: { type: "number" },
      time: { type: "string" },
      days: { type: "array", items: { type: "number" } },
      everyMinutes: { type: "number" },
      from: { type: "string" },
      to: { type: "string" },
      cron: { type: "string" },
      silent: { type: "boolean" },
    },
    required: ["label", "prompt", "kind"],
  },
  kind: "other",
  title: (a) => `Schedule ${a?.label ?? ""}`,
  async run(args, ctx) {
    if (!ctx.scheduler) return { text: "Schedules are not available", isError: true };
    const input: ScheduleInput = { ...args, silentAllowed: args.silent === true, sessionId: ctx.homeSessionId && ctx.sessionId === ctx.homeSessionId ? undefined : ctx.sessionId };
    const s = ctx.scheduler.upsert(input, "companion");
    if (s.reviewId) {
      const whenText = s.kind === "once" ? `一次 ${s.at}` : s.kind === "daily" ? `每天 ${s.time}` : s.kind === "weekly" ? `每週 ${s.days?.join(",")} ${s.time}` :
        s.kind === "interval" ? `每 ${s.everyMinutes} 分鐘` : `cron ${s.cron}`;
      ctx.onScheduleDraft?.({ id: s.id, reviewId: s.reviewId, label: s.label, whenText, prompt: s.prompt, silentAllowed: s.silentAllowed });
    }
    return { text: `Draft created and shown in chat for approval (also in the Schedules tab). ${describeSchedule(s)}` };
  },
};

const scheduleList: BuiltinTool = {
  name: "schedule_list",
  description: "List your schedules and reminders.",
  parameters: { type: "object", properties: {} },
  kind: "read",
  title: () => "List schedules",
  async run(_args, ctx) {
    if (!ctx.scheduler) return { text: "Schedules are not available", isError: true };
    const list = ctx.scheduler.list();
    return { text: list.length ? list.map(describeSchedule).join("\n") : "No schedules." };
  },
};

const scheduleCancel: BuiltinTool = {
  name: "schedule_cancel",
  description: "Delete a schedule by id (built-in briefing and check-ins can only be turned off in the app's companion settings).",
  parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  kind: "delete",
  title: (a) => `Cancel schedule ${a?.id ?? ""}`,
  async run(args, ctx) {
    if (!ctx.scheduler) return { text: "Schedules are not available", isError: true };
    const id = str(args, "id")!;
    if (ctx.scheduler.get(id)?.builtin) return { text: "That is a built-in routine; the user can turn it off in the app.", isError: true };
    return ctx.scheduler.remove(id) ? { text: "Cancelled." } : { text: "No such schedule.", isError: true };
  },
};

const now: BuiltinTool = {
  name: "now",
  description: "The PC's current local date, time, weekday and time zone.",
  parameters: { type: "object", properties: {} },
  kind: "read",
  title: () => "查看時間",
  async run() {
    return { text: localNow() };
  },
};

export function localNow(d = new Date()): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const offset = -d.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const hh = String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0"), mm = String(Math.abs(offset) % 60).padStart(2, "0");
  const local = new Date(d.getTime() + offset * 60_000).toISOString().slice(0, 19);
  const weekday = d.toLocaleDateString("en-US", { weekday: "long" });
  return `${local}${sign}${hh}:${mm} (${weekday}, ${zone})`;
}

export interface ToolGroupOptions {
  scripts?: boolean;
  creative?: boolean;
  web?: boolean;
  orchestrator?: boolean;
}

export function builtinTools(
  fetchImpl: typeof fetch = fetch,
  orchestratorMode = false,
  channelMode = false,
  groups: ToolGroupOptions = {},
): BuiltinTool[] {
  const scriptsOn = groups.scripts !== false;
  const creativeOn = groups.creative !== false;
  const webOn = groups.web !== false;
  const orchOn = orchestratorMode && groups.orchestrator !== false;
  return [
    shell, shellStatus, shellKill,
    ...(scriptsOn ? scriptTools() : []),
    readFile, writeFile, editFile,
    ...(scriptsOn ? nativeFiles : nativeFiles.filter(t => t.name !== "data_script")),
    listDir, searchFiles, imageTool,
    ...(webOn ? [searchWebTool(fetchImpl), fetchUrlTool(fetchImpl)] : []),
    memorySearch, memoryRead, memoryWrite, memoryDelete, memoryShare, memoryHandoff, profileUpdate, personaTool,
    scheduleCreate, scheduleList, scheduleCancel, now,
    ...skillTools,
    ...(creativeOn ? artTools : []),
    ...(orchOn ? orchestratorTools : []),
    ...(channelMode ? [channelSendTool] : []),
  ];
}

/** Stops every background shell job (bridge shutdown). */
export function stopAllJobs(): void {
  for (const job of jobs.values()) killTree(job.child);
  jobs.clear();
}

export { ToolFailure };
