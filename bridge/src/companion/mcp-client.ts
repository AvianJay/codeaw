import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import spawn from "cross-spawn";
import { desktopEnvironment } from "../util/environment.js";
import { logger } from "../util/log.js";
import { sse } from "./llm.js";

const log = logger("companion-mcp");
const PROTOCOL_VERSION = "2025-06-18";
const CLIENT_INFO = { name: "codeaw-companion", version: "1" };

/** How to reach one MCP server, normalized from ACP, Claude Code and bridge config shapes. */
export interface McpServerDef {
  name: string;
  type: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  /** Where the definition came from, shown in tool listings. */
  source: "chat" | "claude" | "config";
}

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; title?: string };
}

export type McpContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface McpCallResult { content: McpContent[]; isError: boolean }

class McpRpcError extends Error {
  constructor(message: string, readonly code?: number) { super(message); }
}

interface Pending { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }

/** One connected server. Stdio children are killed with their process tree on close. */
export class McpConnection {
  private child?: ChildProcess;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private sessionId?: string;
  private started?: Promise<void>;
  private closed = false;
  private stderr = "";
  tools: McpToolInfo[] = [];
  instructions?: string;

  constructor(readonly def: McpServerDef, private readonly fetchImpl: typeof fetch = fetch, private readonly startTimeoutMs = 180_000) {}

  get alive(): boolean {
    if (this.closed) return false;
    if (this.def.type === "stdio") return !!this.child && this.child.exitCode === null && this.child.signalCode === null;
    return true;
  }

  start(): Promise<void> {
    this.started ??= this.initialize().catch((error) => {
      this.started = undefined;
      void this.close();
      this.closed = false;
      throw error;
    });
    return this.started;
  }

  private async initialize(): Promise<void> {
    if (this.def.type === "stdio") this.spawnChild();
    const init = await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { roots: { listChanged: false } },
      clientInfo: CLIENT_INFO,
    }, this.startTimeoutMs);
    this.instructions = typeof init?.instructions === "string" ? init.instructions.slice(0, 4000) : undefined;
    await this.notify("notifications/initialized", {});
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const listed = await this.request("tools/list", cursor ? { cursor } : {}, 60_000);
      for (const tool of Array.isArray(listed?.tools) ? listed.tools : []) {
        if (tool && typeof tool.name === "string") tools.push(tool);
      }
      cursor = typeof listed?.nextCursor === "string" && listed.nextCursor ? listed.nextCursor : undefined;
      if (!cursor) break;
    }
    this.tools = tools;
  }

  private spawnChild(): void {
    if (!this.def.command) throw new Error(`MCP server ${this.def.name} has no command`);
    const env = { ...desktopEnvironment(), ...(this.def.env ?? {}) };
    const child = spawn(this.def.command, this.def.args ?? [], {
      cwd: this.def.cwd && fs.existsSync(this.def.cwd) ? this.def.cwd : os.homedir(),
      env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32",
    });
    this.child = child;
    child.stderr?.on("data", (chunk: Buffer) => { this.stderr = (this.stderr + chunk.toString("utf8")).slice(-4000); });
    const lines = createInterface({ input: child.stdout! });
    lines.on("line", (line) => {
      if (!line.trim()) return;
      let message: any;
      try { message = JSON.parse(line); } catch { return; }
      void this.receive(message);
    });
    const fail = (why: string) => {
      const error = new Error(`MCP server ${this.def.name} ${why}${this.stderr ? `: ${this.stderr.trim().slice(-600)}` : ""}`);
      for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(error); this.pending.delete(id); }
    };
    child.once("error", (error) => fail(`could not start (${error.message})`));
    child.once("exit", (code, signal) => { lines.close(); fail(`exited (${code ?? signal ?? "unknown"})`); });
    child.stdin?.on("error", () => undefined);
  }

  private async receive(message: any): Promise<void> {
    if (message && typeof message.id === "number" && ("result" in message || "error" in message) && !message.method) {
      const p = this.pending.get(message.id);
      if (!p) return;
      this.pending.delete(message.id);
      clearTimeout(p.timer);
      if (message.error) p.reject(new McpRpcError(String(message.error.message ?? "MCP error"), message.error.code));
      else p.resolve(message.result);
      return;
    }
    // Requests from the server: answer the harmless ones, refuse the rest.
    if (message && typeof message.method === "string" && (typeof message.id === "number" || typeof message.id === "string")) {
      let reply: any;
      if (message.method === "ping") reply = { jsonrpc: "2.0", id: message.id, result: {} };
      else if (message.method === "roots/list") reply = { jsonrpc: "2.0", id: message.id, result: { roots: [] } };
      else reply = { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Not supported by this client" } };
      await this.write(reply).catch(() => undefined);
    }
  }

  private async write(message: unknown): Promise<any> {
    if (this.def.type === "stdio") {
      const stdin = this.child?.stdin;
      if (!stdin || stdin.destroyed) throw new Error(`MCP server ${this.def.name} is not running`);
      await new Promise<void>((resolve, reject) => stdin.write(JSON.stringify(message) + "\n", (e) => e ? reject(e) : resolve()));
      return undefined;
    }
    return this.post(message);
  }

  /** Streamable HTTP: one POST per message; the answer is JSON or an SSE stream. */
  private async post(message: any): Promise<any> {
    if (!this.def.url) throw new Error(`MCP server ${this.def.name} has no url`);
    const headers: Record<string, string> = {
      "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION, ...(this.def.headers ?? {}),
      ...(this.sessionId ? { "Mcp-Session-Id": this.sessionId } : {}),
    };
    const res = await this.fetchImpl(this.def.url, { method: "POST", headers, body: JSON.stringify(message) });
    const session = res.headers.get("mcp-session-id");
    if (session) this.sessionId = session;
    if (res.status === 202 || res.status === 204) return undefined;
    if (!res.ok) throw new McpRpcError(`MCP server ${this.def.name} answered HTTP ${res.status}`);
    const type = res.headers.get("content-type") ?? "";
    if (type.includes("text/event-stream") && res.body) {
      for await (const event of sse(res.body)) {
        let data: any;
        try { data = JSON.parse(event.data); } catch { continue; }
        for (const item of Array.isArray(data) ? data : [data]) {
          if (item?.id === message.id && ("result" in item || "error" in item)) return item;
          if (item?.method) await this.receive(item);
        }
      }
      return undefined;
    }
    const text = await res.text();
    if (!text.trim()) return undefined;
    const data = JSON.parse(text);
    return Array.isArray(data) ? data.find((item) => item?.id === message.id) : data;
  }

  async request(method: string, params: unknown, timeoutMs = 600_000): Promise<any> {
    const id = this.nextId++;
    const message = { jsonrpc: "2.0", id, method, params };
    if (this.def.type === "http") {
      const timer = new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`MCP ${method} timed out`)), timeoutMs).unref());
      const answer = await Promise.race([this.post(message), timer]);
      if (!answer) throw new McpRpcError(`MCP server ${this.def.name} sent no answer to ${method}`);
      if (answer.error) throw new McpRpcError(String(answer.error.message ?? "MCP error"), answer.error.code);
      return answer.result;
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP ${this.def.name} ${method} timed out after ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      this.write(message).catch((error) => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  private async notify(method: string, params: unknown): Promise<void> {
    await this.write({ jsonrpc: "2.0", method, params }).catch(() => undefined);
  }

  async call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult> {
    await this.start();
    const run = this.request("tools/call", { name, arguments: args });
    const result: any = signal
      ? await Promise.race([run, new Promise<never>((_, reject) => {
        if (signal.aborted) reject(new Error("Cancelled"));
        signal.addEventListener("abort", () => reject(new Error("Cancelled")), { once: true });
      })])
      : await run;
    return normalizeResult(result);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error("MCP connection closed")); this.pending.delete(id); }
    const child = this.child;
    this.child = undefined;
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    child.stdin?.end();
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
    else {
      try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
    }
  }
}

