import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, type ChildProcess } from "node:child_process";
import spawn from "cross-spawn";
import type * as acp from "@agentclientprotocol/sdk";
import { desktopEnvironment } from "../util/environment.js";
import type { MemoryStore } from "./memory.js";
import type { Scheduler, ScheduleInput } from "./scheduler.js";

export interface ToolImage { data: string; mimeType: string }

export interface ToolOutput {
  text: string;
  images?: ToolImage[];
  diff?: { path: string; oldText: string | null; newText: string };
  /** Shell output shown as a terminal-like block in the app. */
  terminal?: string;
  isError?: boolean;
}

export interface ToolContext {
  cwd: string;
  sessionId: string;
  signal: AbortSignal;
  memory: MemoryStore;
  scheduler?: Scheduler;
  /** The companion's home chat, where schedules run by default. */
  homeSessionId?: string;
  /** Reports output while a long tool runs. */
  progress?(text: string): void;
}

export interface BuiltinTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  kind: acp.ToolKind;
  /** Needs approval in `ask` mode. */
  risky: boolean;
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

interface Job { id: string; command: string; child: ChildProcess; output: string; exitCode?: number | null; started: number; ended?: number }
const jobs = new Map<string, Job>();

function shellInvocation(command: string): { file: string; args: string[] } {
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

function startShell(command: string, cwd: string): Job {
  const { file, args } = shellInvocation(command);
  const child = spawn(file, args, { cwd: fs.existsSync(cwd) ? cwd : os.homedir(), env: desktopEnvironment(), windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
  const job: Job = { id: "j_" + crypto.randomBytes(4).toString("hex"), command, child, output: "", started: Date.now() };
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
  return `[${job.id}] ${state}\n${clip(job.output.trim() || "(no output yet)")}`;
}

const shell: BuiltinTool = {
  name: "shell",
  description: "Run a command on the user's PC (Windows PowerShell on Windows, bash elsewhere) and return its output. Full access to the PC. " +
    "Use background:true for servers, watchers and anything longer than the timeout, then check with shell_status. Avoid interactive commands.",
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
  risky: true,
  title: (a) => String(a?.command ?? "shell").slice(0, 200),
  async run(args, ctx) {
    const command = str(args, "command")!;
    const cwd = args.cwd ? resolvePath(String(args.cwd), ctx.cwd) : ctx.cwd;
    const job = startShell(command, cwd);
    jobs.set(job.id, job);
    if (args.background === true) {
      await new Promise((r) => setTimeout(r, 1500));
      return { text: `Started in the background.\n${jobSummary(job)}`, terminal: job.output };
    }
    const timeout = Math.min(1800, Math.max(1, Number(args.timeoutSeconds) || 120)) * 1000;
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
      return { text: `Still running after ${timeout / 1000} s; it continues as background job ${job.id} (use shell_status / shell_kill).\n${clip(job.output)}`, terminal: job.output };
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
  risky: false,
  title: (a) => `shell_status ${a?.id ?? ""}`.trim(),
  async run(args) {
    if (args?.id) {
      const job = jobs.get(String(args.id));
      if (!job) return { text: `No job ${args.id}`, isError: true };
      return { text: jobSummary(job) };
    }
    if (!jobs.size) return { text: "No background jobs." };
    return { text: [...jobs.values()].map((j) => `${j.id}: ${j.command.slice(0, 120)} — ${j.ended ? `exit ${j.exitCode}` : "running"}`).join("\n") };
  },
};

const shellKill: BuiltinTool = {
  name: "shell_kill",
  description: "Stop a background shell job and its child processes.",
  parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  kind: "execute",
  risky: true,
  title: (a) => `shell_kill ${a?.id ?? ""}`,
  async run(args) {
    const job = jobs.get(str(args, "id")!);
    if (!job) return { text: `No job ${args.id}`, isError: true };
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
  risky: false,
  title: (a) => `Read ${a?.path ?? ""}`,
  locations: (a, ctx) => a?.path ? [{ path: resolvePath(String(a.path), ctx.cwd) }] : [],
  async run(args, ctx) {
    const file = resolvePath(str(args, "path")!, ctx.cwd);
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

const writeFile: BuiltinTool = {
  name: "write_file",
  description: "Create or overwrite a file with the given content (folders are created).",
  parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
  kind: "edit",
  risky: true,
  title: (a) => `Write ${a?.path ?? ""}`,
  locations: (a, ctx) => a?.path ? [{ path: resolvePath(String(a.path), ctx.cwd) }] : [],
  async run(args, ctx) {
    const file = resolvePath(str(args, "path")!, ctx.cwd);
    const content = typeof args.content === "string" ? args.content : "";
    let oldText: string | null = null;
    try { oldText = fs.readFileSync(file, "utf8"); } catch { /* new file */ }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return { text: `${oldText === null ? "Created" : "Wrote"} ${file} (${Buffer.byteLength(content)} bytes)`, diff: { path: file, oldText, newText: content } };
  },
};

const editFile: BuiltinTool = {
  name: "edit_file",
  description: "Replace exact text in a file. old_string must match exactly once unless replace_all is true.",
  parameters: {
    type: "object",
    properties: { path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" }, replace_all: { type: "boolean" } },
    required: ["path", "old_string", "new_string"],
  },
  kind: "edit",
  risky: true,
  title: (a) => `Edit ${a?.path ?? ""}`,
  locations: (a, ctx) => a?.path ? [{ path: resolvePath(String(a.path), ctx.cwd) }] : [],
  async run(args, ctx) {
    const file = resolvePath(str(args, "path")!, ctx.cwd);
    const oldString = typeof args.old_string === "string" ? args.old_string : "";
    const newString = typeof args.new_string === "string" ? args.new_string : "";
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
    fs.writeFileSync(file, next);
    return { text: `Edited ${file} (${count} replacement${count > 1 ? "s" : ""})`, diff: { path: file, oldText: text, newText: next } };
  },
};

const listDir: BuiltinTool = {
  name: "list_dir",
  description: "List a folder's entries with type, size and modification time.",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  kind: "read",
  risky: false,
  title: (a) => `List ${a?.path ?? ""}`,
  async run(args, ctx) {
    const dir = resolvePath(str(args, "path")!, ctx.cwd);
    const entries = fs.readdirSync(dir, { withFileTypes: true });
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
  risky: false,
  title: (a) => `Search ${a?.name ?? ""} ${a?.content ?? ""}`.trim(),
  async run(args, ctx) {
    const root = args.path ? resolvePath(String(args.path), ctx.cwd) : ctx.cwd;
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
        const full = path.join(dir, e.name);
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

export function fetchUrlTool(fetchImpl: typeof fetch = fetch): BuiltinTool {
  return {
    name: "fetch_url",
    description: "Download a web page (as readable text) or an image from a URL.",
    parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
    kind: "fetch",
    risky: false,
    title: (a) => `Fetch ${a?.url ?? ""}`,
    async run(args, ctx) {
      const url = str(args, "url")!;
      if (!/^https?:\/\//i.test(url)) return { text: "Only http and https URLs are supported", isError: true };
      const res = await fetchImpl(url, { signal: ctx.signal, headers: { "User-Agent": "Mozilla/5.0 (codeaw companion)", Accept: "text/html,application/json,text/plain,image/*;q=0.9,*/*;q=0.5" }, redirect: "follow" });
      const type = res.headers.get("content-type") ?? "";
      const buf = Buffer.from(await res.arrayBuffer());
      if (/^image\/(png|jpeg|gif|webp)/.test(type) && buf.length <= MAX_IMAGE_BYTES) {
        return { text: `${url} (HTTP ${res.status}, ${buf.length} bytes)`, images: [{ data: buf.toString("base64"), mimeType: type.split(";")[0] }] };
      }
      const raw = buf.subarray(0, 3 * 1024 * 1024).toString("utf8");
      const text = /html/.test(type) ? htmlToText(raw) : raw;
      return { text: `HTTP ${res.status} ${type}\n\n${clip(text, 40_000)}`, isError: !res.ok };
    },
  };
}

// ───────────────────────────── memory ─────────────────────────────

const memorySearch: BuiltinTool = {
  name: "memory_search",
  description: "Search your long-term memory and daily journal (past conversations) by keywords.",
  parameters: { type: "object", properties: { query: { type: "string" }, limit: { type: "number" } }, required: ["query"] },
  kind: "search",
  risky: false,
  title: (a) => `Recall "${a?.query ?? ""}"`,
  async run(args, ctx) {
    const hits = ctx.memory.search(str(args, "query")!, Math.min(30, Number(args.limit) || 10));
    if (!hits.length) return { text: "Nothing found." };
    return { text: hits.map((h) => `[${h.kind}] ${h.name} — ${h.description}\n  ${h.excerpt}`).join("\n") };
  },
};

const memoryRead: BuiltinTool = {
  name: "memory_read",
  description: "Read one memory in full by name, or a day's journal with name journal/YYYY-MM-DD.",
  parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  kind: "read",
  risky: false,
  title: (a) => `Recall ${a?.name ?? ""}`,
  async run(args, ctx) {
    const name = str(args, "name")!;
    if (name.startsWith("journal/")) return { text: ctx.memory.journal(name.slice(8)) || "No journal for that day." };
    const m = ctx.memory.read(name);
    if (!m) return { text: `No memory named ${name}`, isError: true };
    return { text: `${m.entry.name} [${m.entry.type}${m.entry.when ? ` ${m.entry.when}` : ""}] ${m.entry.description}\nupdated ${m.entry.updated}\n\n${m.body}` };
  },
};

const memoryWrite: BuiltinTool = {
  name: "memory_write",
  description: "Save or update a long-term memory (one fact per memory). Types: user (who they are, preferences), feedback (how they want you to act), " +
    "project (ongoing work, goals), reference (where things are), event (dated: deadlines, exams, appointments — set `when`). Reuse an existing name to update it.",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: "kebab-case id, e.g. exam-2026-12-20" },
      description: { type: "string", description: "One line used to decide relevance later" },
      type: { type: "string", enum: ["user", "feedback", "project", "reference", "event"] },
      body: { type: "string", description: "The fact, with why it matters" },
      when: { type: "string", description: "For events: YYYY-MM-DD or ISO date-time (local)" },
    },
    required: ["name", "description", "type", "body"],
  },
  kind: "edit",
  risky: false,
  title: (a) => `Remember ${a?.name ?? ""}`,
  async run(args, ctx) {
    const entry = ctx.memory.write({ name: str(args, "name")!, description: str(args, "description")!, type: str(args, "type", false), body: str(args, "body")!, when: str(args, "when", false), source: ctx.sessionId });
    return { text: `Saved memory ${entry.name}.` };
  },
};

const memoryDelete: BuiltinTool = {
  name: "memory_delete",
  description: "Delete a memory that is wrong or no longer true.",
  parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  kind: "delete",
  risky: false,
  title: (a) => `Forget ${a?.name ?? ""}`,
  async run(args, ctx) {
    return ctx.memory.delete(str(args, "name")!) ? { text: "Deleted." } : { text: "No such memory.", isError: true };
  },
};

const profileUpdate: BuiltinTool = {
  name: "profile_update",
  description: "Rewrite the user's core profile: the short, always-loaded summary of who they are (name, school/work, language, timezone, key preferences). Keep it under 40 lines.",
  parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  kind: "edit",
  risky: false,
  title: () => "Update profile",
  async run(args, ctx) {
    ctx.memory.setProfile(str(args, "text")!);
    return { text: "Profile updated." };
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
  description: "Wake yourself up later: a reminder for the user, a follow-up check (e.g. on a delegated coding chat), or a routine. " +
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
  risky: false,
  title: (a) => `Schedule ${a?.label ?? ""}`,
  async run(args, ctx) {
    if (!ctx.scheduler) return { text: "Schedules are not available", isError: true };
    const input: ScheduleInput = { ...args, silentAllowed: args.silent === true, sessionId: ctx.homeSessionId && ctx.sessionId === ctx.homeSessionId ? undefined : ctx.sessionId };
    const s = ctx.scheduler.upsert(input, "companion");
    return { text: `Scheduled. ${describeSchedule(s)}` };
  },
};

const scheduleList: BuiltinTool = {
  name: "schedule_list",
  description: "List your schedules and reminders.",
  parameters: { type: "object", properties: {} },
  kind: "read",
  risky: false,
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
  risky: false,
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
  kind: "other",
  risky: false,
  title: () => "Check the time",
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

export function builtinTools(fetchImpl: typeof fetch = fetch): BuiltinTool[] {
  return [shell, shellStatus, shellKill, readFile, writeFile, editFile, listDir, searchFiles, fetchUrlTool(fetchImpl),
    memorySearch, memoryRead, memoryWrite, memoryDelete, profileUpdate, scheduleCreate, scheduleList, scheduleCancel, now];
}

/** Stops every background shell job (bridge shutdown). */
export function stopAllJobs(): void {
  for (const job of jobs.values()) killTree(job.child);
  jobs.clear();
}

export { ToolFailure };
