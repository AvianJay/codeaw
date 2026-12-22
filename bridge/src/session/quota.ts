import type { SessionMeta } from "./types.js";
import { providerFailure } from "../runtime/budget.js";

export function quotaError(message: string): boolean {
  return ["quota", "rate_limit"].includes(providerFailure(message));
}

export function cpaProvider(meta: SessionMeta): string | undefined {
  // The companion talks to its own gateway; its limits say nothing about the user's agents.
  if (meta.agentId === "companion") return undefined;
  switch (meta.agentId.toLowerCase()) {
    case "codex": case "codex-acp": return "codex";
    case "claude": case "claude-acp": case "claude-code": return "claude";
    case "antigravity": case "antigravity-acp": case "agy": return "antigravity";
    case "grok": return "grok";
  }
  const option = meta.configOptions?.find((item: any) => item.category === "model" || item.id === "model");
  const model = `${(option as any)?.currentValue ?? ""} ${(option as any)?.currentLabel ?? ""}`.toLowerCase();
  if (/gpt|codex|chatgpt|(?:^|[^a-z])o[1-9](?:[^a-z]|$)/.test(model)) return "codex";
  if (/claude/.test(model)) return "claude";
  if (/gemini/.test(model)) return "antigravity";
  if (/grok/.test(model)) return "grok";
  return undefined;
}

const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };
const UNIT = String.raw`(?:milliseconds?|msecs?|ms|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])`;
const SPAN = new RegExp(String.raw`(\d+(?:\.\d+)?)\s*(${UNIT})`, "gi");
// Either spans with units ("1h58m34s", "5 minutes") or a bare number of seconds, as in
// the HTTP header. A bare number that starts a date or a clock time is not a wait.
const HINT = new RegExp(String.raw`(?:retry[-_ ]?after|retry in|try again in)[:=]?\s*(?:((?:\d+(?:\.\d+)?\s*${UNIT}\s*)+)|(\d+(?:\.\d+)?)(?!\.?\d|[:/-]|\s*[a-z]))`, "i");

/** The wait a provider put in its error text, e.g. "(retry after 1h58m34s)" or "Retry-After: 120". */
export function retryDelay(message: string): number | undefined {
  const [, spans, seconds] = HINT.exec(message) ?? [];
  let total = seconds ? Number(seconds) * 1000 : 0;
  for (const [, amount, unit] of (spans ?? "").matchAll(SPAN)) {
    total += Number(amount) * (/^m(s|illi)/i.test(unit) ? 1 : UNIT_MS[unit[0].toLowerCase()]);
  }
  // A wait beyond any quota window is more likely a misread number than a reset time.
  return total > 0 && total <= 31 * 86_400_000 ? Math.ceil(total) : undefined;
}

/**
 * How long to hold the next automatic continuation after `failures` of them in a row hit
 * the limit again. A provider's quota is no proof for one chat: its model can be pinned
 * to a single account, or have a limit of its own.
 */
export function continuationBackoff(failures: number): number {
  return failures > 0 ? Math.min(15 * 60_000 * 2 ** (failures - 1), 2 * 3_600_000) : 0;
}

/** Coalesce provider recovery signals so two accounts cannot start parallel sweeps. */
export class QuotaRecovery {
  private readonly pending = new Map<string, Promise<void>>();
  run(provider: string, resume: () => Promise<void>) {
    let operation = this.pending.get(provider);
    if (!operation) {
      operation = Promise.resolve().then(resume).finally(() => this.pending.delete(provider));
      this.pending.set(provider, operation);
    }
    return operation;
  }
}
