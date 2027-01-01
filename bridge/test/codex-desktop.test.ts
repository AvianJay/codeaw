import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexDesktopIpc, DesktopIpcFrameDecoder, codexPackageRoots, encodeDesktopIpc, readDesktopIpcVersions } from "../src/backend/codex-desktop-ipc.js";
import { applyDesktopPatches, desktopRecordChanges, projectDesktopConversation } from "../src/backend/codex-desktop-state.js";
import { desktopAsyncReply, desktopAsyncRequests, desktopQuestionReplies } from "../src/backend/codex-desktop-questions.js";
import { desktopConfigOptions, desktopSettingsPatch } from "../src/backend/codex-desktop-settings.js";
import { CodexDesktopLauncher } from "../src/backend/codex-desktop-launcher.js";
import { DESKTOP_FULL_ACCESS_ASK } from "../src/backend/codex-defaults.js";
import { startTestBridge, TestClient, type TestBridge } from "./helpers.js";

const VERSIONS = { "thread-owner-discovery": 1, "thread-stream-state-changed": 11, "thread-stream-following-changed": 1, "thread-follower-start-turn": 2, "thread-follower-steer-turn": 1, "thread-follower-interrupt-turn": 4, "thread-follower-update-thread-settings": 2 };

it("distinguishes desktop auto review from workspace access and resets the reviewer when switching modes", () => {
  for (const mode of ["read-only", "workspace-write", "agent", "agent-full-access", DESKTOP_FULL_ACCESS_ASK]) {
    const patch = desktopSettingsPatch({ cwd: "/workspace" }, "mode", mode);
    const options = desktopConfigOptions({ latestThreadSettings: patch }, []);
    expect(options.find((o: any) => o.id === "mode")?.currentValue).toBe(mode);
    expect(patch.approvalsReviewer).toBe(mode === "agent" ? "auto_review" : "user");
  }
});

it("does not label other full-access owner policies as manual or never", () => {
  for (const extra of [{}, { approvalPolicy: "on-request", approvalsReviewer: "auto_review" }, { approvalPolicy: { granular: { rules: false } } }]) {
    const mode = desktopConfigOptions({ latestThreadSettings: { activePermissionProfile: { id: ":danger-full-access" }, ...extra } }, []).find(o => o.id === "mode");
    expect(mode?.currentValue).toBe("codeaw-custom-full-access");
  }
});

function appArchive(file: string): void {
  const source = Buffer.from(`const versions=${JSON.stringify(VERSIONS)};`);
  const header = Buffer.from(JSON.stringify({ files: { ".vite": { files: { build: { files: { "src-versions.js": { size: source.length, offset: "0" } } } } } } }));
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0); prefix.writeUInt32LE(header.length + 8, 4); prefix.writeUInt32LE(header.length + 4, 8); prefix.writeUInt32LE(header.length, 12);
  fs.writeFileSync(file, Buffer.concat([prefix, header, source]));
}

/** A desktop owner using the installed app's wire format, independent of fake-agent's history. */
class DesktopPeer {
  readonly id = "desktop-thread";
  readonly owner = "desktop-owner";
  readonly home = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-desktop-test-"));
  readonly pipe = process.platform === "win32" ? `\\\\.\\pipe\\codeaw-desktop-test-${randomUUID()}` : path.join(this.home, "ipc.sock");
  readonly archivePath = path.join(this.home, "app.asar");
  readonly sockets = new Set<net.Socket>();
  readonly followed = new Set<net.Socket>();
  readonly requests: any[] = [];
  readonly server = net.createServer((socket) => this.accept(socket));
  available = true;
  fragment = false;
  dropSteeringReply = false;
  delayedSettings = false;
  completeHistoryGate?: () => void;
  delayCompleteHistory = false;
  revision = 0;
  conversation: any = {
    id: this.id, cwd: this.home, title: "Desktop fixture",
    turnsPagination: { hasLoadedOldest: true }, requests: [],
    latestThreadSettings: { model: "gpt-6-luna", effort: "low", sandboxPolicy: { type: "workspaceWrite" }, collaborationMode: { mode: "default", settings: { model: "gpt-6-luna", reasoning_effort: "low", developer_instructions: null } } },
    turns: [{ turnId: "old-turn", status: "completed", params: { input: [{ type: "text", text: "earlier desktop prompt" }] }, items: [{ type: "agentMessage", id: "old-reply", text: "earlier desktop reply" }] }],
  };

  async start(): Promise<void> {
    appArchive(this.archivePath);
    await new Promise<void>((resolve, reject) => { this.server.once("error", reject); this.server.listen(this.pipe, resolve); });
  }

  private send(socket: net.Socket, message: any): void {
    const frame = encodeDesktopIpc(message);
    if (this.fragment) { socket.write(frame.subarray(0, 3)); socket.write(frame.subarray(3, 9)); socket.write(frame.subarray(9)); }
    else socket.write(frame);
  }

  private accept(socket: net.Socket): void {
    this.sockets.add(socket);
    let buffer = Buffer.alloc(0);
    socket.on("error", () => {});
    socket.on("close", () => { this.sockets.delete(socket); this.followed.delete(socket); });
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, typeof chunk === "string" ? Buffer.from(chunk) : chunk]);
      while (buffer.length >= 4) {
        const size = buffer.readUInt32LE(0);
        if (buffer.length < size + 4) return;
        const message = JSON.parse(buffer.subarray(4, size + 4).toString());
        buffer = buffer.subarray(size + 4);
        this.receive(socket, message);
      }
    });
  }

  private receive(socket: net.Socket, message: any): void {
    this.requests.push(message);
    const params = message.params ?? {};
    const reply = (result: any) => this.send(socket, { type: "response", requestId: message.requestId, method: message.method, resultType: "success", handledByClientId: this.owner, result });
    if (message.method === "initialize") { reply({ clientId: randomUUID() }); return; }
    if (message.type === "broadcast" && message.method === "thread-stream-following-changed") {
      if (params.following) { this.followed.add(socket); this.snapshot(socket); }
      else this.followed.delete(socket);
      return;
    }
    if (message.method === "thread-owner-discovery") {
      if (this.available && params.conversationId === this.id) reply({ supportsUntrustedAppInput: true });
      else this.send(socket, { type: "response", requestId: message.requestId, method: message.method, resultType: "error", error: "no-client-found" });
    } else if (message.method === "thread-follower-start-turn") {
      const request = params.turnStart.request;
      const turnId = this.begin(request.input, request.clientUserMessageId);
      reply({ method: message.method, result: { result: { turnId } } });
    } else if (message.method === "thread-follower-steer-turn") {
      if (!params.restoreMessage?.context?.workspaceRoots || params.restoreMessage.cwd !== this.home || params.restoreMessage.id !== params.clientUserMessageId) {
        this.send(socket, { type: "response", requestId: message.requestId, resultType: "error", error: "missing restoreMessage context" }); return;
      }
      const index = this.conversation.turns.length - 1;
      const items = this.conversation.turns[index].items;
      this.patch([{ op: "add", path: ["turns", index, "items", items.length], value: { type: "steeringUserMessage", id: randomUUID(), input: params.input } }]);
      if (!this.dropSteeringReply) reply({ method: message.method, result: { result: { turnId: this.conversation.turns[index].turnId } } });
    } else if (message.method === "thread-follower-update-thread-settings") {
      const apply = () => {
        const settings = { ...this.conversation.latestThreadSettings, ...params.threadSettings };
        if (settings.sandboxPolicy?.type === "workspaceWrite") settings.sandboxPolicy = { ...settings.sandboxPolicy, writableRoots: [this.home, path.join(this.home, "artifacts")] };
        this.patch([{ op: "replace", path: ["latestThreadSettings"], value: settings }]);
      };
      if (this.delayedSettings) {
        this.patch([{ op: "replace", path: ["title"], value: "Unrelated owner update" }]);
        setTimeout(apply, 30);
      } else apply();
      reply({ method: message.method, result: { applied: true } });
    } else if (message.method === "thread-follower-interrupt-turn") {
      const turn = this.conversation.turns.at(-1);
      if (params.expectedTurnId && params.expectedTurnId !== turn.turnId) throw new Error("Interrupt targeted the wrong turn");
      this.finish("interrupted"); reply({ interruptedTurnId: turn.turnId });
    } else if (message.method === "thread-follower-load-complete-history") {
      const complete = () => {
        this.conversation.turns.unshift({ turnId: "oldest", status: "completed", params: { input: [{ type: "text", text: "oldest prompt" }] }, items: [{ type: "agentMessage", id: "oldest-reply", text: "oldest reply" }] });
        this.conversation.turnsPagination.hasLoadedOldest = true;
        this.revision++;
        for (const peer of this.followed) this.snapshot(peer);
        reply({ method: message.method, result: { revision: this.revision } });
      };
      if (this.delayCompleteHistory) this.completeHistoryGate = complete; else complete();
    } else if (["thread-follower-command-approval-decision", "thread-follower-file-approval-decision", "thread-follower-permissions-request-approval-response", "thread-follower-submit-user-input", "thread-follower-submit-mcp-server-elicitation-response"].includes(message.method)) {
      this.patch([{ op: "replace", path: ["requests"], value: this.conversation.requests.filter((request: any) => request.id !== params.requestId) }]);
      reply({ ok: true });
    } else if (message.method === "echo") reply({ value: params.value });
  }

  private snapshot(socket: net.Socket): void {
    this.send(socket, { type: "broadcast", method: "thread-stream-state-changed", version: 11, sourceClientId: this.owner, params: { conversationId: this.id, hostId: "local", change: { type: "snapshot", revision: this.revision, conversationState: this.conversation } } });
  }

  patch(patches: any[], base = this.revision): void {
    this.conversation = applyDesktopPatches(this.conversation, patches);
    const revision = ++this.revision;
    for (const socket of this.followed) this.send(socket, { type: "broadcast", method: "thread-stream-state-changed", version: 11, sourceClientId: this.owner, params: { conversationId: this.id, hostId: "local", change: { type: "patches", baseRevision: base, revision, patches } } });
  }

  begin(input: any[] = [{ type: "text", text: "started on desktop" }], clientUserMessageId = randomUUID()): string {
    const turnId = randomUUID();
    this.patch([{ op: "add", path: ["turns", this.conversation.turns.length], value: { turnId, turnStartedAtMs: Date.now(), status: "inProgress", params: { input, clientUserMessageId }, items: [{ type: "agentMessage", id: "reply", text: "" }] } }]);
    return turnId;
  }

  text(text: string): void { this.patch([{ op: "replace", path: ["turns", this.conversation.turns.length - 1, "items", 0, "text"], value: text }]); }
  finish(status = "completed"): void { this.patch([{ op: "replace", path: ["turns", this.conversation.turns.length - 1, "status"], value: status }]); }
  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    // The directory is generated above, never a user-supplied cleanup target.
    if (path.dirname(this.home) !== path.resolve(os.tmpdir()) || !path.basename(this.home).startsWith("codeaw-desktop-test-")) throw new Error("Invalid test cleanup directory");
    fs.rmSync(this.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

let desktop: DesktopPeer | undefined;
let bridge: TestBridge | undefined;
const clients: TestClient[] = [];
beforeEach(() => {
  // Exercise the recovery path on every platform without opening a real desktop app.
  vi.spyOn(CodexDesktopLauncher.prototype, "resume").mockReturnValue(true);
});
afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  await bridge?.stop(); bridge = undefined;
  await desktop?.stop(); desktop = undefined;
  vi.restoreAllMocks();
});

