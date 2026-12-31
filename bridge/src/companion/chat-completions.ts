import { LlmError, sse, type InputContent, type ResponsesRequest, type StreamHandlers, type TurnResult } from './llm.js';

function content(parts: string | InputContent[]) {
  if (typeof parts === 'string') return parts;
  return parts.map(p => p.type === 'input_image'
    ? { type: 'image_url', image_url: { url: p.image_url, detail: p.detail } }
    : { type: 'text', text: p.text });
}

/** Translate complete batches, keeping tool replies adjacent to their assistant. */
export function chatBody(req: ResponsesRequest) {
  const messages: Record<string, unknown>[] = [];
  if (req.instructions) messages.push({ role: 'system', content: req.instructions });
  let assistant: { role: 'assistant'; content: unknown; tool_calls?: unknown[] } | undefined;
  const images: InputContent[] = [];
  function flush() {
    if (images.length) messages.push({ role: 'user', content: content(images.splice(0)) });
  }
  for (const item of req.input) {
    if (item.type !== 'function_call_output') flush();
    if (item.type === 'function_call') {
      if (!assistant) messages.push(assistant = { role: 'assistant', content: null });
      (assistant.tool_calls ??= []).push({ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } });
    } else if (item.type === 'function_call_output') {
      assistant = undefined;
      let text = '';
      if (typeof item.output === 'string') text = item.output;
      else for (const part of item.output) {
        if (part.type === 'input_image') images.push(part);
        else text += part.text;
      }
      messages.push({ role: 'tool', tool_call_id: item.call_id, content: text || '[image follows]' });
    } else if (item.role === 'assistant') {
      messages.push(assistant = { role: 'assistant', content: content(item.content) });
    } else {
      assistant = undefined;
      messages.push({ role: item.role, content: content(item.content) });
    }
  }
  flush();
  const tools = req.tools?.flatMap(tool => {
    if (tool.type !== 'function') return [];
    const { type, ...fn } = tool;
    return [{ type, function: fn }];
  });
  return { model: req.model, messages, stream: true, stream_options: { include_usage: true },
    ...(tools?.length && { tools }), ...(req.fast && { service_tier: 'priority' }),
    ...(req.effort && req.effort !== 'default' && { reasoning_effort: req.effort }),
    ...(req.maxOutputTokens && { max_completion_tokens: req.maxOutputTokens }) };
}

export async function readChat(res: Response, handlers: StreamHandlers, redact: (s: string) => string, signal?: AbortSignal): Promise<TurnResult> {
  const result: TurnResult = { text: '', calls: [], items: [] };
  const parts = new Map<number, TurnResult['calls'][number]>();
  let finish: string | undefined;
  function add(json: any) {
    if (json.error) throw new LlmError(redact(String(json.error.message ?? 'Chat request failed')));
    const u = json.usage;
    if (u) result.usage = { inputTokens: u.prompt_tokens ?? 0, outputTokens: u.completion_tokens ?? 0,
      totalTokens: u.total_tokens ?? (u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0),
      cachedTokens: u.prompt_tokens_details?.cached_tokens ?? 0, reasoningTokens: u.completion_tokens_details?.reasoning_tokens ?? 0 };
    const c = json.choices?.[0];
    if (!c) return;
    finish = c.finish_reason ?? finish;
    const d = c.delta ?? c.message;
    if (!d) return;
    const reasoning = typeof d.reasoning_content === 'string' ? d.reasoning_content
      : typeof d.reasoning === 'string' ? d.reasoning
      : typeof d.reasoning_text === 'string' ? d.reasoning_text : '';
    if (reasoning) handlers.onReasoning?.(reasoning);
    if (typeof d.content === 'string' && d.content) { result.text += d.content; handlers.onText?.(d.content); }
    for (const [i, tool] of (d.tool_calls ?? []).entries()) {
      const index = tool.index ?? i;
      const part = parts.get(index) ?? { callId: '', name: '', arguments: '' };
      part.callId += tool.id ?? '';
      part.name += tool.function?.name ?? '';
      part.arguments += tool.function?.arguments ?? '';
      parts.set(index, part);
    }
  }
  if (res.headers.get('content-type')?.includes('text/event-stream') && res.body) {
    for await (const event of sse(res.body, signal)) add(JSON.parse(event.data));
  } else add(await res.json());
  signal?.throwIfAborted();
  if (!finish) throw new LlmError('Chat response ended before completion');
  if (result.text) result.items.push({ type: 'message', role: 'assistant', content: result.text });
  if (finish !== 'stop' && finish !== 'tool_calls') result.incomplete = finish;
  if (!result.incomplete) for (const [, call] of [...parts].sort(([a],[b]) => a-b)) {
    if (!call.callId || !call.name || result.calls.some(c => c.callId === call.callId)) throw new LlmError('Invalid chat tool batch');
    result.calls.push(call);
    result.items.push({ type: 'function_call', call_id: call.callId, name: call.name, arguments: call.arguments });
  }
  return result;
}
