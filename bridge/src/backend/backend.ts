import type * as acp from "@agentclientprotocol/sdk";
import type { AgentConfig } from "../config.js";
import type { AgentInfo } from "./agent-process.js";

/** Shared by ACP subprocesses, native AGY NDJSON and Codex desktop followers. */
export interface AgentBackend {
  readonly id: string;
  readonly config: AgentConfig;
  readonly generation: number;
  readonly running: boolean;
  readonly capabilities: acp.AgentCapabilities | undefined;
  readonly supportsSteering: boolean;
  cancelSteering?(sessionId: string, promptId: string): boolean;
  /** `session/fork` can start from a given message (editing a sent prompt). */
  readonly supportsForkAtMessage: boolean;
  readonly inflight: number;
  readonly lastUsed: number;
  describe(): AgentInfo;
  ensureStarted(): Promise<void>;
  /** Starts whatever runtime answers `session/fork`, when that differs from ensureStarted(). */
  ensureForkRuntime?(): Promise<void>;
  request<T = unknown>(method: string, params: unknown, options?: acp.SendRequestOptions): Promise<T>;
  notify(method: string, params: unknown): Promise<void>;
  stop(reason?: string): Promise<void>;
  sessionConnection?(sessionId: string): "desktop" | "acp";
  sessionConnected?(sessionId: string): boolean;
  /** The session still runs work that a turn left in the background, such as a Claude workflow. */
  hasBackgroundWork?(sessionId: string): boolean;
  /** Use an updated ACP installation from the next launch, stopping the idle process first. */
  retarget?(config: AgentConfig): Promise<boolean>;
  /** A send failed because the desktop app does not own this chat; reopen it there. */
  reopenForSend?(sessionId: string): void;
}
