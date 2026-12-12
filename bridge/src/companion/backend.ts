import crypto from "node:crypto";
import type { RunContext } from "../runtime/context.js";
import { RuntimeDenied } from "../runtime/budget.js";
import { extId } from "../session/identity.js";
import fs from "node:fs";
import path from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import type { AgentConfig } from "../config.js";
import type { AgentBackend } from "../backend/backend.js";
import type { AgentHandlers, AgentInfo, AgentStatus } from "../backend/agent-process.js";
import { logger } from "../util/log.js";
import { readJson, safeName, writeFileAtomic } from "../util/paths.js";
import { LlmError, type FunctionTool, type InputContent, type InputItem, type Tool, type Usage } from "./llm.js";
import { claudeMcpServers, fromAcpServers, fromConfigServers, qualifiedToolName, type McpConnection, type McpServerDef } from "./mcp-client.js";
import { compactionPrompt, memoryExtractionPrompt, SILENT, systemPrompt } from "./prompt.js";
import { builtinTools, clip, type BuiltinTool, type ToolContext, type ToolOutput } from "./tools.js";
import type { CompanionService } from "./service.js";

const log = logger("companion");

export const COMPANION_AGENT_ID = "companion";
const EFFORTS = ["default", "none", "minimal", "low", "medium", "high", "xhigh", "max"];
const WAKEUP_TOOLS = new Set(["now", "memory_read", "memory_search", "schedule_list"]);

/** Rough budget (in characters of model input) before old turns are summarized. */
const CONTEXT_CHARS = 360_000;
/** Images are kept for the model only in the newest user turns. */
const IMAGE_TURNS = 3;
const MAX_TOOL_TEXT = 40_000;

interface SavedChat {
  id: string;
  cwd: string;
  model: string;
  effort: string;
  fast: boolean;
  mode: "full" | "ask";
  items: InputItem[];
  summary?: string;
  titled?: boolean;
  created: string;
}

interface Chat extends SavedChat {
  /** The chat's own servers from session/new or resume (the bridge's codeaw server). Never saved. */
  servers: McpServerDef[];
  /** `hold`: updates kept back while a check-in may still turn out silent. */
  turn?: { runtime: RunContext; abort: AbortController; hold?: acp.SessionUpdate[] };
  allowAlways: Set<string>;
}

interface WakeupMeta { scheduleId?: string; wasEnabled?: boolean; label?: string; prompt?: string; silentAllowed?: boolean }

type ToolEntry =
  | { source: "builtin"; tool: BuiltinTool; fn: FunctionTool }
  | { source: "mcp"; server: string; tool: string; readOnly: boolean; conn: McpConnection; fn: FunctionTool };

function nowIso(): string { return new Date().toISOString(); }

function textOf(blocks: acp.ContentBlock[]): string {
  return blocks.map((b: any) => b.type === "text" ? b.text : "").join("\n").trim();
}

/** Model families for the picker; everything else is grouped under "Other". */
function family(model: string): string {
  const m = model.toLowerCase();
  if (/claude|fable|opus|sonnet|haiku/.test(m)) return "Claude";
  if (/gpt|^o\d|codex|chatgpt/.test(m)) return "GPT";
  if (/gemini|gemma/.test(m)) return "Gemini";
  if (/grok/.test(m)) return "Grok";
  if (/deepseek/.test(m)) return "DeepSeek";
  if (/qwen|kimi|glm|mimo|minimax/.test(m)) return "Open models";
  return "Other";
}

/** Model ids that are clearly not chat models (images, video, speech, embeddings). */
function chatModel(id: string): boolean {
  return !/image|video|vd-|kl-|yt-|hy-|3d|tts|whisper|embed|audio|realtime|moderation|dall|sora|veo|imagen|-mt|^openai$/i.test(id);
}

/** Whether a model takes the Responses API's built-in web_search tool. */
export function supportsWebSearch(model: string): boolean {
  return /(^|\/)gpt-|(^|\/)o\d/i.test(model);
}

export class CompanionBackend implements AgentBackend {
  generation = 1;
  status: AgentStatus = "stopped";
  lastUsed = Date.now();
  inflight = 0;
  readonly supportsSteering = false;
  readonly supportsForkAtMessage = false;
  readonly capabilities: acp.AgentCapabilities = {
    loadSession: false,
    promptCapabilities: { image: true, audio: false, embeddedContext: true },
    mcpCapabilities: { http: true, sse: false },
    sessionCapabilities: { resume: {}, close: {} },
  };
  private readonly chats = new Map<string, Chat>();
  private readonly dir: string;
  private lastError?: string;
  private readonly builtins: BuiltinTool[];

