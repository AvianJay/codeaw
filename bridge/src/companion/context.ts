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

/** Only drop whole prior user turns, never part of a tool batch or the current user request. */
export function fitContext(items: InputItem[], instructions: string, tools: Tool[], window: number, scale = 1) {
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
  if (start === items.length) throw new Error("Context budget exceeded by this turn or tool definitions. Shorten the message, attachments or tool output.");
  return { start, estimated, input: items.slice(start), reserve };
}
