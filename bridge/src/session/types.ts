import type * as acp from "@agentclientprotocol/sdk";
import type { AutoAcceptMode } from "./auto-accept.js";
import type { GenerationCheckpoint } from "./generation.js";

export type TurnState = "idle" | "running" | "requires_action";
export type PromptReceipt = "received" | "read" | "failed" | "unknown";

export interface CompletedTurn {
  promptId: string;
  startedAt: number;
  endedAt: number;
}

/** A file an agent put into the chat with the `show_files` tool. */
export interface CardFile {
  /** Resolved absolute path on the bridge computer. */
  path: string;
  name: string;
  size: number;
  mimeType?: string;
  caption?: string;
}

/** Something an agent asked the app to present, through the bridge's own MCP tools. */
export type Card =
  | { kind: "companion_art"; draftId: string; animated: boolean; target?: string; expiresAt: number }
  | { kind: "companion_memory_proposal"; proposalId: string; op: "write" | "delete" | "profile"; name: string; description?: string; memoryType?: string; body?: string; when?: string }
  | { kind: "companion_schedule_draft"; scheduleId: string; reviewId: string; label: string; whenText: string; prompt: string; silentAllowed?: boolean }
  | { kind: "files"; turnPromptId?: string; title?: string; files: CardFile[] }
  | { kind: "conversation"; sessionId: string; title: string }
  | { kind: "replies"; replies: string[] }
  | { kind: "notice"; title?: string; message: string; urgent?: boolean }
  /** What a turn drew on: recalled by Codeaw, or searched and read by the agent. */
  | { kind: "memory_use"; turnPromptId?: string; items: Array<{ ref: string; title: string; agent: string; kind: string; how: string; bridge?: string; sessionId?: string }> }
  /** The companion's long-term memory changed after a turn (see "Companion" in docs/protocol.md). */
  | { kind: "memory"; saved: Array<{ name: string; description: string }>; removed: string[] };

/** Bridge-synthesized events, sent to clients as `_codeaw/event` (see docs/protocol.md). */
export type CodeawEvent =
  | { type: "card"; cardId: string; card: Card }
  | { type: "state"; runId?: string; state: TurnState; stopReason?: string; queued: number; turnStartedAt?: number; turnPromptId?: string; completedTurn?: CompletedTurn; generation?: GenerationCheckpoint; connection?: "desktop" | "acp"; desktopConnected?: boolean }
  | { type: "permission_request"; requestId: string; toolCall: acp.ToolCallUpdate; options: acp.PermissionOption[] }
  | { type: "permission_resolved"; requestId: string; outcome: acp.RequestPermissionOutcome; optionName?: string; by?: string }
  | { type: "elicitation_request"; requestId: string; request: acp.CreateElicitationRequest }
  | { type: "elicitation_resolved"; requestId: string; action: string; by?: string; answer?: string | string[]; expired?: boolean }
  | { type: "dequeued"; promptId: string; cancelled?: boolean; removed?: boolean }
  /** A companion check-in ended with nothing to say: clients hide its wake-up message. */
  | { type: "wakeup_silent"; promptId: string }
  | { type: "prompt_receipt"; promptId: string; status: PromptReceipt }
  | { type: "error"; message: string; code?: number };

export interface UpdateEntry {
  seq: number;
  t: number;
  kind: "update";
  update: acp.SessionUpdate;
}

export interface EventEntry {
  seq: number;
  t: number;
  kind: "event";
  event: CodeawEvent;
}

export type LogEntry = UpdateEntry | EventEntry;

