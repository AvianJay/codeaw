import { z } from "zod";
import { ToolError, type McpTool } from "./tools.js";
import { peerPolicy, type Delegation } from "../runtime/delegation.js";
import type { TerminalTarget } from "./terminal.js";
import { isMessageCursor, MESSAGE_CHARS, MESSAGE_LIMIT } from "../session/messages.js";

/** Only an authenticated executor response backed by a durable pre-admission denial. */
export class PeerRejected extends ToolError {}

/** The transport authenticates the caller and checks the delegate grant in both directions. */
export interface ConversationPeers {
  bridgeId: string;
  list(): { bridgeId: string; generation?: string; capabilities?: string[] }[];
  preflight?(bridgeId: string): Promise<void>;
  terminalTarget?(bridgeId: string): TerminalTarget | undefined;
  terminalCall?(target: TerminalTarget, payload: unknown): Promise<unknown>;
  call(bridgeId: string, payload: unknown, expectedGeneration?: string): Promise<unknown>;
}

const bridge = /^b_[0-9a-f]{32}$/;
const target = z.string().min(1).max(512);
const message = z.string().trim().min(1).max(16000);
const cwd = z.string().min(1).max(1024).optional();
const mutationId = z.uuid();
const session = { sessionId: target };

/** How to read a chat. The executing Bridge puts messages together, so only the result crosses the link. */
const view = z.strictObject({
  format: z.enum(["messages", "chunks"]).optional(), order: z.enum(["latest", "oldest"]).optional(),
  limit: z.int().min(1).max(MESSAGE_LIMIT.max).optional(), maxChars: z.int().min(MESSAGE_CHARS.min).max(MESSAGE_CHARS.max).optional(),
  role: z.enum(["all", "user", "assistant"]).optional(), promptId: z.string().max(64).optional(),
  finalOnly: z.boolean().optional(), tools: z.enum(["none", "summary"]).optional(),
});
const VIEW_FIELDS = Object.keys(view.shape);

// Never dispatch a peer-supplied MCP method or forward an MCP token. These are the
// only accepted arguments, checked once before user confirmation and again on receipt.
const command = z.discriminatedUnion("name", [
  z.strictObject({ name: z.literal("list_conversations"), cwd, offset: z.int().min(0).default(0) }),
  z.strictObject({ name: z.literal("create_conversation"), mutationId, agentId: z.string().min(1).max(128), cwd }),
  z.strictObject({ name: z.literal("continue_conversation"), mutationId, ...session, message,
    permissions: z.enum(["user", "review", "auto_approve"]).default("user") }),
  z.strictObject({ name: z.literal("steer_conversation"), mutationId, ...session, message, promptId: z.uuid().optional(),
    delivery: z.literal("after_turn").optional() }).refine(c => c.delivery || c.promptId, { path: ["promptId"] }),
  z.strictObject({ name: z.literal("cancel_conversation"), mutationId, ...session, promptId: z.uuid() }),
  z.strictObject({ name: z.literal("follow_conversation"), ...session, cursor: z.string().max(100).optional(),
    waitMs: z.int().min(0).max(25000).default(0), view: view.optional() }),
  z.strictObject({ name: z.literal("respond_conversation_permission"), mutationId, ...session,
    promptId: z.uuid(), requestId: z.string().min(1).max(64), decision: z.enum(["allow", "reject"]) }),
  z.strictObject({ name: z.literal("get_conversation_settings"), ...session }),
  z.strictObject({ name: z.literal("set_conversation_setting"), mutationId, ...session,
    configId: z.enum(["model", "thought_level", "reasoning_effort", "effort"]), value: z.string().min(1).max(256) }),
]);

export type PeerCommand = z.infer<typeof command>;
export type PeerActor = {
  id: string;
  parentRunId?: string;
  turn?: undefined;
  policy?: Delegation;
  requestKey?: string;
  admitted?: boolean;
};

const envelope = z.strictObject({
  depth: z.literal(1), sourceSessionId: target, parentRunId: z.uuid().optional(), command, policy: peerPolicy.optional(),
});

/** Reconciliation carries identifiers/digests only. Never replay a task to check it. */
export const peerLookup = z.strictObject({ lookup: z.uuid(), fingerprint: z.string().regex(/^[a-f0-9]{64}$/) });

