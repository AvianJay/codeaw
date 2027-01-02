import type { Task, Attempt, BridgeEvent } from "../companion/tasks.js";
import { digest } from "../runtime/controls.js";
import { TurnControl } from "./turn-control.js";
import { ClientRegistry } from "./clients.js";
import { QuotaRecovery, quotaError, cpaProvider, retryDelay, continuationBackoff } from "./quota.js";
import { Permissions, type McpConfirmation, type PendingRequest } from "./permissions.js";
import { highEffort, providerFailure, RuntimeDenied, type Policy } from "../runtime/budget.js";
import { RunContext } from "../runtime/context.js";
import { type Run, RunLedger, type PeerChildCursor } from "../runtime/runs.js";
import { allowedWorkspace, authorizeCommand, authorizeTarget, policyInput, type Delegation, type DelegationEvent } from "../runtime/delegation.js";
import { extId, parseExtId } from "./identity.js";
export { extId, parseExtId } from "./identity.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as acp from "@agentclientprotocol/sdk";
import type { Actor } from "../memory/policy.js";
import type { Recall } from "../memory/recall.js";
import type { MemoryService } from "../memory/service.js";
import { runMemoryTool } from "../memory/tools.js";
import { RECALL_TAG, stripInjected } from "../memory/text.js";
import type { AgentHandlers } from "../backend/agent-process.js";
import type { AgentBackend } from "../backend/backend.js";
import { codexDefaults, saveCodexDefaults } from "../backend/codex-defaults.js";
import type { DesktopState } from "../backend/codex-desktop-state.js";
import type { AgentRegistry } from "../backend/registry.js";
import type { PushNotifier, PushKind } from "../notify/ntfy.js";
import { logger } from "../util/log.js";
import { VERSION } from "../version.js";
import { compactGroups, compactLog, type CompactGroup } from "./compact.js";
import { planFork, type ForkPlan } from "./fork.js";
import { historyOptions, olderPage, preferFullReplay, projectEntry, tailPage, type HistoryOptions, type HistoryPage } from "./history.js";
import { checklistKindOfToolUpdate, planEntriesFromToolUpdate } from "./steps.js";
import { parentToolCallId } from "./subagent.js";
import { WorkTracker } from "./work-status.js";
import type { LiveActivityPush, ActivitySnapshot } from "../notify/live-activity.js";
import type { CpaUsageService } from "../server/cpa.js";
import type { PathGuard } from "../server/ext.js";
import { endClaudeProcess, NativeActivity, type DesktopHolder, type ProcessEnd, type TranscriptTurn } from "./native-activity.js";
import type { McpServer } from "../mcp/server.js";
import { DESKTOP_TURN_SERVER } from "../mcp/desktop-compat.js";
import { transcriptPage } from "../mcp/conversations.js";
import { terminalConfirmation, terminalEnvelope, terminalResult, type AgentTerminalCommand } from "../mcp/terminal.js";
import type { AgentTerminals } from "../terminal/agent.js";
import { termux } from "../util/termux.js";
import { termuxPty } from "../terminal/termux.js";
import { parsePeerRequest, peerAdmission, peerLookup, PeerRejected, type ConversationPeers, type PeerActor, type PeerCommand } from "../mcp/peers.js";
import { ToolError, isOwnToolCall, type DelegatedPermissions, type McpHost, type NotifyDelivery } from "../mcp/tools.js";
import { isInside, normalizeSessionCwd, normalizeWindowsDrivePath, pathKey, realPath, samePath } from "../util/paths.js";
import { normalizeToolCallPaths } from "./toolcall.js";
import { agentCommand, parseCommand, type GoalChange } from "./commands.js";
import { newEpoch, type SessionStore } from "./store.js";
import { isMessageCursor, messagesPage, type MessageQuery } from "./messages.js";
import { answerText, Questions, questionForm, readAnswer, resolutionEvent, type AskOptions, type BackgroundAsk } from "./questions.js";
import { isLimitedStop, type DeliveryRow, type HoldReason, type LimitedStop, type Question, type StopPlan, type StopResult } from "../runtime/deliveries.js";
import { autoAcceptOption, AutoAcceptStore, isAutoAcceptMode, type AutoAcceptMode, type AutoAcceptState } from "./auto-accept.js";
import {
  codeawMeta,
  isActivity,
  isChunk,
  noticeKey,
  withCodeawMeta,
  type Card,
  type CodeawEvent,
  type CompletedTurn,
  type LogEntry,
  type PromptReceipt,
  type SessionMeta,
  type TurnState,
} from "./types.js";

const log = logger("sessions");

/** One connected app (or any ACP client) as seen by the session layer. */
export interface ClientHandle {
  readonly id: string;
  readonly deviceName: string;
  foreground: boolean;
  activeSessionId?: string;
  /** The app reports the chat on screen reliably and can show `_codeaw/notify`. */
  notices?: boolean;
  inbox?: boolean;
  /** Shows memories and wants to hear when they change. */
  memory?: boolean;
  /** Sends a notification; calls are delivered in order. */
  notify(method: string, params: unknown): Promise<void>;
  /** Sends a request after everything queued before it; resolves with the client's answer. */
  request<T>(method: string, params: unknown, signal: AbortSignal): Promise<T>;
  /** Resolves once everything queued so far has been handed to the transport. */
  flush(): Promise<void>;
}

export interface Turn {
  freshPairedTurn?: boolean;
  devicePrompt?: boolean;
  /** Allows paging through local no-project summaries, not reading their transcripts. */
  projectlessListed?: boolean;
  control?: TurnControl;
  task?: { valid(): boolean; silent: boolean };
  dispatched?: boolean;
  tools?: Set<string>;
  operations?: Map<string, string>;
  runId?: string;
  cancelled?: boolean;
  /** Stopping this run alone must not withdraw the user's other answers. */
  limitedStop?: LimitedStop;
  /** User answers inherit the worker's limits, not the original sender's right to control them. */
  delegation?: { source: string; permissions: DelegatedPermissions; policy?: Delegation; followUp?: FollowUp["kind"] };
  /** Runs this follow-up was already waiting behind, up to the last independent prompt. */
  after?: ReadonlySet<string>;
  /** A refused insertion may belong to an older turn outside the successor chain. */
  fallbackOf?: string;
  promptId: string;
  startedAt: number;
  done: Promise<acp.PromptResponse>;
  /**
   * Started without a prompt: a Claude cycle after a monitor, cron job or task notification,
   * or, with `thread`, a turn Codex began by itself to go on with the chat's goal.
   */
  autonomous?: {
    resolve: (result: acp.PromptResponse) => void;
    reject: (error: Error) => void;
    thread?: boolean;
    /** Settles once a stop has worked or was given up. */
    stopping?: Promise<void>;
  };
}

/** A message another chat's agent sent ahead, or the user's answer to a background question. */
interface FollowUp {
  kind: "message" | "answer";
  /** The explicitly addressed turn had just finished when this message arrived. */
  predecessor?: string;
  /** Explicit after-turn answers wait behind earlier held work; auto answers can take user priority. */
  responseDelivery?: Question["responseDelivery"];
  /** A refused insertion stays associated with its original turn, even behind a replacement. */
  steeringRunId?: string;
  /** The chat that sent a message, or the one a worker that asked was working for. */
  source?: string;
  policy?: Delegation;
}

interface QueuedPrompt {
  followUp?: FollowUp;
  /** An explicit device/External MCP queue request must not pass an earlier prompt. */
  fifo?: boolean;
  /** Not started by itself: the turn it waited for did not end normally. */
  held?: HoldReason;
  /** Keep all applicable stop boundaries while waiting for the next slot. */
  after?: ReadonlySet<string>;
  /** The user wants it sent even if the chat cannot be brought up to date. */
  released?: boolean;
  runId: string;
  promptId: string;
  blocks: acp.ContentBlock[];
  /** Extra `_meta.codeaw` for the agent, e.g. a companion wake-up. */
  meta?: Record<string, unknown>;
  /** Safe display metadata for a queued bridge wake-up, never its private prompt. */
  logMeta?: Record<string, unknown>;
  done: Promise<acp.PromptResponse>;
  resolve: (r: acp.PromptResponse) => void;
  reject: (e: unknown) => void;
}

export class BridgeSession {
  readonly work = new WorkTracker();
  workTimer?: NodeJS.Timeout;
  completedTurn?: CompletedTurn;
  /** Looks again whether a follow-up can start. */
  startTimer?: NodeJS.Timeout;
  catchingUp?: Promise<void>;
  stopReason?: string;
  entries?: LogEntry[];
  readonly subscribers = new Set<ClientHandle>();
  turn?: Turn;
  desktop?: DesktopState;
  observedDesktopRun?: string;
  queue: QueuedPrompt[] = [];
  /** Invalidates fallback sends that were still waiting on the agent when the entire chat was stopped. */
  sessionStops = 0;
  /** For answers, remember the original turn until steering actually settles. */
  readonly steering = new Map<string, Turn | undefined>();
  dequeues?: Map<string, Extract<CodeawEvent, { type: "dequeued" }>>;
  readonly pending = new Map<string, PendingRequest>();
  mcpSettingInProgress = false;
  receipts?: Map<string, PromptReceipt>;
  /** Agent process generation in which this session is live; 0 = not live. */
  backendGen = 0;
  /** When the agent was last asked to open this chat, which it then read from its own transcript. */
  loadedAt = 0;
  suppressUpdates = false;
  /** Above zero while saved history is being rebuilt; those entries are not new activity. */
  replaying = 0;
  /** Normalize a native reload off to the side. Live decisions and queued input stay
   * on the real session until the complete replacement is ready to publish. */
  replayTarget?: BridgeSession;
  staging = false;
  replayingEpoch?: string;
  /** Notices already in the log, so a resumed agent cannot repeat them. */
  notices?: Set<string>;
  /** Latest plan entries emitted in this session, to avoid duplicate checklist snapshots. */
  lastPlan?: acp.PlanEntry[];
  /** Top-level checklist tools whose follow-up updates may omit `name`/`title`. */
  checklistTools?: Map<string, "steps" | "plan" | "todos">;
  activating?: Promise<void>;
  midRun?: { type: string; mid: string; parent?: string };
  lastActivity = Date.now();
  stale = false;
  emitted?: { state: TurnState; queued: number; desktopConnected?: boolean; nativeTurnId?: string; promptId?: string };
  metaTimer?: NodeJS.Timeout;
  /** The thread status codex-acp last reported; undefined when the thread is not open there. */
  threadStatus?: string;
  threadTimer?: NodeJS.Timeout;
  /** The chat has worked on a Codex goal, so its next turn may start without a prompt. */
  goal = false;
  /** Names of the commands the agent offers in this chat. */
  commands?: Set<string>;
  /** The state devices last got in `_codeaw/activity`, and the report of a goal's pause held back from them. */
  reported?: TurnState;
  /** Tokens in the agent's context as last reported, and whether it dropped sharply since the last prompt. */
  contextUsed?: number;
  compacted?: boolean;
  idleTimer?: NodeJS.Timeout;

  constructor(public meta: SessionMeta) {}

  get id(): string {
    return this.meta.id;
  }

  /** Prompts that start as soon as the running turn ends. */
  get queued(): number {
    return this.queue.reduce((n, q) => n + Number(!q.held), 0);
  }

  get state(): TurnState {
    if ([...this.pending.values()].some((request) => codeawMeta(request.params).async !== true)) return "requires_action";
    if (this.desktop?.connected && this.desktop.state !== "idle") return this.desktop.state;
    return this.turn ? "running" : this.pending.size ? "requires_action" : "idle";
  }
}

export interface ManagerOptions {
  runtime?: Policy;
  idleSessionCloseMs: number;
  idleAgentStopMs: number;
  hostName: string;
  /** Tests stand in for a running Claude desktop app; see NativeActivity.claudeDesktopHolder. */
  claudeProcessAlive?: (pid: number) => boolean;
  /** Tests stand in for ending the desktop app's process; see endClaudeProcess. */
  endClaudeProcess?: (holder: DesktopHolder) => Promise<ProcessEnd>;
  /** How often open chats are checked for turns taken in another app; 0 turns the check off. */
  followMs?: number;
  /** Bridge-side permission auto-accept defaults store. */
  autoAccept?: AutoAcceptStore;
}

/** Options of `follow_conversation` once its target is known. */
export interface FollowQuery extends MessageQuery { format?: "messages" | "chunks"; waitMs?: number }

/** Messages agents may leave waiting in one chat. */
const MAX_FOLLOW_UPS = 20;
const SLOT_RETRY_MS = 2000;

const clip = (text: string, length: number) => text.length <= length ? text : `${text.slice(0, length - 1)}…`;

/** The same UUID for the same request, so that a repeated call finds the message it already sent. */
function uuidFrom(value: unknown): string {
  const hex = digest(value);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const followUpStatus = (row: DeliveryRow | undefined) => row?.state === "queued" && row.held ? "held" : row?.state ?? "running";

function answerPayload(q: Question) {
  const action = q.state === "answered" ? "accept" : q.state === "declined" ? "decline" : "cancel";
  const meta = { answer: { questionId: q.id, question: q.question, action, ...(q.answer !== undefined ? { answer: q.answer } : {}) } };
  const followUp: FollowUp = { kind: "answer", responseDelivery: q.responseDelivery, steeringRunId: q.steeringRunId, ...q.delegation };
  return { text: answerText(q), meta, followUp };
}

/** A hold/receipt update alone is not proof that the original user input made it to disk. */
function loggedInputs(entries: LogEntry[]) {
  const prompts = new Set<string>(), holds = new Map<string, unknown>(), questions = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === "event") {
      if (entry.event.type === "elicitation_request") questions.add(entry.event.requestId);
      continue;
    }
    const u = entry.update;
    if (u.sessionUpdate !== "user_message_chunk") continue;
    const meta = codeawMeta(u);
    if (typeof meta.promptId !== "string") continue;
    if (u.content.type !== "text" || u.content.text) prompts.add(meta.promptId);
    if ("held" in meta) holds.set(meta.promptId, meta.held);
  }
  return { prompts, holds, questions };
}

/** Commands whose acceptance reserves and creates a run on the other Bridge. */
const startsTurn = (cmd: PeerCommand): cmd is Extract<PeerCommand, { name: "continue_conversation" | "steer_conversation" }> =>
  cmd.name === "continue_conversation" || (cmd.name === "steer_conversation" && cmd.delivery === "after_turn");

/** Updates that only change session-level snapshot state. They do not split a run of chunks. */
const SNAPSHOT_UPDATES = new Set(["usage_update", "available_commands_update", "config_option_update", "current_mode_update", "session_info_update"]);
const ORPHAN_TTL_MS = 30_000;
const FOLLOW_MS = 3000;
/** Our own reads and closes may stamp the transcript up to this long before we note the contact. */
const MOVED_SLACK_MS = 1000;
/** A transcript that stopped mid-turn this long ago is not being written any more. */
const ABANDONED_TURN_MS = 2 * 60_000;
/** An agent may still write its last lines this long after the bridge began to stop it. */
const AGENT_STOP_MS = 10_000;
const FOLLOW_RETRY_MS = 60_000;
/** A turn cancelled before it began still starts briefly, and the reason of a failure follows its status. */
const THREAD_SETTLE_MS = 300;
/** Codex takes up to about a second between two turns of a goal. */
const GOAL_PAUSE_MS = 3000;
/** Codex ends a cancelled turn well within this time. */
const THREAD_STOP_MS = 1500;
/** codex-acp refuses a change of the goal well within this time. */
const GOAL_REFUSAL_MS = 3000;

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function configOrder(option: { id: string; category?: string | null }): number {
  return option.category === "model" || option.id === "model" ? 0 : option.category === "thought_level" || option.id === "reasoning_effort" ? 2 : 1;
}

function selectValues(option?: { options?: unknown[] | null }): { value: unknown; name?: string }[] {
  if (!Array.isArray(option?.options)) return [];
  return option.options.flatMap((choice: any) => Array.isArray(choice?.options) ? choice.options : [choice])
    .filter((choice) => choice?.value !== undefined);
}

/** A catalog can omit valid custom models. Fall back only after a definite rejection. */
function valueRetired(option: acp.SessionConfigOption | undefined, wanted: unknown, error: unknown): boolean {
  if (!option || option.type !== "select" || configOrder(option) === 1 || !(error instanceof acp.RequestError) || error.code !== -32602) return false;
  const values = selectValues(option);
  return values.length > 0 && !values.some((candidate) => sameJson(candidate.value, wanted)) &&
    errorMessage(error).toLowerCase().includes(`invalid value for config option ${option.id.toLowerCase()}:`);
}

function optionName(option: { id?: string; name?: string | null } | undefined, id: string): string {
  return option?.name ?? id;
}

