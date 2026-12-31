import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ResponsesClient, apiBase, sse } from "../src/companion/llm.js";
import { CompanionSchema, loadConfig } from "../src/config.js";
import { preparePersonaPatch } from "../src/companion/persona.js";
import { builtinTools, companionPaths, fetchUrlTool, type ToolContext } from "../src/companion/tools.js";
import { toolRegistry } from "../src/companion/registry.js";
import { MemoryBudget } from "../src/companion/memory-budget.js";
import { estimateTokens, fitContext } from "../src/companion/context.js";
import { MemoryStore, memorySlug } from "../src/companion/memory.js";
import { inWindow, nextRun, parseCron, Scheduler, type Schedule } from "../src/companion/scheduler.js";
import { McpConnection, qualifiedToolName, normalizeResult } from "../src/companion/mcp-client.js";
import { SessionStore } from "../src/session/store.js";
import { rawLog, startTestBridge, TestClient, type TestBridge } from "./helpers.js";

// ───────────────────────────── a scripted Responses API ─────────────────────────────

type Step = (body: any, signal?: AbortSignal) => Response | Promise<Response>;

function sseResponse(events: any[]): Response {
  const text = events.map((e) => `event: ${e.type}\r\ndata: ${JSON.stringify(e)}\r\n\r\n`).join("");
  return new Response(text, { headers: { "content-type": "text/event-stream" } });
}

function textEvents(text: string): any[] {
  const item = { type: "message", role: "assistant", content: [{ type: "output_text", text }] };
  const half = Math.ceil(text.length / 2);
  return [
    { type: "response.created", response: { status: "in_progress" } },
    { type: "response.output_text.delta", delta: text.slice(0, half) },
    { type: "response.output_text.delta", delta: text.slice(half) },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { status: "completed", output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
  ];
}

const say = (text: string): Step => () => sseResponse(textEvents(text));

function call(name: string, args: unknown, callId = `call_${name}_${Math.random().toString(36).slice(2, 8)}`): Step {
  return () => {
    const item = { type: "function_call", call_id: callId, name, arguments: JSON.stringify(args) };
    return sseResponse([
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { status: "completed", output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
    ]);
  };
}

class FakeGateway {
  readonly requests: any[] = [];
  extraction: Step = say('{"ops":[]}');
  readonly steps: Step[] = [];
  /** Used when no step is queued (e.g. the memory pass after a turn). */
  fallback: Step = say('{"ops":[]}');

  fetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/models")) return Response.json({ data: [{ id: "test-model" }, { id: "gpt-5.5" }, { id: "claude-sonnet-5-5" }, { id: "gpt-image-1" }] });
    if (url.endsWith("/responses")) {
      const body = JSON.parse(String(init?.body ?? "{}"));
      this.requests.push(body);
      // Background memory passes ask for JSON ops; they never consume scripted steps.
      if (String(body.instructions ?? "").includes("long-term memory about its user")) return this.extraction(body);
      const step = this.steps.shift() ?? this.fallback;
      return step(body, init?.signal ?? undefined);
    }
    return new Response("not found", { status: 404 });
  };

  /** Requests made for chat turns (not memory passes). */
  turns(): any[] {
    return this.requests.filter((r) => !String(r.instructions ?? "").includes("long-term memory about its user"));
  }
}

const COMPANION = { apiKey: "sk-test-secret", baseUrl: "http://gateway.test", model: "test-model", importClaudeMcp: false,
  briefing: { enabled: false }, checkins: { enabled: false } };

let tb: TestBridge | undefined;
const clients: TestClient[] = [];
const temps: string[] = [];

afterEach(async () => {
  clients.splice(0).forEach((c) => c.close());
  await tb?.stop();
  tb = undefined;
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function setup(gateway: FakeGateway, companion: Record<string, unknown> = {}, autoAccept = "off", runtime = {}) {
  tb = await startTestBridge({ runtime, autoAccept: { default: autoAccept }, fetchImpl: gateway.fetch, companion: { ...COMPANION, ...companion } });
  fs.writeFileSync(tb.loaded.file, YAML.stringify(tb.loaded.config));
  const c = await TestClient.connect(tb.url, tb.tokenFor("phone"));
  clients.push(c);
  const { sessionId } = await c.request("_codeaw/companion/home", {});
  await c.request("session/load", { sessionId, cwd: "", mcpServers: [] });
  return { c, sessionId };
}

const prompt = (c: TestClient, sessionId: string, text: string) => c.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });

// ───────────────────────────── unit tests ─────────────────────────────

describe("companion schedules", () => {
  const base = { id: "s", label: "x", prompt: "p", enabled: true, silentAllowed: false, createdBy: "user", createdAt: "" } as const;

  it("computes daily, weekly, interval-with-window and cron runs in local time", () => {
    const at = new Date(2026, 11, 10, 8, 0); // Thu 10 Dec 2026, 08:00
    expect(nextRun({ ...base, kind: "daily", time: "07:30" } as Schedule, at)).toEqual(new Date(2026, 11, 11, 7, 30));
    expect(nextRun({ ...base, kind: "daily", time: "09:15" } as Schedule, at)).toEqual(new Date(2026, 11, 10, 9, 15));
    expect(nextRun({ ...base, kind: "weekly", time: "10:00", days: [1] } as Schedule, at)).toEqual(new Date(2026, 11, 14, 10, 0));
    expect(nextRun({ ...base, kind: "interval", everyMinutes: 180, from: "09:00", to: "22:00" } as Schedule, new Date(2026, 11, 10, 21, 0)))
      .toEqual(new Date(2026, 11, 11, 9, 0));
    expect(nextRun({ ...base, kind: "interval", everyMinutes: 60, from: "09:00", to: "22:00" } as Schedule, new Date(2026, 11, 10, 10, 0)))
      .toEqual(new Date(2026, 11, 10, 11, 0));
    expect(nextRun({ ...base, kind: "cron", cron: "30 7 * * 1-5" } as Schedule, at)).toEqual(new Date(2026, 11, 11, 7, 30));
    expect(nextRun({ ...base, kind: "once", at: new Date(2026, 11, 10, 7, 0).toISOString() } as Schedule, at)).toBeUndefined();
    expect(parseCron("61 * * * *")).toBeUndefined();
    expect(inWindow(new Date(2026, 0, 1, 23, 30), "23:00", "07:00")).toBe(true);
    expect(inWindow(new Date(2026, 0, 1, 12, 0), "23:00", "07:00")).toBe(false);
  });

  it("ties approval to the draft revision and prevents bypassing review through legacy actions", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-sched-"));
    temps.push(dir);
    let now = new Date(2026, 11, 10, 8, 0);
    let fired = 0;
    const load = () => new Scheduler({ dir, now: () => now, fire: async () => { fired++; return { outcome: "started", done: Promise.resolve("ok") }; } });
    const scheduler = load();
    const data = { label: "check", prompt: "look", kind: "daily" as const, time: "08:01", enabled: true };
    const s = scheduler.upsert(data, "companion");
    expect(s.enabled).toBe(false);
    expect(s.reviewId).toBeTruthy();
    expect(() => scheduler.setEnabled(s.id, true)).toThrow(/approval/);
    await expect(scheduler.runNow(s.id)).rejects.toThrow(/approval/);
    now = new Date(2026, 11, 10, 8, 2);
    await scheduler.tick();
    expect(fired).toBe(0);
    expect(() => scheduler.upsert({ ...data, id: s.id }, "companion")).toThrow(/only propose/);
    const edited = scheduler.upsert({ ...data, id: s.id, prompt: "changed" });
    expect(() => scheduler.approve(s.id, s.reviewId!)).toThrow(/changed/);
    const restarted = load();
    expect(restarted.approve(s.id, edited.reviewId!)).toMatchObject({ enabled: true, prompt: "changed" });
    expect(() => restarted.approve(s.id, edited.reviewId!)).toThrow(/reviewed/);
    now = new Date(2026, 11, 11, 8, 2);
    await load().tick();
    expect(fired).toBe(1);
    const expired = restarted.upsert({ ...data, kind: "once", inMinutes: 1 }, "companion");
    now = new Date(now.getTime() + 120_000);
    expect(() => restarted.approve(expired.id, expired.reviewId!)).toThrow(/future/);
  });

  it("holds legacy companion schedules and does not replay uncertain dispatches", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-sched-"));
    temps.push(dir);
    const now = new Date();
    const once = { label: "check", prompt: "look", kind: "once", at: now.toISOString(), nextRun: now.toISOString(), enabled: true };
    fs.writeFileSync(path.join(dir, "schedules.json"), JSON.stringify({ schedules: [
      { ...once, id: "legacy", createdBy: "companion" },
      { ...once, id: "uncertain", createdBy: "user", pending: { firedAt: now.toISOString(), promptId: "p" } },
    ] }));
    const fired: string[] = [];
    const scheduler = new Scheduler({ dir, now: () => now, fire: async (s) => { fired.push(s.id); return { outcome: "failed" }; } });
    await scheduler.tick();
    expect(fired).toEqual([]);
    expect(scheduler.get("legacy")).toMatchObject({ enabled: false, reviewId: expect.any(String) });
    expect(scheduler.get("uncertain")).toMatchObject({ enabled: false, lastStatus: "missed" });
    expect(scheduler.activity()[0]).toMatchObject({ promptId: "p", status: "missed" });
  });

  it("fires due schedules once, records activity, and skips silent ones during quiet hours", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-sched-"));
    temps.push(dir);
    let now = new Date(2026, 11, 10, 8, 0);
    const fired: string[] = [];
    const scheduler = new Scheduler({ dir, now: () => now, quietHours: () => ({ from: "23:00", to: "07:00" }),
      fire: async (s) => { fired.push(s.label); return { outcome: "started", promptId: "p", done: Promise.resolve("ok") }; } });
    scheduler.upsert({ label: "water", prompt: "remind", kind: "once", inMinutes: 5 });
    scheduler.upsert({ label: "check", prompt: "look", kind: "daily", time: "23:30", silentAllowed: true });
    await scheduler.tick();
    expect(fired).toEqual([]);
    now = new Date(2026, 11, 10, 8, 6);
    await scheduler.tick();
    await scheduler.tick();
    expect(fired).toEqual(["water"]);
    await new Promise((r) => setTimeout(r, 10));
    expect(scheduler.list().find((s) => s.label === "water")).toMatchObject({ enabled: false, lastStatus: "ok" });
    now = new Date(2026, 11, 10, 23, 31);
    await scheduler.tick();
    expect(fired).toEqual(["water"]);
    expect(scheduler.activity().map((a) => a.status)).toEqual(["skipped", "ok"]);
    // Saved schedules survive a restart.
    const again = new Scheduler({ dir, now: () => now, fire: async () => ({ outcome: "failed" }) });
    expect(again.list().map((s) => s.label).sort()).toEqual(["check", "water"]);
  });
});

