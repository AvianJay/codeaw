import crypto from "node:crypto";
import type { RunContext } from "../runtime/context.js";
import { RuntimeDenied } from "../runtime/budget.js";
import { extId } from "../session/identity.js";
import fs from "node:fs";
import path from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import type { AgentConfig, CompanionConfig } from "../config.js";
import { directPersonaHelp, directPersonaPatch, personaRevision, preparePersonaPatch } from "./persona.js";
import type { AgentBackend } from "../backend/backend.js";
import type { AgentHandlers, AgentInfo, AgentStatus } from "../backend/agent-process.js";
import { logger } from "../util/log.js";
import { readJson, safeName, writeFileAtomic } from "../util/paths.js";
import { LlmError, type InputContent, type InputItem, type Tool, type Usage } from "./llm.js";
import { claudeMcpServers, fromAcpServers, fromConfigServers, type McpServerDef } from "./mcp-client.js";
import { compactionInput, fitContext, estimateTokens, tryFitContext } from "./context.js";
import { compactionPrompt, memoryExtractionPrompt, SILENT, systemPrompt } from "./prompt.js";
import { ToolError } from "../mcp/tools.js";
import { builtinTools, clip, ToolFailure, type BuiltinTool, type ToolContext, type ToolOutput } from "./tools.js";
import { descriptorForAction, supportsWebSearch, toolRegistry, unavailableScripts, type ToolDescriptor, type ToolEntry } from "./registry.js";
import { handleImageSourcesCommand } from "./image-sources.js";
import { ImageTurn, type PreparedImage } from "./image-tool.js";
import { imageEndpoint } from "./portraits.js";
import type { CompanionService } from "./service.js";

const log = logger("companion");

export const COMPANION_AGENT_ID = "companion";
const EFFORTS = ["default", "none", "minimal", "low", "medium", "high", "xhigh", "max"];
export { supportsWebSearch } from "./registry.js";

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
  role?: "orchestrator" | "companion";
  ticketId?: string;
  parentSessionId?: string;
  depth?: number;
  items: InputItem[];
  checkpoints?: Record<string, number>;
  channelItems?: InputItem[];
  calibration?: { model: string; scale: number };
  summary?: string;
  titled?: boolean;
  created: string;
}

interface Chat extends SavedChat {
  /** Scratch history for timer runs; never overwrite the target chat on disk. */
  transient?: boolean;
  /** The chat's own servers from session/new or resume (the bridge's codeaw server). Never saved. */
  servers: McpServerDef[];
  /** `hold`: updates kept back while a check-in may still turn out silent. */
  turn?: {
    runtime: RunContext; abort: AbortController; images?: ImageTurn; hold?: acp.SessionUpdate[];
    steering?: Map<string, { text: string; settle(outcome: "injected" | "promptRequired" | "cancelled"): void }>;
    persona?: CompanionConfig["persona"]; personaAttempted?: boolean; readWeb?: boolean;
  };
  allowAlways: Set<string>;
  observed?: ToolDescriptor[];
}

interface WakeupMeta { scheduleId?: string; wasEnabled?: boolean; label?: string; prompt?: string; silentAllowed?: boolean; allowedTools?: string[] }

function nowIso(): string { return new Date().toISOString(); }

function textOf(blocks: acp.ContentBlock[]): string {
  return blocks.map((b: any) => b.type === "text" ? b.text : "").join("\n").trim();
}

/** Preserve routes as values, never turn a display label into an API id. */
/** A JSON schema without the descriptions of its fields; a field that is itself called `description` stays. */
export function withoutHints(schema: Record<string, unknown>): Record<string, unknown> {
  const strip = (value: unknown, names: boolean): unknown => {
    if (Array.isArray(value)) return value.map(v => strip(v, false));
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).flatMap(([key, v]) =>
      !names && key === "description" && typeof v === "string" ? [] : [[key, strip(v, !names && key === "properties")]]));
  };
  return strip(schema, false) as Record<string, unknown>;
}