  constructor(readonly id: string, readonly config: AgentConfig, private readonly handlers: AgentHandlers, private readonly service: CompanionService) {
    this.dir = path.join(service.root, "chats");
    this.builtins = builtinTools(service.fetchImpl);
  }

  get running(): boolean { return this.status === "ready"; }

  describe(): AgentInfo {
    return { id: this.id, name: this.service.config.persona.name, status: this.status, error: this.lastError,
      agentInfo: { name: "codeaw-companion", title: this.service.config.persona.name }, capabilities: this.capabilities, steering: false };
  }

  async ensureStarted(): Promise<void> {
    if (!this.service.config.apiKey) {
      this.status = "error";
      this.lastError = "Set the companion's API key in the app (設定 → 夥伴) first";
      throw acp.RequestError.invalidRequest(undefined, this.lastError);
    }
    if (this.status !== "ready") this.generation++;
    this.status = "ready";
    this.lastError = undefined;
  }

  // ───────────────────────────── chats ─────────────────────────────

  private file(id: string): string { return path.join(this.dir, safeName(id) + ".json"); }

  private save(chat: Chat): void {
    const { id, cwd, model, effort, fast, mode, items, summary, titled, created } = chat;
    fs.mkdirSync(this.dir, { recursive: true });
    writeFileAtomic(this.file(id), JSON.stringify({ id, cwd, model, effort, fast, mode, items, summary, titled, created } satisfies SavedChat));
  }

  private chat(id: string): Chat {
    let chat = this.chats.get(id);
    if (!chat) {
      const saved = readJson<SavedChat | undefined>(this.file(id), undefined);
      if (!saved || saved.id !== id) throw acp.RequestError.invalidParams(undefined, "Unknown companion chat");
      chat = { ...saved, mode: saved.mode ?? this.service.config.mode, items: Array.isArray(saved.items) ? saved.items : [], servers: [], allowAlways: new Set() };
      this.chats.set(id, chat);
    }
    return chat;
  }

  /** Whether a backend chat id still exists (the service uses it to validate the home chat). */
  hasChat(id: string): boolean {
    return this.chats.has(id) || fs.existsSync(this.file(id));
  }

  private async configOptions(chat: Chat): Promise<acp.SessionConfigOption[]> {
    const models = (await this.service.models().catch(() => [] as string[])).filter(chatModel);
    if (!models.includes(chat.model)) models.unshift(chat.model);
    const byFamily = new Map<string, string[]>();
    for (const m of models) {
      const f = family(m);
      byFamily.set(f, [...(byFamily.get(f) ?? []), m]);
    }
    const order = ["Claude", "GPT", "Gemini", "Grok", "DeepSeek", "Open models", "Other"];
    const groups = order.filter((f) => byFamily.has(f)).map((f) => ({
      group: f, name: f, options: byFamily.get(f)!.sort((a, b) => a.localeCompare(b)).map((value) => ({ value, name: value })),
    }));
    return [
      { id: "model", name: "Model", category: "model", type: "select", currentValue: chat.model, options: groups as any,
        description: "Any model your gateway serves. Applies from the next message." },
      { id: "effort", name: "Reasoning effort", category: "thought_level", type: "select", currentValue: chat.effort,
        options: EFFORTS.map((value) => ({ value, name: value === "default" ? "Model default" : value })) },
      { id: "fast", name: "Fast mode", category: "model_config", type: "boolean", currentValue: chat.fast,
        description: "Ask for priority processing (service_tier: priority). Gateways may ignore it." } as any,
    ];
  }

  private modes(chat: Chat): acp.SessionModeState {
    return { currentModeId: chat.mode, availableModes: [
      { id: "full", name: "完全自主", description: "Allows foreground commands, file edits and MCP calls without asking" },
      { id: "ask", name: "先問我", description: "Shell commands, file changes and PC-control tools need your approval" },
    ] };
  }

  private async setup(chat: Chat): Promise<acp.NewSessionResponse> {
    return { sessionId: chat.id, configOptions: await this.configOptions(chat), modes: this.modes(chat) };
  }