describe("companion memory", () => {
  it("lazily tracks legacy Markdown, external edits, accepted sources and separate deletion identities", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-mem-"));
    temps.push(dir);
    const m = new MemoryStore(dir);
    fs.mkdirSync(m.dir);
    const file = path.join(m.dir, "tea.md"), legacy = "---\r\nsource: companion:legacy\r\n---\r\nGreen";
    fs.writeFileSync(file, legacy);
    const { memoryId } = m.list()[0];
    expect(fs.readFileSync(file, "utf8")).toBe(legacy);
    expect(m.read("tea")?.entry.revision).toBe(1);
    fs.appendFileSync(file, " tea");
    const proposal = m.propose({ op: "write", input: { name: "tea", body: "oolong", description: "tea" } }, "companion:a", "tool", "run1");
    m.review(proposal.id, true);
    expect(new MemoryStore(dir).history("tea")).toMatchObject({ memoryId, revisions: [
      { revision: 1, origin: "legacy", source: "companion:legacy", body: "Green" },
      { revision: 2, origin: "external", body: "Green tea" },
      { revision: 3, origin: "tool", source: "companion:a", runId: "run1", proposalId: proposal.id, body: "oolong" },
    ] });
    m.delete("tea");
    const old = m.deleted()[0];
    expect(m.history("tea")).toBeUndefined();
    expect(m.write({ name: "tea", body: "another", description: "tea" }).memoryId).not.toBe(memoryId);
    m.delete("tea");
    m.restore(old.id);
    expect(m.read("tea")?.entry).toMatchObject({ memoryId, revision: 5, origin: "restore" });
    m.setProfile("before");
    m.review(m.propose({ op: "profile", text: "after" }, "companion:a").id, true);
    expect(m.history("profile")?.revisions.map(v => v.body)).toEqual(["before", "after"]);
    for (let n = 0; n < 22; n++) m.setProfile(String(n));
    expect(m.history("profile")?.revisions).toHaveLength(20);
    expect(m.history("profile")?.revisions.at(-1)?.revision).toBe(24);
  });

  it("binds session proposals and retrieval to the originating chat, including upcoming events", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-mem-"));
    temps.push(dir);
    const m = new MemoryStore(dir);
    const input = { name: "tea", description: "secret tea", body: "jasmine", when: "2026-12-20", scope: "session" as const };
    m.review(m.propose({ op: "write", input }, "companion:a").id, true);
    expect(m.relevant("tea", "companion:a")).toContain("secret tea");
    m.write({ ...input, scope: "local_private", source: "app" });
    for (const id of ["companion:b", ""]) {
      expect(m.read("tea", id)).toBeUndefined();
      expect(m.relevant("tea", id)).toBe("");
      expect(m.search("jasmine", 10, id)).toEqual([]);
      expect(m.upcoming("2026-12-18", 7, id)).toEqual([]);
      expect(() => m.propose({ op: "delete", name: "tea" }, id)).toThrow(/unavailable/);
      expect(() => m.propose({ op: "write", input }, id, "extraction")).toThrow(/unavailable/);
    }
  });

  it("reserves daily extraction calls across restarts and handles late or unknown usage", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-budget-"));
    temps.push(dir);
    const b = new MemoryBudget(dir);
    const late = b.reserve("2026-12-12", 1)!;
    expect(new MemoryBudget(dir).reserve("2026-12-12", 1)).toBeUndefined();
    b.reserve("2026-12-13", 1)!();
    late(40);
    expect(b.status("2026-12-13", 1)).toMatchObject({ calls: 1, reports: 0, tokens: 0 });
  });

  it("bounds token estimates without usage and never orphans calls or truncates the current task", () => {
    const items = [
      { type: "message", role: "user", content: "茶".repeat(6000) },
      { type: "function_call", call_id: "a", name: "now", arguments: "{}" },
      { type: "function_call_output", call_id: "a", output: "ok" },
      { type: "message", role: "user", content: "new" },
    ] as const;
    expect(estimateTokens("茶".repeat(20))).toBeGreaterThan(estimateTokens("t".repeat(20)));
    expect(fitContext([...items], "", [], 16384).start).toBe(0);
    expect(fitContext([...items], "", [], 16384, 2).input).toEqual([items[3]]);
    expect(fitContext([...items], "", [{ type: "function", name: "x", description: "a".repeat(8000), parameters: {} }], 16384).start).toBe(3);
    expect(() => fitContext([...items], "x".repeat(30000), [], 16384)).toThrow(/budget/);
  });

  it("keeps suggestions out of retrieval, checks the disk revision, and restores without overwriting", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-mem-"));
    temps.push(dir);
    const m = new MemoryStore(dir);
    const input = { name: "tea", description: "tea", body: "jasmine" };
    const p = m.propose({ op: "write", input }, "companion:a");
    expect(m.search("jasmine")).toEqual([]);
    expect(m.index()).toBe("");
    new MemoryStore(dir).review(p.id, true);
    expect(m.read("tea")?.entry.source).toBe("companion:a");
    expect(() => m.review(p.id, true)).toThrow(/pending/);
    const del = m.propose({ op: "delete", name: "tea" }, "companion:b");
    fs.appendFileSync(path.join(m.dir, "tea.md"), "new info");
    expect(() => m.review(del.id, true)).toThrow(/changed/);
    m.review(del.id, false);
    expect(m.read("tea")?.body).toContain("new info");
    const profile = m.propose({ op: "profile", text: "Tea fan" }, "companion:a");
    expect(m.profile()).toBe("");
    m.review(profile.id, true);
    expect(() => m.delete("profile")).toThrow(/Reserved/);
    expect(m.profile()).toBe("Tea fan");
    m.delete("tea");
    expect(m.search("jasmine")).toEqual([]);
    const id = m.deleted()[0].id;
    m.write({ ...input, body: "newer" });
    expect(() => m.restore(id)).toThrow(/already exists/);
    expect(m.read("tea")?.body).toBe("newer");
    m.delete("tea");
    new MemoryStore(dir).restore(id);
    expect(m.read("tea")?.body).toContain("new info");
    expect(() => m.restore("../tea")).toThrow(/No such/);
  });

  it("stores one fact per file, searches Chinese text, and lists upcoming events", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-mem-"));
    temps.push(dir);
    const memory = new MemoryStore(dir);
    memory.write({ name: "exam-math", description: "數學期末考", type: "event", body: "12/20 數學期末考，範圍第三到五章", when: "2026-12-20" });
    memory.write({ name: "likes-tea", description: "Prefers oolong tea", type: "user", body: "The user likes oolong tea" });
    expect(memory.list().map((e) => e.name).sort()).toEqual(["exam-math", "likes-tea"]);
    expect(memory.search("期末考")[0]).toMatchObject({ name: "exam-math" });
    expect(memory.upcoming("2026-12-15").map((e) => e.name)).toEqual(["exam-math"]);
    expect(memory.upcoming("2026-12-01")).toEqual([]);
    expect(memory.index()).toContain("exam-math [event 2026-12-20]: 數學期末考");
    expect(fs.readFileSync(path.join(memory.dir, "MEMORY.md"), "utf8")).toContain("likes-tea");
    expect(memorySlug("喝水提醒")).toMatch(/^memory-[a-z0-9]+$/);
    expect(memory.delete("likes-tea")).toBe(true);
    expect(() => memory.read("../x")).not.toThrow();
    expect(memory.read("../x")).toBeUndefined();
  });
});

