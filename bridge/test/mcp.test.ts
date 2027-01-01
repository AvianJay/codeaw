import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MEMORY_TOOL_NAMES } from "../src/memory/tools.js";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { transcriptPage } from "../src/mcp/conversations.js";
import { mcpToolNote } from "../src/mcp/instructions.js";
import { resolveMcpServers } from "../src/mcp/server.js";
import { runMcpStdio } from "../src/mcp/stdio.js";
import { isOwnToolCall } from "../src/mcp/tools.js";
import { SessionStore } from "../src/session/store.js";
import { newFakeSession, promptText, startTestBridge, TestClient, type TestBridge } from "./helpers.js";

let tb: TestBridge | undefined;
const clients: TestClient[] = [];
const scratch: string[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  await tb?.stop(); tb = undefined;
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function connect(name = "phone"): Promise<TestClient> {
  const client = await TestClient.connect(tb!.url, tb!.tokenFor(name));
  clients.push(client);
  return client;
}

const ask = (c: TestClient, sessionId: string, text: string) => c.request("session/prompt", promptText(sessionId, text));

/** The MCP servers the fake agent was handed, per session setup request. */
function setups(sessionId: string): { method: string; servers: any[] }[] {
  const state = JSON.parse(fs.readFileSync(path.join(tb!.home, "fake-state.json"), "utf8"));
  return state[sessionId.slice(sessionId.indexOf(":") + 1)].mcp;
}

/** One request to the bridge's MCP endpoint with a chat's credentials, as an agent sends it. */
async function post(sessionId: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const mcp = tb!.bridge.manager.mcp!;
  return fetch(mcp.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${mcp.tokenFor(sessionId)}`, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function rpc(sessionId: string, method: string, params?: unknown): Promise<any> {
  return (await post(sessionId, { jsonrpc: "2.0", id: 1, method, params })).json();
}

const callTool = (sessionId: string, name: string, args: unknown) => rpc(sessionId, "tools/call", { name, arguments: args });

it("gives each chat its own MCP server entry and repeats it when the chat is reopened", async () => {
  tb = await startTestBridge({ mcpHttp: true });
  const c = await connect();
  expect(c.init._meta.codeaw.agentTools).toEqual(["show_files", "suggest_replies", "notify", "get_cpa_quota", ...MEMORY_TOOL_NAMES]);
  const a = await newFakeSession(c, tb.home), b = await newFakeSession(c, tb.home);
  const [created] = setups(a.sessionId);
  expect(created.method).toBe("session/new");
  expect(created.servers).toEqual([{
    type: "http", name: "codeaw", url: tb.bridge.manager.mcp!.url,
    headers: [{ name: "Authorization", value: expect.stringMatching(/^Bearer [0-9a-f]{64}$/) }],
  }]);
  expect(new URL(created.servers[0].url).hostname).toBe("127.0.0.1");
  expect(setups(b.sessionId)[0].servers[0].headers).not.toEqual(created.servers[0].headers);

  // Adapters rebuild a session whose MCP servers changed, so a reopened chat gets the same entry.
  await c.request("session/close", { sessionId: a.sessionId });
  await ask(c, a.sessionId, "echo again");
  const reopened = setups(a.sessionId).at(-1)!;
  expect(reopened.method).toBe("session/resume");
  expect(reopened.servers).toEqual(created.servers);
});

it("gives an edited branch its own entry", async () => {
  tb = await startTestBridge({ mcpHttp: true, fork: true });
  const c = await connect(), s = await newFakeSession(c, tb.home);
  await ask(c, s.sessionId, "echo FIRST");
  const second = randomUUID();
  await c.request("session/prompt", promptText(s.sessionId, "echo SECOND", { clientPromptId: second }));
  const branch = await c.request("_codeaw/session/fork", {
    sessionId: s.sessionId, messageId: `u-${second}`, clientPromptId: randomUUID(),
    prompt: [{ type: "text", text: 'mcp suggest_replies {"replies":["Go on"]}' }],
  });
  const forked = setups(branch.sessionId);
  expect(forked.map((setup) => setup.method)).toEqual(["session/fork", "session/resume"]);
  expect(forked[1].servers).toEqual(forked[0].servers);
  expect(forked[0].servers[0].headers).not.toEqual(setups(s.sessionId)[0].servers[0].headers);
  // The branch's tool call lands in the branch, not in the chat it came from.
  const b = await connect("tablet");
  await b.request("session/load", { sessionId: branch.sessionId, cwd: tb.home, mcpServers: [] });
  await b.waitFor(() => b.events(branch.sessionId, "card").length > 0);
  expect(c.events(s.sessionId, "card")).toEqual([]);
});

it("reaches agents that only launch stdio MCP servers through a relay", async () => {
  tb = await startTestBridge();
  const c = await connect(), s = await newFakeSession(c, tb.home);
  const [server] = setups(s.sessionId)[0].servers;
  expect(server).toMatchObject({ name: "codeaw", command: expect.any(String) });
  expect(server.type).toBeUndefined();
  expect(server._meta).toBeUndefined();
  expect(server.args.at(-1)).toBe("mcp-stdio");
  expect(server.env.map((e: any) => e.name)).toEqual(["CODEAW_MCP_URL", "CODEAW_MCP_TOKEN"]);
  await ask(c, s.sessionId, 'mcp suggest_replies {"replies":["Yes"]}');
  expect(c.text(s.sessionId)).toContain("tool-ok");
  expect(c.events(s.sessionId, "card").map((e) => e.event.card)).toEqual([{ kind: "replies", replies: ["Yes"] }]);
}, 60_000);

it("relays stdio lines to the bridge and reports an unreachable bridge to the caller", async () => {
  const seen: any[] = [];
  const fetchImpl = (async (url: string, init: any) => {
    const message = JSON.parse(init.body);
    seen.push({ url, authorization: init.headers.Authorization, method: message.method });
    if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (message.method === "ping") throw new Error("connect ECONNREFUSED");
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { ok: true } }), { status: 200 });
  }) as unknown as typeof fetch;
  const input = new PassThrough(), output = new PassThrough();
  const lines: any[] = [];
  output.on("data", (chunk: Buffer) => lines.push(...chunk.toString().trim().split("\n").map((line) => JSON.parse(line))));
  const done = runMcpStdio(input, output, { CODEAW_MCP_URL: "http://127.0.0.1:1/mcp", CODEAW_MCP_TOKEN: "secret" }, fetchImpl);
  input.write('{"jsonrpc":"2.0","id":7,"method":"tools/list"}\n');
  input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n\n');
  input.write('{"jsonrpc":"2.0","id":8,"method":"ping"}\n');
  input.end("not json\n");
  await done;
  expect(seen).toEqual([
    { url: "http://127.0.0.1:1/mcp", authorization: "Bearer secret", method: "tools/list" },
    { url: "http://127.0.0.1:1/mcp", authorization: "Bearer secret", method: "notifications/initialized" },
    { url: "http://127.0.0.1:1/mcp", authorization: "Bearer secret", method: "ping" },
  ]);
  expect(lines.find((line) => line.id === 7)).toEqual({ jsonrpc: "2.0", id: 7, result: { ok: true } });
  expect(lines.find((line) => line.id === 8).error.message).toContain("unreachable");
  expect(lines.find((line) => line.id === null).error.code).toBe(-32700);
  expect(lines).toHaveLength(3);
  await expect(runMcpStdio(new PassThrough(), new PassThrough(), {})).rejects.toThrow("set by the bridge");
});

it("keeps the transport the agent supports and leaves other MCP servers alone", () => {
  const stdio = { name: "codeaw", command: "codeaw-bridge", args: ["mcp-stdio"], env: [] };
  const own = { type: "http", name: "codeaw", url: "http://127.0.0.1:9/mcp", headers: [], _meta: { codeaw: { stdio } } };
  const other = { type: "http", name: "docs", url: "https://example.com/mcp", headers: [] };
  expect(resolveMcpServers([own, other], true)).toEqual([{ type: "http", name: "codeaw", url: "http://127.0.0.1:9/mcp", headers: [] }, other]);
  expect(resolveMcpServers([own, other], false)).toEqual([stdio, other]);
});

it("shows files as a card and lets paired devices read exactly what was shown", async () => {
  tb = await startTestBridge({ mcpHttp: true });
  const c = await connect(), s = await newFakeSession(c, tb.home);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-shown-"));
  scratch.push(outside);
  const chart = path.join(outside, "chart.png"), secret = path.join(outside, "secret.txt");
  fs.writeFileSync(chart, Buffer.from([137, 80, 78, 71]));
  fs.writeFileSync(secret, "private");
  fs.writeFileSync(path.join(tb.home, "notes.txt"), "hello");
  const raw = (file: string) => fetch(`${tb!.http}/api/fs/raw?path=${encodeURIComponent(file)}`, { headers: { Authorization: `Bearer ${tb!.tokenFor("phone")}` } });
  expect((await raw(chart)).status).toBe(403);

  await ask(c, s.sessionId, `mcp show_files ${JSON.stringify({ title: "Results", files: [{ path: chart, caption: "Latency" }, "notes.txt"] })}`);
  expect(c.text(s.sessionId)).toContain("tool-ok: Shown in the user's chat: chart.png, notes.txt");
  const [shown] = c.events(s.sessionId, "card");
  expect(shown.event.cardId).toMatch(/^k_[0-9a-f]+$/);
  const turnId = c.events(s.sessionId, "state").find((e) => e.event.state === "running").event.turnPromptId;
  expect(c.text(s.sessionId)).toContain(`<codeaw-files id="${shown.event.cardId}">`);
  expect(c.updates(s.sessionId).find(({ update }) => update.sessionUpdate === "agent_message_chunk").update._meta.codeaw.turnPromptId).toBe(turnId);
  expect(shown.event.card).toEqual({ kind: "files", turnPromptId: turnId, title: "Results", files: [
    { path: fs.realpathSync.native(chart), name: "chart.png", size: 4, mimeType: "image/png", caption: "Latency" },
    // Relative paths are the chat's working directory.
    { path: fs.realpathSync.native(path.join(tb.home, "notes.txt")), name: "notes.txt", size: 5, mimeType: "text/plain" },
  ] });
  const served = await raw(chart);
  expect(served.status).toBe(200);
  expect(Buffer.from(await served.arrayBuffer())).toEqual(Buffer.from([137, 80, 78, 71]));
  expect((await c.request("_codeaw/fs/read", { path: chart })).size).toBe(4);
  // Showing a file does not open the folder it is in.
  expect((await raw(secret)).status).toBe(403);
  await expect(c.request("_codeaw/fs/list", { path: outside })).rejects.toThrow();

  // The grant belongs to the chat: a restarted bridge still serves it, a deleted chat does not.
  const later = await connect("tablet");
  await later.request("session/load", { sessionId: s.sessionId, cwd: tb.home, mcpServers: [] });
  expect(later.events(s.sessionId, "card").map((e) => e.event.card.kind)).toEqual(["files"]);
  const token = tb.bridge.manager.mcp!.tokenFor(s.sessionId);
  await c.request("session/delete", { sessionId: s.sessionId });
  expect((await raw(chart)).status).toBe(403);
  const revoked = await fetch(tb.bridge.manager.mcp!.url, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: "{}" });
  expect(revoked.status).toBe(401);
});

it("keeps what a chat showed readable after the bridge restarts", async () => {
  tb = await startTestBridge({ mcpHttp: true, keepHome: true });
  const home = tb.home;
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-shown-"));
  scratch.push(outside, home);
  const report = path.join(outside, "report.pdf");
  fs.writeFileSync(report, "%PDF");
  let c = await connect();
  const s = await newFakeSession(c, home);
  await ask(c, s.sessionId, `mcp show_files ${JSON.stringify({ files: [report] })}`);
  c.close();
  await tb.stop();

  tb = await startTestBridge({ mcpHttp: true, home });
  // The app shows its cached chat, and fetches the preview, before it reattaches.
  const served = await fetch(`${tb.http}/api/fs/raw?path=${encodeURIComponent(report)}`, { headers: { Authorization: `Bearer ${tb.tokenFor("phone")}` } });
  expect(served.status).toBe(200);
  c = await connect();
  await c.request("session/load", { sessionId: s.sessionId, cwd: home, mcpServers: [] });
  expect(c.events(s.sessionId, "card")).toHaveLength(1);
});

it("shows nothing when a path is wrong, so the agent can correct the call", async () => {
  tb = await startTestBridge({ mcpHttp: true });
  const c = await connect(), s = await newFakeSession(c, tb.home);
  fs.writeFileSync(path.join(tb.home, "ok.txt"), "x");
  fs.mkdirSync(path.join(tb.home, "out"));
  const failed = async (args: unknown) => {
    const reply = await callTool(s.sessionId, "show_files", args);
    expect(reply.result.isError).toBe(true);
    return reply.result.content[0].text as string;
  };
  expect(await failed({ files: ["ok.txt", "missing.png", "out"] })).toMatch(/^Nothing was shown\. missing\.png: not found; out: is a folder/);
  expect(await failed({ files: [] })).toContain("at least one file");
  expect(await failed({ files: Array(9).fill("ok.txt") })).toContain("at most 8");
  expect(await failed({ files: [{ caption: "no path" }] })).toContain("needs a path");
  expect(c.events(s.sessionId, "card")).toEqual([]);
  // The same file named twice is one item.
  expect((await callTool(s.sessionId, "show_files", { files: ["ok.txt", "./ok.txt"] })).result.isError).toBeUndefined();
  await c.waitFor(() => c.events(s.sessionId, "card").length === 1);
  expect(c.events(s.sessionId, "card")[0].event.card.files).toHaveLength(1);
});

it("offers quick replies as a card", async () => {
  tb = await startTestBridge({ mcpHttp: true });
  const c = await connect(), s = await newFakeSession(c, tb.home);
  await ask(c, s.sessionId, `mcp suggest_replies ${JSON.stringify({ replies: [" 好，提交 ", "先跑測試", "好，提交"] })}`);
  expect(c.text(s.sessionId)).toContain("tool-ok: The replies are shown as buttons");
  expect(c.events(s.sessionId, "card").map((e) => e.event.card)).toEqual([{ kind: "replies", replies: ["好，提交", "先跑測試"] }]);
  for (const replies of [[], ["a", "b", "c", "d", "e", "f", "g"], ["x".repeat(121)], [""], [7]]) {
    expect((await callTool(s.sessionId, "suggest_replies", { replies })).result.isError).toBe(true);
  }
  expect(c.events(s.sessionId, "card")).toHaveLength(1);
});

/** Records what the bridge publishes to ntfy. */
function pushRecorder(): { pushes: any[]; fetchImpl: typeof fetch } {
  const pushes: any[] = [];
  const fetchImpl = (async (_url: string, init: any) => {
    pushes.push(JSON.parse(init.body));
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  return { pushes, fetchImpl };
}

async function untilNobodyIsConnected(): Promise<void> {
  const started = Date.now();
  while (tb!.bridge.manager.clientCount > 0 && Date.now() - started < 5000) await new Promise((resolve) => setTimeout(resolve, 20));
}

it("notifies devices that are not showing the chat", async () => {
  const { pushes, fetchImpl } = pushRecorder();
  tb = await startTestBridge({ mcpHttp: true, ntfy: { topic: "t", delaySeconds: 0, includeDetails: true, onTurnEnd: false }, fetchImpl });
  const c = await connect(), s = await newFakeSession(c, tb.home);
  const notices = () => c.received.filter((r) => r.method === "_codeaw/notify").map((r) => r.params);

  // Reading the chat: the card it is logged as is enough.
  await c.notify("_codeaw/client/state", { foreground: true, activeSessionId: s.sessionId, notices: true });
  await ask(c, s.sessionId, 'mcp notify {"message":"Build finished","title":"CI"}');
  expect(c.text(s.sessionId)).toContain("tool-ok: The user has this chat open");
  expect(c.events(s.sessionId, "card").at(-1).event.card).toEqual({ kind: "notice", title: "CI", message: "Build finished" });
  expect(notices()).toEqual([]);

  // On another screen of the app.
  await c.notify("_codeaw/client/state", { foreground: true, notices: true });
  await ask(c, s.sessionId, 'mcp notify {"message":"Look at this"}');
  expect(notices()).toHaveLength(1);

  // In the background.
  await c.notify("_codeaw/client/state", { foreground: false, activeSessionId: s.sessionId, notices: true });
  await ask(c, s.sessionId, 'mcp notify {"message":"Deploy needs you","urgent":true}');
  expect(c.text(s.sessionId)).toContain("tool-ok: Sent to the user's connected devices.");
  expect(notices()[1]).toEqual({ sessionId: s.sessionId, agentId: "fake", agentName: "Fake", message: "Deploy needs you", urgent: true });
  expect(c.events(s.sessionId, "card")).toHaveLength(3);
  expect(pushes).toEqual([]);
});

it("pushes instead when no device confirms that it showed the notice", async () => {
  const { pushes, fetchImpl } = pushRecorder();
  tb = await startTestBridge({ mcpHttp: true, ntfy: { topic: "t", delaySeconds: 0, includeDetails: true, onTurnEnd: false }, fetchImpl });
  const pushed = async (sessionId: string, args: unknown) => {
    const before = pushes.length;
    expect((await callTool(sessionId, "notify", args)).result.content[0].text).toContain("a push notification was sent");
    expect(pushes).toHaveLength(before + 1);
    return pushes.at(-1);
  };

  // An app from before these notices is connected: it is not asked, and its idea of the open chat is not trusted.
  const old = await connect("old-phone"), s = await newFakeSession(old, tb.home);
  await old.notify("_codeaw/client/state", { foreground: true, activeSessionId: s.sessionId });
  await pushed(s.sessionId, { message: "For an older app" });
  expect(old.received.some((r) => r.method === "_codeaw/notify")).toBe(false);

  // A browser tab in the background cannot show it.
  const c = await connect();
  await c.notify("_codeaw/client/state", { foreground: false, notices: true });
  c.noticeShown = false;
  await pushed(s.sessionId, { message: "For a hidden tab" });
  expect(c.received.filter((r) => r.method === "_codeaw/notify")).toHaveLength(1);

  // A phone that was just put away keeps its socket, but the app no longer answers.
  c.noticeShown = undefined;
  tb.bridge.manager.notifyAckMs = 150;
  await pushed(s.sessionId, { message: "For a sleeping phone" });

  // Nobody connected, as when an agent works through the night.
  old.close();
  c.close();
  await untilNobodyIsConnected();
  expect(await pushed(s.sessionId, { message: "Tests passed", title: "Done" })).toEqual(expect.objectContaining({
    topic: "t", message: "Fake有訊息給你\nDone\nTests passed", priority: 3, tags: ["speech_balloon"],
    click: `codeaw://session/${encodeURIComponent(s.sessionId)}`,
  }));
});