/** Persisted per-session metadata (`meta.json`). */
export interface SessionMeta {
  /** Another app wrote to the chat and that was not read yet; `updatedAt` no longer tells. */
  unread?: boolean;
  /** Last native position known to the backend, independent of bookkeeping writes. */
  nativeThrough?: string;
  /** Native position when the queue started waiting. Null means no transcript existed yet. */
  queuedNative?: { at: string; settled: boolean } | null;
  id: string;
  agentId: string;
  backendId: string;
  cwd: string;
  /** Uses a bridge-owned per-chat directory instead of a selected project. */
  projectless?: boolean;
  title?: string;
  createdAt: string;
  /** When the log was last written, including reloads; detects sessions continued elsewhere. */
  updatedAt: string;
  /** When the conversation last moved. Reopening, replaying or refreshing a chat keeps it. */
  activityAt?: string;
  /** `bridge` = created through codeaw; `native` = imported from the agent's own history. */
  origin: "bridge" | "native";
  /** Persist desktop affinity so reconnecting never silently creates a second runtime. */
  connection?: "desktop" | "acp";
  /** Changes whenever the log is rebuilt; clients with another epoch need a full replay. */
  epoch: string;
  lastSeq: number;
  /** Last known config state, so a reopened session can show selectors before reactivation. */
  configOptions?: acp.SessionConfigOption[] | null;
  modes?: acp.SessionModeState | null;
  /** Created by editing `messageId` of another chat; `promptId` deduplicates retried edits. */
  forkedFrom?: { sessionId: string; messageId: string; promptId: string };
  /** A provider quota error stopped this prompt; bridge can continue it after recovery. */
  quotaBlocked?: {
    provider: string; promptId: string; at: number;
    /** No automatic continuation before this time, whatever the provider's quota shows. */
    retryAt?: number;
    /** Automatic continuations in a row that hit the limit again. */
    failures?: number;
  };
  /** Files the agent showed in this chat; paired devices may read them outside the workspaces. */
  shared?: string[];
  /** Per-chat bridge-side permission auto-accept override; omitted inherits agent/global default. */
  autoAccept?: AutoAcceptMode;
  /** Other folders granted to this chat's conversation tools, oldest first. */
  conversationDirs?: string[];
  /** Origin Bridge/session allowed to use this chat through the peer conversation tools. */
  peerOwner?: string;
}

export function isChunk(u: acp.SessionUpdate): u is Extract<acp.SessionUpdate, { sessionUpdate: "user_message_chunk" | "agent_message_chunk" | "agent_thought_chunk" }> {
  return u.sessionUpdate === "user_message_chunk" || u.sessionUpdate === "agent_message_chunk" || u.sessionUpdate === "agent_thought_chunk";
}

const ACTIVITY_UPDATES = new Set(["user_message_chunk", "agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan"]);
const ACTIVITY_EVENTS = new Set(["permission_request", "elicitation_request", "error", "card"]);

/** True for entries that are the conversation itself rather than bookkeeping written when a chat is reopened. */
export function isActivity(entry: { kind: "update"; update: { sessionUpdate: string } } | { kind: "event"; event: { type: string } }): boolean {
  return entry.kind === "update" ? ACTIVITY_UPDATES.has(entry.update.sessionUpdate) : ACTIVITY_EVENTS.has(entry.event.type);
}

/** Identifies an advisory notice by what it says; agents repeat the same ones on every resume. */
export function noticeKey(update: { severity?: unknown; title?: unknown; description?: unknown }): string {
  return JSON.stringify([update.severity ?? null, update.title ?? null, update.description ?? null]);
}

export function codeawMeta(obj: { _meta?: Record<string, unknown> | null } | undefined): Record<string, any> {
  const m = obj?._meta?.codeaw;
  return m && typeof m === "object" ? (m as Record<string, any>) : {};
}

/** Returns a copy of `obj` whose `_meta.codeaw` is shallow-merged with `patch`. */
export function withCodeawMeta<T extends { _meta?: Record<string, unknown> | null }>(obj: T, patch: Record<string, unknown>): T {
  const meta = { ...(obj._meta ?? {}) };
  meta.codeaw = { ...codeawMeta(obj), ...patch };
  return { ...obj, _meta: meta };
}