export function normalizeResult(result: any): McpCallResult {
  const content: McpContent[] = [];
  for (const item of Array.isArray(result?.content) ? result.content : []) {
    if (item?.type === "text" && typeof item.text === "string") content.push({ type: "text", text: item.text });
    else if (item?.type === "image" && typeof item.data === "string") content.push({ type: "image", data: item.data, mimeType: item.mimeType || "image/png" });
    else if (item?.type === "resource" && item.resource) {
      const r = item.resource;
      if (typeof r.text === "string") content.push({ type: "text", text: `${r.uri ?? "resource"}\n${r.text}` });
      else if (typeof r.blob === "string" && /^image\//.test(r.mimeType ?? "")) content.push({ type: "image", data: r.blob, mimeType: r.mimeType });
      else content.push({ type: "text", text: `[resource ${r.uri ?? ""} ${r.mimeType ?? ""}]` });
    } else if (item?.type === "resource_link") content.push({ type: "text", text: `[${item.name ?? "link"}] ${item.uri ?? ""}` });
    else if (item?.type === "audio") content.push({ type: "text", text: "[audio omitted]" });
  }
  if (!content.length && result?.structuredContent !== undefined) content.push({ type: "text", text: JSON.stringify(result.structuredContent) });
  return { content, isError: result?.isError === true };
}

/** A model-safe function name for a server's tool, at most 64 characters. */
export function qualifiedToolName(server: string, tool: string): string {
  const clean = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "_");
  const name = `mcp__${clean(server)}__${clean(tool)}`;
  if (name.length <= 64) return name;
  const hash = crypto.createHash("sha256").update(name).digest("hex").slice(0, 8);
  return `${name.slice(0, 55)}_${hash}`;
}