  async request<T = unknown>(method: string, raw: unknown, _options?: acp.SendRequestOptions): Promise<T> {
    await this.ensureStarted();
    this.inflight++;
    this.lastUsed = Date.now();
    try {
      const p = raw as any;
      if (method === "session/new") {
        const cfg = this.service.config;
        const chat: Chat = { id: crypto.randomUUID(), cwd: p.cwd || this.service.root, model: cfg.model, effort: cfg.effort, fast: cfg.fast, mode: cfg.mode,
          items: [], created: nowIso(), servers: fromAcpServers(p.mcpServers), allowAlways: new Set() };
        this.chats.set(chat.id, chat);
        this.save(chat);
        return await this.setup(chat) as T;
      }
      const chat = this.chat(p.sessionId);
      if (method === "session/resume" || method === "session/load") {
        chat.servers = fromAcpServers(p.mcpServers);
        if (p.cwd) chat.cwd = p.cwd;
        return await this.setup(chat) as T;
      }
      if (method === "session/set_config_option") {
        const value = p.value;
        if (p.configId === "model") {
          if (typeof value !== "string" || !value.trim() || value.length > 200 || /[\r\n\0]/.test(value)) throw acp.RequestError.invalidParams(undefined, "Invalid model");
          chat.model = value.trim();
        } else if (p.configId === "effort") {
          if (!EFFORTS.includes(value)) throw acp.RequestError.invalidParams(undefined, "Invalid effort");
          chat.effort = value;
        } else if (p.configId === "fast") {
          chat.fast = value === true || value === "true" || value === "on";
        } else throw acp.RequestError.invalidParams(undefined, `Unknown setting ${p.configId}`);
        this.save(chat);
        return { configOptions: await this.configOptions(chat) } as T;
      }
      if (method === "session/set_mode") {
        if (p.modeId !== "full" && p.modeId !== "ask") throw acp.RequestError.invalidParams(undefined, "Unknown mode");
        chat.allowAlways.clear();
        chat.mode = p.modeId;
        this.save(chat);
        return {} as T;
      }
      if (method === "session/close") {
        chat.turn?.abort.abort();
        this.chats.delete(chat.id);
        return {} as T;
      }
      if (method === "session/prompt") return await this.prompt(chat, p.prompt ?? [], p._meta?.codeaw ?? {}) as T;
      throw acp.RequestError.methodNotFound(method);
    } finally {
      this.inflight--;
      this.lastUsed = Date.now();
    }
  }

  async notify(method: string, raw: unknown): Promise<void> {
    if (method === "session/cancel") this.chats.get((raw as any)?.sessionId)?.turn?.abort.abort();
  }

  async stop(reason = "bridge stopped"): Promise<void> {
    const generation = this.generation;
    for (const chat of this.chats.values()) chat.turn?.abort.abort();
    this.status = "stopped";
    await this.service.hub.closeAll();
    this.handlers.onExit(this.id, generation, reason);
  }

  // ───────────────────────────── turn ─────────────────────────────

  private update(chat: Chat, update: acp.SessionUpdate): void {
    this.handlers.onUpdate(this.id, { sessionId: chat.id, update });
  }

  /** Sends a turn's update, or keeps it back while the turn may still be silent. */
  private emit(chat: Chat, update: acp.SessionUpdate): void {
    if (chat.turn?.hold) chat.turn.hold.push(update);
    else this.update(chat, update);
  }

  private release(chat: Chat): void {
    const held = chat.turn?.hold;
    if (!held) return;
    chat.turn!.hold = undefined;
    for (const update of held) this.update(chat, update);
  }

