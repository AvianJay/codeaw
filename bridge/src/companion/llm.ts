/**
 * A small streaming client for OpenAI's Responses API (`POST <base>/responses`), which
 * CLIProxyAPI also offers for Claude, Gemini and other models it translates.
 */

import { chatBody, readChat } from "./chat-completions.js";

export type InputContent =
  | { type: "input_text"; text: string }
  | { type: "input_image"; image_url: string; detail?: "auto" | "low" | "high" }
  | { type: "output_text"; text: string };

export type InputItem =
  | { type: "message"; role: "user" | "assistant" | "system" | "developer"; content: string | InputContent[] }
  | { type: "function_call"; call_id: string; name: string; arguments: string }
  | { type: "function_call_output"; call_id: string; output: string | InputContent[] };

export interface FunctionTool {
  type: "function";
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  strict?: boolean;
}
export type Tool = FunctionTool | { type: "web_search" };

export interface FunctionCall { callId: string; name: string; arguments: string }

export interface Usage { inputTokens: number; outputTokens: number; cachedTokens: number; reasoningTokens: number; totalTokens: number }

export interface TurnResult {
  text: string;
  calls: FunctionCall[];
  /** Items to append to the conversation, in the order the model produced them. */
  items: InputItem[];
  usage?: Usage;
  incomplete?: string;
}

export interface StreamHandlers {
  onText?(delta: string): void;
  onReasoning?(delta: string): void;
  /** A server-side tool such as web search started or finished. */
  onServerTool?(event: { id: string; name: string; status: "in_progress" | "completed" | "failed"; detail?: string }): void;
}

export interface ResponsesRequest {
  meter?: { beforeModel(): void; afterModel(tokens?: number): void };
  model: string;
  instructions?: string;
  input: InputItem[];
  tools?: Tool[];
  effort?: string;
  fast?: boolean;
  cacheKey?: string;
  maxOutputTokens?: number;
  /** Background jobs can disable retries independently of interactive requests. */
  noRetry?: boolean;
}

export class LlmError extends Error {
  constructor(message: string, readonly status?: number, readonly retryable = false) { super(message); }
}

export interface LlmOptions {
  protocol?: "responses" | "chat";
  baseUrl: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
  /** Attempts for 429 / 5xx / network failures before any output arrived. */
  attempts?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** `https://host` and `https://host/` mean `https://host/v1`; anything with a path is used as given. */
export function apiBase(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  let url: URL;
  try { url = new URL(trimmed); }
  catch { throw new LlmError("Invalid companion baseUrl"); }
  if (url.pathname === "" || url.pathname === "/") return `${trimmed}/v1`;
  return trimmed;
}

export class ResponsesClient {
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: LlmOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private redact(text: string): string {
    return this.opts.apiKey ? text.replaceAll(this.opts.apiKey, "[REDACTED]") : text;
  }

  async models(signal?: AbortSignal): Promise<string[]> {
    const res = await this.fetchImpl(`${apiBase(this.opts.baseUrl)}/models`, {
      headers: { ...this.headers(), Accept: "application/json" }, redirect: "error", signal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new LlmError(`Model list failed (HTTP ${res.status})`, res.status);
    }
    const reader = res.body?.getReader();
    if (!reader) throw new LlmError("Empty model list response");
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 4 * 1024 * 1024) {
        await reader.cancel();
        throw new LlmError("Model list exceeds 4 MiB");
      }
      chunks.push(value);
    }
    let body: any;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { throw new LlmError("Invalid model list"); }
    const data = Array.isArray(body) ? body : body?.data ?? body?.models;
    if (!Array.isArray(data)) throw new LlmError("Invalid model list");
    const ids = new Set<string>();
    for (const entry of data) {
      const id = typeof entry === "string" ? entry : entry?.id;
      if (typeof id === "string" && id.trim() && id.length < 200 && !/[\x00-\x1f\x7f]/.test(id)
          && !id.includes(this.opts.apiKey)) ids.add(id.trim());
    }
    return [...ids];
  }

  private headers(): Record<string, string> {
    return { Authorization: `Bearer ${this.opts.apiKey}`, "Content-Type": "application/json", Accept: "text/event-stream" };
  }