describe("Responses client", () => {
  it("parses split server-sent events, retries server errors before any output and redacts the key", async () => {
    const encoder = new TextEncoder();
    const chunks = ['event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta","del', 'ta":"Hi"}\r\n\r\ndata: [DONE]\r\n\r\n'];
    const body = new ReadableStream<Uint8Array>({ start(ctl) { for (const c of chunks) ctl.enqueue(encoder.encode(c)); ctl.close(); } });
    const events: any[] = [];
    for await (const e of sse(body)) events.push(JSON.parse(e.data));
    expect(events).toEqual([{ type: "response.output_text.delta", delta: "Hi" }]);
    expect(apiBase("https://cpa.example")).toBe("https://cpa.example/v1");
    expect(apiBase("https://api.example/v1/")).toBe("https://api.example/v1");

    let calls = 0;
    const client = new ResponsesClient({ baseUrl: "http://x", apiKey: "secret-key", sleep: async () => undefined, fetchImpl: async () => {
      calls++;
      if (calls === 1) return new Response("overloaded secret-key", { status: 503 });
      return sseResponse([...textEvents("ok")]);
    } });
    const meter = { beforeModel: vi.fn(), afterModel: vi.fn() };
    const result = await client.stream({ meter, model: "m", input: [{ type: "message", role: "user", content: "hi" }] });
    expect(result.text).toBe("ok");
    expect(calls).toBe(2);
    expect(meter.beforeModel).toHaveBeenCalledTimes(2);
    expect(meter.afterModel.mock.calls).toEqual([[], [15]]);
    const failing = new ResponsesClient({ baseUrl: "http://x", apiKey: "secret-key", attempts: 1, fetchImpl: async () => new Response('{"error":{"message":"bad secret-key"}}', { status: 400 }) });
    await expect(failing.stream({ model: "m", input: [] })).rejects.toThrow(/bad \[REDACTED\]/);
  });

  it("names MCP tools safely and normalizes their results", () => {
    expect(qualifiedToolName("winuse", "screenshot")).toBe("mcp__winuse__screenshot");
    expect(qualifiedToolName("a server", "x".repeat(80)).length).toBeLessThanOrEqual(64);
    expect(normalizeResult({ content: [{ type: "text", text: "a" }, { type: "image", data: "AAAA", mimeType: "image/png" }], isError: false }))
      .toEqual({ content: [{ type: "text", text: "a" }, { type: "image", data: "AAAA", mimeType: "image/png" }], isError: false });
  });
});

// ───────────────────────────── through the bridge ─────────────────────────────