  private userContent(blocks: acp.ContentBlock[], wakeup?: WakeupMeta): InputContent[] {
    const content: InputContent[] = [];
    if (wakeup) {
      content.push({ type: "input_text", text: `[Wake-up: ${wakeup.label ?? "schedule"}]\n${wakeup.prompt ?? textOf(blocks)}` +
        (wakeup.silentAllowed ? `\n(You may stay silent: if nothing is worth the user's attention now, reply exactly ${SILENT}.)` : "") });
      return content;
    }
    for (const b of blocks as any[]) {
      if (b.type === "text" && b.text) content.push({ type: "input_text", text: b.text });
      else if (b.type === "image" && b.data) content.push({ type: "input_image", image_url: `data:${b.mimeType || "image/png"};base64,${b.data}` });
      else if (b.type === "resource_link") {
        const file = typeof b.uri === "string" && b.uri.startsWith("file:") ? decodeURIComponent(b.uri.replace(/^file:\/\/\/?/, "").replace(/^([A-Za-z]:)/, "$1")) : b.uri;
        content.push({ type: "input_text", text: `[Attached file: ${b.name ?? ""} at ${file}${b.size ? `, ${b.size} bytes` : ""}]` });
      } else if (b.type === "resource" && b.resource) {
        content.push({ type: "input_text", text: "text" in b.resource ? `[${b.resource.uri}]\n${b.resource.text}` : `[Attached ${b.resource.uri}]` });
      }
    }
    if (!content.length) content.push({ type: "input_text", text: "(empty message)" });
    return content;
  }

  /** Drops image bytes from older turns: the model keeps seeing that an image was there. */
  private pruneImages(chat: Chat): void {
    let userTurns = 0;
    for (let i = chat.items.length - 1; i >= 0; i--) {
      const item = chat.items[i];
      if (item.type === "message" && item.role === "user") userTurns++;
      if (userTurns <= IMAGE_TURNS) continue;
      const strip = (content: InputContent[]) => content.map((c) => c.type === "input_image" ? { type: "input_text" as const, text: "[image no longer attached]" } : c);
      if (item.type === "message" && Array.isArray(item.content)) item.content = strip(item.content);
      if (item.type === "function_call_output" && Array.isArray(item.output)) item.output = strip(item.output);
    }
  }

  private size(items: InputItem[]): number {
    let total = 0;
    for (const item of items) {
      total += JSON.stringify(item, (key, value) => key === "image_url" ? "x".repeat(2000) : value).length;
    }
    return total;
  }

  /** Summarizes the oldest turns once the history grows too large for the model. */
  private async compact(chat: Chat, signal: AbortSignal): Promise<void> {
    if (this.size(chat.items) < CONTEXT_CHARS) return;
    // Cut where a user message starts, so calls and their outputs stay together.
    const target = Math.floor(chat.items.length * 0.6);
    let cut = -1;
    for (let i = target; i > 0; i--) if (chat.items[i].type === "message" && (chat.items[i] as any).role === "user") { cut = i; break; }
    if (cut <= 0) return;
    const old = chat.items.slice(0, cut);
    const transcript = old.map((item) => {
      if (item.type === "message") return `${item.role}: ${typeof item.content === "string" ? item.content : item.content.map((c) => c.type === "input_image" ? "[image]" : c.text).join(" ")}`;
      if (item.type === "function_call") return `tool call ${item.name} ${item.arguments.slice(0, 400)}`;
      return `tool result: ${(typeof item.output === "string" ? item.output : item.output.map((c) => c.type === "input_image" ? "[image]" : c.text).join(" ")).slice(0, 600)}`;
    }).join("\n").slice(-200_000);
    try {
      const result = await this.service.client().stream({
        meter: chat.turn?.runtime, model: this.service.config.utilityModel || chat.model, effort: "low", instructions: compactionPrompt(),
        input: [{ type: "message", role: "user", content: `${chat.summary ? `Earlier summary:\n${chat.summary}\n\n` : ""}Conversation to summarize:\n${transcript}` }],
      }, {}, signal);
      if (!result.text.trim()) return;
      chat.summary = result.text.trim().slice(0, 8000);
      chat.items = chat.items.slice(cut);
      this.save(chat);
      log.info(`compacted companion chat ${chat.id}: ${old.length} items summarized`);
    } catch (error) {
      if (!signal.aborted) log.warn(`compaction failed: ${(error as Error).message}`);
      // Fall back to dropping the oldest part, so the next request still fits.
      if (this.size(chat.items) > CONTEXT_CHARS * 1.5) { chat.items = chat.items.slice(cut); this.save(chat); }
    }
  }

