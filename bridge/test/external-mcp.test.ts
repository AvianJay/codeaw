import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { McpConnection } from "../src/companion/mcp-client.js";
import { runExternalMcpStdio } from "../src/mcp/stdio.js";
import { claudeProjectSlug } from "../src/session/native-activity.js";
import { spawnShell } from "../src/terminal/pty.js";
import { startTestBridge, TestClient, type TestBridge } from "./helpers.js";

vi.mock("../src/terminal/pty.js", () => ({
  spawnShell: vi.fn((_cwd, _cols, _rows, onData) => ({
    pty: { write: vi.fn((text: string) => onData(text)), resize: vi.fn(), kill: vi.fn() },
    shell: "test-shell", closed: Promise.resolve(),
  })),
}));

let tb: TestBridge;
let token: string;
let nextId = 0;
const scratch: string[] = [];
afterEach(async () => {
  await tb?.stop();
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.clearAllMocks();
});

async function start(opts?: Parameters<typeof startTestBridge>[0]) {
  tb = await startTestBridge(opts);
  token = tb.tokenFor("MCP test");
  return tb;
}

function post(body: unknown, auth = token, headers: Record<string, string> = {}, suffix = "") {
  return fetch(`${tb.http}/mcp${suffix}`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth}`, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const request = (method: string, params?: unknown) => ({ jsonrpc: "2.0", id: ++nextId, method, params });
const rpc = async (method: string, params?: unknown, auth?: string): Promise<any> => (await post(request(method, params), auth)).json();
const call = (name: string, args: unknown = {}, auth?: string) => rpc("tools/call", { name, arguments: args }, auth);
async function value(name: string, args?: unknown, auth?: string) {
  const reply = await call(name, args, auth);
  expect(reply.error).toBeUndefined();
  expect(reply.result.isError, reply.result.content[0].text).toBeUndefined();
  return JSON.parse(reply.result.content[0].text);
}
async function resource(uri: string) {
  const reply = await rpc("resources/read", { uri });
  expect(reply.result.contents[0]).toMatchObject({ uri, mimeType: "application/json" });
  return JSON.parse(reply.result.contents[0].text);
}

it("requires a header token, rejects foreign origins, and reserves /mcp before the web SPA", async () => {
  const webRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-mcp-web-"));
  scratch.push(webRoot);
  fs.writeFileSync(path.join(webRoot, "index.html"), "<html>test SPA</html>");
  await start({ webRoot });
  const unauthorized = await post(request("ping"), "wrong");
  expect(unauthorized.status).toBe(401);
  expect(unauthorized.headers.get("www-authenticate")).toBe("Bearer");
  expect((await post(request("ping"), "", {}, `?token=${token}`)).status).toBe(401);
  expect((await post(request("ping"), token, { Origin: "https://untrusted.example" })).status).toBe(403);
  expect((await post(request("ping"), token, { Origin: tb.http })).status).toBe(200);
  const headers = { Authorization: `Bearer ${token}` };
  for (const method of ["GET", "HEAD", "PUT"]) {
    const response = await fetch(`${tb.http}/mcp`, { method, headers });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST, DELETE");
  }
  expect((await fetch(`${tb.http}/mcp`, { method: "DELETE", headers })).status).toBe(204);
  expect(await (await fetch(`${tb.http}/mcp/something`, { headers })).json()).toEqual({ error: "Not found" });
  const code = tb.bridge.devices.createPairingCode();
  const paired = await fetch(`${tb.http}/api/pair`, { method: "POST", body: JSON.stringify({ code, deviceName: "New MCP client" }) });
  const device = await paired.json() as { token: string; deviceId: string };
  expect((await post(request("ping"), device.token)).status).toBe(200);
  tb.bridge.devices.revoke(device.deviceId);
  expect((await post(request("ping"), device.token)).status).toBe(401);
});

it("negotiates protocol versions and handles notifications, batches and JSON-RPC errors", async () => {
  await start();
  for (const protocolVersion of ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "unknown"]) {
    expect((await rpc("initialize", { protocolVersion, capabilities: {}, clientInfo: { name: "test", version: "0" } })).result)
      .toMatchObject({
        protocolVersion: protocolVersion === "unknown" ? "2025-11-25" : protocolVersion,
        serverInfo: { name: "codeaw-bridge", version: expect.any(String) },
        capabilities: { tools: { listChanged: false }, resources: { listChanged: false, subscribe: false } },
        instructions: expect.stringContaining("read_session"),
      });
  }
  const notice = { jsonrpc: "2.0", method: "notifications/initialized" };
  expect((await post(notice)).status).toBe(202);
  expect((await post([notice])).status).toBe(202);
  const ping = request("ping");
  const missing = request("missing");
  const mixed = await post([ping, notice, missing, "not a request"]);
  expect(await mixed.json()).toEqual([
    { jsonrpc: "2.0", id: ping.id, result: {} },
    { jsonrpc: "2.0", id: missing.id, error: { code: -32601, message: "Method not found" } },
    { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
  ]);
  expect((await (await post("{")).json() as any).error.code).toBe(-32700);
  expect((await (await post([])).json() as any).error.code).toBe(-32600);
  expect((await rpc("ping", [])).error.code).toBe(-32602);
  expect((await post(ping, token, { "MCP-Protocol-Version": "unsupported" })).status).toBe(400);
  expect((await post(ping, token, { "Content-Type": "text/plain" })).status).toBe(415);
  expect((await post("x".repeat(1024 * 1024 + 1))).status).toBe(413);
});

it("advertises tools and resources and connects using the existing HTTP MCP client", async () => {
  await start();
  const client = new McpConnection({ type: "http", name: "external", source: "config", url: `${tb.http}/mcp`,
    headers: { Authorization: `Bearer ${token}` } });
  try {
    await client.start();
    expect(client.tools.map(t => t.name)).toEqual(expect.arrayContaining([
      "bridge_info", "list_sessions", "get_session", "create_session", "send_message", "read_session", "cancel_session", "close_session",
      "delete_session", "get_session_settings", "set_session_setting", "list_inbox", "respond_permission",
      "companion_status", "companion_chat", "companion_tasks_list", "companion_memory_list", "companion_schedules_list",
      "companion_channels_list", "fs_list_dir", "fs_read_file", "fs_search_files", "git_status", "git_diff",
      "terminal_list", "terminal_create", "terminal_write", "terminal_read", "terminal_close", "get_cpa_quota", "send_notification",
    ]));
    const { tools } = (await rpc("tools/list")).result;
    expect(tools.find((t: any) => t.name === "ping")).toBeUndefined();
    expect(tools.find((t: any) => t.name === "send_message")).toMatchObject({
      inputSchema: { type: "object", required: ["sessionId", "message"] },
      annotations: { title: "Send message", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    });
    expect((await rpc("resources/list")).result.resources.map((r: any) => r.uri))
      .toEqual(["codeaw://bridge/info", "codeaw://sessions", "codeaw://inbox", "codeaw://cpa/quota"]);
    expect(await resource("codeaw://bridge/info")).toMatchObject({ agents: [{ id: "fake" }], host: expect.any(String) });
    expect(await resource("codeaw://sessions")).toMatchObject({ sessions: [] });
    expect(await resource("codeaw://inbox")).toEqual({ pending: [], uncertain: [] });
    expect(await resource("codeaw://cpa/quota")).toMatchObject({ configured: false, accounts: [] });
    expect((await rpc("resources/read", { uri: "codeaw://invalid" })).error.code).toBe(-32002);
    expect((await call("missing")).error.code).toBe(-32602);
  } finally { await client.close(); }
});

it("negotiates with the user-facing CLI over stdio", async () => {
  await start();
  const client = new McpConnection({ type: "stdio", name: "stdio", source: "config", command: process.execPath,
    args: ["--import", "tsx", path.resolve("src/index.ts"), "mcp"], cwd: process.cwd(),
    env: { CODEAW_MCP_URL: `${tb.http}/mcp`, CODEAW_MCP_TOKEN: token } });
  try {
    await client.start();
    expect(await client.request("ping", {})).toEqual({});
    expect(client.tools.map(t => t.name)).toContain("bridge_info");
  } finally { await client.close(); }
});

it("cancel_session fences delayed agent work even just after an empty queue becomes idle", async () => {
  await start({ mcpHttp: true, mcp: { conversations: true } });
  const create = () => value("create_session", { agentId: "fake", cwd: tb.home });
  const { sessionId } = await create(), source = await create();
  const promptId = randomUUID();
  expect(await value("send_message", { sessionId, promptId, message: "echo DONE", waitMs: 3000 })).toMatchObject({ status: "completed" });
  expect(await value("cancel_session", { sessionId })).toEqual({ cancelled: true });
  await expect(tb.bridge.manager.mcpQueueMessage(source.sessionId, sessionId, "echo NEVER", { promptId })).rejects.toThrow("stopped");
  expect(tb.bridge.manager.listRuns({ sessionId }).runs).toHaveLength(1);
});

it("starts one turn, follows cursor pages, edits settings, closes, and deletes an idle chat", async () => {
  await start();
  const { sessionId } = await value("create_session", { agentId: "fake", cwd: tb.home });
  expect(await value("get_session", { sessionId })).toMatchObject({ sessionId, cwd: tb.home, state: "idle" });
  const empty = await value("read_session", { sessionId });
  expect(empty).toMatchObject({ chunks: [], permissions: [], hasMore: false });
  expect((await value("list_sessions")).sessions.map((s: any) => s.sessionId)).toContain(sessionId);
  expect((await value("get_session_settings", { sessionId })).configOptions).toEqual(expect.arrayContaining([expect.objectContaining({ id: "mode" })]));
  expect(await value("set_session_setting", { sessionId, configId: "mode", value: "ask" })).toHaveProperty("configOptions");
  expect((await call("send_message", { sessionId, message: "" })).error.code).toBe(-32602);
  const promptId = randomUUID();
  const args = { sessionId, message: `echo ${"x".repeat(12200)}`, promptId, waitMs: 2500 };
  expect(await value("send_message", args)).toMatchObject({ promptId, status: "completed", stopReason: "end_turn" });
  await value("send_message", args);
  const page = await value("read_session", { sessionId, cursor: empty.nextCursor });
  expect(page.hasMore).toBe(true);
  const pages = [page];
  while (pages.at(-1).hasMore) pages.push(await value("read_session", { sessionId, cursor: pages.at(-1).nextCursor }));
  const chunks = pages.flatMap(p => p.chunks);
  expect(chunks.filter(c => c.role === "user").map(c => c.text).join("")).toBe(args.message);
  expect(chunks.filter(c => c.role === "assistant").map(c => c.text).join("")).toBe("x".repeat(12200));
  expect((await call("read_session", { sessionId, cursor: "bad" })).result.isError).toBe(true);
  await value("close_session", { sessionId });
  await value("delete_session", { sessionId });
  expect((await call("get_session", { sessionId })).result.isError).toBe(true);
});

it("reports live permission options, resolves an exact decision, and cancels a blocked turn", async () => {
  await start();
  const { sessionId } = await value("create_session", { agentId: "fake", cwd: tb.home });
  expect(await value("send_message", { sessionId, message: "perm", waitMs: 20 })).toMatchObject({ status: "accepted" });
  const pending = async () => vi.waitFor(async () => {
    const result = await value("list_inbox");
    expect(result.pending).toHaveLength(1);
    return result.pending[0];
  });
  const { requestId, runId, revision, options } = await pending();
  expect(options).toEqual(expect.arrayContaining([expect.objectContaining({ optionId: "allow" })]));
  expect(await value("read_session", { sessionId })).toMatchObject({
    state: "requires_action", permissions: [expect.objectContaining({ requestId, options })],
  });
  expect((await call("respond_permission", { sessionId, requestId, runId, revision, optionId: "invalid" })).result.isError).toBe(true);
  expect(await value("respond_permission", { sessionId, requestId, runId, revision, optionId: "allow" })).toEqual({ resolved: true });
  await vi.waitFor(async () => expect(await value("get_session", { sessionId })).toMatchObject({ state: "idle" }));
  await value("send_message", { sessionId, message: "perm" });
  await pending();
  expect(await value("cancel_session", { sessionId })).toEqual({ cancelled: true });
  expect(await value("list_inbox")).toMatchObject({ pending: [] });
});

it("waits on the original queued prompt when an external client retries", async () => {
  await start();
  const { sessionId } = await value("create_session", { agentId: "fake", cwd: tb.home });
  await value("send_message", { sessionId, message: "perm" });
  const permission = await vi.waitFor(async () => {
    const { pending } = await value("list_inbox");
    expect(pending).toHaveLength(1);
    return pending[0];
  });
  const promptId = randomUUID();
  const args = { sessionId, promptId, message: "echo queued once" };
  expect(await value("send_message", args)).toMatchObject({ promptId, status: "accepted" });
  expect(await value("send_message", { ...args, waitMs: 20 })).toMatchObject({ promptId, status: "accepted" });
  expect(await value("get_session", { sessionId })).toMatchObject({ state: "requires_action", queued: 1 });
  const retry = value("send_message", { ...args, waitMs: 2500 });
  const { requestId, runId, revision } = permission;
  await value("respond_permission", { sessionId, requestId, runId, revision, optionId: "allow" });
  expect(await retry).toMatchObject({ promptId, status: "completed", stopReason: "end_turn" });
  const { chunks } = await value("read_session", { sessionId });
  expect(chunks.filter((chunk: any) => chunk.role === "user" && chunk.promptId === promptId)).toHaveLength(1);
  expect(chunks.filter((chunk: any) => chunk.role === "assistant").map((chunk: any) => chunk.text).join("")).toContain("queued once");
});

it("refreshes a finished Claude Desktop turn without any attached Codeaw client", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-mcp-follow-"));
  scratch.push(home);
  const claudeDir = path.join(home, "claude");
  const stateFile = path.join(home, "fake-state.json");
  await start({
    home, agentId: "claude-fake", claudeProcessAlive: pid => pid === 4242,
    agent: { env: { FAKE_AGENT_STATE: stateFile, FAKE_AGENT_RELOAD: "1", CLAUDE_CONFIG_DIR: claudeDir } },
  });
  const { sessionId } = await value("create_session", { agentId: "claude-fake", cwd: home });
  await value("send_message", { sessionId, message: "echo from MCP", waitMs: 2500 });
  const before = await value("read_session", { sessionId });
  const backendId = sessionId.slice("claude-fake:".length);
  const transcript = path.join(claudeDir, "projects", claudeProjectSlug(home), `${backendId}.jsonl`);
  const registry = path.join(claudeDir, "sessions", "4242.json");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.mkdirSync(path.dirname(registry), { recursive: true });
  const desktop = (status: string) => fs.writeFileSync(registry, JSON.stringify({
    pid: 4242, kind: "interactive", sessionId: backendId, entrypoint: "claude-desktop-3p",
    hostSessionId: "local_y", status, startedAt: Date.now(), updatedAt: Date.now(),
  }));
  const at = Date.now() + 5000;
  const line = (type: string, timestamp: number, content: unknown, stop_reason?: string) =>
    JSON.stringify({ type, timestamp: new Date(timestamp).toISOString(), message: { role: type, content, stop_reason } }) + "\n";
  const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  state[backendId].history.push(
    { sessionUpdate: "user_message_chunk", content: { type: "text", text: "from Desktop" } },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Desktop answer" } },
  );
  fs.writeFileSync(stateFile, JSON.stringify(state));
  fs.writeFileSync(transcript, line("user", at, "from Desktop"));
  desktop("busy");
  expect(await value("read_session", { sessionId, cursor: before.nextCursor })).toMatchObject({ chunks: [] });

  fs.appendFileSync(transcript, line("assistant", at + 1, [{ type: "text", text: "Desktop answer" }], "end_turn"));
  desktop("idle");
  expect((await call("read_session", { sessionId, cursor: before.nextCursor })).result.content[0].text).toContain("Invalid or expired cursor");
  expect((await value("read_session", { sessionId })).chunks).toEqual(expect.arrayContaining([
    expect.objectContaining({ role: "user", text: "echo from MCP" }),
    expect.objectContaining({ role: "user", text: "from Desktop" }),
    expect.objectContaining({ role: "assistant", text: "Desktop answer" }),
  ]));
});

it("uses workspace guards for file and git operations", async () => {
  await start();
  const repo = fs.mkdtempSync(path.join(tb.home, "repo-"));
  const file = path.join(repo, "notes.txt");
  fs.writeFileSync(file, "hello MCP\n");
  execFileSync("git", ["init", "-q"], { cwd: repo });
  expect(await value("fs_list_dir", { path: repo })).toMatchObject({ entries: expect.arrayContaining([expect.objectContaining({ name: "notes.txt" })]) });
  expect(await value("fs_read_file", { path: file })).toMatchObject({ text: "hello MCP\n" });
  expect(await value("fs_search_files", { cwd: repo, query: "notes" })).toMatchObject({ files: [expect.objectContaining({ path: file })] });
  expect(await value("fs_search_files", { cwd: repo, query: "missing" })).toMatchObject({ files: [] });
  expect(await value("git_status", { cwd: repo })).toMatchObject({ files: [expect.objectContaining({ path: file })] });
  expect(await value("git_diff", { cwd: repo, path: file })).toMatchObject({ diff: expect.stringContaining("+hello MCP") });
  for (const name of ["fs_list_dir", "fs_read_file", "fs_search_files", "git_status", "git_diff"]) {
    const outside = path.dirname(tb.home);
    const args = name.startsWith("fs_") && name !== "fs_search_files" ? { path: outside } :
      name === "fs_search_files" ? { cwd: outside, query: "notes" } : { cwd: outside };
    expect((await call(name, args)).result.isError).toBe(true);
  }
  const subdir = path.join(repo, "allowed-subdir");
  fs.mkdirSync(subdir);
  tb.loaded.config.workspaces = [subdir];
  expect((await call("git_status", { cwd: subdir })).result.isError).toBe(true);
  expect((await call("git_diff", { cwd: subdir })).result.isError).toBe(true);
});

it("opens a device-owned terminal with incrementally readable output", async () => {
  await start();
  const owner = token, other = tb.tokenFor("Other terminal client");
  const args = { cwd: tb.home, creationId: "external-terminal" };
  const { terminalId } = await value("terminal_create", args, owner);
  expect((await value("terminal_create", args, owner)).terminalId).toBe(terminalId);
  expect(spawnShell).toHaveBeenCalledOnce();
  expect(await value("terminal_list")).toMatchObject({ terminals: [expect.objectContaining({ terminalId })] });
  expect(await value("terminal_read", { terminalId })).toMatchObject({ events: [], lastSeq: 0 });
  expect(await value("terminal_list", {}, other)).toMatchObject({ terminals: [] });
  expect((await call("terminal_read", { terminalId }, other)).result.isError).toBe(true);
  await value("terminal_write", { terminalId, data: "first" });
  const snapshot = await value("terminal_read", { terminalId });
  expect(snapshot).toMatchObject({ events: [expect.objectContaining({ data: "first" })] });
  await value("terminal_write", { terminalId, data: "second" });
  expect(await value("terminal_read", { terminalId, afterSeq: snapshot.lastSeq })).toMatchObject({
    full: false, events: [expect.objectContaining({ data: "second" })],
  });
  await value("terminal_close", { terminalId });
  expect((await call("terminal_write", { terminalId, data: "late" })).result.isError).toBe(true);
});

it("uses companion storage, CPA quota queries and the configured notifier", async () => {
  let notification: any;
  let turns = 0;
  await start({ companion: { enabled: true, baseUrl: "https://model.example.test", apiKey: "test-placeholder", model: "test-model",
    importClaudeMcp: false, briefing: { enabled: false }, checkins: { enabled: false } },
  ntfy: { server: "https://notify.example.test", topic: "mcp-test", includeDetails: true },
  fetchImpl: async (input, init) => {
    const url = String(input);
    if (url.endsWith("/auth-files")) return Response.json({ files: [{ name: "test.json", type: "codex", auth_index: "1" }] });
    if (url.endsWith("/api-call")) return Response.json({ status_code: 200, body: JSON.stringify({
      rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18000 } },
    }) });
    if (url === "https://notify.example.test/") { notification = JSON.parse(String(init?.body)); return Response.json({}); }
    if (url.endsWith("/responses")) {
      const body = JSON.parse(String(init?.body));
      const extracting = String(body.instructions).includes("long-term memory about its user");
      if (!extracting) turns++;
      const item = { type: "message", role: "assistant", content: [{ type: "output_text", text: extracting ? '{"ops":[]}' : "hello from companion" }] };
      const events = [{ type: "response.output_item.done", item }, { type: "response.completed", response: { status: "completed", output: [item] } }];
      return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
        { headers: { "Content-Type": "text/event-stream" } });
    }
    return new Response(null, { status: 404 });
  } });
  expect(await value("companion_status")).toMatchObject({ configured: true, enabled: true });
  expect(await value("companion_channels_list")).toEqual({ channels: [] });
  expect(await value("companion_tasks_list")).toMatchObject({ tasks: [] });
  expect(await value("companion_schedules_list")).toMatchObject({ schedules: [] });
  const id = randomUUID();
  expect(await value("companion_tasks_create", { task: { id, label: "Only when asked", prompt: "Say hello",
    trigger: { kind: "manual" }, delivery: "notify" } })).toEqual({ id });
  await value("companion_tasks_state", { id, state: "paused" });
  expect(await value("companion_tasks_list")).toMatchObject({ tasks: [expect.objectContaining({ id, state: "paused" })] });
  const { schedule } = await value("companion_schedules_upsert", { schedule: {
    label: "Test wake-up", prompt: "Say hello", kind: "daily", time: "09:00", enabled: false,
  } });
  expect(await value("companion_schedules_list")).toMatchObject({ schedules: [expect.objectContaining({ id: schedule.id, enabled: false })] });
  expect(await value("companion_schedules_delete", { id: schedule.id })).toEqual({ deleted: true });
  const chat = await value("companion_chat", { message: "Say hello", waitMs: 5000 });
  expect(chat).toMatchObject({ sessionId: expect.stringMatching(/^companion:/), status: "completed" });
  expect(turns).toBe(1);
  await value("companion_memory_write", { name: "Example", description: "a note", body: "remember test", type: "user" });
  expect(await value("companion_memory_read", { name: "example" })).toMatchObject({ body: "remember test" });
  expect((await call("companion_memory_read", { name: "missing" })).result.isError).toBe(true);
  expect(await value("send_notification", { sessionId: chat.sessionId, message: "hello notification" })).toEqual({ sent: true });
  expect(notification).toMatchObject({ topic: "mcp-test", message: expect.stringContaining("hello notification") });
  const control = await TestClient.connect(tb.url, token);
  try {
    await control.request("_codeaw/cpa/configure", { endpoint: "https://cpa.example.test", managementKey: "test-management-placeholder" });
    const { accounts } = await resource("codeaw://cpa/quota");
    expect(accounts).toHaveLength(1);
    expect(await value("get_cpa_quota", { accountId: accounts[0].id })).toMatchObject({ status: "ok", windows: [expect.objectContaining({ remainingPercent: 75 })] });
    expect((await call("get_cpa_quota", { accountId: "missing" })).result.isError).toBe(true);
  } finally { control.close(); }
});

it("relays authenticated stdio requests and response IDs to the real HTTP endpoint", async () => {
  await start();
  const ping = request("ping");
  const batch = request("ping");
  const messages = [ping, { jsonrpc: "2.0", method: "notifications/initialized" }, [batch]].map(m => JSON.stringify(m));
  const output: any[] = [];
  const sink = new Writable({ write(chunk, _, next) { output.push(JSON.parse(String(chunk))); next(); } });
  await runExternalMcpStdio(["--url", `${tb.http}/mcp`, "--token", token],
    Readable.from([messages.join("\n") + "\n{\n"]), sink, { CODEAW_MCP_TOKEN: "wrong" });
  expect(output).toHaveLength(3);
  expect(output).toContainEqual({ jsonrpc: "2.0", id: ping.id, result: {} });
  expect(output).toContainEqual([{ jsonrpc: "2.0", id: batch.id, result: {} }]);
  expect(output).toContainEqual({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });

  output.length = 0;
  await runExternalMcpStdio([], Readable.from([JSON.stringify(ping)]), sink, { CODEAW_MCP_URL: `${tb.http}/mcp`, CODEAW_MCP_TOKEN: "wrong" });
  expect(output).toEqual([{ jsonrpc: "2.0", id: ping.id, error: { code: -32603, message: "Codeaw bridge returned HTTP 401" } }]);
  await expect(runExternalMcpStdio([], new PassThrough(), sink, {})).rejects.toThrow("paired-device token");
  const transport = vi.fn<typeof fetch>(async () => Response.json({ jsonrpc: "2.0", id: ping.id, result: {} }));
  await runExternalMcpStdio([], Readable.from([JSON.stringify(ping)]), sink, { CODEAW_MCP_TOKEN: token }, transport);
  expect(String(transport.mock.calls[0][0])).toBe("http://127.0.0.1:7860/mcp");
});