/** Turns ACP `mcpServers` (from session/new) into definitions. */
export function fromAcpServers(servers: unknown): McpServerDef[] {
  const out: McpServerDef[] = [];
  for (const s of Array.isArray(servers) ? servers : []) {
    if (!s || typeof s.name !== "string") continue;
    if (s.type === "http" && typeof s.url === "string") {
      const headers: Record<string, string> = {};
      for (const h of Array.isArray(s.headers) ? s.headers : []) if (h && typeof h.name === "string") headers[h.name] = String(h.value ?? "");
      out.push({ name: s.name, type: "http", url: s.url, headers, source: "chat" });
    } else if (typeof s.command === "string") {
      const env: Record<string, string> = {};
      for (const e of Array.isArray(s.env) ? s.env : []) if (e && typeof e.name === "string") env[e.name] = String(e.value ?? "");
      out.push({ name: s.name, type: "stdio", command: s.command, args: Array.isArray(s.args) ? s.args.map(String) : [], env, source: "chat" });
    }
  }
  return out;
}

function fromClaudeShape(name: string, spec: any, source: McpServerDef["source"]): McpServerDef | undefined {
  if (!spec || typeof spec !== "object") return undefined;
  const type = spec.type === "http" || spec.type === "streamable-http" || (spec.url && !spec.command) ? "http" : spec.type === "sse" ? undefined : "stdio";
  if (type === "http" && typeof spec.url === "string") {
    const headers = spec.headers && typeof spec.headers === "object" && !Array.isArray(spec.headers) ? Object.fromEntries(Object.entries(spec.headers).map(([k, v]) => [k, String(v)])) : {};
    return { name, type, url: spec.url, headers, source };
  }
  if (type === "stdio" && typeof spec.command === "string" && spec.command) {
    const env = spec.env && typeof spec.env === "object" ? Object.fromEntries(Object.entries(spec.env).map(([k, v]) => [k, String(v)])) : {};
    return { name, type, command: spec.command, args: Array.isArray(spec.args) ? spec.args.map(String) : [], env, cwd: typeof spec.cwd === "string" ? spec.cwd : undefined, source };
  }
  return undefined;
}

/** Bridge config `companion.mcpServers`. */
export function fromConfigServers(servers: Record<string, any>): McpServerDef[] {
  return Object.entries(servers).flatMap(([name, spec]) => {
    const def = fromClaudeShape(name, spec, "config");
    return def ? [def] : [];
  });
}

function normalizedPath(p: string): string {
  return path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** Claude Code's user-level servers plus those of the project matching `cwd`, from ~/.claude.json. */
export function claudeMcpServers(cwd?: string, file = path.join(process.env.CLAUDE_CONFIG_DIR ?? os.homedir(), ".claude.json")): McpServerDef[] {
  let data: any;
  try { data = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return []; }
  const out = new Map<string, McpServerDef>();
  for (const [name, spec] of Object.entries(data?.mcpServers ?? {})) {
    const def = fromClaudeShape(name, spec, "claude");
    if (def) out.set(name, def);
  }
  if (cwd && data?.projects && typeof data.projects === "object") {
    const want = normalizedPath(cwd);
    for (const [project, value] of Object.entries<any>(data.projects)) {
      if (normalizedPath(project) !== want) continue;
      for (const [name, spec] of Object.entries(value?.mcpServers ?? {})) {
        const def = fromClaudeShape(name, spec, "claude");
        if (def) out.set(name, def);
      }
    }
  }
  return [...out.values()];
}

/**
 * Connections shared by all companion chats, keyed by name and definition. A chat's own
 * servers (the bridge's codeaw server with that chat's token) are kept per chat.
 */
export class McpHub {
  private readonly connections = new Map<string, McpConnection>();

  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  private key(def: McpServerDef): string {
    return crypto.createHash("sha256").update(JSON.stringify([def.source, def.name, def.type, def.cwd, def.command, def.args, def.env, def.url, def.headers])).digest("hex");
  }

  connection(def: McpServerDef): McpConnection {
    const key = this.key(def);
    let conn = this.connections.get(key);
    if (!conn || !conn.alive) {
      if (conn) void conn.close();
      conn = new McpConnection(def, this.fetchImpl);
      this.connections.set(key, conn);
    }
    return conn;
  }

  /** Starts every server; a server that fails is reported and left out. */
  async connect(defs: McpServerDef[]): Promise<{ connections: McpConnection[]; errors: string[] }> {
    const errors: string[] = [];
    const settled = await Promise.all(defs.map(async (def) => {
      const conn = this.connection(def);
      try {
        await conn.start();
        return conn;
      } catch (error) {
        const message = `${def.name}: ${(error as Error).message}`.slice(0, 600);
        log.warn(`MCP ${message}`);
        errors.push(message);
        return undefined;
      }
    }));
    return { connections: settled.filter((c): c is McpConnection => !!c), errors };
  }

  async closeAll(): Promise<void> {
    const all = [...this.connections.values()];
    this.connections.clear();
    await Promise.all(all.map((c) => c.close()));
  }
}