  /** Streams one model response. Retries only while nothing has been emitted yet. */
  async stream(req: ResponsesRequest, handlers: StreamHandlers = {}, signal?: AbortSignal): Promise<TurnResult> {
    const body: Record<string, unknown> = this.opts.protocol === "chat" ? chatBody(req) : {
      model: req.model,
      input: req.input,
      stream: true,
      store: false,
      ...(req.instructions ? { instructions: req.instructions } : {}),
      ...(req.tools?.length ? { tools: req.tools, tool_choice: "auto", parallel_tool_calls: true } : {}),
      ...(req.effort && req.effort !== "default" ? { reasoning: { effort: req.effort, summary: "auto" } } : {}),
      ...(req.fast ? { service_tier: "priority" } : {}),
      ...(req.cacheKey ? { prompt_cache_key: req.cacheKey } : {}),
      ...(req.maxOutputTokens ? { max_output_tokens: req.maxOutputTokens } : {}),
    };
    const attempts = req.noRetry ? 1 : this.opts.attempts ?? 4;
    let lastError: unknown;
    for (let attempt = 0; attempt < attempts; attempt++) {
      let emitted = false;
      const guarded: StreamHandlers = {
        onText: (d) => { emitted = true; handlers.onText?.(d); },
        onReasoning: (d) => { emitted = true; handlers.onReasoning?.(d); },
        onServerTool: (e) => { emitted = true; handlers.onServerTool?.(e); },
      };
      signal?.throwIfAborted();
      req.meter?.beforeModel();
      try {
        const result = await this.once(body, guarded, signal);
        req.meter?.afterModel(result.usage?.totalTokens);
        return result;
      } catch (error) {
        req.meter?.afterModel();
        lastError = error;
        if (signal?.aborted || emitted) throw error;
        const retryable = error instanceof LlmError ? error.retryable : false;
        if (!retryable || attempt === attempts - 1) throw error;
        await this.sleep(Math.min(20_000, 1000 * 2 ** attempt));
      }
    }
    throw lastError;
  }

