import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompanionSchema, loadConfig } from "../src/config.js";
import { compactionInput } from "../src/companion/context.js";
import { MemoryStore } from "../src/companion/memory.js";
import { CompanionOrchestratorHost } from "../src/companion/orchestrator-host.js";
import { orchestratorTools } from "../src/companion/orchestrator-tools.js";
import { OrchestratorStore } from "../src/companion/orchestrator.js";
import { PERSONA_PRESETS } from "../src/companion/persona.js";
import { CompanionService } from "../src/companion/service.js";
import { compactionPrompt, systemPrompt } from "../src/companion/prompt.js";
import { descriptorForAction, toolRegistry } from "../src/companion/registry.js";
import { builtinTools, type ToolContext } from "../src/companion/tools.js";
import { ResponsesClient, type TurnResult } from "../src/companion/llm.js";
import { RuntimeDenied } from "../src/runtime/budget.js";
import { startTestBridge, TestClient } from "./helpers.js";

let root: string;
let store: OrchestratorStore;
let ctx: ToolContext;
const run = (name: string, args: unknown, context = ctx) => orchestratorTools.find(tool => tool.name === name)!.run(args, context);
const result = async (name: string, args: unknown) => JSON.parse((await run(name, args)).text);
const worker = (text: string): TurnResult => ({ text, calls: [], items: [] });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-orchestrator-"));
  store = new OrchestratorStore(root);
  ctx = { cwd: root, filePath: input => path.resolve(root, input), memory: new MemoryStore(root),
    sessionId: "companion:parent", orchestrator: store, signal: new AbortController().signal,
    modelMeter: { beforeModel() {}, afterModel() {} } };
});

afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe("companion defaults", () => {
  it.each([undefined, "", ":cat"])("loads and saves the legacy default with pet %s", async petId => {
    const file = path.join(root, "config.yaml");
    fs.writeFileSync(file, JSON.stringify({ agents: {}, companion: { persona: {
      name: "喵喵", petId,
      personality: "一隻溫暖、貼心又有點愛撒嬌的貓咪助理。說話簡短自然，像朋友傳訊息，偶爾用「喵」結尾，但做事認真可靠。",
    } } }));
    const service = new CompanionService(loadConfig(file));
    try {
      const info = service.info();
      expect(info).toMatchObject({
        personaPreset: "orchestrator",
        persona: { name: "Orchestrator", ...PERSONA_PRESETS.orchestrator },
      });
      expect(info.persona.petId).toBeUndefined();
      expect(service.configure({
        personaRevision: info.personaRevision, persona: { name: "My Bot" },
        orchestratorMode: false, autoApproveMemory: false,
      })).toMatchObject({
        orchestratorMode: false, autoApproveMemory: false, personaPreset: "orchestrator",
        persona: { name: "My Bot", ...PERSONA_PRESETS.orchestrator },
      });
      expect(fs.readFileSync(file, "utf8")).not.toContain("喵喵");
    } finally { await service.stop(); }
  });

  it("preserves custom names, portraits and persona fields", () => {
    for (const persona of [{ name: "Ray's bot" }, { name: "喵喵", petId: "codeaw-portrait-custom" }]) {
      expect(CompanionSchema.parse({ persona }).persona).toMatchObject(persona);
    }
    expect(CompanionSchema.parse({
      personaPreset: "orchestrator", persona: { name: "喵喵", personality: "Thoughtful", style: "Formal" },
    }).persona).toMatchObject({ name: "Orchestrator", personality: "Thoughtful", style: "Formal" });
  });
});