it("keeps notification text off a public relay unless details are allowed, and limits a looping agent", async () => {
  const { pushes, fetchImpl } = pushRecorder();
  tb = await startTestBridge({ mcpHttp: true, ntfy: { topic: "t", delaySeconds: 0, onTurnEnd: false }, fetchImpl });
  const c = await connect(), s = await newFakeSession(c, tb.home), quiet = await newFakeSession(c, tb.home);
  c.close();
  await untilNobodyIsConnected();
  for (let i = 0; i < 4; i++) expect((await callTool(s.sessionId, "notify", { message: `Secret step ${i}`, urgent: true })).result.isError).toBeUndefined();
  expect(pushes).toHaveLength(4);
  expect(pushes[0]).toMatchObject({ message: "Fake有訊息給你", priority: 4 });
  const fifth = await callTool(s.sessionId, "notify", { message: "again" });
  expect(fifth.result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("Too many notifications") }] });
  expect(pushes).toHaveLength(4);
  // The limit is per chat.
  expect((await callTool(quiet.sessionId, "notify", { message: "hello" })).result.isError).toBeUndefined();
  expect((await callTool(quiet.sessionId, "notify", { message: "" })).result.isError).toBe(true);
  expect((await callTool(quiet.sessionId, "notify", { message: "x".repeat(501) })).result.isError).toBe(true);
});

