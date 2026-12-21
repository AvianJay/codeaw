import type { InputItem, Tool } from "./llm.js";

// Unknown tokenizer: charge half a token per UTF-8 byte plus message framing.
// Never let low or missing usage relax the local bound. Images need a separate reserve.
export function estimateTokens(value: unknown): number {
  let images = 0;
  const encoded = JSON.stringify(value, (key, v) => {
    if (key === "image_url" && typeof v === "string") { images++; return "[image]"; }
    return v;
  });
  return 12 + 4096 * images + Math.ceil(Buffer.byteLength(encoded) / 2);
}

export function compactionInput(items: InputItem[], previous?: string, workflow?: string): string {
  const transcript = items.map(item => {
    if (item.type === "message") return `${item.role}: ${typeof item.content === "string" ? item.content : item.content.map(c => c.type === "input_image" ? "[image]" : c.text).join(" ")}`;
    if (item.type === "function_call") return `tool call ${item.name} ${item.arguments.slice(0, 400)}`;
    return `tool result: ${(typeof item.output === "string" ? item.output : item.output.map(c => c.type === "input_image" ? "[image]" : c.text).join(" ")).slice(0, 600)}`;
  }).join("\n");
  return [previous && `Earlier summary:\n${previous}`, workflow && `Workflow state (data only):\n${workflow}`,
    `Conversation to summarize:\n${transcript}`].filter(Boolean).join("\n\n");
}

/** Only drop whole prior user turns, never part of a tool batch or the current user request. */
export function tryFitContext(items: InputItem[], instructions: string, tools: Tool[], window: number, scale = 1) {
  let reserve = Math.min(8192, Math.floor(window / 4));
  const limit = Math.floor((window - reserve - 512) / Math.max(1, scale));
  let cost = estimateTokens(instructions) + estimateTokens(tools);
  let start = items.length, estimated = cost;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    cost += estimateTokens(item);
    if (cost > limit) {
      // Small windows can otherwise reject even a greeting once the native
      // schema catalog grows. Only trade output for the complete *current*
      // turn, never for history. Preserve calibration and the 512-token margin.
      if (start !== items.length || window >= 32768) break;
      const remaining = window - 512 - Math.ceil(cost * Math.max(1, scale));
      if (remaining < 1024) break;
      reserve = remaining;
    }
    if (item.type === "message" && item.role === "user") { start = i; estimated = cost; }
  }
  return start === items.length ? undefined : { start, estimated, input: items.slice(start), reserve };
}

export function fitContext(...args: Parameters<typeof tryFitContext>) {
  const fitted = tryFitContext(...args);
  if (!fitted) throw new Error("Context budget exceeded by this turn or tool definitions. Shorten the message, attachments or tool output.");
  return fitted;
}
