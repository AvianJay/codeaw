import path from "node:path";
import { z } from "zod";
import type { PeerCommand } from "../mcp/peers.js";
import type { SessionMeta } from "../session/types.js";
import { samePath } from "../util/paths.js";
import { RuntimeDenied } from "./budget.js";
import type { Database } from "./sqlite.js";

const name = z.string().trim().min(1).max(256).regex(/^[^*\x00-\x1f]+$/);
const workspace = z.string().min(1).max(1024).refine(s => s === "@projectless" ||
  (!/[\x00-\x1f*]/.test(s) && (path.posix.isAbsolute(s) || path.win32.isAbsolute(s))));
const operation = z.enum(["list_conversations", "create_conversation", "continue_conversation",
  "follow_conversation", "get_conversation_settings", "set_conversation_setting", "cancel_conversation",
  "steer_conversation", "respond_conversation_permission"]);
const permission = z.enum(["user", "review", "auto_approve"]);
const fields = {
  sourceSessionId: z.string().min(1).max(512), sourceRunId: z.uuid().optional(),
  bridgeId: z.string().regex(/^b_[0-9a-f]{32}$/),
  scope: z.enum(["once", "run", "persistent"]),
  agents: z.array(name).min(1).max(32), models: z.array(name).min(1).max(64),
  reasoning: z.array(name).min(1).max(32), workspaces: z.array(workspace).min(1).max(32),
  operations: z.array(operation).min(1).max(9), permissions: z.array(permission).min(1).max(3),
  maxTasks: z.int().min(1).max(10000), maxConcurrency: z.int().min(1).max(32),
  maxMinutes: z.int().min(1).max(1440), expiresAt: z.int().positive().optional(),
};
export const policyInput = z.strictObject(fields);
export const peerPolicy = z.strictObject({ ...fields, id: z.uuid(), createdAt: z.int() });
export type Delegation = z.infer<typeof peerPolicy>;

/** These are delegation constraints, never agent sandbox or tool permission overrides. */
export function authorizeCommand(policy: Delegation, cmd: PeerCommand) {
  if (policy.expiresAt !== undefined && policy.expiresAt <= Date.now()) throw new RuntimeDenied("Delegation policy expired");
  // Sending a message ahead starts a turn of its own, which is what continuing a conversation does.
  const ahead = cmd.name === "steer_conversation" && cmd.delivery === "after_turn";
  if (!policy.operations.includes(ahead ? "continue_conversation" : cmd.name)) throw new RuntimeDenied("Operation outside delegation policy");
  if (cmd.name === "create_conversation" && !policy.agents.includes(cmd.agentId)) throw new RuntimeDenied("Agent outside delegation policy");
  if (ahead && !policy.permissions.includes("user")) throw new RuntimeDenied("Permission mode outside delegation policy");
  if (cmd.name === "continue_conversation" && !policy.permissions.includes(cmd.permissions)) {
    throw new RuntimeDenied("Permission mode outside delegation policy");
  }
  if (cmd.name === "set_conversation_setting" && !(cmd.configId === "model" ? policy.models : policy.reasoning).includes(cmd.value)) {
    throw new RuntimeDenied("Model or reasoning outside delegation policy");
  }
}

/** Compare canonical executor paths against literal grants. Resolving the grant itself
 * through a symlink would let a later retarget silently expand the approved workspace. */
export function allowedWorkspace(policy: Delegation, cwd?: string) {
  return policy.workspaces.some(dir => dir === "@projectless" ? !cwd : cwd && path.isAbsolute(dir) && samePath(dir, cwd));
}

export function authorizeTarget(policy: Delegation, meta: SessionMeta, execution: boolean) {
  if (policy.expiresAt !== undefined && policy.expiresAt <= Date.now()) throw new RuntimeDenied("Delegation policy expired");
  if (!policy.agents.includes(meta.agentId) || !allowedWorkspace(policy, meta.projectless ? undefined : meta.cwd)) {
    throw new RuntimeDenied("Target outside delegation policy");
  }
  if (!execution) return; // Empty chats may need to be configured before a first dispatch.
  const options = meta.configOptions ?? [];
  const permitted = (matches: typeof options, values: string[]) => matches.length
    ? matches.every(o => typeof o.currentValue === "string" && values.includes(o.currentValue))
    : values.includes("@default");
  if (!permitted(options.filter(o => o.id === "model" || o.category === "model"), policy.models) ||
      !permitted(options.filter(o => /^(reasoning_effort|thought_level|effort)$/.test(o.id) || o.category === "thought_level"), policy.reasoning)) {
    throw new RuntimeDenied("Current model or reasoning outside delegation policy");
  }
}