it("says so when nobody can be reached", async () => {
  tb = await startTestBridge({ mcpHttp: true });
  const c = await connect(), s = await newFakeSession(c, tb.home);
  c.close();
  await untilNobodyIsConnected();
  expect((await callTool(s.sessionId, "notify", { message: "Done" })).result.content[0].text).toContain("no push service configured");
});

it("answers permission requests for its own tools without asking the user", async () => {
  tb = await startTestBridge({ mcpHttp: true });
  const c = await connect(), s = await newFakeSession(c, tb.home);
  await ask(c, s.sessionId, 'mcp-perm suggest_replies {"replies":["OK"]}');
  expect(c.text(s.sessionId)).toContain("tool-ok");
  // codex-acp asks with only the id of the call; the call it reported first says which tool it is.
  await ask(c, s.sessionId, 'mcp-codex suggest_replies {"replies":["Fine"]}');
  expect(c.events(s.sessionId, "card").map((e) => e.event.card.replies)).toEqual([["OK"], ["Fine"]]);
  expect(c.text(s.sessionId)).not.toContain("permission=");
  expect(c.received.some((r) => r.method === "session/request_permission")).toBe(false);
  expect(c.events(s.sessionId, "permission_request")).toEqual([]);
  // Everything else still asks.
  c.permissionAnswer = () => ({ outcome: { outcome: "selected", optionId: "allow" } });
  await ask(c, s.sessionId, "perm");
  expect(c.received.some((r) => r.method === "session/request_permission")).toBe(true);

  // As Claude Code, Kimi and DeepSeek Harness report their MCP calls.
  expect(isOwnToolCall({ title: "mcp__codeaw__notify" })).toBe(true);
  for (const tool of ["ask_user", "user_questions", "memory_search", "memory_read", "memory_write", "memory_handoff", "memory_sources"]) {
    expect(isOwnToolCall({ title: `mcp__codeaw__${tool}` }), tool).toBe(true);
  }
  expect(isOwnToolCall({ title: "mcp__codeaw__steer_conversation" })).toBe(false);
  expect(isOwnToolCall({ title: "Notify", _meta: { claudeCode: { toolName: "mcp__codeaw__show_files" } } })).toBe(true);
  // As codex-acp reports them: an `execute` call with the server and tool in its input.
  const codex = { title: "mcp.codeaw.suggest_replies", kind: "execute", rawInput: { server: "codeaw", tool: "suggest_replies", arguments: {} } };
  expect(isOwnToolCall(codex)).toBe(true);
  // A permission request may only name the call; the logged call identifies it.
  expect(isOwnToolCall({ toolCallId: "t", title: "Approve tool call" }, codex)).toBe(true);
  expect(isOwnToolCall(undefined, { toolCallId: "t", title: "x" }, { name: "mcp__codeaw__notify" })).toBe(true);
  expect(isOwnToolCall({ title: "mcp__other__notify" })).toBe(false);
  expect(isOwnToolCall({ title: "mcp__codeaw__delete_everything" })).toBe(false);
  expect(isOwnToolCall({ title: "Tool", rawInput: { server: "codeaw", tool: "toString" } })).toBe(false);
  expect(isOwnToolCall({ title: "Tool", rawInput: { server: "other", tool: "notify" } })).toBe(false);
  // A shell command is never one of them, whatever its text says.
  expect(isOwnToolCall({ title: "echo mcp__codeaw__notify", kind: "execute" })).toBe(false);
  expect(isOwnToolCall({ title: "mcp.codeaw.notify", kind: "execute" })).toBe(false);
  expect(isOwnToolCall({ title: "mcp__codeaw__notify", rawInput: { command: "mcp__codeaw__notify" } })).toBe(false);
  expect(isOwnToolCall({ title: "mcp__codeaw__notify", _meta: { claudeCode: { toolName: "Bash" } } })).toBe(false);
  expect(isOwnToolCall({ title: "mcp__codeaw__notify" }, { title: "`mcp__codeaw__notify`", kind: "execute", rawInput: { command: "mcp__codeaw__notify" } })).toBe(false);
});

it("reads CPA quota through the bridge's saved connection, without credentials and without asking", async () => {
  const usage = { plan_type: "team", rate_limit: {
    primary_window: { used_percent: 25, reset_at: 1791284400, limit_window_seconds: 18000 },
    secondary_window: { used_percent: 4, reset_at: 1791284400 + 604800, limit_window_seconds: 604800 },
  } };
  let denied = false;
  const fetchImpl: typeof fetch = async (input, init) => {
    if (denied) return new Response("secret: revoked-key", { status: 401 });
    if (String(input).endsWith("/auth-files")) return Response.json({ files: [
      { name: "codex-user.json", email: "user@example.com", type: "codex", auth_index: "7", access_token: "NEVER_RETURN" },
      { name: "grok.json", email: "grok@example.com", type: "xai", auth_index: "8" },
      { name: "claude-off.json", email: "off@example.com", type: "claude", auth_index: "9", disabled: true },
    ] });
    const body = JSON.parse(String(init?.body));
    if (body.url.includes("grok.com")) return Response.json({ status_code: 200, body: { config: { creditUsagePercent: 33.333, currentPeriod: { type: "weekly", end: "2026-10-09T12:00:00Z" } } } });
    return Response.json({ status_code: 200, body: body.url.includes("reset-credits") ? { available_count: 2 } : usage });
  };
  tb = await startTestBridge({ mcpHttp: true, fetchImpl });
  const c = await connect(), s = await newFakeSession(c, tb.home);
  // Until the app connects CPA, the agent learns where the user can do that.
  expect((await callTool(s.sessionId, "get_cpa_quota", {})).result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("用量與額度") }] });

  await c.request("_codeaw/cpa/configure", { endpoint: "https://cpa.example.com", managementKey: "test-management-secret" });
  const all = (await callTool(s.sessionId, "get_cpa_quota", {})).result;
  expect(all.isError).toBeUndefined();
  expect(all.content[0].text).not.toMatch(/NEVER_RETURN|test-management-secret|auth_index|codex-user\.json/);
  const data = JSON.parse(all.content[0].text);
  expect(data.providers).toEqual(["codex", "grok", "claude"]);
  expect(data.accounts).toMatchObject([
    { account: "user@example.com", provider: "codex", plan: "team", status: "ok", resetsRemaining: 2, windows: [
      { id: "five-hour", remainingPercent: 75, resetAt: "2026-10-06T11:00:00.000Z" }, { id: "weekly", remainingPercent: 96 }] },
    { account: "grok@example.com", provider: "grok", status: "ok", windows: [{ id: "weekly", remainingPercent: 66.7, resetAt: "2026-10-09T12:00:00.000Z" }] },
    { account: "off@example.com", provider: "claude", status: "disabled", windows: [], message: "帳號已停用" },
  ]);

  // Providers can be named the way people say them.
  const codex = JSON.parse((await callTool(s.sessionId, "get_cpa_quota", { provider: "OpenAI" })).result.content[0].text);
  expect(codex.accounts.map((account: any) => account.provider)).toEqual(["codex"]);
  expect((await callTool(s.sessionId, "get_cpa_quota", { provider: "kimi" })).result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("codex, grok, claude") }] });

  // Read-only, so the bridge answers its permission request like the presentation tools'.
  await ask(c, s.sessionId, 'mcp-perm get_cpa_quota {"provider":"grok"}');
  expect(c.text(s.sessionId)).toContain("tool-ok");
  expect(c.received.some((r) => r.method === "session/request_permission")).toBe(false);
  expect(isOwnToolCall({ title: "mcp__codeaw__get_cpa_quota" })).toBe(true);

  // A CPA that refuses the key is reported to the agent, not as an internal error.
  denied = true;
  await c.request("_codeaw/cpa/configure", { endpoint: "https://cpa.example.com", managementKey: "revoked-key" });
  const refused = (await callTool(s.sessionId, "get_cpa_quota", {})).result;
  expect(refused).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("認證失敗") }] });
  expect(refused.content[0].text).not.toContain("revoked-key");
});