  private async once(body: Record<string, unknown>, handlers: StreamHandlers, signal?: AbortSignal): Promise<TurnResult> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${apiBase(this.opts.baseUrl)}/${this.opts.protocol === "chat" ? "chat/completions" : "responses"}`, { method: "POST", redirect: "error", headers: this.headers(), body: JSON.stringify(body), signal });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new LlmError(this.redact(`Cannot reach the model endpoint: ${(error as Error).message}`), undefined, true);
    }
    if (!res.ok) {
      const text = this.redact(await res.text().catch(() => "")).slice(0, 1200);
      let message = text;
      try { message = JSON.parse(text)?.error?.message ?? text; } catch { /* plain text */ }
      throw new LlmError(`Model request failed (HTTP ${res.status}): ${message}`, res.status, res.status === 429 || res.status >= 500);
    }
    if (this.opts.protocol === "chat") return readChat(res, handlers, s => this.redact(s), signal);
    const type = res.headers.get("content-type") ?? "";
    if (!type.includes("text/event-stream")) {
      // Some gateways ignore `stream: true`; accept a whole response too.
      const json: any = await res.json();
      return this.collect(json?.response ?? json, handlers, true);
    }
    if (!res.body) throw new LlmError("Empty response stream", undefined, true);
    const items = new Map<number, any>();
    const completedWebCalls = new Set<string>();
    let text = "";
    let final: any;
    let failure: string | undefined;
    for await (const event of sse(res.body, signal)) {
      let data: any;
      try { data = JSON.parse(event.data); } catch { continue; }
      const kind: string = data?.type ?? event.event ?? "";
      switch (kind) {
        case "response.output_text.delta":
          if (typeof data.delta === "string" && data.delta) { text += data.delta; handlers.onText?.(data.delta); }
          break;
        case "response.reasoning_summary_text.delta":
        case "response.reasoning_text.delta":
          if (typeof data.delta === "string" && data.delta) handlers.onReasoning?.(data.delta);
          break;
        case "response.reasoning_summary_part.done":
          handlers.onReasoning?.("\n\n");
          break;
        case "response.output_item.added":
          if (data.item?.type === "web_search_call") handlers.onServerTool?.({ id: String(data.item.id ?? data.output_index), name: "web_search", status: "in_progress" });
          break;
        case "response.output_item.done":
          items.set(typeof data.output_index === "number" ? data.output_index : items.size, data.item);
          if (data.item?.type === "web_search_call") {
            completedWebCalls.add(String(data.item.id ?? data.output_index));
            this.emitWebResult(data.item, data.output_index, handlers);
          }
          break;
        case "response.completed":
        case "response.incomplete":
          final = data.response;
          break;
        case "response.failed":
          failure = data.response?.error?.message ?? "The model failed to answer";
          break;
        case "error":
          failure = data.error?.message ?? data.message ?? "The model stream reported an error";
          break;
      }
    }
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    if (failure) throw new LlmError(this.redact(`Model error: ${failure}`), undefined, /overloaded|rate|capacity|timeout|try again/i.test(failure));
    if (!final && items.size === 0 && !text) throw new LlmError("The model stream ended without a response", undefined, true);
    const finalOutput = Array.isArray(final?.output) ? final.output : [];
    const streamed = [...items.entries()].sort(([a], [b]) => a - b).map(([, item]) => item);
    // Prefer whichever list knows more items; translating gateways sometimes leave one sparse.
    const output = streamed.length > finalOutput.length ? streamed : finalOutput;
    for (const [index, item] of finalOutput.entries()) {
      if (item?.type === "web_search_call" && !completedWebCalls.has(String(item.id ?? index))) this.emitWebResult(item, index, handlers);
    }
    const result = this.collect({ ...(final ?? {}), output }, handlers, false);
    if (!result.text && text) {
      result.text = text;
      result.items.unshift({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
    }
    if (!text && result.text) handlers.onText?.(result.text);
    return result;
  }

  private emitWebResult(item: any, index: number, handlers: StreamHandlers) {
    handlers.onServerTool?.({ id: String(item.id ?? index), name: "web_search",
      status: item.status === "failed" ? "failed" : "completed", detail: item.action?.query ?? item.action?.url });
  }

  private collect(response: any, handlers: StreamHandlers, emit: boolean): TurnResult {
    const result: TurnResult = { text: "", calls: [], items: [] };
    for (const [index, item] of (Array.isArray(response?.output) ? response.output : []).entries()) {
      if (emit && item?.type === "web_search_call") this.emitWebResult(item, index, handlers);
      if (item?.type === "message") {
        const parts = (Array.isArray(item.content) ? item.content : []).filter((c: any) => c?.type === "output_text" && typeof c.text === "string");
        const text = parts.map((c: any) => c.text).join("");
        if (!text) continue;
        result.text += text;
        result.items.push({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
        if (emit) handlers.onText?.(text);
      } else if (item?.type === "function_call" && typeof item.name === "string") {
        const call = { callId: String(item.call_id ?? item.id), name: item.name, arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {}) };
        result.calls.push(call);
        result.items.push({ type: "function_call", call_id: call.callId, name: call.name, arguments: call.arguments });
      }
    }
    const u = response?.usage;
    if (u) {
      result.usage = {
        inputTokens: u.input_tokens ?? 0, outputTokens: u.output_tokens ?? 0, totalTokens: u.total_tokens ?? 0,
        cachedTokens: u.input_tokens_details?.cached_tokens ?? 0, reasoningTokens: u.output_tokens_details?.reasoning_tokens ?? 0,
      };
    }
    if (response?.status === "incomplete") result.incomplete = response.incomplete_details?.reason ?? "incomplete";
    return result;
  }
}

/** Server-sent events from a fetch body. */
export async function* sse(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<{ event?: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const abort = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const match = /\r?\n\r?\n/.exec(buffer);
        if (!match) break;
        const raw = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const parsed = parseEvent(raw);
        if (parsed) yield parsed;
      }
    }
    buffer += decoder.decode();
    const parsed = parseEvent(buffer);
    if (parsed) yield parsed;
  } finally {
    signal?.removeEventListener("abort", abort);
    reader.releaseLock();
  }
}

function parseEvent(raw: string): { event?: string; data: string } | undefined {
  let event: string | undefined;
  const data: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
  }
  if (!data.length) return undefined;
  const joined = data.join("\n");
  if (joined === "[DONE]") return undefined;
  return { event, data: joined };
}