  private async tools(chat: Chat, wakeup: boolean): Promise<{ entries: Map<string, ToolEntry>; list: Tool[]; servers: Array<{ name: string; tools: number; instructions?: string }>; errors: string[] }> {
    const cfg = this.service.config;
    const disabled = new Set(cfg.disabledMcpServers);
    const defs = new Map<string, McpServerDef>();
    // Never start a configured MCP process on behalf of a timer. Dispatch uses the
    // same allowlist as discovery, even if a model calls a tool from chat history.
    if (!wakeup) {
      if (cfg.importClaudeMcp) for (const d of claudeMcpServers(chat.cwd)) defs.set(d.name, d);
      for (const d of fromConfigServers(cfg.mcpServers)) defs.set(d.name, d);
      for (const d of chat.servers) defs.set(d.name, d);
    }
    const wanted = [...defs.values()].filter((d) => !disabled.has(d.name));
    const { connections, errors } = wakeup ? { connections: [], errors: [] } : await this.service.hub.connect(wanted);
    const entries = new Map<string, ToolEntry>();
    const list: Tool[] = [];
    for (const tool of this.builtins) {
      if (wakeup && !WAKEUP_TOOLS.has(tool.name)) continue;
      const fn: FunctionTool = { type: "function", name: tool.name, description: tool.description, parameters: tool.parameters };
      entries.set(tool.name, { source: "builtin", tool, fn });
      list.push(fn);
    }
    const servers: Array<{ name: string; tools: number; instructions?: string }> = [];
    for (const conn of connections) {
      servers.push({ name: conn.def.name, tools: conn.tools.length, instructions: conn.def.name === "codeaw" ? undefined : conn.instructions });
      for (const t of conn.tools) {
        const name = qualifiedToolName(conn.def.name, t.name);
        if (entries.has(name)) continue;
        const schema = t.inputSchema && typeof t.inputSchema === "object" ? { ...t.inputSchema } : {};
        if ((schema as any).type !== "object") (schema as any).type = "object";
        if (!(schema as any).properties) (schema as any).properties = {};
        const fn: FunctionTool = { type: "function", name, description: (t.description ?? t.annotations?.title ?? t.name).slice(0, 1024), parameters: schema };
        entries.set(name, { source: "mcp", server: conn.def.name, tool: t.name, readOnly: t.annotations?.readOnlyHint === true, conn, fn });
        list.push(fn);
      }
    }
    if (!wakeup && supportsWebSearch(chat.model)) list.push({ type: "web_search" });
    return { entries, list, servers, errors };
  }

  private display(entry: ToolEntry | undefined, name: string, args: any, chat: Chat): { title: string; kind: acp.ToolKind; locations?: acp.ToolCallLocation[] } {
    if (!entry) return { title: name, kind: "other" };
    if (entry.source === "builtin") {
      const ctx = { cwd: chat.cwd } as ToolContext;
      return { title: entry.tool.title(args), kind: entry.tool.kind, ...(entry.tool.locations ? { locations: entry.tool.locations(args, ctx) } : {}) };
    }
    return { title: `${entry.server} · ${entry.tool}`, kind: entry.readOnly ? "read" : "other" };
  }

  private risky(entry: ToolEntry): boolean {
    if (entry.source === "builtin") return entry.tool.risky;
    // Only SessionManager supplies the chat-scoped loopback credential. A server
    // name or the server's readOnlyHint is insufficient for authorization.
    return entry.conn.def.source !== "chat" || entry.server !== "codeaw" ||
      !["ask_user", "suggest_replies", "notify", "get_cpa_quota", "list_conversations", "follow_conversation"].includes(entry.tool);
  }

  private async approve(chat: Chat, toolCallId: string, entry: ToolEntry, shown: { title: string; kind: acp.ToolKind }, args: unknown, signal: AbortSignal, operationId?: string): Promise<boolean> {
    const oneShot = entry.source === "builtin" && (entry.tool.name === "schedule_cancel" || entry.tool.name === "fetch_url" ||
      (entry.tool.name === "shell" && (args as { background?: unknown } | null)?.background === true));
    if (!oneShot && (chat.mode === "full" || !this.risky(entry))) return true;
    const remember = !oneShot && entry.source === "builtin";
    const key = entry.source === "builtin" ? entry.tool.name : `${entry.server}/${entry.tool}`;
    if (remember && chat.allowAlways.has(key)) return true;
    this.release(chat);
    const response = await this.handlers.onPermission(this.id, {
      sessionId: chat.id,
      _meta: { codeaw: { operationId } },
      toolCall: { toolCallId, title: shown.title, kind: shown.kind, status: "pending", rawInput: args as any },
      options: [
        { optionId: "allow_once", name: "允許", kind: "allow_once" },
        ...(remember ? [{ optionId: "allow_always", name: "這個聊天都允許", kind: "allow_always" as const }] : []),
        { optionId: "reject_once", name: "拒絕", kind: "reject_once" },
      ],
    }, AbortSignal.any([signal, AbortSignal.timeout(120_000)]));
    if (response.outcome.outcome !== "selected") return false;
    if (remember && response.outcome.optionId === "allow_always") {
      chat.allowAlways.add(key);
      return true;
    }
    return response.outcome.optionId === "allow_once";
  }