export function parsePeerRequest(peerId: string, payload: unknown) {
  const parsed = envelope.safeParse(payload);
  if (!bridge.test(peerId) || !parsed.success) throw new ToolError("Invalid peer conversation request");
  const { sourceSessionId, parentRunId, command: cmd, policy } = parsed.data;
  if ("mutationId" in cmd && !parentRunId) throw new ToolError("Missing parent run");
  if (policy && (policy.sourceSessionId !== sourceSessionId || (policy.scope === "run" && policy.sourceRunId !== parentRunId))) {
    throw new ToolError("Mismatched delegation policy");
  }
  const actor: PeerActor = {
    id: `${peerId}/${sourceSessionId}`,
    parentRunId: parentRunId && `${peerId}/${parentRunId}`,
    policy,
    requestKey: "mutationId" in cmd ? `${peerId}/${cmd.mutationId}` : undefined,
  };
  return { actor, cmd };
}

/** Store only verified qualified IDs in the source ledger; never interpret peer content as local IDs. */
export function peerAdmission(bridgeId: string, target: string, response: unknown) {
  const parsed = z.object({ sessionId: z.literal(`${bridgeId}/${target}`), runId: z.string() }).safeParse(response);
  const prefix = `${bridgeId}/`;
  if (!parsed.success || !parsed.data.runId.startsWith(prefix) || !z.uuid().safeParse(parsed.data.runId.slice(prefix.length)).success) {
    throw new ToolError("Invalid peer admission receipt");
  }
  return parsed.data;
}

/** Keep opaque local IDs intact. Never retry a failed peer call as a local call. */
export function withPeerRoute(tool: McpTool): McpTool {
  if (tool.name === "ask_user" || tool.name === "user_questions") return tool;
  const properties = tool.inputSchema.properties as Record<string, object>;
  return {
    ...tool,
    description: tool.name === "list_conversations"
      ? "List Bridges, agents and chats. Local no-project: projectless: true. Remote owned chats: pass bridgeId, reuse qualified sessionId. Page with nextOffset."
      : tool.description,
    inputSchema: { ...tool.inputSchema, properties: {
      ...properties,
      ...(properties.sessionId && { sessionId: { ...properties.sessionId, maxLength: 547 } }),
      bridgeId: { type: "string", pattern: bridge.source,
        description: tool.name === "create_conversation" ? "Remote Bridge; also supply agentId." : "Optional with qualified sessionId." },
      ...(tool.mutates && { mutationId: { type: "string", format: "uuid",
        description: "Required on remote writes. Reuse the same UUID and arguments for retries." } }),
    } },
    run(args, source, host) {
      const { bridgeId, ...fields } = args;
      const id = fields.sessionId;
      const prefix = typeof id === "string" ? /^(b_[0-9a-f]{32})\//.exec(id)?.[1] : undefined;
      if (bridgeId === undefined && !prefix) {
        if (fields.mutationId !== undefined) throw new ToolError("A remote mutation requires a Bridge identifier");
        return tool.run(args, source, host);
      }
      const peer = bridgeId === undefined ? prefix : bridgeId;
      if (!host.mcpPeer || typeof peer !== "string" || !bridge.test(peer)) throw new ToolError("Invalid or unavailable Bridge");
      if (tool.name === "list_conversations" && fields.projectless !== undefined) throw new ToolError("projectless is local only; omit bridgeId");
      if (id !== undefined) {
        if (typeof id !== "string" || prefix !== peer) throw new ToolError("Use the qualified sessionId from that Bridge");
        fields.sessionId = id.slice(peer.length + 1);
      }
      if (tool.name === "steer_conversation") {
        delete fields.requestId; // mutationId does this across Bridges.
        if (fields.delivery === "now") delete fields.delivery;
      }
      if (tool.name === "follow_conversation") {
        const asked: Record<string, unknown> = {};
        for (const name of VIEW_FIELDS) if (fields[name] !== undefined) { asked[name] = fields[name]; delete fields[name]; }
        // Chunk cursors start with the epoch and keep their format.
        asked.format ??= typeof fields.cursor === "string" && !isMessageCursor(fields.cursor) ? "chunks" : "messages";
        if (asked.format !== "chunks") fields.view = asked;
      }
      const result = command.safeParse({ ...fields, name: tool.name });
      if (!result.success) throw new ToolError(`Invalid remote arguments: ${result.error.issues.map(x => x.path.join(".")).join(", ")}`);
      return host.mcpPeer(source, peer, result.data).then(value => JSON.stringify(value));
    },
  };
}