it("speaks MCP only to callers holding a chat's token", async () => {
  tb = await startTestBridge({ mcpHttp: true, mcp: { instructions: "Reply in Traditional Chinese." } });
  const c = await connect(), s = await newFakeSession(c, tb.home);
  const mcp = tb.bridge.manager.mcp!;
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
  expect((await fetch(mcp.url, { method: "POST", body })).status).toBe(401);
  expect((await fetch(mcp.url, { method: "POST", headers: { Authorization: `Bearer ${"0".repeat(64)}` }, body })).status).toBe(401);
  // A device token opens the app's API, not the agents' endpoint, and the reverse.
  expect((await fetch(mcp.url, { method: "POST", headers: { Authorization: `Bearer ${tb.tokenFor("phone")}` }, body })).status).toBe(401);
  expect((await fetch(`${tb.http}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${mcp.tokenFor(s.sessionId)}` }, body })).status).toBe(401);
  expect((await fetch(`${tb.http}/api/device`, { headers: { Authorization: `Bearer ${mcp.tokenFor(s.sessionId)}` } })).status).toBe(401);
  expect((await post(s.sessionId, body, { Origin: "https://evil.example" })).status).toBe(403);
  const get = await fetch(mcp.url, { headers: { Authorization: `Bearer ${mcp.tokenFor(s.sessionId)}` } });
  expect([get.status, get.headers.get("allow")]).toEqual([405, "POST"]);
  expect((await fetch(mcp.url.replace("/mcp", "/other"), { method: "POST", body })).status).toBe(404);

  const init = await rpc(s.sessionId, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  expect(init.result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "codeaw" } });
  expect(init.result.instructions).toContain("You are running through codeaw.");
  for (const tool of ["show_files", "suggest_replies", "notify", "get_cpa_quota"]) expect(init.result.instructions).toContain(`- ${tool}:`);
  for (const tool of MEMORY_TOOL_NAMES) if (tool !== "memory_sources") expect(init.result.instructions).toContain(tool);
  expect(init.result.instructions.endsWith("\n\nReply in Traditional Chinese.")).toBe(true);
  expect(mcp.clientOf(s.sessionId)).toBe("test");
  expect((await rpc(s.sessionId, "initialize", { protocolVersion: "1999-01-01" })).result.protocolVersion).toBe("2025-11-25");

  const initialized = await post(s.sessionId, { jsonrpc: "2.0", method: "notifications/initialized" });
  expect([initialized.status, await initialized.text()]).toEqual([202, ""]);
  expect(await rpc(s.sessionId, "ping")).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
  const { tools } = (await rpc(s.sessionId, "tools/list")).result;
  expect(tools.map((tool: any) => tool.name)).toEqual(["show_files", "suggest_replies", "notify", "get_cpa_quota", ...MEMORY_TOOL_NAMES]);
  for (const tool of tools) {
    expect(tool.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
    expect(tool.description.length).toBeGreaterThan(80);
    expect(tool.annotations).toMatchObject({ readOnlyHint: tool.name !== "memory_write", destructiveHint: false });
  }
  expect((await callTool(s.sessionId, "format_disk", {})).error.code).toBe(-32602);
  expect((await rpc(s.sessionId, "tools/call", { name: "notify", arguments: [] })).error.code).toBe(-32602);
  expect((await rpc(s.sessionId, "resources/list")).error.code).toBe(-32601);
  const garbled = await post(s.sessionId, "{nope");
  expect([garbled.status, (await garbled.json() as any).error.code]).toEqual([400, -32700]);
  const batch = await (await post(s.sessionId, [{ jsonrpc: "2.0", id: "a", method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: "b", method: "nope" }])).json();
  expect(batch).toEqual([{ jsonrpc: "2.0", id: "a", result: {} }, { jsonrpc: "2.0", id: "b", error: { code: -32601, message: "Method not found: nope" } }]);

  // A token whose chat the agent has not named yet can list tools but not act.
  const unbound = mcp.issue();
  const early = await fetch(mcp.url, { method: "POST", headers: { Authorization: `Bearer ${unbound}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "notify", arguments: { message: "hi" } } }) });
  expect((await early.json() as any).result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("still starting") }] });
});

it("tells clients that drop the server's instructions about codeaw in a tool description", async () => {
  tb = await startTestBridge({ mcpHttp: true, mcp: { instructions: "Reply in Traditional Chinese." } });
  const c = await connect(), s = await newFakeSession(c, tb.home);
  const list = async (client?: string) => {
    if (client) await rpc(s.sessionId, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: client, version: "1" } });
    return (await rpc(s.sessionId, "tools/list")).result.tools as { name: string; description: string }[];
  };
  // Claude Code puts the instructions in its system prompt; repeating them would be noise.
  const plain = await list("claude-code");
  for (const tool of plain) expect(tool.description).not.toContain("codeaw app");
  const setting = `About this whole conversation: You are running through codeaw. The user talks to you from the codeaw app, usually on a phone, while you work on their computer "${os.hostname()}".`;
  for (const client of ["codex-mcp-client", "some-new-agent"]) {
    const noted = await list(client);
    expect(noted[0].description).toBe(`${plain[0].description}\n\n${setting}\nReply in Traditional Chinese.`);
    expect(noted.slice(1)).toEqual(plain.slice(1));
  }
  // Also before the client has said who it is.
  const unnamed = tb.bridge.manager.mcp!.issue();
  const early = await fetch(tb.bridge.manager.mcp!.url, { method: "POST", headers: { Authorization: `Bearer ${unnamed}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  expect((await early.json() as any).result.tools[0].description).toContain(setting);
  // The tools it is told about are the ones it gets.
  expect(tb.bridge.manager.agentInstructions("fake")).toBe(tb.bridge.manager.mcp!.instructions);
  expect(tb.bridge.manager.agentInstructions("nobody")).toBeUndefined();

  // Some model APIs reject long tool descriptions: the user's text is cut to fit, never the rest.
  const base = mcpToolNote("pc", undefined, 1000);
  expect(base).toBe('About this whole conversation: You are running through codeaw. The user talks to you from the codeaw app, usually on a phone, while you work on their computer "pc".');
  expect(mcpToolNote("pc", "  Be brief.  ", 1000)).toBe(`${base}\nBe brief.`);
  const cut = mcpToolNote("pc", "word ".repeat(200), base.length + 101);
  expect(cut).toHaveLength(base.length + 101);
  expect(cut.startsWith(`${base}\nword word`)).toBe(true);
  expect(cut.endsWith("word…")).toBe(true);
  expect(mcpToolNote("pc", "Be brief and kind to the reader, always.", base.length + 20)).toBe(base);
  expect(mcpToolNote("pc", "Be brief.", base.length - 1)).toBe("");
  await tb.stop();

  tb = await startTestBridge({ mcpHttp: true, mcp: { instructions: "Keep it short. ".repeat(260) } });
  const long = await newFakeSession(await connect(), tb.home);
  const { tools } = (await rpc(long.sessionId, "tools/list")).result;
  expect(tools[0].description.length).toBeLessThanOrEqual(1024);
  expect(tools[0].description.length).toBeGreaterThan(1000);
  expect(tools[0].description.endsWith("…")).toBe(true);
  expect((await rpc(long.sessionId, "initialize", {})).result.instructions).toContain("Keep it short. ".repeat(260).trim());
});

it("leaves agents alone when the tools are turned off", async () => {
  tb = await startTestBridge({ mcpHttp: true, mcp: { enabled: false } });
  let c = await connect();
  expect(c.init._meta.codeaw.agentTools).toBeUndefined();
  expect(tb.bridge.manager.mcp).toBeUndefined();
  expect(tb.bridge.manager.agentInstructions("fake")).toBeUndefined();
  let s = await newFakeSession(c, tb.home);
  expect(setups(s.sessionId)[0].servers).toEqual([]);
  await ask(c, s.sessionId, 'mcp notify {"message":"x"}');
  expect(c.text(s.sessionId)).toContain("no codeaw server");
  c.close();
  await tb.stop();

  // One agent can opt out while the others keep the tools.
  tb = await startTestBridge({ mcpHttp: true, agent: { mcp: false } });
  c = await connect();
  expect(c.init._meta.codeaw.agentTools).toEqual(["show_files", "suggest_replies", "notify", "get_cpa_quota", ...MEMORY_TOOL_NAMES]);
  s = await newFakeSession(c, tb.home);
  expect(setups(s.sessionId)[0].servers).toEqual([]);
  expect(tb.bridge.manager.agentInstructions("fake")).toBeUndefined();
});


it("only advertises and accepts conversation tools when enabled", async () => {
  tb = await startTestBridge({ mcpHttp: true });
  const c = await connect(), s = await newFakeSession(c, tb.home);
  expect((await callTool(s.sessionId, "list_conversations", {})).error).toMatchObject({ code: -32602 });
  expect(isOwnToolCall({ title: "mcp__codeaw__create_conversation" })).toBe(false);
  expect(isOwnToolCall({ rawInput: { server: "codeaw", tool: "continue_conversation" } })).toBe(false);
  expect(isOwnToolCall({ title: "mcp__codeaw__steer_conversation" })).toBe(false);
});

it("creates, follows and continues another ACP agent without crossing working directories", async () => {
  tb = await startTestBridge({ mcpHttp: true, mcp: { conversations: true }, otherAgents: ["reviewer"] });
  const c = await connect(), s = await newFakeSession(c, tb.home);
  const elsewhere = path.join(tb.home, "elsewhere");
  fs.mkdirSync(elsewhere);
  const privateChat = await newFakeSession(c, elsewhere);
  const invoke = (name: string, args: unknown, source = s.sessionId) => callTool(source, name, args);
  const success = async (name: string, args: unknown) => {
    const r = await invoke(name, args);
    expect(r.result?.isError).toBeUndefined();
    return JSON.parse(r.result.content[0].text);
  };
  const tools = (await rpc(s.sessionId, "tools/list")).result.tools;
  expect(tools.map((t: any) => t.name)).toEqual(c.init._meta.codeaw.agentTools);
  expect(tools.some((t: any) => t.inputSchema.properties?.bridgeId)).toBe(false);
  expect(tb.bridge.manager.mcp!.instructions).not.toContain("mutationId");
  expect((await invoke("create_conversation", { bridgeId: `b_${"1".repeat(32)}`, mutationId: randomUUID(), agentId: "reviewer" }))
    .result.isError).toBe(true);
  expect(tools.find((t: any) => t.name === "continue_conversation").annotations).toMatchObject({ readOnlyHint: false, openWorldHint: true });
  expect(tools.find((t: any) => t.name === "steer_conversation").annotations).toMatchObject({ readOnlyHint: false, openWorldHint: true });
  expect(await success("list_conversations", {})).toMatchObject({
    currentAgentId: "fake", agents: [{ agentId: "fake", name: "Fake" }, { agentId: "reviewer" }], conversations: [], nextOffset: null,
  });
  for (const id of [privateChat.sessionId, s.sessionId, "reviewer:unknown"]) {
    expect((await invoke("follow_conversation", { sessionId: id })).result.isError).toBe(true);
    expect((await invoke("continue_conversation", { sessionId: id, message: "echo private" })).result.isError).toBe(true);
    expect((await invoke("steer_conversation", { sessionId: id, message: "private" })).result.isError).toBe(true);
  }
  expect((await invoke("create_conversation", { agentId: "missing" })).result.isError).toBe(true);

  const { sessionId } = await success("create_conversation", { agentId: "reviewer" });
  expect(sessionId).toMatch(/^reviewer:/);
  expect((await success("list_conversations", {})).conversations).toEqual([{ sessionId, agentId: "reviewer", state: "idle" }]);
  await c.waitFor(() => c.events(s.sessionId, "card").length === 1);
  expect(c.events(s.sessionId, "card")[0].event.card).toEqual({ kind: "conversation", sessionId, title: "reviewer" });
  expect((await success("follow_conversation", { sessionId })).messages).toEqual([]);

  // The target keeps running independently; its approval is not auto-granted.
  const started = await success("continue_conversation", { sessionId, message: "perm" });
  expect(started).toMatchObject({ sessionId, promptId: expect.any(String), cursor: expect.any(String), state: "running" });
  c.permissionAnswer = () => ({ outcome: { outcome: "selected", optionId: "reject" } });
  expect((await invoke("continue_conversation", { sessionId, message: "echo duplicate" })).result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("busy") }] });
  expect((await invoke("create_conversation", {}, sessionId)).result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("delegated turn") }] });
  await c.request("session/load", { sessionId, cwd: tb.home, mcpServers: [] });
  await c.waitFor(() => c.events(sessionId, "state").some((e) => e.event.stopReason === "end_turn"));
  expect(c.received.some(r => r.method === "session/request_permission" && r.params.sessionId === sessionId)).toBe(true);
  expect(c.updates(sessionId).find(({ update }) => update.sessionUpdate === "user_message_chunk").update._meta.codeaw.sourceSessionId).toBe(s.sessionId);
  const result = await success("follow_conversation", { sessionId, cursor: started.cursor, format: "chunks" });
  expect(result).toMatchObject({ state: "idle", stopReason: "end_turn", hasMore: false, chunks: [{ role: "assistant", promptId: started.promptId, text: "rejected" }] });
  expect((await success("follow_conversation", { sessionId, cursor: result.nextCursor })).chunks).toEqual([]);
  expect((await invoke("follow_conversation", { sessionId, cursor: "dead:0:0" })).result.isError).toBe(true);

  // An MCP write requested through ACP's permission flow still needs the normal approval.
  await ask(c, s.sessionId, 'mcp-perm create_conversation {}');
  expect(c.text(s.sessionId)).toContain("permission=reject");
  await c.request("session/delete", { sessionId });
  expect((await success("list_conversations", {})).conversations).toEqual([]);
});