describe("workflow records and tools", () => {
  it("dispatches a board action in a paired companion turn and restores board state in the next prompt", async () => {
    const bodies: any[] = [];
    const bridge = await startTestBridge({
      companion: { baseUrl: "http://gateway.test", apiKey: "test-only", model: "test-model", orchestratorMode: true,
        personaPreset: "orchestrator", briefing: { enabled: false }, checkins: { enabled: false } },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        bodies.push(body);
        return Response.json({ status: "completed", output: bodies.length === 1
          ? [{ type: "function_call", name: "board_ticket", call_id: "ticket_call", arguments: JSON.stringify({
            action: "create", title: "Verify dispatch", description: "Original request",
          }) }]
          : [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "got it." }] }] });
      },
    });
    try {
      const client = await TestClient.connect(bridge.url, bridge.tokenFor("phone"));
      try {
        const { sessionId } = await client.request("_codeaw/companion/home", {});
        await client.request("session/load", { sessionId, cwd: "", mcpServers: [] });
        const send = (text: string) => client.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
        await send("Track this work");
        await send("What is open?");
        expect(bodies[0].tools).toContainEqual(expect.objectContaining({ name: "board_ticket" }));
        expect(bodies[1].input).toContainEqual(expect.objectContaining({
          type: "function_call_output", call_id: "ticket_call", output: expect.stringContaining("TASK-1"),
        }));
        expect(bodies[2].instructions).toContain("TASK-1 [up_next] Verify dispatch");
      } finally { client.close(); }
    } finally { await bridge.stop(); }
  });

  it("updates tickets separately from requests and persists monotonic IDs across restarts", async () => {
    expect(await result("board_ticket", { action: "list" })).toEqual([]);
    const ticket = await result("board_ticket", { action: "create", title: "Add a feature", description: "Original request", priority: 1 });
    expect(ticket).toMatchObject({ id: "TASK-1", status: "up_next", priority: 1 });
    await result("board_ticket", { action: "update", id: ticket.id, status: "in_review", statusUpdate: "Ready for review",
      sessionId: "companion:parent", prUrl: "https://github.com/org/repo/pull/4" });
    expect(await result("board_ticket", { action: "get", id: ticket.id })).toMatchObject({
      description: "Original request", statusUpdate: "Ready for review", status: "in_review",
    });
    expect(new OrchestratorStore(root).listTickets("in_review")).toHaveLength(1);
    await result("board_ticket", { action: "delete", id: ticket.id });
    expect((await run("board_ticket", { action: "get", id: ticket.id })).isError).toBe(true);
    expect((await run("board_ticket", { action: "create", title: "", description: "no", priority: 9 })).isError).toBe(true);
    expect(new OrchestratorStore(root).createTicket({ title: "Next", description: "" }).id).toBe("TASK-2");
  });

  it("tracks inbox decisions with ticket links and retains resolution", async () => {
    expect(await result("inbox_manage", { action: "list", status: "active" })).toEqual([]);
    const body = { title: "Pick an approach", summary: "Which fits?", kind: "decision", urgency: "blocking",
      options: ["One", "Two"], recommended: "One", ticketId: "TASK-1" };
    expect((await run("inbox_manage", { action: "create", ...body })).text).toContain("Ticket not found");
    store.createTicket({ title: "Add feature", description: "" });
    const item = await result("inbox_manage", { action: "create", ...body });
    expect(item).toMatchObject({ id: "INBOX-1", status: "active", ...body });
    await result("inbox_manage", { action: "update", id: item.id, status: "on_hold" });
    expect(store.contextSummary()).toContain("INBOX-1 [blocking/on_hold]");
    await result("inbox_manage", { action: "resolve", id: item.id, resolution: "Two selected" });
    expect(new OrchestratorStore(root).listInboxItems("done")[0]).toMatchObject({ resolution: "Two selected" });
    expect(store.contextSummary()).not.toContain("INBOX-1");
    expect((await run("inbox_manage", { action: "resolve", id: "INBOX-2", resolution: "invalid" })).isError).toBe(true);
  });

  it("runs status and diff without a shell, and reports an invalid action or directory", async () => {
    expect((await run("git_pr_workflow", { action: "status" })).isError).toBe(true);
    execFileSync("git", ["init", "-q"], { cwd: root });
    expect((await run("git_pr_workflow", { action: "diff" })).text).toBe("(no output)");
    fs.writeFileSync(path.join(root, "file.txt"), "content\n");
    expect((await run("git_pr_workflow", { action: "status" })).text).toContain("?? file.txt");
    execFileSync("git", ["add", "--", "file.txt"], { cwd: root });
    expect((await run("git_pr_workflow", { action: "diff", staged: true })).text).toContain("+content");
    expect((await run("git_pr_workflow", { action: "ci_logs", runId: "--repo=not-allowed" })).isError).toBe(true);
  });

  it("keeps tools opt-in, unavailable in wake-ups, and requires approval for outward operations", () => {
    expect(toolRegistry(builtinTools(), [], "test", false).entries.has("board_ticket")).toBe(false);
    expect(toolRegistry(builtinTools(fetch, true), [], "test", true).entries.has("subagent_orchestrate")).toBe(false);
    const { entries, list } = toolRegistry(builtinTools(fetch, true), [], "test", false);
    const git = entries.get("git_pr_workflow")!.descriptor;
    expect(descriptorForAction(git, "diff")).toMatchObject({ effects: ["read"], approval: "none" });
    expect(descriptorForAction(git, "create_pr").approval).toBe("always");
    expect(descriptorForAction(entries.get("board_ticket")!.descriptor, "delete").approval).toBe("always");
    expect(list.find(tool => tool.type === "function" && tool.name === "subagent_orchestrate"))
      .toMatchObject({ strict: false, parameters: { required: ["action"], properties: { action: { enum: ["spawn", "list", "status", "message", "steer", "cancel"] } } } });
  });
});

