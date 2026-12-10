import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { ResponsesClient, apiBase, sse } from "../src/companion/llm.js";
import { MemoryStore, memorySlug } from "../src/companion/memory.js";
import { inWindow, nextRun, parseCron, Scheduler, type Schedule } from "../src/companion/scheduler.js";
import { qualifiedToolName, normalizeResult } from "../src/companion/mcp-client.js";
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
      if (String(body.instructions ?? "").includes("long-term memory about its user")) return say('{"ops":[]}')(body);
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

async function setup(gateway: FakeGateway, companion: Record<string, unknown> = {}) {
  tb = await startTestBridge({ fetchImpl: gateway.fetch, companion: { ...COMPANION, ...companion } });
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
    const result = await client.stream({ model: "m", input: [{ type: "message", role: "user", content: "hi" }] });
    expect(result.text).toBe("ok");
    expect(calls).toBe(2);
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
    const { c, sessionId } = await setup(gateway);
    expect(c.init._meta.codeaw.companion).toMatchObject({ supported: true, enabled: true, configured: true, agentId: "companion", name: "喵喵" });
    expect(c.init._meta.codeaw.agents.some((a: any) => a.id === "companion")).toBe(true);

    gateway.steps.push(say("嗨！我是喵喵。"));
    const first = await prompt(c, sessionId, "你好");
    expect(first.stopReason).toBe("end_turn");
    expect(c.text(sessionId)).toBe("嗨！我是喵喵。");
    expect(gateway.turns()[0]).toMatchObject({ model: "test-model", stream: true, store: false });
    expect(gateway.turns()[0].instructions).toContain("You are 喵喵");
    expect(JSON.stringify(gateway.turns()[0])).not.toContain("sk-test-secret");

    gateway.steps.push(
      call("memory_write", { name: "exam-math", description: "Math final on 12/20", type: "event", body: "Math final exam on 2026-12-20", when: "2026-12-20" }),
      say("記住了！"),
    );
    await prompt(c, sessionId, "我 12/20 有數學期末考");
    const turn = gateway.turns().at(-2);
    // History is sent again with the new message.
    expect(turn.input.filter((i: any) => i.type === "message").length).toBe(3);
    const tool = c.updates(sessionId).find((u) => u.update.sessionUpdate === "tool_call");
    expect(tool.update).toMatchObject({ title: "Remember exam-math", kind: "edit" });
    const last = gateway.turns().at(-1);
    expect(last.input.at(-1)).toMatchObject({ type: "function_call_output", output: "Saved memory exam-math." });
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

  it("gets the bridge's conversation tools and sends tool images to the model", async () => {
    const gateway = new FakeGateway();
    const { c, sessionId } = await setup(gateway);
    const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex");
    const file = path.join(tb!.home, "pic.png");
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