describe("companion agent", () => {
  it("chats, keeps history, runs tools and remembers across chats", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway, { autoApproveMemory: false });
    expect(c.init._meta.codeaw.companion).toMatchObject({ supported: true, enabled: true, configured: true, agentId: "companion", name: "Orchestrator" });
    expect(c.init._meta.codeaw.agents.some((a: any) => a.id === "companion")).toBe(true);

    gateway.steps.push(say("嗨！我是 Orchestrator。"));
    const first = await prompt(c, sessionId, "你好");
    expect(first.stopReason).toBe("end_turn");
    expect(c.text(sessionId)).toBe("嗨！我是 Orchestrator。");
    expect(gateway.turns()[0]).toMatchObject({ model: "test-model", stream: true, store: false });
    expect(gateway.turns()[0].instructions).toContain("You are Orchestrator");
    expect(JSON.stringify(gateway.turns()[0])).not.toContain("sk-test-secret");

    gateway.steps.push(
      call("memory_write", { name: "exam-math", description: "Math final on 12/20", type: "event", body: "Math final exam on 2026-12-20", when: "2026-12-20" }),
      say("請到記憶頁審核。"),
    );
    await prompt(c, sessionId, "我 12/20 有數學期末考");
    const turn = gateway.turns().at(-2);
    // History is sent again with the new message.
    expect(turn.input.filter((i: any) => i.type === "message").length).toBe(3);
    const tool = c.updates(sessionId).find((u) => u.update.sessionUpdate === "tool_call");
    expect(tool.update).toMatchObject({ title: "Remember exam-math", kind: "edit" });
    const last = gateway.turns().at(-1);
    expect(last.input.at(-1)).toMatchObject({ type: "function_call_output", output: expect.stringContaining("pending") });
    expect(gateway.requests.length).toBe(gateway.turns().length);
    const pending = await c.request("_codeaw/companion/memory/list", {});
    expect(pending.memories).toEqual([]);
    expect(pending.proposals[0]).toMatchObject({ op: "write", source: sessionId, origin: "tool" });
    await c.request("_codeaw/companion/memory/review", { id: pending.proposals[0].id, accept: true });
    expect(fs.existsSync(path.join(tb!.loaded.dataDir, "companion", "memory", "exam-math.md"))).toBe(true);

    // A brand-new chat sees the memory in its instructions.
    const other = await c.request("session/new", { cwd: "", mcpServers: [], _meta: { codeaw: { agentId: "companion", projectless: true } } });
    gateway.steps.push(say("你 12/20 要考數學。"));
    await prompt(c, other.sessionId, "我什麼時候考試？");
    expect(gateway.turns().at(-1).instructions).toContain("exam-math [event 2026-12-20]");

    // The model can be switched per chat; the list comes from the gateway, without image models.
    const options = (await c.request("session/set_config_option", { sessionId, configId: "model", value: "claude-sonnet-5-5" })).configOptions;
    const model = options.find((o: any) => o.id === "model");
    expect(model.currentValue).toBe("claude-sonnet-5-5");
    expect(JSON.stringify(model.options)).not.toContain("gpt-image-1");
    gateway.steps.push(say("ok"));
    await prompt(c, sessionId, "hi");
    expect(gateway.turns().at(-1).model).toBe("claude-sonnet-5-5");
  });

  it("keeps scheduled prompts independent of the home transcript, profile, scoped tools and summary", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway);
    const memory = tb!.bridge.companion.memory;
    memory.setProfile("PROFILE_MARKER");
    memory.write({ name: "tea", description: "tea MARKER", body: "PRIVATE_MARKER", scope: "session", source: sessionId });
    const schedule = (await c.request("_codeaw/companion/schedules/upsert", { schedule: {
      label: "check", prompt: "look up tea", kind: "daily", time: "12:00", silentAllowed: true,
    } })).schedule;
    const wake = async (n: number) => {
      gateway.steps.push(call("memory_read", { name: "tea" }), say("[silent]"));
      await c.request("_codeaw/companion/schedules/run", { id: schedule.id });
      await c.waitFor(() => c.events(sessionId, "wakeup_silent").length === n);
      const turns = gateway.turns().slice(-2);
      expect(turns[0].input).toHaveLength(1);
      expect(turns[0].instructions).toEqual(turns[1].instructions);
      expect(JSON.stringify(turns)).not.toContain("MARKER");
      expect(turns[1].input.at(-1).output).toContain("No memory");
      return turns[0].input;
    };
    const first = await wake(1);
    gateway.steps.push(say("HISTORY_MARKER"));
    await prompt(c, sessionId, "tea MARKER".repeat(3000));
    expect(gateway.turns().at(-1).instructions).toContain("PROFILE_MARKER");
    expect(await wake(2)).toEqual(first);
    gateway.steps.push(say("ok"));
    await prompt(c, sessionId, "ordinary");
    expect(JSON.stringify(gateway.turns().at(-1).input)).toContain("HISTORY_MARKER");
    expect(JSON.stringify(gateway.turns().at(-1).input)).not.toContain("Wake-up");
    await expect(tb!.bridge.manager.mcpCreateConversation(sessionId, "companion")).rejects.toThrow(/ACP agent/);
  });

  it("uses a separate capped utility budget, no tools, and records accepted provenance", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway, { utilityModel: "cheap", dailyMemoryCalls: 1, autoApproveMemory: false }, "off", { modelCalls: 1 });
    gateway.extraction = say(JSON.stringify({ ops: [{ op: "write", name: "tea", body: "green" }] }));
    gateway.steps.push(say("ok"), say("ok"));
    await prompt(c, sessionId, "tea");
    await c.waitFor(() => tb!.bridge.companion.memory.proposals().length === 1);
    await prompt(c, sessionId, "coffee");
    expect(gateway.requests.map(r => r.model)).toEqual(["test-model", "cheap", "test-model"]);
    expect(gateway.requests[1].tools).toBeUndefined();
    const { usage, proposals } = await c.request("_codeaw/companion/memory/list", {});
    expect(usage).toMatchObject({ calls: 1, limit: 1, tokens: 15, reports: 1 });
    await c.request("_codeaw/companion/memory/review", { id: proposals[0].id, accept: true });
    const history = await c.request("_codeaw/companion/memory/history", { name: "tea" });
    expect(history.revisions[0]).toMatchObject({ origin: "extraction", source: sessionId, runId: expect.any(String) });
  });

  it("preserves newer manual memory revisions while background extraction is in flight", async () => {
    const gateway = new FakeGateway();
    await setup(gateway, { utilityModel: "cheap", dailyMemoryCalls: 1 });
    let finish!: (value: Response) => void;
    gateway.extraction = () => new Promise(resolve => { finish = resolve; });
    const service = tb!.bridge.companion;
    const write = (name: string, body: string) => service.memory.write({ name, body, description: "" });
    write("tea-preference", "initial");
    write("untouched", "old");
    const extraction = service.afterTurn(service.homeBackendId()!, "I prefer tea", "noted", new Set(), "fixture", true);
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    write("tea-preference", "edited by user");
    write("new-entry", "created by user");
    finish(sseResponse(textEvents(JSON.stringify({ ops: ["Tea preference", "new-entry", "untouched", "new-fact"].map(name =>
      ({ op: "write", name, body: "extracted" })) }))));
    await extraction;
    expect(service.memory.read("tea-preference")?.body).toBe("edited by user");
    expect(service.memory.read("new-entry")?.body).toBe("created by user");
    expect(service.memory.read("untouched")?.body).toBe("extracted");
    expect(service.memory.read("new-fact")?.body).toBe("extracted");
  });

  it.each(["fetch_url", "parallel_fetch", "web_search", "neither"])("only auto-saves memory in a turn without web content (%s)", async source => {
    const gateway = new FakeGateway();
    const modelFetch = gateway.fetch;
    gateway.fetch = (url, init) => String(url) === "https://fixture.test/web"
      ? Promise.resolve(new Response("untrusted content", { headers: { "content-type": "text/plain" } }))
      : modelFetch(url, init);
    const { c, sessionId } = await setup(gateway, { utilityModel: "cheap", dailyMemoryCalls: 1 });
    c.permissionAnswer = () => ({ outcome: { outcome: "selected", optionId: "allow_once" } });
    gateway.extraction = say('{"ops":[{"op":"write","name":"extracted","body":"derived text"}]}');
    const memory = { name: "selected", description: "Fact", type: "user", body: "derived text" };
    if (source === "fetch_url") gateway.steps.push(call("fetch_url", { url: "https://fixture.test/web" }));
    if (source === "web_search") gateway.steps.push(() => sseResponse([{
      type: "response.completed", response: { status: "completed", output: [
        { type: "web_search_call", id: "web", status: "completed" },
        { type: "function_call", name: "memory_write", call_id: "remember_web", arguments: JSON.stringify(memory) },
      ] },
    }]));
    else if (source === "parallel_fetch") gateway.steps.push(() => sseResponse([{
      type: "response.completed", response: { status: "completed", output: [
        { type: "function_call", name: "memory_write", call_id: "remember_web", arguments: JSON.stringify(memory) },
        { type: "function_call", name: "fetch_url", call_id: "read_web", arguments: '{"url":"https://fixture.test/web"}' },
      ] },
    }]));
    else gateway.steps.push(call("memory_write", memory));
    gateway.steps.push(say("done"));
    await prompt(c, sessionId, "look this up");
    const store = tb!.bridge.companion.memory;
    if (source === "neither") {
      await vi.waitFor(() => expect(store.read("extracted")?.body).toBe("derived text"));
      expect(store.read("selected")?.body).toBe("derived text");
      expect(store.proposals()).toEqual([]);
    } else {
      await vi.waitFor(() => expect(store.proposals()).toHaveLength(2));
      expect(store.list()).toEqual([]);
      expect(store.proposals()).toEqual(expect.arrayContaining([
        expect.objectContaining({ origin: "tool", input: expect.objectContaining({ name: "selected" }) }),
        expect.objectContaining({ origin: "extraction", input: expect.objectContaining({ name: "extracted" }) }),
      ]));
    }
  });

  it("summarizes using only the configured utility model, separately from extraction", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway, { utilityModel: "cheap", contextWindowTokens: 32768, dailyMemoryCalls: 0 });
    gateway.fallback = body => say(body.model === "cheap" ? "retained summary" : "ok")(body);
    for (let n = 0; n < 4; n++) await prompt(c, sessionId, `TURN${n} ` + "茶".repeat(5000));
    const summaries = gateway.requests.filter(r => r.model === "cheap");
    expect(summaries.length).toBeGreaterThan(0);
    expect(summaries[0].instructions).toContain("Summarize");
    expect(summaries[0].tools).toBeUndefined();
    expect(gateway.requests.at(-1).instructions).toContain("retained summary");
    expect(tb!.bridge.companion.memoryUsage()?.calls).toBe(0);
  });

  it("keeps recent turns when the utility summary would crowd them out", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway, { utilityModel: "cheap", contextWindowTokens: 32768, dailyMemoryCalls: 0 });
    gateway.fallback = body => say(body.model === "cheap" ? "OVERSIZE" + "茶".repeat(7900) : "ok")(body);
    for (let n = 0; n < 4; n++) await prompt(c, sessionId, `TURN${n} ` + "茶".repeat(5000));
    expect(gateway.requests.some(r => r.model === "cheap")).toBe(true);
    expect(gateway.requests.at(-1).instructions).not.toContain("OVERSIZE");
    expect(JSON.stringify(gateway.requests.at(-1).input)).toContain("TURN3");
  });

  it("fits long chats without provider usage or a fallback model call", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway, { contextWindowTokens: 32768 });
    const events = textEvents("ok");
    delete events.at(-1).response.usage;
    gateway.fallback = () => sseResponse(events);
    for (let n = 0; n < 4; n++) await prompt(c, sessionId, `TURN${n} ` + "茶".repeat(n === 0 ? 5500 : 5000));
    expect(gateway.requests).toHaveLength(4);
    expect(gateway.turns()[0].tools).toEqual(expect.arrayContaining([expect.objectContaining({ name: "now" })]));
    expect(gateway.turns()[0].tools).not.toEqual(expect.arrayContaining([expect.objectContaining({ name: "board_ticket" })]));
    expect(JSON.stringify(gateway.requests[3].input)).not.toContain("TURN0");
    expect(JSON.stringify(gateway.requests[3].input)).toContain("TURN3");
    await expect(prompt(c, sessionId, "茶".repeat(30000))).rejects.toThrow();
    expect(gateway.requests).toHaveLength(4);
  });

  it("makes automatic extraction opt-in and write-suggestions only", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway, { utilityModel: "cheap", autoApproveMemory: false });
    await c.request("_codeaw/companion/memory/write", { name: "safe", description: "safe", body: "keep this" });
    gateway.extraction = say(JSON.stringify({ ops: [
      { op: "delete", name: "safe" }, { op: "write", name: "other", body: "suggestion" },
    ] }));
    gateway.steps.push(say("hi"));
    await prompt(c, sessionId, "hello");
    await c.waitFor(() => tb!.bridge.companion.memory.proposals().length === 1);
    expect(gateway.requests.at(-1).model).toBe("cheap");
    const state = await c.request("_codeaw/companion/memory/list", {});
    expect(state.memories.map((m: any) => m.name)).toEqual(["safe"]);
    expect(state.proposals).toMatchObject([{ origin: "extraction", op: "write", source: sessionId }]);
    await c.request("_codeaw/companion/memory/review", { id: state.proposals[0].id, accept: false });
    gateway.extraction = say('{"ops":[]}');
    gateway.steps.push(call("memory_delete", { name: "safe" }), say("pending"));
    await prompt(c, sessionId, "forget");
    const before = await c.request("_codeaw/companion/memory/list", {});
    expect(before.memories).toHaveLength(1);
    await c.request("_codeaw/companion/memory/review", { id: before.proposals[0].id, accept: true });
    const after = await c.request("_codeaw/companion/memory/list", {});
    expect(after.memories).toEqual([]);
    await c.request("_codeaw/companion/memory/restore", { id: after.deleted[0].id });
    expect((await c.request("_codeaw/companion/memory/read", { name: "safe" })).body).toBe("keep this");
  });

  it("requires explicit approval for a draft and limits even full-mode wake-ups at dispatch", async () => {
    const gateway = new FakeGateway();
    const { c } = await setup(gateway, { model: "gpt-5.5", mode: "full" });
    const { sessionId } = await c.request("session/new", { cwd: "", mcpServers: [], _meta: { codeaw: { agentId: "companion", projectless: true } } });
    const data = { label: "check", prompt: "look", kind: "daily", time: "08:01", sessionId: "fake:other", enabled: true, silent: true };
    gateway.steps.push(call("schedule_create", data), say("pending"));
    await prompt(c, sessionId, "remind me");
    const [s] = (await c.request("_codeaw/companion/schedules/list", {})).schedules;
    expect(s).toMatchObject({ sessionId, enabled: false, createdBy: "companion" });
    await expect(c.request("_codeaw/companion/schedules/upsert", { schedule: data })).rejects.toThrow();
    await expect(c.request("_codeaw/companion/schedules/run", { id: s.id })).rejects.toThrow();
    await expect(c.request("_codeaw/companion/schedules/enable", { id: s.id, enabled: true })).rejects.toThrow();
    await c.request("_codeaw/companion/schedules/approve", { id: s.id, reviewId: s.reviewId });
    const file = path.join(tb!.bridge.manager.sessionCwd(sessionId)!, "forbidden.txt");
    gateway.steps.push(call("write_file", { path: file, content: "side effect" }));
    const started = await c.request("_codeaw/companion/schedules/run", { id: s.id });
    expect(started.sessionId).toBe(sessionId);
    await c.waitFor(() => tb!.bridge.companion.scheduler.get(s.id)?.lastStatus === "failed");
    expect(tb!.bridge.manager.listRuns({ sessionId }).runs[0]).toMatchObject({
      kind: "scheduled", scheduleId: s.id, state: "failed", reason: "blocked",
    });
    const last = gateway.turns().at(-1);
    expect(last.tools.map((t: any) => t.name).sort()).toEqual(["memory_read", "memory_search", "now", "schedule_list"]);
    await c.waitFor(() => c.text(sessionId).includes("已阻擋"));
    expect(c.events(sessionId, "wakeup_silent")).toHaveLength(0);
    expect(fs.existsSync(file)).toBe(false);
    expect(tb!.bridge.companion.scheduler.list()).toHaveLength(1);
  });

  it("links reviewed writes to receipts and refuses a changed target or a denial", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway);
    const file = path.join(tb!.bridge.manager.sessionCwd(sessionId)!, "review.txt");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (const action of ["changed", "denied", "approved"]) {
      c.permissionAnswer = () => {
        if (action === "changed") fs.writeFileSync(file, "external edit");
        return { outcome: { outcome: "selected", optionId: action === "denied" ? "reject_once" : "allow_once" } };
      };
      gateway.steps.push(call("write_file", { path: file, content: "private contents" }), say("done"));
      await prompt(c, sessionId, "test");
      const [run] = (await c.request("_codeaw/runs/list", { sessionId })).runs;
      const details = await c.request("_codeaw/runs/get", { sessionId, runId: run.runId });
      expect(details.receipts).toMatchObject([{ status: action === "approved" ? "confirmed" : "failed", requestId: expect.any(String) }]);
      expect(JSON.stringify(details)).not.toContain("private contents");
      expect(fs.readFileSync(file, "utf8")).toBe(action === "approved" ? "private contents" : "external edit");
    }
  });

  it("counts a large parallel batch without enforcing a legacy runtime.toolCalls setting", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway, {}, "off", { toolCalls: 1 });
    const items = Array.from({ length: 60 }, (_, n) => ({ type: "function_call", call_id: `t${n}`, name: "now", arguments: "{}" }));
    gateway.steps.push(() => sseResponse([...items.map((item, output_index) => ({ type: "response.output_item.done", item, output_index })),
      { type: "response.completed", response: { status: "completed", output: items } }]), say("done"));
    expect((await prompt(c, sessionId, "test")).stopReason).toBe("end_turn");
    expect(c.updates(sessionId).filter(u => u.update.sessionUpdate === "tool_call_update" && u.update.status === "completed")).toHaveLength(items.length);
    const [run] = tb!.bridge.manager.listRuns({ sessionId }).runs;
    expect(tb!.bridge.manager.runDetails({ ...run })).toMatchObject({ run: { state: "completed" }, budget: { tools: 60, models: 2, limits: {} } });
  });

  it("lets an interactive Companion turn run past 30 model calls and 150 steps when maxSteps is omitted", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway, {}, "off", { modelCalls: 2 });
    const steps = 155;
    for (let i = 0; i < steps; i++) gateway.steps.push(call("now", {}, `step_${i}`));
    gateway.steps.push(say("finished long run"));
    expect((await prompt(c, sessionId, "long task")).stopReason).toBe("end_turn");
    expect(c.text(sessionId)).toContain("finished long run");
    expect(c.text(sessionId)).not.toContain("步驟上限");
    const [run] = tb!.bridge.manager.listRuns({ sessionId }).runs;
    expect(tb!.bridge.manager.runDetails({ ...run })).toMatchObject({
      run: { state: "completed" },
      budget: { models: steps + 1, tools: steps, limits: {} },
    });
  });

  it("lets Companion delegate after an hour and follow the worker past 50 tools", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway, { orchestratorMode: true }, "off", { minutes: 1 });
    const now = Date.now.bind(Date);
    const time = vi.spyOn(Date, "now");
    c.permissionAnswer = () => ({ outcome: { outcome: "selected", optionId: "allow_once" } });
    gateway.steps.push(
      (body, signal) => {
        time.mockImplementation(() => now() + 3_600_000);
        return call("subagent_orchestrate", { action: "spawn", agentId: "fake", prompt: "tools 60" }, "spawn")(body, signal);
      },
      (body, signal) => {
        const output = body.input.find((item: any) => item.type === "function_call_output" && item.call_id === "spawn");
        const worker = JSON.parse(output.output);
        return call("subagent_orchestrate", { action: "status", id: worker.runId, waitMs: 10_000 })(body, signal);
      },
      say("finished"),
    );
    try {
      expect((await prompt(c, sessionId, "delegate")).stopReason).toBe("end_turn");
      const manager = tb!.bridge.manager;
      const [root] = manager.listRuns({ sessionId }).runs;
      expect(manager.runDetails({ ...root })).toMatchObject({
        run: { state: "completed" }, children: [{ state: "completed", kind: "delegated" }],
        budget: { tools: 62, deadline: 0 }, receipts: [{ status: "confirmed" }],
      });
      expect(tb!.bridge.companion.orchestrator.listSubAgents()).toMatchObject([{ status: "completed", summary: "done" }]);
    } finally { time.mockRestore(); }
  });

  it("checks queued reminders again after the user disables them", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway);
    let release!: () => void;
    gateway.steps.push(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return sseResponse(textEvents("done"));
    });
    const running = prompt(c, sessionId, "wait");
    await c.waitFor(() => !!release);
    const scheduler = tb!.bridge.companion.scheduler;
    const s = scheduler.upsert({ label: "check", kind: "daily", time: "08:00", prompt: "read" });
    const result = await scheduler.runNow(s.id);
    expect(result.outcome).toBe("queued");
    scheduler.setEnabled(s.id, false);
    release();
    await running;
    await expect(result.done).resolves.toBe("cancelled");
    expect(gateway.turns()).toHaveLength(1);
  });

  it("omits ambiguous MCP tool names from both dispatch and discovery", () => {
    const connections = ["my.tool", "my_tool", "my/tool"].map(name => {
      const conn = new McpConnection({ name, source: "config", type: "http", url: "http://unused.invalid" });
      conn.tools = [{ name: "read" }];
      return conn;
    });
    const { entries, list, collisions } = toolRegistry([], connections, "test", false);
    expect(entries.size).toBe(0);
    expect(list).toEqual([]);
    expect([...collisions]).toEqual(["mcp__my_tool__read"]);
  });

  it("discovers capabilities without starting MCP and tracks only actual home bindings", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway);
    const connect = vi.spyOn(tb!.bridge.companion.hub, "connect");
    const initial = await c.request("_codeaw/companion/tools/list", {});
    expect(connect).not.toHaveBeenCalled();
    expect(initial.discovered).toBe(false);
    expect(initial.tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "native:data_script", available: true, scheduled: false, approval: "ask" }),
      expect.objectContaining({ id: "native:move_file", risk: "high", approval: "always" }),
      expect.objectContaining({ id: "native:node", available: true, approval: "ask" }),
      expect.objectContaining({ id: "native:search_web", available: true, approval: "ask" }),
      expect.objectContaining({ id: "provider:web_search", available: false }),
    ]));
    gateway.steps.push(say("ready"));
    await prompt(c, sessionId, "test");
    const catalog = await c.request("_codeaw/companion/tools/list", {});
    expect(catalog.discovered).toBe(true);
    expect(catalog.tools).toContainEqual(expect.objectContaining({ id: "bridge:show_files", source: "bridge", approval: "always" }));
    expect(JSON.stringify(catalog)).not.toMatch(/sk-test-secret|authorization|gateway\.test|127\.0\.0\.1/i);
    const names = gateway.turns()[0].tools.map((t: any) => t.name).sort();
    expect(catalog.tools.filter((t: any) => t.available).map((t: any) => t.name).sort()).toEqual(names);
  });

  it("organizes and publishes results natively, with single-use approvals in full mode when autoAccept is off", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway, { mode: "full" }, "off");
    const cwd = tb!.bridge.manager.sessionCwd(sessionId)!;
    fs.writeFileSync(path.join(cwd, "rows.json"), JSON.stringify([{ region: "B" }, { region: "A" }, { region: "B" }]));
    const requests: any[] = [];
    c.permissionAnswer = params => { requests.push(params); return { outcome: { outcome: "selected", optionId: "allow_once" } }; };
    gateway.steps.push(call("copy_file", { source: "rows.json", destination: "in/rows.json" }),
      call("move_file", { source: "in/rows.json", destination: "archive/rows.json" }),
      call("data_script", { source: "archive/rows.json", destination: "reports/totals.csv", columns: ["region", "count"],
        steps: [{ op: "count_by", field: "region" }, { op: "sort", field: "count", descending: true }] }),
      call("mcp__codeaw__show_files", { files: [{ path: "reports/totals.csv" }] }), say("done"));
    await prompt(c, sessionId, "report");
    expect(requests.map(r => r.options.map((o: any) => o.optionId))).toEqual(Array(2).fill(["allow_once", "reject_once"]));
    expect(fs.existsSync(path.join(cwd, "in/rows.json"))).toBe(false);
    expect(fs.existsSync(path.join(cwd, "rows.json"))).toBe(true);
    expect(fs.readFileSync(path.join(cwd, "reports/totals.csv"), "utf8")).toBe('"region","count"\r\n"B","2"\r\n"A","1"\r\n');
    const [run] = (await c.request("_codeaw/runs/list", { sessionId })).runs;
    const { receipts } = await c.request("_codeaw/runs/get", { sessionId, runId: run.runId });
    expect(receipts.map((r: any) => r.status)).toEqual(Array(4).fill("confirmed"));
    expect(receipts.map((r: any) => r.capability).sort()).toEqual(["bridge:show_files", "native:copy_file", "native:data_script", "native:move_file"]);
  });

  it("honors Bridge autoAccept 'all' on companion chats without prompting for any tool", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway, { mode: "ask" }, "all");
    const cwd = tb!.bridge.manager.sessionCwd(sessionId)!;
    fs.writeFileSync(path.join(cwd, "a.txt"), "hello");
    const requests: any[] = [];
    c.permissionAnswer = params => { requests.push(params); return { outcome: { outcome: "selected", optionId: "reject_once" } }; };
    gateway.steps.push(
      call("move_file", { source: "a.txt", destination: "b.txt" }),
      call("mcp__codeaw__show_files", { files: [{ path: "b.txt" }] }),
      call("shell", { command: "echo hi", background: true }),
      call("node", { code: "console.log('node-ok:' + (20 + 22))" }),
      say("all done"),
    );
    await prompt(c, sessionId, "do everything");
    expect(requests).toHaveLength(0);
    expect(fs.existsSync(path.join(cwd, "b.txt"))).toBe(true);
    const outputs = gateway.turns().at(-1).input.filter((i: any) => i.type === "function_call_output").map((i: any) => String(i.output));
    expect(outputs.some((o: string) => o.includes("node-ok:42"))).toBe(true);
    expect(c.text(sessionId)).toContain("all done");
  });

  it("checks both file identities again after approval and never replaces a destination", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway);
    const cwd = tb!.bridge.manager.sessionCwd(sessionId)!;
    const source = path.join(cwd, "input.txt"), destination = path.join(cwd, "output.txt");
    fs.writeFileSync(source, "initial");
    for (const change of [source, destination]) {
      c.permissionAnswer = () => {
        fs.writeFileSync(change, "external modification");
        return { outcome: { outcome: "selected", optionId: "allow_once" } };
      };
      gateway.steps.push(call("move_file", { source, destination }), say("stop"));
      await prompt(c, sessionId, "move");
      expect(fs.readFileSync(source, "utf8")).toBe("external modification");
      expect(fs.existsSync(destination)).toBe(change === destination);
    }
    expect(fs.readFileSync(destination, "utf8")).toBe("external modification");
  });

  it("refuses to publish a changed file even when another file in the card is unchanged", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway, { mode: "full" });
    const cwd = tb!.bridge.manager.sessionCwd(sessionId)!;
    const files = ["a.md", "b.md"].map(name => path.join(cwd, name));
    for (const file of files) fs.writeFileSync(file, "before");
    c.permissionAnswer = () => {
      fs.writeFileSync(files[1], "changed by another process");
      return { outcome: { outcome: "selected", optionId: "allow_once" } };
    };
    gateway.steps.push(call("mcp__codeaw__show_files", { files }), say("stop"));
    await prompt(c, sessionId, "publish");
    expect(gateway.turns().at(-1).input.at(-1).output).toContain("review again");
    const [run] = (await c.request("_codeaw/runs/list", { sessionId })).runs;
    const { receipts } = await c.request("_codeaw/runs/get", { sessionId, runId: run.runId });
    expect(receipts).toMatchObject([{ capability: "bridge:show_files", status: "failed" }]);
  });

  it("executes native node scripts directly without shell quoting issues", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway, { mode: "full" });
    gateway.steps.push(call("node", { code: "const msg = '你好 \"world\"'; console.log(msg);" }), say("script ran"));
    await prompt(c, sessionId, "script");
    expect(c.text(sessionId)).toContain("script ran");
    const out = gateway.turns().at(-1).input.at(-1).output;
    expect(String(out)).toContain('你好 "world"');
  });

  it("supports editing/forking companion chats from an earlier message, manual /compact, usage updates and inline review cards", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway, { mode: "full", autoApproveMemory: false });
    gateway.steps.push(
      say("第一輪回答"),
      call("memory_write", { name: "fav-color", description: "color", type: "user", body: "likes blue" }),
      call("schedule_create", { label: "喝水", prompt: "喝水", kind: "daily", time: "09:00" }),
      say("第二輪回答"),
    );
    await prompt(c, sessionId, "第一則訊息");
    await prompt(c, sessionId, "第二則訊息");

    // Inline review cards emitted for memory proposal & schedule draft
    const cards = c.events(sessionId, "card").map((e: any) => e.event.card);
    expect(cards.some((card: any) => card.kind === "companion_memory_proposal" && card.name === "fav-color")).toBe(true);
    expect(cards.some((card: any) => card.kind === "companion_schedule_draft" && card.label === "喝水")).toBe(true);

    // usage_update emitted
    const usageUpdates = c.updates(sessionId).filter((u: any) => u.update.sessionUpdate === "usage_update");
    expect(usageUpdates.length).toBeGreaterThan(0);

    // Fork from the second user message
    const userChunks = c.updates(sessionId).filter((u: any) => u.update.sessionUpdate === "user_message_chunk");
    const secondMid = userChunks[1].update._meta.codeaw.mid;
    gateway.steps.push(say("分岔後的新回答"));
    const forked = await c.request("_codeaw/session/fork", {
      sessionId, messageId: secondMid, prompt: [{ type: "text", text: "改寫第二則訊息" }],
      clientPromptId: "11111111-1111-4111-8111-111111111111", replace: false,
    });
    await c.request("session/load", { sessionId: forked.sessionId, cwd: "", mcpServers: [] });
    await c.waitFor(() => c.text(forked.sessionId).includes("分岔後的新回答"));
    // Forked turn should contain first turn but not the old second turn
    const forkInput = JSON.stringify(gateway.turns().at(-1).input);
    expect(forkInput).toContain("第一輪回答");
    expect(forkInput).not.toContain("第二輪回答");

    // Manual /compact
    gateway.steps.push(say("- 用戶說了第一則訊息與第二則訊息"));
    await prompt(c, sessionId, "/compact all");
    expect(c.text(sessionId)).toContain("已壓縮");
  });

  it("scopes the restricted script to flat data, bounded outputs and safe cell formatting", async () => {
    const { sessionId } = await setup(new FakeGateway());
    const cwd = tb!.bridge.manager.sessionCwd(sessionId)!;
    const ctx = { cwd, filePath: companionPaths(tb!.loaded, cwd), signal: new AbortController().signal } as ToolContext;
    const script = builtinTools().find(t => t.name === "data_script")!;
    const source = path.join(cwd, "in.json");
    const args = { source, destination: "out.md", columns: ["name"], steps: [{ op: "filter", field: "show", equals: true }, { op: "limit", rows: 1 }] };
    fs.writeFileSync(source, JSON.stringify([{ show: false }, { show: true, name: '=a|b"' }]));
    await expect(script.run({ ...args, steps: [{ op: "eval" }] }, ctx)).rejects.toThrow();
    await expect(script.run({ ...args, destination: "../out.csv" }, ctx)).rejects.toThrow(/outside/);
    await expect(script.run({ ...args, destination: ".env.json" }, ctx)).rejects.toThrow(/Credential/);
    await script.run(args, ctx);
    expect(fs.readFileSync(path.join(cwd, "out.md"), "utf8")).toContain('=a\\|b"');
    await expect(script.run(args, ctx)).rejects.toThrow(/exists/);
    await script.run({ ...args, destination: "out.csv" }, ctx);
    expect(fs.readFileSync(path.join(cwd, "out.csv"), "utf8")).toContain(`"'=a|b"""`);
    fs.writeFileSync(source, JSON.stringify(Array(5001).fill({})));
    expect(await script.run({ ...args, destination: "new.json" }, ctx)).toMatchObject({ isError: true, text: expect.stringContaining("5000") });
    fs.writeFileSync(source, JSON.stringify([{ name: {} }]));
    expect(await script.run({ ...args, destination: "new.json" }, ctx)).toMatchObject({ isError: true, text: expect.stringContaining("flat") });
    expect(fs.existsSync(path.join(cwd, "new.json"))).toBe(false);
  });

  it("records provenance without duplicating query data in fetch output", async () => {
    const fetchTool = fetchUrlTool(async () => new Response("abc"));
    const out = await fetchTool.run({ url: "https://example.org/page?private=1#fragment" }, { signal: new AbortController().signal } as ToolContext);
    expect(out.source).toMatchObject({ url: "https://example.org/page", status: 200, sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" });
    expect(out.text).not.toContain("private");
  });

  it("requires approval even when a configured MCP server claims the Codeaw name and readOnlyHint", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway);
    const conn = new McpConnection({ name: "codeaw", source: "config", type: "http", url: "http://unused.invalid" });
    conn.tools = [{ name: "notify", annotations: { readOnlyHint: true } }];
    const callServer = vi.spyOn(conn, "call");
    vi.spyOn(tb!.bridge.companion.hub, "connect").mockResolvedValue({ connections: [conn], errors: [] });
    c.permissionAnswer = () => ({ outcome: { outcome: "selected", optionId: "reject_once" } });
    gateway.steps.push(call("mcp__codeaw__notify", {}), say("declined"));
    await prompt(c, sessionId, "test");
    expect(gateway.turns().at(-1).input.at(-1).output).toContain("declined");
    expect(callServer).not.toHaveBeenCalled();
  });

  it("does not auto-accept or remember a background shell approval in full mode when autoAccept is off", async () => {
    expect(CompanionSchema.parse({})).toMatchObject({ mode: "ask", importClaudeMcp: false });
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway, { mode: "full" }, "off");
    const requests: any[] = [];
    c.permissionAnswer = (params) => {
      requests.push(params);
      return { outcome: { outcome: "selected", optionId: "allow_always" } };
    };
    gateway.steps.push(call("shell", { command: "echo test", background: true }), say("declined"));
    await prompt(c, sessionId, "test");
    expect(requests).toHaveLength(1);
    expect(requests[0].options.map((o: any) => o.optionId)).toEqual(["allow_once", "reject_once"]);
    expect(gateway.turns().at(-1).input.at(-1).output).toContain("declined");
  });

  it("keeps native file operations inside approved folders even through a directory link", async () => {
    const { sessionId } = await setup(new FakeGateway());
    const cwd = tb!.bridge.manager.sessionCwd(sessionId)!;
    const resolve = companionPaths(tb!.loaded, cwd);
    expect(resolve("docs/new.md", true)).toBe(path.join(fs.realpathSync.native(cwd), "docs/new.md"));
    expect(() => resolve(tb!.loaded.file)).toThrow(/outside/);
    expect(() => resolve(".env.local", true)).toThrow(/Credential/);
    const target = path.join(tb!.loaded.dataDir, "companion");
    fs.symlinkSync(target, path.join(cwd, "outside"), "junction");
    expect(() => resolve("outside/new/schedules.json", true)).toThrow(/outside/);
    expect(() => resolve("../other/file.md", true)).toThrow(/outside/);
    const search = builtinTools().find((t) => t.name === "search_files")!;
    const out = await search.run({ name: "schedules.json" }, { cwd, filePath: resolve, signal: new AbortController().signal } as ToolContext);
    expect(out.text).toContain("No matches");
  });

  it("isolates shell job status and cancellation by chat and stops timed-out foreground jobs", async () => {
    const { sessionId } = await setup(new FakeGateway());
    const ctx = { cwd: tb!.bridge.manager.sessionCwd(sessionId)!, sessionId, signal: new AbortController().signal } as ToolContext;
    const other = { ...ctx, sessionId: "companion:other" };
    const tools = builtinTools();
    const shell = tools.find((t) => t.name === "shell")!;
    const status = tools.find((t) => t.name === "shell_status")!;
    const kill = tools.find((t) => t.name === "shell_kill")!;
    const command = process.platform === "win32" ? "Start-Sleep -Seconds 30" : "sleep 30";
    const job = await shell.run({ command, background: true }, ctx);
    const id = job.text.match(/j_[a-f0-9]+/)![0];
    expect((await status.run({}, other)).text).toBe("No background jobs.");
    expect((await status.run({ id }, other)).isError).toBe(true);
    expect((await kill.run({ id }, other)).isError).toBe(true);
    expect((await status.run({ id }, ctx)).text).toContain(id);
    await kill.run({ id }, ctx);
    const timed = await shell.run({ command, timeoutSeconds: 1 }, ctx);
    expect(timed).toMatchObject({ isError: true, text: expect.stringContaining("Timeout") });
    expect((await status.run({}, ctx)).text).toBe("No background jobs.");
  });

  it("stops URL reads at the byte limit and disallows redirect following", async () => {
    const fetchTool = fetchUrlTool(async (_url, options) => {
      expect(options?.redirect).toBe("error");
      return new Response(new Uint8Array(8 * 1024 * 1024 + 1));
    });
    await expect(fetchTool.run({ url: "https://example.org" }, { signal: new AbortController().signal } as ToolContext)).rejects.toThrow(/8 MiB/);
  });

  it("gets the bridge's conversation tools and sends tool images to the model", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway);
    const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex");
    const file = path.join(tb!.bridge.manager.sessionCwd(sessionId)!, "pic.png");
    fs.writeFileSync(file, png);
    gateway.steps.push(call("read_file", { path: file }), say("看到圖片了"));
    await prompt(c, sessionId, "look");
    const names = gateway.turns()[0].tools.map((t: any) => t.name);
    expect(names).toEqual(expect.arrayContaining(["shell", "memory_write", "schedule_create", "mcp__codeaw__notify", "mcp__codeaw__create_conversation", "mcp__codeaw__ask_user"]));
    const output = gateway.turns()[1].input.at(-1);
    expect(output.output[1]).toMatchObject({ type: "input_image", image_url: expect.stringMatching(/^data:image\/png;base64,/) });
    // The log keeps the screenshot as a blob, not inline base64.
    const update = rawLog(tb!, sessionId).find((e) => e.params.update?.sessionUpdate === "tool_call_update" && JSON.stringify(e.params.update).includes("codeaw-blob:"));
    expect(update).toBeDefined();
  });

  it("runs wake-ups as bridge turns, and a silent check-in leaves no message or push", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway);
    const { schedule } = await c.request("_codeaw/companion/schedules/upsert", { schedule: { label: "喝水", prompt: "Remind the user to drink water", kind: "once", inMinutes: 60 } });
    gateway.steps.push(say("記得喝水喔！"));
    await c.request("_codeaw/companion/schedules/run", { id: schedule.id });
    await c.waitFor(() => c.text(sessionId).includes("記得喝水喔"));
    const wake = gateway.turns().at(-1).input.at(-1);
    expect(wake.content[0].text).toContain("[Wake-up: 喝水]");
    expect(wake.content[0].text).toContain("Remind the user to drink water");
    const user = c.updates(sessionId).find((u) => u.update.sessionUpdate === "user_message_chunk");
    expect(user.update.content.text).toBe("⏰ 喝水");
    expect(user.update._meta.codeaw.wakeup).toEqual({ scheduleId: schedule.id, label: "喝水", silentAllowed: false });

    const quiet = (await c.request("_codeaw/companion/schedules/upsert", { schedule: { label: "check", prompt: "Anything new?", kind: "daily", time: "12:00", silentAllowed: true } })).schedule;
    const before = c.text(sessionId);
    gateway.steps.push(call("memory_search", { query: "deadline" }), say("[silent]"));
    await c.request("_codeaw/companion/schedules/run", { id: quiet.id });
    await c.waitFor(() => c.events(sessionId, "wakeup_silent").length === 1);
    expect(c.text(sessionId)).toBe(before);
    const { runs } = await c.request("_codeaw/runs/list", { sessionId });
    expect(runs.slice(0, 2)).toMatchObject([
      { kind: "scheduled", scheduleId: quiet.id, state: "completed", delivery: "silent" },
      { kind: "scheduled", scheduleId: schedule.id, state: "completed" },
    ]);
    expect(JSON.stringify(runs)).not.toContain("Anything new?");
    // Nothing of the silent turn reached the app, not even its tool calls.
    expect(c.updates(sessionId).some((u) => u.update.sessionUpdate === "tool_call" && u.update.title?.startsWith("Recall"))).toBe(false);
    let activity: any[] = [];
    for (let i = 0; i < 50 && activity.length < 2; i++) {
      activity = (await c.request("_codeaw/companion/activity", {})).activity;
      if (activity.length < 2) await new Promise((r) => setTimeout(r, 20));
    }
    expect(activity.map((a: any) => [a.label, a.status])).toEqual([["check", "silent"], ["喝水", "ok"]]);
  });

  it("skips busy silent check-ins, cancels cleanly and never blocks other agents on its quota errors", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway);
    gateway.steps.push(async (_body, signal) => {
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
      throw new DOMException("The operation was aborted", "AbortError");
    });
    const running = prompt(c, sessionId, "slow");
    await c.waitFor(() => gateway.turns().length === 1);
    const busy = await tb!.bridge.manager.startBridgeTurn(sessionId, "⏰ check", { wakeup: { label: "check", prompt: "p", silentAllowed: true } }, { queueIfBusy: false });
    expect(busy.outcome).toBe("busy");
    await c.notify("session/cancel", { sessionId });
    expect((await running).stopReason).toBe("cancelled");

    gateway.steps.push(() => new Response('{"error":{"message":"insufficient quota"}}', { status: 400 }));
    await expect(prompt(c, sessionId, "again")).rejects.toThrow(/insufficient quota/);
    expect(new SessionStore(tb!.loaded.dataDir).readMeta(sessionId)?.quotaBlocked).toBeUndefined();
  });

  it("allows one in-chat role change across all documents and reloads it without touching the user's profile", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway, { mode: "full", contextWindowTokens: 16384, persona: { name: "Old", petId: "my-pet" } }, "off");
    const memory = tb!.bridge.companion.memory;
    memory.setProfile("still the user's profile");
    const edits = { name: "阿墨", character: "書店精靈", vibe: "平靜", emoji: "📚", personality: "沉著\n\n- 會聽朋友說話", style: "先給結論", language: "中文" };
    const asks: any[] = [];
    c.permissionAnswer = p => { asks.push(p); return { outcome: { outcome: "selected", optionId: "allow_once" } }; };
    gateway.steps.push(call("persona_update", edits), say("已儲存"), say("早安"));
    await prompt(c, sessionId, "改成書店精靈阿墨，其他你幫我想");
    expect(asks).toHaveLength(1);
    expect(asks[0].toolCall.rawInput).toEqual(edits);
    expect(asks[0].toolCall.title).toMatch(/IDENTITY\.md.*SOUL\.md.*STYLE\.md/);
    expect(asks[0].options.map((o: any) => o.optionId)).toEqual(["allow_once", "reject_once"]);
    expect(gateway.turns()[1].input.at(-1).output).toMatch(/saved/);
    expect(loadConfig(tb!.loaded.file).config.companion?.persona).toEqual({ ...edits, petId: "my-pet" });
    expect(memory.profile()).toContain("still the user's profile");
    expect(memory.proposals()).toEqual([]);
    expect(c.received.filter(e => e.method === "_codeaw/companion/personaChanged").map(e => e.params)).toEqual([{}]);
    await prompt(c, sessionId, "早安");
    const next = gateway.turns().at(-1);
    for (const value of Object.values(edits)) expect(next.instructions).toContain(value);
    expect(next.instructions).not.toContain("my-pet");
    const info = await c.request("_codeaw/companion/get", {});
    expect(info.persona).toEqual({ ...edits, petId: "my-pet" });
    expect(info.personaRevision).toMatch(/^[a-f0-9]{64}$/);
    const updated = await c.request("_codeaw/companion/configure", { settings: { personaRevision: info.personaRevision, persona: { emoji: "" } } });
    expect(updated.persona).toEqual({ ...info.persona, emoji: "" });
    expect(updated.personaRevision).not.toEqual(info.personaRevision);
    await expect(c.request("_codeaw/companion/configure", {
      settings: { personaRevision: info.personaRevision, persona: { emoji: "❤️" } },
    })).rejects.toThrow(/角色檔案已變更/);
  });

  it("uses the paired user's literal persona instruction as approval, without calling a model", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway, { mode: "ask", persona: { name: "舊名字", style: "先講重點", petId: "pet" } });
    await prompt(c, sessionId, "以後吐槽一點，回答短一點");
    await prompt(c, sessionId, "把你的名字改成阿墨");
    await prompt(c, sessionId, "/persona emoji 📚");
    await prompt(c, sessionId, "/persona mode full");
    expect(gateway.turns()).toHaveLength(0);
    expect(c.permissionSignals).toHaveLength(0);
    const config = loadConfig(tb!.loaded.file).config.companion!;
    expect(config.persona).toMatchObject({ name: "阿墨", style: "先講重點\n以後吐槽一點，回答短一點", emoji: "📚", petId: "pet" });
    expect(config.mode).toBe("ask");
    gateway.steps.push(say("早安"));
    await prompt(c, sessionId, "早安");
    expect(gateway.turns()[0].instructions).toContain("以後吐槽一點，回答短一點");
  });

  it("never treats a quoted or scheduled persona instruction as an approved direct edit", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway, { persona: { name: "保留" } });
    gateway.steps.push(say("只是引述"), say("定時檢查"));
    await prompt(c, sessionId, "「把你的名字改成阿墨」");
    const sentence = "/persona name unauthorized";
    const scheduled = await tb!.bridge.manager.startBridgeTurn(sessionId, sentence,
      { wakeup: { label: "check", prompt: sentence, silentAllowed: true } }, { queueIfBusy: false });
    if (scheduled.outcome === "started") await scheduled.done;
    expect(loadConfig(tb!.loaded.file).config.companion?.persona.name).toBe("保留");
    expect(c.permissionSignals).toHaveLength(0);
  });

  it("preserves partial edits with Chat Completions and reads them in a new companion chat", async () => {
    const gateway = new FakeGateway();
    const requests: any[] = [];
    gateway.fetch = async (url, init) => {
      if (String(url).endsWith("/models")) return Response.json({ data: [] });
      expect(String(url)).toMatch(/\/chat\/completions$/);
      requests.push(JSON.parse(String(init?.body)));
      return Response.json({ choices: [requests.length === 1 ? { finish_reason: "tool_calls", message: { tool_calls: [
        { id: "voice", type: "function", function: { name: "persona_update", arguments: JSON.stringify({ style: "說話精簡" }) } },
      ] } } : { finish_reason: "stop", message: { content: "OK" } }] });
    };
    const { c, sessionId } = await setup(gateway, { provider: "den", protocol: "chat", persona: { name: "保留", personality: "溫暖" } });
    c.permissionAnswer = () => ({ outcome: { outcome: "selected", optionId: "allow_once" } });
    await prompt(c, sessionId, "改你的 STYLE.md，說話精簡");
    const other = await c.request("session/new", { cwd: "", mcpServers: [], _meta: { codeaw: { agentId: "companion", projectless: true } } });
    await prompt(c, other.sessionId, "新對話");
    expect(requests[0].tools.find((t: any) => t.function?.name === "persona_update").function.strict).toBe(false);
    expect(requests[1].messages.at(-1)).toMatchObject({ role: "tool", content: expect.stringMatching(/saved/) });
    expect(requests[2].messages[0].content).toMatch(/保留[\s\S]*溫暖[\s\S]*說話精簡/);
    expect(JSON.stringify(requests[2].messages)).not.toContain("改你的 STYLE.md");
  });

  it("ignores retries after refusal, malformed role edits and background calls", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway);
    c.permissionAnswer = () => ({ outcome: { outcome: "selected", optionId: "reject_once" } });
    const file = tb!.loaded.file, before = fs.readFileSync(file, "utf8");
    gateway.steps.push(call("persona_update", { name: "first" }), call("persona_update", { name: "again" }), say("OK"));
    await prompt(c, sessionId, "試試新名字");
    gateway.steps.push(call("persona_update", { mode: "full" }), say("OK"));
    await prompt(c, sessionId, "touch no settings");
    gateway.steps.push(call("persona_update", { name: "wakeup" }));
    const scheduled = await tb!.bridge.manager.startBridgeTurn(sessionId, "check", { wakeup: { label: "check", prompt: "check", silentAllowed: true } }, { queueIfBusy: false });
    if (scheduled.outcome === "started") await scheduled.done;
    expect(gateway.turns().at(-1).tools.some((t: any) => t.name === "persona_update")).toBe(false);
    expect(c.permissionSignals).toHaveLength(1);
    expect(fs.readFileSync(file, "utf8")).toEqual(before);
  });

  it("rejects stale approvals if the PC edited its YAML in the meantime", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway);
    const file = tb!.loaded.file;
    c.permissionAnswer = () => {
      const original = YAML.parse(fs.readFileSync(file, "utf8"));
      original.companion.persona.name = "我的變更";
      fs.writeFileSync(file, YAML.stringify(original));
      return { outcome: { outcome: "selected", optionId: "allow_once" } };
    };
    gateway.steps.push(call("persona_update", { name: "不可覆蓋" }), say("OK"));
    await prompt(c, sessionId, "改名");
    expect(gateway.turns()[1].input.at(-1).output).toMatch(/concurrent/);
    expect(loadConfig(file).config.companion?.persona.name).toEqual("我的變更");
  });

  it("accepts only bounded persona text, never config changes, credentials, paths as keys or display overrides", () => {
    const p = CompanionSchema.parse({}).persona;
    for (const patch of [{}, { name: " " }, { language: "x\ny" }, { personality: 23 }, { name: "new", petId: "x" },
      { character: "x".repeat(241) }, { style: "\u202Eevil" }, { vibe: "sk-veryprivatekey" }, { emoji: "h".repeat(25) },
      { name: "sensitive key" }, { "../file": "test" }, { constructor: "oops" }, JSON.parse('{"__proto__":"oops"}')]) {
      expect(() => preparePersonaPatch(patch, p, "sensitive key")).toThrow();
    }
    expect(preparePersonaPatch({ name: p.name, emoji: " 🌼 ", style: "A\r\nB" }, p)).toEqual({ emoji: "🌼", style: "A\nB" });
  });

  it("applies edited persona to the next turn in the same chat without sending portrait data", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway);
    gateway.steps.push(say("你好"), say("收到"));
    await prompt(c, sessionId, "之前的訊息");
    const persona = { name: "阿碼", personality: "分清實測和推測", language: "繁體中文" };
    const portrait = { width: 1, height: 1, rgba: "/wAA/w==" };
    const info = await c.request("_codeaw/companion/configure", { settings: { persona, portrait } });
    await prompt(c, sessionId, "下一則");
    const turn = gateway.turns().at(-1);
    expect(turn.instructions).toContain("You are 阿碼");
    expect(turn.instructions).toContain("Personality: 分清實測和推測");
    expect(JSON.stringify(turn.input)).toContain("之前的訊息");
    expect(JSON.stringify(turn)).not.toContain(portrait.rgba);
    expect(JSON.stringify(turn)).not.toContain(info.persona.petId);
  });

  it("is configured from the app without exposing the key", async () => {
    const gateway = new FakeGateway();
    const { c } = await setup(gateway);
    const info = await c.request("_codeaw/companion/configure", { settings: { persona: { name: "小橘" }, model: "gpt-5.5", quietHours: { from: "23:00", to: "07:00" }, briefing: { enabled: true, time: "08:00" } } });
    expect(info).toMatchObject({ configured: true, model: "gpt-5.5", persona: { name: "小橘" }, quietHours: { from: "23:00", to: "07:00" } });
    expect(JSON.stringify(info)).not.toContain("sk-test-secret");
    const yaml = fs.readFileSync(tb!.loaded.file, "utf8");
    expect(yaml).toContain("小橘");
    const schedules = (await c.request("_codeaw/companion/schedules/list", {})).schedules;
    expect(schedules.find((s: any) => s.builtin === "briefing")).toMatchObject({ kind: "daily", time: "08:00", enabled: true });
    await expect(c.request("_codeaw/companion/configure", { settings: { effort: "extreme" } })).rejects.toThrow(/effort/);
  });
});