it("inserts one message into the original delegated run, without waiting for completion or granting other chats access", async () => {
  tb = await startTestBridge({ mcpHttp: true, mcp: { conversations: true }, steering: true });
  const c = await connect();
  const source = (await newFakeSession(c, tb.home)).sessionId;
  const stranger = (await newFakeSession(c, tb.home)).sessionId;
  const sessionId = (await newFakeSession(c, tb.home)).sessionId;
  const steer = async (id: string, extra = {}) =>
    (await callTool(id, "steer_conversation", { sessionId, message: "補充", ...extra })).result;
  expect((await steer(source)).isError).toBe(true); // idle
  const started = JSON.parse((await callTool(source, "continue_conversation", { sessionId, message: "slow 40" })).result.content[0].text);
  await c.waitFor(() => c.text(sessionId).length > 0);
  const follow = async (id: string, cursor?: string) =>
    JSON.parse((await callTool(id, "follow_conversation", { sessionId, cursor, format: "chunks" })).result.content[0].text);
  expect(await follow(source)).toMatchObject({ activePromptId: started.promptId, canSteer: true });
  expect((await follow(stranger)).canSteer).toBe(false);
  expect((await steer(stranger)).isError).toBe(true);
  for (const extra of [{ promptId: "expired" }, { message: "  " }, { permissions: "auto_approve" }]) {
    expect((await steer(source, extra)).isError).toBe(true);
  }
  const result = JSON.parse((await steer(source, { promptId: started.promptId })).content[0].text);
  expect(result).toMatchObject({ sessionId, steered: true, runId: started.runId, turnPromptId: started.promptId, state: "running" });
  await c.waitFor(() => c.text(sessionId).includes("[steer:補充]"));
  const inserted = c.updates(sessionId).filter(u => u.update._meta?.codeaw?.promptId === result.promptId);
  expect(inserted[0].update._meta.codeaw.sourceSessionId).toBe(source);
  expect(inserted.at(-1).update._meta.codeaw).toMatchObject({ steered: true, queued: false });
  expect(c.text(sessionId, "user_message_chunk")).toBe("slow 40補充");
  expect(c.events(sessionId, "prompt_receipt").filter(p => p.event.promptId === result.promptId).map(p => p.event.status)).toEqual(["received", "read"]);
  expect(c.events(source, "card").at(-1).event.card).toMatchObject({ kind: "conversation", sessionId });
  expect((await follow(source, result.cursor)).chunks).toContainEqual(expect.objectContaining({ role: "assistant", text: "[steer:補充]" }));
  const manager = tb.bridge.manager;
  expect(manager.listRuns({ sessionId }).runs).toHaveLength(1);
  expect(manager.runEvents({ sessionId, runId: started.runId }).events.filter(e => e.type === "run.steered"))
    .toMatchObject([{ payload: { promptId: result.promptId } }]);
  await c.notify("session/cancel", { sessionId });
  await c.waitFor(() => c.events(sessionId, "state").at(-1)?.event.state === "idle");
});

