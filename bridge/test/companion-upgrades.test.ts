import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readChat } from "../src/companion/chat-completions.js";
import { MemoryStore } from "../src/companion/memory.js";
import { searchWebTool, type ToolContext } from "../src/companion/tools.js";
import { CompanionOrchestratorHost } from "../src/companion/orchestrator-host.js";
import { OrchestratorStore } from "../src/companion/orchestrator.js";
import { orchestratorTools } from "../src/companion/orchestrator-tools.js";
import { startTestBridge, TestClient, type TestBridge } from "./helpers.js";

function sseResponse(events: any[]): Response {
  const text = events.map((e) => `event: ${e.type}\r\ndata: ${JSON.stringify(e)}\r\n\r\n`).join("");
  return new Response(text, { headers: { "content-type": "text/event-stream" } });
}

function say(text: string): () => Response {
  const item = { type: "message", role: "assistant", content: [{ type: "output_text", text }] };
  return () => sseResponse([
    { type: "response.output_text.delta", delta: text },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { status: "completed", output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
  ]);
}

function call(name: string, args: unknown, callId = `call_${name}_${Math.random().toString(36).slice(2, 8)}`): () => Response {
  return () => {
    const item = { type: "function_call", call_id: callId, name, arguments: JSON.stringify(args) };
    return sseResponse([
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { status: "completed", output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
    ]);
  };
}

const BASE_COMPANION = {
  apiKey: "sk-upgrade-test",
  baseUrl: "http://gateway.test",
  model: "test-model",
  importClaudeMcp: false,
  briefing: { enabled: false },
  checkins: { enabled: false },
};

let tb: TestBridge | undefined;
const clients: TestClient[] = [];
const temps: string[] = [];

afterEach(async () => {
  clients.splice(0).forEach(c => c.close());
  await tb?.stop();
  tb = undefined;
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("Phase 1 upgrades: reasoning stream, FTS5 body search & web search fallback", () => {
  it("streams reasoning_content deltas in Chat Completions", async () => {
    const sse = [
      `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "step 1 " } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { reasoning: "step 2" } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: "final answer" }, finish_reason: "stop" }] })}\n\n`,
      `data: [DONE]\n\n`,
    ].join("");
    const res = new Response(sse, { headers: { "content-type": "text/event-stream" } });
    const thoughts: string[] = [];
    const texts: string[] = [];
    const out = await readChat(res, { onReasoning: d => thoughts.push(d), onText: d => texts.push(d) }, s => s);
    expect(thoughts.join("")).toBe("step 1 step 2");
    expect(texts.join("")).toBe("final answer");
    expect(out.text).toBe("final answer");
  });

  it("matches memory bodies via SQLite FTS5 and tracks lastUsed without extra history revisions", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-fts-"));
    temps.push(dir);
    const mem = new MemoryStore(dir);
    mem.write({ name: "coffee-note", description: "drink pref", type: "user", body: "最喜歡衣索比亞水洗淺焙手沖咖啡，不加糖" });
    // Query hits a body-only Chinese term absent from name & description
    const rel = mem.relevant("請問手沖淺焙偏好", "companion:a");
    expect(rel).toContain("coffee-note");
    expect(mem.history("coffee-note")?.revisions).toHaveLength(1);
    const read = mem.read("coffee-note", "companion:a", true);
    expect(read?.entry.lastUsed).toBeTruthy();
    // Tracking lastUsed must not create a new Markdown history revision
    expect(mem.history("coffee-note")?.revisions).toHaveLength(1);
    mem.close();
  });

  it("parses DuckDuckGo HTML search results cleanly", async () => {
    const html = `
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs">Example Docs</a>
      <a class="result__snippet">Helpful documentation snippet</a>
    `;
    const tool = searchWebTool(async () => new Response(html, { headers: { "content-type": "text/html" } }));
    const out = await tool.run({ query: "example docs" }, { signal: new AbortController().signal } as ToolContext);
    expect(out.isError).toBeFalsy();
    expect(out.text).toContain("Example Docs");
    expect(out.text).toContain("https://example.com/docs");
    expect(out.text).toContain("Helpful documentation snippet");
  });
});

describe("Phase 2 upgrades: tool groups, custom skills, wakeup read-only whitelist & editable tasks", () => {
  it("filters tools by toolGroups, manages custom Markdown skills, and runs whitelisted read-only wakeup tools", async () => {
    const requests: any[] = [];
    const steps: Array<() => Response> = [];
    tb = await startTestBridge({
      fetchImpl: async (url, init) => {
        if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "test-model" }] });
        if (String(url).endsWith("/responses")) {
          requests.push(JSON.parse(String(init?.body ?? "{}")));
          return (steps.shift() ?? say("ok"))();
        }
        return new Response("not found", { status: 404 });
      },
      companion: {
        ...BASE_COMPANION,
        mode: "full",
        toolGroups: { scripts: false, creative: false, web: false, orchestrator: true },
      },
    });
    fs.writeFileSync(tb.loaded.file, YAML.stringify(tb.loaded.config));
    const c = await TestClient.connect(tb.url, tb.tokenFor("phone"));
    clients.push(c);
    const { sessionId } = await c.request("_codeaw/companion/home", {});
    await c.request("session/load", { sessionId, cwd: "", mcpServers: [] });

    // Custom Markdown skill CRUD via RPC
    await c.request("_codeaw/companion/skills/write", {
      id: "release-check", title: "發版前檢查", description: "每次發版必跑清單", body: "1. 跑測試\n2. 檢查版號",
    });
    const { skills } = await c.request("_codeaw/companion/skills/list", {});
    expect(skills).toContainEqual(expect.objectContaining({ id: "release-check", source: "user", editable: true }));

    // Turn respects toolGroups (no animation_play, no node, no search_web) AND reads custom skill
    steps.push(call("skill_read", { id: "release-check" }), say("done skill"));
    await c.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "看發版技能" }] });
    const toolNames = requests[0].tools.map((t: any) => t.name);
    expect(toolNames).not.toContain("animation_play");
    expect(toolNames).not.toContain("node");
    expect(toolNames).not.toContain("search_web");
    expect(toolNames).toContain("skill_read");
    expect(JSON.stringify(requests[1].input.at(-1))).toContain("每次發版必跑清單");

    // Wakeup with whitelisted read-only board_ticket: list succeeds, delete is blocked!
    tb.bridge.companion.orchestrator.createTicket({ title: "Daily watch", description: "Check CI" });
    const { schedule } = await c.request("_codeaw/companion/schedules/upsert", {
      schedule: {
        label: "日報檢查", prompt: "檢查工單", kind: "daily", time: "09:00",
        allowedTools: ["board_ticket"],
      },
    });
    expect(schedule.allowedTools).toEqual(["board_ticket"]);
    steps.push(
      call("board_ticket", { action: "list" }),
      call("board_ticket", { action: "delete", id: "TASK-1" }),
      say("工單檢查完成"),
    );
    await c.request("_codeaw/companion/schedules/run", { id: schedule.id });
    await c.waitFor(() => c.text(sessionId).includes("工單檢查完成"));
    // Ticket must still exist because delete is mutating and blocked on wakeup
    expect(tb.bridge.companion.orchestrator.getTicket("TASK-1")).toBeTruthy();

    // Editable task with cron trigger
    const taskId = randomUUID();
    await c.request("_codeaw/companion/tasks/create", {
      task: { id: taskId, label: "早報", prompt: "摘要", trigger: { kind: "cron", cron: "30 8 * * 1-5" }, delivery: "notify" },
    });
    await c.request("_codeaw/companion/tasks/update", {
      id: taskId,
      task: { id: taskId, label: "更新早報", prompt: "改為檢查 PR", trigger: { kind: "cron", cron: "0 9 * * 1-5" }, delivery: "silent", allowedTools: ["board_ticket"] },
    });
    const { tasks } = await c.request("_codeaw/companion/tasks/list", {});
    expect(tasks[0]).toMatchObject({ id: taskId, label: "更新早報", delivery: "silent", allowedTools: ["board_ticket"] });
  });
});

