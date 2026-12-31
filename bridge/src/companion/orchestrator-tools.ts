import spawn from "cross-spawn";
import { z } from "zod";
import { desktopEnvironment } from "../util/environment.js";
import { inboxCreate, inboxPatch, ticketCreate, ticketPatch, type SubAgentRun } from "./orchestrator.js";
import { clip, type BuiltinTool, type ToolContext, type ToolOutput } from "./tools.js";

const id = z.string().trim().min(1).max(300);
const message = z.string().trim().min(1).max(16_000);
const listStatus = <T extends z.ZodType>(shape: T) => z.object({ action: z.literal("list"), status: shape.optional() }).strict();
const byId = <T extends string>(action: T) => z.object({ action: z.literal(action), id }).strict();
const board = z.discriminatedUnion("action", [
  ticketCreate.extend({ action: z.literal("create") }),
  listStatus(ticketCreate.shape.status.unwrap()), byId("get"),
  ticketPatch.extend({ action: z.literal("update"), id }), byId("delete"),
]);
const inbox = z.discriminatedUnion("action", [
  inboxCreate.extend({ action: z.literal("create") }),
  listStatus(inboxCreate.shape.status.unwrap()), inboxPatch.extend({ action: z.literal("update"), id }),
  byId("resolve").extend({ resolution: z.string().trim().min(1).max(2000) }),
]);
const subAgent = z.discriminatedUnion("action", [
  z.object({ action: z.literal("spawn"), agentId: id.max(100), model: id.max(200).optional(),
    effort: z.enum(["default", "none", "minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
    mode: z.enum(["analysis", "session"]).optional(),
    cwd: z.string().max(4096).optional(), ticketId: id.max(40).optional(), prompt: message }).strict(),
  listStatus(z.enum(["running", "completed", "failed", "cancelled"])),
  byId("status").extend({ waitMs: z.number().int().min(0).max(25_000).optional() }),
  byId("message").extend({ message }), byId("steer").extend({ message }), byId("cancel"),
]);

export type SpawnSubAgent = Omit<Extract<z.infer<typeof subAgent>, { action: "spawn" }>, "action">;
export interface OrchestratorHost {
  spawn(input: SpawnSubAgent, ctx: ToolContext): Promise<SubAgentRun>;
  status(run: SubAgentRun, waitMs: number, ctx: ToolContext): Promise<SubAgentRun>;
  message(run: SubAgentRun, message: string, ctx: ToolContext): Promise<SubAgentRun>;
  steer?(run: SubAgentRun, message: string, ctx: ToolContext): Promise<unknown>;
  cancel(run: SubAgentRun, ctx: ToolContext): Promise<SubAgentRun>;
}

const prNumber = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const branch = z.string().min(1).max(255).regex(/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/);
const bare = <T extends string>(action: T) => z.object({ action: z.literal(action) }).strict();
const pr = z.discriminatedUnion("action", [
  bare("status"), bare("diff").extend({ staged: z.boolean().optional() }),
  bare("create_pr").extend({ title: z.string().trim().min(1).max(256), body: z.string().max(16_000),
    head: branch, base: branch, draft: z.boolean().optional() }),
  bare("view_pr").extend({ number: prNumber }), bare("pr_checks").extend({ number: prNumber }),
  bare("pr_comments").extend({ number: prNumber }),
  bare("ci_logs").extend({ runId: z.string().regex(/^[1-9][0-9]{0,19}$/), jobId: z.string().regex(/^[1-9][0-9]{0,19}$/).optional() }),
]);

function workflowTool<S extends z.ZodType>(
  name: string, description: string, schema: S, run: (args: z.infer<S>, ctx: ToolContext) => unknown,
  kind: BuiltinTool["kind"] = "other", resources?: BuiltinTool["resources"],
): BuiltinTool {
  const { oneOf, anyOf } = z.toJSONSchema(schema);
  const variants = (oneOf ?? anyOf) as Array<{
    properties: Record<string, object> & { action: { const: string } }; required: string[];
  }>;
  const properties = Object.assign({}, ...variants.map(variant => variant.properties), {
    action: {
      type: "string", enum: variants.map(variant => variant.properties.action.const),
      description: variants.map(({ properties, required }) =>
        `${properties.action.const}: ${required.filter(key => key !== "action").join(", ") || "no other required fields"}`).join("; "),
    },
  });
  return {
    name, description, kind, resources, title: args => `${name}: ${typeof args?.action === "string" ? args.action : ""}`,
    parameters: { type: "object", properties, required: ["action"], additionalProperties: false },
    async run(args, ctx) {
      try {
        ctx.signal.throwIfAborted();
        const result = await run(schema.parse(args), ctx);
        if (kind === "execute") return result as ToolOutput;
        return { text: clip(JSON.stringify(result, null, 2), 12_000) };
      } catch (error) {
        return { text: ctx.signal.aborted ? "Cancelled" : clip((error as Error).message, 1600), isError: true };
      }
    },
  };
}

function store(ctx: ToolContext) {
  if (!ctx.orchestrator) throw new Error("Orchestrator unavailable");
  return ctx.orchestrator;
}

function required<T>(item: T | undefined, label: string) {
  if (!item) throw new Error(`${label} not found`);
  return item;
}

// These are literal commands, not a terminal. Do not pass arbitrary flags, paths or revision expressions.
function runCommand(file: "git" | "gh", args: string[], ctx: ToolContext): Promise<ToolOutput> {
  const cwd = ctx.filePath(ctx.cwd);
  return new Promise(resolve => {
    const env = { ...desktopEnvironment(), GH_PROMPT_DISABLED: "true", GIT_TERMINAL_PROMPT: "0", GH_PAGER: "", GIT_OPTIONAL_LOCKS: "0" };
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(35_000)]);
    const child = spawn(file, args, { cwd, env, signal, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const limit = 32_000;
    let stdout = "", stderr = "", overflow = false, failure: string | undefined;
    child.stdout?.setEncoding("utf8").on("data", chunk => {
      overflow ||= stdout.length + chunk.length > limit;
      stdout += chunk.slice(0, Math.max(0, limit - stdout.length));
    });
    child.stderr?.setEncoding("utf8").on("data", chunk => { stderr += chunk.slice(0, Math.max(0, 4000 - stderr.length)); });
    child.on("error", (error: NodeJS.ErrnoException) => {
      failure = error.code === "ENOENT" ? `${file} is not installed or is not on the bridge's PATH` : error.message;
    });
    child.on("close", code => {
      const result = [stdout.trim(), stderr.trim(), overflow ? "[output truncated]" : ""].filter(Boolean).join("\n");
      resolve(signal.aborted ? { text: ctx.signal.aborted ? "Cancelled" : `${file} timed out`, isError: true }
        : { text: failure ?? (result || (code === 0 ? "(no output)" : `${file} exited with status ${code}`)), isError: code !== 0 });
    });
  });
}

export const orchestratorTools: BuiltinTool[] = [
  workflowTool("board_ticket", "Manage workflow tickets: create, list, get, update, delete. Read the original description before doing work; set statusUpdate separately.", board,
    (args, ctx) => {
      const s = store(ctx);
      switch (args.action) {
        case "create": { const { action, ...fields } = args; return s.createTicket(fields); }
        case "list": return s.listTickets(args.status);
        case "get": return required(s.getTicket(args.id), "Ticket");
        case "update": { const { action, id, ...fields } = args; return s.updateTicket(id, fields); }
        case "delete": return s.deleteTicket(args.id);
      }
    }),
  workflowTool("inbox_manage", "Record a decision, approval request, PR, or FYI. Listing and resolving concern inbox records only; resolution does not grant tool permissions.", inbox,
    (args, ctx) => {
      const s = store(ctx);
      switch (args.action) {
        case "create": { const { action, ...fields } = args; return s.createInboxItem(fields); }
        case "list": return s.listInboxItems(args.status);
        case "update": { const { action, id, ...fields } = args; return s.updateInboxItem(id, fields); }
        case "resolve": return s.resolveInboxItem(args.id, args.resolution);
      }
    }),
  workflowTool("subagent_orchestrate", "Spawn an ACP agent for authorized project work, agentId 'orchestrator' (or mode 'session') for a real tool-capable child Orchestrator session visible in the app, or agentId 'companion' for fast tool-free analysis. Use status with waitMs for completion. Steer sends a mid-turn correction to a running ACP or Orchestrator session worker; message starts a follow-up turn after completion; cancel stops your own active run.", subAgent,
    async (args, ctx) => {
      const s = store(ctx);
      if (args.action === "list") return s.listSubAgents(args.status);
      const host = required(ctx.orchestratorHost, "Orchestrator host");
      if (args.action === "spawn") { const { action, ...fields } = args; return host.spawn(fields, ctx); }
      const run = required(s.getSubAgent(args.id), "Sub-agent run");
      if (args.action === "status") return host.status(run, args.waitMs ?? 0, ctx);
      if (args.action === "steer") {
        if (!host.steer) throw new Error("Steering unavailable");
        return host.steer(run, args.message, ctx);
      }
      if (args.action === "message") return host.message(run, args.message, ctx);
      return host.cancel(run, ctx);
    }),
  workflowTool("git_pr_workflow", "Read Git status/diff, inspect GitHub PRs and checks/reviews, read CI logs, or open a PR from an already-pushed branch. Requires git and, for GitHub actions, authenticated gh in this workspace.", pr,
    (args, ctx) => {
      switch (args.action) {
        case "status": return runCommand("git", ["status", "--short", "--branch", "--ignore-submodules=all"], ctx);
        case "diff": return runCommand("git", ["--no-pager", "diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all",
          ...(args.staged ? ["--cached"] : []), "--"], ctx);
        case "create_pr": return runCommand("gh", ["pr", "create", `--title=${args.title}`, `--body=${args.body}`,
          `--head=${args.head}`, `--base=${args.base}`, ...(args.draft ? ["--draft"] : [])], ctx);
        case "view_pr": return runCommand("gh", ["pr", "view", String(args.number), "--json", "number,url,title,state,body,headRefName,baseRefName,reviewDecision"], ctx);
        case "pr_checks": return runCommand("gh", ["pr", "checks", String(args.number), "--json", "name,state,bucket,link,workflow"], ctx);
        case "pr_comments": return runCommand("gh", ["pr", "view", String(args.number), "--comments"], ctx);
        case "ci_logs": return runCommand("gh", ["run", "view", args.runId, ...(args.jobId ? [`--job=${args.jobId}`] : []), "--log-failed"], ctx);
      }
    }, "execute", (_args, resolve) => [resolve(".")]),
];