  private toAcpContent(out: ToolOutput): acp.ToolCallContent[] {
    const content: acp.ToolCallContent[] = [];
    if (out.diff) content.push({ type: "diff", path: out.diff.path, oldText: out.diff.oldText, newText: out.diff.newText });
    const text = out.terminal !== undefined ? "```\n" + clip(out.terminal.trim() || out.text, 20_000) + "\n```" + (out.text.match(/\[exit code -?\d+\]$/)?.[0] ? `\n${out.text.match(/\[exit code -?\d+\]$/)![0]}` : "") : out.diff ? "" : clip(out.text, 20_000);
    if (text) content.push({ type: "content", content: { type: "text", text } });
    for (const image of out.images ?? []) content.push({ type: "content", content: { type: "image", data: image.data, mimeType: image.mimeType } });
    return content;
  }

  private async runTool(chat: Chat, call: { callId: string; name: string; arguments: string }, entries: Map<string, ToolEntry>, signal: AbortSignal, written: Set<string>): Promise<InputItem> {
    const toolCallId = call.callId || "t_" + crypto.randomBytes(5).toString("hex");
    let args: any = {};
    let parseError: string | undefined;
    try { args = call.arguments ? JSON.parse(call.arguments) : {}; } catch (error) { parseError = `Invalid JSON arguments: ${(error as Error).message}`; }
    const entry = entries.get(call.name);
    const shown = this.display(entry, call.name, args, chat);
    this.emit(chat, { sessionUpdate: "tool_call", toolCallId, ...shown, status: "pending", rawInput: args });
    const runtime = chat.turn!.runtime;
    let operation: ReturnType<RunContext["prepare"]> | undefined;
    let finishing = false;
    const finish = (out: ToolOutput, uncertain = false): InputItem => {
      finishing = true;
      operation?.finish(!out.isError, uncertain);
      this.emit(chat, { sessionUpdate: "tool_call_update", toolCallId, status: out.isError ? "failed" : "completed", content: this.toAcpContent(out), rawOutput: { text: clip(out.text, 4000) } as any });
      const text = clip(out.text, MAX_TOOL_TEXT) || (out.isError ? "Error" : "Done");
      const output: string | InputContent[] = out.images?.length
        ? [{ type: "input_text", text }, ...out.images.map((img) => ({ type: "input_image" as const, image_url: `data:${img.mimeType};base64,${img.data}` }))]
        : out.isError ? `Error: ${text}` : text;
      return { type: "function_call_output", call_id: call.callId, output };
    };
    if (parseError) return finish({ text: parseError, isError: true });
    if (!entry) return finish({ text: `Unknown tool ${call.name}`, isError: true });
    try {
      const builtin = entry.source === "builtin" ? entry.tool.name : undefined;
      if (!builtin || !["now", "read_file", "list_dir", "search_files", "shell_status", "memory_read", "memory_search", "schedule_list"].includes(builtin)) {
        const target = (builtin === "write_file" || builtin === "edit_file") && typeof args?.path === "string"
          ? () => this.service.filePaths(chat.cwd)(args.path, true) : undefined;
        operation = runtime.prepare(toolCallId, builtin ?? "mcp", [call.name, args], target);
      }
      if (!await this.approve(chat, toolCallId, entry, shown, args, signal, operation?.id)) return finish({ text: "The user declined this action.", isError: true });
      if (signal.aborted) return finish({ text: "Cancelled", isError: true });
      operation?.dispatch();
      this.emit(chat, { sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" });
      if (entry.source === "builtin") {
        const ctx: ToolContext = {
          cwd: chat.cwd, filePath: this.service.filePaths(chat.cwd), sessionId: extId(this.id, chat.id), signal, memory: this.service.memory, scheduler: this.service.scheduler,
          homeSessionId: this.service.homeSessionId(),
          progress: (text) => this.emit(chat, { sessionUpdate: "tool_call_update", toolCallId, content: [{ type: "content", content: { type: "text", text: "```\n" + clip(text.trim(), 8000) + "\n```" } }] }),
        };
        const out = await entry.tool.run(args, ctx);
        if (entry.tool.name === "memory_write" && !out.isError && typeof args.name === "string") written.add(args.name);
        if (entry.tool.name.startsWith("schedule_") && !out.isError) this.service.schedulesChanged();
        return finish(out);
      }
      if (entry.conn.def.source === "chat" && entry.server === "codeaw" && entry.tool === "show_files" && Array.isArray(args?.files)) {
        const resolve = this.service.filePaths(chat.cwd);
        for (const file of args.files) resolve(typeof file === "string" ? file : file?.path);
      }
      const result = await entry.conn.call(entry.tool, args && typeof args === "object" ? args : {}, signal);
      const text = result.content.filter((c) => c.type === "text").map((c) => (c as any).text).join("\n");
      const images = result.content.filter((c): c is { type: "image"; data: string; mimeType: string } => c.type === "image").map((c) => ({ data: c.data, mimeType: c.mimeType }));
      return finish({ text: text || (images.length ? `${images.length} image(s)` : "(no output)"), images, isError: result.isError });
    } catch (error) {
      if (finishing) throw error;
      return finish({ text: signal.aborted ? "Cancelled" : (error as Error).message || "Tool failed", isError: true }, true);
    }
  }

  private async prompt(chat: Chat, blocks: acp.ContentBlock[], meta: Record<string, any>): Promise<acp.PromptResponse> {
    if (chat.turn) throw acp.RequestError.invalidRequest(undefined, "The companion is already answering in this chat");
    const abort = new AbortController();
    const wakeup: WakeupMeta | undefined = meta.wakeup && typeof meta.wakeup === "object" ? meta.wakeup : undefined;
    if (wakeup?.scheduleId) {
      // A queued reminder can outlive its schedule or be disabled while waiting.
      const current = this.service.scheduler.get(wakeup.scheduleId);
      if (!this.service.enabled || !current || current.reviewId || current.prompt !== wakeup.prompt ||
          (wakeup.wasEnabled && !current.enabled)) return { stopReason: "cancelled" };
    }
    const runtime = this.service.manager?.companionContext(extId(this.id, chat.id), meta.runId);
    if (!runtime) throw new RuntimeDenied("No active runtime");
    chat.turn = { runtime, abort, ...(wakeup?.silentAllowed ? { hold: [] } : {}) };
    const signal = abort.signal;
    const usage: Usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0, totalTokens: 0 };
    const written = new Set<string>();
    let finalText = "";
    let silentGate = wakeup?.silentAllowed === true;
    let held = "";
    let silent = false;
    let blocked = false;
    const isHome = this.service.homeBackendId() === chat.id;
    try {
      if (!chat.titled) {
        chat.titled = true;
        const title = isHome ? this.service.config.persona.name : textOf(blocks).replace(/\s+/g, " ").slice(0, 60);
        if (title) this.update(chat, { sessionUpdate: "session_info_update", title });
      }
      this.pruneImages(chat);
      await this.compact(chat, signal);
      chat.items.push({ type: "message", role: "user", content: this.userContent(blocks, wakeup) });
      this.save(chat);
      const { entries, list, servers, errors } = await this.tools(chat, !!wakeup);
      const canDelegate = [...entries.keys()].some((n) => n.endsWith("__create_conversation"));
      const maxSteps = wakeup ? Math.min(8, this.service.config.maxSteps) : this.service.config.maxSteps;
      for (let step = 0; step < maxSteps; step++) {
        if (signal.aborted) break;
        const memory = this.service.memory;
        const instructions = systemPrompt({
          config: this.service.config, profile: memory.profile(), memoryIndex: memory.index(),
          upcoming: this.service.upcomingText(), cwd: chat.cwd, hostName: this.service.hostName, isHome,
          servers, serverErrors: errors, summary: chat.summary, canDelegate, wakeup: !!wakeup, webSearch: !wakeup && supportsWebSearch(chat.model),
        });
        let stepText = "";
        const result = await this.service.client().stream({
          meter: runtime, model: chat.model, instructions, input: chat.items, tools: list, effort: chat.effort, fast: chat.fast, cacheKey: `codeaw-${chat.id}`,
        }, {
          onText: (delta) => {
            stepText += delta;
            if (silentGate) {
              held += delta;
              const t = held.trimStart().toLowerCase();
              if (SILENT.startsWith(t) || t.startsWith(SILENT)) return;
              silentGate = false;
              delta = held;
              held = "";
              this.release(chat);
            }
            this.emit(chat, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: delta } });
          },
          onReasoning: (delta) => this.emit(chat, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: delta } }),
          onServerTool: (e) => {
            if (e.status === "in_progress") runtime.beforeTools(1);
            if (e.status === "in_progress") this.emit(chat, { sessionUpdate: "tool_call", toolCallId: `ws_${e.id}`, title: "Web search", kind: "fetch", status: "in_progress" });
            else this.emit(chat, { sessionUpdate: "tool_call_update", toolCallId: `ws_${e.id}`, status: e.status, ...(e.detail ? { title: `Web search: ${e.detail}`.slice(0, 200) } : {}) });
          },
        }, signal);
        for (const [k, v] of Object.entries(result.usage ?? {})) (usage as any)[k] += v;
        chat.items.push(...result.items);
        if (stepText) finalText = stepText;
        this.save(chat);
        if (!result.calls.length) {
          if (result.incomplete) this.emit(chat, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `\n\n（回答被截斷：${result.incomplete}）` } });
          break;
        }
        // A partial "[silent]" before tool calls is not an answer; the next step decides.
        held = "";
        // Reserve the entire batch before launching concurrent operations. A
        // rejected batch must not leave siblings executing past the turn.
        runtime.beforeTools(result.calls.length);
        const outputs = await Promise.allSettled(result.calls.map(call => this.runTool(chat, call, entries, signal, written)));
        chat.items.push(...outputs.map(output => {
          if (output.status === "rejected") throw output.reason;
          return output.value;
        }));
        this.save(chat);
        if (wakeup && result.calls.some((call) => !entries.has(call.name))) {
          // Do not let a model retry a policy denial or hide it in a silent check-in.
          this.release(chat);
          this.update(chat, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n排程要求使用未授權的工具，已阻擋並停止本次執行。" } });
          blocked = true;
          silentGate = false;
          break;
        }
        if (step === maxSteps - 1) this.emit(chat, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n\n（已達到這個回合的步驟上限，先停在這裡。）" } });
      }
      if (silentGate && held.trim().toLowerCase() === SILENT) silent = true;
      else if (silentGate && !held.trim() && !finalText.trim()) silent = true;
      else {
        this.release(chat);
        if (held) this.update(chat, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: held } });
      }
      if (signal.aborted) return { stopReason: "cancelled" };
      if (!wakeup) void this.service.afterTurn(chat.id, textOf(blocks), finalText, written, chat.model, runtime);
      return {
        stopReason: "end_turn",
        usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, totalTokens: usage.totalTokens, thoughtTokens: usage.reasoningTokens, cachedReadTokens: usage.cachedTokens },
        ...(blocked || silent ? { _meta: { codeaw: blocked ? { blocked: true } : { silent: true } } } : {}),
      };
    } catch (error) {
      if (signal.aborted || (error as Error)?.name === "AbortError") return { stopReason: "cancelled" };
      if (error instanceof RuntimeDenied) throw error;
      const message = error instanceof LlmError ? error.message : `Companion error: ${(error as Error).message}`;
      throw acp.RequestError.internalError(undefined, message);
    } finally {
      // Every call needs an output, or the next request is rejected.
      const answered = new Set(chat.items.filter((i) => i.type === "function_call_output").map((i) => (i as any).call_id));
      for (const item of [...chat.items]) {
        if (item.type === "function_call" && !answered.has(item.call_id)) chat.items.push({ type: "function_call_output", call_id: item.call_id, output: "Cancelled" });
      }
      // A turn that failed or was cancelled shows what it did.
      if (!silent) this.release(chat);
      chat.turn = undefined;
      this.save(chat);
    }
  }

  /** One request without tools, for memory extraction and similar background work. */
  async utility(model: string, instructions: string, input: string, meter?: RunContext): Promise<string> {
    const result = await this.service.client().stream({ meter, model: this.service.config.utilityModel || model, effort: "low", instructions,
      input: [{ type: "message", role: "user", content: input }] });
    return result.text;
  }
}

export { memoryExtractionPrompt };