it("steers an interactive turn but never queues a rejected or uncertain MCP insertion", async () => {
  tb = await startTestBridge({ mcpHttp: true, mcp: { conversations: true }, steering: true });
  const c = await connect();
  const source = (await newFakeSession(c, tb.home)).sessionId;
  const sessionId = (await newFakeSession(c, tb.home)).sessionId;
  const first = ask(c, sessionId, "slow 25");
  await c.waitFor(() => c.text(sessionId).length > 0);
  const steer = async (message: string) => (await callTool(source, "steer_conversation", { sessionId, message })).result;
  const spy = vi.spyOn(tb.bridge.registry.get("fake"), "request");
  spy.mockResolvedValueOnce({ outcome: "promptRequired" });
  expect((await steer("echo declined")).isError).toBe(true);
  spy.mockRejectedValueOnce(new Error("lost acknowledgement"));
  expect(await steer("echo uncertain")).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("not confirmed") }] });
  expect((await steer("correction")).isError).toBeUndefined();
  await first;
  expect(c.text(sessionId)).toContain("[steer:correction]");
  expect(spy.mock.calls.map(([method]) => method)).toEqual(Array(3).fill("_session/steering"));
  expect(tb.bridge.manager.listRuns({ sessionId }).runs).toHaveLength(1);
});

it("changes a Codex goal for another chat but does not insert its other commands as text", async () => {
  // With `fork` the fake agent calls itself codex-acp.
  tb = await startTestBridge({ mcpHttp: true, mcp: { conversations: true }, steering: true, fork: true });
  const c = await connect();
  const source = (await newFakeSession(c, tb.home)).sessionId;
  const sessionId = (await newFakeSession(c, tb.home)).sessionId;
  await c.waitFor(() => c.updates(sessionId).some((u) => u.update.sessionUpdate === "available_commands_update"));
  tb.bridge.manager.onUpdate("fake", { sessionId: sessionId.slice(sessionId.indexOf(":") + 1), update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "goal", description: "" }, { name: "compact", description: "" }] } });
  const first = ask(c, sessionId, "slow 25");
  await c.waitFor(() => c.text(sessionId).length > 0);
  const steer = async (message: string) => (await callTool(source, "steer_conversation", { sessionId, message })).result;
  const spy = vi.spyOn(tb.bridge.registry.get("fake"), "request");
  expect(await steer("/compact")).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("only between turns") }] });
  expect(spy).not.toHaveBeenCalled();
  spy.mockResolvedValueOnce({});
  expect((await steer("/goal pause")).isError).toBeUndefined();
  spy.mockRejectedValueOnce(new Error("no goal exists"));
  expect(await steer("/goal clear")).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("no goal exists") }] });
  expect(spy.mock.calls.map(([method, params]: any) => [method, params.action])).toEqual([["_session/goal", "pause"], ["_session/goal", "clear"]]);
  await first;
  expect(c.text(sessionId)).not.toContain("steer");
});

it("does not send a prompt to an agent without steering support", async () => {
  tb = await startTestBridge({ mcpHttp: true, mcp: { conversations: true } });
  const c = await connect();
  const source = (await newFakeSession(c, tb.home)).sessionId;
  const sessionId = (await newFakeSession(c, tb.home)).sessionId;
  const first = ask(c, sessionId, "slow 12");
  await c.waitFor(() => c.text(sessionId).length > 0);
  expect((await callTool(source, "steer_conversation", { sessionId, message: "echo never" })).result)
    .toMatchObject({ isError: true, content: [{ text: expect.stringContaining("does not support steering") }] });
  await first;
  expect(c.text(sessionId, "user_message_chunk")).toBe("slow 12");
});

it("requires fresh consent to steer an elevated turn and never carries it over to a replacement turn", async () => {
  tb = await startTestBridge({ mcpHttp: true, mcp: { conversations: true }, steering: true });
  const c = await connect();
  const source = (await newFakeSession(c, tb.home, { autoAccept: "all" })).sessionId;
  const sessionId = (await newFakeSession(c, tb.home)).sessionId;
  const confirm = { outcome: { outcome: "selected", optionId: "confirm" } };
  c.permissionAnswer = () => confirm;
  await ask(c, source, `mcp continue_conversation ${JSON.stringify({ sessionId, message: "slow 100", permissions: "review" })}`);
  await c.waitFor(() => c.text(sessionId).length > 0);
  const insert = (message: string) => ask(c, source, `mcp steer_conversation ${JSON.stringify({ sessionId, message })}`);
  await insert("approved");
  await c.waitFor(() => c.text(sessionId).includes("[steer:approved]"));
  expect(c.permissionSignals).toHaveLength(2);
  let allow!: () => void;
  c.permissionAnswer = () => new Promise(resolve => { allow = () => resolve(confirm); });
  const pending = insert("late");
  await c.waitFor(() => !!allow);
  await c.notify("session/cancel", { sessionId });
  await c.waitFor(() => c.events(sessionId, "state").at(-1)?.event.state === "idle");
  const next = ask(c, sessionId, "slow 15");
  await c.waitFor(() => c.events(sessionId, "state").at(-1)?.event.state === "running");
  allow();
  await Promise.all([pending, next]);
  expect(c.text(source)).toContain("tool-error");
  expect(c.text(sessionId, "user_message_chunk")).not.toContain("late");
});

it("reaches another folder's conversations only after a device confirms that folder for the chat", async () => {
  tb = await startTestBridge({ mcpHttp: true, mcp: { conversations: true }, otherAgents: ["reviewer"] });
  const c = await connect();
  const source = (await newFakeSession(c, tb.home)).sessionId;
  const stranger = (await newFakeSession(c, tb.home)).sessionId;
  const other = path.join(tb.home, "other"), fresh = path.join(tb.home, "fresh");
  fs.mkdirSync(other); fs.mkdirSync(fresh);
  const existing = (await newFakeSession(c, other)).sessionId;
  const failure = async (id: string, name: string, args: unknown) => {
    const r = await callTool(id, name, args);
    expect(r.result.isError).toBe(true);
    return r.result.content[0].text as string;
  };
  const lastResult = () => JSON.parse(c.text(source).split("tool-ok: ").at(-1)!);
  const confirmations = () => c.events(source, "permission_request").length;

  // Only existing folders the devices may open; another folder is never reached silently.
  expect(await failure(source, "list_conversations", { cwd: "relative" })).toContain("absolute");
  expect(await failure(source, "list_conversations", { cwd: path.dirname(tb.home) })).toContain("outside the allowed workspaces");
  expect(await failure(source, "create_conversation", { cwd: path.join(tb.home, "missing") })).toContain("does not exist");
  expect(await failure(source, "list_conversations", { cwd: other })).toContain("active turn");
  expect(await failure(source, "follow_conversation", { sessionId: existing })).toContain("list_conversations");

  c.permissionAnswer = () => ({ outcome: { outcome: "selected", optionId: "reject" } });
  await ask(c, source, `mcp list_conversations ${JSON.stringify({ cwd: other })}`);
  expect(c.text(source)).toContain("did not confirm");
  expect(await failure(source, "follow_conversation", { sessionId: existing })).toContain("list_conversations");

  c.permissionAnswer = () => ({ outcome: { outcome: "selected", optionId: "confirm" } });
  await ask(c, source, `mcp list_conversations ${JSON.stringify({ cwd: other })}`);
  expect(lastResult()).toMatchObject({ conversations: [{ sessionId: existing, agentId: "fake", state: "idle" }], nextOffset: null });
  expect(lastResult().cwd).toBe(fs.realpathSync.native(other));
  expect(c.events(source, "permission_request").at(-1).event.toolCall.content[0].content.text).toContain(fs.realpathSync.native(other));
  const seen = confirmations();
  // The grant stays with this chat: no second confirmation, and other chats still cannot see it.
  expect(JSON.parse((await callTool(source, "follow_conversation", { sessionId: existing })).result.content[0].text)).toMatchObject({ sessionId: existing });
  expect(await failure(stranger, "follow_conversation", { sessionId: existing })).toContain("list_conversations");
  const { sessionId: here } = JSON.parse((await callTool(source, "create_conversation", { cwd: other })).result.content[0].text);
  expect(tb.bridge.manager.mcpSession(here)!.cwd).toBe(fs.realpathSync.native(other));
  expect(JSON.parse((await callTool(source, "list_conversations", {})).result.content[0].text).conversations).toEqual([
    expect.objectContaining({ sessionId: stranger }),
  ]);
  expect(confirmations()).toBe(seen);

  await ask(c, source, `mcp create_conversation ${JSON.stringify({ agentId: "reviewer", cwd: fresh })}`);
  expect(confirmations()).toBe(seen + 1);
  const created = lastResult();
  expect(created).toMatchObject({ sessionId: expect.stringMatching(/^reviewer:/), agentId: "reviewer", cwd: fs.realpathSync.native(fresh), state: "idle" });
  expect(tb.bridge.manager.mcpSession(created.sessionId)!.cwd).toBe(fs.realpathSync.native(fresh));
  expect(JSON.parse((await callTool(source, "continue_conversation", { sessionId: created.sessionId, message: "echo hi" })).result.content[0].text))
    .toMatchObject({ sessionId: created.sessionId, state: "running" });
});

