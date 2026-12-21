import path from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import { z } from "zod";
import { readJson, writeFileAtomic } from "../util/paths.js";

/**
 * Bridge-side permission auto-accept modes:
 * - `off`: forward every permission request to paired clients (default)
 * - `edits`: auto-accept non-shell read/search/edit/move/think/fetch tools
 * - `tools`: auto-accept all tool permissions except mode/plan switches
 * - `all`: also accept mode changes and Codeaw ACP folder/setting confirmations
 */
export const AUTO_ACCEPT_MODES = ["off", "edits", "tools", "all"] as const;
export type AutoAcceptMode = (typeof AUTO_ACCEPT_MODES)[number];
export const AutoAcceptModeSchema = z.enum(AUTO_ACCEPT_MODES);

export interface AutoAcceptState {
  default: AutoAcceptMode;
  agents: Record<string, AutoAcceptMode>;
}

interface StoredAutoAccept {
  default?: AutoAcceptMode;
  baseDefault?: AutoAcceptMode;
  agents?: Record<string, AutoAcceptMode | null>;
  baseAgents?: Record<string, AutoAcceptMode | null>;
}

const MODE_SET = new Set<string>(AUTO_ACCEPT_MODES);
const SAFE_EDIT_KINDS = new Set(["read", "edit", "move", "search", "think", "fetch"]);
const MCP_TOOL_ID = /^mcp(?:__|\.)/;
const MODE_SWITCH_TOOL = /^(?:Exit|Enter)PlanMode$/i;

export function isAutoAcceptMode(value: unknown): value is AutoAcceptMode {
  return typeof value === "string" && MODE_SET.has(value);
}

/** Extract base defaults declared in `config.yaml` (`autoAccept` + `agents.<id>.autoAccept`). */
export function baseAutoAcceptFromConfig(config: {
  autoAccept?: { default?: AutoAcceptMode; agents?: Record<string, AutoAcceptMode> };
  agents?: Record<string, { autoAccept?: AutoAcceptMode }>;
}): AutoAcceptState {
  const agents: Record<string, AutoAcceptMode> = {};
  for (const [id, mode] of Object.entries(config.autoAccept?.agents ?? {})) {
    if (isAutoAcceptMode(mode)) agents[id] = mode;
  }
  for (const [id, agent] of Object.entries(config.agents ?? {})) {
    if (isAutoAcceptMode(agent?.autoAccept)) agents[id] = agent.autoAccept;
  }
  const defaultMode = isAutoAcceptMode(config.autoAccept?.default) ? config.autoAccept.default : "off";
  return { default: defaultMode, agents };
}

/**
 * Persists runtime-mutable bridge-wide auto-accept defaults under `<dataDir>/auto-accept.json`
 * while respecting subsequent edits to `config.yaml` (or Desktop Settings).
 */
export class AutoAcceptStore {
  private readonly file?: string;
  private readonly base: AutoAcceptState;
  private stored: StoredAutoAccept;

  constructor(dataDir?: string, base: AutoAcceptState = { default: "off", agents: {} }) {
    this.file = dataDir ? path.join(dataDir, "auto-accept.json") : undefined;
    this.base = { default: base.default, agents: { ...base.agents } };
    this.stored = this.load();
  }

  private load(): StoredAutoAccept {
    if (!this.file) return {};
    const raw = readJson<unknown>(this.file, undefined);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const data = raw as Record<string, unknown>;
    const out: StoredAutoAccept = {};
    if (isAutoAcceptMode(data.default)) {
      out.default = data.default;
      out.baseDefault = isAutoAcceptMode(data.baseDefault) ? data.baseDefault : "off";
    }
    if (data.agents && typeof data.agents === "object" && !Array.isArray(data.agents)) {
      const agents: Record<string, AutoAcceptMode | null> = {};
      const baseAgents: Record<string, AutoAcceptMode | null> = {};
      const rawBase = data.baseAgents && typeof data.baseAgents === "object" && !Array.isArray(data.baseAgents)
        ? (data.baseAgents as Record<string, unknown>)
        : {};
      for (const [id, mode] of Object.entries(data.agents as Record<string, unknown>)) {
        if (mode === null || isAutoAcceptMode(mode)) {
          agents[id] = mode;
          const b = rawBase[id];
          baseAgents[id] = b === null || isAutoAcceptMode(b) ? b : null;
        }
      }
      if (Object.keys(agents).length > 0) {
        out.agents = agents;
        out.baseAgents = baseAgents;
      }
    }
    return out;
  }