async function setup(timeoutMs = 1000): Promise<{ a: TestClient; desktop: DesktopPeer; bridge: TestBridge }> {
  desktop = new DesktopPeer(); await desktop.start();
  bridge = await startTestBridge({ desktopSync: { pipe: desktop.pipe, archivePath: desktop.archivePath, timeoutMs } });
  const a = await TestClient.connect(bridge.url, bridge.tokenFor("phone")); clients.push(a);
  return { a, desktop, bridge };
}
async function load(client: TestClient): Promise<any> { return client.request("session/load", { sessionId: `fake:${desktop!.id}`, cwd: bridge!.home, mcpServers: [] }); }
const nativeId = "fake:desktop-thread";
function send(client: TestClient, text: string, queue = false): Promise<any> { return client.request("session/prompt", { sessionId: nativeId, prompt: [{ type: "text", text }], ...(queue ? { _meta: { codeaw: { delivery: "queue" } } } : {}) }); }

/** Read the visible text after the latest replacement replay, not all wire copies. */
function replayedText(client: TestClient): string {
  console.log("REPLAY_WIRE", JSON.stringify(client.received.filter(r => r.params?.sessionId === nativeId).map(r => ({m:r.method, mode:r.params.mode, epoch:r.params.epoch, seq:r.params._meta?.codeaw?.seq, update:r.params.update?.sessionUpdate, text:r.params.update?.content?.text, event:r.params.event?.type, connected:r.params.event?.desktopConnected}))));

  const start = client.received.findLastIndex((r) => r.method === "_codeaw/replay" && r.params.sessionId === nativeId && r.params.mode === "full");
  return client.received.slice(Math.max(0, start)).filter((r) => r.method === "session/update" && r.params.sessionId === nativeId &&
    r.params.update.sessionUpdate === "agent_message_chunk" && r.params.update.content.type === "text").map((r) => r.params.update.content.text).join("");
}

