import { z } from "zod";
import type { Project } from "./project.js";

/** Who asks. Always derived by the bridge from a token, a paired device or an authenticated peer. */
export type Actor =
  | { kind: "user"; id: string; name?: string }
  | { kind: "agent"; agentId: string; sessionId: string; project: Project; promptId?: string }
  /** Only `bridgeId` is authenticated. The agent and project are what that bridge reports about its own chat. */
  | { kind: "peer"; bridgeId: string; agentId: string; project: Project; sessionId?: string };

/** What is being asked for, as far as permissions care. */
export interface Resource {
  kind: "memory" | "conversation";
  /** The agent it belongs to; `user` for what the user wrote. */
  agent: string;
  /** Project key; empty for global memories and chats without a project. */
  project: string;
  scope: "personal" | "agent" | "project" | "session" | "shared";
  session?: string;
  /** Codeaw's own memory, as opposed to an agent's native one. */
  shared?: boolean;
  audience?: string[];
}

export type Access = "full" | "summary" | false;
export const PRESETS = ["isolated", "project", "agents", "trusted", "full"] as const;
export type Preset = (typeof PRESETS)[number];

const agentId = z.string().min(1).max(128);
const conversationAccess = z.enum(["off", "summary", "full"]);
const RuleSchema = z.strictObject({
  id: z.string().min(1).max(64),
  effect: z.enum(["allow", "deny"]),
  /** Agent that reads: an agent id, `bridge:<id>` or `*`. */
  reader: z.string().min(1).max(160),
  /** Agent it may read from, or `*`. */
  source: z.string().min(1).max(128),
  /** Project key, or `*`. */
  project: z.string().min(1).max(1024).default("*"),
  /** One chat only. */
  session: z.string().min(1).max(512).optional(),
  access: z.enum(["memory", "conversation", "all"]).default("all"),
  expires: z.number().int().optional(),
  /** Queries left; a one-time grant starts at 1. */
  uses: z.number().int().min(1).max(1000).optional(),
});
export type Rule = z.infer<typeof RuleSchema>;

const BridgeGrantSchema = z.strictObject({
  /** Enrollment this grant was made for. Linking again does not revive it. */
  generation: z.string().max(64),
  memory: z.boolean().default(true),
  conversations: conversationAccess.default("off"),
  /** `same` answers only about the project the remote chat works in. */
  projects: z.union([z.literal("*"), z.literal("same"), z.array(z.string().max(1024)).max(200)]).default("same"),
  /** What happens to memories that bridge sends here. */
  incoming: z.enum(["off", "review", "allow"]).default("review"),
  /** Lets that bridge keep copies of shared memories. */
  sync: z.boolean().default(false),
  expires: z.number().int().optional(),
});
export type BridgeGrant = z.infer<typeof BridgeGrantSchema>;

export const PolicySchema = z.strictObject({
  preset: z.enum(PRESETS).default("project"),
  /** Agents that share everything with each other under `agents`. */
  agents: z.array(agentId).max(64).default([]),
  conversations: conversationAccess.default("full"),
  /** `balanced` saves project, agent and session memories directly and reviews personal and shared ones. */
  write: z.enum(["off", "review", "balanced", "allow"]).default("balanced"),
  /** May agents here ask other bridges? Those bridges still decide what they answer. */
  remote: z.boolean().default(true),
  /** Memory sources (provider ids) other agents cannot see. */
  hiddenSources: z.array(z.string().max(128)).max(64).default([]),
  /** Projects and chats nobody but their own agent sees, whatever else is allowed. */
  privateProjects: z.array(z.string().max(1024)).max(500).default([]),
  privateSessions: z.array(z.string().max(512)).max(2000).default([]),
  /** Projects that count as one for `project`. */
  projectGroups: z.array(z.array(z.string().max(1024)).min(2).max(50)).max(50).default([]),
  bridges: z.record(z.string().regex(/^b_[0-9a-f]{32}$/), BridgeGrantSchema).default({}),
  rules: z.array(RuleSchema).max(200).default([]),
});
export type Policy = z.infer<typeof PolicySchema>;

export const defaultPolicy = (): Policy => PolicySchema.parse({});

export class PolicyEngine {
  constructor(readonly policy: Policy, private readonly now: () => number = Date.now,
    /** The current enrollment of a linked bridge; undefined when it is not linked. */
    private readonly generationOf: (bridgeId: string) => string | undefined = () => undefined) {}

  private live(rule: Rule): boolean { return rule.expires === undefined || rule.expires > this.now(); }

  private sameProject(a: string, b: string): boolean {
    if (!a || !b) return false;
    return a === b || this.policy.projectGroups.some(group => group.includes(a) && group.includes(b));
  }

  /** What a linked bridge may do here; undefined when it may do nothing. Only the user's own grant for it counts, and no sharing mode stands in for one. */
  bridge(bridgeId: string): BridgeGrant | undefined {
    const generation = this.generationOf(bridgeId);
    if (!generation || (this.policy.preset !== "trusted" && this.policy.preset !== "full")) return undefined;
    const grant = this.policy.bridges[bridgeId];
    return grant?.generation === generation && (grant.expires === undefined || grant.expires > this.now()) ? grant : undefined;
  }

  private matching(actor: Exclude<Actor, { kind: "user" }>, r: Resource): Rule | undefined {
    const readers = actor.kind === "peer" ? [`bridge:${actor.bridgeId}`] : ["*", actor.agentId];
    const rules = this.policy.rules.filter(rule => this.live(rule) && readers.includes(rule.reader) &&
      (rule.source === "*" || rule.source === r.agent) && (rule.project === "*" || rule.project === r.project) &&
      (!rule.session || rule.session === r.session) && (rule.access === "all" || rule.access === r.kind));
    return rules.find(rule => rule.effect === "deny") ?? rules[0];
  }