it("discovers no-project chats without guessing a cwd, then confirms only the selected chat's folder", async () => {
  tb = await startTestBridge({ mcpHttp: true, mcp: { conversations: true } });
  const c = await connect();
  const project = await newFakeSession(c, tb.home);
  tb.loaded.config.workspaces = [];
  const source = (await newFakeSession(c, "", { projectless: true })).sessionId;
  const target = await newFakeSession(c, "", { projectless: true });
  const other = await newFakeSession(c, "", { projectless: true });
  const { sessionId } = target;
  await ask(c, sessionId, "title Deployment");
  await ask(c, sessionId, "echo transcript only");
  const invoke = async (name: string, args: object) => {
    const start = c.text(source).length;
    await ask(c, source, `mcp ${name} ${JSON.stringify(args)}`);
    return c.text(source).slice(start);
  };
  const read = async (id: string, target: string) => (await callTool(id, "follow_conversation", { sessionId: target })).result;
  const list = async () => JSON.parse((await callTool(source, "list_conversations", {})).result.content[0].text);
  const tools = (await rpc(source, "tools/list")).result.tools;
  expect(tools.find((t: any) => t.name === "list_conversations").inputSchema.properties.projectless).toMatchObject({ type: "boolean" });
  expect((await list()).conversations).toEqual([]);
  for (const args of [{ projectless: "true" }, { projectless: true, cwd: tb.home }, { projectless: true }]) {
    expect((await callTool(source, "list_conversations", args)).result.isError).toBe(true);
  }

  let approve = false;
  c.permissionAnswer = () => ({ outcome: { outcome: "selected", optionId: approve ? "confirm" : "reject" } });
  expect(await invoke("list_conversations", { projectless: true })).toContain("did not confirm");
  expect(c.text(source)).not.toContain(sessionId);
  approve = true;
  const catalog = await invoke("list_conversations", { projectless: true });
  expect(catalog).not.toContain("transcript only");
  expect(catalog).not.toContain(project.sessionId);
  expect(catalog).not.toContain("cwd");
  const page = JSON.parse(catalog.slice("tool-ok: ".length));
  expect(page.conversations).toHaveLength(2);
  expect(page.conversations).toContainEqual(expect.objectContaining({ sessionId, title: "Deployment" }));
  expect(page.conversations).toContainEqual(expect.objectContaining({ sessionId: other.sessionId }));
  // Seeing a title isn't permission to read, send, or change settings.
  expect((await read(source, sessionId)).isError).toBe(true);
  expect((await callTool(source, "continue_conversation", { sessionId, message: "echo not allowed" })).result.isError).toBe(true);
  expect((await callTool(source, "get_conversation_settings", { sessionId })).result.isError).toBe(true);
  approve = false;
  expect(await invoke("follow_conversation", { sessionId })).toContain("did not confirm");
  expect((await read(source, sessionId)).isError).toBe(true);
  approve = true;
  expect(await invoke("follow_conversation", { sessionId })).toContain("transcript only");
  expect(c.events(source, "permission_request").at(-1).event.toolCall.content[0].content.text).toContain(sessionId);
  expect((await read(source, sessionId)).isError).toBeUndefined();
  expect((await read(source, other.sessionId)).isError).toBe(true);
  expect((await read(other.sessionId, sessionId)).isError).toBe(true);
  expect((await list()).conversations).toEqual([]);
  expect((await callTool(source, "continue_conversation", { sessionId, message: "echo more" })).result.isError).toBeUndefined();
  await c.waitFor(() => c.text(sessionId).includes("more"));
});

it("limits no-project discovery to one approved turn and pages only eligible, managed local chats", async () => {
  tb = await startTestBridge({ mcpHttp: true, mcp: { conversations: true } });
  const c = await connect();
  const source = (await newFakeSession(c, tb.home, { autoAccept: "all" })).sessionId;
  const store = new SessionStore(tb.loaded.dataDir);
  const saved = store.readMeta(source)!;
  const ids = Array.from({ length: 51 }, (_, i) => `fake:local-${i}`);
  for (const id of ids) {
    store.writeMeta({ ...saved, id, backendId: id.slice(5), projectless: true, cwd: store.createChatDirectory() });
  }
  const privateDir = store.createChatDirectory();
  for (const overrides of [{ peerOwner: "other-bridge/source" }, { connection: "desktop" as const }, { projectless: false },
    { origin: "native" as const }, { agentId: "unknown" }, { cwd: tb.home }, { cwd: path.join(path.dirname(privateDir), randomUUID()) }]) {
    const backendId = randomUUID();
    store.writeMeta({ ...saved, id: `fake:${backendId}`, backendId, projectless: true, cwd: privateDir, ...overrides });
  }
  const turn = ask(c, source, "slow 500");
  await c.waitFor(() => c.text(source).length > 0);
  try {
    const page = async (offset: number) => JSON.parse((await callTool(source, "list_conversations", { projectless: true, offset })).result.content[0].text);
    const first = await page(0), last = await page(first.nextOffset);
    expect(first).toMatchObject({ projectless: true, nextOffset: 50 });
    expect(last.nextOffset).toBeNull();
    expect([...first.conversations, ...last.conversations].map(t => t.sessionId).sort()).toEqual(ids.sort());
    await c.waitFor(() => c.events(source, "permission_request").length > 0);
    expect(c.events(source, "permission_request")).toHaveLength(1);
    expect((await callTool(source, "list_conversations", { cwd: privateDir })).result.isError).toBe(true);
  } finally {
    await c.notify("session/cancel", { sessionId: source });
    await turn;
  }
  expect((await callTool(source, "list_conversations", { projectless: true })).result.isError).toBe(true);
  await ask(c, source, 'mcp list_conversations {"projectless":true}');
  expect(c.events(source, "permission_request")).toHaveLength(2);
});

it("handles a known no-project ID or a flattened chat path without opening the bridge data directory", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-projectless-"));
  scratch.push(workspace);
  tb = await startTestBridge({ home: path.join(workspace, ".codeaw"), mcpHttp: true, mcp: { conversations: true } });
  tb.loaded.config.workspaces = [workspace];
  const c = await connect();
  const source = (await newFakeSession(c, tb.home, { autoAccept: "all" })).sessionId;
  const a = await newFakeSession(c, "", { projectless: true });
  const b = await newFakeSession(c, "", { projectless: true });
  const cwd = b._meta.codeaw.cwd;
  const flattened = path.join(workspace, ".codeaw-data", "chats", path.basename(cwd));
  const regular = await newFakeSession(c, cwd);
  await ask(c, a.sessionId, "echo found by ID");
  await ask(c, source, `mcp follow_conversation ${JSON.stringify({ sessionId: a.sessionId })}`);
  expect(c.text(source)).toContain("found by ID");
  await ask(c, source, `mcp list_conversations ${JSON.stringify({ cwd: flattened })}`);
  const result = JSON.parse(c.text(source).split("tool-ok: ").at(-1)!);
  expect(result).toMatchObject({ cwd, conversations: [{ sessionId: b.sessionId }] });
  expect(c.events(source, "permission_request")).toHaveLength(2);
  expect(c.permissionSignals).toHaveLength(0);
  expect((await callTool(source, "list_conversations", { cwd })).result.isError).toBeUndefined();
  expect((await callTool(source, "follow_conversation", { sessionId: b.sessionId })).result.isError).toBeUndefined();
  // A managed directory grant is never a normal project workspace grant.
  expect((await callTool(source, "follow_conversation", { sessionId: regular.sessionId })).result.isError).toBe(true);
  expect((await callTool(source, "create_conversation", { cwd })).result.isError).toBe(true);
  const unowned = path.join(path.dirname(cwd), randomUUID());
  fs.mkdirSync(unowned);
  for (const dir of [tb.loaded.dataDir, path.dirname(cwd), unowned, path.join(tb.home, "wrong", "chats", path.basename(cwd))]) {
    const start = c.text(source).length;
    await ask(c, source, `mcp list_conversations ${JSON.stringify({ cwd: dir })}`);
    expect(c.text(source).slice(start)).toMatch(/^tool-error:/);
  }
  expect(c.events(source, "permission_request")).toHaveLength(2);
  // A real project at that spelling must never be redirected, even with a matching UUID.
  fs.mkdirSync(flattened, { recursive: true });
  const real = await newFakeSession(c, flattened);
  await ask(c, source, `mcp list_conversations ${JSON.stringify({ cwd: flattened })}`);
  expect(JSON.parse(c.text(source).split("tool-ok: ").at(-1)!)).toMatchObject({
    cwd: fs.realpathSync.native(flattened), conversations: [{ sessionId: real.sessionId }],
  });
  // Even a previously granted chat must not follow a replacement junction.
  expect(path.dirname(cwd)).toBe(path.join(tb.loaded.dataDir, "chats"));
  fs.rmdirSync(cwd);
  fs.symlinkSync(unowned, cwd, "junction");
  expect((await callTool(source, "follow_conversation", { sessionId: b.sessionId })).result.isError).toBe(true);
});