describe("worker lifecycles", () => {
  it.each([{ paused: true }, { enabled: false }, { orchestratorMode: false }])(
    "cancels a running native worker when configuring %j", async patch => {
      const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
        const signal = init?.signal!;
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      });
      const bridge = await startTestBridge({ companion: { apiKey: "fixture-key", baseUrl: "http://gateway.test", model: "test" }, fetchImpl });
      try {
        fs.writeFileSync(bridge.loaded.file, JSON.stringify(bridge.loaded.config));
        const service = bridge.bridge.companion;
        const host = service.orchestratorHost;
        const spawn = await host.spawn({ agentId: "companion", prompt: "Think" }, ctx);
        await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
        service.configure(patch);
        expect(fetchImpl.mock.calls[0][1]?.signal?.aborted).toBe(true);
        expect(await host.status(spawn, 1000, ctx)).toMatchObject({ status: "cancelled" });
      } finally { await bridge.stop(); }
    },
  );

  it("cancels an ACP turn whose dispatch finishes after stop", async () => {
    let dispatch!: (run: { runId: string; done: Promise<{ status: "cancelled" }> }) => void;
    const manager = {
      mcpCreateConversation: vi.fn().mockResolvedValue({ sessionId: "codex:child", cwd: root }),
      startDelegatedConversation: vi.fn().mockImplementation(() => new Promise(resolve => { dispatch = resolve; })),
      cancelRun: vi.fn().mockResolvedValue(undefined),
    };
    const host = new CompanionOrchestratorHost(store, { client: () => ({ stream: vi.fn() }), model: () => "default", manager: () => manager });
    const spawning = host.spawn({ agentId: "codex", prompt: "Work" }, ctx);
    await vi.waitFor(() => expect(manager.startDelegatedConversation).toHaveBeenCalledTimes(1));
    await host.stop();
    dispatch({ runId: "bridge-run", done: Promise.resolve({ status: "cancelled" }) });
    await expect(spawning).rejects.toThrow("Worker launch cancelled");
    expect(manager.cancelRun).toHaveBeenCalledExactlyOnceWith({ sessionId: "codex:child", runId: "bridge-run" });
    expect(store.listSubAgents()).toEqual([]);
  });

  it("charges the caller's meter for native model requests and blocks dispatch when exhausted", async () => {
    let calls = 0;
    const afterModel = vi.fn();
    ctx.modelMeter = { beforeModel: () => { if (calls++ >= 1) throw new RuntimeDenied("Root models budget exhausted"); }, afterModel };
    const fetchImpl = vi.fn(async () => Response.json({ output: [
      { type: "message", content: [{ type: "output_text", text: "analysis" }] },
    ], usage: { total_tokens: 12 } }));
    const client = new ResponsesClient({ baseUrl: "https://fixture.test", apiKey: "test", fetchImpl });
    ctx.orchestratorHost = new CompanionOrchestratorHost(store, { client: () => client, model: () => "test", manager: () => undefined });
    const spawn = await result("subagent_orchestrate", { action: "spawn", agentId: "companion", prompt: "Think" });
    expect(await result("subagent_orchestrate", { action: "status", id: spawn.runId, waitMs: 1000 })).toMatchObject({ status: "completed" });
    const next = await result("subagent_orchestrate", { action: "message", id: spawn.runId, message: "And again?" });
    expect(await result("subagent_orchestrate", { action: "status", id: next.runId, waitMs: 1000 })).toMatchObject({
      status: "failed", summary: "Root models budget exhausted",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(afterModel).toHaveBeenCalledExactlyOnceWith(12);
    expect((await run("subagent_orchestrate", { action: "spawn", agentId: "companion", prompt: "No runtime" },
      { ...ctx, modelMeter: undefined })).isError).toBe(true);
  });

  it("streams a native request with the selected model, low effort and no fast or tool mode", async () => {
    const stream = vi.fn().mockResolvedValue(worker("analysis result"));
    ctx.orchestratorHost = new CompanionOrchestratorHost(store, { client: () => ({ stream }), model: () => "default-model", manager: () => undefined });
    store.createTicket({ title: "Analysis", description: "Check assumptions" });
    expect(await result("subagent_orchestrate", { action: "list" })).toEqual([]);
    const spawn = await result("subagent_orchestrate", { action: "spawn", ticketId: "TASK-1", agentId: "companion", model: "custom", prompt: "Read supplied context only" });
    expect(spawn).toMatchObject({ status: "running", ticketId: "TASK-1", model: "custom", effort: "low", cwd: root });
    expect(stream).toHaveBeenCalledWith(expect.objectContaining({ model: "custom", effort: "low", fast: false, noRetry: true }), {}, expect.any(AbortSignal));
    expect(stream.mock.calls[0][0].tools).toBeUndefined();
    const complete = await result("subagent_orchestrate", { action: "status", id: spawn.runId, waitMs: 1000 });
    expect(complete).toMatchObject({ status: "completed", summary: "analysis result", endedAt: expect.any(String) });
    const next = await result("subagent_orchestrate", { action: "message", id: spawn.runId, message: "Any caveats?" });
    expect(next.sessionId).toBe(spawn.sessionId);
    expect(next.runId).not.toBe(spawn.runId);
    expect(stream.mock.calls[1][0].input).toContainEqual({ type: "message", role: "assistant", content: "analysis result" });
    await result("subagent_orchestrate", { action: "status", id: next.runId, waitMs: 1000 });
    expect(new OrchestratorStore(root).listSubAgents("completed")).toHaveLength(2);
    expect((await run("subagent_orchestrate", { action: "status", id: "missing" })).isError).toBe(true);
  });

  it("handles cancellation, missing answers, and interrupted runs without leaving a running status", async () => {
    const stream = vi.fn().mockImplementationOnce((_req, _handlers, signal: AbortSignal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    })).mockResolvedValue(worker(""));
    ctx.orchestratorHost = new CompanionOrchestratorHost(store, { client: () => ({ stream }), model: () => "default-model", manager: () => undefined });
    const spawn = await result("subagent_orchestrate", { action: "spawn", agentId: "companion", prompt: "Think" });
    expect(store.contextSummary()).toContain(spawn.runId);
    expect((await run("subagent_orchestrate", { action: "cancel", id: spawn.runId }, { ...ctx, sessionId: "other" })).isError).toBe(true);
    expect(await result("subagent_orchestrate", { action: "cancel", id: spawn.runId })).toMatchObject({ status: "cancelled" });
    const empty = await result("subagent_orchestrate", { action: "spawn", agentId: "companion", prompt: "Think again" });
    expect(await result("subagent_orchestrate", { action: "status", id: empty.runId, waitMs: 1000 })).toMatchObject({ status: "failed" });
    store.registerSubAgent({ runId: "interrupted", sessionId: "native:old", agentId: "companion", cwd: root, prompt: "Old" });
    new CompanionOrchestratorHost(store, { client: () => ({ stream }), model: () => "default", manager: () => undefined });
    expect(store.getSubAgent("interrupted")).toMatchObject({ status: "failed", summary: expect.stringContaining("restarted") });
  });

  it("tracks an ACP turn and uses the existing default-user approval path", async () => {
    const manager = {
      mcpCreateConversation: vi.fn().mockResolvedValue({ sessionId: "codex:child", cwd: root }),
      startDelegatedConversation: vi.fn().mockResolvedValue({ runId: "bridge-run", done: Promise.resolve({ status: "completed", summary: "ACP result" }) }),
      cancelRun: vi.fn(),
    };
    ctx.orchestratorHost = new CompanionOrchestratorHost(store, { client: () => ({ stream: vi.fn() }), model: () => "default", manager: () => manager });
    expect((await run("subagent_orchestrate", { action: "spawn", agentId: "codex", prompt: "Work", effort: "low" })).isError).toBe(true);
    const spawn = await result("subagent_orchestrate", { action: "spawn", agentId: "codex", prompt: "Work", cwd: root });
    expect(manager.mcpCreateConversation).toHaveBeenCalledWith(ctx.sessionId, "codex", root);
    expect(manager.startDelegatedConversation).toHaveBeenCalledWith(ctx.sessionId, "codex:child", "Work");
    expect(await result("subagent_orchestrate", { action: "status", id: spawn.runId, waitMs: 1000 }))
      .toMatchObject({ runId: "bridge-run", sessionId: "codex:child", status: "completed", summary: "ACP result" });
  });
});

