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