  private save(): void {
    if (!this.file) return;
    writeFileAtomic(this.file, JSON.stringify(this.stored, null, 1));
  }

  getState(): AutoAcceptState {
    const defaultMode = this.stored.default !== undefined && this.stored.baseDefault === this.base.default
      ? this.stored.default
      : this.base.default;
    const agents: Record<string, AutoAcceptMode> = { ...this.base.agents };
    for (const [id, override] of Object.entries(this.stored.agents ?? {})) {
      const configBase = this.base.agents[id] ?? null;
      const recordedBase = this.stored.baseAgents?.[id] ?? null;
      if (configBase !== recordedBase) continue;
      if (override === null) delete agents[id];
      else agents[id] = override;
    }
    return { default: defaultMode, agents };
  }

  defaultFor(agentId: string): AutoAcceptMode {
    const state = this.getState();
    return state.agents[agentId] ?? state.default;
  }

  setDefault(mode: AutoAcceptMode): AutoAcceptState {
    if (mode === this.base.default) {
      delete this.stored.default;
      delete this.stored.baseDefault;
    } else {
      this.stored.default = mode;
      this.stored.baseDefault = this.base.default;
    }
    this.save();
    return this.getState();
  }

  setAgent(agentId: string, mode: AutoAcceptMode | null): AutoAcceptState {
    const configBase = this.base.agents[agentId] ?? null;
    if (mode === configBase) {
      if (this.stored.agents) delete this.stored.agents[agentId];
      if (this.stored.baseAgents) delete this.stored.baseAgents[agentId];
      if (this.stored.agents && Object.keys(this.stored.agents).length === 0) {
        delete this.stored.agents;
        delete this.stored.baseAgents;
      }
    } else {
      (this.stored.agents ??= {})[agentId] = mode;
      (this.stored.baseAgents ??= {})[agentId] = configBase;
    }
    this.save();
    return this.getState();
  }
}

/** Clears the runtime global-default override when Desktop Settings writes `autoAccept.default` to `config.yaml`. */
export function clearStoredAutoAcceptDefault(dataDir: string): () => void {
  const file = path.join(dataDir, "auto-accept.json");
  const raw = readJson<Record<string, unknown> | undefined>(file, undefined);
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.default === undefined) return () => {};
  const backup = JSON.stringify(raw, null, 1);
  const next = { ...raw };
  delete next.default;
  delete next.baseDefault;
  writeFileAtomic(file, JSON.stringify(next, null, 1));
  return () => writeFileAtomic(file, backup);
}

function asObject(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {};
}

/**
 * Decides whether bridge-side auto-accept answers this `session/request_permission` request,
 * and returns the option to select (`allow_once`, falling back to `allow_always`).
 * Codeaw MCP confirmations have a separate, bridge-owned policy in SessionManager.
 */
export function autoAcceptOption(
  mode: AutoAcceptMode,
  params: acp.RequestPermissionRequest,
  reported?: acp.ToolCall,
): acp.PermissionOption | undefined {
  if (mode === "off") return undefined;
  const options = Array.isArray(params.options) ? params.options : [];
  const allow = options.find((o) => o.kind === "allow_once") ?? options.find((o) => o.kind === "allow_always");
  if (!allow) return undefined;
  if (mode === "all") return allow;

  const call = asObject(params.toolCall);
  const logged = asObject(reported);
  const kind = call.kind ?? logged.kind;
  const toolName = asObject(asObject(call._meta).claudeCode).toolName
    ?? asObject(asObject(logged._meta).claudeCode).toolName
    ?? call.name
    ?? logged.name;
  const isModeSwitch = kind === "switch_mode" || (typeof toolName === "string" && MODE_SWITCH_TOOL.test(toolName));

  if (mode === "tools") return isModeSwitch ? undefined : allow;

  // `edits`: only non-shell, non-MCP read/edit/move/search/think/fetch tools.
  if (isModeSwitch || typeof kind !== "string" || !SAFE_EDIT_KINDS.has(kind)) return undefined;
  if (asObject((params as any)._meta).is_mcp_tool_approval === true) return undefined;
  for (const source of [call, logged]) {
    const input = asObject(source.rawInput);
    if ("command" in input || "cmd" in input) return undefined;
    if (typeof input.server === "string" && typeof input.tool === "string") return undefined;
    if (typeof source.name === "string" && MCP_TOOL_ID.test(source.name)) return undefined;
    if (typeof source.title === "string" && MCP_TOOL_ID.test(source.title)) return undefined;
  }
  if (typeof toolName === "string" && MCP_TOOL_ID.test(toolName)) return undefined;
  return allow;
}