describe("Phase 3 upgrades: Orchestrator Board RPCs, steer & Bridge event-triggered tasks", () => {
  it("exposes board CRUD RPCs, supports steering ACP workers, and dispatches event-triggered tasks", async () => {
    const requests: any[] = [];
    tb = await startTestBridge({
      fetchImpl: async (url, init) => {
        if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "test-model" }] });
        if (String(url).endsWith("/responses")) {
          requests.push(JSON.parse(String(init?.body ?? "{}")));
          return say("event handled")();
        }
        return new Response("not found", { status: 404 });
      },
      companion: { ...BASE_COMPANION, mode: "full" },
    });
    const c = await TestClient.connect(tb.url, tb.tokenFor("phone"));
    clients.push(c);
    const { sessionId } = await c.request("_codeaw/companion/home", {});
    await c.request("session/load", { sessionId, cwd: "", mcpServers: [] });

    // Board RPCs
    const { ticket } = await c.request("_codeaw/companion/orchestrator/ticket/upsert", {
      ticket: { title: "Fix login", description: "Check OAuth", priority: 1 },
    });
    expect(ticket.id).toBe("TASK-1");
    await c.request("_codeaw/companion/orchestrator/ticket/upsert", {
      ticket: { id: "TASK-1", status: "in_review", statusUpdate: "PR opened" },
    });
    const inboxItem = tb.bridge.companion.orchestrator.createInboxItem({
      title: "Deploy?", summary: "Ready for prod", urgency: "important", kind: "decision", options: ["Yes", "No"],
    });
    await c.request("_codeaw/companion/orchestrator/inbox/resolve", { id: inboxItem.id, resolution: "Yes" });
    const board = await c.request("_codeaw/companion/orchestrator/get", {});
    expect(board.tickets[0]).toMatchObject({ id: "TASK-1", status: "in_review" });
    expect(board.inbox[0]).toMatchObject({ id: "INBOX-1", status: "done", resolution: "Yes" });

    // Event-triggered task fires on Bridge event
    const taskId = randomUUID();
    await c.request("_codeaw/companion/tasks/create", {
      task: {
        id: taskId, label: "失敗通報", prompt: "整理失敗原因",
        trigger: { kind: "event", event: "acp_turn_failed", agentId: "claude" },
        delivery: "notify",
      },
    });
    tb.bridge.companion.onBridgeEvent({
      kind: "acp_turn_failed", sessionId: "claude:s1", agentId: "claude", runId: "r-fail-1", title: "Login refactor", error: "test suite failed",
    });
    await c.waitFor(() => c.text(sessionId).includes("event handled"));
    expect(JSON.stringify(requests.at(-1).input)).toContain("acp_turn_failed");
    expect(JSON.stringify(requests.at(-1).input)).toContain("test suite failed");

    // subagent_orchestrate steer delegates to mcpSteerConversation
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-steer-"));
    temps.push(dir);
    const store = new OrchestratorStore(dir);
    const steerFn = vi.fn().mockResolvedValue({ outcome: "injected" });
    const manager = {
      mcpCreateConversation: vi.fn().mockResolvedValue({ sessionId: "codex:c1", cwd: dir }),
      startDelegatedConversation: vi.fn().mockResolvedValue({ runId: "run-1", done: new Promise(() => {}) }),
      mcpSteerConversation: steerFn,
      cancelRun: vi.fn(),
    };
    const host = new CompanionOrchestratorHost(store, { client: () => ({ stream: vi.fn() }), model: () => "m", manager: () => manager });
    const tool = orchestratorTools.find(t => t.name === "subagent_orchestrate")!;
    const ctx = { cwd: dir, filePath: (p: string) => p, sessionId: "companion:home", signal: new AbortController().signal, orchestrator: store, orchestratorHost: host } as unknown as ToolContext;
    await tool.run({ action: "spawn", agentId: "codex", prompt: "build" }, ctx);
    const steered = await tool.run({ action: "steer", id: "run-1", message: "focus on tests first" }, ctx);
    expect(steered.isError).toBeFalsy();
    expect(steerFn).toHaveBeenCalledWith("companion:home", "codex:c1", "focus on tests first");
  });
});