describe("memory, persona and compaction", () => {
  it("renders the index and round-trips direct-write metadata without bypassing memory scope", async () => {
    expect(ctx.memory.renderIndex()).toBe("# Memory index\n\n\n");
    const input = { name: "tester", description: "Runs local workflows", body: "Uses the app", type: "project",
      scope: "session", source: ctx.sessionId, topic: "workflow", confidence: "high", lastUsed: "2026-12-01" } as const;
    expect(ctx.memory.writeDirect(input)).toMatchObject({ origin: "app", confidence: "high", topic: "workflow", lastUsed: "2026-12-01T00:00:00.000Z" });
    const reopened = new MemoryStore(root);
    expect(reopened.renderIndex(1000, ctx.sessionId)).toContain("workflow, high confidence");
    expect(reopened.renderIndex(1000, "other")).not.toContain("tester");
    expect(reopened.proposals()).toEqual([]);
    expect(() => reopened.writeDirect({ ...input, source: "other" })).toThrow("Memory name unavailable");
    expect(() => reopened.writeDirect({ ...input, name: "bad", lastUsed: "bad" })).toThrow("Invalid memory lastUsed date");
    const memoryWrite = builtinTools().find(tool => tool.name === "memory_write")!;
    await memoryWrite.run({ name: "suggestion", description: "A fact", body: "A durable fact" }, ctx);
    expect(ctx.memory.read("suggestion")).toBeUndefined();
    await memoryWrite.run({ name: "direct", description: "A fact", body: "A durable fact" }, { ...ctx, autoApproveMemory: true });
    expect(ctx.memory.read("direct")?.entry.origin).toBe("tool");
  });

  it("injects opt-in workflow state and voice, and preserves work references during compaction", () => {
    expect(CompanionSchema.parse({})).toMatchObject({ orchestratorMode: true, autoApproveMemory: true, persona: { name: "Orchestrator" } });
    const config = CompanionSchema.parse({ orchestratorMode: false });
    const context = { config, hostName: "bridge", isHome: true, cwd: root, profile: "", memoryIndex: "", upcoming: "",
      servers: [], serverErrors: [], canDelegate: false, webSearch: false, wakeup: false };
    expect(systemPrompt(context)).not.toContain("# Workflow");
    expect(CompanionSchema.safeParse({ personaPreset: "missing" }).success).toBe(false);
    store.createTicket({ title: "Keep me", description: "Request" });
    const orchestratorSummary = store.contextSummary();
    const enabled = { ...context, config: CompanionSchema.parse({ orchestratorMode: true, personaPreset: "orchestrator" }), orchestratorSummary };
    expect(systemPrompt(enabled)).toContain(PERSONA_PRESETS.orchestrator.style);
    const customized = systemPrompt({ ...enabled, config: CompanionSchema.parse({
      personaPreset: "orchestrator", persona: { name: "Ray's helper", personality: "Thoughtful", style: "Formal sentences" },
    }) });
    expect(customized).toContain("You are Ray's helper");
    expect(customized).toContain("Personality: Thoughtful");
    expect(customized).toContain("Reply style: Formal sentences");
    expect(customized).not.toContain(PERSONA_PRESETS.orchestrator.style);
    expect(systemPrompt(enabled)).toContain("TASK-1");
    expect(systemPrompt({ ...enabled, wakeup: true })).not.toContain("TASK-1");
    expect(compactionInput([{ type: "message", role: "user", content: "Request" }], "Earlier", orchestratorSummary)).toContain("TASK-1");
    for (const text of ["active tickets", "open inbox items", "sub-agent run and session IDs", "PR URLs", "decisions", "pending follow-ups"]) {
      expect(compactionPrompt()).toContain(text);
    }
  });
});