function modelLabel(id: string): string {
  const leaf = id.split("/").pop() || id;
  if (!/^(claude|gpt|gemini|grok|deepseek)-/i.test(leaf)) return id;
  return leaf.replace(/(\d)-(\d)(?=-|$)/g, "$1.$2").split("-").map(part =>
    part === "gpt" ? "GPT" : part === "deepseek" ? "DeepSeek" : part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
}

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
export function chatModel(id: string): boolean {
  return !/image|video|vd-|kl-|yt-|hy-|3d|tts|whisper|embed|audio|realtime|moderation|dall|sora|veo|imagen|-mt|^openai$/i.test(id);
}

export class CompanionBackend implements AgentBackend {
  generation = 1;
  status: AgentStatus = "stopped";
  lastUsed = Date.now();
  inflight = 0;
  readonly supportsSteering = true;
  readonly supportsForkAtMessage = true;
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
      agentInfo: { name: "codeaw-companion", title: this.service.config.persona.name }, capabilities: this.capabilities, steering: this.supportsSteering };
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
    if (chat.transient) return;
    const { id, cwd, model, effort, fast, mode, role, ticketId, parentSessionId, depth, items, checkpoints, channelItems, calibration, summary, titled, created } = chat;
    fs.mkdirSync(this.dir, { recursive: true });
    writeFileAtomic(this.file(id), JSON.stringify({
      id, cwd, model, effort, fast, mode,
      ...(role ? { role } : {}),
      ...(ticketId ? { ticketId } : {}),
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(depth ? { depth } : {}),
      items, checkpoints, channelItems, calibration, summary, titled, created,
    } satisfies SavedChat));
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

  /** Nesting depth of a companion/orchestrator session (0 for top-level sessions). */
  chatDepth(id: string): number {
    try { return this.chat(id).depth ?? 0; } catch { return 0; }
  }

  /** Whether a chat was created as a dedicated/child orchestrator session. */
  isOrchestratorChat(id: string): boolean {
    try { return this.chat(id).role === "orchestrator"; } catch { return false; }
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
    const groups = [family(chat.model), ...order.filter(f => f !== family(chat.model))].filter(f => byFamily.has(f)).map(f => ({
      group: f, name: f, options: [...new Set(byFamily.get(f)!)].sort((a, b) =>
        Number(b === chat.model) - Number(a === chat.model) || Number(a.includes("/")) - Number(b.includes("/")) ||
        b.localeCompare(a, "en", { numeric: true })).map(value => ({ value, name: modelLabel(value) })),
    }));
    return [
      { id: "model", name: "模型", category: "model", type: "select", currentValue: chat.model, options: groups as any },
      { id: "effort", name: "推理強度", category: "thought_level", type: "select", currentValue: chat.effort,
        options: EFFORTS.map((value) => ({ value, name: ({ default: "預設", none: "關閉", minimal: "極低", low: "低", medium: "中", high: "高", xhigh: "極高", max: "最高" })[value] })) },
      { id: "fast", name: "快速", category: "model_config", type: "boolean", currentValue: chat.fast,
        description: "Ask for priority processing (service_tier: priority). Gateways may ignore it." } as any,
    ];
  }

  private modes(chat: Chat): acp.SessionModeState {
    return { currentModeId: chat.mode, availableModes: [
      { id: "full", name: "完全自主", description: "Allows foreground commands, file edits and MCP calls without asking" },
      { id: "ask", name: "先問我", description: "Shell commands, file changes and PC-control tools need your approval" },
    ] };
  }

  private emitUsage(chat: Chat, usedTokens?: number): void {
    if (chat.transient) return;
    const size = this.service.config.contextWindowTokens;
    const scale = chat.calibration?.model === chat.model ? chat.calibration.scale : 1;
    const used = Math.max(0, Math.round(usedTokens ?? ((estimateTokens(chat.items) + (chat.summary ? estimateTokens(chat.summary) : 0)) * scale)));
    this.update(chat, { sessionUpdate: "usage_update", used, size } as any);
  }

  private async setup(chat: Chat): Promise<acp.NewSessionResponse> {
    const commands: Array<{ name: string; description: string; input?: { hint: string } }> = [
      { name: "compact", description: "壓縮較早的對話內容成摘要，釋放上下文空間", input: { hint: "選填 all 壓縮全部" } },
      { name: "persona", description: "直接修改夥伴角色欄位並套用到所有對話", input: { hint: "name|style|personality|language 內容" } },
    ];
    if (imageEndpoint(this.service.config)) {
      commands.push(
        { name: "image", description: "直接生圖 1 張（可能計費）；附上的相片會傳給生圖服務，不經聊天模型", input: { hint: "圖片描述，可搭配 1 至 4 張相片" } },
        { name: "image-sources", description: "查看或設定本聊天允許使用的參考圖來源", input: { hint: "list、allow、remove、clear" } },
      );
    }
    this.update(chat, { sessionUpdate: "available_commands_update", availableCommands: commands });
    if (chat.items.length || chat.summary) this.emitUsage(chat);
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
        const orch = p._meta?.codeaw?.orchestratorSession;
        const isOrch = orch === true || (!!orch && typeof orch === "object");
        const orchObj = orch && typeof orch === "object" ? orch as Record<string, unknown> : undefined;
        const ticketId = typeof orchObj?.ticketId === "string" && orchObj.ticketId.trim() ? orchObj.ticketId.trim() : undefined;
        const parentSessionId = typeof orchObj?.parentSessionId === "string" && orchObj.parentSessionId.trim() ? orchObj.parentSessionId.trim() : undefined;
        const depth = typeof orchObj?.depth === "number" && Number.isInteger(orchObj.depth) && orchObj.depth > 0 ? orchObj.depth : undefined;
        const initialTitle = typeof orchObj?.title === "string" && orchObj.title.trim() ? orchObj.title.trim().slice(0, 120) : undefined;
        const chat: Chat = {
          id: crypto.randomUUID(), cwd: p.cwd || this.service.root, model: cfg.model, effort: cfg.effort, fast: cfg.fast, mode: cfg.mode,
          ...(isOrch ? { role: "orchestrator" as const } : {}),
          ...(ticketId ? { ticketId } : {}),
          ...(parentSessionId ? { parentSessionId } : {}),
          ...(depth ? { depth } : {}),
          ...(initialTitle ? { titled: true } : {}),
          items: [], created: nowIso(), servers: fromAcpServers(p.mcpServers), allowAlways: new Set(),
        };
        this.chats.set(chat.id, chat);
        this.save(chat);
        const setup = await this.setup(chat);
        if (initialTitle) this.update(chat, { sessionUpdate: "session_info_update", title: initialTitle });
        else if (isOrch) {
          chat.titled = true;
          this.save(chat);
          this.update(chat, { sessionUpdate: "session_info_update", title: ticketId ? `Orchestrator · ${ticketId}` : "Orchestrator Session" });
        }
        return setup as T;
      }
      const chat = this.chat(p.sessionId);
      if (method === "session/fork") {
        const msgId = p._meta?.jetbrains?.air?.fork?.messageId;
        let cut = chat.items.length;
        if (typeof msgId === "string" && msgId) {
          const index = chat.checkpoints?.[msgId];
          if (typeof index !== "number" || index < 0 || index > chat.items.length) {
            throw acp.RequestError.invalidRequest(undefined, "Cannot branch from this earlier message (history was compacted or predates fork support)");
          }
          cut = index;
        }
        const checkpoints: Record<string, number> = {};
        for (const [k, v] of Object.entries(chat.checkpoints ?? {})) if (v <= cut) checkpoints[k] = v;
        const forked: Chat = {
          id: crypto.randomUUID(), cwd: p.cwd || chat.cwd, model: chat.model, effort: chat.effort, fast: chat.fast, mode: chat.mode,
          items: structuredClone(chat.items.slice(0, cut)), checkpoints, calibration: chat.calibration ? { ...chat.calibration } : undefined,
          summary: chat.summary, titled: chat.titled, created: nowIso(), servers: fromAcpServers(p.mcpServers), allowAlways: new Set(),
        };
        this.chats.set(forked.id, forked);
        this.save(forked);
        return await this.setup(forked) as T;
      }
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
      if (method === "_session/steering") return await this.steer(chat, p.prompt, p._meta?.codeaw?.promptId) as T;
      throw acp.RequestError.methodNotFound(method);
    } finally {
      this.inflight--;
      this.lastUsed = Date.now();
    }
  }

  async notify(method: string, raw: unknown): Promise<void> {
    if (method === "session/cancel") this.chats.get((raw as any)?.sessionId)?.turn?.abort.abort();
  }

  private steer(chat: Chat, blocks: acp.ContentBlock[], promptId: string) {
    const pending = chat.turn?.steering;
    if (chat.turn?.abort.signal.aborted) return { outcome: "cancelled" };
    if (!pending || pending.size >= 32 || !promptId || !Array.isArray(blocks) || !blocks.length || blocks.some(b => b.type !== "text")) {
      return { outcome: "promptRequired" };
    }
    const text = textOf(blocks);
    if (!text || text.length > 16_000 || text.startsWith("/")) return { outcome: "promptRequired" };
    return new Promise(resolve => {
      pending.set(promptId, { text, settle: outcome => resolve({ outcome }) });
    });
  }

  cancelSteering(sessionId: string, promptId: string): boolean {
    const pending = this.chats.get(sessionId)?.turn?.steering;
    const item = pending?.get(promptId);
    if (!item) return false;
    pending!.delete(promptId);
    item.settle("cancelled");
    return true;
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

  private userContent(blocks: acp.ContentBlock[], wakeup?: WakeupMeta, images?: ImageTurn): InputContent[] {
    const content: InputContent[] = [];
    if (wakeup) {
      content.push({ type: "input_text", text: `[Wake-up: ${wakeup.label ?? "schedule"}]\n${wakeup.prompt ?? textOf(blocks)}` +
        (wakeup.silentAllowed ? `\n(You may stay silent: if nothing is worth the user's attention now, reply exactly ${SILENT}.)` : "") });
      return content;
    }
    let index = 0;
    for (const b of blocks as any[]) {
      if (b.type === "text" && b.text) content.push({ type: "input_text", text: b.text });
      else if (b.type === "image" && b.data) {
        const ref = images?.handles[index++];
        if (ref) content.push({ type: "input_text", text: "[image_create reference for this user turn: " + ref + "]" });
        content.push({ type: "input_image", image_url: `data:${b.mimeType || "image/png"};base64,${b.data}` });
      } else if (b.type === "resource_link") {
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

  /** Only replace stored turns after a successful, bounded summary. Otherwise
   * fitContext still trims the outbound request without losing the local history. */
  private async compact(chat: Chat, cut: number, model: string, signal: AbortSignal, fits: (summary: string) => boolean, workflow?: string): Promise<void> {
    if (!cut) return;
    const old = chat.items.slice(0, cut);
    // Avoid building an unbounded utility request for a long imported transcript.
    if (old.length > 2000) return;
    const content = compactionInput(old, chat.summary, workflow);
    if (estimateTokens(content) > Math.min(32000, this.service.config.contextWindowTokens - 4096)) return;
    try {
      const result = await this.service.client().stream({
        meter: chat.turn?.runtime, model, effort: "low", instructions: compactionPrompt(), maxOutputTokens: 1536, noRetry: true,
        input: [{ type: "message", role: "user", content }],
      }, {}, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
      if (!result.text.trim() || signal.aborted || result.incomplete) return;
      const summary = result.text.trim().slice(0, 8000);
      // A verbose summary must not evict any of the turns we chose to retain.
      if (!fits(summary)) return;
      chat.summary = summary;
      chat.items = chat.items.slice(cut);
      if (chat.checkpoints) {
        const next: Record<string, number> = {};
        for (const [k, v] of Object.entries(chat.checkpoints)) if (v > cut) next[k] = v - cut;
        chat.checkpoints = next;
      }
      this.save(chat);
      log.info(`compacted companion chat ${chat.id}: ${old.length} items summarized`);
    } catch (error) {
      if (error instanceof RuntimeDenied) throw error;
      if (!signal.aborted) log.warn("Compaction unavailable; using recent turns");
    }
  }

  homeTools() {
    const chat = this.chats.get(this.service.homeBackendId() ?? "");
    const disabled = this.service.config.disabledMcpServers;
    return { model: chat?.model, observed: chat?.observed?.filter(d => !disabled.includes(d.server ?? "") &&
      (this.service.config.importClaudeMcp || !d.id.startsWith("mcp:claude:"))) };
  }

  private async tools(chat: Chat, wakeup: boolean, paired: boolean, wakeupAllowedTools?: string[]): Promise<{ entries: Map<string, ToolEntry>; list: Tool[]; servers: Array<{ name: string; tools: number; instructions?: string }>; errors: string[] }> {
    const cfg = this.service.config;
    const disabled = new Set(cfg.disabledMcpServers);
    const defs = new Map<string, McpServerDef>();
    const safeWakeup = wakeup ? (wakeupAllowedTools ?? []) : [];
    // Never start an external MCP process on behalf of a timer. If a user
    // explicitly whitelisted read-only bridge codeaw tools on a schedule/task,
    // only connect this chat's own in-process bridge codeaw endpoint.
    if (!wakeup) {
      if (cfg.importClaudeMcp) for (const d of claudeMcpServers(chat.cwd)) defs.set(d.name, d);
      for (const d of fromConfigServers(cfg.mcpServers)) defs.set(d.name, d);
      for (const d of chat.servers) defs.set(d.name, d);
    } else if (safeWakeup.some(t => t.startsWith("mcp__codeaw__"))) {
      for (const d of chat.servers) if (d.source === "chat" && d.name === "codeaw") defs.set(d.name, d);
    }
    const wanted = [...defs.values()].filter((d) => !disabled.has(d.name));
    const { connections, errors } = wanted.length ? await this.service.hub.connect(wanted) : { connections: [], errors: [] };
    const allowOrch = cfg.orchestratorMode && (paired || (chat.role === "orchestrator" && (chat.depth ?? 0) < 2));
    const baseNative = wakeup
      ? builtinTools(this.service.fetchImpl, safeWakeup.some(t => t === "git_pr_workflow" || t === "board_ticket" || t === "inbox_manage"), false)
      : paired
      ? builtinTools(this.service.fetchImpl, allowOrch, !!this.service.channels.statuses().length, cfg.toolGroups)
      : builtinTools(this.service.fetchImpl, allowOrch, false, cfg.toolGroups);
    const native = baseNative.filter(tool =>
      ((tool.name !== "memory_share" && tool.name !== "memory_handoff") || (!chat.transient && this.service.manager?.memoryEnabled)) &&
      (tool.name !== "image_create" || (chat.turn?.images && imageEndpoint(cfg))) &&
      (tool.name !== "persona_update" || chat.turn?.persona));
    const { entries, list, collisions } = toolRegistry(native, connections, chat.model, wakeup, cfg.protocol === "responses", safeWakeup);
    if (collisions.size) errors.push(`Excluded ${collisions.size} ambiguous MCP tool names`);
    if (!wakeup) chat.observed = [...entries.values()].filter(e => e.source === "mcp").map(e => e.descriptor);
    const servers = connections.map(conn => ({ name: conn.def.name, tools: conn.tools.length,
      instructions: conn.def.name === "codeaw" ? undefined : conn.instructions }));
    return { entries, list, servers, errors };
  }

  private display(entry: ToolEntry | undefined, name: string, args: any, chat: Chat): { title: string; kind: acp.ToolKind; locations?: acp.ToolCallLocation[] } {
    if (!entry) return { title: name, kind: "other" };
    if (entry.source === "builtin") {
      const ctx = { cwd: chat.cwd } as ToolContext;
      return { title: entry.tool.title(args), kind: entry.tool.kind, ...(entry.tool.locations ? { locations: entry.tool.locations(args, ctx) } : {}) };
    }
    return { title: `${entry.server} · ${entry.tool}`, kind: entry.descriptor.effects.includes("read") ? "read" : "other" };
  }

  private async approve(chat: Chat, toolCallId: string, entry: ToolEntry, shown: { title: string; kind: acp.ToolKind }, args: unknown, signal: AbortSignal, operationId?: string): Promise<boolean> {
    const oneShot = entry.descriptor.approval === "always" ||
      (entry.descriptor.id === "native:shell" && (args as { background?: unknown } | null)?.background === true);
    if (chat.transient && entry.descriptor.effects.every(e => e === "read" || e === "network")) return true;
    if (!oneShot && (chat.mode === "full" || entry.descriptor.approval === "none")) return true;
    const remember = !oneShot && entry.source === "builtin";
    const key = entry.descriptor.id;
    if (remember && chat.allowAlways.has(key)) return true;
    this.release(chat);
    const response = await this.handlers.onPermission(this.id, {
      sessionId: chat.id,
      _meta: { codeaw: { operationId, capability: entry.descriptor.capability, effects: entry.descriptor.effects } },
      toolCall: { toolCallId, title: shown.title, kind: shown.kind, status: "pending", _meta: { codeaw: { capability: entry.descriptor.capability, effects: entry.descriptor.effects } }, rawInput: args as any },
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

  private async runTool(chat: Chat, call: { callId: string; name: string; arguments: string }, entries: Map<string, ToolEntry>, signal: AbortSignal, written: Set<string>, directImage = false): Promise<InputItem> {
    const toolCallId = call.callId || "t_" + crypto.randomBytes(5).toString("hex");
    let args: any = {};
    let parseError: string | undefined;
    try { args = call.arguments ? JSON.parse(call.arguments) : {}; } catch (error) { parseError = `Invalid JSON arguments: ${(error as Error).message}`; }
    let entry = entries.get(call.name);
    if (!args || typeof args !== "object" || Array.isArray(args)) { parseError = "Arguments must be an object"; args = {}; }
    if (entry) entry = { ...entry, descriptor: descriptorForAction(entry.descriptor, args.action) };
    let updatePersona: ToolContext["updatePersona"];
    if (entry?.descriptor.id === "native:persona_update") {
      try {
        const turn = chat.turn!;
        const sessionId = extId(this.id, chat.id);
        const active = () => !this.service.config.paused && !signal.aborted &&
          this.service.manager?.isPairedCompanionTurn(sessionId, turn.runtime.runId);
        if (!active() || !turn.persona || turn.personaAttempted) throw new Error("Only one persona edit per paired turn");
        args = preparePersonaPatch(args, turn.persona, this.service.config.apiKey);
        turn.personaAttempted = true;
        const revision = personaRevision(turn.persona);
        updatePersona = () => {
          if (!active()) return { text: "Persona update cancelled", isError: true };
          try {
            this.service.configure({ persona: args, personaRevision: revision });
          } catch {
            return { text: "Could not save the persona. Check for concurrent edits before trying again.", isError: true };
          }
          return { text: "Persona saved for all companion chats from the next turn." };
        };
      } catch (error) {
        args = {};
        parseError = (error as Error).message;
      }
    }
    let image: PreparedImage | undefined;
    if (entry?.descriptor.id === "native:image_create") {
      try {
        if (!chat.turn?.images) throw new Error("生圖只接受本人即時傳送的文字和新附相片。");
        image = await chat.turn.images.prepare(args);
      } catch (error) {
        // Do not put invalid paths, secrets, bytes or arbitrary fields in the event log.
        args = {};
        parseError = (error as Error).message;
      }
    }
    const shown = this.display(entry, call.name, args, chat);
    if (image) shown.title = image.title;
    if (entry?.descriptor.id === "bridge:show_files") shown.title = "Publish files to paired devices · show_files";
    this.emit(chat, { sessionUpdate: "tool_call", toolCallId, ...shown, status: "pending", rawInput: args,
      ...(entry && { _meta: { codeaw: { effects: entry.descriptor.effects, capability: entry.descriptor.capability } } }) });
    const runtime = chat.turn!.runtime;
    let operation: ReturnType<RunContext["prepare"]> | undefined;
    let finishing = false;
    const finish = (out: ToolOutput, uncertain = false): InputItem => {
      finishing = true;
      operation?.finish(!out.isError, uncertain);
      this.emit(chat, { sessionUpdate: "tool_call_update", toolCallId, status: out.isError ? "failed" : "completed", content: this.toAcpContent(out), rawOutput: { text: clip(out.text, 4000), ...(out.source && { source: out.source }) } as any });
      const text = clip(out.text, MAX_TOOL_TEXT) || (out.isError ? "Error" : "Done");
      const output: string | InputContent[] = out.images?.length
        ? [{ type: "input_text", text }, ...out.images.map((img) => ({ type: "input_image" as const, image_url: `data:${img.mimeType};base64,${img.data}` }))]
        : out.isError ? `Error: ${text}` : text;
      return { type: "function_call_output", call_id: call.callId, output };
    };
    if (parseError) return finish({ text: parseError, isError: true });
    if (!entry) return finish({ text: `Unknown tool ${call.name}`, isError: true });
    if (chat.transient && entry.descriptor.effects.some(e => e !== "read" && e !== "network")) {
      return finish({ text: "Scheduled wake-ups only allow read-only actions of whitelisted tools.", isError: true });
    }
    try {
      const { descriptor } = entry;
      const resolve: ToolContext["filePath"] = (input, write) => this.service.filePaths(chat.cwd)(input, write);
      if (entry.source === "mcp" || descriptor.effects.some(effect => effect !== "read")) {
        const resources = entry.source === "builtin" ? entry.tool.resources : undefined;
        let target = resources ? () => resources(args, resolve) : undefined;
        if (descriptor.id === "bridge:show_files") target = () => {
          if (!Array.isArray(args.files) || !args.files.length) throw new Error("Missing files");
          return args.files.map((f: any) => resolve(typeof f === "string" ? f : f?.path));
        };
        operation = runtime.prepare(toolCallId, descriptor.id, [descriptor.version, args], target);
      }
      if (!(directImage && image) && !await this.approve(chat, toolCallId, entry, shown, args, signal, operation?.id)) return finish({ text: "The user declined this action.", isError: true });
      if (signal.aborted) return finish({ text: "Cancelled", isError: true });
      const liveConfig = this.service.config;
      const workflow = descriptor.capability.startsWith("orchestrator.");
      if (!this.service.enabled || !liveConfig.apiKey || (!chat.transient && workflow && (!liveConfig.orchestratorMode || liveConfig.paused)) ||
        (descriptor.id === "native:channel_send" && liveConfig.paused) ||
        (entry.source === "mcp" && (!entry.conn.alive || liveConfig.disabledMcpServers.includes(entry.server) ||
        (entry.conn.def.source === "claude" && !this.service.config.importClaudeMcp)))) {
        return finish({ text: "Tool no longer available", isError: true });
      }
      operation?.dispatch();
      this.emit(chat, { sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" });
      if (entry.source === "builtin") {
        const ctx: ToolContext = {
          cwd: chat.cwd, filePath: this.service.filePaths(chat.cwd), runId: runtime.runId, sessionId: extId(this.id, chat.id), signal, scheduled: chat.transient, memory: this.service.memory, scheduler: this.service.scheduler,
          skillsRoot: this.service.root,
          ...(!chat.transient && this.service.manager?.memoryEnabled && { everyone: async (tool: string, args: Record<string, unknown>) => {
            try { return await this.service.manager!.mcpMemory(extId(this.id, chat.id), tool, args); }
            catch (error) { throw error instanceof ToolError ? new ToolFailure(error.message) : error; }
          } }),
          autoApproveMemory: !chat.turn?.readWeb && liveConfig.autoApproveMemory && this.service.manager?.isPairedCompanionTurn(extId(this.id, chat.id), runtime.runId),
          ...(workflow && { orchestrator: this.service.orchestrator, orchestratorHost: this.service.orchestratorHost, modelMeter: runtime }),
          ...(descriptor.id === "native:channel_send" && { channels: this.service.channels }),
          homeSessionId: this.service.homeSessionId(), createImage: image?.run, updatePersona,
          art: chat.transient ? undefined : this.service.artContext(extId(this.id, chat.id)),
          onMemoryProposal: chat.transient ? undefined : (proposal) => {
            this.service.manager?.showCard(extId(this.id, chat.id), {
              kind: "companion_memory_proposal", proposalId: proposal.id, op: proposal.op, name: proposal.name,
              ...(proposal.description ? { description: proposal.description } : {}),
              ...(proposal.memoryType ? { memoryType: proposal.memoryType } : {}),
              ...(proposal.body ? { body: proposal.body } : {}),
              ...(proposal.when ? { when: proposal.when } : {}),
            });
          },
          onScheduleDraft: chat.transient ? undefined : (draft) => {
            this.service.manager?.showCard(extId(this.id, chat.id), {
              kind: "companion_schedule_draft", scheduleId: draft.id, reviewId: draft.reviewId,
              label: draft.label, whenText: draft.whenText, prompt: draft.prompt, silentAllowed: draft.silentAllowed,
            });
          },
          progress: (text) => this.emit(chat, { sessionUpdate: "tool_call_update", toolCallId, content: [{ type: "content", content: { type: "text", text: "```\n" + clip(text.trim(), 8000) + "\n```" } }] }),
        };
        const out = await entry.tool.run(args, ctx);
        if (entry.tool.name === "memory_write" && !out.isError && typeof args.name === "string") written.add(args.name);
        if (entry.tool.name.startsWith("schedule_") && !out.isError) this.service.schedulesChanged();
        return finish(out);
      }
      if (descriptor.id === "bridge:show_files") {
        args = { ...args, files: args.files.map((f: any) => typeof f === "string" ? { path: resolve(f) } : { ...f, path: resolve(f.path) }) };
      }
      const result = await entry.conn.call(entry.tool, args, signal);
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
    const channel = ["telegram", "discord", "imessage"].includes(meta.inboundChannel) ? meta.inboundChannel as string : undefined;
    const channelAssistant = !!channel && meta.channelAccessMode === "assistant";
    if (this.service.config.paused || !this.service.enabled) {
      if (wakeup) return { stopReason: "cancelled" };
      throw acp.RequestError.invalidRequest(undefined, "夥伴已暫停，請到「任務」重新啟用。");
    }
    if (wakeup?.scheduleId) {
      // A queued reminder can outlive its schedule or be disabled while waiting.
      const current = this.service.scheduler.get(wakeup.scheduleId);
      if (!this.service.enabled || !current || current.reviewId || current.prompt !== wakeup.prompt ||
          (wakeup.wasEnabled && !current.enabled)) return { stopReason: "cancelled" };
    }
    const runtime = this.service.manager?.companionContext(extId(this.id, chat.id), meta.runId);
    if (!runtime) throw new RuntimeDenied("No active runtime");
    const deviceTurn = meta.pairedPrompt === true || meta.queuedDevicePrompt === true;
    chat.turn = { runtime, abort, ...(!wakeup && !channel && (deviceTurn || chat.role === "orchestrator") && { steering: new Map() }),
      ...(wakeup?.silentAllowed ? { hold: [] } : {}) };
    // Keep cancellation and delivery on the target session, but never send or
    // persist the target transcript, summary or calibration in a timer run.
    const target = chat;
    if (wakeup) chat = { ...target, transient: true, items: [], summary: undefined, calibration: undefined, titled: true };
    if (channel) chat = { ...target, transient: true, items: [...target.channelItems ?? []], summary: undefined, calibration: undefined };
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
      const sessionId = extId(this.id, chat.id);
      const paired = !wakeup && this.service.manager?.isPairedCompanionTurn(sessionId, runtime.runId);
      const literal = blocks.length === 1 && blocks[0].type === "text" ? blocks[0].text : undefined;
      if (paired && literal !== undefined) {
        const before = this.service.config;
        const direct = directPersonaPatch(literal, before.persona);
        if (direct !== undefined) {
          let text = directPersonaHelp;
          if (direct && !signal.aborted) {
            try {
              const persona = preparePersonaPatch(direct, before.persona, before.apiKey);
              this.service.configure({ persona, personaRevision: personaRevision(before.persona) });
              text = "已儲存你指定的角色設定，下個回合起套用到所有夥伴聊天。";
            } catch (error) {
              text = (error as Error).message === "No persona changes"
                ? "角色設定已經是這樣，不用重存。"
                : "未儲存角色設定。請檢查欄位長度或是否有其他裝置同時編輯；請勿把金鑰寫進角色設定。";
            }
          }
          if (signal.aborted) return { stopReason: "cancelled" };
          this.emit(chat, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
          return { stopReason: "end_turn" };
        }
      }
      const images = !wakeup && this.service.manager?.canUseImages(sessionId, runtime.runId)
        ? new ImageTurn(this.service, sessionId, runtime, signal, blocks, chat.cwd) : undefined;
      target.turn!.images = images;
      // Parse only the paired user's actual command, never model text, tool
      // arguments, file contents or a second block obtained via an @mention.
      if (!channel && !wakeup && /^\/compact(?:\s|$)/i.test(textOf(blocks))) {
        const arg = textOf(blocks).replace(/^\/compact\s*/i, "").trim().toLowerCase();
        const beforeTokens = estimateTokens(chat.items) + (chat.summary ? estimateTokens(chat.summary) : 0);
        const userIndices = chat.items.map((item, i) => item.type === "message" && item.role === "user" ? i : -1).filter(i => i >= 0);
        const cut = arg === "all" ? chat.items.length
          : userIndices.length > 2 ? userIndices[userIndices.length - 2]
          : userIndices.length > 1 ? userIndices[userIndices.length - 1]
          : chat.items.length;
        let text: string;
        if (!cut) {
          text = "目前對話沒有可壓縮的較早內容。";
        } else {
          const compactModel = this.service.config.utilityModel?.trim() || chat.model;
          const prevLen = chat.items.length;
          await this.compact(chat, cut, compactModel, signal, () => true, this.service.config.orchestratorMode ? this.service.orchestrator.contextSummary() : undefined);
          if (signal.aborted) return { stopReason: "cancelled" };
          if (chat.items.length < prevLen) {
            const afterTokens = estimateTokens(chat.items) + (chat.summary ? estimateTokens(chat.summary) : 0);
            this.emitUsage(chat, afterTokens);
            text = `已壓縮 ${prevLen - chat.items.length} 筆較早紀錄成摘要（使用 ${compactModel}），估算上下文約 ${beforeTokens} → ${afterTokens} tokens。`;
          } else {
            text = "壓縮未完成（模型未回傳完整摘要或內容超出單次摘要上限），已保留原本對話紀錄。";
          }
        }
        const msgId = "m_" + crypto.randomUUID();
        this.emit(chat, { sessionUpdate: "agent_message_chunk", messageId: msgId, content: { type: "text", text } } as any);
        return { stopReason: "end_turn" };
      }
      if (!channel && !wakeup && /^\/image-sources(?:\s|$)/i.test(textOf(blocks))) {
        const help = "請直接傳送 /image-sources，不支援排隊、引述或夾帶附件。";
        const text = images && blocks.length === 1 && blocks[0].type === "text"
          ? handleImageSourcesCommand(blocks[0].text.trim(), { service: this.service, sessionId, runId: runtime.runId,
              cwd: chat.cwd, signal }) ?? help : help;
        this.emit(chat, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
        return { stopReason: "end_turn" };
      }
      const command = !channel && !wakeup && /^\/(?:image|畫圖)(?:\s|$)/i.exec(textOf(blocks));
      if (command) {
        const prompt = textOf(blocks).slice(command[0].length).trim();
        let text = "用法：/image 圖片描述。送出即產生一張圖片，可能計費；可附 1 至 4 張相片作為參考。";
        if (!images) text = "僅接受本人即時傳送的文字和新附相片，請重新附上圖片。";
        else if (prompt && blocks.filter(b => b.type === "text").length === 1) {
          runtime.beforeTools(1);
          const { entries } = toolRegistry(this.builtins, [], chat.model, false);
          const output = await this.runTool(chat, { name: "image_create", callId: "img_" + crypto.randomUUID(),
            arguments: JSON.stringify({ prompt, references: images.handles }) }, entries, signal, written, true);
          if (output.type === "function_call_output" && typeof output.output === "string") text = output.output;
        }
        if (signal.aborted) return { stopReason: "cancelled" };
        this.emit(chat, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
        return { stopReason: "end_turn" };
      }
      if (channelAssistant) {
        const rawLine = textOf(blocks).replace(/^\[[^\]]+\]\n?/, "").trim();
        if (/^\/tasks\b/i.test(rawLine)) {
          const active = this.service.tasks.list().filter(t => t.state === "active");
          const reply = active.length
            ? "可執行的已核准任務：\n" + active.map(t => `- ${t.label}（/run ${t.label}）`).join("\n")
            : "目前沒有啟用中的任務。";
          this.emit(chat, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } });
          return { stopReason: "end_turn", _meta: { codeaw: { channelReply: reply } } };
        }
        const runCmd = /^\/run\s+(.+)$/i.exec(rawLine);
        if (runCmd) {
          const query = runCmd[1].trim().toLowerCase();
          const match = this.service.tasks.list().find(t => t.state === "active" && (t.id.toLowerCase() === query || t.label.toLowerCase() === query));
          let reply: string;
          if (!match) reply = `找不到啟用中的任務「${runCmd[1].trim()}」。輸入 /tasks 查看可用清單。`;
          else {
            try {
              const attempt = await this.service.tasks.run(match.id, crypto.randomUUID());
              reply = `已觸發任務「${match.label}」（狀態：${attempt.status}）。`;
            } catch (err) {
              reply = `無法執行任務「${match.label}」：${(err as Error).message}`;
            }
          }
          this.emit(chat, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } });
          return { stopReason: "end_turn", _meta: { codeaw: { channelReply: reply } } };
        }
      }
      if (!chat.titled) {
        chat.titled = true;
        const title = isHome ? this.service.config.persona.name : textOf(blocks).replace(/\s+/g, " ").slice(0, 60);
        if (title) this.update(chat, { sessionUpdate: "session_info_update", title });
      }
      this.pruneImages(chat);
      chat.items.push({ type: "message", role: "user", content: this.userContent(blocks, wakeup, images) });
      this.save(chat);
      const config = this.service.config;
      if (paired) {
        chat.turn!.persona = config.persona;
      }
      const channelTools = channelAssistant
        ? ["board_ticket", "inbox_manage", "search_web", "mcp__codeaw__get_cpa_quota", "mcp__codeaw__list_conversations", "mcp__codeaw__follow_conversation"]
        : undefined;
      let { entries, list, servers, errors } = channel && !channelAssistant
        ? { entries: new Map<string, ToolEntry>(), list: [], servers: [], errors: [] }
        : await this.tools(chat, !!wakeup || channelAssistant, deviceTurn, wakeup?.allowedTools ?? channelTools);
      const canDelegate = [...entries.values()].some(e => e.descriptor.id === "bridge:create_conversation");
      const orchestratorTools = !wakeup && !channel && entries.has("board_ticket");
      const orchestratorSummary = orchestratorTools ? this.service.orchestrator.contextSummary() : undefined;
      const configuredSteps = this.service.config.maxSteps;
      const maxSteps = wakeup ? Math.min(8, configuredSteps ?? 8) : channelAssistant ? 6 : configuredSteps ?? Infinity;
      const session = wakeup || channel ? "" : extId(this.id, chat.id);
      const window = wakeup || channel ? Math.min(32768, config.contextWindowTokens) : config.contextWindowTokens;
      const scale = () => chat.calibration?.model === chat.model ? chat.calibration.scale : 1;
      const context = {
        config: { ...config, orchestratorMode: orchestratorTools, autoApproveMemory: !!paired && config.autoApproveMemory },
        profile: wakeup || channel ? "" : this.service.memory.profile().slice(0, 4000),
        orchestratorSummary, orchestratorTools,
        isOrchestratorSession: chat.role === "orchestrator",
        ticketId: chat.ticketId,
        memoryIndex: channel && !channelAssistant ? "" : this.service.memory.relevant(wakeup?.prompt ?? textOf(blocks), session, wakeup || channelAssistant ? 6 : 12),
        upcoming: channel && !channelAssistant ? "" : this.service.upcomingText(session), cwd: chat.cwd, hostName: this.service.hostName, isHome,
        servers, serverErrors: errors, canDelegate, wakeup: !!wakeup || channelAssistant, wakeupAllowedTools: wakeup?.allowedTools ?? channelTools,
        webSearch: !channel && !wakeup && config.protocol === "responses" && supportsWebSearch(chat.model),
      };
      let instructions = channel && !channelAssistant
        ? `You are Orchestrator, Codeaw's assistant replying over ${channel}. Answer the incoming message in the user's language. Keep it concise and natural. You only have this channel conversation; do not claim you accessed private chats, files or tools.`
        : channelAssistant
        ? `${systemPrompt({ ...context, summary: undefined })}\n\n# External channel (${channel})\nYou are replying over ${channel} in read-only assistant mode. Keep replies concise for messaging apps. You can use the granted read-only tools to check schedules, memory, quotas, conversations or board tickets, and remind the user they can send /tasks or /run <name> to trigger pre-approved tasks.`
        : systemPrompt({ ...context, summary: chat.summary });
      const shedToFit = (items: InputItem[]) => {
        if (tryFitContext(items, instructions, list, window, scale())) return;
        if (entries.has("board_ticket")) {
          entries = new Map([...entries].filter(([, entry]) => !entry.descriptor.capability.startsWith("orchestrator.")));
          list = list.filter(tool => tool.type !== "function" || entries.has(tool.name));
          context.config.orchestratorMode = context.orchestratorTools = false;
          context.orchestratorSummary = undefined;
          instructions = systemPrompt({ ...context, summary: chat.summary });
          if (tryFitContext(items, instructions, list, window, scale())) return;
        }
        if (!wakeup && !channel) {
          entries = new Map([...entries].filter(([, entry]) =>
            !["native:data_script", "native:python", "native:node", "native:search_web"].includes(entry.descriptor.id)));
          list = list.filter(tool => tool.type !== "function" || entries.has(tool.name));
          if (tryFitContext(items, instructions, list, window, scale())) return;
          // Hints on single arguments go before whole abilities do; the descriptions and limits of the tools stay.
          list = list.map(tool => tool.type === "function" ? { ...tool, parameters: withoutHints(tool.parameters) } : tool);
          if (tryFitContext(items, instructions, list, window, scale())) return;
          entries = new Map([...entries].filter(([, entry]) => !entry.descriptor.capability.startsWith("companion.art.")));
          list = list.filter(tool => tool.type !== "function" || entries.has(tool.name));
        }
      };
      if (!channel) shedToFit(chat.items);
      const utilityModel = config.utilityModel?.trim();
      if (!channel && !wakeup && utilityModel) {
        const { start } = fitContext(chat.items, instructions, list, window, scale());
        if (start) {
          await this.compact(chat, start, utilityModel, signal, summary => {
            const candidate = systemPrompt({ ...context, summary });
            return (tryFitContext(chat.items, candidate, list, window, scale())?.start ?? chat.items.length) <= start;
          }, orchestratorSummary);
          instructions = systemPrompt({ ...context, summary: chat.summary });
        }
      }
      let awaitingToolAnswer = false;
      let deferSteering = false;
      for (let step = 0; step < maxSteps; step++) {
        if (signal.aborted) break;
        const steering = chat.turn?.steering;
        let steeredItems: InputItem[] | undefined;
        if (step && !deferSteering && steering?.size) {
          const items: InputItem[] = [...chat.items, ...[...steering.values()].map(({ text }): InputItem =>
            ({ type: "message", role: "user", content: text }))];
          const before = chat.items.findLastIndex(item => item.type === "message" && item.role === "user");
          const candidate = tryFitContext(items, instructions, list, window, scale());
          if (candidate && candidate.start <= before) steeredItems = items;
          else {
            if (!awaitingToolAnswer) break;
            deferSteering = true;
          }
        }
        if (!channel) shedToFit(steeredItems ?? chat.items);
        const fitted = fitContext(steeredItems ?? chat.items, instructions, list, window, scale());
        const meter = steeredItems ? {
          beforeModel: () => {
            runtime.beforeModel();
            if (!steeredItems) return;
            chat.items = steeredItems;
            steeredItems = undefined;
            this.save(chat);
            for (const item of steering!.values()) item.settle("injected");
            steering!.clear();
          },
          afterModel: (tokens?: number) => runtime.afterModel(tokens),
        } : runtime;
        let stepText = "";
        const stepMsgId = "m_" + crypto.randomUUID();
        const webCalls = new Set<string>();
        const result = await this.service.client().stream({
          meter, model: chat.model, input: fitted.input, tools: list, effort: chat.effort, fast: chat.fast,
          instructions: fitted.start ? `${instructions}\nOlder turns were omitted for space. Ask if missing details matter.` : instructions,
          maxOutputTokens: fitted.reserve, cacheKey: wakeup ? `codeaw-schedule-${wakeup.scheduleId ?? chat.id}` : `codeaw-${chat.id}`,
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
            this.emit(chat, { sessionUpdate: "agent_message_chunk", messageId: stepMsgId, content: { type: "text", text: delta } } as any);
          },
          onReasoning: (delta) => this.emit(chat, { sessionUpdate: "agent_thought_chunk", messageId: stepMsgId, content: { type: "text", text: delta } } as any),
          onServerTool: (e) => {
            if (chat.turn) chat.turn.readWeb = true;
            if (!webCalls.has(e.id)) {
              runtime.beforeTools(1);
              webCalls.add(e.id);
              this.emit(chat, { sessionUpdate: "tool_call", toolCallId: `ws_${e.id}`, title: "Web search", kind: "fetch", status: "in_progress" });
            }
            if (e.status !== "in_progress") this.emit(chat, { sessionUpdate: "tool_call_update", toolCallId: `ws_${e.id}`, status: e.status, ...(e.detail ? { title: `Web search: ${e.detail}`.slice(0, 200) } : {}) });
          },
        }, signal);
        for (const [k, v] of Object.entries(result.usage ?? {})) (usage as any)[k] += v;
        const measured = result.usage?.inputTokens;
        if (measured && Number.isSafeInteger(measured) && measured > fitted.estimated && measured <= window) {
          chat.calibration = { model: chat.model, scale: Math.max(scale(), measured / fitted.estimated) };
        }
        chat.items.push(...result.items);
        if (!chat.transient) {
          (chat.checkpoints ??= {})[stepMsgId] = chat.items.length;
          this.emitUsage(chat, measured || fitted.estimated);
        }
        awaitingToolAnswer = result.calls.length > 0;
        if (stepText) finalText = stepText;
        this.save(chat);
        if (channel && !channelAssistant) {
          if (result.calls.length || result.incomplete) { blocked = true; finalText = ""; }
          else if (!signal.aborted) target.channelItems = chat.items.filter(item => item.type === "message").slice(-16);
          break;
        }
        if (channelAssistant && !result.calls.length) {
          if (result.incomplete) { blocked = true; finalText = ""; }
          else if (!signal.aborted) target.channelItems = chat.items.filter(item => item.type === "message").slice(-16);
          break;
        }
        if (!result.calls.length) {
          if (result.incomplete && wakeup) blocked = true;
          if (result.incomplete) this.emit(chat, { sessionUpdate: "agent_message_chunk", messageId: stepMsgId, content: { type: "text", text: `\n\n（回答被截斷：${result.incomplete}）` } } as any);
          if (!result.incomplete && step + 1 < maxSteps && !deferSteering && steering?.size) continue;
          break;
        }
        // A partial "[silent]" before tool calls is not an answer; the next step decides.
        held = "";
        // Check the turn is still active and record the batch before launching siblings.
        runtime.beforeTools(result.calls.length);
        // Gate memory writes before launching any sibling of a potential web read.
        if (chat.turn && result.calls.some(call => call.name === "fetch_url" || call.name === "web_search" || call.name === "search_web")) {
          chat.turn.readWeb = true;
        }
        const outputs = await Promise.allSettled(result.calls.map(call => this.runTool(chat, call, entries, signal, written)));
        chat.items.push(...outputs.map(output => {
          if (output.status === "rejected") throw output.reason;
          return output.value;
        }));
        if (!chat.transient) (chat.checkpoints ??= {})[stepMsgId] = chat.items.length;
        this.save(chat);
        if (wakeup && result.calls.some((call) => !entries.has(call.name))) {
          // Do not let a model retry a policy denial or hide it in a silent check-in.
          this.release(chat);
          this.update(chat, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n排程要求使用未授權的工具，已阻擋並停止本次執行。" } });
          blocked = true;
          silentGate = false;
          break;
        }
        if (step === maxSteps - 1 && wakeup) blocked = true;
        if (step === maxSteps - 1) this.emit(chat, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n\n（已達到這個回合的步驟上限，先停在這裡。）" } });
      }
      if (silentGate && held.trim().toLowerCase() === SILENT) silent = true;
      else if (silentGate && !held.trim() && !finalText.trim()) silent = true;
      else {
        this.release(chat);
        if (held) this.update(chat, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: held } });
      }
      if (signal.aborted) return { stopReason: "cancelled" };
      if (!channel && !wakeup && !blocked) void this.service.afterTurn(chat.id, textOf(blocks), finalText, written, runtime.runId, !!paired && !chat.turn?.readWeb);
      return {
        stopReason: "end_turn",
        usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, totalTokens: usage.totalTokens, thoughtTokens: usage.reasoningTokens, cachedReadTokens: usage.cachedTokens },
        ...(blocked || silent || channel ? { _meta: { codeaw: blocked ? { blocked: true } : silent ? { silent: true } : { channelReply: finalText } } } : {}),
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
      for (const item of target.turn?.steering?.values() ?? []) item.settle(signal.aborted ? "cancelled" : "promptRequired");
      target.turn = undefined;
      this.save(channel ? target : chat);
    }
  }
}

export { memoryExtractionPrompt };