describe("Phase 4 upgrades: audio transcription, encrypted channel config & assistant channel mode", () => {
  it("transcribes audio uploads via /api/companion/transcribe and configures encrypted channels with assistant mode", async () => {
    let audioHit = false;
    tb = await startTestBridge({
      fetchImpl: async (url, init) => {
        if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "test-model" }, { id: "whisper-1" }] });
        if (String(url).endsWith("/audio/transcriptions")) {
          audioHit = true;
          expect(init?.headers).toMatchObject({ Authorization: "Bearer sk-upgrade-test" });
          return Response.json({ text: "提醒我明天八點開會" });
        }
        return say("assistant channel reply")();
      },
      companion: { ...BASE_COMPANION, mode: "full" },
    });
    const token = tb.tokenFor("phone");
    const c = await TestClient.connect(tb.url, token);
    clients.push(c);

    // 1. Voice transcription HTTP endpoint
    const httpUrl = new URL("/api/companion/transcribe?filename=memo.m4a", tb.url.replace(/^ws/, "http")).toString();
    const resp = await fetch(httpUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "audio/mp4" },
      body: Buffer.from("fake-audio-bytes"),
    });
    expect(resp.status).toBe(200);
    const transcript = await resp.json();
    expect(audioHit).toBe(true);
    expect(transcript).toEqual({ text: "提醒我明天八點開會", model: "whisper-1" });

    // 2. App-configured encrypted channel settings never leak tokens
    const configured = await c.request("_codeaw/companion/channels/configure", {
      kind: "telegram",
      config: { token: "123456:secret-bot-token", allowedChatIds: ["999"], accessMode: "assistant" },
    });
    expect(configured.config.telegram).toEqual({ configured: true, allowedChatIds: ["999"], accessMode: "assistant" });
    expect(JSON.stringify(configured)).not.toContain("secret-bot-token");

    // 3. Assistant channel mode handles /tasks and /run directly
    const { sessionId } = await c.request("_codeaw/companion/home", {});
    await c.request("session/load", { sessionId, cwd: "", mcpServers: [] });
    const taskId = randomUUID();
    await c.request("_codeaw/companion/tasks/create", {
      task: { id: taskId, label: "晨間巡檢", prompt: "巡檢一下", trigger: { kind: "manual" }, delivery: "silent" },
    });
    const turn = await tb.bridge.manager.startBridgeTurn(sessionId, "[telegram from 999]\n/tasks",
      { inboundChannel: "telegram", channelAccessMode: "assistant" }, { queueIfBusy: true });
    const res = await turn.done;
    expect((res._meta?.codeaw as any)?.channelReply).toContain("晨間巡檢");
  });
});