function errorMessage(err: unknown): string {
  if (err instanceof acp.RequestError) {
    const details = (err.data as any)?.details ?? (err.data as any)?.message;
    return details && typeof details === "string" && !err.message.includes(details) ? `${err.message}: ${details}` : err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

function later(a: string | undefined, b: string | undefined): string | undefined {
  return a && b ? (Date.parse(b) > Date.parse(a) ? b : a) : (a ?? b);
}

function toRequestError(err: unknown): acp.RequestError {
  if (err instanceof acp.RequestError) return err;
  return acp.RequestError.internalError(undefined, errorMessage(err));
}

const DEFAULT_PAGE_BYTES = 192 * 1024;
/** Files one chat keeps readable for paired devices; the oldest grants lapse first. */
const MAX_SHARED_FILES = 256;
/** Other folders one chat's conversation tools may reach; the oldest grants lapse first. */
const MAX_CONVERSATION_DIRS = 16;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function beforeOf(page: { before?: number }): { before?: number } {
  return page.before === undefined ? {} : { before: page.before };
}

function modeOf(meta: SessionMeta): string | undefined {
  const opt = meta.configOptions?.find((o: any) => o.id === "mode") as any;
  if (opt && typeof opt.currentValue === "string") return opt.currentValue;
  return meta.modes?.currentModeId ?? undefined;
}

/** The turn was stopped before the agent was asked anything. */
class TurnStopped extends Error {}

/** Memories the user attached to a message in the app. */
function memoryRefsOf(params: acp.PromptRequest): { memoryRefs?: string[] } {
  const refs = codeawMeta(params as any).memoryRefs;
  if (!Array.isArray(refs)) return {};
  const memoryRefs = refs.filter((r): r is string => typeof r === "string" && r.length > 0 && r.length <= 800).slice(0, 10);
  return memoryRefs.length ? { memoryRefs } : {};
}

export class SessionManager implements AgentHandlers, McpHost {
  private readonly sessions = new Map<string, BridgeSession>();
  private readonly deleting = new Set<string>();
  private readonly clients = new ClientRegistry((s, c) => this.questions.detach(s.id, c.id));
  private readonly importing = new Map<string, Promise<BridgeSession>>();
  private readonly rebuilding = new Map<string, Promise<BridgeSession>>();
  /** Chats whose durable queue or questions await readable session metadata. */
  private readonly deferredFollowUps = new Set<string>();
  private readonly orphans = new Map<string, { at: number; params: acp.SessionNotification }[]>();
  private readonly nativeInfo = new Map<string, acp.SessionInfo>();
  private readonly forking = new Map<string, Promise<Record<string, unknown>>>();
  private readonly quotaContinuations = new Map<string, Promise<void>>();
  private readonly recovery = new QuotaRecovery();
  private readonly quotaAvailable = new Set<string>();
  private readonly quotaTimers = new Map<string, NodeJS.Timeout>();
  private readonly native = new NativeActivity();
  /** Activity times recovered from logs saved before `activityAt` existed; null = none found. */
  private readonly recovered = new Map<string, string | null>();
  private sweepTimer?: NodeJS.Timeout;
  private reconcileTimer?: NodeJS.Timeout;
  private peerAdmissionCursor?: PeerChildCursor;
  private reconcilingPeerPage = false;
  private readonly reconciling = new Map<string, Promise<void>>();
  private followTimer?: NodeJS.Timeout;
  private following = false;
  private readonly followingSessions = new Map<string, Promise<void>>();
  /** Chats whose catch-up failed, and when to try again. */
  private readonly followRetry = new Map<string, number>();
  /** Chats whose turn here just ended, while the desktop app's own process for them is being closed. */
  private readonly handingBack = new Set<string>();
  /** Chats whose hand-back waits for work in the desktop app's process to end; tried again every sweep. */
  private readonly handBackOwed = new Set<string>();
  private shuttingDown = false;
  /** Shown file → chats that showed it; built from the saved chats on first use. */
  private shareIndex?: Map<string, Set<string>>;
  notifier?: PushNotifier;
  /** Local desktop fallback; never pass conversation text or tool arguments. */
  desktopNotice?: (sessionId: string, kind: PushKind, relevant?: () => boolean) => void;
  liveActivity?: LiveActivityPush;
  cpa?: CpaUsageService;
  /** The bridge's own tools for agents; absent when disabled in the config. */
  mcp?: McpServer;
  peers?: ConversationPeers;
  /** Memories and past conversations of all agents; absent when turned off or without SQLite. */
  memory?: MemoryService;
  recall?: Recall;
  get memoryEnabled(): boolean { return this.memory?.enabled === true; }
  get activeSessionCount(): number {
    return [...this.sessions.values()].filter(s => s.turn || s.queued || s.pending.size).length;
  }
  /** Checks folders agents name in conversation tools against the devices' workspace rules; unset refuses them. */
  pathGuard?: Pick<PathGuard, "directory">;
  /** Optional listener for Bridge lifecycle events (used by Companion event-triggered tasks). */
  onBridgeEvent?: (event: BridgeEvent) => void;
  /** How long a device has to confirm a notice before the bridge pushes instead. */
  notifyAckMs = 5000;
  private readonly autoAccept: AutoAcceptStore;
  private readonly runs: RunLedger;
  private readonly permissions: Permissions;
  /** Background questions of every chat. */
  private readonly questions: Questions;

  constructor(
    private readonly registry: AgentRegistry,
    private readonly store: SessionStore,
    private readonly opts: ManagerOptions,
  ) {
    this.runs = new RunLedger(store.dataDir, opts.runtime);
    if (termux && !this.runs.available) {
      throw new Error("Termux requires working node:sqlite. Check Node, private storage and other Bridge processes.");
    }
    this.permissions = new Permissions(this.runs.controls, (s,e) => this.appendEvent(s,e), s => this.emitState(s),
      () => this.inboxChanged(), (s,title,relevant) => this.push(s, "permission", title, relevant));
    this.autoAccept = opts.autoAccept ?? new AutoAcceptStore();
    this.questions = new Questions(this.runs.deliveries, {
      session: id => this.shuttingDown || this.deleting.has(id) || this.store.isDeleted(id) ? undefined : this.sessions.get(id) ?? this.fromDisk(id),
      event: (s, e) => this.appendEvent(s, e, true), changed: s => { this.activity(s); this.inboxChanged(); },
      push: (s, title, relevant) => this.push(s, "permission", title, relevant),
      deliver: (s, q) => void this.deliverAnswer(s, q).catch(error => log.warn(`answer to ${q.id}: ${errorMessage(error)}`)),
    });
  }

  start(): void {
    this.restoreFollowUps();
    this.sweepTimer = setInterval(() => void this.sweep(), 60_000);
    this.sweepTimer.unref();
    this.reconcileTimer = setInterval(() => {
      void this.reconcilePeerAdmissions().catch(() => { /* fail closed and retry */ });
    }, 30_000);
    this.reconcileTimer.unref();
    const followMs = this.opts.followMs ?? FOLLOW_MS;
    if (followMs > 0) {
      this.followTimer = setInterval(() => void this.follow(), followMs);
      this.followTimer.unref();
    }
  }

  /** Only a paired interactive prompt, not a timer, quota continuation, child,
   * replayed blob URI or permission delegated by another agent. */
  isPairedCompanionTurn(sessionId: string, runId: string): boolean {
    const s = this.sessions.get(sessionId);
    return s?.meta.agentId === "companion" && s.turn?.runId === runId &&
      s.turn.freshPairedTurn === true && !s.turn.cancelled;
  }

  canUseImages(sessionId: string, runId: string): boolean {
    return this.isPairedCompanionTurn(sessionId, runId);
  }

  companionPersonaChanged(): void {
    // Invalidate paired clients' caches without broadcasting prompt contents.
    for (const c of this.clients) void c.notify("_codeaw/companion/personaChanged", {});
  }

  companionContext(sessionId: string, runId: string): RunContext {
    const s = this.sessions.get(sessionId);
    if (!runId || s?.turn?.runId !== runId || s.turn.cancelled || s.meta.agentId !== "companion") {
      throw new RuntimeDenied("No matching Companion run");
    }
    return new RunContext(this.runs, sessionId, runId);
  }

  private inboxChanged(): void {
    for (const c of this.clients) if (c.inbox) void c.notify("_codeaw/inbox/changed", {});
  }

  inbox() {
    const inbox = this.recorded(this.runs.controls.inbox());
    return { ...inbox, pending: [...inbox.pending, ...this.questions.all().map((q): Record<string, unknown> => ({
      requestId: q.id, sessionId: q.sessionId, runId: q.runId ?? "", kind: "elicitation", expiresAt: q.expiresAt, revision: 1, background: true }))] };
  }

  externalInbox() {
    const inbox = this.inbox();
    const pending = inbox.pending.map<Record<string, unknown>>(item => {
      const s = typeof item.sessionId === "string" ? this.sessions.get(item.sessionId) : undefined;
      const p = typeof item.requestId === "string" ? s?.pending.get(item.requestId) : undefined;
      const q = item.background ? this.runs.deliveries.question(String(item.requestId)) : undefined;
      if (q) return { ...item, question: q.question, form: q.request.requestedSchema };
      return p?.kind === "permission" ? { ...item, toolCall: p.params.toolCall, options: p.params.options } : item;
    });
    return { ...inbox, pending };
  }

  respond(c: ClientHandle, params: Record<string, unknown>) {
    return this.permissions.respond(this.requireLoaded(params.sessionId), c, params);
  }

  reconcile(params: Record<string, unknown>) {
    const { sessionId, operationId, revision } = params;
    if (typeof sessionId !== "string" || typeof operationId !== "string" || typeof revision !== "number" ||
        !this.runs.controls.reconcile(sessionId, operationId, revision)) {
      throw acp.RequestError.invalidRequest(undefined, "Invalid or stale operation");
    }
    this.inboxChanged();
    return { reconciled: true };
  }

  /** Trusted local IPC / outbound publisher only. Never load a session or
   * trigger a provider, and never treat a storage fault as a deletion. */
  denRun(runId: string) {
    const run = this.runs.get(runId);
    this.requireRuntime();
    if (!run) return;
    const { kind, state, revision, attempt, createdAt, updatedAt } = run;
    const attention: "input" | "approval" | "quota" | undefined = (state === "waiting" && (run.reason === "approval" || run.reason === "input")) ||
      (state === "paused" && run.reason === "quota") ? run.reason : undefined;
    return { runId, kind, state, revision, attempt, createdAt, updatedAt, attention };
  }

  runDetails(params: Record<string, unknown>) {
    const s = this.requireLoaded(params.sessionId);
    const run = typeof params.runId === "string" ? this.runs.get(params.runId)
      : params.runId === undefined && typeof params.promptId === "string" ? this.runs.find(s.id, params.promptId) : undefined;
    if (!run || run.sessionId !== s.id) throw acp.RequestError.invalidParams(undefined, "Unknown run");
    const related = this.recorded(this.runs.related(run));
    const artifacts = params.artifacts === true ? this.ensureEntries(s).flatMap(e =>
      e.kind === "event" && e.event.type === "card" && e.event.card.kind === "files" && e.event.card.turnPromptId === run.promptId
        ? e.event.card.files.map(({ name, path, size }) => ({ name, path, size })) : []) : undefined;
    return { run, ...related, artifacts, receipts: this.recorded(this.runs.controls.receipts(s.id, run.runId)), budget: this.runs.budget(run.runId) };
  }

  private requireRuntime(): void {
    if (!this.runs.available || this.shuttingDown) {
      throw acp.RequestError.internalError(undefined, "Runtime storage unavailable or bridge stopping; check the bridge log before retrying");
    }
  }

  private recorded<T>(value: T | undefined): T {
    this.requireRuntime();
    if (value === undefined) throw acp.RequestError.invalidRequest(undefined, "Run is not eligible for dispatch");
    return value;
  }

  listRuns({ sessionId, before, all }: { sessionId?: unknown; before?: unknown; all?: unknown }) {
    if (before !== undefined && (typeof before !== "number" || !Number.isSafeInteger(before) || before < 1)) {
      throw acp.RequestError.invalidParams(undefined, "Invalid before cursor");
    }
    return this.recorded(this.runs.list(all === true && sessionId === undefined ? undefined : this.requireLoaded(sessionId).id, before));
  }

  runEvents({ sessionId, runId, after }: { sessionId?: unknown; runId?: unknown; after?: unknown }) {
    if (typeof runId !== "string" || !UUID.test(runId) ||
        (after !== undefined && (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0))) {
      throw acp.RequestError.invalidParams(undefined, "Invalid runId or after cursor");
    }
    return this.recorded(this.runs.events(this.requireLoaded(sessionId).id, runId, after));
  }

  private supersedeQuota(s: BridgeSession): void {
    const blocked = s.meta.quotaBlocked;
    if (!blocked) return;
    const previous = this.runs.find(s.id, blocked.promptId);
    if (previous?.state === "paused") this.runs.transition(previous.runId, "cancelled", "superseded");
    s.meta.quotaBlocked = undefined;
    this.saveMeta(s);
  }

  /** Called by the bridge-owned CPA watcher whenever a provider recovers. */
  continueQuotaBlocked(provider: string): Promise<void> {
    return this.recovery.run(provider, () => this.recoverProvider(provider));
  }

  private async recoverProvider(provider: string): Promise<void> {
    if (this.shuttingDown) return;
    this.quotaAvailable.add(provider);
    this.onBridgeEvent?.({ kind: "quota_recovered", sessionId: "", agentId: provider, title: `CPA ${provider} quota recovered` });
    const metas = new Map<string, SessionMeta>();
    for (const meta of this.store.listMetas()) metas.set(meta.id, meta);
    for (const session of this.sessions.values()) metas.set(session.id, session.meta);
    let found = false, next = Infinity;
    for (const meta of metas.values()) {
      if (meta.quotaBlocked?.provider !== provider || meta.connection === "desktop") continue;
      found = true;
      // The provider's own retry time, or the backoff of a continuation that failed,
      // outranks quota that may belong to another account than this chat's.
      const retryAt = meta.quotaBlocked.retryAt ?? 0;
      if (retryAt > Date.now()) { next = Math.min(next, retryAt); continue; }
      const s = this.sessions.get(meta.id) ?? this.fromDisk(meta.id);
      if (!s || s.turn || s.pending.size > 0 || s.queued > 0 || s.desktop?.connected) continue;
      const running = this.quotaContinuations.get(s.id);
      if (running) continue;
      const operation = this.autoContinue(s).finally(() => this.quotaContinuations.delete(s.id));
      this.quotaContinuations.set(s.id, operation);
      await operation;
      if (!this.quotaAvailable.has(provider) || this.shuttingDown) break;
    }
    if (!found) this.quotaAvailable.delete(provider);
    this.recheckQuota(provider, next);
  }

  /** A recovery signal comes once. Chats it found too early are looked at again when due. */
  private recheckQuota(provider: string, at: number): void {
    clearTimeout(this.quotaTimers.get(provider));
    this.quotaTimers.delete(provider);
    if (!Number.isFinite(at) || this.shuttingDown) return;
    const timer = setTimeout(() => {
      this.quotaTimers.delete(provider);
      if (this.quotaAvailable.has(provider)) void this.continueQuotaBlocked(provider);
    }, Math.min(Math.max(0, at - Date.now()), 2 ** 31 - 1));
    timer.unref();
    this.quotaTimers.set(provider, timer);
  }

  private blockQuota(s: BridgeSession, provider: string, promptId: string, message: string): void {
    const at = Date.now(), wait = retryDelay(message);
    this.quotaAvailable.delete(provider);
    // The stated wait is rounded to seconds, and arriving a moment early costs a backoff.
    s.meta.quotaBlocked = { provider, promptId, at, ...(wait ? { retryAt: at + wait + 5000 } : {}) };
    this.cpa?.markProviderUnavailable(provider);
    this.saveMeta(s, true);
  }

  /** Whether a chat exists in codeaw (and was not deleted). */
  hasSession(id: string): boolean {
    if (this.store.isDeleted(id) || this.deleting.has(id)) return false;
    return this.sessions.has(id) || !!this.store.readMeta(id);
  }

  private taskWorker(meta: SessionMeta) {
    if (!this.opts.runtime?.allowBackgroundDelegation || meta.connection === "desktop" || meta.origin !== "bridge" ||
        this.deleting.has(meta.id) || this.store.isDeleted(meta.id) || !this.registry.has(meta.agentId) || highEffort(meta)) return;
    const agent = this.registry.get(meta.agentId);
    if (agent.config.transport && agent.config.transport !== "acp") return;
    if (!meta.projectless) {
      try { if (!this.pathGuard || !samePath(meta.cwd, this.pathGuard.directory(meta.cwd))) return; }
      catch { return; }
    }
    const settings = meta.configOptions?.map(o => [o.id, o.currentValue]);
    const mode = meta.configOptions?.find(o => o.category === "mode" || o.id === "mode")?.currentValue ?? meta.modes?.currentModeId;
    if (/bypass|yolo|danger|full[-_ ]?access|auto[-_ ]?approve/i.test(String(mode))) return;
    const fingerprint = digest([meta.id, meta.agentId, meta.backendId, meta.cwd, meta.createdAt, settings, meta.modes?.currentModeId,
      agent.config.command, agent.config.args]);
    return { sessionId: meta.id, agentId: meta.agentId, title: meta.title, cwd: meta.cwd, mode, fingerprint };
  }

  taskWorkers() {
    if (!this.opts.runtime?.allowBackgroundDelegation) return [];
    const metas = new Map(this.store.listMetas().map(m => [m.id, m]));
    for (const [id, chat] of this.sessions) metas.set(id, chat.meta);
    return [...metas.values()].flatMap(m => this.taskWorker(m) ?? []);
  }

  verifyWorker(worker: NonNullable<Task["worker"]>) {
    const s = this.requireLoaded(worker.sessionId);
    if (s.stale || s.meta.quotaBlocked || this.taskWorker(s.meta)?.fingerprint !== worker.fingerprint) {
      throw new Error("Worker unavailable or settings changed; select and authorize again");
    }
  }

  startTask(sessionId: string, task: Task, attempt: Attempt, valid: () => boolean, silent: boolean, promptOverride?: string) {
    if (this.shuttingDown || !valid()) throw new Error("Task paused");
    const s = this.requireLoaded(sessionId);
    const check = () => {
      if (task.worker) {
        if (task.worker.sessionId !== s.id) throw new Error("Worker mismatch");
        this.verifyWorker(task.worker);
      } else if (s.meta.agentId !== "companion") throw new Error("Invalid task target");
      return valid() && !this.shuttingDown;
    };
    if (!check() || s.turn || s.queued || s.pending.size || s.mcpSettingInProgress || s.activating || s.state !== "idle") return;
    const promptId = crypto.randomUUID();
    const runId = this.recorded(this.runs.create(s.meta, promptId, "scheduled", {
      taskId: task.id, occurrenceId: attempt.id, originRunId: attempt.originRunId,
    }, highEffort(s.meta)));
    const effectivePrompt = promptOverride ?? task.prompt;
    const label = `⏰ ${task.label}`;
    const blocks: acp.ContentBlock[] = [{ type: "text", text: task.worker ? effectivePrompt : label }];
    const wakeup = task.worker ? undefined : { label: task.label, prompt: effectivePrompt, ...(task.allowedTools?.length ? { allowedTools: task.allowedTools } : {}) };
    this.logUserMessage(s, blocks, promptId, { taskId: task.id, ...(wakeup && { wakeup: { label: task.label } }) });
    this.receipt(s, promptId, "received");
    const done = this.runTurn(s, runId, promptId, blocks, { promptMeta: wakeup ? { wakeup } : undefined, task: { valid: check, silent } })
      .then(r => r.stopReason === "cancelled" ? "cancelled" as const : r.stopReason === "end_turn" && !codeawMeta(r as any).blocked ? "completed" as const : "failed" as const,
        () => "failed" as const);
    return { runId, sessionId, done };
  }

  /**
   * Starts a turn the bridge itself asks for, such as a companion wake-up, without any
   * client. The chat shows `label` as the message; `meta` goes to the agent with the
   * prompt and into the log (minus `wakeup.prompt`). When the chat is busy the turn is
   * queued, or skipped when `queueIfBusy` is false.
   */
  async startBridgeTurn(sessionId: string, label: string, meta: Record<string, unknown>, opts: { queueIfBusy: boolean }):
    Promise<{ outcome: "started" | "queued" | "busy"; promptId: string; done: Promise<acp.PromptResponse> }> {
    if (this.shuttingDown) throw new Error("The bridge is stopping");
    const s = this.requireLoaded(sessionId);
    const busy = !!s.turn || s.queued > 0 || s.pending.size > 0 || s.mcpSettingInProgress || s.activating !== undefined || s.state !== "idle";
    if (busy && !opts.queueIfBusy) return { outcome: "busy", promptId: "", done: Promise.resolve({ stopReason: "cancelled" }) };
    const promptId = crypto.randomUUID();
    const blocks = [{ type: "text", text: label }] as acp.ContentBlock[];
    const wakeup = meta.wakeup && typeof meta.wakeup === "object" ? meta.wakeup as Record<string, unknown> : undefined;
    const runId = this.recorded(this.runs.create(s.meta, promptId, wakeup ? "scheduled" : "background",
      { scheduleId: typeof wakeup?.scheduleId === "string" ? wakeup.scheduleId : undefined }));
    const logged = wakeup ? { ...meta, wakeup: { scheduleId: wakeup.scheduleId, label: wakeup.label, silentAllowed: wakeup.silentAllowed === true } } : meta;
    if (busy) {
      this.logUserMessage(s, blocks, promptId, { ...logged, queued: true });
      this.receipt(s, promptId, "received");
      const done = this.enqueuePrompt(s, runId, promptId, blocks, meta, false, logged);
      done.catch(() => undefined);
      return { outcome: "queued", promptId, done };
    }
    this.logUserMessage(s, blocks, promptId, logged);
    this.receipt(s, promptId, "received");
    return { outcome: "started", promptId, done: this.runTurn(s, runId, promptId, blocks, { promptMeta: meta }) };
  }

  private async autoContinue(s: BridgeSession): Promise<void> {
    const blocked = s.meta.quotaBlocked;
    if (!blocked || s.turn || s.pending.size > 0 || s.queued > 0 || s.desktop?.connected) return;
    const promptId = crypto.randomUUID();
    const blocks = [{ type: "text", text: "繼續" }] as acp.ContentBlock[];
    const previous = this.runs.find(s.id, blocked.promptId);
    // Pre-ledger quota markers have no original run. A stale marker for an
    // already resumed or interrupted run must never trigger another dispatch.
    if (previous && (previous.state !== "paused" || previous.promptId !== blocked.promptId)) {
      s.meta.quotaBlocked = undefined;
      this.saveMeta(s, true);
      return;
    }
    // Older stops could commit the chat boundary but leave the quota marker armed.
    if (previous && this.runs.deliveries.chatStoppedSince(s.id, previous.runId)) {
      if (!this.runs.available) return;
      this.runs.transition(previous.runId, "cancelled");
      s.meta.quotaBlocked = undefined;
      this.saveMeta(s, true);
      return;
    }
    if (previous && (previous.kind === "delegated" || previous.kind === "scheduled" || previous.kind === "observed" ||
        this.runs.controls.uncertain(previous.runId) !== false || cpaProvider(s.meta) !== blocked.provider)) return;
    const runId = previous?.runId ?? this.runs.create(s.meta, promptId, "background");
    if (!runId) return;
    s.meta.quotaBlocked = undefined;
    this.saveMeta(s, true);
    this.logUserMessage(s, blocks, promptId, { autoContinue: true });
    this.receipt(s, promptId, "received");
    try {
      await this.runTurn(s, runId, promptId, blocks, { retryOf: previous?.promptId });
    } catch {
      // runTurn records the error and re-arms quotaBlocked when it is another quota failure.
    }
    const meta: SessionMeta = s.meta;
    const again = meta.quotaBlocked;
    if (again?.promptId !== promptId) return;
    // The provider looked recovered and this chat still hit its limit. The same evidence
    // would send this prompt again after every poll, so each failure in a row waits longer.
    again.failures = (blocked.failures ?? 0) + 1;
    again.retryAt = Math.max(again.retryAt ?? 0, Date.now() + continuationBackoff(again.failures));
    this.saveMeta(s, true);
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    if (this.followTimer) clearInterval(this.followTimer);
    for (const timer of this.quotaTimers.values()) clearTimeout(timer);
    this.quotaTimers.clear();
    for (const s of this.sessions.values()) {
      for (const timer of [s.workTimer, s.threadTimer, s.idleTimer]) clearTimeout(timer);
      s.turn?.control?.close();
      for (const pr of [...s.pending.values()]) this.permissions.settle(s, pr, pr.cancelValue, undefined);
      if (s.turn?.autonomous) {
        s.turn.autonomous.reject(new Error("Bridge stopped"));
        s.turn = undefined;
      }
      for (const q of s.queue.splice(0)) {
        q.resolve({ stopReason: "cancelled" });
        if (q.followUp) continue; // Kept in the ledger, and taken up again by restoreFollowUps.
        this.runs.transition(q.runId, "cancelled");
        this.appendEvent(s, { type: "dequeued", promptId: q.promptId, cancelled: true });
      }
      this.saveMeta(s, true);
    }
    this.runs.shutdown();
    this.store.closeAll();
  }

  // ───────────────────────────── clients ─────────────────────────────

  get clientCount(): number {
    return this.clients.size;
  }

  addClient(c: ClientHandle): void {
    this.clients.add(c);
  }

  removeClient(c: ClientHandle): void {
    this.clients.remove(c);
    // Anything still waiting for an answer now may need a push.
    if (this.clients.size === 0) {
      for (const s of this.sessions.values()) {
        for (const pr of s.pending.values()) this.push(s, "permission", pr.title, () => !pr.settled);
      }
    }
  }

  detach(c: ClientHandle, sessionId: unknown): void {
    const s = typeof sessionId === "string" ? this.sessions.get(sessionId) : undefined;
    if (s) this.clients.detach(c, s);
  }

  setClientState(c: ClientHandle, params: Parameters<ClientRegistry["setClientState"]>[1]) {
    this.clients.setClientState(c, params);
  }

  broadcastMemoryChanged(what: string): void {
    for (const client of this.clients) if (client.memory) void client.notify("_codeaw/memory/changed", { what });
  }

  broadcastAgentsChanged(): void {
    const agents = this.registry.describe();
    for (const client of this.clients) {
      void client.notify("_codeaw/agents/changed", { agents });
    }
  }

  /** Create a dedicated or child Orchestrator session backed by the built-in companion backend. */
  async createOrchestratorSession(opts: {
    sourceSessionId?: string;
    cwd?: string;
    projectless?: boolean;
    ticketId?: string;
    title?: string;
    depth?: number;
    model?: string;
    effort?: string;
  }): Promise<{ sessionId: string; cwd: string }> {
    const agent = this.requireAgent("companion");
    await agent.ensureStarted();
    const projectless = opts.projectless === true || !opts.cwd;
    const cwd = projectless ? "" : (this.pathGuard ? this.pathGuard.directory(opts.cwd!) : opts.cwd!);
    const initialConfig: Record<string, unknown> = {};
    if (opts.model) initialConfig.model = opts.model;
    if (opts.effort) initialConfig.effort = opts.effort;
    const created = await this.newSession(undefined, {
      cwd,
      mcpServers: [],
      _meta: {
        codeaw: {
          agentId: "companion",
          ...(projectless ? { projectless: true } : {}),
          ...(Object.keys(initialConfig).length ? { initialConfig } : {}),
          orchestratorSession: {
            ...(opts.ticketId ? { ticketId: opts.ticketId } : {}),
            ...(opts.title ? { title: opts.title } : {}),
            ...(opts.sourceSessionId ? { parentSessionId: opts.sourceSessionId } : {}),
            ...(opts.depth ? { depth: opts.depth } : {}),
          },
        },
      },
    } as acp.NewSessionRequest);
    const session = this.requireLoaded(created.sessionId);
    if (opts.sourceSessionId) {
      this.showCard(opts.sourceSessionId, {
        kind: "conversation",
        sessionId: created.sessionId,
        title: session.meta.title ?? opts.title ?? "Orchestrator Session",
      });
    }
    return { sessionId: created.sessionId, cwd: session.meta.cwd };
  }

  /** Start a delegated turn on a child Orchestrator (companion) session, never targeting the user's home chat. */
  async startOrchestratorChildTurn(
    source: string,
    target: string,
    message: string,
    homeSessionId?: string,
  ): Promise<{ sessionId: string; runId: string; promptId: string; done: Promise<{ status: "completed" | "failed" | "cancelled"; summary?: string }> }> {
    if (this.shuttingDown) throw new ToolError("The bridge is stopping");
    if (!target.startsWith("companion:")) throw new ToolError("Target is not an orchestrator session");
    if (target === source) throw new ToolError("Cannot delegate to the same chat");
    if (homeSessionId && target === homeSessionId) throw new ToolError("Cannot target the main companion home chat as a child worker");
    const parent = this.conversationSource(source, true);
    const chat = this.requireLoaded(target);
    if (chat.state !== "idle" || chat.queued || chat.mcpSettingInProgress) {
      throw new ToolError("Orchestrator worker is busy; use status to wait or steer to send a mid-turn update");
    }
    await this.ensureActive(chat);
    const blocks: acp.ContentBlock[] = [{ type: "text", text: message }];
    const promptId = crypto.randomUUID();
    const runId = this.recorded(this.runs.create(chat.meta, promptId, "delegated", { parentRunId: parent.turn?.runId }, highEffort(chat.meta), source));
    this.logUserMessage(chat, blocks, promptId, { sourceSessionId: source, delegatedPermissions: "user" });
    this.receipt(chat, promptId, "received");
    const done = this.runTurn(chat, runId, promptId, blocks, { delegation: { source, permissions: "user" } }).then(result => {
      let summary = "";
      for (const entry of this.ensureEntries(chat)) {
        if (entry.kind !== "update") continue;
        const u = entry.update;
        if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" &&
            codeawMeta(u).turnPromptId === promptId && !parentToolCallId(u)) {
          summary = (summary + u.content.text).slice(-12_000);
        }
      }
      return {
        status: result.stopReason === "cancelled" ? "cancelled" as const
          : result.stopReason === "end_turn" && !codeawMeta(result).blocked ? "completed" as const : "failed" as const,
        summary: summary.trim() || undefined,
      };
    });
    void done.catch(() => undefined);
    this.showCard(source, { kind: "conversation", sessionId: chat.id, title: chat.meta.title ?? "Orchestrator Session" });
    return { sessionId: chat.id, runId, promptId, done };
  }

  /** Steer a running child Orchestrator (companion) session mid-turn. */
  async steerOrchestratorChild(source: string, target: string, message: string) {
    if (!target.startsWith("companion:")) throw new ToolError("Target is not an orchestrator session");
    const parent = this.conversationSource(source, true);
    const chat = this.requireLoaded(target);
    const live = this.conversationSteering(parent, chat);
    if (typeof live === "string") throw new ToolError(live);
    const { agent, turn, runId } = live;
    const blocks: acp.ContentBlock[] = [{ type: "text", text: message }];
    const promptId = crypto.randomUUID();
    this.logUserMessage(chat, blocks, promptId, { sourceSessionId: source, queued: true, steered: false, insertingInto: turn.promptId });
    this.receipt(chat, promptId, "received");
    const outcome = await this.steerPrompt(chat, agent, runId, promptId, blocks).catch(() => {
      this.logUserMessage(chat, [{ type: "text", text: "" }], promptId, { queued: false });
      throw new ToolError("Delivery was not confirmed; nothing was queued.");
    });
    if (outcome !== "injected") {
      if (outcome === "promptRequired") {
        this.appendEvent(chat, { type: "dequeued", promptId, cancelled: true });
        this.receipt(chat, promptId, "failed");
      }
      throw new ToolError("The orchestrator worker did not accept the steering message.");
    }
    return { sessionId: chat.id, runId, turnPromptId: turn.promptId, promptId, steered: true, state: chat.state };
  }

  initializeResponse(): acp.InitializeResponse {
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, embeddedContext: true, audio: false },
        mcpCapabilities: { http: false, sse: false },
        sessionCapabilities: { list: {}, resume: {}, close: {}, delete: {} },
      },
      agentInfo: { name: "codeaw-bridge", title: "codeaw", version: VERSION },
      authMethods: [],
      _meta: { codeaw: { version: 1, host: this.opts.hostName, agents: this.registry.describe(), projectless: true, editPrompts: true, fileArchives: true,
        ...(termux ? { terminal: !!termuxPty(), remoteDesktop: false } : {}),
        runActivity: this.runs.available, runEvents: this.runs.available ? 1 : false, inbox: this.runs.available, managedQuota: true,
        autoAccept: this.autoAcceptState(), memory: !!this.memory, bridgeId: this.peers?.bridgeId,
        ...(this.mcp ? { agentTools: this.mcp.toolNames } : {}) } },
    };
  }

  autoAcceptState(): AutoAcceptState {
    return this.autoAccept.getState();
  }

  effectiveAutoAccept(s: BridgeSession): AutoAcceptMode {
    if (s.turn?.task) return "off";
    return s.meta.autoAccept ?? this.autoAccept.defaultFor(s.meta.agentId);
  }

  setBridgeAutoAccept(params: { default?: unknown; agentId?: unknown; mode?: unknown }): AutoAcceptState {
    const hasDefault = params.default !== undefined;
    const hasAgent = params.agentId !== undefined;
    if (!hasDefault && !hasAgent) {
      throw acp.RequestError.invalidParams(undefined, "Specify default and/or agentId");
    }
    if (hasDefault && !isAutoAcceptMode(params.default)) {
      throw acp.RequestError.invalidParams(undefined, "Invalid autoAccept default mode");
    }
    if (hasAgent) {
      if (typeof params.agentId !== "string" || !params.agentId) {
        throw acp.RequestError.invalidParams(undefined, "agentId must be a non-empty string");
      }
      if (params.mode !== null && !isAutoAcceptMode(params.mode)) {
        throw acp.RequestError.invalidParams(undefined, "mode must be off, edits, tools, all, or null");
      }
      if (params.mode !== null && !this.registry.has(params.agentId)) {
        throw acp.RequestError.invalidParams(undefined, `Unknown agent "${params.agentId}"`);
      }
    }
    if (hasDefault) this.autoAccept.setDefault(params.default as AutoAcceptMode);
    if (hasAgent) this.autoAccept.setAgent(params.agentId as string, params.mode as AutoAcceptMode | null);
    const state = this.autoAcceptState();
    for (const c of this.clients) void c.notify("_codeaw/auto_accept", state);
    for (const s of this.sessions.values()) this.settleAutoAccepted(s);
    return state;
  }

  setSessionAutoAccept(params: { sessionId?: unknown; mode?: unknown }): { sessionId: string; mode: AutoAcceptMode | null; effective: AutoAcceptMode } {
    const s = this.requireLoaded(params.sessionId);
    if (params.mode !== null && !isAutoAcceptMode(params.mode)) {
      throw acp.RequestError.invalidParams(undefined, "mode must be off, edits, tools, all, or null");
    }
    s.meta.autoAccept = params.mode === null ? undefined : params.mode;
    this.saveMeta(s, true);
    const result = { sessionId: s.id, mode: s.meta.autoAccept ?? null, effective: this.effectiveAutoAccept(s) };
    for (const c of s.subscribers) void c.notify("_codeaw/session/auto_accept", result);
    this.settleAutoAccepted(s);
    return result;
  }

  private settleAutoAccepted(s: BridgeSession): void {
    const mode = this.effectiveAutoAccept(s);
    if (mode === "off" || s.pending.size === 0) return;
    for (const pr of [...s.pending.values()]) {
      if (pr.settled || pr.kind !== "permission") continue;
      const bridgeEligible = pr.reviewable || (s.meta.agentId === "companion" && codeawMeta(pr.params).async !== true);
      const optionId = pr.interaction ? this.autoConfirmMcp(s, pr.interaction)
        : bridgeEligible ? autoAcceptOption(mode, pr.params as acp.RequestPermissionRequest, pr.reported)?.optionId : undefined;
      if (optionId) {
        this.permissions.settle(s, pr, { outcome: { outcome: "selected", optionId } }, undefined, "Bridge 自動接受");
      }
    }
  }

  // ───────────────────────────── the bridge's own tools (MCP) ─────────────────────────────

  /**
   * Credentials that connect a chat on this agent to the bridge's MCP server: the chat's
   * own token, or a new one to `bind` once the agent has named the session.
   */
  private mcpToken(agent: AgentBackend, sessionId?: string): string | undefined {
    if (!this.mcp || !this.givesTools(agent)) return undefined;
    const opts = { conversations: agent.config.transport === "companion" };
    return sessionId ? this.mcp.tokenFor(sessionId, opts) : this.mcp.issue(opts);
  }

  /** `fromDesktop`: the chat began in the Claude desktop app, whose turn tools it then also gets. */
  private mcpServers(token: string | undefined, fromDesktop = false): acp.McpServer[] {
    if (!token || !this.mcp) return [];
    return fromDesktop ? [this.mcp.entry(token), this.mcp.entry(token, DESKTOP_TURN_SERVER)] : [this.mcp.entry(token)];
  }

  /** Whether the Claude desktop app wrote this chat's transcript (see desktop-compat.ts). */
  private fromClaudeDesktop(agentId: string, backendId: string, cwd?: string): boolean {
    if (!this.registry.has(agentId)) return false;
    const agent = this.registry.get(agentId);
    return this.native.fromClaudeDesktop(agent.id, agent.config, backendId, cwd);
  }

  /**
   * The Claude desktop app's own Claude Code process for this chat, while the app has it open.
   * Two Claude Code processes on one chat both append to its transcript, each from its own
   * copy of the conversation: the app then finds the chat taken over by another program.
   */
  private desktopHolder(s: BridgeSession): DesktopHolder | undefined {
    if (!this.registry.has(s.meta.agentId) || s.meta.connection === "desktop") return undefined;
    const agent = this.registry.get(s.meta.agentId);
    return this.native.claudeDesktopHolder(agent.id, agent.config, s.meta.backendId, this.opts.claudeProcessAlive);
  }

  /**
   * After a turn codeaw ran in a chat the desktop app also holds: the app's process started
   * before that turn and never saw it, so the next message typed there would continue from
   * before the turn and drop it from the conversation. Ended while idle, the app starts a new
   * process from the transcript, with the turn in it, when the person next writes there.
   */
  private async handBack(s: BridgeSession): Promise<void> {
    if (this.handingBack.has(s.id)) return;
    this.handingBack.add(s.id);
    const owed = this.handBackOwed.delete(s.id);
    try {
      const holder = this.desktopHolder(s);
      // Mid-turn there, both have written already; nothing is gained by cutting that turn short.
      if (!holder || holder.busy || holder.startedAt === undefined) return;
      const agent = this.registry.get(s.meta.agentId);
      const last = this.native.lastChainWrite(agent.id, agent.config, s.meta.backendId, s.meta.cwd);
      if (!last || last.desktop || last.at <= holder.startedAt) return;
      // A subagent running in the background there would be lost with the process.
      const outcome = this.native.desktopSubagentAtWork(agent.id, agent.config, s.meta.backendId, s.meta.cwd)
        ? "working" : await (this.opts.endClaudeProcess ?? endClaudeProcess)(holder);
      if (outcome === "ended") {
        // Ended from outside, it could not take its own entry out of the registry of running sessions.
        this.native.forgetClaudeProcess(agent.id, agent.config, s.meta.backendId, holder);
        log.info(`${s.id} was continued here; closed Claude Desktop's own process for it (${holder.pid}), so the app reads the chat again on its next message`);
      } else if (outcome === "working") {
        this.handBackOwed.add(s.id);
        if (!owed) log.info(`${s.id} was continued here; Claude Desktop's own process for it (${holder.pid}) has a command or a subagent running, so it is closed once that is over. A message sent from the app before then may leave this turn out`);
      } else if (outcome !== "gone" && outcome !== "unsupported") {
        log.warn(`${s.id} was continued here, but Claude Desktop's own process for it (${holder.pid}) stays as it was (${outcome}); a message sent from the app may leave this turn out`);
      }
    } catch (err) {
      log.warn(`could not hand ${s.id} back to Claude Desktop: ${errorMessage(err)}`);
    } finally {
      this.handingBack.delete(s.id);
    }
  }

  /**
   * While the Claude desktop app has the chat open, only it writes the chat between codeaw's
   * turns (see desktopHolder): closes codeaw's own process for it. True when it did.
   */
  private async yieldToDesktop(s: BridgeSession): Promise<boolean> {
    if (s.turn || s.activating || s.pending.size || s.steering.size || s.queued || !s.backendGen || this.handingBack.has(s.id) || !this.registry.has(s.meta.agentId)) return false;
    const agent = this.requireAgent(s.meta.agentId);
    if (s.backendGen !== agent.generation || agent.hasBackgroundWork?.(s.meta.backendId) || !this.desktopHolder(s)) return false;
    log.info(`Claude Desktop has ${s.id} open; closing codeaw's Claude Code process for it`);
    await this.releaseBackend(s);
    return s.backendGen === 0;
  }

  /**
   * Whether the desktop app wrote the chat's newest message after codeaw's process read the chat.
   * That process then lacks it, and would continue from before it.
   */
  private desktopWroteSince(s: BridgeSession): boolean {
    if (s.meta.connection === "desktop" || !this.registry.has(s.meta.agentId)) return false;
    const agent = this.registry.get(s.meta.agentId);
    const last = this.native.lastChainWrite(agent.id, agent.config, s.meta.backendId, s.meta.cwd);
    return !!last?.desktop && last.at > s.loadedAt;
  }

  /**
   * Whether another app is in the middle of a turn in a chat codeaw already knows (see turnOver).
   * Never so for an agent whose desktop app codeaw joins live: opening is how its turn is followed.
   */
  private otherTurnRunning(s: BridgeSession): boolean {
    if (s.meta.connection === "desktop" || !this.registry.has(s.meta.agentId) || this.registry.get(s.meta.agentId).sessionConnection) return false;
    const moved = this.movedElsewhere(s);
    return moved ? !this.turnOver(s, moved) : !!this.desktopHolder(s)?.busy;
  }

  /**
   * The same for a chat codeaw has not opened before. Loading a chat whose transcript ends in
   * an unanswered message makes the agent answer it, which would write into that turn.
   */
  private busyElsewhere(agentId: string, backendId: string, cwd: string | undefined, now = Date.now()): boolean {
    if (!this.registry.has(agentId)) return false;
    const agent = this.registry.get(agentId);
    if (agent.sessionConnection) return false;
    if (this.native.claudeDesktopHolder(agent.id, agent.config, backendId, this.opts.claudeProcessAlive)?.busy) return true;
    const turn = this.native.lastTurn(agent.id, agent.config, backendId, cwd);
    return !!turn && !turn.settled && now - Date.parse(turn.at) <= ABANDONED_TURN_MS;
  }

  /** No agent process of codeaw's holds this chat: it was closed, or the agent restarted since. */
  private passive(s: BridgeSession): boolean {
    if (s.meta.connection === "desktop" || !this.registry.has(s.meta.agentId)) return false;
    return !s.backendGen || s.backendGen !== this.registry.get(s.meta.agentId).generation;
  }

  private nativeTurn(s: BridgeSession): TranscriptTurn | undefined {
    if (s.meta.connection === "desktop" || !this.registry.has(s.meta.agentId)) return undefined;
    const agent = this.registry.get(s.meta.agentId);
    return this.native.lastTurn(agent.id, agent.config, s.meta.backendId, s.meta.cwd);
  }

  /**
   * Whether the process codeaw has open on this chat wrote the message. Nobody has to ask for it:
   * Claude Code reports a background command that ended, or that was lost with the process before,
   * and Codex goes on with a goal. Codeaw hears of such a turn only once it says something.
   */
  private wroteItself(s: BridgeSession, turn: TranscriptTurn): boolean {
    if (this.passive(s)) return false;
    if (s.threadStatus === "active") return true;
    const agent = this.registry.get(s.meta.agentId);
    return this.native.ownKind(agent.config, turn) && Date.parse(turn.at) >= s.loadedAt &&
      // With a second process of its kind on the chat, either may have written it.
      (this.native.writersAlive(agent.id, agent.config, s.meta.backendId, turn, this.opts.claudeProcessAlive, 2) ?? 0) < 2;
  }

  /** The newest message that codeaw's own process did not write; those up to `since` are known already. */
  private othersTurn(s: BridgeSession, since: string | undefined): TranscriptTurn | undefined {
    const turn = this.nativeTurn(s);
    if (!turn || turn.at === since || !this.wroteItself(s, turn)) return turn;
    const agent = this.registry.get(s.meta.agentId);
    return this.native.lastTurnOfOthers(agent.id, agent.config, s.meta.backendId, s.meta.cwd,
      (line) => this.native.ownKind(agent.config, line) && Date.parse(line.at) >= s.loadedAt, since ? Date.parse(since) : 0);
  }

  /** The latest native turn when another app wrote since codeaw last read or wrote the chat. */
  private movedElsewhere(s: BridgeSession): TranscriptTurn | undefined {
    const turn = s.meta.unread ? this.nativeTurn(s) : this.othersTurn(s, s.meta.nativeThrough);
    if (!turn) return;
    // Never use a timestamp advanced by queue bookkeeping to dismiss a new native
    // turn. This also catches changes inside the clock-slack interval.
    const watched = s.meta.queuedNative;
    if (watched !== undefined && (turn.at !== watched?.at || turn.settled !== watched.settled || this.unanswered(s, turn))) return turn;
    if (!s.meta.unread && turn.at === s.meta.nativeThrough) return undefined;
    const at = Date.parse(turn.at);
    return s.meta.unread || at > Date.parse(s.meta.nativeThrough ?? s.meta.updatedAt) ||
      at > Date.parse(s.meta.updatedAt) + MOVED_SLACK_MS ? turn : undefined;
  }

  /** Reopening can take seconds. Only the position observed before it is known to have
   * been imported; a newer turn must not be hidden behind our own new timestamp. */
  private checkNativePosition(s: BridgeSession, before: TranscriptTurn | undefined, imported: boolean): void {
    const now = this.othersTurn(s, before?.at);
    if (imported) {
      s.meta.nativeThrough = before?.at ?? s.meta.updatedAt;
      if (s.meta.queuedNative !== undefined) s.meta.queuedNative = before ? { ...before } : null;
    }
    const changed = !!now && (now.at !== before?.at || now.settled !== before.settled);
    if (imported || changed) this.setUnread(s, changed);
  }

  /** The metadata is the single source of truth, including while the backend is live. */
  private setUnread(s: BridgeSession, unread: boolean): void {
    if (!!s.meta.unread === unread) return;
    s.meta.unread = unread || undefined;
    this.saveMeta(s, true);
  }

  /** Once a log write or backend contact advances updatedAt, its timestamp can no longer prove an external write. */
  private noteUnread(s: BridgeSession, closing = false): void {
    if (s.meta.unread || s.replaying || s.meta.connection === "desktop" || (!closing && (s.turn || s.activating))) return;
    if (this.movedElsewhere(s) || ((!this.passive(s) || closing) && this.desktopWroteSince(s))) { this.setUnread(s, true); return; }
    // Who wrote a message can no longer be told once the process is gone, or the bridge has restarted.
    const turn = this.nativeTurn(s);
    if (turn && turn.at !== s.meta.nativeThrough && this.wroteItself(s, turn)) s.meta.nativeThrough = turn.at;
  }

  /** Whether the message may belong to a turn that is still running in another app. */
  private unanswered(s: BridgeSession, turn: TranscriptTurn, now = Date.now()): boolean {
    return !turn.settled && now - Date.parse(turn.at) <= ABANDONED_TURN_MS && !this.wroteItself(s, turn) && !this.cutShort(s, turn);
  }

  /** Whether the turn was codeaw's own and went down with its process, so that nobody will finish it. */
  private cutShort(s: BridgeSession, turn: TranscriptTurn): boolean {
    if (!this.passive(s)) return false;
    if (turn.entrypoint !== undefined) {
      const agent = this.registry.get(s.meta.agentId);
      if (!this.native.ownKind(agent.config, turn)) return false;
      const alive = this.native.writersAlive(agent.id, agent.config, s.meta.backendId, turn, this.opts.claudeProcessAlive);
      if (alive !== undefined) return alive === 0;
    }
    // Codex does not say who wrote a message, but the bridge knows which of its own turns ended with it.
    const at = Date.parse(turn.at), run = this.runs.interrupted(s.id);
    return !!run?.startedAt && !!run.endedAt && at >= run.startedAt && at <= run.endedAt + AGENT_STOP_MS;
  }

  /**
   * Whether the other app's turn is over. Loading a chat whose transcript ends in an unanswered
   * message makes the agent answer it there, which would write into that app's running turn.
   */
  private turnOver(s: BridgeSession, turn: TranscriptTurn, now = Date.now()): boolean {
    return !this.unanswered(s, turn, now) && !this.desktopHolder(s)?.busy;
  }

  /**
   * Brings the chats open on a device up to date with turns taken in another app, once each
   * such turn is over. Codeaw's process for the chat is closed again at once, so the other
   * app stays its only writer.
   */
  async follow(now = Date.now()): Promise<void> {
    if (this.following || this.shuttingDown) return;
    this.following = true;
    try {
      for (const s of [...this.sessions.values()]) {
        if (s.subscribers.size) await this.followSession(s, now);
      }
    } finally {
      this.following = false;
    }
  }

  private followSession(s: BridgeSession, now = Date.now()): Promise<void> {
    const running = this.followingSessions.get(s.id);
    if (running) return running;
    const follow = (async () => {
      if (this.shuttingDown || s.turn || s.activating || s.pending.size || s.steering.size || s.queued) return;
      if (this.importing.has(s.id) || this.rebuilding.has(s.id) || (this.followRetry.get(s.id) ?? 0) > now) return;
      // A chat the desktop app opened after codeaw's last turn in it: the app's turns are followed from here on.
      if (!this.passive(s) && !(await this.yieldToDesktop(s))) return;
      if (s.turn || s.activating || s.pending.size || s.steering.size || s.queued || this.rebuilding.has(s.id)) return;
      const moved = this.movedElsewhere(s);
      if (!moved || !this.turnOver(s, moved, now)) return;
      if (!(await this.catchUp(s))) return;
      // Opening the chat made Codex go on with an active goal; closing it again would only hide that.
      if (s.threadStatus === "active") return;
      if (!s.turn && !s.activating && !s.queued && !s.pending.size) await this.releaseBackend(s);
    })().finally(() => this.followingSessions.delete(s.id));
    this.followingSessions.set(s.id, follow);
    return follow;
  }

  /**
   * Before codeaw reopens a chat to send into it: take in the turns another app added. Reopening
   * leaves the agent's replay out, so those turns would otherwise never reach codeaw's history.
   */
  private async catchUpForSend(s: BridgeSession, forQueue = false): Promise<boolean> {
    const running = this.rebuilding.get(s.id);
    if (running) {
      return running.then(() => true, () => false);
    }
    const inUse = () => !!s.turn || !!s.activating || (!forQueue && s.queued > 0) || s.pending.size > 0;
    if (inUse()) return true;
    let own: string | undefined;
    if (!this.passive(s)) {
      // A terminal can write the native transcript while our process is still live, too.
      if (s.meta.connection === "desktop" || (!this.movedElsewhere(s) && !this.desktopWroteSince(s))) return true;
      if (s.steering.size) throw acp.RequestError.invalidRequest(undefined, "Waiting for the agent to confirm an insertion; try again shortly");
      log.info(`Another app continued ${s.id}; closing the backend that has not seen that`);
      const last = this.nativeTurn(s);
      // Its process may take a moment to go, and must not pass for another app's meanwhile.
      if (last && this.wroteItself(s, last)) own = last.at;
      await this.releaseBackend(s);
      if (inUse()) return true;
      if (!this.passive(s)) return false;
    }
    const moved = this.movedElsewhere(s);
    if (!moved) return true;
    if (s.steering.size) throw acp.RequestError.invalidRequest(undefined, "Waiting for the agent to confirm an insertion; try again shortly");
    if (moved.at !== own && this.unanswered(s, moved)) {
      throw acp.RequestError.invalidRequest(undefined, "Another app is in the middle of a turn in this chat. Send this after that turn ends.");
    }
    return this.catchUp(s);
  }

  /** Re-reads a chat another app continued. False when the agent could not open it. */
  private async catchUp(s: BridgeSession): Promise<boolean> {
    log.info(`${s.id} was continued in another app; reading it again`);
    try {
      await this.rebuild(s);
    } catch (err) {
      this.followRetry.set(s.id, Date.now() + FOLLOW_RETRY_MS);
      log.warn(`could not bring ${s.id} up to date: ${errorMessage(err)}`);
      return false;
    }
    this.followRetry.delete(s.id);
    return true;
  }

  /** Rebuilds a chat's log from the agent's own history and sends it whole to open screens. */
  private rebuild(s: BridgeSession): Promise<BridgeSession> {
    let p = this.rebuilding.get(s.id);
    if (!p) {
      p = this.rebuildNow(s).finally(() => this.rebuilding.delete(s.id));
      this.rebuilding.set(s.id, p);
    }
    return p;
  }

  private async rebuildNow(s: BridgeSession): Promise<BridgeSession> {
    // Native replay is staged separately. Keep publishing real live events until
    // the swap, then send the new epoch whole rather than streaming its tail first.
    const epoch = s.replayingEpoch = s.meta.epoch;
    s.stale = true;
    const position = this.nativeTurn(s);
    let fresh: BridgeSession | undefined;
    try {
      fresh = await this.importFresh(s.id, s.meta.cwd, s);
      this.relogFollowUps(fresh);
      return fresh;
    } finally {
      s.replayingEpoch = undefined;
      this.checkNativePosition(s, position, !!fresh);
      if (s.meta.epoch !== epoch) {
        await Promise.all([...s.subscribers].map(c => this.attach(c, s, { mode: "full", complete: true })));
      }
    }
  }

  /** Whether chats on this agent get the bridge's tools. The Antigravity CLI takes no MCP servers. */
  private givesTools(agent: AgentBackend): boolean {
    return !!this.mcp && agent.config.mcp !== false && agent.config.transport !== "agy";
  }

  /** Agents whose chats conversation tools may create or prompt; never the companion itself. */
  private delegable(agent: AgentBackend): boolean {
    return this.givesTools(agent) && agent.config.transport !== "companion";
  }

  /** What this agent's model should be told about codeaw; undefined when its chats get no tools. */
  agentInstructions(agentId: string): string | undefined {
    return this.registry.has(agentId) && this.givesTools(this.registry.get(agentId)) ? this.mcp?.instructions : undefined;
  }

  mcpSession(sessionId: string): { cwd: string } | undefined {
    if (this.store.isDeleted(sessionId) || this.deleting.has(sessionId)) return undefined;
    const s = this.sessions.get(sessionId) ?? this.fromDisk(sessionId);
    return s && { cwd: s.meta.cwd };
  }

  /** Never store a presentation override in the transcript, or present it
   * on a different device's background tab. A lease is owned by one live run. */
  poseCompanion(sessionId: string, runId: string, mode: string): boolean {
    const session = this.requireLoaded(sessionId);
    const turn = session.turn;
    if (!runId || turn?.runId !== runId || turn.cancelled || session.meta.agentId !== "companion" ||
        session.replaying || session.state !== "running" || this.runs.get(runId)?.kind !== "interactive") return false;
    let sent = false;
    for (const client of session.subscribers) {
      if (!client.foreground || client.activeSessionId !== sessionId) continue;
      void client.notify("_codeaw/companion/pose", { sessionId, runId, mode });
      sent = true;
    }
    return sent;
  }

  /** A visual cue, not a log event. Reattaching or loading old pages must never replay it. */
  playCompanionAnimation(sessionId: string, actions: string[]): boolean {
    const session = this.requireLoaded(sessionId);
    if (session.meta.agentId !== "companion") return false;
    for (const client of session.subscribers) void client.notify("_codeaw/companion/play", { sessionId, actions });
    return session.subscribers.size !== 0;
  }

  showCard(sessionId: string, card: Card, share: string[] = []): string {
    const s = this.requireLoaded(sessionId);
    if (share.length) {
      const shared = new Set(s.meta.shared ?? []);
      for (const file of share) {
        shared.delete(file);
        shared.add(file);
      }
      s.meta.shared = [...shared].slice(-MAX_SHARED_FILES);
      this.indexShares(s.id, s.meta.shared);
      this.saveMeta(s, true);
    }
    const cardId = "k_" + crypto.randomBytes(6).toString("hex");
    if (card.kind === "files" && s.turn) card = { ...card, turnPromptId: s.turn.promptId };
    this.appendEvent(s, { type: "card", cardId, card });
    return cardId;
  }

  /** Who a chat is for the memory policy. A chat opened by another bridge's agent sees what that bridge may see, not what its local agent may. */
  private memoryActor(s: BridgeSession): Actor {
    const own = this.memory!.agentActor(s.meta, s.turn?.promptId);
    const owner = s.meta.peerOwner && /^(b_[0-9a-f]{32})\//.exec(s.meta.peerOwner)?.[1];
    return s.meta.peerOwner ? { kind: "peer", bridgeId: owner ?? "", agentId: s.meta.agentId, project: own.project, sessionId: s.id } : own;
  }

  async mcpMemory(source: string, name: string, args: Record<string, unknown>): Promise<string> {
    const s = this.mcpSession(source) && this.requireLoaded(source);
    if (!s) throw new ToolError("This chat no longer exists in codeaw");
    if (!this.memory) throw new ToolError("Memory is not available on this bridge");
    const result = await runMemoryTool(name, args, this.memoryActor(s), this.memory);
    if (result.saved || result.removed) this.showCard(source, { kind: "memory", saved: result.saved ? [result.saved] : [], removed: result.removed ? [result.removed] : [] });
    return result.text;
  }

  /** Context from memory for one message, as an extra block after the user's own. Never holds up or fails the turn. */
  private async recallBlock(s: BridgeSession, blocks: acp.ContentBlock[], turn: Turn, picked: string[] | undefined): Promise<acp.ContentBlock[]> {
    const native = s.meta.agentId === "companion";
    if (!this.memoryEnabled || !this.recall || s.meta.connection === "desktop" || s.meta.peerOwner || (native && !picked?.length)) return blocks;
    const compacted = s.compacted === true;
    s.compacted = false;
    try {
      const prompt = blocks.map(b => b.type === "text" ? b.text : "").join("\n");
      const first = !native && !this.ensureEntries(s).some(e => e.kind === "update" && (e.update.sessionUpdate === "agent_message_chunk" || e.update.sessionUpdate === "tool_call"));
      const recalled = await this.recall.forPrompt(s.meta, prompt, { first, compacted, picked, promptId: turn.promptId });
      return recalled ? [...blocks, { type: "text", text: recalled.text }] : blocks;
    } catch (error) {
      log.warn(`recall for ${s.id}: ${errorMessage(error)}`);
      return blocks;
    }
  }

  /** The chat shows what a turn drew on; then its state is kept for whoever continues the work. */
  private memoryAfterTurn(s: BridgeSession, turn: Turn): void {
    if (!this.memoryEnabled || this.shuttingDown) return;
    const items = this.memory!.takeUses(s.id);
    if (items.length) this.appendEvent(s, { type: "card", cardId: "k_" + crypto.randomBytes(6).toString("hex"), card: { kind: "memory_use", turnPromptId: turn.promptId, items } });
    if (s.meta.connection !== "desktop") void this.memory!.afterTurn(s.meta, turn).catch(error => log.debug(`checkpoint of ${s.id}: ${errorMessage(error)}`));
  }

  private conversationSource(id: string, writing = false): BridgeSession {
    if (!this.mcpSession(id)) throw new ToolError("This chat no longer exists in codeaw");
    const s = this.requireLoaded(id);
    if (s.meta.connection === "desktop" || !this.registry.has(s.meta.agentId) || !this.givesTools(this.registry.get(s.meta.agentId))) {
      throw new ToolError("This chat cannot use conversation tools");
    }
    if (writing && !s.turn) {
      // A user prompt can pass a held worker. Check who actually ran last.
      const latest = this.runs.deliveries.lastTurn(s.id) ?? this.runs.latest(s.id);
      if (latest?.taskId || latest?.originRunId || latest?.kind === "delegated" || latest?.state === "paused" || latest?.state === "cancelled" || latest?.state === "interrupted") {
        throw new ToolError("Start a new source turn before delegating");
      }
    }
    if (writing && s.turn?.cancelled) throw new ToolError("The source turn is stopping");
    if (writing && (s.turn?.delegation || s.turn?.task)) throw new ToolError("A delegated turn cannot start another conversation or turn");
    return s;
  }

  private conversationPeers(): ConversationPeers {
    if (!this.peers || !this.mcp?.toolNames.includes("list_conversations") || this.shuttingDown || !this.runs.available) {
      throw new ToolError("Peer conversation tools are disabled or unavailable");
    }
    return this.peers;
  }

  /** Never route PTY input through an ACP worker or a conversation policy.
   * Only an active, directly user-prompted chat can request its own shells. */
  async mcpTerminal(source: string, bridgeId: string, command: AgentTerminalCommand) {
    const peers = this.conversationPeers();
    const chat = this.conversationSource(source, true);
    const turn = this.activeInteraction(chat);
    const sourceRunId = turn.runId;
    if (!sourceRunId || !turn.devicePrompt || !turn.dispatched || turn.autonomous || chat.meta.peerOwner ||
        !this.delegable(this.registry.get(chat.meta.agentId)) || this.runs.get(sourceRunId)?.kind !== "interactive") {
      throw new ToolError("Agent terminals require an interactive user turn, not a worker or background job");
    }
    const target = peers.terminalTarget?.(bridgeId);
    if (!target || !peers.terminalCall) throw new ToolError("No active terminal grant from that Bridge");
    const event = { sourceSessionId: source, parentRunId: sourceRunId, bridgeId, operation: command.name,
      mutationId: "mutationId" in command ? command.mutationId : undefined };
    let sent = false;
    try {
      if ("mutationId" in command) {
        const label = target.name.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64);
        await this.confirmMcpAction(chat, "terminal", `遠端終端 · ${label} · ${command.name}`,
          terminalConfirmation(target, command));
      }
      if (this.conversationSource(source, true) !== chat || this.activeInteraction(chat) !== turn ||
          this.conversationPeers() !== peers || this.runs.get(sourceRunId)?.state !== "running") {
        throw new ToolError("Source turn changed before terminal dispatch");
      }
      this.recorded(this.runs.delegations.record({ ...event, event: "authorized" }));
      sent = true;
      const reply = await peers.terminalCall(target, { sourceSessionId: source, sourceRunId, command });
      if (chat.turn !== turn || turn.cancelled) throw new ToolError("Source turn ended; check terminal state before retrying");
      this.recorded(this.runs.delegations.record({ ...event, event: "completed" }));
      return reply;
    } catch (error) {
      this.runs.delegations.record({ ...event, event: sent ? "unconfirmed" : "denied" });
      if (error instanceof ToolError) throw error;
      throw new ToolError("Terminal request not confirmed. Check the terminal before retrying.");
    }
  }

  /** Only the authenticated peer transport can supply the peer and grant.
   * A claim without a final receipt is intentionally not dispatched twice. */
  async peerTerminal(terminals: AgentTerminals, peerId: string, generation: string, grantId: string, payload: unknown) {
    const { bridgeId } = this.conversationPeers();
    const parsed = terminalEnvelope.safeParse(payload);
    if (!parsed.success || bridgeId === peerId) throw new ToolError("Invalid terminal request");
    const { sourceSessionId, command } = parsed.data;
    const key = "mutationId" in command ? `terminal:${peerId}/${command.mutationId}` : undefined;
    try {
      if (key) {
        const fingerprint = digest([generation, grantId, sourceSessionId, command]);
        const prior = this.recorded(this.runs.beginPeerRequest(key, fingerprint));
        if (prior.receipt) return { ...prior.receipt, duplicate: true };
      }
      const response = terminalResult(bridgeId, await terminals.execute(peerId, generation, grantId, sourceSessionId, command));
      if (key) {
        // Never store shell input, output, environment or paths in receipts.
        this.recorded(this.runs.completePeerRequest(key, { bridgeId, terminalId: response.terminalId,
          ...(command.name === "terminal_close" && { closed: true }) }));
      }
      return response;
    } catch (error) {
      if (error instanceof RuntimeDenied) throw new ToolError(error.message);
      if (error instanceof ToolError) throw error;
      throw new ToolError("Terminal operation not confirmed; inspect the terminal before retrying");
    }
  }

  /** Local admin surface only. No MCP or peer command can grant delegation. */
  delegationPolicies() {
    const sessions = new Map(this.store.listMetas().map(m => [m.id, m]));
    for (const [id, s] of this.sessions) sessions.set(id, s.meta);
    const sources = [...sessions.values()].flatMap(m => {
      if (m.peerOwner || m.connection === "desktop" || this.deleting.has(m.id) || !this.registry.has(m.agentId) ||
          !this.givesTools(this.registry.get(m.agentId))) return [];
      const active = this.sessions.get(m.id)?.turn;
      const runId = active && !active.cancelled && active.runId && this.runs.get(active.runId)?.kind === "interactive" ? active.runId : undefined;
      return [{ sessionId: m.id, title: m.title?.slice(0, 120), runId }];
    });
    const history = this.recorded(this.runs.delegations.history());
    const now = Date.now();
    return { ...history, sources, policies: history.policies.filter(p =>
      (!p.expiresAt || p.expiresAt > now) && (p.scope !== "run" || sources.some(s => s.runId === p.sourceRunId))) };
  }

  grantDelegation(input: unknown, deviceId: string) {
    const parsed = policyInput.safeParse(input);
    if (!parsed.success) throw new ToolError("Invalid delegation policy");
    const policy = parsed.data;
    const peer = this.conversationPeers().list().find(p => p.bridgeId === policy.bridgeId);
    if (!peer?.capabilities?.includes("delegatePolicy")) throw new ToolError("Peer does not support delegation policies");
    const s = this.conversationSource(policy.sourceSessionId);
    if (s.id !== policy.sourceSessionId || s.meta.peerOwner || (policy.expiresAt !== undefined && policy.expiresAt <= Date.now()) ||
        (policy.scope === "run" ? !policy.sourceRunId || s.turn?.runId !== policy.sourceRunId || s.turn.cancelled ||
          this.runs.get(policy.sourceRunId)?.kind !== "interactive" : policy.sourceRunId !== undefined)) {
      throw new ToolError("Invalid or expired source/run for this delegation policy");
    }
    return this.recorded(this.runs.delegations.grant({ ...policy, id: crypto.randomUUID(), createdAt: Date.now() },
      peer.generation ?? "legacy", deviceId));
  }

  revokeDelegation(id: unknown, deviceId: string) {
    if (typeof id !== "string" || !UUID.test(id)) throw new ToolError("Invalid delegation policy ID");
    return this.recorded(this.runs.delegations.revoke(id, deviceId));
  }

  revokeDelegationsTo(bridgeId: string) {
    this.runs.delegations.revokeDestination(bridgeId);
  }

  /** A read-only status probe never resends the original prompt. Reservations
   * survive a timeout, disconnect, unknown receipt or stale network response. */
  async reconcilePeerAdmissions(policyId?: string) {
    const peers = this.peers;
    if (this.shuttingDown || !peers || !this.runs.available) return;
    const background = policyId === undefined;
    if (background && this.reconcilingPeerPage) return;
    // Advance even when every row is skipped or remains unresolved. A policy's
    // preflight is separate: its concurrency cap fits in one page.
    const page = this.runs.pendingPeerChildren(policyId, background ? this.peerAdmissionCursor : undefined);
    if (background) this.peerAdmissionCursor = page?.next;
    if (!page?.rows.length) return;
    if (background) this.reconcilingPeerPage = true;
    try {
      const linked = peers.list();
      await Promise.all(page.rows.map(row => {
        const key = String(row.id);
        const [bridgeId, lookup] = key.split("/");
        if (!linked.some(p => p.bridgeId === bridgeId && (p.generation ?? "legacy") === row.generation &&
            p.capabilities?.includes("delegatePolicy"))) return;
        if (!this.reconciling.has(key)) {
          this.reconciling.set(key, peers.call(bridgeId, { lookup, fingerprint: row.fingerprint }, String(row.generation)).then(raw => {
            if (this.shuttingDown || !raw || typeof raw !== "object" || !("outcome" in raw)) return;
            if (raw.outcome === "rejected") this.runs.rejectPeerChild(key);
            if ((raw.outcome === "settled" || raw.outcome === "admitted") && "sessionId" in raw &&
                typeof raw.sessionId === "string" && raw.sessionId.startsWith(`${bridgeId}/`)) {
              const receipt = peerAdmission(bridgeId, raw.sessionId.slice(bridgeId.length + 1), raw);
              this.runs.acceptPeerChild(key, receipt.runId, receipt.sessionId, raw.outcome === "settled");
            }
          }).catch(() => { /* still uncertain */ }).finally(() => this.reconciling.delete(key)));
        }
        return this.reconciling.get(key);
      }));
    } finally {
      if (background) this.reconcilingPeerPage = false;
    }
  }

  /** Outbound calls take their identity from the local per-chat MCP token, never from arguments. */
  async mcpPeer(source: string, bridgeId: string, cmd: PeerCommand): Promise<unknown> {
    const peers = this.conversationPeers();
    const s = this.conversationSource(source, true);
    const peer = peers.list().find(p => p.bridgeId === bridgeId);
    if (!peer || s.meta.peerOwner || s.turn?.autonomous) {
      throw new ToolError("Peer delegation is not authorized");
    }
    let parentRunId = s.turn?.runId;
    const { policy } = this.recorded(this.runs.delegations.current(source, bridgeId, peer.generation ?? "legacy", parentRunId));
    const event: DelegationEvent = { event: "authorized", policyId: policy?.id, operation: cmd.name, sourceSessionId: source,
      parentRunId, bridgeId, mutationId: "mutationId" in cmd ? cmd.mutationId : undefined };
    const admission = startsTurn(cmd) ? `${bridgeId}/${cmd.mutationId}` : undefined;
    const old = (capability: string) => !peer.capabilities?.includes(capability);
    let note: string | undefined;
    if (cmd.name === "steer_conversation" && cmd.delivery === "after_turn" && old("conversationQueue")) {
      throw new ToolError("That Bridge is too old to queue messages. Wait until the chat is idle and use continue_conversation, or ask the user to update it");
    }
    if (cmd.name === "follow_conversation" && cmd.view && old("conversationMessages")) {
      if (cmd.cursor && /^[bt]:/.test(cmd.cursor)) throw new ToolError("Invalid cursor for that Bridge; follow again without a cursor");
      // It rejects fields it does not know. Whole messages cannot be put together here without moving its entire log.
      const { view: _, ...plain } = cmd;
      cmd = plain;
      note = "That Bridge is older: it returns raw chunks from the beginning and ignores format, order, limit and filters.";
    }
    let sent = false;
    try {
      if (policy) {
        if (!peer.capabilities?.includes("delegatePolicy")) throw new ToolError("Peer cannot enforce delegation policy");
        authorizeCommand(policy, cmd);
      }
      if ("mutationId" in cmd) {
        const turn = this.activeInteraction(s);
        if (!parentRunId || this.runs.get(parentRunId)?.kind !== "interactive") throw new ToolError("Requires an interactive source turn");
        if (!policy && cmd.name !== "respond_conversation_permission") {
          const warning = admission && cmd.name === "steer_conversation" ? " · starts a new turn after the current one, normal approvals"
            : cmd.name === "steer_conversation" ? " · retains the turn's approval policy"
            : cmd.name === "continue_conversation" ? ` · permissions: ${cmd.permissions}` : "";
          await this.confirmMcpAction(s, "delegation", `Subbridge · ${cmd.name}${warning}`,
            `Bridge: ${bridgeId}\n${JSON.stringify(cmd, null, 2)}`);
        }
        if (admission && policy) await this.reconcilePeerAdmissions(policy.id);
        // A known offline peer is a local refusal, not a delivery attempt.
        // Do not charge a new reservation or refund a previous uncertain one.
        if (admission) await peers.preflight?.(bridgeId);
        const current = peers.list().find(p => p.bridgeId === bridgeId);
        if (this.conversationSource(source, true).turn !== turn || turn.cancelled || !current || current.generation !== peer.generation ||
            this.recorded(this.runs.delegations.current(source, bridgeId, current.generation ?? "legacy", parentRunId)).policy?.id !== policy?.id) {
          throw new ToolError("Source turn, link or delegation policy changed");
        }
      }
      if (admission) parentRunId = this.recorded(this.runs.reservePeerChild(parentRunId!, admission, digest([source, cmd]),
        digest([`${peers.bridgeId}/${source}`, cmd]), policy, peer.generation,
        cmd.name === "steer_conversation" ? `${bridgeId}/${cmd.sessionId}` : undefined));
      this.recorded(this.runs.delegations.record(event, policy?.scope === "once" && "mutationId" in cmd));
      sent = true;
      const response = await peers.call(bridgeId, { depth: 1, sourceSessionId: source, parentRunId, command: cmd, policy },
        peer.generation ?? "legacy");
      if (admission && startsTurn(cmd)) {
        const reply = peerAdmission(bridgeId, cmd.sessionId, response);
        this.recorded(this.runs.acceptPeerChild(admission, reply.runId, reply.sessionId));
      }
      this.recorded(this.runs.delegations.record({ ...event, event: "completed" }));
      return note && response && typeof response === "object" ? { ...response, note } : response;
    } catch (error) {
      if (admission && error instanceof PeerRejected) this.runs.rejectPeerChild(admission);
      this.runs.delegations.record({ ...event, event: !sent || error instanceof PeerRejected ? "denied" : "unconfirmed" });
      if (error instanceof ToolError || error instanceof RuntimeDenied) throw new ToolError(error.message);
      throw new ToolError("Remote request not confirmed. Inspect status or retry with exactly the same mutationId and arguments.");
    }
  }

  /** Called only by the authenticated delegate-scoped peer transport. The peer cannot
   * select a local parent, a native history, a device, or a different peer's chat. */
  async peerConversation(peerId: string, payload: unknown): Promise<unknown> {
    const { bridgeId } = this.conversationPeers();
    if (peerId === bridgeId) throw new ToolError("Invalid peer");
    const lookup = peerLookup.safeParse(payload);
    if (lookup.success) return this.recorded(this.runs.peerReceipt(`${peerId}/${lookup.data.lookup}`, lookup.data.fingerprint));
    const { actor, cmd } = parsePeerRequest(peerId, payload);
    const key = actor.requestKey;
    let claimed = false;
    try {
      if (key) {
        const prior = this.recorded(this.runs.beginPeerRequest(key, digest([actor.id, cmd])));
        if (typeof prior.receipt?.rejected === "string") throw new PeerRejected(prior.receipt.rejected);
        if (prior.receipt) return { ...prior.receipt, duplicate: true };
        claimed = true;
      }
      if (actor.policy) {
        if (actor.policy.bridgeId !== bridgeId) throw new ToolError("Delegation policy target mismatch");
        authorizeCommand(actor.policy, cmd);
      }
      const result: Record<string, unknown> = { ...await this.dispatchPeer(actor, cmd), bridgeId };
      for (const field of ["sessionId", "runId"]) {
        if (typeof result[field] === "string") result[field] = `${bridgeId}/${result[field]}`;
      }
      if (key) {
        // Persist identifiers only. No request content, settings or transcript in the ledger.
        const receipt = Object.fromEntries(["bridgeId", "sessionId", "runId", "parentRunId", "promptId", "cursor", "requestId", "decision"]
          .filter(k => result[k] !== undefined).map(k => [k, result[k]]));
        this.recorded(this.runs.completePeerRequest(key, receipt));
      }
      return result;
    } catch (error) {
      if (error instanceof PeerRejected) throw error;
      if (startsTurn(cmd) && claimed && key && !actor.admitted) {
        const reason = error instanceof RuntimeDenied || error instanceof ToolError ? error.message : "Rejected before remote admission";
        if (this.runs.rejectPeerRequest(key, reason)) throw new PeerRejected(reason);
      }
      if (error instanceof RuntimeDenied || error instanceof ToolError) throw new ToolError(error.message);
      throw new ToolError("Remote operation not confirmed; inspect the executing Bridge");
    }
  }

  private async dispatchPeer(peer: PeerActor, cmd: PeerCommand) {
    const { policy } = peer;
    const usable = (id: string) => (!policy || policy.agents.includes(id)) && this.registry.has(id) && this.delegable(this.registry.get(id));
    if ("sessionId" in cmd && policy) {
      const chat = this.conversationTarget(peer, cmd.sessionId);
      this.checkPeerTarget(policy, chat.meta, cmd.name !== "get_conversation_settings" && cmd.name !== "set_conversation_setting");
      const grant = chat.turn?.delegation;
      if (grant && !policy.permissions.includes(grant.permissions)) throw new ToolError("Permission mode outside delegation policy");
      if (grant && cmd.name === "steer_conversation" && cmd.delivery !== "after_turn" && grant.policy?.id !== policy.id) {
        throw new ToolError("Steering requires the original delegation policy");
      }
    }
    switch (cmd.name) {
      case "list_conversations": {
        const chats = this.store.listMetas().filter(meta => meta.peerOwner === peer.id && usable(meta.agentId) &&
          (!policy || allowedWorkspace(policy, meta.projectless ? undefined : meta.cwd)) &&
          !this.deleting.has(meta.id) && (!cmd.cwd || samePath(meta.cwd, cmd.cwd))).sort((a, b) => a.id.localeCompare(b.id));
        return {
          agents: this.registry.all().filter(a => usable(a.id)).map(a => ({ agentId: a.id, name: a.config.name })),
          conversations: chats.slice(cmd.offset, cmd.offset + 50).map(meta => ({
            sessionId: `${this.peers!.bridgeId}/${meta.id}`, agentId: meta.agentId, cwd: meta.cwd,
            title: meta.title?.slice(0, 200), state: this.sessions.get(meta.id)?.state ?? "idle",
          })),
          nextOffset: cmd.offset + 50 < chats.length ? cmd.offset + 50 : null,
        };
      }
      case "create_conversation": {
        if (!usable(cmd.agentId)) throw new ToolError("Choose an eligible remote ACP agent");
        let dir = "";
        if (cmd.cwd) {
          if (!this.pathGuard) throw new ToolError("No remote workspaces configured");
          try { dir = this.pathGuard.directory(cmd.cwd); } catch { throw new ToolError("Invalid or unauthorized remote folder"); }
          if (isInside(path.resolve(this.store.dataDir), dir)) throw new ToolError("Choose a project folder, not Codeaw data");
        }
        if (policy && !allowedWorkspace(policy, dir)) throw new ToolError("Workspace outside delegation policy");
        const { sessionId } = await this.newSession(undefined, { cwd: dir, mcpServers: [],
          _meta: { codeaw: { agentId: cmd.agentId, projectless: !dir } } }, false, peer.id);
        return { sessionId, agentId: cmd.agentId, cwd: this.requireLoaded(sessionId).meta.cwd };
      }
      case "continue_conversation": {
        const { done, ...run } = await this.startDelegatedConversation(peer.id, cmd.sessionId, cmd.message, cmd.permissions, false, peer);
        return { ...run, parentRunId: peer.parentRunId };
      }
      case "follow_conversation":
        // An older Bridge names no format and reads chunks.
        return this.mcpFollowConversation(peer.id, cmd.sessionId, { ...cmd.view, format: cmd.view?.format ?? "chunks", cursor: cmd.cursor, waitMs: cmd.waitMs }, peer);
      case "steer_conversation":
        if (cmd.delivery === "after_turn") {
          const queued = await this.mcpQueueMessage(peer.id, cmd.sessionId, cmd.message, { promptId: cmd.promptId }, peer);
          return { ...queued, parentRunId: peer.parentRunId };
        }
        return this.mcpSteerConversation(peer.id, cmd.sessionId, cmd.message, cmd.promptId, peer);
      case "cancel_conversation":
        return this.mcpCancelConversation(peer.id, cmd.sessionId, cmd.promptId, peer);
      case "respond_conversation_permission":
        return this.mcpRespondPermission(peer.id, cmd.sessionId, cmd.promptId, cmd.requestId, cmd.decision, peer);
      case "get_conversation_settings":
        return this.mcpGetSettings(peer.id, cmd.sessionId, peer);
      case "set_conversation_setting":
        return this.mcpSetSetting(peer.id, cmd.configId, cmd.value, cmd.sessionId, peer);
    }
  }

  /** Whether a chat may still receive work from the one that sent it. */
  private checkDelegated(delegation: NonNullable<Turn["delegation"]>, meta: SessionMeta, execution: boolean) {
    if (delegation.policy) return this.checkPeerTarget(delegation.policy, meta, execution);
    if (delegation.followUp !== "message") return;
    if (meta.peerOwner) {
      if (meta.peerOwner !== delegation.source) throw new ToolError("This chat belongs to another source");
      return;
    }
    const source = this.conversationMeta(delegation.source) && (this.sessions.get(delegation.source) ?? this.fromDisk(delegation.source));
    if (!source || !this.eligibleConversation(source, meta)) throw new ToolError("The chat that sent this no longer has access to this one");
  }

  private checkPeerTarget(policy: Delegation, meta: SessionMeta, execution: boolean) {
    authorizeTarget(policy, meta, execution);
    if (meta.projectless) {
      const root = path.join(this.store.dataDir, "chats");
      if (!samePath(path.dirname(meta.cwd), root) || !samePath(fs.realpathSync.native(meta.cwd), meta.cwd)) {
        throw new ToolError("Changed projectless folder");
      }
    } else {
      try {
        if (!this.pathGuard || !samePath(this.pathGuard.directory(meta.cwd), meta.cwd)) throw new Error();
      } catch { throw new ToolError("Workspace access changed"); }
    }
  }

  private grantedFolder(source: BridgeSession, cwd: string): boolean {
    return !!source.meta.conversationDirs?.some(dir => samePath(dir, cwd));
  }

  /** Never import an arbitrary agent history or trust a caller-supplied cwd. */
  private conversationMeta(id: string): SessionMeta | undefined {
    const meta = this.sessions.get(id)?.meta ?? this.store.readMeta(id);
    return meta?.id === id ? meta : undefined;
  }

  private conversationCandidate(source: BridgeSession | PeerActor, meta: SessionMeta): boolean {
    return meta.id !== source.id && meta.connection !== "desktop" && !this.deleting.has(meta.id) && !this.store.isDeleted(meta.id) &&
      (source instanceof BridgeSession ? !source.meta.peerOwner && !meta.peerOwner
        : meta.peerOwner === source.id) && this.registry.has(meta.agentId) && this.delegable(this.registry.get(meta.agentId));
  }

  /** A UUID-shaped directory alone is not a chat. Never follow a replaced chats/ or child junction. */
  private managedProjectless(meta: SessionMeta): boolean {
    if (meta.projectless !== true || meta.origin !== "bridge" || typeof meta.cwd !== "string" || !path.isAbsolute(meta.cwd)) return false;
    const root = path.join(this.store.dataDir, "chats");
    const cwd = path.resolve(meta.cwd);
    if (!UUID.test(path.basename(cwd)) || !samePath(path.dirname(cwd), root)) return false;
    try { return fs.lstatSync(root).isDirectory() && fs.lstatSync(cwd).isDirectory(); }
    catch { return false; }
  }

  private eligibleConversation(source: BridgeSession | PeerActor, meta: SessionMeta): boolean {
    if (!this.conversationCandidate(source, meta)) return false;
    if (!(source instanceof BridgeSession) || samePath(source.meta.cwd, meta.cwd)) return true;
    if (!this.grantedFolder(source, meta.cwd)) return false;
    // A managed folder grant never covers a regular session pointing into bridge data.
    if (meta.projectless || isInside(this.store.dataDir, path.resolve(meta.cwd))) return this.managedProjectless(meta);
    return true;
  }

  private conversationMetas(): SessionMeta[] {
    const metas = new Map(this.store.listMetas().map(meta => [meta.id, meta]));
    for (const [id, chat] of this.sessions) metas.set(id, chat.meta);
    return [...metas.values()];
  }

  private rememberConversationFolder(s: BridgeSession, dir: string) {
    const dirs = (s.meta.conversationDirs ?? []).filter(d => !samePath(d, dir));
    s.meta.conversationDirs = [...dirs, dir].slice(-MAX_CONVERSATION_DIRS);
    this.saveMeta(s);
  }

  /** An exact local managed chat may request the same folder confirmation as a project. */
  private async grantProjectlessFolder(s: BridgeSession, meta: SessionMeta) {
    const { id, cwd } = meta;
    if (samePath(s.meta.cwd, cwd) || this.grantedFolder(s, cwd)) return;
    this.conversationSource(s.id, true);
    const label = (meta.title || meta.agentId).slice(0, 100).replace(/\s+/g, " ");
    await this.confirmMcpAction(s, "folder", "存取其他無專案對話",
      `目標：${label}（${id}）\n資料夾：${cwd}\n\n確認後，這個對話日後可以查看該資料夾的無專案對話（含分支）、傳送訊息及調整設定。其他資料夾不受影響。`);
    const current = this.conversationMeta(id);
    if (this.conversationSource(s.id, true) !== s || !current || !this.conversationCandidate(s, current) ||
        !this.managedProjectless(current) || !samePath(current.cwd, cwd)) throw new ToolError("The target chat changed; try again");
    // A persisted chat may not be in the device's known cwd set until it is loaded.
    this.requireLoaded(id);
    try {
      const expected = path.join(realPath(this.store.dataDir), "chats", path.basename(cwd));
      if (!this.pathGuard || !samePath(this.pathGuard.directory(cwd), expected)) throw new Error();
    } catch { throw new ToolError("The no-project folder is no longer available"); }
    this.rememberConversationFolder(s, cwd);
  }

  /** List only: a Claude history slug can flatten .codeaw/data into .codeaw-data.
   * Never reinterpret an existing folder, open a path by UUID alone, or use this for creation. */
  private projectlessListPath(cwd: string): string | undefined {
    const dir = normalizeWindowsDrivePath(cwd);
    const name = path.basename(dir);
    if (!path.isAbsolute(dir) || !UUID.test(name) || dir.split(/[\\/]/).includes("..")) return;
    const data = this.store.dataDir;
    const actual = path.join(data, "chats", name);
    if (samePath(dir, actual)) return actual;
    const flat = `${path.dirname(data)}-data`;
    if (path.basename(data) !== "data" || !samePath(dir, path.join(flat, "chats", name))) return;
    try { if (!fs.lstatSync(flat, { throwIfNoEntry: false })) return actual; }
    catch { /* An inaccessible path is not a missing alias. */ }
  }

  private async conversationListScope(source: string, cwd: string | undefined, projectless: boolean): Promise<{ cwd: string } | { projectless: true }> {
    const s = this.conversationSource(source, projectless);
    if (projectless) {
      if (s.meta.peerOwner) throw new ToolError("Peer-owned chats cannot list local no-project chats");
      const turn = this.activeInteraction(s);
      if (!turn.projectlessListed) {
        await this.confirmMcpAction(s, "folder", "列出本機的無專案對話",
          "僅限本回合查看無專案對話的標題、識別碼、Agent 與狀態。讀取內容或傳送訊息仍須取得該對話資料夾的授權。");
        turn.projectlessListed = true;
      }
      return { projectless: true };
    }
    const dir = cwd && this.projectlessListPath(cwd);
    if (dir && !samePath(dir, s.meta.cwd)) {
      const target = this.conversationMetas().find(meta => typeof meta.cwd === "string" && samePath(meta.cwd, dir) &&
        this.conversationCandidate(s, meta) && this.managedProjectless(meta));
      if (!target) throw new ToolError("Use list_conversations with projectless: true to choose an available no-project chat");
      await this.grantProjectlessFolder(s, target);
      return { cwd: target.cwd };
    }
    return { cwd: await this.conversationFolder(source, dir ?? cwd, "查看其他資料夾的對話", "要列出這個資料夾的對話。") };
  }

  /**
   * The folder a conversation tool call names, defaulting to this chat's. A folder it cannot
   * reach yet must pass the devices' workspace rules and the source chat's confirmation policy.
   */
  private async conversationFolder(source: string, cwd: string | undefined, title: string, details: string): Promise<string> {
    const s = this.conversationSource(source);
    if (cwd === undefined) return s.meta.cwd;
    let dir: string;
    try {
      if (!this.pathGuard) throw new Error("This bridge cannot open other folders");
      dir = this.pathGuard.directory(cwd);
    } catch (error) {
      throw new ToolError(`cwd: ${(error as Error).message}`);
    }
    if (samePath(dir, s.meta.cwd)) return s.meta.cwd;
    if (isInside(realPath(this.store.dataDir), dir)) throw new ToolError("cwd: Choose a project folder, not Codeaw's own data");
    if (this.grantedFolder(s, dir)) return dir;
    this.conversationSource(source, true);
    await this.confirmMcpAction(s, "folder", title, `資料夾：${dir}\n${details}\n\n確認後，這個對話也能列出、查看並傳訊息給該資料夾裡的 Codeaw 對話。`);
    if (this.conversationSource(source, true) !== s) throw new ToolError("This chat changed; try again");
    this.rememberConversationFolder(s, dir);
    return dir;
  }

  private conversationTarget(source: BridgeSession | PeerActor, id: string): BridgeSession {
    const meta = this.conversationMeta(id);
    if (!meta || !this.eligibleConversation(source, meta)) {
      throw new ToolError("Choose another eligible chat from list_conversations" + (source instanceof BridgeSession
        ? ". For a local no-project chat, list with projectless: true, then follow_conversation with its exact sessionId." : ""));
    }
    return this.requireLoaded(id);
  }

  async mcpListConversations(source: string, offset: number, cwd?: string, projectless = false) {
    const scope = await this.conversationListScope(source, cwd, projectless);
    const s = this.conversationSource(source, projectless);
    if ("projectless" in scope && !s.turn?.projectlessListed) throw new ToolError("The authorized turn is no longer active");
    const agents = this.registry.all().filter(a => this.delegable(a)).map(a => ({ agentId: a.id, name: a.config.name }));
    const chats = this.conversationMetas().filter(meta => "projectless" in scope
      ? this.conversationCandidate(s, meta) && this.managedProjectless(meta)
      : samePath(meta.cwd, scope.cwd) && this.eligibleConversation(s, meta)).sort((a, b) =>
      (b.activityAt ?? b.createdAt).localeCompare(a.activityAt ?? a.createdAt) || a.id.localeCompare(b.id));
    return { currentAgentId: s.meta.agentId, ...scope, agents, bridgeId: this.peers?.bridgeId,
      bridges: !s.meta.peerOwner && this.mcp?.toolNames.includes("list_conversations") ? this.peers?.list() : undefined,
      conversations: chats.slice(offset, offset + 50).map(meta => ({
      sessionId: meta.id, agentId: meta.agentId, title: meta.title?.slice(0, 200), state: this.sessions.get(meta.id)?.state ?? "idle",
    })), nextOffset: offset + 50 < chats.length ? offset + 50 : null };
  }

  async mcpCreateConversation(source: string, agentId?: string, cwd?: string) {
    let s = this.conversationSource(source, true);
    agentId ??= s.meta.agentId;
    const usable = (id: string) => this.registry.has(id) && this.delegable(this.registry.get(id));
    if (!usable(agentId)) throw new ToolError("Choose an enabled ACP agent from list_conversations");
    const dir = await this.conversationFolder(source, cwd, "在其他資料夾建立對話", `Agent：${this.registry.get(agentId).config.name}`);
    s = this.conversationSource(source, true);
    if (!usable(agentId)) throw new ToolError("Choose an enabled ACP agent from list_conversations");
    // Projectless sibling chats share the private directory, not a project root.
    const sibling = samePath(dir, s.meta.cwd) && s.meta.projectless === true;
    const { sessionId } = await this.newSession(undefined, { cwd: dir, mcpServers: [], _meta: { codeaw: { agentId } } }, sibling);
    this.showCard(source, { kind: "conversation", sessionId, title: this.registry.get(agentId).config.name });
    return { sessionId, agentId, cwd: dir, state: this.requireLoaded(sessionId).state };
  }

  async mcpContinueConversation(source: string, target: string, message: string, permissions: DelegatedPermissions = "user") {
    const { done, ...publicRun } = await this.startDelegatedConversation(source, target, message, permissions, false);
    return publicRun;
  }

  async startDelegatedConversation(source: string, target: string, message: string, permissions: DelegatedPermissions = "user", captureAnswer = true, peer?: PeerActor) {
    const check = () => {
      const chat = this.conversationTarget(peer ?? this.conversationSource(source, true), target);
      if (peer?.policy) this.checkPeerTarget(peer.policy, chat.meta, true);
      if (chat.state !== "idle" || chat.queued || chat.mcpSettingInProgress) throw new ToolError("That chat is busy. To add work for after the current turn use steer_conversation with delivery: \"after_turn\"; to correct the running turn use delivery: \"now\" if follow_conversation reports canSteer");
      if (chat.stale) throw new ToolError("That chat changed outside Codeaw; reopen it in the app before continuing");
      return chat;
    };
    const chat = check();
    const parent = peer ?? this.conversationSource(source, true);
    const parentTurn = parent.turn;
    if (permissions !== "user" && parent instanceof BridgeSession) {
      const targetName = chat.meta.title || this.registry.get(chat.meta.agentId).config.name;
      await this.confirmMcpAction(parent, "delegation", `${permissions === "review" ? "讓主 Agent 逐筆審查工具" : "自動允許工具請求（不解除沙箱）"}，只限一回合`, `目標：${targetName.slice(0, 100)}（${chat.id}）\n\n${message}`);
    }
    await this.ensureActive(chat);
    if (check() !== chat || parent.turn !== parentTurn || parentTurn?.cancelled) throw new ToolError("The authorized turn is no longer active");
    const blocks: acp.ContentBlock[] = [{ type: "text", text: message }];
    const promptId = crypto.randomUUID();
    let runId: string;
    try {
      const links = peer ? {
        parentRunId: peer.parentRunId, peerSourceSessionId: peer.id, delegationPolicyId: peer.policy?.id,
        delegationDeadline: peer.policy && Math.min(Date.now() + peer.policy.maxMinutes * 60_000,
          peer.policy.expiresAt ?? Number.MAX_SAFE_INTEGER),
      } : { parentRunId: parentTurn?.runId };
      const admission = peer?.requestKey ? { key: peer.requestKey, bridgeId: this.conversationPeers().bridgeId } : undefined;
      runId = this.recorded(this.runs.create(chat.meta, promptId, "delegated", links, highEffort(chat.meta), source, admission));
      if (peer) peer.admitted = true;
    } catch (error) {
      if (error instanceof RuntimeDenied) throw new ToolError(error.message);
      throw error;
    }
    this.supersedeQuota(chat);
    this.logUserMessage(chat, blocks, promptId, { sourceSessionId: source, delegatedPermissions: permissions });
    this.receipt(chat, promptId, "received");
    const cursor = this.positionOf(chat);
    // runTurn owns the work, broadcasts real approvals and logs the result even if the caller disconnects.
    const done = this.runTurn(chat, runId, promptId, blocks, { delegation: { source, permissions, policy: peer?.policy } }).then(result => {
      let summary = "";
      for (const entry of captureAnswer ? this.ensureEntries(chat) : []) {
        if (entry.kind !== "update") continue;
        const u = entry.update;
        if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" &&
            codeawMeta(u).turnPromptId === promptId && !parentToolCallId(u)) {
          summary = (summary + u.content.text).slice(-12_000);
        }
      }
      return {
        status: result.stopReason === "cancelled" ? "cancelled" as const
          : result.stopReason === "end_turn" && !codeawMeta(result).blocked ? "completed" as const : "failed" as const,
        summary: summary.trim() || undefined,
      };
    });
    void done.catch(() => undefined);
    if (!peer) this.showCard(source, { kind: "conversation", sessionId: chat.id, title: chat.meta.title ?? chat.meta.agentId });
    return { sessionId: chat.id, runId, promptId, cursor, permissions, state: chat.state, budget: this.runs.budget(runId), done };
  }

  /** Inspect live state only: steering must never activate or resume the target. */
  private conversationSteering(source: BridgeSession | PeerActor, chat: BridgeSession) {
    if (this.shuttingDown || source.turn?.cancelled || source.turn?.delegation || source.turn?.task) {
      return "The source turn cannot steer another conversation";
    }
    const turn = chat.turn;
    if (!turn?.runId || turn.cancelled || !turn.dispatched || chat.state !== "running" || chat.stale || chat.mcpSettingInProgress) {
      return "The target must have a running turn that is not waiting for user action";
    }
    if (turn.delegation?.followUp === "answer" || ((turn.delegation || !(source instanceof BridgeSession)) && turn.delegation?.source !== source.id)) {
      return "Only the delegating chat can steer this turn";
    }
    if (!(source instanceof BridgeSession) && source.policy &&
        (!source.policy.operations.includes("steer_conversation") || turn.delegation?.policy?.id !== source.policy.id)) {
      return "The delegation policy does not permit steering this turn";
    }
    const run = this.runs.get(turn.runId);
    if (run?.kind !== (turn.delegation ? "delegated" : "interactive") || run.state !== "running") {
      return "Only interactive turns and your own delegated turns can be steered";
    }
    const agent = this.registry.get(chat.meta.agentId);
    if (!agent.running || !agent.supportsSteering || chat.backendGen !== agent.generation) {
      return "The active agent does not support steering; wait for it to finish";
    }
    return { agent, turn, runId: turn.runId };
  }

  async mcpSteerConversation(source: string, target: string, message: string, expectedPromptId?: string, peer?: PeerActor) {
    const check = () => {
      const parent = peer ?? this.conversationSource(source, true);
      const chat = this.conversationTarget(parent, target);
      const live = this.conversationSteering(parent, chat);
      if (typeof live === "string") throw new ToolError(live);
      if (expectedPromptId !== undefined && expectedPromptId !== live.turn.promptId) {
        throw new ToolError("The target turn changed; check follow_conversation again");
      }
      return { parent, chat, ...live };
    };
    const { parent, chat, turn, agent, runId } = check();
    const blocks: acp.ContentBlock[] = [{ type: "text", text: message }];
    const command = this.commandOf(chat, agent, blocks);
    if (command && !command.goal) throw new ToolError(`The agent runs /${command.name} only between turns. Send it with continue_conversation once the chat is idle.`);
    // The original grant covered a specific task, not a later change of instructions.
    if (turn.delegation && turn.delegation.permissions !== "user" && parent instanceof BridgeSession) {
      await this.confirmMcpAction(parent, "delegation", "插入訊息到已授權的回合",
        `目標：${(chat.meta.title ?? chat.meta.agentId).slice(0, 100)}（${chat.id}）\n沿用本回合的授權：${turn.delegation.permissions}\n\n${message}`);
      if (check().turn !== turn) throw new ToolError("The authorized turn is no longer active");
    }
    const promptId = crypto.randomUUID();
    this.logUserMessage(chat, blocks, promptId, { sourceSessionId: source, queued: true, steered: false, insertingInto: turn.promptId });
    this.receipt(chat, promptId, "received");
    const cursor = this.positionOf(chat);
    const outcome = await this.steerPrompt(chat, agent, runId, promptId, blocks).catch((err) => {
      this.logUserMessage(chat, [{ type: "text", text: "" }], promptId, { queued: false });
      if (command) throw new ToolError(errorMessage(err));
      throw new ToolError("Delivery was not confirmed. Check follow_conversation before sending again; nothing was queued.");
    });
    if (outcome !== "injected") {
      if (outcome === "promptRequired") {
        this.appendEvent(chat, { type: "dequeued", promptId, cancelled: true });
        this.receipt(chat, promptId, "failed");
      }
      throw new ToolError("The agent did not accept the insertion. No turn was started or queued.");
    }
    if (!peer) this.showCard(source, { kind: "conversation", sessionId: chat.id, title: chat.meta.title ?? chat.meta.agentId });
    return { sessionId: chat.id, runId, turnPromptId: turn.promptId, promptId, cursor, steered: true, state: chat.state };
  }

  async mcpCancelConversation(source: string, target: string, promptId: string, peer?: PeerActor) {
    const chat = this.conversationTarget(peer ?? this.conversationSource(source, true), target);
    if (chat.queue.some(q => q.promptId === promptId && q.followUp?.kind === "message" && q.followUp.source === source)) {
      return { promptId, ...this.removePrompt({ sessionId: chat.id, promptId }) };
    }
    const turn = chat.turn;
    if (!turn?.runId || turn.cancelled || turn.promptId !== promptId || turn.delegation?.source !== source || turn.delegation.followUp === "answer") {
      throw new ToolError("No matching turn or queued message from this chat");
    }
    const dropped = chat.queue.filter(q => q.followUp?.kind === "message" && q.followUp.source === source).length;
    return { ...await this.cancelRun({ sessionId: chat.id, runId: turn.runId }), ...(dropped ? { droppedQueued: dropped } : {}) };
  }

  async mcpFollowConversation(source: string, target: string, query: FollowQuery = {}, peer?: PeerActor) {
    const { waitMs = 0, format, ...view } = query;
    const caller = peer ?? this.conversationSource(source);
    if (caller instanceof BridgeSession && caller.turn && !caller.turn.delegation && !caller.turn.task) {
      const meta = this.conversationMeta(target);
      if (meta && this.conversationCandidate(caller, meta) && this.managedProjectless(meta)) {
        await this.grantProjectlessFolder(caller, meta);
      }
    }
    const initial = this.conversationTarget(caller, target);
    const active = initial.turn;
    if (waitMs && initial.state === "running") {
      // The provider's terminal callback wakes the caller; never start a new model turn to poll.
      await active?.control?.wait(waitMs);
    }
    const parent = peer ?? this.conversationSource(source);
    const chat = this.conversationTarget(parent, target);
    if (peer?.policy) this.checkPeerTarget(peer.policy, chat.meta, true);
    const turn = chat.turn;
    const permissions = turn && !turn.cancelled && turn.delegation?.source === source && turn.delegation.permissions === "review" &&
      turn.delegation.policy?.id === peer?.policy?.id && (!peer?.policy || peer.policy.operations.includes("respond_conversation_permission"))
      ? [...chat.pending.values()].filter(pr => pr.kind === "permission" && pr.turn === turn && pr.reviewable && !pr.settled).slice(0, 10).map(pr => {
          const call = pr.params.toolCall as acp.ToolCallUpdate;
          return { requestId: pr.id, promptId: turn.promptId, toolCallId: call.toolCallId, title: call.title?.slice(0, 500), kind: call.kind,
            locations: call.locations?.slice(0, 5), decisions: (pr.params.options as acp.PermissionOption[]).flatMap(o =>
              o.kind === "allow_once" ? ["allow"] : o.kind === "reject_once" ? ["reject"] : []) };
        }) : undefined;
    const run = turn?.runId ? this.runs.get(turn.runId) : this.runs.deliveries.lastTurn(chat.id);
    const canSteer = typeof this.conversationSteering(parent, chat) !== "string";
    const questions = this.questions.count(chat.id);
    const followUps = this.followUpView(chat, source);
    return { sessionId: chat.id, state: chat.state, stopReason: chat.stopReason, activePromptId: turn?.promptId, permissions,
      runId: run?.runId, runState: run?.state, parentRunId: run?.parentRunId,
      canSteer, actions: this.conversationActions(parent, chat, canSteer), ...followUps, ...(questions ? { openQuestions: questions } : {}),
      ...this.transcriptView(chat, view, format) };
  }

  /** `chunks` is the log as it was streamed; `messages` puts it back together. A cursor belongs to the format it came from. */
  private transcriptView(s: BridgeSession, query: MessageQuery, format?: "messages" | "chunks") {
    const entries = this.ensureEntries(s), { epoch } = s.meta;
    const chunks = format ? format === "chunks" : /^[a-f0-9]+:/.test(query.cursor ?? "") && !isMessageCursor(query.cursor);
    if (chunks) return transcriptPage(entries, epoch, query.cursor?.replace(/^m:/, ""));
    return messagesPage(entries, epoch, query);
  }

  /** What the caller may do with the chat now, so that it need not find out by failing. */
  private conversationActions(source: BridgeSession | PeerActor, chat: BridgeSession, canSteer: boolean): string[] {
    if (source instanceof BridgeSession) {
      try { this.conversationSource(source.id, true); } catch { return []; }
    }
    const turn = chat.turn, stopping = turn?.cancelled === true;
    const busy = chat.state !== "idle" || chat.queued > 0;
    const policy = source instanceof BridgeSession ? undefined : source.policy;
    const maySend = !policy || policy.operations.includes("continue_conversation");
    const mayCancel = !policy || policy.operations.includes("cancel_conversation");
    return [
      ...(canSteer ? ["steer_now"] : []),
      ...(busy && !stopping && maySend && (!policy || policy.permissions.includes("user")) ? ["queue_after_turn"] : []),
      ...(!busy && maySend && !chat.mcpSettingInProgress ? ["continue"] : []),
      ...(mayCancel && turn && !stopping && turn.delegation?.source === source.id && turn.delegation.followUp !== "answer" ? ["cancel_turn"] : []),
      ...(mayCancel && chat.queue.some(q => q.followUp?.kind === "message" && q.followUp.source === source.id) ? ["cancel_queued"] : []),
    ];
  }

  mcpRespondPermission(source: string, target: string, promptId: string, requestId: string, decision: "allow" | "reject", peer?: PeerActor) {
    const chat = this.conversationTarget(peer ?? this.conversationSource(source, true), target);
    const turn = chat.turn, pr = chat.pending.get(requestId);
    if (!turn || turn.cancelled || turn.promptId !== promptId || turn.delegation?.permissions !== "review" || turn.delegation?.source !== source ||
        turn.delegation?.policy?.id !== peer?.policy?.id ||
        !pr || pr.kind !== "permission" || pr.turn !== turn || !pr.reviewable || pr.settled) {
      throw new ToolError("No matching pending permission in a turn you were authorized to review");
    }
    const option = (pr.params.options as acp.PermissionOption[]).find(o => o.kind === (decision === "allow" ? "allow_once" : "reject_once"));
    if (!option) throw new ToolError("The target did not offer this one-time option; let the user decide in Codeaw");
    if (!this.permissions.settle(chat, pr, { outcome: { outcome: "selected", optionId: option.optionId } }, undefined, "主 Agent")) {
      throw new ToolError("The permission expired or changed; no decision was applied");
    }
    return { requestId, decision };
  }

  private activeInteraction(s: BridgeSession): Turn {
    if (!s.turn || s.turn.cancelled || this.shuttingDown) throw new ToolError("This tool requires an active turn in the source chat");
    if ([...s.pending.values()].some(pr => pr.interaction)) throw new ToolError("Wait for the current Codeaw question or confirmation first");
    return s.turn;
  }

  // Use the bridge's own interaction type, never a provider-supplied title or metadata.
  private autoConfirmMcp(s: BridgeSession, interaction: PendingRequest["interaction"]): string | undefined {
    if (this.effectiveAutoAccept(s) !== "all") return undefined;
    if (s.meta.agentId === "companion") {
      return interaction && interaction !== "question" ? "confirm" : undefined;
    }
    return (interaction === "folder" || interaction === "setting") ? "confirm" : undefined;
  }

  private async confirmMcpAction(s: BridgeSession, action: McpConfirmation, title: string, details?: string): Promise<void> {
    const turn = this.activeInteraction(s);
    const toolCall: acp.ToolCallUpdate = { toolCallId: `codeaw-${crypto.randomUUID()}`, title, kind: action === "terminal" ? "execute" : "switch_mode",
      _meta: { codeaw: { mcpConfirmation: true, ...(action === "terminal" && { terminalConfirmation: true }) } },
      ...(details ? { content: [{ type: "content", content: { type: "text", text: details } }] } : {}) };
    const options: acp.PermissionOption[] = [
      { optionId: "confirm", kind: "allow_once", name: "確認這次授權" },
      { optionId: "reject", kind: "reject_once", name: "拒絕" },
    ];
    const { outcome } = await this.permissions.open<acp.RequestPermissionResponse>(s, {
      kind: "permission", method: "session/request_permission", params: { sessionId: s.id, toolCall, options },
      cancelValue: { outcome: { outcome: "cancelled" } }, event: requestId => ({ type: "permission_request", requestId, toolCall, options }),
      signal: AbortSignal.timeout(120_000), interaction: action,
      autoAllow: this.autoConfirmMcp(s, action), autoAllowBy: "Bridge 自動接受",
    });
    if (outcome.outcome !== "selected" || outcome.optionId !== "confirm" || s.turn !== turn || turn.cancelled) {
      throw new ToolError("The user did not confirm the requested change; nothing was applied");
    }
  }

  /** Asks without waiting; the answer comes back through deliverAnswer. */
  mcpAskLater(source: string, question: string, options: BackgroundAsk) {
    const s = this.conversationSource(source);
    const turn = s.turn;
    if (!turn || turn.cancelled || this.shuttingDown) throw new ToolError("This tool requires an active turn in the source chat");
    if (turn.task) throw new ToolError("A scheduled turn cannot leave a question behind; ask without allowBackground");
    const root = turn.runId && this.runs.get(this.runs.get(turn.runId)?.rootRunId ?? "");
    if (root && ["scheduled", "background"].includes(root.kind)) throw new ToolError("Work of a scheduled turn cannot leave a question behind; ask without allowBackground");
    const q = this.questions.ask(s, question, options, { promptId: turn.promptId, runId: turn.runId,
      ...(turn.delegation ? { delegation: { source: turn.delegation.source, policy: turn.delegation.policy } } : {}) });
    return { status: "pending", questionId: q.id, delivery: q.responseDelivery, expiresAt: new Date(q.expiresAt).toISOString() };
  }

  mcpListQuestions(source: string) {
    const s = this.conversationSource(source);
    return { questions: this.runs.deliveries.questions(s.id, 20).map(q => this.questionView(s, q)) };
  }

  private questionView(s: BridgeSession, q: Question) {
    const run = q.answerPromptId ? this.runs.find(s.id, q.answerPromptId) : undefined;
    // The answer's own turn says how it went: broken off, the agent may or may not have read it.
    let delivery: string | undefined = q.delivery;
    if (delivery === "sent" && run && run.promptId === q.answerPromptId) {
      if (run.state === "queued") delivery = this.runs.deliveries.get(run.runId)?.held ? "held" : "queued";
      else if (run.state === "cancelled" || run.state === "failed") delivery = run.state;
      else if (run.state === "interrupted") delivery = "uncertain";
    }
    return { questionId: q.id, status: q.state, question: q.question, askedAt: new Date(q.createdAt).toISOString(),
      ...(q.state === "pending" ? { expiresAt: new Date(q.expiresAt).toISOString() } : {}),
      ...(q.answer !== undefined ? { answer: q.answer } : {}), ...(q.reason ? { reason: q.reason } : {}), ...(delivery ? { delivery } : {}) };
  }

  mcpCancelQuestion(source: string, questionId: string) {
    const s = this.conversationSource(source);
    if (!this.questions.of(s.id).some(q => q.id === questionId)) throw new ToolError("No such open question in this chat");
    this.questions.close(questionId, "cancelled", "agent");
    return { questionId, status: "cancelled" };
  }

  /** A paired device answers outside the chat's own connection. */
  answerQuestion(c: ClientHandle, params: { questionId: string; action: "accept" | "decline" | "cancel"; answer?: string | string[] }) {
    const q = this.questions.answer(params.questionId, params.action, { answer: params.answer }, c);
    return { questionId: q.id, sessionId: q.sessionId, status: q.state };
  }

  async mcpAskUser(source: string, question: string, choices?: string[], options: Omit<AskOptions, "choices"> = {}) {
    const s = this.conversationSource(source);
    this.activeInteraction(s);
    const request = questionForm(s.id, question, { ...options, choices }) as any;
    const answer = await this.permissions.open<acp.CreateElicitationResponse>(s, {
      kind: "elicitation", method: "elicitation/create", params: request, cancelValue: { action: "cancel" },
      event: requestId => ({ type: "elicitation_request", requestId, request }), title: question,
      signal: AbortSignal.timeout(120_000), interaction: "question",
    });
    if (answer.action !== "accept") return { action: answer.action };
    const value = readAnswer(request, answer.content);
    return value === undefined ? { action: "cancel" } : { action: "accept", answer: value };
  }

  mcpGetSettings(source: string, target?: string, peer?: PeerActor) {
    const s = peer ?? this.conversationSource(source);
    const chat = s instanceof BridgeSession && (!target || target === source) ? s : this.conversationTarget(s, target!);
    return { sessionId: chat.id, configOptions: chat.meta.configOptions ?? [], modes: chat.meta.modes };
  }

  async mcpSetSetting(source: string, id: string, value: string | boolean, target?: string, peer?: PeerActor) {
    const s = peer ?? this.conversationSource(source, true);
    const turn = s.turn;
    const other = !!target && target !== s.id;
    const check = () => {
      if (!peer) this.conversationSource(source, true);
      if (s.turn !== turn || turn?.cancelled) throw new ToolError("The source turn changed");
      const chat = other || !(s instanceof BridgeSession) ? this.conversationTarget(s, target!) : s;
      if (peer?.policy) this.checkPeerTarget(peer.policy, chat.meta, false);
      if ((other && chat.state !== "idle") || chat.stale) throw new ToolError("Reopen the target if stale, and wait until it is idle");
      return chat;
    };
    const chat = check();
    if (!turn && !peer) throw new ToolError("This tool requires an active turn in the source chat");
    const current = () => {
      const config = chat.meta.configOptions?.find(o => o.id === id);
      const choices = selectValues(config?.type === "select" ? config : undefined);
      const legacy = !config && id === "mode" && typeof value === "string" ? chat.meta.modes?.availableModes.find(o => o.id === value) : undefined;
      if (!(legacy || (config?.type === "boolean" && typeof value === "boolean") || (config?.type === "select" && choices.some(c => c.value === value)))) {
        throw new ToolError("Choose an advertised setting and value from get_conversation_settings");
      }
      return { config, legacy, label: choices.find(c => c.value === value)?.name ?? legacy?.name ?? String(value) };
    };
    const setting = current();
    if (peer && (setting.config?.type !== "select" || !["model", "thought_level", "reasoning_effort", "effort"].includes(id) ||
      setting.config.category === "mode")) throw new ToolError("Peer settings are limited to model and effort");
    if ((setting.legacy ? chat.meta.modes?.currentModeId : setting.config?.currentValue) === value) return this.mcpGetSettings(source, target, peer);
    // Only model/effort skip the confirmation policy entirely.
    const confirm = setting.config?.type !== "select" || !["model", "thought_level", "reasoning_effort"].includes(id);
    if (confirm && s instanceof BridgeSession) {
      await this.confirmMcpAction(s, "setting", `變更對話設定：${(setting.config?.name ?? id).slice(0, 70)} → ${setting.label.slice(0, 100)}`,
        `目標：${(chat.meta.title ?? chat.meta.agentId).slice(0, 100)}（${chat.id}）\n${id} = ${value}`);
    }
    const agent = await this.ensureActive(chat);
    if (check() !== chat) throw new ToolError("The target conversation changed");
    const updated = current();
    if (updated.label !== setting.label || updated.config?.type !== setting.config?.type || updated.config?.category !== setting.config?.category) {
      throw new ToolError("The advertised setting changed; read its options again");
    }
    if (chat.mcpSettingInProgress) throw new ToolError("Another setting is being changed; refresh the options before trying again");
    chat.mcpSettingInProgress = true;
    try {
      if (updated.legacy) {
        await agent.request("session/set_mode", { sessionId: chat.meta.backendId, modeId: value });
        if (chat.meta.modes) this.applySetup(chat, { modes: { ...chat.meta.modes, currentModeId: value } });
      } else {
        await this.applyConfigOption(chat, agent, id, value);
        if (chat.meta.configOptions?.find(o => o.id === id)?.currentValue !== value) throw new ToolError("The agent did not confirm the requested setting; refresh its settings");
      }
      this.saveMeta(chat, true);
    } finally {
      chat.mcpSettingInProgress = false;
      this.startNext(chat);
    }
    return this.mcpGetSettings(source, target, peer);
  }

  showPlan(sessionId: string, entries: acp.PlanEntry[]): void {
    this.ingest(this.requireLoaded(sessionId), { sessionUpdate: "plan", entries });
  }

  plan(sessionId: string): acp.PlanEntry[] | undefined {
    const s = this.requireLoaded(sessionId);
    const last = this.ensureEntries(s).findLast((e) => e.kind === "update" && e.update.sessionUpdate === "plan");
    return last?.kind === "update" && last.update.sessionUpdate === "plan" ? last.update.entries : undefined;
  }

  async notifyUser(sessionId: string, notice: { title?: string; message: string; urgent: boolean }): Promise<NotifyDelivery> {
    const s = this.requireLoaded(sessionId);
    // Older apps neither show these nor say which chat is on screen.
    const capable = [...this.clients].filter((c) => c.notices);
    // Someone reading this chat already sees the card it was logged as.
    if (capable.some((c) => c.foreground && c.activeSessionId === s.id)) return "watching";
    const agentName = this.registry.has(s.meta.agentId) ? this.requireAgent(s.meta.agentId).config.name : s.meta.agentId;
    const params = { sessionId: s.id, agentId: s.meta.agentId, agentName, sessionTitle: s.meta.title, ...notice };
    if (await this.notifyDevices(capable, params)) return "devices";
    this.desktopNotice?.(s.id, "message");
    const detail = notice.title ? `${notice.title}\n${notice.message}` : notice.message;
    const pushed = await this.notifier?.send({ kind: "message", sessionId: s.id, agentName, sessionTitle: s.meta.title, detail, urgent: notice.urgent });
    return pushed ? "push" : "none";
  }

  /**
   * True once a device confirms that it showed the notice. A phone that was just put
   * away keeps its socket for a while without running the app, so sending is not enough.
   */
  private notifyDevices(clients: ClientHandle[], params: unknown): Promise<boolean> {
    if (clients.length === 0) return Promise.resolve(false);
    const abort = new AbortController();
    // Left running after the first confirmation, to withdraw the request from the rest.
    setTimeout(() => abort.abort(), this.notifyAckMs).unref();
    return new Promise<boolean>((resolve) => {
      let waiting = clients.length;
      // Withdrawing a request only asks the device to answer; it may never do so.
      abort.signal.addEventListener("abort", () => resolve(false), { once: true });
      for (const c of clients) {
        c.request<{ shown?: unknown }>("_codeaw/notify", params, abort.signal).then((answer) => answer?.shown === true, () => false).then((shown) => {
          if (shown) resolve(true);
          else if (--waiting === 0) resolve(false);
        });
      }
    });
  }

  /** Whether an agent showed this file to the user, which lets paired devices read it. */
  isShared(real: string): boolean {
    if (!this.shareIndex) {
      this.shareIndex = new Map();
      const metas = new Map<string, SessionMeta>();
      for (const meta of this.store.listMetas()) metas.set(meta.id, meta);
      for (const s of this.sessions.values()) metas.set(s.id, s.meta);
      for (const meta of metas.values()) this.indexShares(meta.id, meta.shared);
    }
    return this.shareIndex.has(pathKey(real));
  }

  /** Replaces what one chat contributes to the index of shown files. */
  private indexShares(sessionId: string, files: string[] | undefined): void {
    const index = this.shareIndex;
    if (!index) return;
    for (const [key, owners] of index) {
      if (owners.delete(sessionId) && owners.size === 0) index.delete(key);
    }
    for (const file of files ?? []) {
      const key = pathKey(file);
      let owners = index.get(key);
      if (!owners) index.set(key, owners = new Set());
      owners.add(sessionId);
    }
  }

  // ───────────────────────────── agent → bridge ─────────────────────────────

  onUpdate(agentId: string, params: acp.SessionNotification): void {
    if (this.shuttingDown) return;
    const id = extId(agentId, params.sessionId);
    if (this.store.isDeleted(id) || this.deleting.has(id)) return;
    const s = this.sessions.get(id) ?? this.fromDisk(id);
    if (!s) {
      // e.g. available_commands_update racing the session/new response
      const list = this.orphans.get(id) ?? [];
      list.push({ at: Date.now(), params });
      this.orphans.set(id, list);
      return;
    }
    this.trackThread(s, params.update);
    if (params.update.sessionUpdate === "available_commands_update") s.commands = new Set(params.update.availableCommands.map((c) => c.name));
    if (s.suppressUpdates) return;
    if (s.replayTarget) {
      this.ingest(s.replayTarget, params.update);
      return;
    }
    this.observeAutonomousTurn(s, params.update);
    const tool = params.update;
    if (!s.replaying && s.meta.connection !== "desktop" && s.turn?.runId && !s.turn.autonomous && agentId !== "companion" &&
        (tool.sessionUpdate === "tool_call" || tool.sessionUpdate === "tool_call_update") && !parentToolCallId(tool)) {
      if (tool.sessionUpdate === "tool_call") this.recordProviderTool(s, tool.toolCallId);
      const operation = s.turn?.operations?.get(tool.toolCallId);
      if (operation && (tool.status === "completed" || tool.status === "failed")) {
        this.runs.controls.finish(operation, tool.status === "completed" ? "confirmed" : "failed");
      }
    }
    if (s.meta.connection !== "desktop" && s.turn && !s.turn.autonomous && ["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"].includes(params.update.sessionUpdate)) {
      this.receipt(s, s.turn.promptId, "read");
    }
    this.ingest(s, params.update);
    // Claude emits cost only for the SDK's terminal result. Streaming usage,
    // compaction and rate-limit updates have no cost and do not end a cycle.
    const update = params.update as any;
    if (s.turn?.autonomous && !s.turn.autonomous.thread && !parentToolCallId(update) && update.sessionUpdate === "usage_update" && typeof update.cost?.amount === "number") {
      this.finishAutonomousTurn(s, "end_turn");
      this.startNext(s);
    }
  }

  private observeAutonomousTurn(s: BridgeSession, update: acp.SessionUpdate): void {
    if (s.replaying || s.turn || s.meta.connection === "desktop" || parentToolCallId(update) || !this.registry.has(s.meta.agentId)) return;
    const agent = this.requireAgent(s.meta.agentId);
    const info = agent.describe().agentInfo as { name?: string } | undefined;
    // Import/load replays arrive before the session is active in this process.
    if (!s.backendGen || s.backendGen !== agent.generation || info?.name !== "@agentclientprotocol/claude-agent-acp") return;
    const active = (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk")
      ? update.content.type !== "text" || update.content.text.length > 0
      : update.sessionUpdate === "tool_call" && (update.status === "pending" || update.status === "in_progress");
    if (active) this.startAutonomousTurn(s);
  }

  /**
   * Codex starts turns by itself while a chat has an active goal: when a turn ends and when the
   * chat is reopened. codex-acp tells about those only through the status of the thread.
   */
  private trackThread(s: BridgeSession, update: acp.SessionUpdate): void {
    const status = update.sessionUpdate === "session_info_update" ? (update._meta as any)?.codex?.threadStatus?.type : undefined;
    if (typeof status !== "string" || s.meta.connection === "desktop") return;
    s.threadStatus = status;
    if (status === "idle") this.syncThread(s);
    else this.syncThreadSoon(s);
  }

  private syncThreadSoon(s: BridgeSession): void {
    clearTimeout(s.threadTimer);
    s.threadTimer = setTimeout(() => this.syncThread(s), THREAD_SETTLE_MS);
    s.threadTimer.unref();
  }

  /** Begins or ends the bridge's own turn for what Codex is doing without a prompt. */
  private syncThread(s: BridgeSession): void {
    clearTimeout(s.threadTimer);
    if (this.shuttingDown || this.deleting.has(s.id) || this.store.isDeleted(s.id) || s.replaying || !s.threadStatus) return;
    if (s.threadStatus === "active") {
      if (!s.turn) this.startAutonomousTurn(s, true);
    } else if (s.turn?.autonomous?.thread) {
      this.finishAutonomousTurn(s, s.threadStatus !== "idle" ? "error" : s.turn.cancelled ? "cancelled" : "end_turn");
      this.startNext(s);
    }
  }

  private startAutonomousTurn(s: BridgeSession, thread = false): void {
    let resolve!: (result: acp.PromptResponse) => void;
    let reject!: (error: Error) => void;
    const done = new Promise<acp.PromptResponse>((res, rej) => { resolve = res; reject = rej; });
    done.catch(() => undefined);
    const promptId = crypto.randomUUID();
    const runId = this.runs.create(s.meta, promptId, "observed");
    if (runId) this.runs.start(runId, promptId);
    s.turn = { runId, promptId, startedAt: Date.now(), done, control: new TurnControl(), autonomous: { resolve, reject, thread } };
    if (thread) s.goal = true;
    s.work.reset();
    s.completedTurn = undefined;
    s.stopReason = undefined;
    this.emitState(s);
  }

  private finishAutonomousTurn(s: BridgeSession, stopReason: "end_turn" | "cancelled" | "error"): void {
    const turn = s.turn;
    if (!turn?.autonomous) return;
    turn.control?.close();
    this.runs.transition(turn.runId, stopReason === "error" ? "failed" : stopReason === "cancelled" ? "cancelled" : "completed", undefined, false, stopReason);
    this.memoryAfterTurn(s, turn);
    s.turn = undefined;
    this.afterTurn(s, turn, stopReason === "end_turn");
    const completedTurn = { promptId: turn.promptId, startedAt: turn.startedAt, endedAt: Date.now() };
    this.emitState(s, stopReason, completedTurn);
    if (stopReason === "error") turn.autonomous.reject(acp.RequestError.internalError(undefined, "Agent stopped during a background turn"));
    else turn.autonomous.resolve({ stopReason });
    if (!s.idleTimer) this.push(s, stopReason === "error" ? "error" : "turn_end", undefined, () => !s.turn);
  }

  /** Desktop snapshots are authoritative; an edited history gets a new replay epoch. */
  onHistoryReset(agentId: string, backendId: string, updates: acp.SessionUpdate[]): void {
    if (this.shuttingDown) return;
    const s = this.sessions.get(extId(agentId, backendId)) ?? this.fromDisk(extId(agentId, backendId));
    if (!s) return;
    const entries = this.ensureEntries(s);
    const receipts = this.receiptStates(s);
    const dequeues = this.dequeueStates(s);
    const nativeIds = new Set(updates.filter((u) => u.sessionUpdate === "user_message_chunk").map((u) => codeawMeta(u).promptId));
    // A native snapshot has no unsent codeaw queue. Preserve those messages and
    // receipt states across its epoch rebuild, including after reconnect.
    const waiting = entries.filter((entry) => entry.kind === "update" && entry.update.sessionUpdate === "user_message_chunk" &&
      dequeues.get(codeawMeta(entry.update).promptId)?.removed !== true &&
      ["received", "failed", "unknown"].includes(receipts.get(codeawMeta(entry.update).promptId) ?? "") && !nativeIds.has(codeawMeta(entry.update).promptId));
    this.store.truncate(s.id);
    s.entries = [];
    s.meta.lastSeq = 0;
    s.meta.epoch = newEpoch();
    s.meta.connection = "desktop";
    s.meta.configOptions = [];
    s.meta.modes = null;
    s.midRun = undefined;
    s.emitted = undefined;
    s.notices = undefined;
    s.lastPlan = undefined;
    s.checklistTools = undefined;
    s.work.reset();
    for (const c of s.subscribers) void c.notify("_codeaw/replay", { sessionId: s.id, mode: "full", epoch: s.meta.epoch, lastSeq: 0 });
    // Build the authoritative log first, then send its compact transport projection.
    const subscribers = [...s.subscribers];
    s.subscribers.clear();
    s.replaying++;
    try {
      for (const update of updates) this.ingest(s, update);
      for (const entry of waiting) if (entry.kind === "update") this.append(s, { kind: "update", update: entry.update });
      for (const [promptId, status] of receipts) this.appendEvent(s, { type: "prompt_receipt", promptId, status });
      for (const event of dequeues.values()) this.appendEvent(s, event);
      for (const pending of s.pending.values()) {
        if (pending.kind === "permission") this.appendEvent(s, { type: "permission_request", requestId: pending.id, toolCall: pending.params.toolCall, options: pending.params.options });
        else this.appendEvent(s, { type: "elicitation_request", requestId: pending.id, request: pending.params as any });
      }
    } finally {
      s.replaying--;
      for (const c of subscribers) s.subscribers.add(c);
    }
    const groups = compactGroups(this.ensureEntries(s));
    for (const c of subscribers) {
      const page = this.replayPage(c, s, groups);
      for (const entry of page.entries) this.sendEntry(c, s, this.historyEntry(c, s, entry));
      void c.notify("_codeaw/replay", { sessionId: s.id, mode: "complete", epoch: s.meta.epoch, lastSeq: s.meta.lastSeq, ...beforeOf(page) });
    }
    this.saveMeta(s, true);
  }

  onSessionState(agentId: string, backendId: string, state: DesktopState): void {
    if (this.shuttingDown) return;
    const s = this.sessions.get(extId(agentId, backendId)) ?? this.fromDisk(extId(agentId, backendId));
    if (!s) return;
    const previous = s.desktop;
    // Only live owner state, never transcript updates, can start an observed
    // desktop run. A bridge prompt already has its own run.
    if (s.observedDesktopRun && (!state.connected || state.state === "idle" || state.turnId !== previous?.turnId)) {
      if (state.connected && state.state === "idle" && state.completedTurnId === previous?.turnId) {
        this.runs.transition(s.observedDesktopRun, state.stopReason === "cancelled" ? "cancelled" : "completed");
      } else this.runs.transition(s.observedDesktopRun, "interrupted", "disconnected");
      s.observedDesktopRun = undefined;
    }
    if (!s.turn && state.connected && state.state !== "idle" && state.turnId && !s.observedDesktopRun) {
      const key = `desktop:${state.turnId}`;
      const id = this.runs.create(s.meta, key, "observed", { nativeTurnId: state.turnId });
      if (id) s.observedDesktopRun = this.runs.start(id, key);
    }
    s.desktop = state;
    s.meta.connection = "desktop";
    if (state.title !== undefined) s.meta.title = state.title;
    if (state.cwd) s.meta.cwd = normalizeSessionCwd(state.cwd);
    const completed = previous?.turnId && previous.startedAt !== undefined && state.state === "idle" && state.connected
      ? { promptId: previous.turnId, startedAt: previous.startedAt, endedAt: Date.now() } : undefined;
    this.emitState(s, completed ? state.stopReason : undefined, completed);
    this.saveMeta(s);
    if (state.connected && state.state === "idle" && !s.turn) setImmediate(() => this.startNext(s));
  }

  onSessionError(agentId: string, backendId: string, message: string): void {
    if (this.shuttingDown) return;
    const s = this.sessions.get(extId(agentId, backendId));
    if (s) {
      const provider = cpaProvider(s.meta);
      if (!s.turn?.cancelled && provider && quotaError(message)) {
        this.blockQuota(s, provider, s.turn?.promptId ?? crypto.randomUUID(), message);
      }
      this.appendEvent(s, { type: "error", message });
    }
  }

  private ingest(s: BridgeSession, raw: acp.SessionUpdate): void {
    let update = raw as any;
    if (update.sessionUpdate === "user_message_chunk" && update.content?.type === "text" && String(update.content.text).includes(`<${RECALL_TAG}>`)) {
      // An agent replaying its history also returns what Codeaw added to a message.
      const text = stripInjected(update.content.text).trimEnd();
      if (!text.trim()) return;
      update = { ...update, content: { ...update.content, text } };
    }
    if (update.sessionUpdate === "usage_update" && typeof update.used === "number" && !s.replaying && !parentToolCallId(update)) {
      if ((s.contextUsed ?? 0) > 20_000 && update.used < s.contextUsed! * 0.5) s.compacted = true;
      s.contextUsed = update.used;
    }
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      update = normalizeToolCallPaths(update);
    }
    switch (update.sessionUpdate) {
      case "config_option_update":
        if (sameJson(update.configOptions, s.meta.configOptions)) return;
        s.meta.configOptions = update.configOptions;
        break;
      case "current_mode_update":
        if (s.meta.modes) {
          if (s.meta.modes.currentModeId === update.currentModeId) return;
          s.meta.modes = { ...s.meta.modes, currentModeId: update.currentModeId };
        }
        break;
      case "session_info_update":
        if (typeof update.title === "string") s.meta.title = update.title;
        break;
      case "plan":
        if (Array.isArray(update.entries)) s.lastPlan = update.entries;
        break;
      case "notice": {
        // Agents repeat configuration warnings on every resume; show each one once per chat.
        const seen = this.noticeKeys(s);
        const key = noticeKey(update);
        if (seen.has(key)) return;
        seen.add(key);
        break;
      }
    }
    if ((update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") && Array.isArray((update as any).content)) {
      update = { ...update, content: (update as any).content.map((c: any) => c?.type === "content" ? this.externalizeImages(c) : c) } as acp.SessionUpdate;
    }
    if (isChunk(update)) {
      update = this.externalizeImages(update);
      const type = update.sessionUpdate as string;
      const parent = parentToolCallId(update);
      let mid: string;
      const meta = codeawMeta(update);
      if (type === "user_message_chunk" && typeof meta.promptId === "string") {
        mid = `u-${meta.promptId}`;
        if (meta.receipt === "read") this.receipt(s, meta.promptId, "read");
        if (meta.replace && (s.entries ?? []).some((entry) => entry.kind === "update" && entry.update.sessionUpdate === "user_message_chunk" && codeawMeta(entry.update).promptId === meta.promptId && !codeawMeta(entry.update).replace)) return;
      } else if (typeof update.messageId === "string" && update.messageId) mid = update.messageId;
      else if (s.midRun?.type === type && s.midRun.parent === parent) mid = s.midRun.mid;
      else mid = `m${s.meta.lastSeq + 1}`;
      s.midRun = { type, mid, parent };
      update = withCodeawMeta(update, { mid, ...(type === "agent_message_chunk" && !parent && s.turn ? { turnPromptId: s.turn.promptId } : {}) });
    } else if (!SNAPSHOT_UPDATES.has(update.sessionUpdate)) {
      s.midRun = undefined;
    }
    this.append(s, { kind: "update", update });
    if ((update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") && !parentToolCallId(update)) {
      const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
      const detected = checklistKindOfToolUpdate(update);
      if (id && detected) (s.checklistTools ??= new Map()).set(id, detected);
      const kind = detected ?? (id ? s.checklistTools?.get(id) : undefined);
      if (kind && update.status !== "failed") {
        const entries = planEntriesFromToolUpdate(update, kind);
        if (entries && !sameJson(entries, s.lastPlan)) {
          s.lastPlan = entries;
          this.append(s, { kind: "update", update: { sessionUpdate: "plan", entries } });
        }
      }
    }
    if (s.work.ingest(update) && s.state !== "idle" && !s.workTimer) {
      s.workTimer = setTimeout(() => { s.workTimer = undefined; this.activity(s); }, 500);
      s.workTimer.unref();
    }
    if (!s.staging && update.sessionUpdate === "session_info_update") this.activity(s);
  }

  private recordProviderTool(s: BridgeSession, id: string): void {
    const turn = s.turn;
    if (!turn?.runId || turn.autonomous || turn.cancelled) return;
    // A tool notification and a permission request can describe the same call.
    const seen = turn.tools ??= new Set();
    if (seen.has(id)) return;
    seen.add(id);
    this.runs.reportTool(turn.runId);
  }

  async onPermission(agentId: string, params: acp.RequestPermissionRequest, signal: AbortSignal): Promise<acp.RequestPermissionResponse> {
    const s = this.sessions.get(extId(agentId, params.sessionId));
    if (!s) return { outcome: { outcome: "cancelled" } };
    if (s.turn && !s.turn.autonomous) this.receipt(s, s.turn.promptId, "read");
    if (signal.aborted || s.turn?.cancelled) return { outcome: { outcome: "cancelled" } };
    const id = params.toolCall.toolCallId;
    const logged = this.ensureEntries(s).findLast((e) => e.kind === "update" && e.update.sessionUpdate === "tool_call" && e.update.toolCallId === id);
    const reported = logged?.kind === "update" && logged.update.sessionUpdate === "tool_call" ? logged.update : undefined;
    const allowOnce = params.options.find(o => o.kind === "allow_once");
    // Companion policy has already decided a human must answer this request.
    // Never infer consent from a tool title, a delegation or generic auto-accept.
    const companion = this.registry.get(agentId).config.transport === "companion";
    if (!companion) this.recordProviderTool(s, id);
    if (!companion && !s.turn?.task && this.mcp && isOwnToolCall(params.toolCall, reported)) {
      const allow = allowOnce ?? params.options.find(o => o.kind === "allow_always");
      if (allow) return { outcome: { outcome: "selected", optionId: allow.optionId } };
    }
    const toolCall = normalizeToolCallPaths({ ...params.toolCall, title: params.toolCall.title ?? reported?.title,
      kind: params.toolCall.kind ?? reported?.kind, locations: params.toolCall.locations ?? reported?.locations });
    const toolTitle = toolCall.title ?? undefined;
    const reviewable = !companion && codeawMeta(params).async !== true;
    const bridgeAutoEligible = codeawMeta(params).async !== true;
    const delegatedAuto = reviewable && s.turn?.delegation?.permissions === "auto_approve" ? allowOnce : undefined;
    const bridgeAuto = !delegatedAuto && bridgeAutoEligible ? autoAcceptOption(this.effectiveAutoAccept(s), params, reported) : undefined;
    const auto = delegatedAuto ?? bridgeAuto;
    const autoBy = delegatedAuto ? "本回合自動批准" : bridgeAuto ? "Bridge 自動接受" : undefined;
    return this.permissions.open(s, {
      kind: "permission",
      method: "session/request_permission",
      params: { ...params, sessionId: s.id, toolCall },
      cancelValue: { outcome: { outcome: "cancelled" } },
      event: (requestId) => ({ type: "permission_request", requestId, toolCall, options: params.options }),
      title: toolTitle,
      signal,
      reviewable,
      reported,
      autoAllow: auto?.optionId,
      autoAllowBy: autoBy,
    });
  }

  async onElicitation(agentId: string, params: acp.CreateElicitationRequest, signal: AbortSignal): Promise<acp.CreateElicitationResponse> {
    const backendSession = (params as any).sessionId as string | undefined;
    const s = backendSession ? this.sessions.get(extId(agentId, backendSession)) : undefined;
    if (!s) return { action: "decline" } as acp.CreateElicitationResponse;
    if (s.turn && !s.turn.autonomous) this.receipt(s, s.turn.promptId, "read");
    return this.permissions.open(s, {
      kind: "elicitation",
      method: "elicitation/create",
      params: { ...params, sessionId: s.id },
      cancelValue: { action: "cancel" },
      event: (requestId) => ({ type: "elicitation_request", requestId, request: { ...params, sessionId: s.id } as any }),
      title: (params as any).message,
      signal,
    });
  }

  onExit(agentId: string, generation: number, detail: string): void {
    for (const s of this.sessions.values()) {
      if (s.meta.connection === "desktop" || s.meta.agentId !== agentId) continue;
      s.threadStatus = undefined;
      // Codex may go on with a goal in a chat that could not be opened completely.
      if (s.backendGen !== generation && !s.turn?.autonomous?.thread) continue;
      s.backendGen = 0;
      for (const pr of [...s.pending.values()]) this.permissions.settle(s, pr, pr.cancelValue, undefined);
      // Agents' messages and the user's answers outlive the process they were meant for.
      const queued = s.queue.filter(q => !q.followUp);
      s.queue = s.queue.filter(q => q.followUp);
      for (const q of queued) {
        this.runs.transition(q.runId, "cancelled");
        this.appendEvent(s, { type: "dequeued", promptId: q.promptId, cancelled: true });
        q.reject(acp.RequestError.internalError(undefined, `Agent ${detail}`));
      }
      if (s.turn) this.appendEvent(s, { type: "error", message: `Agent process ${detail}` });
      if (s.turn?.autonomous) {
        this.finishAutonomousTurn(s, "error");
        // An observed cycle has no runTurn promise to drain waiting answers on exit.
        setImmediate(() => this.startNext(s));
      }
    }
  }

  /** codex-acp starts another app-server for the next prompt; the turns of the last one ended without a word. */
  onBackendLost(agentId: string): void {
    for (const s of this.sessions.values()) {
      if (s.meta.connection === "desktop" || s.meta.agentId !== agentId) continue;
      s.threadStatus = undefined;
      if (!s.turn?.autonomous?.thread) continue;
      this.appendEvent(s, { type: "error", message: "The Codex app-server stopped. Send a message to go on" });
      this.finishAutonomousTurn(s, "error");
      this.startNext(s);
    }
  }

  // ───────────────────────────── permission / elicitation ─────────────────────────────

  // ───────────────────────────── log & broadcast ─────────────────────────────

  private ensureEntries(s: BridgeSession, resolving?: string): LogEntry[] {
    if (!s.entries) {
      s.entries = this.store.readEntries(s.id).map((entry) => {
        if (entry.kind === "update" && (entry.update.sessionUpdate === "tool_call" || entry.update.sessionUpdate === "tool_call_update")) {
          const update = normalizeToolCallPaths(entry.update as any);
          return update === entry.update ? entry : { ...entry, update };
        }
        if (entry.kind === "event" && entry.event.type === "permission_request" && entry.event.toolCall) {
          const toolCall = normalizeToolCallPaths(entry.event.toolCall as any);
          return toolCall === entry.event.toolCall ? entry : { ...entry, event: { ...entry.event, toolCall } };
        }
        return entry;
      });
      // The log is synchronous but the metadata write may have been debounced when we died.
      s.meta.lastSeq = Math.max(s.meta.lastSeq, s.entries.at(-1)?.seq ?? 0);
      // Queue promises cannot survive a bridge restart. Older versions left the
      // saved user bubbles queued forever; settle them without redelivering them.
      const waiting = new Map<string, boolean>();
      const answers = new Map<string, string>();
      const optimistic = new Set<string>();
      const confirmed = new Set<string>();
      const open = new Set<string>();
      const latest = !s.turn && !s.desktop?.connected ? this.runs.deliveries.lastTurn(s.id) : undefined;
      let began = false, ended = false;
      for (const entry of s.entries) {
        if (entry.kind === "event") {
          const e = entry.event;
          if (latest && e.type === "state") {
            if (e.turnPromptId === latest.promptId) began = true;
            if (e.completedTurn?.promptId === latest.promptId) ended = true;
          }
          if (e.type === "elicitation_request" && codeawMeta(e.request).background) open.add(e.requestId);
          if (e.type === "elicitation_resolved") open.delete(e.requestId);
          continue;
        }
        if (entry.update.sessionUpdate !== "user_message_chunk") continue;
        const meta = codeawMeta(entry.update);
        if (latest && meta.promptId === latest.promptId) began = true;
        if (typeof meta.promptId === "string" && typeof meta.queued === "boolean") {
          waiting.set(meta.promptId, meta.queued);
          if (meta.queued && (meta.steered || meta.insertingInto)) optimistic.add(meta.promptId);
          else optimistic.delete(meta.promptId);
          if (!meta.queued && meta.steered === true) confirmed.add(meta.promptId);
        }
        if (typeof meta.answer?.questionId === "string") answers.set(meta.promptId, meta.answer.questionId);
      }
      const receipts = this.receiptStates(s), dequeues = this.dequeueStates(s);
      for (const [promptId, queued] of waiting) {
        if (!queued && confirmed.has(promptId) && receipts.get(promptId) !== "read" && !dequeues.get(promptId)?.cancelled) {
          // The input mapping and bubble correction can both precede the read receipt.
          const run = this.runs.find(s.id, promptId);
          if (run && run.promptId !== promptId && run.attempt > 0) this.receipt(s, promptId, "read");
        }
        if (queued && !dequeues.has(promptId) && !s.queue.some(q => q.promptId === promptId) && receipts.get(promptId) !== "read") {
          const run = this.runs.find(s.id, promptId);
          // A locked ledger is not an empty ledger. A synthetic cancellation would
          // become a permanent withdrawal on the next healthy restart.
          if (!this.runs.available || run?.state === "queued") continue;
          const answer = answers.get(promptId);
          if (answer) {
            const q = this.runs.deliveries.question(answer);
            if (!this.runs.available) continue;
            // Its metadata may have been unreadable when startup reconstructed the
            // queue. An open between restarts is not a withdrawal of this answer.
            if (q?.answerPromptId === promptId && q.delivery === "waiting") continue;
            if (q?.answerPromptId === promptId && (q.delivery === "uncertain" || q.delivery === "attempting")) {
              // No acknowledgement does not mean the answer was withdrawn. Keep its text
              // visible and mark the delivery unknown, exactly as for a lost live response.
              this.logUserMessage(s, [{ type: "text", text: "" }], promptId, { queued: false, steered: false });
              this.receipt(s, promptId, "unknown");
              continue;
            }
          }
          if (run && run.promptId !== promptId && run.attempt > 0) {
            // run.steered committed, but the process died before publishing its acknowledgement.
            this.logUserMessage(s, [{ type: "text", text: "" }], promptId, { queued: false, steered: true });
            this.receipt(s, promptId, "read");
            continue;
          }
          if (!run && !answer && optimistic.has(promptId) && receipts.get(promptId) !== "failed") {
            this.logUserMessage(s, [{ type: "text", text: "" }], promptId, { queued: false, steered: false });
            this.receipt(s, promptId, "unknown");
            continue;
          }
          // A start committed just before the process died might have reached the agent.
          const started = run && run.attempt > 0;
          this.appendEvent(s, { type: "dequeued", promptId, ...(!started ? { cancelled: true } : {}) });
          if (started) this.receipt(s, promptId, "unknown");
        }
      }
      // A stop can commit and the process exit before a single card was closed in the log.
      for (const id of open) {
        if (id === resolving || this.questions.isOpen(id)) continue;
        const q = this.runs.deliveries.question(id);
        if (q && q.state !== "pending") this.appendEvent(s, resolutionEvent(q));
      }
      // The durable attempt may have committed before either dequeue or running was
      // published. Close that boundary too, but only when this log contains its input.
      if (latest && !ended && latest.attempt > 0 && (began || waiting.has(latest.promptId)) &&
          ["interrupted", "failed", "paused", "cancelled", "completed"].includes(latest.state)) {
        if (latest.state === "interrupted" && waiting.has(latest.promptId) && !dequeues.get(latest.promptId)?.cancelled) {
          this.receipt(s, latest.promptId, "unknown"); // A confirmed read never regresses.
        }
        const reason = latest.stopReason ?? (latest.state === "completed" ? undefined
          : latest.state === "failed" || latest.state === "paused" ? "error" : latest.state);
        this.emitState(s, reason, { promptId: latest.promptId, startedAt: latest.startedAt ?? latest.createdAt, endedAt: latest.endedAt ?? latest.updatedAt });
      }
    }
    return s.entries;
  }

  private append(s: BridgeSession, partial: { kind: "update"; update: any } | { kind: "event"; event: CodeawEvent }): LogEntry {
    const entries = this.ensureEntries(s);
    // Even an adapter's delayed command list can arrive between release and the next enqueue.
    this.noteUnread(s);
    const entry = { seq: ++s.meta.lastSeq, t: Date.now(), ...partial } as LogEntry;
    entries.push(entry);
    if (s.staging) return entry;
    this.store.append(s.id, entry);
    this.memory?.touch(s.id);
    s.meta.updatedAt = new Date(entry.t).toISOString();
    if (!s.replaying && isActivity(entry)) s.meta.activityAt = s.meta.updatedAt;
    s.lastActivity = entry.t;
    this.saveMeta(s);
    if (!s.replayingEpoch || s.replayingEpoch === s.meta.epoch) {
      for (const c of s.subscribers) this.sendEntry(c, s, entry);
    }
    return entry;
  }

  private appendEvent(s: BridgeSession, event: CodeawEvent, preserveMessage = false): void {
    if (event.type === "elicitation_resolved" && !s.entries) this.ensureEntries(s, event.requestId);
    if (!preserveMessage && event.type !== "dequeued" && event.type !== "prompt_receipt") s.midRun = undefined;
    if (event.type === "dequeued") this.dequeueStates(s).set(event.promptId, event);
    this.append(s, { kind: "event", event });
  }

  private dequeueStates(s: BridgeSession): Map<string, Extract<CodeawEvent, { type: "dequeued" }>> {
    if (!s.dequeues) {
      s.dequeues = new Map();
      for (const entry of s.entries ?? this.store.readEntries(s.id)) {
        if (entry.kind === "event" && entry.event.type === "dequeued") s.dequeues.set(entry.event.promptId, entry.event);
      }
    }
    return s.dequeues;
  }

  private noticeKeys(s: BridgeSession): Set<string> {
    if (!s.notices) {
      s.notices = new Set();
      for (const entry of s.entries ?? this.store.readEntries(s.id)) {
        if (entry.kind === "update" && (entry.update.sessionUpdate as string) === "notice") s.notices.add(noticeKey(entry.update as any));
      }
    }
    return s.notices;
  }

  private receiptStates(s: BridgeSession): Map<string, PromptReceipt> {
    if (!s.receipts) {
      s.receipts = new Map();
      for (const entry of s.entries ?? this.store.readEntries(s.id)) {
        if (entry.kind === "event" && entry.event.type === "prompt_receipt") s.receipts.set(entry.event.promptId, entry.event.status);
      }
    }
    return s.receipts;
  }

  private receipt(s: BridgeSession, promptId: string, status: PromptReceipt): void {
    const receipts = this.receiptStates(s);
    const before = receipts.get(promptId);
    if (before === status || (before === "read" && status !== "read")) return;
    receipts.set(promptId, status);
    this.appendEvent(s, { type: "prompt_receipt", promptId, status });
  }

  private sendEntry(c: ClientHandle, s: BridgeSession, entry: LogEntry): void {
    const _meta = { codeaw: { seq: entry.seq, t: entry.t } };
    if (entry.kind === "update") void c.notify("session/update", { sessionId: s.id, update: entry.update, _meta });
    else void c.notify("_codeaw/event", { sessionId: s.id, event: entry.event, _meta });
  }

  private historyEntry(c: ClientHandle, s: BridgeSession, entry: LogEntry): LogEntry {
    return projectEntry(entry, this.clients.history.get(c)?.get(s.id));
  }

  /** Clients that negotiated paging get the newest part of a full replay first. */
  private replayPage(c: ClientHandle, s: BridgeSession, groups: CompactGroup[]): HistoryPage {
    const options = this.clients.history.get(c)?.get(s.id);
    return options?.pageBytes ? tailPage(groups, { ...options, pageBytes: options.pageBytes }) : { entries: groups.flatMap((g) => g.entries) };
  }

  /**
   * Sends history older than `before` as one `_codeaw/history/page` notification. It is
   * queued with this client's live updates, so the page reflects everything sent before it.
   */
  historyPage(c: ClientHandle, params: { sessionId?: unknown; epoch?: unknown; before?: unknown; pageBytes?: unknown }): object {
    const s = this.requireLoaded(params.sessionId);
    if (params.epoch !== s.meta.epoch) throw acp.RequestError.invalidParams(undefined, "History changed; reconnect before loading older messages");
    if (!s.subscribers.has(c)) throw acp.RequestError.invalidParams(undefined, "Load the session before paging its history");
    const before = params.before;
    if (typeof before !== "number" || !Number.isInteger(before) || before < 1) throw acp.RequestError.invalidParams(undefined, "before is required");
    const options = this.clients.history.get(c)?.get(s.id);
    const pageBytes = historyOptions({ pageBytes: params.pageBytes })?.pageBytes ?? options?.pageBytes ?? DEFAULT_PAGE_BYTES;
    const page = olderPage(compactGroups(this.ensureEntries(s)), before, { ...options, pageBytes });
    void c.notify("_codeaw/history/page", {
      sessionId: s.id, epoch: s.meta.epoch, requested: before, ...beforeOf(page),
      entries: page.entries.map((entry) => {
        const projected = this.historyEntry(c, s, entry);
        return projected.kind === "update" ? { seq: projected.seq, t: projected.t, update: projected.update } : { seq: projected.seq, t: projected.t, event: projected.event };
      }),
    });
    return {};
  }

  /** Authenticated, read-only expansion of a deferred tool, including every output byte. */
  toolHistory(params: { sessionId?: unknown; epoch?: unknown; toolCallId?: unknown }): object {
    const s = this.requireLoaded(params.sessionId);
    if (params.epoch !== s.meta.epoch) throw acp.RequestError.invalidParams(undefined, "History changed; reconnect before expanding this tool");
    if (typeof params.toolCallId !== "string" || !params.toolCallId) throw acp.RequestError.invalidParams(undefined, "toolCallId is required");
    const entries = this.ensureEntries(s).filter((e) => e.kind === "update" &&
      ["tool_call", "tool_call_update"].includes(e.update.sessionUpdate) && (e.update as any).toolCallId === params.toolCallId);
    const entry = compactLog(entries)[0];
    if (!entry || entry.kind !== "update") throw acp.RequestError.invalidParams(undefined, "Tool no longer exists");
    return { epoch: s.meta.epoch, seq: entry.seq, t: entry.t, update: entry.update };
  }

  private emitState(s: BridgeSession, stopReason?: string, completedTurn?: CompletedTurn, silent = false): void {
    const state = s.state;
    if (s.turn || s.observedDesktopRun || !s.queue.length) {
      if (s.meta.queuedNative !== undefined) {
        s.meta.queuedNative = undefined;
        this.saveMeta(s);
      }
    } else if (s.meta.queuedNative === undefined && s.meta.connection !== "desktop") {
      const position = this.nativeTurn(s);
      s.meta.queuedNative = position ? { ...position } : null;
      this.saveMeta(s, true);
    }
    if (state === "requires_action") s.turn?.control?.wake();
    const runId = s.turn?.runId ?? s.observedDesktopRun;
    if (runId && state !== s.emitted?.state) {
      const blocking = [...s.pending.values()].find(p => codeawMeta(p.params).async !== true);
      if (state === "requires_action") this.runs.transition(runId, "waiting", blocking?.kind === "elicitation" ? "input" : "approval");
      else if (state === "running" && s.emitted?.state === "requires_action") this.runs.transition(runId, "running");
    }
    const queued = s.queued;
    const desktopConnected = s.desktop?.connected;
    const nativeTurnId = s.desktop?.turnId, promptId = s.turn?.promptId;
    const sameTurn = !stopReason && !completedTurn && s.emitted?.state === state && s.emitted.promptId === promptId &&
      s.emitted.desktopConnected === desktopConnected && s.emitted.nativeTurnId === nativeTurnId;
    if (sameTurn && s.emitted?.queued === queued) return;
    s.emitted = { state, queued, desktopConnected, nativeTurnId, promptId };
    if (completedTurn) s.completedTurn = completedTurn;
    if (completedTurn || stopReason || state === "running") s.stopReason = stopReason;
    this.appendEvent(s, {
      type: "state", state, queued,
      ...(!s.turn?.autonomous && s.turn?.runId ? { runId: s.turn.runId } : {}),
      ...(s.desktop?.connected && s.desktop.turnId ? { turnStartedAt: s.desktop.startedAt, turnPromptId: s.desktop.turnId } : s.turn ? { turnStartedAt: s.turn.startedAt, turnPromptId: s.turn.promptId } : {}),
      ...(s.meta.connection === "desktop" ? { connection: "desktop", desktopConnected: desktopConnected === true } : {}),
      ...(completedTurn ? { completedTurn } : {}),
      ...(stopReason && (state === "idle" || completedTurn) ? { stopReason } : {}),
    }, sameTurn); // A queue count alone does not interrupt an agent's stream.
    this.activity(s, silent);
    if (state === "idle" && this.quotaAvailable.size) {
      for (const provider of this.quotaAvailable) setImmediate(() => void this.continueQuotaBlocked(provider));
    }
  }

  activitySnapshot(sessionId: string): ActivitySnapshot | undefined {
    const s = this.sessions.get(sessionId);
    if (!s) return undefined;
    return this.snapshot(s);
  }

  activitySnapshots(): ActivitySnapshot[] { return [...this.sessions.values()].map((s) => this.snapshot(s)); }

  /** Stopping this agent's ACP process would not interrupt a turn, request or background job. */
  agentIdle(agentId: string): boolean {
    if (!this.registry.has(agentId)) return true;
    const agent = this.requireAgent(agentId);
    if (agent.inflight > 0) return false;
    return ![...this.sessions.values()].some((s) => s.meta.agentId === agentId && s.meta.connection !== "desktop"
      && (this.isBusy(s) || s.activating !== undefined || s.idleTimer !== undefined || agent.hasBackgroundWork?.(s.meta.backendId) === true));
  }

  /** Reopen chats a client is viewing so their model pickers show the updated adapter's catalog. */
  async reopenViewed(agentId: string): Promise<void> {
    for (const s of [...this.sessions.values()]) {
      if (s.meta.agentId !== agentId || s.meta.connection === "desktop" || !s.subscribers.size || this.isBusy(s)) continue;
      try { await this.ensureActive(s); }
      catch (error) { log.warn(`could not reopen ${s.id} after an adapter update: ${(error as Error).message}`); }
    }
  }

  private snapshot(s: BridgeSession): ActivitySnapshot {
    const native = s.desktop?.turnId ? s.desktop : undefined;
    const disconnected = native?.connected === false;
    const state = disconnected ? "running" : s.state;
    const work = s.work.view(s.meta.cwd, state, native?.turnId, s.stopReason);
    if (s.meta.projectless) work.project = "無專案";
    return {
      sessionId: s.id, agentId: s.meta.agentId, title: s.meta.title,
      projectless: s.meta.projectless === true,
      state, turnPromptId: native?.turnId ?? s.turn?.promptId,
      turnStartedAt: native?.startedAt ?? s.turn?.startedAt,
      completedTurn: state === "idle" ? s.completedTurn : undefined,
      work: disconnected ? { project: work.project, phase: "disconnected", summary: "桌面連線中斷，等待重新同步", updatedAt: Date.now() } : work,
    };
  }

  private activity(s: BridgeSession, silent = false): void {
    // Every device would announce the pause between two turns of a goal as the end of the work.
    if (s.goal && s.threadStatus && s.state === "idle" && s.stopReason === "end_turn" && s.reported !== "idle") {
      s.idleTimer ??= setTimeout(() => {
        this.reportActivity(s, silent);
        if (!silent) this.push(s, "turn_end", undefined, () => !s.turn);
      }, GOAL_PAUSE_MS);
      s.idleTimer.unref();
    } else this.reportActivity(s, silent);
  }

  private reportActivity(s: BridgeSession, silent: boolean): void {
    clearTimeout(s.idleTimer);
    s.idleTimer = undefined;
    s.reported = s.state;
    const params = {
      ...(silent && { silent: true }),
      ...(s.state === "idle" && s.stopReason && { stopReason: s.stopReason }),
      ...this.snapshot(s),
      pending: s.pending.size,
      questions: this.questions.count(s.id),
      queued: s.queued,
      title: s.meta.title,
      updatedAt: this.activityTime(s.meta, s),
      lastSeq: s.meta.lastSeq,
      ...(s.meta.connection === "desktop" ? { connection: "desktop", desktopConnected: s.desktop?.connected === true } : {}),
    };
    for (const c of this.clients) void c.notify("_codeaw/activity", params);
    this.liveActivity?.observe(params);
  }

  /**
   * When the conversation last moved, for session lists. The log's own `updatedAt` and the
   * agent's file times also change when a chat is merely reopened, so they are last resorts.
   */
  private activityTime(meta: SessionMeta, s?: BridgeSession, native?: string | null): string {
    // A running turn is writing its transcript; the bridge's own clock is exact and cheaper.
    if (s && meta.activityAt && s.state !== "idle") return meta.activityAt;
    const transcript = this.transcriptTime(meta.agentId, meta.backendId, meta.cwd);
    let own = meta.activityAt;
    if (!own && !transcript && meta.origin === "bridge") {
      // Bridge-created chats were never replayed, so their saved entry times are real.
      let found = this.recovered.get(meta.id);
      if (found === undefined) this.recovered.set(meta.id, found = this.store.lastActivityAt(meta.id) ?? null);
      own = found ?? undefined;
    }
    if (transcript) return later(transcript, own)!;
    // With no transcript to read, the agent's time counts only once it moved well after our last contact.
    const external = native && (!own || Date.parse(native) > Date.parse(meta.updatedAt) + 60_000) ? native : undefined;
    return later(own, external) ?? meta.updatedAt;
  }

  /** Time of the last real message in the agent's own transcript, where its format is known. */
  private transcriptTime(agentId: string, backendId: string, cwd?: string): string | undefined {
    if (!this.registry.has(agentId)) return undefined;
    const agent = this.registry.get(agentId);
    return this.native.lastMessageAt(agent.id, agent.config, backendId, cwd);
  }

  /**
   * Records that our own request (open, settings, close) made the agent rewrite its session
   * file, so the next list does not read the new file time as a turn taken elsewhere.
   */
  private contacted(s: BridgeSession, closing = false): void {
    this.noteUnread(s, closing);
    s.meta.updatedAt = new Date().toISOString();
    this.saveMeta(s);
  }

  private saveMeta(s: BridgeSession, now = false): void {
    if (now) {
      if (s.metaTimer) clearTimeout(s.metaTimer);
      s.metaTimer = undefined;
      this.store.writeMeta(s.meta);
      return;
    }
    if (s.metaTimer) return;
    s.metaTimer = setTimeout(() => {
      s.metaTimer = undefined;
      try {
        this.store.writeMeta(s.meta);
      } catch (err) {
        log.warn(`could not save meta for ${s.id}`, err);
      }
    }, 1000);
    s.metaTimer.unref();
  }

  private externalizeImages(update: any): any {
    const content = update.content;
    if (content?.type !== "image" || typeof content.data !== "string" || !content.data) return update;
    try {
      const sha = this.store.putBlob(content.data, content.mimeType ?? "image/png");
      return { ...update, content: { ...content, data: "", uri: `codeaw-blob:${sha}` } };
    } catch {
      return update;
    }
  }

  private logUserMessage(s: BridgeSession, blocks: acp.ContentBlock[], promptId: string, flags: Record<string, unknown> = {}): void {
    const mid = `u-${promptId}`;
    for (const block of blocks) {
      const update = this.externalizeImages({ sessionUpdate: "user_message_chunk", content: block });
      this.append(s, { kind: "update", update: withCodeawMeta(update, { mid, promptId, ...flags }) });
    }
    // A message that only waits does not interrupt the one being written.
    if (flags.queued !== true) s.midRun = undefined;
  }

  // ───────────────────────────── session bookkeeping ─────────────────────────────

  private createSession(fields: Omit<SessionMeta, "createdAt" | "updatedAt" | "epoch" | "lastSeq">): BridgeSession {
    const now = new Date().toISOString();
    const s = new BridgeSession({ ...fields, createdAt: now, updatedAt: now, nativeThrough: now, epoch: newEpoch(), lastSeq: 0 });
    s.entries = [];
    this.sessions.set(s.id, s);
    this.saveMeta(s, true);
    return s;
  }

  private fromDisk(id: string): BridgeSession | undefined {
    const meta = this.store.readMeta(id);
    if (!meta) return undefined;
    meta.nativeThrough ??= meta.updatedAt;
    const s = new BridgeSession(meta);
    this.sessions.set(id, s);
    if (this.deferredFollowUps.delete(id)) this.restoreFollowUps(s);
    return s;
  }

  private flushOrphans(s: BridgeSession): void {
    const list = this.orphans.get(s.id);
    if (!list) return;
    this.orphans.delete(s.id);
    for (const o of list) this.ingest(s, o.params.update);
  }

  /** Copies setup state (config options, modes) from a new/load/resume response into the session. */
  private applySetup(s: BridgeSession, resp: any): void {
    if (!resp) return;
    if (resp._meta?.codeaw?.connection === "desktop") s.meta.connection = "desktop";
    if (Array.isArray(resp.configOptions) && !sameJson(resp.configOptions, s.meta.configOptions)) {
      this.ingest(s, { sessionUpdate: "config_option_update", configOptions: resp.configOptions } as any);
    }
    if (resp.modes && typeof resp.modes === "object") {
      const changed = s.meta.modes?.currentModeId !== resp.modes.currentModeId;
      s.meta.modes = resp.modes;
      if (changed) this.append(s, { kind: "update", update: { sessionUpdate: "current_mode_update", currentModeId: resp.modes.currentModeId } });
    }
    this.saveMeta(s);
  }

  private setupView(s: BridgeSession): Record<string, unknown> {
    return {
      ...(s.meta.configOptions ? { configOptions: s.meta.configOptions } : {}),
      ...(s.meta.modes ? { modes: s.meta.modes } : {}),
      _meta: {
        codeaw: {
          agentId: s.meta.agentId,
          lastSeq: s.meta.lastSeq,
          epoch: s.meta.epoch,
          state: s.state,
          queued: s.queued,
          questions: this.questions.count(s.id),
          ...(!s.turn?.autonomous && s.turn?.runId ? { runId: s.turn.runId } : {}),
          ...(s.desktop?.connected && s.desktop.turnId ? { turnStartedAt: s.desktop.startedAt, turnPromptId: s.desktop.turnId } : s.turn ? { turnStartedAt: s.turn.startedAt, turnPromptId: s.turn.promptId } : {}),
          ...(s.meta.connection === "desktop" ? { connection: "desktop", desktopConnected: s.desktop?.connected === true } : {}),
          title: s.meta.title,
          cwd: s.meta.cwd,
          projectless: s.meta.projectless === true,
          autoAccept: s.meta.autoAccept ?? null,
          effectiveAutoAccept: this.effectiveAutoAccept(s),
        },
      },
    };
  }

  private requireAgent(agentId: string): AgentBackend {
    return this.registry.get(agentId);
  }

  /** Only a message the user sends may reopen a closed Codex Desktop chat. */
  private async activeForSend(s: BridgeSession): Promise<AgentBackend> {
    try { return await this.ensureActive(s); }
    catch (error) {
      if (s.meta.connection === "desktop" && this.registry.has(s.meta.agentId)) this.requireAgent(s.meta.agentId).reopenForSend?.(s.meta.backendId);
      throw error;
    }
  }

  /** Makes sure the agent process holds this session live, resuming it after restarts. */
  private async ensureActive(s: BridgeSession, allowDisconnected = false, override?: { configId: string; value: unknown }): Promise<AgentBackend> {
    const agent = this.requireAgent(s.meta.agentId);
    if (s.meta.connection === "desktop" && !agent.sessionConnection) throw acp.RequestError.invalidRequest(undefined, "Enable Codex desktop synchronization to reopen this desktop-linked conversation");
    // A remembered desktop session must never start ACP merely because desktop
    // has not started yet. Its saved log is independent of the owner's readiness.
    if (s.meta.connection !== "desktop") await agent.ensureStarted();
    if (s.meta.connection === "desktop" ? agent.sessionConnected?.(s.meta.backendId) : s.backendGen === agent.generation) return agent;
    if (!s.activating) {
      s.activating = this.activate(s, agent, allowDisconnected, override).finally(() => {
        s.activating = undefined;
      });
    }
    await s.activating;
    if (s.meta.connection === "desktop" && !allowDisconnected && !agent.sessionConnected?.(s.meta.backendId)) {
      throw acp.RequestError.invalidRequest(undefined, "Codex desktop is disconnected. Open this chat in Codex desktop; the bridge will reconnect automatically");
    }
    return agent;
  }

  private async activate(s: BridgeSession, agent: AgentBackend, allowDisconnected = false, override?: { configId: string; value: unknown }): Promise<void> {
    const caps = agent.capabilities;
    const desktop = s.meta.connection === "desktop";
    // A desktop-owned chat runs in the desktop app, which the bridge cannot give tools to.
    const base = { sessionId: s.meta.backendId, cwd: s.meta.cwd, mcpServers: desktop ? [] : this.mcpServers(this.mcpToken(agent, s.id), this.fromClaudeDesktop(s.meta.agentId, s.meta.backendId, s.meta.cwd)), ...(desktop ? { _meta: { codeaw: { connection: "desktop", allowDisconnected } } } : {}) };
    const saved = structuredClone(s.meta);
    const asked = Date.now();
    let resp: any;
    if (s.meta.connection === "desktop" || caps?.sessionCapabilities?.resume) {
      resp = await agent.request("session/resume", base);
    } else if (caps?.loadSession) {
      // We already have the history; drop the agent's replay.
      s.suppressUpdates = true;
      try {
        resp = await agent.request("session/load", base);
      } finally {
        s.suppressUpdates = false;
      }
    } else {
      throw acp.RequestError.invalidRequest(undefined, `${agent.config.name} cannot reopen sessions after a restart`);
    }
    this.applySetup(s, resp);
    // The owner's next snapshot supplies its current settings. Saved bridge
    // settings must not overwrite changes made on desktop while disconnected.
    this.contacted(s);
    if (s.meta.connection === "desktop") { s.backendGen = agent.generation; return; }
    try {
      const wanted = structuredClone(saved);
      if (override) {
        const option = wanted.configOptions?.find((o) => o.id === override.configId) as any;
        if (option) option.currentValue = override.value;
        if (override.configId === "model") wanted.configOptions = wanted.configOptions?.filter((o) => o.category !== "thought_level" && o.id !== "reasoning_effort");
        if (override.configId === "mode" && wanted.modes) wanted.modes.currentModeId = String(override.value);
      }
      await this.restoreSettings(s, agent, wanted);
      s.backendGen = agent.generation;
      s.loadedAt = asked;
      s.meta.updatedAt = new Date().toISOString();
      this.saveMeta(s, true);
    } catch (error) {
      // Retain the desired settings for retries/restarts. Never mark the session
      // active or send a prompt using the agent's fallback model after a failure.
      s.backendGen = 0;
      this.applySetup(s, saved);
      this.saveMeta(s, true);
      throw error;
    }
  }

  private async importNative(id: string, cwd: string | undefined): Promise<BridgeSession> {
    const { agentId, backendId } = parseExtId(id);
    const agent = this.requireAgent(agentId);
    await agent.ensureStarted();
    const info = this.nativeInfo.get(id);
    const rawCwd = info?.cwd ?? cwd;
    const sessionCwd = rawCwd ? normalizeSessionCwd(rawCwd) : undefined;
    if (!sessionCwd) throw acp.RequestError.invalidParams(undefined, "cwd is required to open this session");
    const existing = this.sessions.get(id);
    // The agent opens a chat with its own defaults, not with the model and mode chosen for it here.
    const chosen = existing && existing.meta.connection !== "desktop" ? structuredClone(existing.meta) : undefined;
    const s =
      existing ??
      this.createSession({ id, agentId, backendId, cwd: sessionCwd, origin: "native", title: info?.title ?? undefined });
    // Loading rewrites the agent's file; keep the time it had before we touched it.
    const before = this.transcriptTime(agentId, backendId, sessionCwd) ?? info?.updatedAt;
    if (before && !Number.isNaN(Date.parse(before))) s.meta.activityAt = later(s.meta.activityAt, new Date(before).toISOString());
    const caps = agent.capabilities;
    const desktop = s.meta.connection === "desktop";
    const staged = existing && !desktop ? new BridgeSession({ ...s.meta, epoch: newEpoch(), lastSeq: 0 }) : undefined;
    if (staged) {
      staged.entries = [];
      staged.staging = true;
      staged.replaying = 1;
      s.replayTarget = staged;
    }
    const base = { sessionId: backendId, cwd: sessionCwd, mcpServers: desktop ? [] : this.mcpServers(this.mcpToken(agent, id), this.fromClaudeDesktop(agentId, backendId, sessionCwd)), ...(desktop ? { _meta: { codeaw: { connection: "desktop" } } } : {}) };
    let resp: any;
    const asked = Date.now();
    s.replaying++;
    try {
      if (caps?.loadSession) resp = await agent.request("session/load", base);
      else if (caps?.sessionCapabilities?.resume) resp = await agent.request("session/resume", base);
      else throw acp.RequestError.invalidRequest(undefined, `${agent.config.name} cannot open existing sessions`);
      if (staged) this.publishReplay(s, staged);
    } finally {
      s.replayTarget = undefined;
      s.replaying--;
    }
    s.backendGen = agent.generation;
    s.loadedAt = asked;
    if (!existing) {
      s.meta.nativeThrough = before ?? s.meta.updatedAt;
      this.setUnread(s, false);
    }
    s.stale = false;
    this.applySetup(s, resp);
    if (chosen) {
      try {
        await this.restoreSettings(s, agent, chosen);
      } catch (err) {
        // The chat stays readable. Its next message tries again, and is not sent on other settings.
        log.warn(`${id}: ${errorMessage(err)}`);
        s.backendGen = 0;
        this.applySetup(s, chosen);
      }
    }
    this.syncThreadSoon(s); // The status that came with the history was only noted.
    s.meta.updatedAt = new Date().toISOString();
    this.saveMeta(s, true);
    log.info(`imported ${id} (${s.meta.lastSeq} events)`);
    return s;
  }

  /** Finds a session in memory, on disk, or imports it from the agent's own history. */
  private async sessionForAttach(id: string, cwd?: string): Promise<BridgeSession> {
    if (this.store.isDeleted(id) || this.deleting.has(id)) throw acp.RequestError.invalidRequest(undefined, "This chat has been deleted from Codeaw");
    const s = this.sessions.get(id) ?? this.fromDisk(id);
    if (!s && this.deferredFollowUps.has(id)) throw acp.RequestError.invalidRequest(undefined, "Saved chat metadata is unavailable; try reopening it later");
    // An insertion can outlive its target. Its bubble is in the live log but
    // not yet in the native transcript or the queue restored by publishReplay.
    if (s?.steering.size && s.meta.connection !== "desktop") return s;
    // Another app's turn still running: reopening now could write into it (see turnOver).
    let otherTurn = false;
    if (s && !s.stale && !s.turn && !s.pending.size && !this.rebuilding.has(s.id) && this.passive(s)) {
      const moved = this.movedElsewhere(s);
      if (moved && this.turnOver(s, moved)) s.stale = true;
      else if (moved) otherTurn = true;
    }
    if (s && (s.meta.connection === "desktop" || !s.stale)) {
      if (s.meta.connection === "desktop") {
        s.stale = false; // The authoritative desktop snapshot rebuilds history when it arrives.
        await this.ensureActive(s, true);
      } else if (s.meta.origin === "native" && s.backendGen === 0 && !s.queued && !otherTurn && !this.desktopHolder(s)) await this.ensureActive(s);
      return s;
    }
    if (s?.stale && (s.turn || s.pending.size > 0)) return s;
    // What codeaw already has is shown as it is; follow() brings the rest once that turn ends.
    if (s && this.otherTurnRunning(s)) return s;
    if (!s) {
      const { agentId, backendId } = parseExtId(id);
      if (this.busyElsewhere(agentId, backendId, this.nativeInfo.get(id)?.cwd ?? cwd)) {
        throw acp.RequestError.invalidRequest(undefined, "Another app is in the middle of a turn in this chat. Open it here once that turn ends.");
      }
    }
    // Other screens already showing it get the new history whole, not the import's replay.
    return s ? this.rebuild(s) : this.importFresh(id, cwd, undefined);
  }

  /** Imports a chat from the agent's own history, replacing a stale log. */
  private importFresh(id: string, cwd: string | undefined, s: BridgeSession | undefined): Promise<BridgeSession> {
    let p = this.importing.get(id);
    if (!p) {
      p = (async () => {
        if (s?.stale) {
          // An agent that cannot start must not cost the chat its saved history.
          await this.requireAgent(parseExtId(id).agentId).ensureStarted();
          await this.closeForReimport(s);
        }
        return this.importNative(id, cwd ?? s?.meta.cwd);
      })().finally(() => this.importing.delete(id));
      this.importing.set(id, p);
    }
    return p;
  }

  private async closeForReimport(s: BridgeSession): Promise<void> {
    const agent = this.requireAgent(s.meta.agentId);
    if ((s.meta.connection === "desktop" || s.backendGen === agent.generation) && agent.capabilities?.sessionCapabilities?.close) {
      try {
        await agent.request("session/close", { sessionId: s.meta.backendId });
      } catch {
        // not live anyway
      }
    }
    s.backendGen = 0;
    s.threadStatus = undefined;
  }

  /** No await between merging the live queue and publishing the replacement. */
  private publishReplay(s: BridgeSession, staged: BridgeSession): void {
    staged.queue = s.queue;
    this.relogFollowUps(staged);
    // A native transcript cannot know about an unsent withdrawal. Keep its
    // tombstone so a late duplicate is still refused after the next restart.
    for (const event of this.dequeueStates(s).values()) if (event.removed) this.appendEvent(staged, event);
    // Invalidate old cursors before the atomic log swap. On a crash, either complete
    // log can reconstruct its own high-water mark without reusing an old epoch.
    this.store.writeMeta({ ...s.meta, epoch: staged.meta.epoch, lastSeq: 0 });
    try { this.store.replaceEntries(s.id, staged.entries!); }
    catch (error) { this.store.writeMeta(s.meta); throw error; }
    const { epoch, lastSeq, title, modes, configOptions } = staged.meta;
    s.meta = { ...s.meta, epoch, lastSeq, title, modes, configOptions };
    s.entries = staged.entries;
    s.midRun = staged.midRun;
    s.notices = staged.notices;
    s.lastPlan = staged.lastPlan;
    s.checklistTools = staged.checklistTools;
    s.emitted = undefined;
    this.saveMeta(s, true);
  }

  /**
   * `complete` ends a full replay that no load response will end: the client switches to the
   * new history when it arrives.
   */
  private attach(c: ClientHandle, s: BridgeSession, replay?: { mode: "full"; complete?: boolean } | { mode: "delta"; afterSeq: number }): Promise<void> {
    const entries = this.ensureEntries(s);
    s.subscribers.add(c);
    this.clients.attachedTo.get(c)?.add(s);
    s.lastActivity = Date.now();
    if (replay) {
      const page = replay.mode === "delta" ? { entries: entries.filter((e) => e.seq > replay.afterSeq) } : this.replayPage(c, s, compactGroups(entries));
      void c.notify("_codeaw/replay", { sessionId: s.id, mode: replay.mode, epoch: s.meta.epoch, lastSeq: s.meta.lastSeq, ...beforeOf(page) });
      for (const e of page.entries) this.sendEntry(c, s, this.historyEntry(c, s, e));
      if (replay.mode === "full" && replay.complete) {
        void c.notify("_codeaw/replay", { sessionId: s.id, mode: "complete", epoch: s.meta.epoch, lastSeq: s.meta.lastSeq, ...beforeOf(page) });
      }
    }
    // Open requests go out after the response to load/resume (and after the replay).
    setImmediate(() => {
      if (!s.subscribers.has(c)) return;
      for (const pr of s.pending.values()) this.permissions.dispatch(s, pr, c);
      this.questions.attach(s, c);
    });
    return c.flush();
  }

  private requireLoaded(id: unknown): BridgeSession {
    if (typeof id !== "string") throw acp.RequestError.invalidParams(undefined, "sessionId is required");
    if (this.store.isDeleted(id) || this.deleting.has(id)) throw acp.RequestError.invalidRequest(undefined, "This chat has been deleted from Codeaw");
    const s = this.sessions.get(id) ?? this.fromDisk(id);
    if (!s) throw acp.RequestError.invalidParams(undefined, `Unknown session ${id}; load it first`);
    return s;
  }

  uploadCwd(id: unknown): string { return this.requireLoaded(id).meta.cwd; }

  externalSessionInfo(sessionId: string) {
    if (this.store.isDeleted(sessionId) || this.deleting.has(sessionId)) {
      throw acp.RequestError.invalidRequest(undefined, "This chat has been deleted from Codeaw");
    }
    const s = this.sessions.get(sessionId);
    const meta = s?.meta ?? this.store.readMeta(sessionId);
    const native = this.nativeInfo.get(sessionId);
    if (!meta && !native) throw acp.RequestError.invalidParams(undefined, "Unknown session");
    return {
      sessionId, agentId: meta?.agentId ?? parseExtId(sessionId).agentId, cwd: meta?.cwd ?? native?.cwd,
      title: meta?.title ?? native?.title ?? null, updatedAt: meta?.updatedAt ?? native?.updatedAt,
      state: s?.state ?? "idle", stopReason: s?.stopReason, activePromptId: s?.turn?.promptId,
      queued: s?.queued ?? 0, projectless: meta?.projectless === true,
    };
  }

  private async externalSession(sessionId: string): Promise<BridgeSession> {
    this.externalSessionInfo(sessionId);
    if (this.sessions.has(sessionId) || this.store.readMeta(sessionId)) return this.requireLoaded(sessionId);
    return this.sessionForAttach(sessionId);
  }

  async externalTranscript(sessionId: string, query: FollowQuery = {}) {
    const initial = await this.externalSession(sessionId);
    await this.followSession(initial);
    const s = this.requireLoaded(sessionId);
    return {
      ...this.externalSessionInfo(sessionId),
      permissions: this.externalInbox().pending.filter(p => p.sessionId === sessionId && p.kind === "permission"),
      ...(this.questions.count(sessionId) ? { openQuestions: this.questions.of(sessionId).map(q => this.questionView(s, q)) } : {}),
      ...this.transcriptView(s, query, query.format ?? (isMessageCursor(query.cursor) ? "messages" : "chunks")),
    };
  }

  async externalSettings(sessionId: string) {
    const { meta } = await this.externalSession(sessionId);
    return { sessionId, configOptions: meta.configOptions ?? [], modes: meta.modes };
  }

  async externalPrompt(c: ClientHandle, sessionId: string, message: string, promptId: string, accepted: () => void, delivery: "queue" | "auto" = "queue") {
    await this.externalSession(sessionId);
    return this.prompt(c, { sessionId, prompt: [{ type: "text", text: message }],
      _meta: { codeaw: { clientPromptId: promptId, delivery } } }, accepted);
  }

  // ───────────────────────────── client → bridge ─────────────────────────────

  async newSession(c: ClientHandle | undefined, params: acp.NewSessionRequest, inheritProjectless = false, peerOwner?: string): Promise<acp.NewSessionResponse> {
    const m = codeawMeta(params as any);
    if (m.autoAccept !== undefined && m.autoAccept !== null && !isAutoAcceptMode(m.autoAccept)) {
      throw acp.RequestError.invalidParams(undefined, "Invalid autoAccept mode");
    }
    const initialAutoAccept: AutoAcceptMode | undefined = isAutoAcceptMode(m.autoAccept) ? m.autoAccept : undefined;
    const agentId: string = m.agentId ?? (this.registry.ids().length === 1 ? this.registry.ids()[0] : undefined);
    if (!agentId) throw acp.RequestError.invalidParams(undefined, "_meta.codeaw.agentId is required");
    const agent = this.requireAgent(agentId);
    await agent.ensureStarted();
    const allocateDirectory = m.projectless === true;
    const projectless = allocateDirectory || inheritProjectless;
    const cwd = allocateDirectory ? this.store.createChatDirectory() : params.cwd;
    const token = this.mcpToken(agent);
    const req: Record<string, unknown> = { cwd, mcpServers: this.mcpServers(token) };
    if (agent.config.transport === "companion" && m.orchestratorSession !== undefined) {
      req._meta = { codeaw: { orchestratorSession: m.orchestratorSession } };
    }
    let defaults: Record<string, string>;
    if (!projectless && params.additionalDirectories?.length && agent.capabilities?.sessionCapabilities?.additionalDirectories) {
      req.additionalDirectories = params.additionalDirectories;
    }
    let resp: any;
    let s: BridgeSession;
    try {
      defaults = codexDefaults(agent, m.initialConfig?.mode);
      resp = await agent.request<any>("session/new", req);
      s = this.createSession({
        id: extId(agentId, resp.sessionId), agentId, backendId: resp.sessionId, cwd, peerOwner,
        ...(projectless ? { projectless: true } : {}),
        ...(initialAutoAccept ? { autoAccept: initialAutoAccept } : {}),
        origin: "bridge",
      });
    } catch (error) {
      if (token) this.mcp?.revoke(token);
      if (allocateDirectory) this.store.discardEmptyChatDirectory(cwd);
      throw error;
    }
    if (token) this.mcp?.bind(token, s.id);
    s.backendGen = agent.generation;
    s.loadedAt = Date.now();
    this.applySetup(s, resp);
    this.flushOrphans(s);
    const explicit = m.initialConfig && typeof m.initialConfig === "object" ? m.initialConfig as Record<string, unknown> : {};
    const initialOptions = Object.entries({ ...defaults, ...explicit }).sort(([a], [b]) => configOrder({ id: a }) - configOrder({ id: b }));
    const retired = new Set<string>();
    try {
      for (const [configId, value] of initialOptions) {
        const current = s.meta.configOptions?.find((o) => o.id === configId);
        if (current && sameJson(current.currentValue, value)) continue;
        try { await this.applyConfigOption(s, agent, configId, value); }
        catch (error) {
          // An explicit request is never silently changed, including a custom model.
          if (Object.hasOwn(explicit, configId) || !valueRetired(current, value, error)) throw error;
          retired.add(configId);
          this.retiredSettingNotice(s, { id: configId, currentValue: value }, current);
        }
      }
      for (const [configId, value] of initialOptions) {
        if (retired.has(configId)) continue;
        const current = s.meta.configOptions?.find((o) => o.id === configId);
        if (!current || !sameJson(current.currentValue, value)) throw new Error(`Unconfirmed ${configId}`);
      }
    } catch (err) {
      // An explicit/saved model must not silently become an expensive default.
      await this.removeChat(s.id, s, { native: false });
      throw acp.RequestError.invalidRequest(undefined, "Could not apply the initial settings; no message was sent");
    }
    if (c) await this.attach(c, s);
    this.activity(s);
    const { models: _models, sessionId: _sid, configOptions: _co, modes: _modes, _meta: agentMeta, ...rest } = resp;
    const view = this.setupView(s) as any;
    return { ...rest, sessionId: s.id, ...view, _meta: { ...(agentMeta ?? {}), ...view._meta } } as acp.NewSessionResponse;
  }

  async loadSession(c: ClientHandle, params: acp.LoadSessionRequest): Promise<acp.LoadSessionResponse> {
    const s = await this.sessionForAttach(params.sessionId, params.cwd);
    const m = codeawMeta(params as any);
    let history = this.clients.history.get(c);
    if (!history) this.clients.history.set(c, history = new Map());
    const options = historyOptions(m);
    if (options) history.set(s.id, options); else history.delete(s.id);
    const delta =
      typeof m.afterSeq === "number" && m.epoch === s.meta.epoch && m.afterSeq >= 0 && m.afterSeq <= s.meta.lastSeq &&
      !preferFullReplay(this.ensureEntries(s), m.afterSeq, options);
    await this.attach(c, s, delta ? { mode: "delta", afterSeq: m.afterSeq } : { mode: "full" });
    return this.setupView(s) as acp.LoadSessionResponse;
  }

  async resumeSession(c: ClientHandle, params: acp.ResumeSessionRequest): Promise<acp.ResumeSessionResponse> {
    const s = await this.sessionForAttach(params.sessionId, params.cwd);
    await this.attach(c, s);
    return this.setupView(s) as acp.ResumeSessionResponse;
  }

  async listSessions(_c: ClientHandle, params: acp.ListSessionsRequest): Promise<acp.ListSessionsResponse> {
    const filter: string | undefined = codeawMeta(params as any).agentId;
    let cursors: Record<string, string> | undefined;
    if (params.cursor) {
      try {
        cursors = JSON.parse(Buffer.from(params.cursor, "base64url").toString("utf8"));
      } catch {
        throw acp.RequestError.invalidParams(undefined, "Invalid cursor");
      }
    }
    const agents = this.registry.all().filter((a) => (!filter || a.id === filter) && (!cursors || a.id in cursors));
    const errors: { agentId: string; message: string }[] = [];
    const next: Record<string, string> = {};
    const out = new Map<string, acp.SessionInfo>();

    await Promise.all(
      agents.map(async (agent) => {
        try {
          await agent.ensureStarted();
          if (!agent.capabilities?.sessionCapabilities?.list) return;
          const r = await agent.request<acp.ListSessionsResponse>("session/list", {
            ...(params.cwd ? { cwd: params.cwd } : {}),
            ...(cursors?.[agent.id] ? { cursor: cursors[agent.id] } : {}),
          });
          if (r.nextCursor) next[agent.id] = r.nextCursor;
          for (const info of r.sessions ?? []) {
            const id = extId(agent.id, info.sessionId);
            if (this.store.isDeleted(id) || this.deleting.has(id)) continue;
            const normalized = info.cwd ? { ...info, cwd: normalizeSessionCwd(info.cwd) } : info;
            this.nativeInfo.set(id, normalized);
            out.set(id, { ...normalized, sessionId: id });
          }
        } catch (err) {
          errors.push({ agentId: agent.id, message: errorMessage(err) });
        }
      }),
    );

    // Sessions only the bridge knows about (agent doesn't list them, or hasn't written them yet).
    if (!cursors) {
      const metas = new Map<string, SessionMeta>();
      for (const meta of this.store.listMetas()) metas.set(meta.id, meta);
      for (const s of this.sessions.values()) metas.set(s.id, s.meta);
      for (const meta of metas.values()) {
        if (this.store.isDeleted(meta.id) || this.deleting.has(meta.id)) continue;
        if (out.has(meta.id) || (filter && meta.agentId !== filter) || !this.registry.has(meta.agentId)) continue;
        if (params.cwd && !samePath(meta.cwd, params.cwd)) continue;
        out.set(meta.id, { sessionId: meta.id, cwd: meta.cwd, title: meta.title ?? null });
      }
    }

    const sessions = [...out.values()].map((info) => {
      const s = this.sessions.get(info.sessionId);
      const meta = s?.meta ?? this.store.readMeta(info.sessionId);
      const { agentId, backendId } = parseExtId(info.sessionId);
      // The agent's own time moves when anything loads the session; prefer its last real message.
      const changed = this.transcriptTime(agentId, backendId, info.cwd) ?? info.updatedAt;
      if (s && meta && changed && Date.parse(changed) > Date.parse(meta.updatedAt) + 60_000 && !s.turn) {
        s.stale = true; // continued elsewhere (e.g. in a terminal); re-import on next open
      }
      const title = info.title ?? meta?.title ?? null;
      if (s && typeof title === "string" && title !== s.meta.title) {
        s.meta.title = title;
        this.saveMeta(s);
        this.activity(s); // Native list titles must reach unopened chats' Live Activities too.
      }
      let updatedAt = meta ? this.activityTime(meta, s, info.updatedAt) : changed;
      if (updatedAt && !Number.isNaN(Date.parse(updatedAt))) updatedAt = new Date(updatedAt).toISOString();
      if (meta && !meta.activityAt && updatedAt) {
        // Saved before activity was tracked: keep this answer, so our own later contact cannot move it.
        meta.activityAt = updatedAt;
        if (s) this.saveMeta(s); else this.store.writeMeta(meta);
      }
      return {
        ...info,
        title,
        updatedAt,
        _meta: {
          ...(info._meta ?? {}),
          codeaw: {
            agentId,
            state: s?.state ?? "idle",
            pending: s?.pending.size ?? 0,
            queued: s?.queued ?? 0,
            questions: this.questions.count(info.sessionId),
            lastSeq: meta?.lastSeq ?? 0,
            known: !!meta,
            projectless: meta?.projectless === true,
            ...(meta?.connection === "desktop" ? { connection: "desktop", desktopConnected: s?.desktop?.connected === true } : {}),
          },
        },
      } as acp.SessionInfo;
    });
    sessions.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
    return {
      sessions,
      ...(Object.keys(next).length ? { nextCursor: Buffer.from(JSON.stringify(next)).toString("base64url") } : {}),
      _meta: { codeaw: { errors } },
    };
  }

  private duplicatePrompt(s: BridgeSession, promptId: string, waitForQueued: boolean): acp.PromptResponse | Promise<acp.PromptResponse> | undefined {
    const cancelled = this.dequeueStates(s).get(promptId)?.cancelled;
    if (!cancelled && waitForQueued) {
      const queued = s.queue.find(q => q.promptId === promptId);
      if (queued) return queued.done;
    }
    if (!cancelled && !this.receiptStates(s).has(promptId) && !this.runs.find(s.id, promptId)) return;
    if (!cancelled && s.turn?.promptId === promptId) return s.turn.done;
    return { stopReason: cancelled ? "cancelled" : "end_turn", _meta: { codeaw: { duplicate: true, promptId } } };
  }

  /** Share the ACP acknowledgement and run bookkeeping. Only device prompts may fall back to a queue. */
  private async steerPrompt(s: BridgeSession, agent: AgentBackend, runId: string, promptId: string, blocks: acp.ContentBlock[], answerTurn?: Turn) {
    const goal = this.commandOf(s, agent, blocks)?.goal;
    s.steering.set(promptId, answerTurn);
    try {
      const r = goal ? await this.changeGoal(s, agent, goal) : await agent.request<{ outcome?: string }>("_session/steering", {
        sessionId: s.meta.backendId,
        prompt: this.withImageData(blocks),
        _meta: { steering: { idleBehavior: "promptRequired" }, codeaw: { promptId } },
      });
      if (r?.outcome === "cancelled" && agent.cancelSteering) {
        // Companion returns this when an abort discarded an unconsumed insertion.
        // A delegator cannot withdraw the user's answer. A real withdrawal has a tombstone.
        if (answerTurn?.limitedStop && !this.dequeueStates(s).get(promptId)?.cancelled) return "promptRequired";
        if (!this.dequeueStates(s).get(promptId)?.cancelled) this.appendEvent(s, { type: "dequeued", promptId, cancelled: true });
        return "cancelled";
      }
      if (r?.outcome === "promptRequired") return "promptRequired";
      if (r?.outcome !== "injected") throw new Error("Agent did not confirm steering");
      this.runs.steer(runId, promptId);
      this.logUserMessage(s, [{ type: "text", text: "" }], promptId, { queued: false, steered: true });
      this.receipt(s, promptId, "read");
      return "injected";
    } catch (err) {
      // No acknowledgement is not a rejection. Resending could execute twice.
      this.receipt(s, promptId, answerTurn ? "unknown" : "failed");
      throw err;
    } finally {
      // The answer caller owns the handoff to its fallback. A stop can arrive
      // in the microtask between this promise settling and that caller resuming.
      if (!answerTurn) s.steering.delete(promptId);
    }
  }

  private commandOf(s: BridgeSession, agent: AgentBackend, blocks: acp.ContentBlock[]) {
    return s.meta.connection === "desktop" ? undefined : agentCommand(blocks, agent.describe().agentInfo, s.commands);
  }

  /** Changes the goal of a chat while its turn goes on; a paused or cleared goal just starts no further turn. */
  private async changeGoal(s: BridgeSession, agent: AgentBackend, goal: GoalChange): Promise<{ outcome: string }> {
    s.goal = true;
    const answer = agent.request("_session/goal", { sessionId: s.meta.backendId, ...goal });
    // A goal to work on is answered only when the running turn ends, unless it is refused.
    const activates = goal.action === "set" || goal.action === "resume";
    await (activates ? Promise.race([answer, delay(GOAL_REFUSAL_MS, undefined, { ref: false })]) : answer);
    return { outcome: "injected" };
  }

  async prompt(c: ClientHandle, params: acp.PromptRequest, externalAccepted?: () => void): Promise<acp.PromptResponse> {
    const s = this.requireLoaded(params.sessionId);
    const stops = s.sessionStops;
    if (!externalAccepted && !s.subscribers.has(c)) await this.attach(c, s);
    const delivery: string = codeawMeta(params as any).delivery ?? "auto";
    if (delivery !== "auto" && delivery !== "queue") throw acp.RequestError.invalidParams(undefined, "Invalid delivery");
    const clientPromptId = codeawMeta(params as any).clientPromptId;
    if (clientPromptId !== undefined && (typeof clientPromptId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clientPromptId))) {
      throw acp.RequestError.invalidParams(undefined, "Invalid clientPromptId");
    }
    const promptId = clientPromptId ?? crypto.randomUUID();
    const duplicate = this.duplicatePrompt(s, promptId, !!externalAccepted);
    if (duplicate) { externalAccepted?.(); return duplicate; }
    this.requireRuntime();
    let agent: AgentBackend | undefined;
    // The head can be waiting for a slot, a release, or another app. Don't even
    // open the backend for an explicit queue request until it has reached the head.
    if (delivery !== "queue" || !s.queue.length || s.turn) {
      if (!s.turn && this.desktopHolder(s)?.busy) {
        throw acp.RequestError.invalidRequest(undefined, "Claude Desktop is working on this chat right now. Send this after its turn there ends, or stop that turn first.");
      }
      await s.catchingUp;
      await this.catchUpForSend(s, !s.turn);
      agent = await this.activeForSend(s);
    }
    // A removal request can race the asynchronous owner/agent connection.
    const raced = this.duplicatePrompt(s, promptId, !!externalAccepted);
    if (raced) { externalAccepted?.(); return raced; }
    if (stops !== s.sessionStops) {
      this.appendEvent(s, { type: "dequeued", promptId, cancelled: true });
      return { stopReason: "cancelled" };
    }
    if (s.mcpSettingInProgress) throw acp.RequestError.invalidRequest(undefined, "A chat setting is being applied; try sending again in a moment");
    const blocks = params.prompt;
    if (delivery === "queue" && !s.turn && s.threadStatus === "active") this.syncThread(s);
    // A deliberate user prompt replaces a pending automatic continuation.
    this.requireRuntime();
    this.supersedeQuota(s);

    // Steering hands the model a command as text, and a turn Codex began by itself is broken off by `/compact`
    // or `/review`. So a command waits for the turn to end; only a change of the goal takes effect during it.
    const command = agent && this.commandOf(s, agent, blocks);
    // Codex adds a prompt to the turn it began by itself, and asks for approvals only from then on. That
    // turn can last hours, so do not wait for it.
    const joined = s.turn?.autonomous?.thread && !s.turn.cancelled && delivery !== "queue" && (!command || command.goal) ? s.turn : undefined;
    const busy = !joined && (s.turn !== undefined || (delivery === "queue" && s.queue.length > 0) || (s.desktop?.connected && s.desktop.state !== "idle"));
    // An unrelated prompt must not inherit an elevated delegated turn's authorization.
    const steerTarget = s.turn?.runId ?? s.observedDesktopRun;
    const steering = busy && steerTarget && !s.turn?.task && !s.turn?.delegation && !s.turn?.autonomous?.thread && delivery !== "queue" && agent?.supportsSteering &&
      (!command || (command.goal && !s.turn?.cancelled)) && (s.meta.connection === "desktop" || s.backendGen === agent.generation);
    const create = () => this.recorded(this.runs.create(s.meta, promptId, "interactive"));
    const initialRun = steering ? undefined : create();
    if (joined) {
      this.finishAutonomousTurn(s, "end_turn");
      s.emitted = undefined; // Announce the new turn even while a question from the last one is open.
    }
    this.logUserMessage(s, blocks, promptId, { queued: busy, steered: !!steering && agent?.config.transport !== "companion",
      ...(steering ? { insertingInto: s.turn?.promptId ?? s.desktop?.turnId } : {}) });
    this.receipt(s, promptId, "received");
    externalAccepted?.();
    if (steering && agent) {
      const targetTurn = s.turn;
      const outcome = await this.steerPrompt(s, agent, steerTarget, promptId, blocks);
      if (outcome === "cancelled") return { stopReason: "cancelled" };
      if (outcome === "injected") return targetTurn ? targetTurn.done : { stopReason: "end_turn" };
      this.logUserMessage(s, [{ type: "text", text: "" }], promptId, { queued: true, steered: false });
      if (stops !== s.sessionStops || targetTurn?.cancelled) {
        this.appendEvent(s, { type: "dequeued", promptId, cancelled: true });
        return { stopReason: "cancelled" };
      }
    }
    const runId = initialRun ?? create();
    const memoryRefs = memoryRefsOf(params);
    if (busy) {
      return this.enqueuePrompt(s, runId, promptId, blocks,
        !externalAccepted ? { queuedDevicePrompt: true, ...memoryRefs } : undefined, delivery === "queue");
    }
    // Only a live, device-authored prompt can authorize an immediate image
    // command. A queue, retry or fork must not inherit this authority.
    const done = this.runTurn(s, runId, promptId, blocks, { promptMeta: !externalAccepted ? { pairedPrompt: true, ...memoryRefs } : undefined });
    if (joined) for (const pr of s.pending.values()) if (pr.turn === joined) pr.turn = s.turn;
    return done;
  }

  private runTurn(s: BridgeSession, runId: string, promptId: string, blocks: acp.ContentBlock[],
    { delegation, promptMeta, retryOf, task, queued, readyAgent }: {
      delegation?: Turn["delegation"]; promptMeta?: Record<string, unknown>; retryOf?: string; task?: Turn["task"]; queued?: QueuedPrompt;
      readyAgent?: AgentBackend;
    } = {}): Promise<acp.PromptResponse> {
    let resolveDone!: (r: acp.PromptResponse) => void;
    let rejectDone!: (e: unknown) => void;
    const done = new Promise<acp.PromptResponse>((res, rej) => {
      resolveDone = res;
      rejectDone = rej;
    });
    done.catch(() => undefined);
    const control = new TurnControl();
    const fallbackOf = queued?.released ? undefined : queued?.followUp?.steeringRunId;
    const turn: Turn = { runId, promptId, startedAt: Date.now(), done, delegation, control, task, after: queued?.after, fallbackOf };
    if (parseCommand(blocks)?.goal) s.goal = true;
    s.turn = turn;
    s.work.reset();
    s.completedTurn = undefined;
    s.stopReason = undefined;
    void (async () => {
      let result: acp.PromptResponse | undefined;
      let error: unknown;
      try {
        this.recorded(this.runs.start(runId, promptId, retryOf));
        // Only a committed attempt can be published as started, let alone reach the provider.
        if (queued) this.appendEvent(s, { type: "dequeued", promptId });
        this.emitState(s);
        const { deadline } = this.recorded(this.runs.budget(runId));
        // User turns and their local workers have no clock. An incoming
        // delegation's explicit grant can still shorten the executor deadline.
        // A message that waited behind another turn has its policy's time from now on.
        const granted = delegation?.policy && Math.min(Date.now() + delegation.policy.maxMinutes * 60_000, delegation.policy.expiresAt ?? Infinity);
        const expires = Math.min(Number(deadline) || Infinity, this.runs.get(runId)?.delegationDeadline ?? granted ?? Infinity);
        if (Number.isFinite(expires)) {
          control.arm(expires, () => {
            if (s.turn !== turn || turn.cancelled) return;
            void this.cancelRun({ sessionId: s.id, runId }, "timeout").catch(() => log.warn("Provider did not confirm timeout cancellation"));
          });
        }
        // Access may have changed while this waited, so nothing is opened before looking again.
        if (delegation) this.checkDelegated(delegation, s.meta, false);
        const agent = readyAgent ?? await this.activeForSend(s);
        this.requireRuntime();
        if (delegation) {
          this.checkDelegated(delegation, s.meta, true);
          this.runs.effort(runId, highEffort(s.meta));
        }
        if (turn.cancelled || (task && !task.valid())) result = { stopReason: "cancelled" };
        else {
          const native = agent.config.transport === "companion";
          turn.devicePrompt = !delegation && !task && !retryOf &&
            (promptMeta?.pairedPrompt === true || promptMeta?.queuedDevicePrompt === true);
          if (native && !delegation && !task && !retryOf && promptMeta?.pairedPrompt === true && this.runs.get(runId)?.kind === "interactive") {
            turn.freshPairedTurn = blocks.every(b => b.type !== "image" || !!b.data);
          }
          if (!native) this.runs.consume(runId, "models");
          const { memoryRefs, ...sentMeta } = promptMeta ?? {};
          const told = await this.recallBlock(s, blocks, turn, memoryRefs as string[] | undefined);
          if (turn.cancelled) throw new TurnStopped();
          turn.dispatched = true;
          result = await agent.request<acp.PromptResponse>("session/prompt", { sessionId: s.meta.backendId, prompt: this.withImageData(told),
            _meta: { codeaw: { ...(turn.devicePrompt && !native ? undefined : sentMeta), promptId, ...(native ? { runId } : {}) } } });
          if (!native) this.runs.report(runId, result.usage?.totalTokens);
          // Nobody stopped it: a goal's next turn began just before this command replaced it, and codex-acp
          // took that turn for the command's own. The command goes on.
          const replaced = result.stopReason === "cancelled" && !turn.cancelled && s.goal ? this.commandOf(s, agent, blocks) : undefined;
          if (replaced && !replaced.goal) result = { ...result, stopReason: "end_turn" };
        }
      } catch (err) {
        if (err instanceof TurnStopped) result = { stopReason: "cancelled" };
        else error = err;
      }
      if (error && turn.dispatched && s.meta.agentId !== "companion") this.runs.report(runId);
      control.close();
      const completedTurn = { promptId: turn.promptId, startedAt: turn.startedAt, endedAt: Date.now() };
      for (const pr of [...s.pending.values()]) if (pr.turn === turn && codeawMeta(pr.params).async !== true) this.permissions.settle(s, pr, pr.cancelValue, undefined);
      if (result) this.memoryAfterTurn(s, turn);
      s.turn = undefined;
      if (this.shuttingDown) { rejectDone(toRequestError(error ?? new Error("Bridge stopped"))); return; }
      this.afterTurn(s, turn, !turn.cancelled && result?.stopReason === "end_turn" && codeawMeta(result as any).blocked !== true);
      if (result) {
        if (result.stopReason !== "cancelled") this.receipt(s, promptId, "read");
        // A companion check-in that found nothing to say leaves no message and no push.
        const silent = codeawMeta(result as any).silent === true;
        const blocked = codeawMeta(result as any).blocked === true || (!!task && !["end_turn", "cancelled"].includes(result.stopReason));
        const muted = silent || (!!task?.silent && !blocked && result.stopReason === "end_turn");
        const state = result.stopReason === "cancelled" ? "cancelled" : blocked ? "failed" : "completed";
        const reason = control.timedOut ? "timeout" : blocked ? "blocked" : turn.limitedStop ? turn.limitedStop
          : state === "completed" && (turn.cancelled || result.stopReason !== "end_turn") ? "incomplete" : undefined;
        const terminal = turn.cancelled ? "cancelled" : blocked ? "error" : result.stopReason;
        this.runs.transition(runId, state, reason, muted && state === "completed", terminal);
        if (silent) this.appendEvent(s, { type: "wakeup_silent", promptId });
        this.emitState(s, terminal, completedTurn, muted);
        if (!muted && !s.idleTimer) this.push(s, "turn_end", undefined, () => !s.turn);
        resolveDone(result);
        if (s.meta.agentId !== "companion" && state === "completed") {
          this.onBridgeEvent?.({ kind: "acp_turn_completed", sessionId: s.id, agentId: s.meta.agentId, runId, title: s.meta.title });
        }
      } else {
        this.receipt(s, promptId, "failed");
        const e = toRequestError(error);
        const message = errorMessage(error);
        const provider = cpaProvider(s.meta);
        if (!task && !turn.cancelled && provider && quotaError(message)) {
          this.supersedeQuota(s);
          this.blockQuota(s, provider, promptId, message);
        }
        if (s.meta.quotaBlocked?.promptId === promptId) this.runs.transition(runId, "paused", "quota");
        else this.runs.transition(runId, "failed", control.timedOut ? "timeout" : error instanceof RuntimeDenied ? "budget" : providerFailure(message));
        if (queued && this.runs.get(runId)?.attempt === 0) this.appendEvent(s, { type: "dequeued", promptId, cancelled: true });
        this.appendEvent(s, { type: "error", message, code: e.code });
        this.emitState(s, "error", completedTurn);
        this.push(s, "error", message, () => true);
        rejectDone(e);
        if (s.meta.agentId !== "companion") {
          this.onBridgeEvent?.({ kind: "acp_turn_failed", sessionId: s.id, agentId: s.meta.agentId, runId, title: s.meta.title, error: message.slice(0, 400) });
        }
      }
      if (delegation) {
        const run = this.runs.get(runId);
        for (const client of this.clients) if (client.inbox) void client.notify("_codeaw/runs/child", {
          sessionId: delegation.source, childSessionId: s.id, runId, parentRunId: run?.parentRunId, state: run?.state,
        });
      }
      if (this.runs.controls.uncertain(runId)) this.inboxChanged();
      this.startNext(s);
      // A command like `/goal resume` is answered while the turn Codex began by itself goes on.
      if (!s.turn && s.threadStatus === "active") this.syncThreadSoon(s);
      // A turn that failed may still have written the message it was given.
      if (!s.turn) void this.handBack(s);
    })();
    return done;
  }

  private enqueuePrompt(s: BridgeSession, runId: string, promptId: string, blocks: acp.ContentBlock[], meta?: Record<string, unknown>,
    fifo = false, logMeta?: Record<string, unknown>) {
    let resolve!: QueuedPrompt["resolve"];
    let reject!: QueuedPrompt["reject"];
    const done = new Promise<acp.PromptResponse>((res, rej) => { resolve = res; reject = rej; });
    s.queue.push({ runId, promptId, blocks, meta, logMeta, done, resolve, reject, fifo });
    this.emitState(s);
    // Steering can decline after the previous turn has already finished.
    this.startNext(s);
    return done;
  }

  /** Re-evaluate the head and all ownership guards after every asynchronous step. */
  private startNext(s: BridgeSession, skipFailedReloadFor?: QueuedPrompt): void {
    if (this.shuttingDown || !this.runs.available || this.deleting.has(s.id) || this.store.isDeleted(s.id) ||
        s.mcpSettingInProgress || (s.desktop?.connected && s.desktop.state !== "idle") || (s.meta.connection === "desktop" && !s.desktop?.connected)) return;
    const index = s.queue.findIndex(q => !q.held);
    if (index < 0) return;
    // Codex reports active before its delayed autonomous-turn sync has necessarily fired.
    if (!s.turn && s.threadStatus === "active") {
      this.syncThread(s);
      if (!s.turn) return; // Still replaying native history.
    }
    const next = s.queue[index], { followUp } = next;
    if (index > 0 && (next.fifo || followUp?.kind === "message") && !next.released) return;
    // Only an eligible auto answer at the head can join an ongoing Codex goal.
    // Finish the observed turn only once that exact answer is ready to dispatch.
    const own = s.turn;
    const joinGoal = own?.autonomous?.thread && !own.cancelled && !index &&
      followUp?.kind === "answer" && followUp.responseDelivery === "auto" && !followUp.source;
    if (own && !joinGoal) return;
    // Never the permissions of the turn before it: a message sent ahead always uses normal approvals.
    const delegation = followUp?.source ? { source: followUp.source, permissions: "user" as const, policy: followUp.policy, followUp: followUp.kind } : undefined;
    let readyAgent: AgentBackend | undefined;
    let allowed = true;
    // Priority only changes order. Even an implicitly queued device prompt must
    // recheck ownership if its predecessor was withdrawn during an external turn.
    try { if (delegation) this.checkDelegated(delegation, s.meta, false); } catch { allowed = false; }
    if (allowed && !joinGoal && (s.catchingUp || this.takesIn(s, next, skipFailedReloadFor === next))) return;
    if (followUp && !this.runs.hasSlot(next.runId, highEffort(s.meta))) return this.startLater(s);
    if (allowed && s.meta.connection !== "desktop" && this.registry.has(s.meta.agentId)) {
      const agent = this.registry.get(s.meta.agentId);
      // Resuming a closed thread may itself start a Codex goal. Do not consume
      // the durable prompt or create a managed turn until we know what reopened.
      if (!agent.running || s.backendGen !== agent.generation) {
        if (!s.catchingUp) this.prepareQueuedBackend(s, next, skipFailedReloadFor);
        return;
      }
      readyAgent = agent;
    }
    s.queue.splice(index, 1);
    if (followUp) this.supersedeQuota(s);
    if (joinGoal) {
      this.finishAutonomousTurn(s, "end_turn");
      s.emitted = undefined;
    }
    const done = this.runTurn(s, next.runId, next.promptId, next.blocks, { delegation, promptMeta: next.meta, queued: next, readyAgent });
    if (joinGoal) for (const pr of s.pending.values()) if (pr.turn === own) pr.turn = s.turn;
    done.then(next.resolve, next.reject);
  }

  private startLater(s: BridgeSession): void {
    s.startTimer ??= setTimeout(() => { s.startTimer = undefined; this.startNext(s); }, SLOT_RETRY_MS).unref();
  }

  private prepareQueuedBackend(s: BridgeSession, next: QueuedPrompt, skipFailedReloadFor?: QueuedPrompt): void {
    const position = this.nativeTurn(s);
    s.catchingUp = this.activeForSend(s).then(() => true, () => false).then(ok => {
      s.catchingUp = undefined;
      if (this.shuttingDown || this.deleting.has(s.id) || this.store.isDeleted(s.id)) return;
      this.checkNativePosition(s, position, false);
      if (!ok && s.queue.includes(next)) {
        next.released = false;
        this.setHeld(s, next, "failed");
        this.emitState(s);
      }
      this.startNext(s, skipFailedReloadFor);
    });
  }

  /** A manual release may override a failed reload, never an active external turn. */
  private takesIn(s: BridgeSession, next: QueuedPrompt, skipFailedReload: boolean): boolean {
    if (!this.registry.has(s.meta.agentId)) return false; // Starting it says what is wrong.
    if (s.activating || s.replaying || this.desktopHolder(s)?.busy) { this.startLater(s); return true; }
    const moved = this.movedElsewhere(s);
    if (moved && !this.turnOver(s, moved)) { this.startLater(s); return true; }
    if (!this.rebuilding.has(s.id) && (skipFailedReload || (!moved && (this.passive(s) || !this.desktopWroteSince(s))))) return false;
    if (s.pending.size || s.steering.size) { this.startLater(s); return true; }
    s.catchingUp = this.catchUpForSend(s, true).catch(() => false).then(ready => {
      s.catchingUp = undefined;
      if (this.shuttingDown || this.deleting.has(s.id) || this.store.isDeleted(s.id)) return;
      // What the chat holds by now is unknown, so the user decides. Sent by them, it goes out as a device's prompt would.
      if (!ready) for (const q of s.queue) {
        if (!q.held && !q.released) this.setHeld(s, q, "failed");
      }
      this.emitState(s);
      this.startNext(s, !ready && next.released ? next : undefined);
    });
    return true;
  }

  // ───────────────────────────── messages sent ahead and answers ─────────────────────────────

  /** Puts a follow-up, already stored with its run, behind the running turn or starts it. */
  private queueFollowUp(s: BridgeSession, q: Pick<QueuedPrompt, "runId" | "promptId" | "blocks" | "followUp" | "held" | "after">): void {
    let resolve!: QueuedPrompt["resolve"];
    const done = new Promise<acp.PromptResponse>(res => { resolve = res; });
    s.queue.push({ ...q, done, resolve, reject: () => undefined, fifo: q.followUp?.responseDelivery === "after_turn" });
  }

  /** Brings back what was accepted before the bridge stopped. */
  private restoreFollowUps(only?: BridgeSession): void {
    if (!only) {
      this.runs.deliveries.reconcileStops();
      this.questions.restore();
    }
    // Read metadata once per chat per pass. If temporarily unavailable, fromDisk
    // restores just this chat synchronously before exposing it to any new work.
    const loaded = new Map<string, BridgeSession | undefined>();
    const session = (id: string) => {
      if (only) return only;
      if (!loaded.has(id)) {
        const s = this.sessions.get(id) ?? this.fromDisk(id);
        if (!s && !this.store.isDeleted(id)) this.deferredFollowUps.add(id);
        loaded.set(id, s);
      }
      return loaded.get(id);
    };
    // A refused insertion may already have a queued bubble, but no delivery row yet.
    // Admit it before touching any logs, so orphan cleanup cannot cancel it or echo it twice.
    const errors: { s: BridgeSession; message: string }[] = [];
    for (const q of this.runs.deliveries.undelivered(only?.id)) {
      const s = session(q.sessionId);
      if (q.answerPromptId && this.runs.find(q.sessionId, q.answerPromptId)) {
        this.runs.deliveries.answerDelivery(q.id, "sent");
      } else if (q.delivery === "attempting" || !q.answerPromptId) {
        this.runs.deliveries.answerDelivery(q.id, "uncertain");
      } else if (!s) {
        // A transient metadata read failure is neither a withdrawal nor an attempted delivery.
        this.runs.deliveries.answerDelivery(q.id, this.store.isDeleted(q.sessionId) ? "cancelled" : "waiting", "restart");
      } else {
        try { this.admitAnswer(s, q, answerPayload(q), q.answerHold); }
        catch (error) {
          if (!(error instanceof RuntimeDenied)) throw error;
          this.runs.deliveries.answerDelivery(q.id, "failed");
          errors.push({ s, message: `回答無法送達 Agent：${error.message}` });
        }
      }
    }
    const waiting: { s: BridgeSession; row: DeliveryRow; q: QueuedPrompt }[] = [];
    // All of them first: reading a log cancels what it shows as queued and is not in the queue.
    for (const row of this.runs.deliveries.pending(only?.id)) {
      if (row.attempt !== 0) { this.runs.transition(row.runId, "interrupted", "restart"); continue; }
      const s = session(row.sessionId);
      if (!s || !row.payload) {
        // Only an explicit deletion authorizes erasing the durable payload.
        if (this.store.isDeleted(row.sessionId)) this.runs.transition(row.runId, "cancelled");
        else {
          this.runs.deliveries.hold(row.runId, row.held ?? "restart");
          log.warn(`Cannot restore queued run ${row.runId} yet; retaining it for recovery`);
        }
        continue;
      }
      const followUp = row.payload.followUp as FollowUp;
      if (followUp.kind === "answer" && !followUp.responseDelivery) {
        const id = row.payload.meta?.answer?.questionId;
        followUp.responseDelivery = (id && this.runs.deliveries.question(id)?.responseDelivery) || "after_turn";
      }
      const blocks = [{ type: "text", text: row.payload.text }] as acp.ContentBlock[];
      // The turn a message waited for was cut off, so the user decides. An answer is the user's own decision.
      const held = row.held ?? (followUp.kind === "message" ? "restart"
        : followUp.responseDelivery === "after_turn" ? s.queue.find(earlier => earlier.held)?.held : undefined);
      const after = this.runs.deliveries.predecessors(row);
      this.queueFollowUp(s, { runId: row.runId, promptId: row.promptId, blocks, followUp, held, after });
      waiting.push({ s, row, q: s.queue.at(-1)! });
    }
    const histories = new Map<BridgeSession, ReturnType<typeof loggedInputs>>();
    for (const { s, row, q } of waiting) {
      const previous = this.dequeueStates(s).get(row.promptId);
      if (previous?.cancelled) {
        // Withdrawn, but the bridge stopped before that reached the ledger.
        s.queue.splice(s.queue.indexOf(q), 1);
        this.runs.transition(row.runId, "cancelled");
        continue;
      }
      let logged = histories.get(s);
      if (!logged) histories.set(s, logged = loggedInputs(this.ensureEntries(s)));
      if (!logged.prompts.has(row.promptId)) {
        this.logUserMessage(s, q.blocks, row.promptId, { ...row.payload!.meta, queued: true });
        this.receipt(s, row.promptId, "received");
      }
      if (previous) {
        // Older Bridges published the dequeue (and possibly a running state) before
        // runs.start(). A durable queued/attempt=0 proves the provider never got it.
        // Invalidate old cursors before appending the correction; keep the raw log intact.
        s.meta.epoch = newEpoch();
        this.saveMeta(s, true);
        this.setHeld(s, q, "restart", true);
        s.entries = s.dequeues = undefined;
      } else if (q.held && (q.held !== row.held || logged.holds.get(row.promptId) !== q.held)) {
        // The hold may have committed without its bubble update.
        this.setHeld(s, q, q.held);
      }
    }
    // The question may have committed just before a crash in announce(). Restore
    // its card before expiry or any response can publish a resolution for it.
    for (const q of only ? this.questions.of(only.id) : this.questions.all()) {
      const s = session(q.sessionId);
      if (!s) continue;
      let logged = histories.get(s);
      if (!logged) histories.set(s, logged = loggedInputs(this.ensureEntries(s)));
      if (!logged.questions.has(q.id)) this.questions.announce(s, q);
    }
    if (!only) this.questions.sweep();
    for (const { s, message } of errors) this.appendEvent(s, { type: "error", message });
    for (const s of new Set(waiting.map(w => w.s))) {
      this.emitState(s);
      setImmediate(() => this.startNext(s));
    }
  }

  /** A rebuilt log holds only what the agent knows; these it has not seen yet. */
  private relogFollowUps(s: BridgeSession): void {
    // A device can enqueue while the replacement log is already receiving its replay.
    const logged = loggedInputs(this.ensureEntries(s));
    for (const q of s.queue) {
      if (logged.prompts.has(q.promptId)) continue;
      const meta = q.followUp ? this.runs.deliveries.get(q.runId)?.payload?.meta : q.logMeta;
      this.logUserMessage(s, q.blocks, q.promptId, { ...meta, queued: true, ...(q.held ? { held: q.held } : {}) });
      this.receipt(s, q.promptId, "received");
    }
    for (const q of this.questions.of(s.id)) if (!logged.questions.has(q.id)) this.questions.announce(s, q);
  }

  private setHeld(s: BridgeSession, q: QueuedPrompt, held: HoldReason | undefined, requeued = false): void {
    if (q.followUp) this.runs.deliveries.hold(q.runId, held);
    this.publishHold(s, q, held, requeued);
  }

  private publishHold(s: BridgeSession, q: QueuedPrompt, held: HoldReason | undefined, requeued = false): void {
    q.held = held;
    if (held) q.released = false;
    this.logUserMessage(s, [{ type: "text", text: "" }], q.promptId, { queued: true, held: held ?? null, ...(requeued ? { requeued } : {}) });
  }

  /** Messages meant for after finished work go on only when it did finish. The next turn that does releases them. */
  private afterTurn(s: BridgeSession, turn: Turn, finished: boolean): void {
    if (!s.meta.unread && (turn.dispatched || turn.autonomous)) {
      s.meta.nativeThrough = this.nativeTurn(s)?.at ?? new Date().toISOString();
    }
    let barrier: HoldReason | undefined;
    let predecessor = turn.autonomous ? undefined : turn.runId;
    for (const q of s.queue) {
      // Retain only boundaries shared with the preceding follow-up. A new independent
      // turn or a message accepted after that predecessor cannot inherit an old stop.
      if (!q.followUp) predecessor = undefined;
      const prior = [...(q.after ?? [])].filter(id => turn.after?.has(id));
      q.after = predecessor ? new Set([...prior, predecessor]) : undefined;
      if (finished && q.held) this.setHeld(s, q, undefined);
      if (!finished && q.followUp && !q.held && (q.followUp.kind === "message" || (q.fifo && barrier))) this.setHeld(s, q, "failed");
      barrier ??= q.held;
    }
  }

  /** Only publish effects of a committed stop. Recovery covers a crash before any of these events. */
  private publishStop(s: BridgeSession, stopped: StopResult): void {
    for (const q of s.queue.filter(q => q.followUp)) {
      if (!stopped.cancelled.has(q.runId)) {
        if (stopped.held.has(q.runId) && !q.held) this.publishHold(s, q, "failed");
        continue;
      }
      s.queue.splice(s.queue.indexOf(q), 1);
      this.appendEvent(s, { type: "dequeued", promptId: q.promptId, cancelled: true });
      q.resolve({ stopReason: "cancelled" });
    }
    this.questions.withdrawn(stopped.withdrawn);
  }

  /** The user sends a held message after all. */
  releasePrompt(params: { sessionId?: unknown; promptId?: unknown }): { released: boolean; reason?: "blocked" } {
    const s = this.requireLoaded(params.sessionId);
    const q = s.queue.find(q => q.promptId === params.promptId);
    if (!q?.held) return { released: !!q?.released };
    if (s.queue.slice(0, s.queue.indexOf(q)).some(earlier => !earlier.held)) return { released: false, reason: "blocked" };
    q.released = true;
    q.after = undefined;
    if (q.held) this.setHeld(s, q, undefined);
    this.emitState(s);
    this.startNext(s);
    return { released: true };
  }

  /** An agent's message for after the running turn. Returns at once; the bridge starts it. */
  async mcpQueueMessage(source: string, target: string, message: string, opts: { promptId?: string; requestId?: string } = {}, peer?: PeerActor) {
    const parent = peer ?? this.conversationSource(source, true);
    const chat = this.conversationTarget(parent, target);
    if (peer?.policy) this.checkPeerTarget(peer.policy, chat.meta, true);
    const promptId = opts.requestId ? uuidFrom([source, chat.id, opts.requestId]) : crypto.randomUUID();
    const hash = digest(message);
    const earlier = opts.requestId ? this.runs.find(chat.id, promptId) : undefined;
    if (earlier) {
      const row = this.runs.deliveries.get(earlier.runId);
      if (row?.hash !== hash) throw new ToolError("requestId was already used for a different message");
      return { sessionId: chat.id, runId: earlier.runId, promptId, delivery: "after_turn", status: followUpStatus(row), duplicate: true };
    }
    if (chat.stale) throw new ToolError("That chat changed outside Codeaw; reopen it in the app before continuing");
    const expected = opts.promptId === undefined ? undefined : this.runs.find(chat.id, opts.promptId);
    if (opts.promptId !== undefined && !expected) throw new ToolError("Unknown promptId; pass activePromptId from follow_conversation, or omit it");
    const last = chat.turn ? undefined : this.runs.deliveries.lastTurn(chat.id);
    // A promptId says what the sender knew of: a stop since then was not meant to be followed by this.
    if (chat.turn?.cancelled || (!chat.turn && !last && this.runs.deliveries.stoppedBeforeFirstTurn(chat.id)) ||
        [last, expected].some(run => run && this.runs.deliveries.stoppedSince(run))) {
      throw new ToolError("That work was stopped; nothing was queued. Start it again only if the user asks for it");
    }
    if (chat.queue.filter(q => q.followUp).length >= MAX_FOLLOW_UPS) throw new ToolError("Too many messages already wait in that chat; cancel some first");
    // Nothing is running and the last turn broke off: wait like the messages that were already queued then.
    const held: HoldReason | undefined = chat.turn ? undefined : chat.queue.find(q => q.held)?.held ??
      (last && (["failed", "interrupted", "paused", "cancelled"].includes(last.state) || this.endedEarly(chat, last)) ? "failed" : undefined);
    const predecessor = expected && last?.runId === expected.runId ? expected.runId : undefined;
    const followUp: FollowUp = { kind: "message", source, policy: peer?.policy, predecessor };
    const meta = { sourceSessionId: source, delegatedPermissions: "user" };
    let runId: string;
    try {
      const links = peer ? { parentRunId: peer.parentRunId, peerSourceSessionId: peer.id, delegationPolicyId: peer.policy?.id } : { parentRunId: parent.turn?.runId };
      const admission = peer?.requestKey ? { key: peer.requestKey, bridgeId: this.conversationPeers().bridgeId } : undefined;
      runId = this.recorded(this.runs.create(chat.meta, promptId, "delegated", links, highEffort(chat.meta), source, admission,
        { hash, payload: { text: message, meta, followUp }, held }));
      if (peer) peer.admitted = true;
    } catch (error) {
      if (error instanceof RuntimeDenied) throw new ToolError(error.message);
      throw error;
    }
    const blocks: acp.ContentBlock[] = [{ type: "text", text: message }];
    this.logUserMessage(chat, blocks, promptId, { ...meta, queued: true, ...(held ? { held } : {}) });
    this.receipt(chat, promptId, "received");
    const cursor = this.positionOf(chat);
    this.queueFollowUp(chat, { runId, promptId, blocks, followUp, held, after: predecessor ? new Set([predecessor]) : undefined });
    this.emitState(chat);
    this.startNext(chat);
    if (!peer) this.showCard(source, { kind: "conversation", sessionId: chat.id, title: chat.meta.title ?? chat.meta.agentId });
    const waiting = chat.queue.filter(q => !q.held).findIndex(q => q.promptId === promptId);
    return { sessionId: chat.id, runId, promptId, delivery: "after_turn", cursor, state: chat.state,
      status: held ? "held" : waiting < 0 ? "running" : "queued", ...(waiting >= 0 ? { position: waiting + 1 } : {}),
      ...(held ? { note: "The queue is on hold. This starts after the next turn that finishes normally, or when the user sends it from the app." } : {}) };
  }

  /** Whether a turn that counts as completed ended without finishing, as with a refusal or a token limit. */
  private endedEarly(s: BridgeSession, run: Run): boolean {
    if (run.reason === "incomplete" || isLimitedStop(run.reason)) return true;
    const ended = this.ensureEntries(s).findLast(e => e.kind === "event" && e.event.type === "state" && e.event.completedTurn?.promptId === run.promptId);
    return ended?.kind === "event" && ended.event.type === "state" && !!ended.event.stopReason && ended.event.stopReason !== "end_turn";
  }

  /** Where a follower starts to see only what comes next. */
  private positionOf(s: BridgeSession): string { return `m:${s.meta.epoch}:${this.ensureEntries(s).length}:0`; }

  private followUpView(chat: BridgeSession, source: string) {
    // An answer has no sender: the chat a worker works for did not write it.
    const rows = this.runs.deliveries.from(chat.id, source);
    const own = new Set(rows.map(row => row.promptId));
    const others = chat.queue.filter(q => !own.has(q.promptId)).length;
    return {
      ...(rows.length ? { queue: rows.map(row => ({ promptId: row.promptId, status: followUpStatus(row),
        ...(row.held ? { heldBecause: row.held } : {}), ...(row.payload ? { text: clip(row.payload.text, 160) } : {}) })) } : {}),
      ...(others ? { othersQueued: others } : {}),
    };
  }

  /** A worker's answer inherits the worker's limits but has its own clock and count. */
  private admitAnswer(s: BridgeSession, q: Question, payload: ReturnType<typeof answerPayload>, held?: HoldReason): string {
    const asked = q.runId ? this.runs.get(q.runId) : undefined;
    const runId = this.recorded(this.runs.create(s.meta, q.answerPromptId!, q.delegation ? "delegated" : "interactive", q.delegation ? {
      originRunId: q.runId,
      ...(asked?.peerSourceSessionId ? { parentRunId: asked.parentRunId, peerSourceSessionId: asked.peerSourceSessionId, delegationPolicyId: asked.delegationPolicyId } : {}),
    } : {}, highEffort(s.meta), undefined, undefined, { hash: digest(payload.text), payload, held }));
    this.runs.deliveries.answerDelivery(q.id, "sent");
    return runId;
  }

  /** Brings the user's answer to the agent that asked: into its running turn, behind it, or as a new turn. */
  private async deliverAnswer(s: BridgeSession, q: Question): Promise<void> {
    const store = this.runs.deliveries, promptId = q.answerPromptId!;
    if (this.runs.find(s.id, promptId)) { store.answerDelivery(q.id, "sent"); return; }
    const payload = answerPayload(q), { text, meta, followUp } = payload;
    const blocks: acp.ContentBlock[] = [{ type: "text", text }];
    const turn = s.turn, agent = this.registry.has(s.meta.agentId) ? this.registry.get(s.meta.agentId) : undefined;
    let logged = false;
    let held = q.answerHold;
    // An answer may go into the delegated turn that asked for it, never into someone else's.
    const open = turn?.runId && !turn.cancelled && turn.dispatched && !turn.autonomous?.thread &&
      (turn.promptId === q.promptId || (!q.delegation && !turn.task && !turn.delegation));
    if (open && q.responseDelivery === "auto" && agent?.running && agent.supportsSteering && s.backendGen === agent.generation) {
      const stops = s.sessionStops;
      followUp.steeringRunId = turn.runId;
      if (!store.answerDelivery(q.id, "attempting", undefined, turn.runId)) throw new Error("Could not record answer delivery; not steering");
      this.logUserMessage(s, blocks, promptId, { ...meta, queued: true, steered: false, insertingInto: turn.promptId });
      this.receipt(s, promptId, "received");
      logged = true;
      let outcome: string;
      try { outcome = await this.steerPrompt(s, agent, turn.runId!, promptId, blocks, turn); }
      catch {
        // Sending it again could make the agent act on it twice.
        this.logUserMessage(s, [{ type: "text", text: "" }], promptId, { queued: false });
        store.answerDelivery(q.id, "uncertain");
        return;
      } finally { s.steering.delete(promptId); }
      if (outcome === "injected") { store.answerDelivery(q.id, "sent"); return; }
      const removed = this.dequeueStates(s).get(promptId)?.cancelled === true;
      if (outcome === "cancelled" || stops !== s.sessionStops || (turn.cancelled && !turn.limitedStop) ||
          removed || q.state === "cancelled" || store.chatStoppedSince(s.id, turn.runId!)) {
        if (!removed) this.appendEvent(s, { type: "dequeued", promptId, cancelled: true });
        store.answerDelivery(q.id, "cancelled");
        return;
      }
      held = turn.limitedStop ? "failed" : store.question(q.id)?.answerHold;
      if (!store.answerDelivery(q.id, "waiting", held)) throw new Error("Could not record steering refusal; not retrying");
    }
    // A dismissed form tells a running agent, but is no reason to start work.
    if (q.state === "cancelled") return;
    if (this.shuttingDown || this.deleting.has(s.id) || this.store.isDeleted(s.id)) return;
    if (q.responseDelivery === "after_turn") held ??= s.queue.find(earlier => earlier.held)?.held;
    let runId: string;
    try {
      runId = this.admitAnswer(s, q, payload, held);
    } catch (error) {
      if (!(error instanceof RuntimeDenied)) throw error;
      store.answerDelivery(q.id, "failed");
      if (logged) this.appendEvent(s, { type: "dequeued", promptId, cancelled: true });
      this.appendEvent(s, { type: "error", message: `回答無法送達 Agent：${error.message}` });
      return;
    }
    if (!logged) {
      this.logUserMessage(s, blocks, promptId, { ...meta, queued: true });
      this.receipt(s, promptId, "received");
    }
    // A refusal can arrive just after the target finished, missing the normal
    // end-of-turn assignment. Its fallback still belongs behind that turn unless
    // an independent replacement has already taken over.
    const after = logged && turn?.runId && !s.turn && this.runs.deliveries.lastTurn(s.id)?.runId === turn.runId
      ? new Set([...(turn.after ?? []), turn.runId]) : undefined;
    this.queueFollowUp(s, { runId, promptId, blocks, followUp, held, after });
    if (held) this.publishHold(s, s.queue.at(-1)!, held);
    this.emitState(s);
    this.startNext(s);
  }

  /** Remove one unsent prompt without interrupting a turn or opening the backend. */
  removePrompt(params: { sessionId?: unknown; promptId?: unknown }): { removed: boolean; reason?: "processing" } {
    const s = this.requireLoaded(params.sessionId);
    const promptId = params.promptId;
    if (typeof promptId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(promptId)) {
      throw acp.RequestError.invalidParams(undefined, "Invalid promptId");
    }
    this.ensureEntries(s);
    const previous = this.dequeueStates(s).get(promptId);
    if (previous?.removed) return { removed: true };
    const dispatched = this.ensureEntries(s).some((entry) => entry.kind === "event" && entry.event.type === "state" && entry.event.turnPromptId === promptId);
    if (s.steering.has(promptId) && !this.registry.get(s.meta.agentId).cancelSteering?.(s.meta.backendId, promptId)) {
      return { removed: false, reason: "processing" };
    }
    if (this.receiptStates(s).get(promptId) === "read" || dispatched || s.turn?.promptId === promptId || (previous && !previous.cancelled)) {
      return { removed: false, reason: "processing" };
    }
    const index = s.queue.findIndex((q) => q.promptId === promptId);
    const queued = index < 0 ? undefined : s.queue.splice(index, 1)[0];
    // The ledger first: it decides what still runs after a crash.
    this.runs.transition(queued?.runId, "cancelled");
    // Persist even an unknown id: a late in-flight request must not resurrect it.
    this.appendEvent(s, { type: "dequeued", promptId, cancelled: true, removed: true });
    queued?.resolve({ stopReason: "cancelled" });
    this.emitState(s);
    if (queued && !s.turn && s.queued) setImmediate(() => this.startNext(s));
    return { removed: true };
  }

  /**
   * Edits a sent prompt: branches the chat just before it (see fork.ts) and sends the
   * new text there. The original chat is kept unless `replace` hides it from Codeaw.
   * Retrying with the same `clientPromptId` returns the branch created the first time.
   * `dryRun` only reports whether the message can be edited (starting the agent if needed).
   */
  async forkFromMessage(params: { sessionId?: unknown; messageId?: unknown; prompt?: unknown; clientPromptId?: unknown; replace?: unknown; dryRun?: unknown }): Promise<Record<string, unknown>> {
    if (typeof params.messageId !== "string" || !params.messageId) throw acp.RequestError.invalidParams(undefined, "messageId is required");
    if (params.dryRun === true) {
      const { plan } = await this.checkFork(this.requireLoaded(params.sessionId), params.messageId);
      return { ok: true, newSession: !plan.messageId };
    }
    const promptId = params.clientPromptId;
    if (typeof promptId !== "string" || !UUID.test(promptId)) throw acp.RequestError.invalidParams(undefined, "Invalid clientPromptId");
    if (!Array.isArray(params.prompt) || params.prompt.length === 0) throw acp.RequestError.invalidParams(undefined, "prompt is required");
    const replace = params.replace === true;
    const running = this.forking.get(promptId);
    if (running) return running;
    const existing = this.findFork(promptId);
    if (existing) return Promise.resolve(this.forkView(existing, replace));
    const s = this.requireLoaded(params.sessionId);
    const operation = this.fork(s, params.messageId, params.prompt as acp.ContentBlock[], promptId, replace).finally(() => this.forking.delete(promptId));
    this.forking.set(promptId, operation);
    return operation;
  }

  private findFork(promptId: string): BridgeSession | undefined {
    const metas = [...[...this.sessions.values()].map((s) => s.meta), ...this.store.listMetas()];
    const meta = metas.find((m) => m.forkedFrom?.promptId === promptId && !this.store.isDeleted(m.id));
    return meta && (this.sessions.get(meta.id) ?? this.fromDisk(meta.id));
  }

  private forkView(fork: BridgeSession, replace: boolean): Record<string, unknown> {
    const source = fork.meta.forkedFrom?.sessionId;
    return { ...this.setupView(fork), sessionId: fork.id, ...(replace ? { replaced: !!source && this.store.isDeleted(source) } : {}) };
  }

  private async checkFork(s: BridgeSession, messageId: string): Promise<{ plan: ForkPlan; agent: AgentBackend }> {
    if (s.meta.connection === "desktop") throw acp.RequestError.invalidRequest(undefined, "Messages in a Codex desktop chat cannot be edited from Codeaw");
    if (this.isBusy(s)) throw acp.RequestError.invalidRequest(undefined, "Chat is busy; stop the turn before editing a message");
    const plan = planFork(this.ensureEntries(s), messageId);
    const agent = this.requireAgent(s.meta.agentId);
    await (agent.ensureForkRuntime?.() ?? agent.ensureStarted());
    if (plan.messageId && !agent.supportsForkAtMessage) {
      throw acp.RequestError.invalidRequest(undefined, `${agent.config.name} cannot branch from an earlier message; only the first message can be edited`);
    }
    return { plan, agent };
  }

  private isBusy(s: BridgeSession): boolean {
    return s.turn !== undefined || s.state !== "idle" || s.pending.size > 0 || s.queued > 0;
  }

  private async fork(s: BridgeSession, messageId: string, prompt: acp.ContentBlock[], promptId: string, replace: boolean): Promise<Record<string, unknown>> {
    this.requireRuntime();
    const { plan, agent } = await this.checkFork(s, messageId);
    const token = this.mcpToken(agent);
    // A fork copies the transcript, desktop instructions included.
    const mcpServers = this.mcpServers(token, plan.messageId ? this.fromClaudeDesktop(s.meta.agentId, s.meta.backendId, s.meta.cwd) : false);
    let resp: any;
    try {
      if (plan.messageId) {
        resp = await agent.request("session/fork", {
          sessionId: s.meta.backendId, cwd: s.meta.cwd, mcpServers,
          _meta: { jetbrains: { air: { fork: { version: 1, messageId: plan.messageId } } } },
        });
      } else {
        resp = await agent.request("session/new", { cwd: s.meta.cwd, mcpServers });
      }
      if (typeof resp?.sessionId !== "string" || !resp.sessionId) throw acp.RequestError.internalError(undefined, "The agent did not return the new session");
    } catch (error) {
      if (token) this.mcp?.revoke(token);
      throw error;
    }
    const fork = this.createSession({
      id: extId(s.meta.agentId, resp.sessionId), agentId: s.meta.agentId, backendId: resp.sessionId, cwd: s.meta.cwd,
      ...(s.meta.projectless ? { projectless: true } : {}),
      ...(s.meta.autoAccept ? { autoAccept: s.meta.autoAccept } : {}),
      origin: "bridge", title: s.meta.title,
      forkedFrom: { sessionId: s.id, messageId, promptId },
    });
    if (token) this.mcp?.bind(token, fork.id);
    const entries = this.ensureEntries(fork);
    for (const entry of plan.entries) {
      const copy = { ...entry, seq: ++fork.meta.lastSeq } as LogEntry;
      entries.push(copy);
      this.store.append(fork.id, copy);
    }
    // A new session is live right away; a fork is resumed like any reopened chat.
    if (!plan.messageId) { fork.backendGen = agent.generation; fork.loadedAt = Date.now(); }
    try {
      this.applySetup(fork, resp);
      this.flushOrphans(fork);
      await this.ensureActive(fork);
      await this.restoreSettings(fork, agent, s.meta);
    } catch (err) {
      log.warn(`could not open branch ${fork.id} of ${s.id}: ${errorMessage(err)}`);
      await this.removeChat(fork.id, fork, { native: true });
      throw err;
    }
    const originRunId = plan.originPromptId ? this.runs.find(s.id, plan.originPromptId)?.runId : undefined;
    const runId = this.recorded(this.runs.create(fork.meta, promptId, "interactive", { originRunId }));
    this.logUserMessage(fork, prompt, promptId, { queued: false, steered: false });
    this.receipt(fork, promptId, "received");
    void this.runTurn(fork, runId, promptId, prompt);
    this.activity(fork);
    if (replace) {
      if (this.isBusy(s)) log.info(`kept ${s.id}: it became busy while its edited branch was created`);
      else await this.removeChat(s.id, s, { native: false });
    }
    return this.forkView(fork, replace);
  }

  /** Restores a reopened chat/branch before allowing its next prompt. */
  private async restoreSettings(fork: BridgeSession, agent: AgentBackend, source: SessionMeta): Promise<void> {
    // Models can change the available effort levels; always restore the model first.
    const options = [...(source.configOptions ?? [])] as any[];
    options.sort((a, b) => configOrder(a) - configOrder(b));
    const confirmed: typeof options = [];
    for (const wanted of options) {
      if (wanted.type !== "select" && wanted.type !== "boolean") continue;
      const current = fork.meta.configOptions?.find((o) => o.id === wanted.id);
      try {
        if (!current || current.type !== wanted.type) throw new Error("Setting is no longer available");
        if (!sameJson(current.currentValue, wanted.currentValue)) {
          await this.applyConfigOption(fork, agent, wanted.id, wanted.currentValue);
        }
        confirmed.push(wanted);
      } catch (error) {
        // Only fall back from a retired model/effort, never a permission mode,
        // transient error or an unconfirmed change.
        if (valueRetired(current, wanted.currentValue, error)) {
          this.retiredSettingNotice(fork, wanted, current);
          continue;
        }
        throw acp.RequestError.invalidRequest(undefined, `Could not restore ${wanted.id}; no message was sent. Choose the setting again before retrying`);
      }
    }
    for (const wanted of confirmed) {
      const current = fork.meta.configOptions?.find((o) => o.id === wanted.id);
      if (!current || !sameJson(current.currentValue, wanted.currentValue)) {
        throw acp.RequestError.invalidRequest(undefined, `Could not restore ${wanted.id}; no message was sent`);
      }
    }
    const mode = source.modes?.currentModeId;
    if (!mode || !fork.meta.modes || fork.meta.modes.currentModeId === mode || modeOf(fork.meta) === mode) return;
    try {
      await agent.request("session/set_mode", { sessionId: fork.meta.backendId, modeId: mode });
      this.applySetup(fork, { modes: { ...fork.meta.modes, currentModeId: mode } });
    } catch (err) {
      throw acp.RequestError.invalidRequest(undefined, "Could not restore mode; no message was sent. Choose the mode again before retrying");
    }
  }

  /** One advisory line when a saved setting no longer exists, instead of a blocked chat. */
  private retiredSettingNotice(fork: BridgeSession, wanted: any, current: any): void {
    const label = optionName(current ?? wanted, wanted.id);
    const wantedLabel = selectValues(wanted).find((o) => sameJson(o.value, wanted.currentValue))?.name ?? String(wanted.currentValue);
    const kept = selectValues(current).find((o) => sameJson(o.value, current?.currentValue))?.name ?? (current?.currentValue !== undefined ? String(current.currentValue) : undefined);
    this.appendNotice(fork, "warning",
      current ? `${label} "${wantedLabel}" is no longer available.` : `${label} is no longer available.`,
      kept ? `Using ${kept} instead. Change it from the composer when you are ready.` : "Using the agent's current setting instead.");
  }

  private appendNotice(s: BridgeSession, severity: "info" | "warning", title: string, description?: string): void {
    const update: any = { sessionUpdate: "notice", severity, title, ...(description ? { description } : {}) };
    const seen = this.noticeKeys(s);
    const key = noticeKey(update);
    if (seen.has(key)) return;
    seen.add(key);
    this.append(s, { kind: "update", update });
  }

  /** Prompts may reuse an image already in the log (e.g. an edited message) by its blob URI. */
  private withImageData(blocks: acp.ContentBlock[]): acp.ContentBlock[] {
    return blocks.map((block: any) => {
      if (block?.type !== "image" || block.data || typeof block.uri !== "string" || !block.uri.startsWith("codeaw-blob:")) return block;
      const blob = this.store.blob(block.uri.slice("codeaw-blob:".length));
      if (!blob) throw acp.RequestError.invalidParams(undefined, "An attached image is no longer stored on this PC; attach it again");
      const { uri: _uri, ...rest } = block;
      return { ...rest, mimeType: block.mimeType ?? blob.mimeType, data: fs.readFileSync(blob.file).toString("base64") };
    });
  }

  /** A user stop that arrives just after the turn ended also means the follow-up that took its place. */
  async cancelRun(params: Record<string, unknown>, origin: boolean | "timeout" = false): Promise<{ runId: string; state?: string }> {
    const byUser = origin === true;
    const { sessionId, runId } = params;
    const run = typeof runId === "string" && this.runs.get(runId);
    if (!run || run.sessionId !== sessionId || run.kind === "observed") throw acp.RequestError.invalidRequest(undefined, "Not a managed run in this session");
    const current = this.sessions.get(run.sessionId) ?? this.fromDisk(run.sessionId);
    const next = current?.turn;
    // A fallback following an independent replacement still belongs to the old
    // target, but stopping it is no longer a stop of the entire conversation.
    const targeted = next?.fallbackOf === run.runId && !next.after?.has(run.runId);
    const follower = byUser && run.endedAt && (targeted || next?.after?.has(run.runId)) ? next?.runId : undefined;
    const attempts = byUser && run.endedAt && current
      ? [...current.steering.values()].filter((t): t is Turn => t?.runId === run.runId) : [];
    // An independent replacement turn must not be cancelled, but neither can a
    // refused insertion from the stopped turn start again when it eventually returns.
    for (const target of attempts) { target.cancelled = true; target.limitedStop = undefined; }
    let late: StopPlan | undefined;
    if (byUser && run.endedAt && current && !follower) {
      const fallback = (q: QueuedPrompt) => !q.released && q.followUp?.steeringRunId === run.runId;
      // Record even an empty stop: a delayed after-turn request may still arrive.
      if (!next && (current.queue.some(q => q.after?.has(run.runId)) ||
          (current.queue.every(fallback) && this.runs.deliveries.lastTurn(current.id)?.runId === run.runId))) {
        late = {};
      } else {
        // A refused answer to A can be queued behind independent B. Withdraw
        // just that input, never B or unrelated deliveries queued behind B.
        const only = new Set(current.queue.filter(fallback).map(q => q.runId));
        if (only.size) late = { only };
      }
    }
    const parent = !byUser && run.parentRunId ? this.runs.get(run.parentRunId)?.sessionId : undefined;
    // No provider calls, nested transactions or log writes in this selector. Commit
    // the root budget, all affected sessions and their questions before the first await.
    const tree = this.runs.cancelTree(run.runId, {
      successor: follower,
      select: item => {
        if (origin === "timeout") return;
        if (item.runId === run.runId && late) return late;
        if (targeted && item.runId === follower) return { scope: { runId: item.runId } };
        const active = this.sessions.get(item.sessionId)?.turn;
        const pausedRun = !active && item.state === "paused" ? item.runId : undefined;
        if (!pausedRun && active?.runId !== item.runId) return;
        const child = item.runId !== run.runId && item.runId !== follower;
        if (item.kind !== "delegated" || (byUser && !child)) return { pausedRun };
        // Cancelling a parent never means stopping the entire chat of its worker.
        const source = child ? run.sessionId : active?.delegation?.source ?? item.peerSourceSessionId ?? parent;
        if (source) return { pausedRun, scope: { source, runId: item.runId } };
      },
    });
    if (!tree) {
      if (current && next && (next.runId === run.runId || follower)) await this.stopTurn(current, next, origin === "timeout" ? "timeout" : "user");
      throw acp.RequestError.internalError(undefined, "Stop could not be recorded; queued work and questions may still be pending");
    }
    await Promise.all(tree.map(async item => {
      const s = this.sessions.get(item.sessionId) ?? this.fromDisk(item.sessionId);
      if (!s) return;
      if (item.stopped) this.publishStop(s, item.stopped);
      if (s.turn?.runId === item.runId) {
        const stop = origin === "timeout" ? "timeout" : !item.scope ? "user" : item.scope.source ? "delegator" : "targeted";
        return this.stopTurn(s, s.turn, stop);
      }
      const queued = s.queue.find(q => q.runId === item.runId);
      if (queued) this.removePrompt({ sessionId: s.id, promptId: queued.promptId });
      if (item.state === "paused" && s.meta.quotaBlocked?.promptId === item.promptId) {
        s.meta.quotaBlocked = undefined;
        this.saveMeta(s, true);
      }
      if (item.stopped) {
        this.emitState(s);
        if (!s.turn && s.queued) setImmediate(() => this.startNext(s));
      }
    }));
    const stopped = follower ?? run.runId;
    return { runId: stopped, state: this.runs.get(stopped)?.state };
  }

  async cancel(_c: ClientHandle, params: acp.CancelNotification): Promise<void> {
    const s = this.sessions.get(params.sessionId) ?? this.fromDisk(params.sessionId);
    if (!s) return;
    s.sessionStops++;
    this.syncThread(s); // Codex may have begun a turn a moment ago.
    // Remove ordinary promises from the runnable queue now, but commit the chat
    // stop before their individual receipts. A crash cannot preserve a later answer.
    const ordinary = s.queue.filter(q => !q.followUp);
    s.queue = s.queue.filter(q => q.followUp);
    let stopping: Promise<unknown> | undefined;
    if (!s.turn && s.meta.quotaBlocked) {
      const paused = this.runs.find(s.id, s.meta.quotaBlocked.promptId);
      if (paused?.state === "paused") stopping = this.cancelRun({ sessionId: s.id, runId: paused.runId }, true);
      else {
        this.supersedeQuota(s);
        this.saveMeta(s, true);
      }
    }
    stopping ??= s.turn?.runId && !s.turn.autonomous && this.runs.available
      ? this.cancelRun({ sessionId: s.id, runId: s.turn.runId }, true)
      : this.stopTurn(s, s.turn);
    for (const q of ordinary) {
      this.runs.transition(q.runId, "cancelled");
      this.appendEvent(s, { type: "dequeued", promptId: q.promptId, cancelled: true });
      q.resolve({ stopReason: "cancelled" });
    }
    await stopping;
  }

  private async stopTurn(s: BridgeSession, turn?: Turn, planned?: "user" | LimitedStop): Promise<void> {
    const limitedStop = planned === "user" ? undefined : planned;
    if (turn) { turn.cancelled = true; turn.limitedStop = limitedStop; }
    let failure: unknown;
    if (!planned) {
      // No managed run: an explicit session stop still gets its own durable fence.
      const stopped = this.runs.stop(s.id);
      if (!stopped) failure = acp.RequestError.internalError(undefined, "Stop could not be recorded; queued work and questions may still be pending");
      else this.publishStop(s, stopped);
    }
    this.runs.transition(turn?.runId ?? s.observedDesktopRun, "cancelling", limitedStop);
    for (const pr of [...s.pending.values()]) if (!turn || pr.turn === turn) this.permissions.settle(s, pr, pr.cancelValue, undefined);
    this.emitState(s);
    // Still stop the live provider if storage failed, but never acknowledge a durable stop.
    await this.stopBackend(s, turn);
    if (failure) throw failure;
  }

  private async stopBackend(s: BridgeSession, turn?: Turn): Promise<void> {
    const own = turn?.autonomous;
    if (turn && own?.thread && s.meta.connection !== "desktop") {
      own.stopping ??= this.stopThread(s, turn).catch((error) => log.warn(`could not stop ${s.id}: ${errorMessage(error)}`))
        .finally(() => { own.stopping = undefined; });
      return;
    }
    if ((!turn || turn.autonomous || turn.dispatched) && (s.turn || (s.desktop?.connected && s.desktop.state !== "idle")) && this.registry.has(s.meta.agentId)) {
      const agent = this.requireAgent(s.meta.agentId);
      if (s.meta.connection === "desktop" || s.backendGen === agent.generation) {
        try { await agent.notify("session/cancel", { sessionId: s.meta.backendId }); }
        catch (error) {
          if (s.meta.connection !== "desktop") throw error;
          this.appendEvent(s, { type: "error", message: errorMessage(error) });
        }
      }
    }
    if (turn?.autonomous && s.turn === turn) {
      this.finishAutonomousTurn(s, "cancelled");
      this.startNext(s);
    }
  }

  /**
   * Stops a turn Codex began by itself; the thread's status then ends it here. codex-acp forgets such
   * a turn when a command like `/goal resume` returns during it, and ignores `session/cancel` from then
   * on. A blank prompt joins the turn again and leaves nothing in the chat, so that cancelling works.
   */
  private async stopThread(s: BridgeSession, turn: Turn): Promise<void> {
    const agent = this.requireAgent(s.meta.agentId);
    const sessionId = s.meta.backendId;
    const ended = () => Promise.race([turn.done.then(() => true, () => true), delay(THREAD_STOP_MS, false, { ref: false })]);
    await agent.notify("session/cancel", { sessionId });
    if (await ended()) return;
    void agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: " " }] }).catch(() => undefined);
    await delay(0); // The prompt has to reach the agent before the cancel.
    await agent.notify("session/cancel", { sessionId });
    if (await ended()) return;
    turn.cancelled = false;
    this.appendEvent(s, { type: "error", message: "Codex did not stop this turn. Try again" });
  }

  private async applyConfigOption(s: BridgeSession, agent: AgentBackend, configId: string, value: unknown): Promise<any> {
    const r = await agent.request<any>("session/set_config_option", {
      sessionId: s.meta.backendId,
      configId,
      value,
      ...(typeof value === "boolean" ? { type: "boolean" } : {}),
    });
    this.applySetup(s, r);
    this.contacted(s);
    return r;
  }

  async setConfigOption(_c: ClientHandle, params: acp.SetSessionConfigOptionRequest): Promise<acp.SetSessionConfigOptionResponse> {
    const s = this.requireLoaded(params.sessionId);
    if (s.turn?.delegation || s.turn?.task) throw acp.RequestError.invalidRequest(undefined, "Cannot change a delegated worker's settings mid-run");
    const agent = await this.ensureActive(s, false, { configId: params.configId, value: (params as any).value });
    const r = await this.applyConfigOption(s, agent, params.configId, (params as any).value);
    this.saveMeta(s, true);
    saveCodexDefaults(agent, params.configId, s.meta.configOptions ?? []);
    return { ...r, configOptions: s.meta.configOptions ?? r.configOptions };
  }

  async setMode(_c: ClientHandle, params: acp.SetSessionModeRequest): Promise<acp.SetSessionModeResponse> {
    const s = this.requireLoaded(params.sessionId);
    const agent = await this.ensureActive(s, false, { configId: "mode", value: params.modeId });
    const r = await agent.request<any>("session/set_mode", { sessionId: s.meta.backendId, modeId: params.modeId });
    if (s.meta.modes) this.applySetup(s, { modes: { ...s.meta.modes, currentModeId: params.modeId } });
    else this.append(s, { kind: "update", update: { sessionUpdate: "current_mode_update", currentModeId: params.modeId } });
    this.saveMeta(s, true);
    saveCodexDefaults(agent, "mode", s.meta.configOptions ?? [], params.modeId);
    return r ?? {};
  }

  async closeSession(c: ClientHandle, params: acp.CloseSessionRequest): Promise<acp.CloseSessionResponse> {
    const s = this.requireLoaded(params.sessionId);
    if (s.meta.connection !== "desktop") {
      // Merely closing an idle backend is not an explicit stop of the chat.
      if (s.turn || s.threadStatus === "active" || s.activating || s.pending.size || s.queue.length || s.steering.size ||
          s.meta.quotaBlocked || this.questions.count(s.id)) await this.cancel(c, { sessionId: s.id });
      // Closing the chat would not end a turn Codex began by itself; it would go on unseen.
      const own = s.turn?.autonomous;
      await own?.stopping;
      if (own?.thread && s.turn?.autonomous === own) throw acp.RequestError.invalidRequest(undefined, "Codex is still working in this chat; stop it before closing the chat");
    } else {
      for (const queued of s.queue.splice(0)) {
        this.runs.transition(queued.runId, "cancelled");
        this.appendEvent(s, { type: "dequeued", promptId: queued.promptId, cancelled: true });
        queued.resolve({ stopReason: "cancelled" });
      }
    }
    await this.releaseBackend(s);
    return {};
  }

  private async releaseBackend(s: BridgeSession): Promise<void> {
    if (!this.registry.has(s.meta.agentId)) return;
    const agent = this.requireAgent(s.meta.agentId);
    if ((s.meta.connection !== "desktop" && s.backendGen !== agent.generation) || !agent.capabilities?.sessionCapabilities?.close) return;
    // Closing counts as contact with the chat, which must not pass for having read what another
    // app wrote while this process held it.
    this.noteUnread(s, true);
    try {
      await agent.request("session/close", { sessionId: s.meta.backendId });
    } catch (err) {
      log.debug(`close ${s.id}: ${errorMessage(err)}`);
    }
    this.contacted(s, true); // A write might have arrived while session/close was in flight.
    s.backendGen = 0;
    s.threadStatus = undefined;
    this.finishAutonomousTurn(s, "cancelled");
  }

  async deleteSession(_c: ClientHandle, params: acp.DeleteSessionRequest): Promise<acp.DeleteSessionResponse> {
    const id = params.sessionId;
    const { backendId } = parseExtId(id);
    if (!backendId) throw acp.RequestError.invalidParams(undefined, "sessionId is required");
    if (this.store.isDeleted(id)) return {};
    if (this.deleting.has(id)) throw acp.RequestError.invalidRequest(undefined, "Chat deletion is already in progress");
    let s = this.sessions.get(id) ?? this.fromDisk(id);
    if (!s && this.nativeInfo.has(id)) s = await this.sessionForAttach(id);
    if (!s) throw acp.RequestError.invalidParams(undefined, "Unknown session; list or load it before deletion");
    if (s?.meta.connection === "desktop") await this.ensureActive(s);
    if (this.store.isDeleted(id)) return {};
    if (this.deleting.has(id)) throw acp.RequestError.invalidRequest(undefined, "Chat deletion is already in progress");
    if (s && (s.turn || s.state !== "idle" || s.pending.size || s.queued || s.mcpSettingInProgress || s.steering.size || s.catchingUp || s.activating || this.rebuilding.has(id))) {
      throw acp.RequestError.invalidRequest(undefined, "Chat is busy; stop the turn before deleting it");
    }
    await this.removeChat(id, s, { native: true });
    return {};
  }

  /**
   * Removes a chat from Codeaw and leaves a deletion marker. `native: false` keeps the
   * agent's own history (a chat replaced by an edited branch).
   */
  private async removeChat(id: string, s: BridgeSession | undefined, opts: { native: boolean }): Promise<void> {
    const { agentId, backendId } = parseExtId(id);
    this.deleting.add(id);
    try {
      if (s) await this.releaseBackend(s);
      // Desktop close only detaches our follower; the desktop conversation is retained.
      if (opts.native && s?.meta.connection !== "desktop") {
        try {
          const agent = this.requireAgent(agentId);
          await agent.ensureStarted();
          if (agent.capabilities?.sessionCapabilities?.delete) await agent.request("session/delete", { sessionId: backendId });
        } catch (err) {
          log.debug(`native delete ${id}: ${errorMessage(err)}`);
        }
      }
      if (s) {
        for (const timer of [s.metaTimer, s.workTimer, s.threadTimer, s.idleTimer, s.startTimer]) clearTimeout(timer);
        for (const sub of s.subscribers) this.clients.attachedTo.get(sub)?.delete(s);
      }
      // Nothing it sent ahead to other chats runs without it.
      for (const other of this.sessions.values()) {
        for (const q of [...other.queue]) if (q.followUp?.kind === "message" && q.followUp.source === id) this.removePrompt({ sessionId: other.id, promptId: q.promptId });
      }
      for (const q of s?.queue.splice(0) ?? []) q.resolve({ stopReason: "cancelled" });
      this.questions.forget(id);
      this.deferredFollowUps.delete(id);
      this.store.delete(id);
      this.runs.forget(id);
      this.sessions.delete(id);
      this.nativeInfo.delete(id);
      this.orphans.delete(id);
      this.mcp?.revoke(id);
      this.memory?.forgetSession(id);
      this.indexShares(id, undefined);
      for (const client of this.clients) void client.notify("_codeaw/activity", { sessionId: id, agentId, deleted: true });
    } finally {
      this.deleting.delete(id);
    }
  }

  async reimport(sessionId: string): Promise<{ epoch: string }> {
    const s = this.requireLoaded(sessionId);
    if (s.turn || s.pending.size || s.steering.size) throw acp.RequestError.invalidRequest(undefined, "Session is busy; try again when it is idle");
    if (s.meta.connection === "desktop") {
      // The desktop app's next snapshot replaces the history (see onHistoryReset).
      s.stale = true;
      const subscribers = [...s.subscribers];
      const fresh = await this.sessionForAttach(sessionId, s.meta.cwd);
      for (const c of subscribers) await this.attach(c, fresh, { mode: "full" });
      return { epoch: fresh.meta.epoch };
    }
    if (this.otherTurnRunning(s)) {
      throw acp.RequestError.invalidRequest(undefined, "Another app is in the middle of a turn in this chat. Reload it once that turn ends.");
    }
    const fresh = await this.rebuild(s);
    return { epoch: fresh.meta.epoch };
  }

  /** Every cwd the bridge knows about; the file browser may read below these. */
  knownCwds(): string[] {
    const set = new Set<string>();
    for (const s of this.sessions.values()) set.add(s.meta.cwd);
    for (const info of this.nativeInfo.values()) if (info.cwd) set.add(info.cwd);
    return [...set];
  }

  /** The current record of an open chat, newer than what is on disk. */
  liveMeta(id: string): SessionMeta | undefined { return this.sessions.get(id)?.meta; }

  sessionCwd(id: string): string | undefined {
    return (this.sessions.get(id) ?? this.fromDisk(id))?.meta.cwd;
  }

  // ───────────────────────────── push & housekeeping ─────────────────────────────

  private push(s: BridgeSession, kind: PushKind, detail: string | undefined, stillRelevant: () => boolean): void {
    this.desktopNotice?.(s.id, kind, stillRelevant);
    if (!this.notifier?.enabled) return;
    const agentName = this.registry.has(s.meta.agentId) ? this.requireAgent(s.meta.agentId).config.name : s.meta.agentId;
    this.notifier.schedule({ kind, sessionId: s.id, agentName, sessionTitle: s.meta.title, detail, stillRelevant });
  }

  async sweep(now = Date.now()): Promise<void> {
    this.questions.sweep(now);
    for (const [id, list] of this.orphans) {
      const kept = list.filter((o) => now - o.at < ORPHAN_TTL_MS);
      if (kept.length) this.orphans.set(id, kept);
      else this.orphans.delete(id);
    }
    for (const id of [...this.handBackOwed]) {
      const s = this.sessions.get(id);
      if (!s) this.handBackOwed.delete(id);
      else if (!s.turn) await this.handBack(s);
    }
    // Chats no device has open are not followed; the desktop app may have opened one of them.
    for (const s of [...this.sessions.values()]) await this.yieldToDesktop(s);
    for (const s of this.sessions.values()) {
      const idle = !s.turn && !s.activating && !s.steering.size && s.pending.size === 0 && s.subscribers.size === 0 && s.queued === 0;
      if (!idle || now - s.lastActivity < this.opts.idleSessionCloseMs) continue;
      // Closing the session would end the background run with it.
      if (this.registry.has(s.meta.agentId) && this.requireAgent(s.meta.agentId).hasBackgroundWork?.(s.meta.backendId)) continue;
      if (s.backendGen) await this.releaseBackend(s);
      s.entries = undefined; // reloaded from disk on next attach
    }
    for (const agent of this.registry.all()) {
      // A reconnect can start a slow onefile executable during this sweep.
      if (agent.describe().status !== "ready" || agent.inflight > 0) continue;
      const live = [...this.sessions.values()].some((s) => s.meta.agentId === agent.id && s.backendGen === agent.generation);
      if (!live && now - agent.lastUsed > this.opts.idleAgentStopMs) await agent.stop("idle");
    }
  }
}