describe("Codex desktop synchronization", () => {
  it("returns the current snapshot before delayed older history and then replaces it completely", async () => {
    const { a, desktop } = await setup();
    desktop.conversation.turnsPagination.hasLoadedOldest = false;
    desktop.delayCompleteHistory = true;
    const loaded = await load(a);
    expect(loaded._meta.codeaw.connection).toBe("desktop");
    expect(a.text(nativeId)).toBe("earlier desktop reply");
    await a.waitFor(() => desktop.completeHistoryGate !== undefined);
    desktop.completeHistoryGate!();
    await a.waitFor(() => a.received.some((r) => r.method === "_codeaw/replay" && r.params.mode === "complete"));
    const final = await load(a);
    expect(final._meta.codeaw.epoch).not.toBe(loaded._meta.codeaw.epoch);
    expect(a.text(nativeId)).toContain("oldest reply");
  });
  it("waits through unrelated owner revisions and accepts normalized artifact roots", async () => {
    const { a, desktop } = await setup(); await load(a);
    desktop.delayedSettings = true;
    const result = await a.request("session/set_config_option", { sessionId: nativeId, configId: "mode", value: "agent" });
    expect(result.configOptions.find((option: any) => option.id === "mode").currentValue).toBe("agent");
    expect(desktop.conversation.latestThreadSettings.sandboxPolicy.writableRoots).toContain(path.join(desktop.home, "artifacts"));
  });
  it("changes settings on the same owner and streams desktop changes back", async () => {
    const { a, desktop, bridge } = await setup();
    const response = await load(a);
    expect(response.configOptions.find((option: any) => option.id === "model").currentValue).toBe("gpt-6-luna");
    for (const [configId, value] of [["model", "gpt-6-sol"], ["reasoning_effort", "medium"], ["mode", "read-only"], ["collaboration_mode", "plan"]]) {
      const r = await a.request("session/set_config_option", { sessionId: nativeId, configId, value });
      expect(r.configOptions.find((option: any) => option.id === configId).currentValue).toBe(value);
    }
    expect(desktop.requests.filter((message) => message.method === "thread-follower-update-thread-settings")).toHaveLength(4);
    expect(fs.existsSync(path.join(bridge.home, "fake-state.json"))).toBe(false);
    desktop.patch([{ op: "replace", path: ["latestThreadSettings", "effort"], value: "low" }]);
    await a.waitFor(() => a.updates(nativeId).at(-1)?.update.configOptions?.some((option: any) => option.id === "reasoning_effort" && option.currentValue === "low"));
  });
  it("loads an owned thread without resuming it in the ACP process, and fans out both desktop and phone messages", async () => {
    const { a, desktop, bridge } = await setup();
    const response = await load(a);
    expect(response._meta.codeaw.connection).toBe("desktop");
    expect(fs.existsSync(path.join(bridge.home, "fake-state.json"))).toBe(false);
    expect(a.text(nativeId)).toBe("earlier desktop reply");
    const b = await TestClient.connect(bridge.url, bridge.tokenFor("tablet")); clients.push(b); await load(b);
    desktop.begin(); desktop.text("hello"); desktop.text("hello desktop"); desktop.finish();
    await a.waitFor(() => a.text(nativeId).includes("hello desktop"));
    await b.waitFor(() => b.text(nativeId).includes("hello desktop"));
    const prompt = send(a, "from phone");
    await a.waitFor(() => desktop.requests.some((message) => message.method === "thread-follower-start-turn"));
    desktop.text("phone reply"); desktop.finish();
    expect((await prompt).stopReason).toBe("end_turn");
    expect(a.text(nativeId, "user_message_chunk").match(/from phone/g)).toHaveLength(1);
    expect(b.text(nativeId, "user_message_chunk").match(/from phone/g)).toHaveLength(1);
    expect(a.text(nativeId)).toBe("earlier desktop replyhello desktopphone reply");
  });

  it("attributes desktop tools after progress to the managed prompt rather than reporting a false final", async () => {
    const { a, desktop, bridge } = await setup(); await load(a);
    const promptId = randomUUID();
    const prompt = a.request("session/prompt", { sessionId: nativeId, prompt: [{ type: "text", text: "Inspect" }], _meta: { codeaw: { clientPromptId: promptId } } });
    await a.waitFor(() => desktop.requests.some(message => message.method === "thread-follower-start-turn"));
    desktop.text("Checking");
    await a.waitFor(() => a.text(nativeId).includes("Checking"));
    const index = desktop.conversation.turns.length - 1;
    desktop.patch([{ op: "add", path: ["turns", index, "items", 1], value: { type: "webSearch", id: "search", query: "example" } }]);
    await a.waitFor(() => a.updates(nativeId).some(e => e.update.sessionUpdate === "tool_call" && e.update.toolCallId.endsWith(":search")));
    desktop.finish();
    expect(await prompt).toMatchObject({ stopReason: "end_turn" });
    const query = { format: "messages" as const, promptId, tools: "summary" as const };
    const page = await bridge.bridge.manager.externalTranscript(nativeId, query) as any;
    expect(page.messages).toMatchObject([
      { role: "user", promptId, text: "Inspect" },
      { role: "assistant", kind: "progress", text: "Checking" },
      { role: "tools", count: 1 },
    ]);
    expect(await bridge.bridge.manager.externalTranscript(nativeId, { ...query, finalOnly: true })).toMatchObject({ messages: [] });
  });

  it("finishes statusless desktop searches as work advances and retains completion on replay", async () => {
    const { a, desktop, bridge } = await setup(); await load(a);
    desktop.begin();
    const turnIndex = desktop.conversation.turns.length - 1;
    const turnId = desktop.conversation.turns[turnIndex].turnId;
    const search = (id: string) => ({ type: "webSearch", id, query: id });
    const status = (client: TestClient, id: string) => client.updates(nativeId)
      .findLast((entry) => entry.update.toolCallId === `${turnId}:${id}`)?.update.status;
    desktop.patch([{ op: "add", path: ["turns", turnIndex, "items", 1], value: search("first") }]);
    await a.waitFor(() => status(a, "first") === "in_progress");
    desktop.patch([{ op: "add", path: ["turns", turnIndex, "items", 2], value: search("second") }]);
    await a.waitFor(() => status(a, "second") === "in_progress");
    expect(status(a, "first")).toBe("completed");
    desktop.patch([{ op: "add", path: ["turns", turnIndex, "items", 3], value: { ...search("stale"), status: "inProgress" } }]);
    await a.waitFor(() => status(a, "stale") === "in_progress");
    expect(status(a, "second")).toBe("completed");
    desktop.finish();
    await a.waitFor(() => a.events(nativeId, "state").at(-1)?.event.state === "idle");
    expect(status(a, "stale")).toBe("completed");
    const b = await TestClient.connect(bridge.url, bridge.tokenFor("search replay")); clients.push(b); await load(b);
    expect(status(b, "first")).toBe("completed");
    expect(status(b, "second")).toBe("completed");
    expect(status(b, "stale")).toBe("completed");
    desktop.begin();
    await b.waitFor(() => b.events(nativeId, "state").at(-1)?.event.state === "running");
    expect(status(b, "first")).toBe("completed");
    expect(status(b, "second")).toBe("completed");
    expect(status(b, "stale")).toBe("completed");
  });

  it("streams native child activity and collaboration lifecycle through reconnect replay", async () => {
    const { a, desktop, bridge } = await setup(); await load(a);
    desktop.begin();
    const turnIndex = desktop.conversation.turns.length - 1;
    const turnId = desktop.conversation.turns[turnIndex].turnId;
    const activity = (id: string, kind: string) => ({ type: "subAgentActivity", id, kind,
      agentThreadId: "native-child", agentPath: "/root/reviewer", model: "gpt-6-luna", reasoningEffort: "low" });
    const spawn = { type: "collabAgentToolCall", id: "spawn", tool: "spawnAgent", status: "inProgress",
      senderThreadId: desktop.id, receiverThreadIds: ["collab-child"], prompt: "Check the patch",
      model: "gpt-6-luna", reasoningEffort: "low", agentsStates: { "collab-child": { status: "running", message: null } } };
    const latest = (client: TestClient, id: string) => client.updates(nativeId).findLast((entry) => entry.update.toolCallId === `${turnId}:${id}`)?.update;
    desktop.patch([
      { op: "add", path: ["turns", turnIndex, "items", 1], value: activity("started", "started") },
      { op: "add", path: ["turns", turnIndex, "items", 2], value: spawn },
    ]);
    await a.waitFor(() => latest(a, "spawn")?.rawInput?.agentsStates?.["collab-child"]?.status === "running");
    expect(latest(a, "started")).toMatchObject({ status: "completed", rawInput: {
      agentThreadId: "native-child", agentPath: "/root/reviewer", activityKind: "started", model: "gpt-6-luna",
    } });
    expect(latest(a, "spawn")).toMatchObject({ title: "spawnAgent", rawInput: { prompt: "Check the patch", receiverThreadIds: ["collab-child"] } });
    desktop.patch([
      { op: "add", path: ["turns", turnIndex, "items", 3], value: activity("interacted", "interacted") },
      { op: "add", path: ["turns", turnIndex, "items", 4], value: { ...spawn, id: "wait", tool: "wait", status: "completed",
        agentsStates: { "collab-child": { status: "completed", message: "All clear" } } } },
      { op: "add", path: ["turns", turnIndex, "items", 5], value: activity("finished", "completed") },
    ]);
    await a.waitFor(() => latest(a, "finished")?.rawInput?.activityKind === "completed");
    const spawnStateSeq = a.updates(nativeId).findLast((entry) => entry.update.toolCallId === `${turnId}:spawn`)!._meta.codeaw.seq;
    const waitStateSeq = a.updates(nativeId).findLast((entry) => entry.update.toolCallId === `${turnId}:wait`)!._meta.codeaw.seq;
    desktop.finish();
    await a.waitFor(() => a.events(nativeId, "state").at(-1)?.event.state === "idle");
    expect(latest(a, "spawn")).toMatchObject({ sessionUpdate: "tool_call_update", status: "completed" });
    expect(latest(a, "spawn").rawInput).toBeUndefined();
    const b = await TestClient.connect(bridge.url, bridge.tokenFor("subagent replay")); clients.push(b); await load(b);
    expect(latest(b, "spawn")).toMatchObject({ title: "spawnAgent", rawInput: { prompt: "Check the patch", agentsStates: spawn.agentsStates },
      _meta: { codeaw: { agentStatesSeq: spawnStateSeq } } });
    expect(latest(b, "wait")).toMatchObject({ rawInput: { agentsStates: { "collab-child": { status: "completed", message: "All clear" } } },
      _meta: { codeaw: { agentStatesSeq: waitStateSeq } } });
    expect(spawnStateSeq).toBeLessThan(waitStateSeq);
    expect(latest(b, "finished").rawInput.activityKind).toBe("completed");
  });

  it("shows what a spawned agent is doing from its own transcript, live and on replay", async () => {
    desktop = new DesktopPeer(); await desktop.start();
    const codexHome = path.join(desktop.home, "codex");
    const child = "01a1b8a3-065d-7df1-9eaa-6da736c25eab";
    const day = path.join(codexHome, "sessions", "2026", "11", "08"); fs.mkdirSync(day, { recursive: true });
    const rollout = path.join(day, `rollout-2026-11-08T08-50-54-${child}.jsonl`);
    const line = (type: string, payload: any) => JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + "\n";
    const done = (item: any) => line("event_msg", { type: "item_completed", thread_id: child, item });
    fs.writeFileSync(rollout, line("session_meta", { id: child, parent_thread_id: desktop.id, agent_nickname: "Volta", agent_role: "worker" }) +
      line("event_msg", { type: "task_started" }) +
      done({ type: "UserMessage", id: "task", content: [{ type: "text", text: "Check the patch" }] }) +
      done({ type: "AgentMessage", id: "m1", content: [{ type: "Text", text: "Reading the protocol first." }] }) +
      done({ type: "CommandExecution", id: "exec-1", command: ["pwsh.exe", "-Command", "flutter test"], parsed_cmd: [{ type: "unknown", cmd: "flutter test" }], status: "completed", aggregated_output: "All tests passed", exit_code: 0 }) +
      '{"timestamp":"torn');
    bridge = await startTestBridge({ desktopSync: { pipe: desktop.pipe, archivePath: desktop.archivePath, timeoutMs: 1000, codexHome } });
    const a = await TestClient.connect(bridge.url, bridge.tokenFor("phone")); clients.push(a);
    await load(a);
    desktop.begin();
    const turnIndex = desktop.conversation.turns.length - 1, turnId = desktop.conversation.turns[turnIndex].turnId;
    desktop.patch([{ op: "add", path: ["turns", turnIndex, "items", 1], value: { type: "collabAgentToolCall", id: "spawn", tool: "spawnAgent", status: "completed",
      senderThreadId: desktop.id, receiverThreadIds: [child], prompt: "Check the patch", agentsStates: { [child]: { status: "pendingInit", message: null } } } }]);
    const parent = `${turnId}:spawn`;
    const children = (client: TestClient) => client.updates(nativeId).map((entry) => entry.update).filter((update) => update._meta?.parentToolCallId === parent);
    const find = (client: TestClient, id: string) => client.updates(nativeId).findLast((entry) => (entry.update.toolCallId ?? entry.update.messageId) === id)?.update;
    await a.waitFor(() => children(a).length >= 3);
    // The card is named after the agent, and its work is attributed to it.
    expect(find(a, parent)).toMatchObject({ title: "spawnAgent", rawInput: { name: "Volta", agent_type: "worker", receiverThreadIds: [child] } });
    expect(find(a, `child:${child}:m1`)).toMatchObject({ sessionUpdate: "agent_message_chunk", content: { text: "Reading the protocol first." } });
    expect(find(a, `child:${child}:exec-1`)).toMatchObject({ sessionUpdate: "tool_call", title: "flutter test", kind: "execute", status: "completed" });
    // The child reports that it is working although its parent last saw it pending.
    expect(find(a, `child:${child}:lifecycle`)).toMatchObject({ rawInput: { agentThreadId: child, agentPath: "Volta", agentsStates: { [child]: { status: "running" } } } });
    expect(children(a).some((update) => JSON.stringify(update).includes("Check the patch"))).toBe(false);
    // Work the child does later appears without any new snapshot from its parent.
    const resets = a.received.filter((r) => r.method === "_codeaw/replay").length;
    fs.appendFileSync(rollout, "\n" + done({ type: "AgentMessage", id: "m2", content: [{ type: "Text", text: "Everything passes." }] }) + line("event_msg", { type: "task_complete" }));
    await a.waitFor(() => find(a, `child:${child}:lifecycle`)?.rawInput?.agentsStates?.[child]?.status === "completed", 6000);
    expect(find(a, `child:${child}:m2`)).toMatchObject({ content: { text: "Everything passes." } });
    expect(find(a, `child:${child}:lifecycle`).rawInput.agentsStates[child].message).toBe("Everything passes.");
    expect(a.received.filter((r) => r.method === "_codeaw/replay").length).toBe(resets);
    desktop.finish();
    const b = await TestClient.connect(bridge.url, bridge.tokenFor("tablet")); clients.push(b); await load(b);
    expect(children(b).filter((update) => update.sessionUpdate !== "tool_call_update").map((update) => update.toolCallId ?? update.messageId))
      .toEqual([`child:${child}:lifecycle`, `child:${child}:m1`, `child:${child}:exec-1`, `child:${child}:m2`]);
  });

  it("steers desktop-started turns and honors explicit queueing after they finish", async () => {
    const { a, desktop } = await setup(); await load(a);
    desktop.begin(); await a.waitFor(() => a.events(nativeId, "state").at(-1)?.event.state === "running");
    await send(a, "look here");
    expect(desktop.requests.filter((message) => message.method === "thread-follower-steer-turn")).toHaveLength(1);
    const queued = send(a, "after desktop", true);
    await a.waitFor(() => a.events(nativeId, "state").at(-1)?.event.queued === 1);
    expect(desktop.requests.filter((message) => message.method === "thread-follower-start-turn")).toHaveLength(0);
    desktop.finish();
    await a.waitFor(() => desktop.requests.some((message) => message.method === "thread-follower-start-turn"));
    desktop.text("queued reply"); desktop.finish(); await queued;
    expect(a.text(nativeId, "user_message_chunk").match(/look here/g)).toHaveLength(1);
  });

  it("removes a queued desktop prompt without interrupting the owner and keeps its tombstone through history rebuilds", async () => {
    const { a, desktop } = await setup(); await load(a);
    desktop.begin(); await a.waitFor(() => a.events(nativeId, "state").at(-1)?.event.state === "running");
    const id = randomUUID();
    const queued = a.request("session/prompt", { sessionId: nativeId, prompt: [{ type: "text", text: "remove only this queue" }],
      _meta: { codeaw: { delivery: "queue", clientPromptId: id } } });
    await a.waitFor(() => a.events(nativeId, "state").at(-1)?.event.queued === 1);
    expect(await a.request("_codeaw/session/remove_prompt", { sessionId: nativeId, promptId: id })).toEqual({ removed: true });
    expect((await queued).stopReason).toBe("cancelled");
    expect(desktop.conversation.turns.at(-1).status).toBe("inProgress");
    expect(desktop.requests.some((r) => r.method === "thread-follower-interrupt-turn")).toBe(false);
    desktop.patch([{ op: "replace", path: ["turns", 0, "items", 0, "text"], value: "edited after removal" }]);
    await a.waitFor(() => a.received.some((r) => r.method === "_codeaw/replay" && r.params.mode === "complete"));
    const b = await TestClient.connect(bridge!.url, bridge!.tokenFor("removed replay")); clients.push(b); await load(b);
    expect(b.text(nativeId, "user_message_chunk")).not.toContain("remove only this queue");
    expect(b.events(nativeId, "dequeued").findLast((e) => e.event.promptId === id)?.event).toMatchObject({ cancelled: true, removed: true });
    desktop.finish();
    await a.waitFor(() => a.events(nativeId, "state").at(-1)?.event.state === "idle");
    expect(desktop.requests.some((r) => r.method === "thread-follower-start-turn")).toBe(false);
  });

  it("keeps queued receipts through native history rebuilds and marks read only after desktop accepts", async () => {
    const { a, desktop } = await setup(); await load(a);
    desktop.begin(); await a.waitFor(() => a.events(nativeId, "state").at(-1)?.event.state === "running");
    const id = "42e82e99-6479-437f-b1a1-e84303284f19";
    const queued = a.request("session/prompt", { sessionId: nativeId, prompt: [{ type: "text", text: "receipt after desktop" }], _meta: { codeaw: { delivery: "queue", clientPromptId: id } } });
    await a.waitFor(() => a.events(nativeId, "state").at(-1)?.event.queued === 1);
    expect(a.events(nativeId, "prompt_receipt").filter((e) => e.event.promptId === id).map((e) => e.event.status)).toEqual(["received"]);
    const b = await TestClient.connect(bridge!.url, bridge!.tokenFor("receipt tablet")); clients.push(b); await load(b);
    expect(b.text(nativeId, "user_message_chunk")).toContain("receipt after desktop");
    desktop.patch([{ op: "replace", path: ["turns", 0, "items", 0, "text"], value: "edited older reply" }]);
    await b.waitFor(() => b.received.some((r) => r.method === "_codeaw/replay" && r.params.mode === "complete"));
    expect(b.events(nativeId, "prompt_receipt").at(-1)?.event.status).toBe("received");
    desktop.finish();
    await a.waitFor(() => a.events(nativeId, "prompt_receipt").some((e) => e.event.promptId === id && e.event.status === "read"));
    desktop.text("receipt reply"); desktop.finish(); await queued;
    const fresh = await TestClient.connect(bridge!.url, bridge!.tokenFor("receipt fresh")); clients.push(fresh); await load(fresh);
    expect(fresh.text(nativeId, "user_message_chunk").match(/receipt after desktop/g)).toHaveLength(1);
    expect(fresh.events(nativeId, "prompt_receipt").some((e) => e.event.promptId === id && e.event.status === "read")).toBe(true);
  });

  it("interrupts a desktop-started turn, while closing the mobile view only unfollows", async () => {
    const { a, desktop } = await setup(); await load(a);
    desktop.begin(); await a.waitFor(() => a.events(nativeId, "state").at(-1)?.event.state === "running");
    await a.notify("session/cancel", { sessionId: nativeId });
    await a.waitFor(() => desktop.conversation.turns.at(-1).status === "interrupted");
    expect(desktop.requests.find((message) => message.method === "thread-follower-interrupt-turn").version).toBe(4);
    desktop.begin(); await a.waitFor(() => a.events(nativeId, "state").at(-1)?.event.state === "running");
    await a.request("session/close", { sessionId: nativeId });
    expect(desktop.conversation.turns.at(-1).status).toBe("inProgress");
    expect(desktop.requests.filter((message) => message.method === "thread-follower-interrupt-turn")).toHaveLength(1);
    await load(a);
    await a.waitFor(() => a.events(nativeId, "state").at(-1)?.event.desktopConnected === true);
  });

  it("removes an idle desktop-linked chat from Codeaw without deleting or interrupting its desktop owner", async () => {
    const { a, desktop } = await setup(); await load(a);
    desktop.begin(); await a.waitFor(() => a.events(nativeId, "state").at(-1)?.event.state === "running");
    await expect(a.request("session/delete", { sessionId: nativeId })).rejects.toThrow(/busy/);
    expect(desktop.requests.filter(r => r.method === "thread-follower-interrupt-turn")).toHaveLength(0);
    desktop.finish(); await a.waitFor(() => a.events(nativeId, "state").at(-1)?.event.state === "idle");
    const history = structuredClone(desktop.conversation.turns);
    await a.request("session/delete", { sessionId: nativeId });
    expect(desktop.conversation.turns).toEqual(history);
    expect(desktop.requests.filter(r => r.method === "thread-follower-interrupt-turn")).toHaveLength(0);
    expect((await a.request("session/list", {})).sessions.some((s: any) => s.sessionId === nativeId)).toBe(false);
    await expect(load(a)).rejects.toThrow(/deleted/);
  });

  it("recovers a lost IPC connection without starting another runtime or duplicating transcript text", async () => {
    const { a, desktop } = await setup(); await load(a);
    desktop.begin(); desktop.text("before");
    await a.waitFor(() => a.text(nativeId).includes("before"));
    for (const socket of desktop.sockets) socket.destroy();
    await a.waitFor(() => a.events(nativeId, "state").at(-1)?.event.desktopConnected === false);
    desktop.text("before and after"); desktop.finish();
    await a.waitFor(() => a.events(nativeId, "state").at(-1)?.event.desktopConnected === true, 7000);
    expect(a.text(nativeId)).toBe("earlier desktop replybefore and after");
    expect(desktop.requests.filter((message) => message.method === "thread-follower-start-turn")).toHaveLength(0);
  });

  it("resynchronizes missed revisions and replaces edited history with a complete replay boundary", async () => {
    const { a, desktop } = await setup(); await load(a);
    const epoch = (await load(a))._meta.codeaw.epoch;
    desktop.patch([{ op: "replace", path: ["turns", 0, "items", 0, "text"], value: "edited desktop reply" }], -99);
    await a.waitFor(() => a.received.filter((message) => message.method === "_codeaw/replay" && message.params.mode === "complete").length > 0);
    await a.waitFor(() => a.text(nativeId).includes("edited desktop reply"));
    const fresh = await load(a);
    expect(fresh._meta.codeaw.epoch).not.toBe(epoch);
    expect(a.received.some((message) => message.method === "_codeaw/replay" && message.params.mode === "complete")).toBe(true);
  });

  it("does not retry an ambiguously delivered steering request as a new prompt", async () => {
    const { a, desktop } = await setup(150); await load(a);
    desktop.begin(); await a.waitFor(() => a.events(nativeId, "state").at(-1)?.event.state === "running");
    desktop.dropSteeringReply = true;
    await expect(send(a, "only once")).rejects.toThrow(/outcome may be unknown/);
    expect(desktop.requests.filter((message) => message.method === "thread-follower-steer-turn")).toHaveLength(1);
    expect(desktop.requests.filter((message) => message.method === "thread-follower-start-turn")).toHaveLength(0);
    expect(a.events(nativeId, "state").at(-1)?.event.queued).toBe(0);
  });

  it("uses the existing ACP transport for unowned sessions", async () => {
    const { a, bridge } = await setup();
    const session = await a.request("session/new", { cwd: bridge.home, mcpServers: [] });
    const reply = await a.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "echo ordinary ACP" }] });
    expect(reply.stopReason).toBe("end_turn");
    expect(a.text(session.sessionId)).toBe("ordinary ACP");
  });

  it("forwards phone approvals to the desktop owner and cancels sheets answered on desktop", async () => {
    const { a, desktop } = await setup(); await load(a);
    const result = await a.request("session/set_config_option", { sessionId: nativeId, configId: "mode", value: DESKTOP_FULL_ACCESS_ASK });
    expect(result.configOptions.find((o: any) => o.id === "mode").currentValue).toBe(DESKTOP_FULL_ACCESS_ASK);
    expect(desktop.conversation.latestThreadSettings).toMatchObject({ sandboxPolicy: { type: "dangerFullAccess" }, approvalPolicy: "on-request", approvalsReviewer: "user" });
    desktop.begin();
    a.permissionAnswer = () => ({ outcome: { outcome: "selected", optionId: "allow" } });
    desktop.patch([{ op: "add", path: ["requests", 0], value: { id: "approve-1", method: "item/commandExecution/requestApproval", params: { turnId: desktop.conversation.turns.at(-1).turnId, itemId: "command", command: "echo fixture", cwd: desktop.home } } }]);
    await a.waitFor(() => desktop.requests.some((message) => message.method === "thread-follower-command-approval-decision"));
    const reply = desktop.requests.find((message) => message.method === "thread-follower-command-approval-decision");
    expect(reply.params).toMatchObject({ requestId: "approve-1", decision: "accept" });
    a.permissionAnswer = undefined;
    desktop.patch([{ op: "add", path: ["requests", 0], value: { id: "approve-2", method: "item/fileChange/requestApproval", params: { turnId: desktop.conversation.turns.at(-1).turnId, itemId: "edit", reason: "fixture edit" } } }]);
    await a.waitFor(() => a.permissionSignals.length >= 2);
    desktop.patch([{ op: "replace", path: ["requests"], value: [] }]);
    await a.waitFor(() => a.permissionSignals.at(-1)?.aborted === true);
    expect(a.events(nativeId, "permission_resolved").at(-1)?.event.optionName).toBe("已在桌面處理");
    expect(desktop.requests.filter((message) => message.method === "thread-follower-file-approval-decision")).toHaveLength(0);
  });

  it("auto-accepts desktop approvals on the bridge according to session policy without asking the phone", async () => {
    const { a, desktop } = await setup(); await load(a);
    await a.request("_codeaw/session/auto_accept", { sessionId: nativeId, mode: "edits" });
    desktop.begin();
    // Under `edits`, fileChange is auto-accepted on the bridge immediately.
    desktop.patch([{ op: "add", path: ["requests", 0], value: { id: "auto-edit", method: "item/fileChange/requestApproval", params: { turnId: desktop.conversation.turns.at(-1).turnId, itemId: "edit", reason: "edit file" } } }]);
    await a.waitFor(() => desktop.requests.some((message) => message.method === "thread-follower-file-approval-decision"));
    expect(desktop.requests.find((message) => message.method === "thread-follower-file-approval-decision")?.params).toMatchObject({ requestId: "auto-edit", decision: "accept" });
    expect(a.received.filter((message) => message.method === "session/request_permission")).toHaveLength(0);
    expect(a.events(nativeId, "permission_resolved").at(-1)?.event.by).toBe("Bridge 自動接受");

    // Under `edits`, commandExecution still waits for manual approval until upgraded to `tools`.
    desktop.patch([{ op: "replace", path: ["requests"], value: [{ id: "auto-cmd", method: "item/commandExecution/requestApproval", params: { turnId: desktop.conversation.turns.at(-1).turnId, itemId: "cmd", command: "npm test", cwd: desktop.home } }] }]);
    await a.waitFor(() => a.received.some((message) => message.method === "session/request_permission"));
    await a.request("_codeaw/session/auto_accept", { sessionId: nativeId, mode: "tools" });
    await a.waitFor(() => desktop.requests.some((message) => message.method === "thread-follower-command-approval-decision"));
    expect(desktop.requests.find((message) => message.method === "thread-follower-command-approval-decision")?.params).toMatchObject({ requestId: "auto-cmd", decision: "accept" });
    expect(a.permissionSignals.at(-1)?.aborted).toBe(true);
    expect(a.events(nativeId, "permission_resolved").at(-1)?.event.by).toBe("Bridge 自動接受");
  });

  it("forwards user questions without duplicating or persisting their answers in history", async () => {
    const { a, desktop } = await setup(); await load(a); desktop.begin();
    a.elicitationAnswer = () => ({ action: "accept", content: { choice: "A" } });
    desktop.patch([{ op: "add", path: ["requests", 0], value: { id: "question-1", method: "item/tool/requestUserInput", params: { questions: [{ id: "choice", header: "Choose", question: "Which option?", options: [{ label: "A" }, { label: "B" }] }] } } }]);
    await a.waitFor(() => desktop.requests.some((message) => message.method === "thread-follower-submit-user-input"));
    expect(desktop.requests.find((message) => message.method === "thread-follower-submit-user-input").params.response).toEqual({ answers: { choice: { answers: ["A"] } } });
    await a.waitFor(() => a.events(nativeId, "elicitation_resolved").length > 0);
    expect(a.events(nativeId, "elicitation_resolved").at(-1)?.event).not.toHaveProperty("content");
  });

  it("preserves blocking question choices, descriptions and custom input", async () => {
    const { a, desktop } = await setup(); await load(a); desktop.begin();
    a.elicitationAnswer = () => ({ action: "accept", content: { choice: "自訂內容" } });
    desktop.patch([{ op: "add", path: ["requests", 0], value: { id: "blocking-custom", method: "item/tool/requestUserInput",
      params: { questions: [{ id: "choice", question: "選擇或輸入", isOther: true, options: [{ label: "A", description: "第一個" }, { label: "B" }] }] } } }]);
    await a.waitFor(() => desktop.requests.some((message) => message.method === "thread-follower-submit-user-input"));
    const schema = a.received.find((message) => message.method === "elicitation/create")!.params.requestedSchema.properties.choice;
    expect(schema).toMatchObject({ _meta: { codeaw: { allowCustom: true } }, oneOf: [{ const: "A", description: "第一個" }, { const: "B" }] });
    expect(desktop.requests.find((message) => message.method === "thread-follower-submit-user-input").params.response.answers.choice.answers).toEqual(["自訂內容"]);
  });

  it("replays async choices after phone reconnect and steers both choice and free text into the same turn", async () => {
    const { a, desktop, bridge } = await setup(); await load(a); const turnId = desktop.begin();
    desktop.patch([{ op: "add", path: ["turns", 1, "items", 1], value: { type: "agentMessage", id: "async-call", delivery: "async", text: "選擇或自訂",
      questions: [{ title: "選擇或自訂", options: ["A", "B"] }, { title: "自由文字", options: null }] } }]);
    await a.waitFor(() => a.received.some((message) => message.method === "elicitation/create"));
    expect(a.events(nativeId, "state").at(-1)?.event.state).toBe("running");
    a.close(); clients.splice(clients.indexOf(a), 1);
    const b = await TestClient.connect(bridge.url, bridge.tokenFor("phone")); clients.push(b);
    b.elicitationAnswer = (params) => {
      const [choice, text] = params.requestedSchema.required;
      expect(params._meta.codeaw.async).toBe(true);
      expect(params.requestedSchema.properties[choice]).toMatchObject({ enum: ["A", "B"], _meta: { codeaw: { allowCustom: true } } });
      return { action: "accept", content: { [choice]: "B", [text]: "自訂 中文 🐦" } };
    };
    await load(b);
    await b.waitFor(() => desktop.requests.some((message) => message.method === "thread-follower-steer-turn"));
    const steering = desktop.requests.find((message) => message.method === "thread-follower-steer-turn");
    expect(desktopQuestionReplies(steering.params.input)).toEqual([
      { questionItemId: JSON.stringify(["request_user_input_async", "async-call", 0]), question: "選擇或自訂", answer: "B" },
      { questionItemId: JSON.stringify(["request_user_input_async", "async-call", 1]), question: "自由文字", answer: "自訂 中文 🐦" },
    ]);
    expect(steering.params.restoreMessage.context.turnTrigger).toBe("send_user_message_async_question");
    expect(desktop.conversation.turns.at(-1).turnId).toBe(turnId);
    expect(desktop.requests.filter((message) => message.method === "thread-follower-start-turn")).toHaveLength(0);
    const fresh = await TestClient.connect(bridge.url, bridge.tokenFor("fresh")); clients.push(fresh); await load(fresh);
    expect(fresh.received.filter((message) => message.method === "elicitation/create")).toHaveLength(0);
    expect(fresh.text(nativeId, "user_message_chunk")).toContain("自訂 中文 🐦");
    expect(fresh.text(nativeId, "user_message_chunk")).not.toContain("send_user_message_question_reply");
  });

  it("starts an async reply on the same idle conversation and never retries ambiguous steering", async () => {
    const { a, desktop } = await setup(120); await load(a);
    a.elicitationAnswer = (params) => ({ action: "accept", content: { [params.requestedSchema.required[0]]: "custom" } });
    desktop.patch([{ op: "add", path: ["turns", 0, "items", 1], value: { type: "agentMessage", id: "idle-call", delivery: "async", text: "question", questions: [{ title: "question", options: ["suggestion"] }] } }]);
    await a.waitFor(() => desktop.requests.some((message) => message.method === "thread-follower-start-turn"));
    expect(desktopQuestionReplies(desktop.requests.find((message) => message.method === "thread-follower-start-turn").params.turnStart.request.input)[0].answer).toBe("custom");
    desktop.finish();
    desktop.begin(); desktop.dropSteeringReply = true;
    desktop.patch([{ op: "add", path: ["turns", 2, "items", 1], value: { type: "agentMessage", id: "ambiguous-call", delivery: "async", text: "question", questions: [{ title: "question" }] } }]);
    await a.waitFor(() => desktop.requests.some((message) => message.method === "thread-follower-steer-turn"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(desktop.requests.filter((message) => message.method === "thread-follower-start-turn")).toHaveLength(1);
    expect(desktop.requests.filter((message) => message.method === "thread-follower-steer-turn")).toHaveLength(1);
  });

  it("withdraws partially answered forms and reopens only the remaining question", async () => {
    const { a, desktop } = await setup(); await load(a); desktop.begin();
    desktop.patch([{ op: "add", path: ["turns", 1, "items", 1], value: { type: "agentMessage", id: "partial-call", delivery: "async", text: "two questions", questions: [{ title: "first", options: ["A"] }, { title: "second" }] } }]);
    await a.waitFor(() => a.received.some((message) => message.method === "elicitation/create"));
    const reply = desktopAsyncReply(desktopAsyncRequests(desktop.conversation)[0].params.questions.slice(0, 1), { action: "accept", content: { [JSON.stringify(["request_user_input_async", "partial-call", 0])]: "A" } });
    desktop.patch([{ op: "add", path: ["turns", 1, "items", 2], value: { type: "steeringUserMessage", status: "accepted", id: "desktop-answer", input: [{ type: "text", text: reply.text }] } }]);
    await a.waitFor(() => a.received.filter((message) => message.method === "elicitation/create").length === 2);
    expect(a.received.filter((message) => message.method === "elicitation/create").at(-1)!.params.requestedSchema.required).toEqual([JSON.stringify(["request_user_input_async", "partial-call", 1])]);
    expect(a.events(nativeId, "elicitation_resolved").at(-1)?.event.action).toBe("cancel");
  });

  it("does not restore superseded questions from canonical history", () => {
    const question = { type: "agentMessage", id: "historical-question", delivery: "async", questions: [{ title: "Old question" }] };
    const old = { turnId: "historical-turn", status: "completed", items: [question] };
    const conversation = { turnHistory: { kind: "canonical", history: {
      islands: [{ entries: [{ value: "old" }] }], entitiesByKey: { old },
    } }, turns: [{ turnId: "current-turn", status: "inProgress", items: [] }] };
    expect(desktopAsyncRequests(conversation)).toEqual([]);
    // A newer idle turn still supersedes the question after history is loaded.
    conversation.turns[0].status = "completed";
    expect(desktopAsyncRequests(conversation)).toEqual([]);
    conversation.turns = [];
    expect(desktopAsyncRequests(conversation).map((request) => request.id)).toEqual(["historical-question"]);
  });

  it.each(["interrupted", "failed", "error", "cancelled", "canceled"])("does not restore questions from a %s turn", (status) => {
    expect(desktopAsyncRequests({ turns: [{ turnId: "latest-turn", status, items: [
      { type: "agentMessage", id: "obsolete-question", delivery: "async", questions: [{ title: "Obsolete question" }] },
    ] }] })).toEqual([]);
  });

  it("withdraws a superseded form and reconnects only the latest unanswered question", async () => {
    const { a, desktop, bridge } = await setup(); await load(a);
    const question = (id: string) => ({ type: "agentMessage", id, delivery: "async", questions: [{ title: id, options: ["A", "B"] }] });
    desktop.patch([{ op: "add", path: ["turns", 0, "items", 1], value: question("obsolete-question") }]);
    await a.waitFor(() => a.received.some((message) => message.method === "elicitation/create"));
    desktop.begin();
    await a.waitFor(() => a.events(nativeId, "elicitation_resolved").some((message) => message.event.action === "cancel"));
    expect(desktop.requests.some((message) => ["thread-follower-start-turn", "thread-follower-steer-turn"].includes(message.method))).toBe(false);
    desktop.patch([{ op: "add", path: ["turns", 1, "items", 1], value: question("latest-question") }]);
    await a.waitFor(() => a.received.filter((message) => message.method === "elicitation/create").length === 2);
    desktop.finish();
    const b = await TestClient.connect(bridge.url, bridge.tokenFor("fresh")); clients.push(b); await load(b);
    await b.waitFor(() => b.received.some((message) => message.method === "elicitation/create"));
    const forms = b.received.filter((message) => message.method === "elicitation/create");
    expect(forms).toHaveLength(1);
    expect(forms[0].params.requestedSchema.required).toEqual([JSON.stringify(["request_user_input_async", "latest-question", 0])]);
  });

  it("replays saved desktop history after restart and recovers a late owner without a second load or ACP runtime", async () => {
    const { a, desktop, bridge: first } = await setup(); await load(a);
    const home = first.home;
    // Keep the generated test directory across this one restart.
    const config = first.loaded;
    a.close(); clients.splice(clients.indexOf(a), 1);
    // startBridge does not own its data directory; bypass the helper's temporary cleanup.
    await first.bridge.stop(); bridge = undefined;
    desktop.available = false;
    const { startBridge } = await import("../src/bridge.js");
    const restarted = await startBridge(config, { hosts: ["127.0.0.1"], port: 0 });
    try {
      const b = await TestClient.connect(`ws://127.0.0.1:${restarted.port()}/acp`, first.tokenFor("phone")); clients.push(b);
      const loaded = await b.request<any>("session/load", { sessionId: nativeId, cwd: home, mcpServers: [] });
      expect(loaded._meta.codeaw).toMatchObject({ connection: "desktop", desktopConnected: false });
      expect(replayedText(b)).toBe("earlier desktop reply");
      const promptId = randomUUID();
      await expect(b.request("session/prompt", { sessionId: nativeId, prompt: [{ type: "text", text: "must not be sent" }],
        _meta: { codeaw: { clientPromptId: promptId } } })).rejects.toThrow(/desktop.*reconnect/i);
      expect(b.events(nativeId, "prompt_receipt").some((r) => r.event.promptId === promptId)).toBe(false);
      expect(desktop.requests.filter((r) => r.method === "thread-follower-start-turn")).toHaveLength(0);
      expect(fs.existsSync(path.join(home, "fake-state.json"))).toBe(false);
      // The desktop process is already running; it returned `no-client-found`
      // for this thread. Reopen the thread rather than waiting for the user.
      expect(CodexDesktopLauncher.prototype.resume).toHaveBeenCalledWith(desktop.id);
      // The owner's latest settings win over the bridge's saved settings.
      desktop.conversation.latestThreadSettings.sandboxPolicy = { type: "readOnly" };
      desktop.available = true;
      await b.waitFor(() => b.events(nativeId, "state").at(-1)?.event.desktopConnected === true, 7000);
      expect(replayedText(b)).toBe("earlier desktop reply");
      expect(desktop.requests.filter((r) => r.method === "thread-follower-update-thread-settings")).toHaveLength(0);
      const sending = send(b, "after recovery");
      await b.waitFor(() => desktop.requests.some((r) => r.method === "thread-follower-start-turn"));
      desktop.text("recovered reply"); desktop.finish(); await sending;
      expect(replayedText(b)).toBe("earlier desktop replyrecovered reply");
      expect(desktop.requests.filter((r) => r.method === "thread-follower-start-turn")).toHaveLength(1);
      expect(fs.existsSync(path.join(home, "fake-state.json"))).toBe(false);
      b.close(); clients.splice(clients.indexOf(b), 1);
    } finally {
      await restarted.stop();
      if (path.dirname(home) !== path.resolve(os.tmpdir()) || !path.basename(home).startsWith("codeaw-test-")) throw new Error("Invalid test cleanup directory");
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("loads saved desktop history while the IPC pipe is absent and reconnects when desktop starts later", async () => {
    const { a, desktop, bridge: first } = await setup(); await load(a);
    const home = first.home, config = first.loaded;
    a.close(); clients.splice(clients.indexOf(a), 1);
    await first.bridge.stop(); bridge = undefined;
    for (const socket of desktop.sockets) socket.destroy();
    await new Promise<void>((resolve) => desktop.server.close(() => resolve()));
    const { startBridge } = await import("../src/bridge.js");
    const restarted = await startBridge(config, { hosts: ["127.0.0.1"], port: 0 });
    try {
      const b = await TestClient.connect(`ws://127.0.0.1:${restarted.port()}/acp`, first.tokenFor("phone")); clients.push(b);
      const loaded = await b.request<any>("session/load", { sessionId: nativeId, cwd: home, mcpServers: [] });
      expect(loaded._meta.codeaw).toMatchObject({ connection: "desktop", desktopConnected: false });
      expect(b.text(nativeId)).toBe("earlier desktop reply");
      expect(fs.existsSync(path.join(home, "fake-state.json"))).toBe(false);
      await desktop.start();
      await b.waitFor(() => b.events(nativeId, "state").at(-1)?.event.desktopConnected === true, 7000);
      desktop.begin(); desktop.text("desktop started late"); desktop.finish();
      await b.waitFor(() => b.text(nativeId).includes("desktop started late"));
      expect(replayedText(b)).toBe("earlier desktop replydesktop started late");
      expect(fs.existsSync(path.join(home, "fake-state.json"))).toBe(false);
      b.close(); clients.splice(clients.indexOf(b), 1);
    } finally {
      await restarted.stop();
      if (path.dirname(home) !== path.resolve(os.tmpdir()) || !path.basename(home).startsWith("codeaw-test-")) throw new Error("Invalid test cleanup directory");
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("never opens Codex Desktop for loads or background recovery, only when the user sends", async () => {
    const reopen = vi.mocked(CodexDesktopLauncher.prototype.resume);
    const { a, desktop, bridge: first } = await setup(); await load(a);
    const home = first.home, config = first.loaded;
    a.close(); clients.splice(clients.indexOf(a), 1);
    await first.bridge.stop(); bridge = undefined;
    for (const socket of desktop.sockets) socket.destroy();
    await new Promise<void>((resolve) => desktop.server.close(() => resolve()));
    // A reboot looks exactly like this: no pipe, no owner, nobody to ask.
    const { startBridge } = await import("../src/bridge.js");
    const restarted = await startBridge(config, { hosts: ["127.0.0.1"], port: 0 });
    try {
      const b = await TestClient.connect(`ws://127.0.0.1:${restarted.port()}/acp`, first.tokenFor("phone")); clients.push(b);
      await b.request("session/load", { sessionId: nativeId, cwd: home, mcpServers: [] });
      // Loading (including bulk loads by scripts) and the recovery loop must not open the app.
      await new Promise((resolve) => setTimeout(resolve, 4500));
      expect(reopen).not.toHaveBeenCalled();
      // A message the user sends reopens that specific conversation.
      await expect(send(b, "must not be sent")).rejects.toThrow(/desktop/i);
      expect(reopen).toHaveBeenCalledTimes(1);
      expect(reopen).toHaveBeenCalledWith(desktop.id);
    } finally {
      await restarted.stop();
      if (path.dirname(home) !== path.resolve(os.tmpdir()) || !path.basename(home).startsWith("codeaw-test-")) throw new Error("Invalid test cleanup directory");
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe("desktop IPC wire and state", () => {
  it("decodes a large fragmented history followed by coalesced frames without losing Unicode or boundaries", () => {
    const snapshot = { type: "broadcast", params: { history: "中文 🦉".repeat(512 * 1024) } };
    const messages = [snapshot, { type: "response", requestId: "next", result: { ready: true } }];
    const wire = Buffer.concat(messages.map(encodeDesktopIpc));
    const decoder = new DesktopIpcFrameDecoder();
    const frames: Buffer[] = [];
    for (let offset = 0; offset < wire.length; offset += 1023) frames.push(...decoder.push(wire.subarray(offset, offset + 1023)));
    expect(frames.map(frame => JSON.parse(frame.toString("utf8")))).toEqual(messages);
    expect(new DesktopIpcFrameDecoder().push(wire).map(frame => JSON.parse(frame.toString("utf8")))).toEqual(messages);
  });

  it.each([0, 1, 64 * 1024 * 1024 + 1, 0xffffffff])("rejects invalid frame length %s before accepting a body", (length) => {
    const header = Buffer.alloc(4); header.writeUInt32LE(length);
    const decoder = new DesktopIpcFrameDecoder();
    expect(decoder.push(header.subarray(0, 3))).toEqual([]);
    expect(() => decoder.push(header.subarray(3))).toThrow(/Invalid.*frame/);
  });

  it("updates only the changed branch and preserves old history across multiple array patches", () => {
    const archive = { turns: [{ text: "large unchanged history".repeat(100000) }] };
    const state = { archive, turns: [{ items: [{ text: "before" }, { text: "removed" }] }] };
    const value = { text: "appended" };
    const changed = applyDesktopPatches(state, [
      { op: "replace", path: ["turns", 0, "items", 0, "text"], value: "after" },
      { op: "remove", path: ["turns", 0, "items", 1] },
      { op: "add", path: ["turns", 0, "items", "-"], value },
    ]);
    expect(changed.archive).toBe(archive);
    expect(changed.turns).not.toBe(state.turns);
    expect(changed.turns[0].items).toEqual([{ text: "after" }, { text: "appended" }]);
    expect(state.turns[0].items).toEqual([{ text: "before" }, { text: "removed" }]);
    value.text = "external mutation";
    expect(changed.turns[0].items[1].text).toBe("appended");
  });

  it("retains steering client prompt ids directly from the native snapshot after reconnect", () => {
    const id = randomUUID();
    const conversation = { turns: [{ turnId: "t", status: "completed", items: [{
      type: "steeringUserMessage", id: "steer", clientUserMessageId: id,
      input: [{ type: "text", text: "steered" }],
    }] }] };
    const user = projectDesktopConversation(conversation).records.find((r) => r.key === "t:steer:0")!.update as any;
    expect(user._meta.codeaw).toMatchObject({ promptId: id, receipt: "read", steered: true });
  });
  it("finds installed Codex Desktop folders in the user's package registry without listing WindowsApps", () => {
    const key = "HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages";
    const output = [
      "", `${key}\\OpenAI.Codex_26.1111.2228.0_x64__2p2nqsd0c76g0`,
      "    PackageRootFolder    REG_SZ    C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1111.2228.0_x64__2p2nqsd0c76g0",
      "    PackageID    REG_SZ    OpenAI.Codex_26.1111.2228.0_x64__2p2nqsd0c76g0", "",
      `${key}\\OpenAI.CodexPrimaryRuntime.v26_26.1116.1210.0_x64__3k8sg7r9htsxt`,
      "    PackageRootFolder    REG_SZ    C:\\Program Files\\WindowsApps\\OpenAI.CodexPrimaryRuntime.v26_26.1116.1210.0_x64__3k8sg7r9htsxt", "",
      // reg.exe prints its localized summary in the console code page.
      "\uFFFD\uFFFD\uFFFD\uFFFD: 2", "",
    ].join("\r\n");
    expect(codexPackageRoots(output)).toEqual(["C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1111.2228.0_x64__2p2nqsd0c76g0"]);
  });

  it("reads method versions from an app archive and handles fragmented UTF-8 frames and concurrent requests", async () => {
    desktop = new DesktopPeer(); desktop.fragment = true; await desktop.start();
    expect(await readDesktopIpcVersions(desktop.archivePath)).toEqual(VERSIONS);
    const ipc = new CodexDesktopIpc({ pipe: desktop.pipe, archivePath: desktop.archivePath });
    try {
      const responses = await Promise.all([ipc.request("echo", { value: "中文 🦉" }), ipc.request("echo", { value: "second" })]);
      expect(responses.map((response) => response.result.value)).toEqual(["中文 🦉", "second"]);
      expect(desktop.requests.filter((message) => message.method === "initialize")).toHaveLength(1);
    } finally { ipc.close(); }
  });

  it("discards a partial history frame when its socket closes before reconnecting", async () => {
    desktop = new DesktopPeer(); await desktop.start();
    const ipc = new CodexDesktopIpc({ pipe: desktop.pipe, archivePath: desktop.archivePath });
    try {
      await ipc.ensureReady();
      const generation = ipc.generation;
      const partial = encodeDesktopIpc({ type: "broadcast", params: { history: "old history".repeat(1000) } });
      const socket = [...desktop.sockets][0];
      const disconnected = new Promise<void>(resolve => ipc.once("disconnected", resolve));
      await new Promise<void>((resolve, reject) => socket.write(partial.subarray(0, 128), error => error ? reject(error) : resolve()));
      socket.end();
      await disconnected;
      const response = await ipc.request("echo", { value: "fresh connection" });
      expect(response.result.value).toBe("fresh connection");
      expect(ipc.generation).toBe(generation + 1);
    } finally { ipc.close(); }
  });

  it("projects canonical and live history and emits only newly appended text", () => {
    const turn = { turnId: "one", status: "completed", params: { input: [{ type: "text", text: "prompt" }] }, items: [{ type: "agentMessage", id: "answer", text: "hello" }] };
    const state = { turns: [], turnHistory: { kind: "canonical", history: { entitiesByKey: { one: turn }, islands: [{ entries: [{ value: "one" }] }] } } };
    const previous = projectDesktopConversation(state).records;
    const changed = applyDesktopPatches(state, [{ op: "replace", path: ["turnHistory", "history", "entitiesByKey", "one", "items", 0, "text"], value: "hello world" }]);
    const delta = desktopRecordChanges(previous, projectDesktopConversation(changed).records);
    expect(delta.reset).toBe(false);
    expect((delta.updates[0] as any).content.text).toBe(" world");
    expect(state.turnHistory.history.entitiesByKey.one.items[0].text).toBe("hello");
  });

  it("rejects unsafe or unsupported patches atomically", () => {
    const state = { turns: [{ text: "original" }] };
    expect(() => applyDesktopPatches(state, [{ op: "replace", path: ["turns", 0, "text"], value: "changed" }, { op: "add", path: ["__proto__", "polluted"], value: true }])).toThrow(/Unsafe/);
    expect(() => applyDesktopPatches(state, [{ op: "replace", path: ["turns", 9], value: {} }])).toThrow();
    expect(state.turns[0].text).toBe("original");
    expect(({} as any).polluted).toBeUndefined();
  });

  it("rebuilds when older history is prepended and converts tool progress without losing its identity", () => {
    const state = { cwd: "fixture", turns: [{ turnId: "one", status: "inProgress", params: { input: [] }, items: [{ type: "commandExecution", id: "command", command: "echo fixture", status: "inProgress", aggregatedOutput: "first" }] }] };
    const previous = projectDesktopConversation(state).records;
    const changed = applyDesktopPatches(state, [{ op: "replace", path: ["turns", 0, "items", 0, "aggregatedOutput"], value: "first second" }, { op: "replace", path: ["turns", 0, "items", 0, "status"], value: "completed" }]);
    const delta = desktopRecordChanges(previous, projectDesktopConversation(changed).records);
    expect(delta.reset).toBe(false);
    expect(delta.updates[0]).toMatchObject({ sessionUpdate: "tool_call_update", toolCallId: "one:command", status: "completed" });
    const earlier = structuredClone(changed);
    earlier.turns.unshift({ turnId: "older", status: "completed", params: { input: [] }, items: [{ type: "commandExecution", id: "older-command", command: "echo older", status: "completed", aggregatedOutput: "old" }] });
    expect(desktopRecordChanges(projectDesktopConversation(changed).records, projectDesktopConversation(earlier).records).reset).toBe(true);
  });

  it("infers statusless search completion from the latest activity, ignoring user input and hooks", () => {
    // Native desktop webSearch items contain query/action but no status field.
    const turn = { turnId: "one", status: "inProgress", items: [
      { type: "webSearch", id: "first", query: "first query" },
      { type: "webSearch", id: "latest", query: "latest query" },
      { type: "userMessage", id: "user", content: [] },
      { type: "hookPrompt", id: "hook" },
      { type: "steeringUserMessage", id: "steering", input: [] },
      { type: "steered", id: "steered" },
    ] };
    const before = projectDesktopConversation({ turns: [turn] }).records;
    expect(before.map((r) => r.update)).toMatchObject([
      { toolCallId: "one:first", status: "completed" },
      { toolCallId: "one:latest", status: "in_progress" },
    ]);
    for (const successor of [
      { type: "agentMessage", id: "reply", text: "answer" },
      { type: "reasoning", id: "thought", summary: ["thinking"] },
      { type: "commandExecution", id: "command", command: "echo fixture", status: "inProgress" },
    ]) {
      const after = projectDesktopConversation({ turns: [{ ...turn, items: [...turn.items, successor] }] }).records;
      const delta = desktopRecordChanges(before, after);
      expect(delta.reset).toBe(false);
      expect(delta.updates).toContainEqual(expect.objectContaining({ sessionUpdate: "tool_call_update", toolCallId: "one:latest", status: "completed" }));
    }
  });

  it.each(["completed", "interrupted", "cancelled", "failed"])("stops statusless search progress in %s turns, including canonical history", (status) => {
    const turn = { turnId: "one", status, items: [{ type: "webSearch", id: "search", query: "fixture" }] };
    const conversation = { turns: [], turnHistory: { kind: "canonical", history: { entitiesByKey: { one: turn }, islands: [{ entries: [{ value: "one" }] }] } } };
    expect(projectDesktopConversation(conversation).records[0].update).toMatchObject({ toolCallId: "one:search", status: "completed" });
  });

  it.each(["completed", "interrupted", "cancelled", "failed"])("ends stale tool progress when the desktop turn is %s without hiding tool failures", (status) => {
    const types = ["webSearch", "commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "collabAgentToolCall"];
    const items = types.map((type) => ({ type, id: type, status: "inProgress" }));
    items.push({ type: "webSearch", id: "failed-search", status: "failed" });
    items.push({ type: "commandExecution", id: "finished-command", status: "completed" });
    const updates = projectDesktopConversation({ turns: [{ turnId: "one", status, items }] }).records.map((r) => r.update);
    expect(updates.slice(0, types.length).map((u: any) => u.status)).toEqual(types.map(() => status === "failed" ? "failed" : "completed"));
    expect(updates.at(-2)).toMatchObject({ status: "failed" });
    expect(updates.at(-1)).toMatchObject({ status: "completed" });
  });

  it("projects native subagent lifecycle markers independently of the parent turn status", () => {
    const kinds = ["started", "interacted", "interrupted", "completed"];
    const items = kinds.map((kind) => ({ type: "subAgentActivity", id: kind, kind,
      agentThreadId: "child", agentPath: "/root/reviewer", model: "gpt-6-luna", reasoningEffort: "low" }));
    const { records } = projectDesktopConversation({ turns: [{ turnId: "one", status: "completed", items }] });
    expect(records.map((record) => record.update)).toEqual(kinds.map((activityKind) => ({
      sessionUpdate: "tool_call", toolCallId: `one:${activityKind}`, title: "subAgentActivity", kind: "other", status: "completed",
      rawInput: { agentThreadId: "child", agentPath: "/root/reviewer", activityKind, model: "gpt-6-luna", reasoningEffort: "low" },
    })));
    expect(projectDesktopConversation({ turns: [{ turnId: "old", status: "completed", items: [
      { type: "subAgentActivity", id: "activity", kind: "started", agentThreadId: "old-child", agentPath: "/root/old" },
    ] }] }).records[0].update).toMatchObject({ rawInput: { agentThreadId: "old-child", agentPath: "/root/old", activityKind: "started" } });
  });

  it.each(["spawnAgent", "sendInput", "resumeAgent", "wait", "closeAgent", "sendMessage", "followupTask", "interruptAgent", "listAgents"])("preserves %s collaboration identities, tasks and actual child states", (tool) => {
    const item = { type: "collabAgentToolCall", id: "collab", tool, status: "completed", senderThreadId: "root",
      receiverThreadIds: ["child", "sibling"], prompt: "Audit the patch", model: "gpt-6-luna", reasoningEffort: "low",
      agentsStates: { child: { status: "running", message: null }, sibling: { status: "errored", message: "Failed to start" } } };
    const { records } = projectDesktopConversation({ turns: [{ turnId: "one", status: "completed", items: [item] }] });
    expect(records[0].update).toMatchObject({ title: tool, status: "completed", rawInput: {
      senderThreadId: "root", receiverThreadIds: item.receiverThreadIds, prompt: item.prompt, model: item.model,
      reasoningEffort: item.reasoningEffort, agentsStates: item.agentsStates,
    } });
  });

  it("names MCP calls by server and tool like codex-acp", () => {
    const item = { type: "mcpToolCall", id: "docs", server: "context7", tool: "query-docs", arguments: { query: "MenuAnchor" }, status: "completed" };
    const { records } = projectDesktopConversation({ turns: [{ turnId: "one", status: "completed", params: { input: [] }, items: [item] }] });
    expect(records[0].update).toMatchObject({ title: "mcp.context7.query-docs", rawInput: { server: "context7", tool: "query-docs", arguments: { query: "MenuAnchor" } } });
  });
});