  /** The time-limited or counted rule that alone makes this readable, so that a use can be charged to it. */
  ruleFor(actor: Actor, r: Resource): Rule | undefined {
    if (actor.kind === "user") return undefined;
    const rule = this.matching(actor, r);
    return rule?.effect === "allow" && this.readWithout(actor, r) === false ? rule : undefined;
  }

  /** The same policy without counted grants, for whatever happens without anyone asking: only a request may spend one. */
  unmetered(): PolicyEngine {
    const rules = this.policy.rules.filter(r => r.effect === "deny" || r.uses === undefined);
    return rules.length === this.policy.rules.length ? this : new PolicyEngine({ ...this.policy, rules }, this.now, this.generationOf);
  }

  /** Whether this chat works on something private: what it asks would tell another computer about it. */
  confined(actor: Actor): boolean {
    return actor.kind === "agent" && (this.policy.privateProjects.includes(actor.project.key) || this.policy.privateSessions.includes(actor.sessionId));
  }

  private isPrivate(r: Resource): boolean {
    return this.policy.privateProjects.includes(r.project) || (!!r.session && this.policy.privateSessions.includes(r.session));
  }

  read(actor: Actor, r: Resource): Access {
    if (actor.kind === "user") return "full";
    const own = actor.kind === "agent" && actor.agentId === r.agent;
    if (actor.kind === "agent" && r.scope === "session") return !!r.session && r.session === actor.sessionId ? "full" : false;
    const rule = this.matching(actor, r);
    if (rule?.effect === "deny" && !own) return false;
    const base = this.readWithout(actor, r);
    if (base || rule?.effect !== "allow") return base;
    // Private stays private, and a chat's own notes stay in it, whatever a rule allows.
    if (this.isPrivate(r) || r.scope === "session") return false;
    // A bridge needs a live grant before a rule can widen it.
    if (actor.kind === "peer" && !this.bridge(actor.bridgeId)) return false;
    return "full";
  }

  private readWithout(actor: Exclude<Actor, { kind: "user" }>, r: Resource): Access {
    const { policy } = this;
    const conversation = r.kind === "conversation";
    if (actor.kind === "peer") {
      const grant = this.bridge(actor.bridgeId);
      if (!grant || r.scope === "session" || this.isPrivate(r)) return false;
      const addressed = r.shared && r.audience?.includes(`bridge:${actor.bridgeId}`);
      if (addressed) return "full";
      // Kept by one agent for itself; the other agents here do not see it either.
      if (r.shared && r.scope === "agent") return false;
      if (conversation ? grant.conversations === "off" : !grant.memory) return false;
      // What belongs to no project, such as personal facts, leaves this computer only where everything is shared.
      if (!r.project) {
        const open = grant.projects === "*" && (r.scope === "shared" ? this.audienceOpen(r) : policy.preset === "full");
        return open ? conversation ? grant.conversations === "summary" ? "summary" : "full" : "full" : false;
      }
      const inProject = grant.projects === "*" || (grant.projects === "same" ? this.sameProject(actor.project.key, r.project) : grant.projects.includes(r.project));
      return !inProject ? false : conversation && grant.conversations === "summary" ? "summary" : "full";
    }

    const own = actor.agentId === r.agent;
    const mode = conversation ? policy.conversations : "full";
    const grade = (allowed: boolean): Access => !allowed || mode === "off" ? false : mode;
    // An agent keeps what is its own, but another project's work stays out of sight unless sharing spans projects.
    if (own && (r.scope === "agent" || !r.project || this.sameProject(actor.project.key, r.project) || r.session === actor.sessionId)) return "full";
    if (this.isPrivate(r)) return false;
    if (r.shared) {
      if (r.audience?.includes(`agent:${actor.agentId}`)) return "full";
      if (r.scope === "personal") return "full"; // About the user, kept for every agent on this bridge.
      if (r.scope === "agent") return false;
      if (policy.preset === "isolated") return false;
      if (r.scope === "shared" && this.audienceOpen(r)) return "full";
      if (r.audience?.some(a => a === `project:${actor.project.key}` && actor.project.key)) return "full";
    }
    switch (policy.preset) {
      case "isolated": return false;
      // Trusting a computer opens this one to it, and changes nothing between the agents here.
      case "trusted":
      case "project": return grade(this.sameProject(actor.project.key, r.project));
      case "agents": return grade((own || (policy.agents.includes(actor.agentId) && policy.agents.includes(r.agent))) ||
        (!!r.shared && this.sameProject(actor.project.key, r.project)));
      case "full": return grade(true);
    }
  }

  private audienceOpen(r: Resource): boolean { return r.audience?.includes("*") === true; }

  /** What becomes of an agent's own request to save or change a Codeaw memory. */
  write(actor: Actor, scope: Resource["scope"], action: "create" | "update" | "share" | "delete"): "allow" | "review" | "deny" {
    if (actor.kind === "user") return "allow";
    if (actor.kind === "peer") {
      const incoming = this.bridge(actor.bridgeId)?.incoming ?? "off";
      return incoming === "off" ? "deny" : action === "create" ? incoming : "deny";
    }
    const { write } = this.policy;
    if (write === "off") return "deny";
    // Deletion is always a suggestion: a mistaken or manipulated agent must not erase knowledge.
    if (write === "review" || action === "delete") return "review";
    if (write === "allow") return "allow";
    return action !== "share" && (scope === "project" || scope === "agent" || scope === "session") ? "allow" : "review";
  }
}