it("does not save a no-project grant when the selected chat disappears during confirmation", async () => {
  tb = await startTestBridge({ mcpHttp: true, mcp: { conversations: true } });
  const c = await connect();
  const source = (await newFakeSession(c, "", { projectless: true })).sessionId;
  const { sessionId } = await newFakeSession(c, "", { projectless: true });
  const sibling = JSON.parse((await callTool(sessionId, "create_conversation", {})).result.content[0].text);
  let confirm!: () => void;
  c.permissionAnswer = () => new Promise(resolve => { confirm = () => resolve({ outcome: { outcome: "selected", optionId: "confirm" } }); });
  const pending = ask(c, source, `mcp follow_conversation ${JSON.stringify({ sessionId })}`);
  await c.waitFor(() => !!confirm);
  await c.request("session/delete", { sessionId });
  confirm();
  await pending;
  expect(c.text(source)).toContain("target chat changed");
  expect((await callTool(source, "follow_conversation", { sessionId: sibling.sessionId })).result.isError).toBe(true);
});

it("pages transcript text without dropping Unicode at the response boundary", () => {
  const value = "x".repeat(11999) + "🎉tail";
  const entries = [{ kind: "update", seq: 1, t: 0, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } } }] as const;
  const first = transcriptPage([...entries], "abc");
  expect(first).toMatchObject({ hasMore: true, chunks: [{ text: "x".repeat(11999) }] });
  expect(transcriptPage([...entries], "abc", first.nextCursor)).toMatchObject({ hasMore: false, chunks: [{ text: "🎉tail" }] });
});


it("lets only the originating chat review exact one-time permissions after a device grants review", async () => {
  tb = await startTestBridge({ mcpHttp: true, mcp: { conversations: true } });
  const c = await connect();
  const source = (await newFakeSession(c, tb.home)).sessionId;
  const target = (await newFakeSession(c, tb.home)).sessionId;
  const stranger = (await newFakeSession(c, tb.home)).sessionId;
  const args = { sessionId: target, message: "perm", permissions: "review" };
  let confirm = false;
  c.permissionAnswer = (request) => request.sessionId === source
    ? { outcome: { outcome: "selected", optionId: confirm ? "confirm" : "reject" } }
    : new Promise(() => undefined); // a human could still answer on a paired device
  await ask(c, source, `mcp continue_conversation ${JSON.stringify(args)}`);
  expect(c.text(source)).toContain("did not confirm");
  expect(c.updates(target).some(({ update }) => update.sessionUpdate === "user_message_chunk")).toBe(false);
  confirm = true;
  await ask(c, source, `mcp continue_conversation ${JSON.stringify(args)}`);
  await c.waitFor(() => c.events(target, "permission_request").length === 1);
  const read = async (id: string) => JSON.parse((await callTool(id, "follow_conversation", { sessionId: target })).result.content[0].text);
  expect((await read(stranger)).permissions).toBeUndefined();
  const pending = (await read(source)).permissions;
  expect(pending).toMatchObject([{ promptId: expect.any(String), requestId: expect.any(String), title: "rm -rf build", kind: "delete", decisions: ["allow", "reject"] }]);
  const { promptId, requestId } = pending[0];
  const answer = { sessionId: target, promptId, requestId, decision: "allow" };
  for (const [id, input] of [[stranger, answer], [source, { ...answer, promptId: "wrong" }]]) {
    expect((await callTool(id as string, "respond_conversation_permission", input)).result.isError).toBe(true);
  }
  expect((await callTool(source, "respond_conversation_permission", answer)).result.isError).toBeUndefined();
  await c.waitFor(() => c.events(target, "state").some(e => e.event.stopReason === "end_turn"));
  expect(c.text(target)).toBe("allowed");
  expect(c.events(target, "permission_resolved").at(-1).event.by).toBe("主 Agent");
  expect((await callTool(source, "respond_conversation_permission", answer)).result.isError).toBe(true);
});

it("auto-approves only the confirmed delegated turn, leaving the next turn subject to normal approval", async () => {
  tb = await startTestBridge({ mcpHttp: true, mcp: { conversations: true }, steering: true });
  const c = await connect();
  const source = (await newFakeSession(c, tb.home)).sessionId;
  const target = (await newFakeSession(c, tb.home)).sessionId;
  c.permissionAnswer = (request) => ({ outcome: { outcome: "selected", optionId: request.sessionId === source ? "confirm" : "reject" } });
  await ask(c, source, `mcp continue_conversation ${JSON.stringify({ sessionId: target, message: "perm", permissions: "auto_approve" })}`);
  await c.waitFor(() => c.events(target, "state").some(e => e.event.stopReason === "end_turn"));
  expect(c.text(target)).toBe("allowed");
  expect(c.events(target, "permission_resolved").at(-1).event.by).toBe("本回合自動批准");
  expect(c.received.filter(r => r.method === "session/request_permission").map(r => r.params.sessionId)).toEqual([source]);
  await ask(c, target, "perm");
  expect(c.text(target)).toBe("allowedrejected");
  expect(c.received.filter(r => r.method === "session/request_permission").map(r => r.params.sessionId)).toEqual([source, target]);
});

it("asks the user via the chat form and validates and applies advertised settings", async () => {
  tb = await startTestBridge({ mcpHttp: true, mcp: { conversations: true }, modelSettings: true });
  const c = await connect();
  const source = (await newFakeSession(c, tb.home)).sessionId;
  const read = async () => JSON.parse((await callTool(source, "get_conversation_settings", {})).result.content[0].text).configOptions;
  expect((await read()).find((o: any) => o.id === "mode").currentValue).toBe("ask");
  expect((await callTool(source, "set_conversation_setting", { configId: "mode", value: "unknown" })).result.isError).toBe(true);
  expect((await callTool(source, "set_conversation_setting", { configId: "mode", value: "code" })).result.isError).toBe(true); // no active requester for confirmation
  c.permissionAnswer = () => ({ outcome: { outcome: "selected", optionId: "confirm" } });
  await ask(c, source, 'mcp set_conversation_setting {"configId":"mode","value":"code"}');
  expect((await read()).find((o: any) => o.id === "mode").currentValue).toBe("code");
  expect(c.events(source, "permission_request").length).toBe(1);
  await ask(c, source, 'mcp set_conversation_setting {"configId":"reasoning_effort","value":"high"}');
  expect(c.text(source)).toContain("Choose an advertised setting");
  await ask(c, source, 'mcp set_conversation_setting {"configId":"model","value":"deep"}');
  await ask(c, source, 'mcp set_conversation_setting {"configId":"reasoning_effort","value":"high"}');
  expect(await read()).toEqual(expect.arrayContaining([expect.objectContaining({ id: "model", currentValue: "deep" }),
    expect.objectContaining({ id: "reasoning_effort", currentValue: "high" })]));
  expect(c.events(source, "permission_request").length).toBe(1);
  c.elicitationAnswer = () => ({ action: "accept", content: { answer: "React" } });
  await ask(c, source, 'mcp ask_user {"question":"Which framework?","choices":["React","Vue"]}');
  expect(c.text(source)).toContain('tool-ok: {"action":"accept","answer":"React"}');
  c.elicitationAnswer = () => ({ action: "accept", content: { answer: "invalid choice" } });
  await ask(c, source, 'mcp ask_user {"question":"Which framework?","choices":["React","Vue"]}');
  expect(c.text(source)).toContain('tool-ok: {"action":"cancel"}');
});