export interface DelegationEvent {
  event: string;
  policyId?: string;
  deviceId?: string;
  sourceSessionId?: string;
  bridgeId?: string;
  operation?: string;
  mutationId?: string;
  parentRunId?: string;
}

export function audit(db: Database, event: DelegationEvent) {
  db.prepare("INSERT INTO delegation_events(entry) VALUES (?)").run(JSON.stringify({ at: Date.now(), ...event }));
}

const decode = (row: Record<string, unknown>) => peerPolicy.parse(JSON.parse(String(row.policy)));

/** One concurrent slot per serialized destination; admissions of unknown outcome cannot share a slot. */
export const PEER_SLOT = "COALESCE('session:' || c.session, 'request:' || c.id)";

/** Stored only on the initiating Bridge under the runtime's exclusive writer.
 * No provider, network or user interactions inside these transactions. */
export class Delegations {
  constructor(private readonly atomic: <T>(fn: (db: Database) => T) => T | undefined) {}

  history() {
    return this.atomic(db => ({
      policies: db.prepare(`SELECT p.policy,
        (SELECT COUNT(*) FROM peer_children c WHERE c.policy=p.id AND c.status!='rejected') AS used,
        (SELECT COUNT(DISTINCT ${PEER_SLOT}) FROM peer_children c WHERE c.policy=p.id AND c.status IN ('uncertain','admitted')) AS active
        FROM delegation_policies p WHERE p.revoked=0 ORDER BY p.rowid DESC`).all()
        .map(row => ({ ...decode(row), active: Number(row.active), used: Number(row.used) })),
      audit: db.prepare("SELECT entry FROM delegation_events ORDER BY rowid DESC LIMIT 200").all()
        .map(row => JSON.parse(String(row.entry)) as DelegationEvent & { at: number }),
    }));
  }

  grant(policy: Delegation, generation: string, deviceId: string) {
    return this.atomic(db => {
      const { id, bridgeId, sourceSessionId } = policy;
      const prior = db.prepare(`UPDATE delegation_policies SET revoked=1
        WHERE destination=? AND source=? AND revoked=0 RETURNING id`).get(bridgeId, sourceSessionId);
      if (prior) audit(db, { event: "replaced", policyId: String(prior.id), bridgeId, sourceSessionId, deviceId });
      db.prepare("INSERT INTO delegation_policies(id,destination,source,generation,policy) VALUES(?,?,?,?,?)")
        .run(id, bridgeId, sourceSessionId, generation, JSON.stringify(policy));
      audit(db, { event: "granted", policyId: id, bridgeId, sourceSessionId, deviceId });
      return { ...policy, active: 0, used: 0 };
    });
  }

  revoke(id: string, deviceId: string) {
    return this.atomic(db => {
      const row = db.prepare("UPDATE delegation_policies SET revoked=1 WHERE id=? AND revoked=0 RETURNING policy").get(id);
      if (row) {
        const { sourceSessionId, bridgeId } = decode(row);
        audit(db, { event: "revoked", policyId: id, sourceSessionId, bridgeId, deviceId });
      }
      return { revoked: true };
    });
  }

  revokeDestination(bridgeId: string) {
    return this.atomic(db => {
      const rows = db.prepare(`UPDATE delegation_policies SET revoked=1
        WHERE destination=? AND revoked=0 RETURNING id,source`).all(bridgeId);
      for (const row of rows) audit(db, { event: "unlinked", policyId: String(row.id), bridgeId, sourceSessionId: String(row.source) });
      return true;
    });
  }

  current(source: string, destination: string, generation: string, runId?: string) {
    return this.atomic(db => {
      const row = db.prepare(`SELECT policy,generation FROM delegation_policies
        WHERE source=? AND destination=? AND revoked=0`).get(source, destination);
      if (!row) return {};
      const policy = decode(row);
      const reason = row.generation !== generation ? "unlinked" :
        policy.expiresAt !== undefined && policy.expiresAt <= Date.now() ? "expired" :
        policy.scope === "run" && policy.sourceRunId !== runId ? "run-ended" : undefined;
      if (reason) {
        db.prepare("UPDATE delegation_policies SET revoked=1 WHERE id=?").run(policy.id);
        audit(db, { event: reason, policyId: policy.id, sourceSessionId: source, bridgeId: destination });
        return {};
      }
      return { policy };
    });
  }

  record(event: DelegationEvent, consumeOnce = false) {
    return this.atomic(db => {
      if (consumeOnce && !db.prepare("UPDATE delegation_policies SET revoked=1 WHERE id=? AND revoked=0 RETURNING id")
        .get(event.policyId!)) throw new RuntimeDenied("One-time delegation already consumed");
      audit(db, event);
      return true;
    });
  }
}
