import path from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import type { AgentConfig } from "../config.js";
import { AgentProcess, type AgentHandlers, type AgentInfo } from "./agent-process.js";
import type { AgentBackend } from "./backend.js";
import { CodexDesktopBackend } from "./codex-desktop.js";
import { AgyBackend } from "./agy.js";

/** Creates an agent that runs inside the bridge (transport `companion`). */
export type InProcessAgentFactory = (id: string, cfg: AgentConfig, handlers: AgentHandlers) => AgentBackend;

export class AgentRegistry {
  private readonly agents = new Map<string, AgentBackend>();

  constructor(configs: Record<string, AgentConfig>, private readonly handlers: AgentHandlers, private readonly dataDir: string, private readonly startTimeoutMs?: number,
    private readonly inProcess: Partial<Record<"companion", InProcessAgentFactory>> = {}) {
    for (const [id, cfg] of Object.entries(configs)) {
      if (!cfg.enabled) continue;
      const backend = this.createBackend(id, cfg);
      if (backend) this.agents.set(id, backend);
    }
  }

  private createBackend(id: string, cfg: AgentConfig): AgentBackend | undefined {
    if (cfg.transport === "companion") {
      return this.inProcess.companion?.(id, cfg, this.handlers);
    }
    const desktop = cfg.desktopSync !== false && ((id === "codex" && process.platform === "win32") || cfg.desktopSync === true || typeof cfg.desktopSync === "object");
    const Backend = cfg.transport === "agy" ? AgyBackend : desktop ? CodexDesktopBackend : AgentProcess;
    return new Backend(id, cfg, this.handlers, path.join(this.dataDir, "logs"), this.startTimeoutMs);
  }

  /** Adds an in-bridge agent that was enabled while the bridge runs; existing agents are kept. */
  ensure(id: string, create: (handlers: AgentHandlers) => AgentBackend): AgentBackend {
    let agent = this.agents.get(id);
    if (!agent) this.agents.set(id, agent = create(this.handlers));
    return agent;
  }

  /** Hot-add or update a configured non-companion agent without restarting the bridge. */
  async upsert(id: string, cfg: AgentConfig): Promise<void> {
    if (cfg.transport === "companion") return;
    const existing = this.agents.get(id);
    if (!cfg.enabled) {
      await this.remove(id);
      return;
    }
    if (existing) {
      const same = existing.config.command === cfg.command
        && existing.config.name === cfg.name
        && existing.config.transport === cfg.transport
        && existing.config.cwd === cfg.cwd
        && existing.config.mcp === cfg.mcp
        && JSON.stringify(existing.config.args) === JSON.stringify(cfg.args)
        && JSON.stringify(existing.config.env) === JSON.stringify(cfg.env);
      if (same) return;
      await existing.stop("agent configuration updated");
    }
    const next = this.createBackend(id, cfg);
    if (next) this.agents.set(id, next);
  }

  /** Hot-remove a configured non-companion agent. */
  async remove(id: string): Promise<void> {
    const existing = this.agents.get(id);
    if (!existing || existing.config.transport === "companion") return;
    this.agents.delete(id);
    await existing.stop("agent removed or disabled");
  }

  /** Reconcile all non-companion agents with a freshly loaded config map. */
  async sync(configs: Record<string, AgentConfig>): Promise<void> {
    for (const [id, agent] of [...this.agents.entries()]) {
      if (agent.config.transport === "companion") continue;
      if (!configs[id] || !configs[id]!.enabled) await this.remove(id);
    }
    for (const [id, cfg] of Object.entries(configs)) {
      if (cfg.transport === "companion") continue;
      if (cfg.enabled) await this.upsert(id, cfg);
    }
  }

  ids(): string[] {
    return [...this.agents.keys()];
  }

  all(): AgentBackend[] {
    return [...this.agents.values()];
  }

  has(id: string): boolean {
    return this.agents.has(id);
  }

  get(id: string): AgentBackend {
    const agent = this.agents.get(id);
    if (!agent) throw acp.RequestError.invalidParams(undefined, `Unknown or disabled agent "${id}"`);
    return agent;
  }

  describe(): AgentInfo[] {
    return this.all().map((a) => a.describe());
  }

  async stopAll(): Promise<void> {
    await Promise.all(this.all().map((a) => a.stop("bridge shutting down")));
  }
}
