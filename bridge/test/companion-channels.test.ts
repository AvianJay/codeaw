import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type WebSocket from "ws";
import { ChannelsSchema } from "../src/companion/channels/config.js";
import { DiscordAdapter } from "../src/companion/channels/discord.js";
import { IMessageAdapter } from "../src/companion/channels/imessage.js";
import { ChannelManager } from "../src/companion/channels/manager.js";
import { TelegramAdapter } from "../src/companion/channels/telegram.js";
import type { ChannelAdapter, InboundMessage } from "../src/companion/channels/types.js";
import { setLogSilent } from "../src/util/log.js";
import { startTestBridge, TestClient } from "./helpers.js";

const ok = (result: unknown) => Response.json({ ok: true, result });
const body = (init?: RequestInit) => JSON.parse(String(init?.body ?? "{}"));
const incoming: InboundMessage = { kind: "telegram", chatId: "42", senderId: "42", messageId: "1", text: "hello" };
const gatewayText = (text: string) => Response.json({ status: "completed", output: [{
  type: "message", role: "assistant", content: [{ type: "output_text", text }],
}] });
const companion = { apiKey: "fixture-key", baseUrl: "http://gateway.test", model: "test", briefing: { enabled: false }, checkins: { enabled: false } };

afterEach(() => vi.unstubAllGlobals());

describe("channel adapters", () => {
  it("retries the first unaccepted Telegram update and preserves the rest of the batch", async () => {
    const offsets: number[] = [];
    const rows = Array.from({ length: 66 }, (_, i) => ({ update_id: i + 1, message: {
      chat: { id: 42, type: "private" }, from: { id: 42 }, message_id: i + 1, text: "hello",
    } }));
    const fetchImpl: typeof fetch = async (_url, init) => {
      const { offset } = body(init);
      offsets.push(offset);
      return ok(rows.filter(row => row.update_id >= offset));
    };
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const receive = vi.fn(async (_message: InboundMessage) => { await blocked; return undefined; });
    const config = ChannelsSchema.parse({ telegram: { token: "42:fixture", allowedChatIds: ["42"] } });
    const adapter = new TelegramAdapter(config.telegram!, fetchImpl);
    const manager = new ChannelManager(receive, () => [adapter]);
    manager.start(config);
    try {
      await vi.waitFor(() => expect(adapter.status().state).toBe("retrying"));
      expect(offsets).toEqual([0]);
      release();
      await vi.waitFor(() => expect(offsets).toContain(67), { timeout: 4000 });
      expect(offsets.slice(0, 3)).toEqual([0, 65, 67]);
      expect(receive.mock.calls.map(([message]) => Number(message.messageId))).toEqual(rows.map(row => row.update_id));
    } finally { release(); manager.stop(); }
  });

  it("long-polls Telegram with an offset and ignores unauthorized chats, groups and bots", async () => {
    const calls: Array<{ route: string; data: any }> = [];
    const update = (seq: number, chat: number, is_bot = false, type = "private") => ({ update_id: seq, message: {
      chat: { id: chat, type }, from: { id: chat, is_bot }, message_id: seq, text: "hello",
    } });
    const mock: typeof fetch = async (url, init) => {
      const route = String(url).split("/").pop()!;
      const data = body(init);
      calls.push({ route, data });
      return ok(route === "getUpdates" ? data.offset ? [] : [update(1, 42), update(2, 43), update(3, 42, true), update(4, 42, false, "group")] : true);
    };
    const adapter = new TelegramAdapter({ token: "1:fixture", allowedChatIds: ["42"] }, mock);
    const receive = vi.fn();
    adapter.start(receive);
    try {
      await vi.waitFor(() => expect(calls).toContainEqual({ route: "getUpdates", data: { offset: 5, timeout: 25, allowed_updates: ["message"] } }));
      expect(receive).toHaveBeenCalledExactlyOnceWith(incoming);
      await expect(adapter.send({ chatId: "43", text: "denied" })).rejects.toThrow("not allowed");
      await adapter.send({ chatId: "42", text: "reply", replyTo: "1" });
      await adapter.react("42", "1", "👍");
      expect(calls).toContainEqual({ route: "sendMessage", data: { chat_id: "42", text: "reply", reply_parameters: { message_id: 1 } } });
      expect(calls).toContainEqual({ route: "setMessageReaction", data: { chat_id: "42", message_id: 1, reaction: [{ type: "emoji", emoji: "👍" }] } });
    } finally { adapter.stop(); }
    expect(adapter.status()).toMatchObject({ state: "stopped" });
  });

  it("filters Discord Gateway messages and disables mention pings on REST replies", async () => {
    class FakeSocket extends EventEmitter {
      readyState = 1;
      send = vi.fn();
      terminate() { this.emit("close", 1006); }
      event(event: object) { this.emit("message", JSON.stringify(event)); }
    }
    const socket = new FakeSocket();
    const request = vi.fn(async (_url, _init) => new Response(null, { status: 204 }));
    const adapter = new DiscordAdapter({ token: "fixture", allowedChannelIds: ["10"], allowedUserIds: ["20"] },
      request, () => socket as unknown as WebSocket);
    const receive = vi.fn();
    adapter.start(receive);
    try {
      socket.event({ op: 10, d: { heartbeat_interval: 10_000 } });
      expect(JSON.parse(socket.send.mock.calls[0][0])).toMatchObject({ op: 2, d: { intents: 37376 } });
      socket.event({ op: 0, t: "READY", d: { session_id: "discord-session" } });
      const message = (channel_id: string, id: string, bot = false) => socket.event({
        op: 0, t: "MESSAGE_CREATE", d: { id: "30", channel_id, content: "hi", author: { id, bot } },
      });
      message("10", "20", true);
      message("99", "20");
      message("10", "21");
      message("10", "20");
      expect(receive).toHaveBeenCalledExactlyOnceWith({ kind: "discord", chatId: "10", senderId: "20", messageId: "30", text: "hi" });
      await adapter.send({ chatId: "10", text: "@everyone", replyTo: "30" });
      await adapter.react("10", "30", "👍");
      expect(body(request.mock.calls[0][1])).toMatchObject({ content: "@everyone", allowed_mentions: { parse: [], replied_user: false } });
      expect(request.mock.calls[1][0]).toBe("https://discord.com/api/v10/channels/10/messages/30/reactions/%F0%9F%91%8D/@me");
      await expect(adapter.react("10", "../30", "👍")).rejects.toThrow("Invalid Discord message ID");
      expect(adapter.status()).toMatchObject({ state: "ready" });
    } finally { adapter.stop(); }
  });

  it("uses BlueBubbles for inbound and outbound iMessage on Windows and never routes sent messages", async () => {
    const allowed = "iMessage;-;+1234567";
    const calls: Array<{ route: string; data: any }> = [];
    const row = (guid: string, chat: string, isFromMe: boolean) => ({
      guid, isFromMe, dateCreated: Date.now(), handle: { address: "+1234567" }, chats: [{ guid: chat }], text: "hi",
    });
    const request: typeof fetch = async (url, init) => {
      const parsed = new URL(String(url));
      const route = parsed.pathname;
      calls.push({ route, data: body(init) });
      return Response.json({ status: 200, data: route.endsWith("query")
        ? [row("inbound", allowed, false), row("self", allowed, true), row("stranger", "iMessage;-;+1234568", false)] : {} });
    };
    const adapter = new IMessageAdapter({ mode: "bluebubbles", baseUrl: "https://blue.test", password: "fixture", allowedChatIds: [allowed] }, request, "win32");
    const receive = vi.fn();
    adapter.start(receive);
    try {
      await vi.waitFor(() => expect(receive).toHaveBeenCalledExactlyOnceWith({
        kind: "imessage", chatId: allowed, messageId: "inbound", senderId: "+1234567", text: "hi",
      }));
      await adapter.send({ chatId: allowed, text: "hi back" });
      await adapter.react?.(allowed, "inbound", "❤️");
      expect(calls.at(1)).toMatchObject({ route: "/api/v1/message/text", data: { chatGuid: allowed, message: "hi back" } });
      expect(calls.at(2)).toMatchObject({ route: "/api/v1/message/react", data: { selectedMessageGuid: "inbound", reaction: "love" } });
      expect(ChannelsSchema.safeParse({ imessage: { mode: "bluebubbles", baseUrl: "http://remote.test", password: "fixture" } }).success).toBe(false);
    } finally { adapter.stop(); }
  });

  it("passes native Messages content as AppleScript arguments without interpolation", async () => {
    const execute = vi.fn().mockReturnValue({ status: 0 });
    const config = { mode: "macos", allowedChatIds: ["+1234567"] } as const;
    const adapter = new IMessageAdapter({ ...config, allowedChatIds: [...config.allowedChatIds] }, fetch, "darwin", execute);
    const text = 'hello"; do shell script "not code\nsecond line';
    await adapter.send({ text, chatId: "+1234567" });
    const [program, args, options] = execute.mock.calls[0];
    expect(program).toBe("/usr/bin/osascript");
    expect(args.slice(-3)).toEqual(["--", "+1234567", text]);
    expect(args[1]).not.toContain(text);
    expect(options.shell).toBe(false);
    await expect(adapter.send({ text, chatId: "-not-approved" })).rejects.toThrow("not allowed");
    const windows = new IMessageAdapter({ ...config, allowedChatIds: [...config.allowedChatIds] }, fetch, "win32", execute);
    await expect(windows.send({ text, chatId: "+1234567" })).rejects.toThrow("only available on macOS");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("retries rejected BlueBubbles messages without skipping the rest of the page", async () => {
    const allowed = "iMessage;-;+1234567";
    const start = Date.now();
    const rows = ["first", "retry", "next"].map((guid, i) => ({
      guid, isFromMe: false, dateCreated: start + i, handle: { address: "+1234567" },
      chats: [{ guid: allowed }], text: "hello",
    }));
    const offsets: number[] = [];
    const request: typeof fetch = async (_url, init) => {
      const { after } = body(init);
      offsets.push(after);
      return Response.json({ status: 200, data: rows.filter(row => row.dateCreated > after) });
    };
    const adapter = new IMessageAdapter({ mode: "bluebubbles", baseUrl: "https://blue.test", password: "fixture", allowedChatIds: [allowed] }, request);
    const attempted: string[] = [];
    adapter.start(message => {
      attempted.push(message.messageId);
      if (message.messageId === "retry" && offsets.length === 1) return false;
    });
    try {
      await vi.waitFor(() => expect(attempted).toEqual(["first", "retry"]));
      await vi.waitFor(() => expect(attempted).toEqual(["first", "retry", "retry", "next"]), { timeout: 3000 });
      expect(offsets[1]).toBe(start - 1);
    } finally { adapter.stop(); }
  });
});

describe("channel routing", () => {
  it("logs reply and send failures without logging their payloads or stalling the thread", async () => {
    let receive!: (message: InboundMessage) => void;
    const adapter: ChannelAdapter = {
      kind: "telegram", start: handler => { receive = handler; }, stop: vi.fn(),
      send: vi.fn<ChannelAdapter["send"]>().mockRejectedValueOnce(new Error("private transport detail")).mockResolvedValue(undefined),
      status: () => ({ kind: "telegram", state: "ready", inbound: true, reactions: false }),
    };
    const reply = vi.fn<ConstructorParameters<typeof ChannelManager>[0]>().mockRejectedValueOnce(new Error("private reply detail")).mockResolvedValue("hello");
    const manager = new ChannelManager(reply, () => [adapter]);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    setLogSilent(false);
    try {
      manager.start({});
      for (const messageId of ["1", "2", "3"]) receive({ ...incoming, messageId });
      await vi.waitFor(() => expect(adapter.send).toHaveBeenCalledTimes(2));
      const output = stderr.mock.calls.map(([line]) => String(line)).join("");
      expect(output).toContain("Channel telegram reply failed");
      expect(output).toContain("Channel telegram send failed");
      expect(output).not.toContain("private");
    } finally {
      manager.stop();
      setLogSilent(process.env.CODEAW_TEST_LOG !== "1");
      stderr.mockRestore();
    }
  });

  it("starts channels only with credentials and a live manager, and stops when unconfigured", async () => {
    const poll = vi.fn(async () => ok([]));
    vi.stubGlobal("fetch", poll);
    const bridge = await startTestBridge({ companion: { ...companion, apiKey: undefined,
      channels: { telegram: { token: "42:fixture", allowedChatIds: ["42"] } },
    } });
    try {
      fs.writeFileSync(bridge.loaded.file, JSON.stringify(bridge.loaded.config));
      const service = bridge.bridge.companion;
      expect(service.channels.statuses()).toEqual([]);
      expect(poll).not.toHaveBeenCalled();
      service.configure({ apiKey: "fixture-key" });
      await vi.waitFor(() => expect(service.channels.statuses()).toMatchObject([{ kind: "telegram", state: "ready" }]));
      service.configure({ paused: true });
      expect(service.channels.statuses()).toEqual([]);
      service.configure({ paused: false });
      expect(service.channels.statuses()).toMatchObject([{ kind: "telegram" }]);
      const manager = service.manager;
      service.manager = undefined;
      try {
        service.start();
        expect(service.channels.statuses()).toEqual([]);
      } finally { service.manager = manager; }
      service.start();
      service.configure({ apiKey: null });
      expect(service.channels.statuses()).toEqual([]);
    } finally { await bridge.stop(); }
  });

  it("routes one deduplicated response back to its originating destination and stops queued dispatch", async () => {
    let receive!: (message: InboundMessage) => void;
    const adapter: ChannelAdapter = {
      kind: "telegram", start: handler => { receive = handler; }, stop: vi.fn(), send: vi.fn(async () => {}),
      status: () => ({ kind: "telegram", state: "ready", inbound: true, reactions: false }),
    };
    const reply = vi.fn(async () => "assistant reply");
    const manager = new ChannelManager(reply, () => [adapter]);
    manager.start({});
    receive(incoming);
    receive(incoming);
    await vi.waitFor(() => expect(adapter.send).toHaveBeenCalledExactlyOnceWith({ chatId: "42", text: "assistant reply", replyTo: "1" }));
    expect(reply).toHaveBeenCalledExactlyOnceWith(incoming);
    await expect(manager.react("telegram", "42", "1", "👍")).rejects.toThrow("not support");
    receive({ ...incoming, messageId: "2" });
    manager.stop();
    await Promise.resolve();
    expect(adapter.send).toHaveBeenCalledTimes(1);
  });

  it("sends an actual bridge-session reply back to a mocked Telegram gateway without exposing private memory or credentials", async () => {
    const poll = vi.fn(async (url, init) => {
      if (String(url).endsWith("/sendMessage")) return ok(true);
      const input = body(init);
      return ok(input.offset ? [] : [42, 42, 43].map((id, i) => ({ update_id: i + 1, message: {
        chat: { id, type: "private" }, from: { id }, message_id: i + 1, text: `hello from Telegram ${i + 1}`,
      } })));
    });
    vi.stubGlobal("fetch", poll);
    const provider = vi.fn(async (url, init) => String(url).endsWith("/models") ? Response.json({ data: [] }) :
      new Response(`event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed", response: { status: "completed", output: [
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "bridge reply" }] },
        ] },
      })}\n\n`, { headers: { "content-type": "text/event-stream" } }));
    const bridge = await startTestBridge({ fetchImpl: provider, companion: { ...companion,
      channels: { telegram: { token: "42:fixture-channel-token", allowedChatIds: ["42", "43"] } },
    } });
    try {
      const replies = () => poll.mock.calls.filter(([url]) => String(url).endsWith("/sendMessage"));
      await vi.waitFor(() => expect(replies()).toHaveLength(3), { timeout: 5000 });
      const thread42 = replies().filter(([, init]) => body(init).chat_id === "42");
      expect(thread42.map(([, init]) => body(init).reply_parameters.message_id)).toEqual([1, 2]);
      const sent = thread42[0];
      expect(body(sent[1])).toMatchObject({ chat_id: "42", text: "bridge reply", reply_parameters: { message_id: 1 } });
      const models = provider.mock.calls.filter(([url]) => String(url).endsWith("/responses")).map(([, init]) => body(init));
      const model = models.find(request => JSON.stringify(request.input.at(-1)).includes("hello from Telegram 2"));
      expect(model).toBeDefined();
      expect(model.tools).toBeUndefined();
      expect(JSON.stringify(model.input)).toContain("[telegram from 42]");
      expect(JSON.stringify(model.input)).toContain("hello from Telegram 1");
      expect(JSON.stringify(model.input)).not.toContain("hello from Telegram 3");
      expect(model.instructions).not.toContain("Core profile");
      const info = bridge.bridge.companion.info();
      expect(info.channels).toMatchObject([{ kind: "telegram", inbound: true }]);
      expect(JSON.stringify(info)).not.toContain("fixture-channel-token");
      const mappings = JSON.parse(fs.readFileSync(`${bridge.bridge.companion.root}/channel-sessions.json`, "utf8"));
      expect(new Set(Object.values(mappings)).size).toBe(2);
    } finally { await bridge.stop(); }
  });
});

describe("companion steering", () => {
  it("injects a steering message after a tool round and removes a pending steering or queued message", async () => {
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const turns: any[] = [];
    const bridge = await startTestBridge({ companion, fetchImpl: async (url, init) => {
      if (String(url).endsWith("/models")) return Response.json({ data: [] });
      turns.push(body(init));
      if (turns.length !== 1) return gatewayText("done");
      await blocked;
      return Response.json({ status: "completed", output: [{ type: "function_call", name: "now", call_id: "clock", arguments: "{}" }] });
    } });
    try {
      const client = await TestClient.connect(bridge.url, bridge.tokenFor("phone"));
      try {
        const { sessionId } = await client.request("_codeaw/companion/home", {});
        await client.request("session/load", { sessionId, cwd: "", mcpServers: [] });
        const send = (text: string, clientPromptId: string = randomUUID(), delivery = "auto") =>
          client.request("session/prompt", { sessionId, prompt: [{ type: "text", text }], _meta: { codeaw: { clientPromptId, delivery } } });
        const first = send("start");
        await vi.waitFor(() => expect(turns).toHaveLength(1));
        const steerId = randomUUID();
        const steer = send("new direction", steerId);
        const queued = send("keep this queued", randomUUID(), "queue");
        const removed = [randomUUID(), randomUUID()];
        const cancelled = [send("discard steering", removed[0]), send("discard queue", removed[1], "queue")];
        await client.waitFor(() => removed.every(id => client.received.some(row => JSON.stringify(row).includes(id))));
        const steerUpdates = () => client.updates(sessionId).filter(row => row.update?._meta?.codeaw?.promptId === steerId)
          .map(row => row.update._meta.codeaw);
        expect(steerUpdates()).toEqual([expect.objectContaining({ queued: true, steered: false })]);
        for (const promptId of removed) {
          expect(await client.request("_codeaw/session/remove_prompt", { sessionId, promptId })).toEqual({ removed: true });
        }
        release();
        expect(await Promise.all(cancelled)).toMatchObject([{ stopReason: "cancelled" }, { stopReason: "cancelled" }]);
        await Promise.all([first, steer, queued]);
        expect(steerUpdates().at(-1)).toMatchObject({ queued: false, steered: true });
        expect(turns).toHaveLength(3);
        expect(turns[1].input.at(-2)).toMatchObject({ type: "function_call_output", call_id: "clock" });
        expect(turns[1].input.at(-1)).toMatchObject({ role: "user", content: "new direction" });
        expect(JSON.stringify(turns[2].input)).toContain("keep this queued");
        expect(turns[2].tools).toContainEqual(expect.objectContaining({ name: "board_ticket" }));
        expect(JSON.stringify(turns)).not.toContain("discard");
      } finally { release(); client.close(); }
    } finally { await bridge.stop(); }
  });

  it("queues steering as a separate prompt when joining the active turn would exceed context", async () => {
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const turns: any[] = [];
    const bridge = await startTestBridge({ companion: { ...companion, contextWindowTokens: 32768 }, fetchImpl: async (url, init) => {
      if (String(url).endsWith("/models")) return Response.json({ data: [] });
      turns.push(body(init));
      if (turns.length !== 1) return gatewayText("follow-up complete");
      await blocked;
      return gatewayText("long result ".repeat(4500));
    } });
    try {
      const client = await TestClient.connect(bridge.url, bridge.tokenFor("phone"));
      try {
        const { sessionId } = await client.request("_codeaw/companion/home", {});
        await client.request("session/load", { sessionId, cwd: "", mcpServers: [] });
        const send = (text: string, clientPromptId = randomUUID()) =>
          client.request("session/prompt", { sessionId, prompt: [{ type: "text", text }], _meta: { codeaw: { clientPromptId } } });
        const first = send("first turn");
        await vi.waitFor(() => expect(turns).toHaveLength(1));
        const id = randomUUID();
        const steering = send("separate follow-up", id);
        const updates = () => client.updates(sessionId).filter(row => row.update?._meta?.codeaw?.promptId === id);
        await client.waitFor(() => updates().length > 0);
        release();
        expect(await Promise.all([first, steering])).toMatchObject([{ stopReason: "end_turn" }, { stopReason: "end_turn" }]);
        expect(turns).toHaveLength(2);
        expect(turns[1].input).toEqual([{ type: "message", role: "user", content: [{ type: "input_text", text: "separate follow-up" }] }]);
        expect(updates().every(row => !row.update._meta.codeaw.steered)).toBe(true);
      } finally { release(); client.close(); }
    } finally { await bridge.stop(); }
  });

  it("finishes answering with tool results before running deferred steering", async () => {
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const fetched = vi.fn(async () => { await blocked; return new Response("fixture contents"); });
    const turns: any[] = [];
    const bridge = await startTestBridge({ companion: { ...companion, contextWindowTokens: 32768 }, fetchImpl: async (url, init) => {
      if (String(url).endsWith("/models")) return Response.json({ data: [] });
      if (String(url) === "https://fixture.test/sample") return fetched();
      turns.push(body(init));
      if (turns.length === 1) return Response.json({ status: "completed", output: [{
        type: "function_call", name: "fetch_url", call_id: "fixture_fetch", arguments: '{"url":"https://fixture.test/sample"}',
      }] });
      return gatewayText(turns.length === 2 ? "original answer" : "follow-up answer");
    } });
    try {
      const client = await TestClient.connect(bridge.url, bridge.tokenFor("phone"));
      client.permissionAnswer = () => ({ outcome: { outcome: "selected", optionId: "allow_once" } });
      try {
        const { sessionId } = await client.request("_codeaw/companion/home", {});
        await client.request("session/load", { sessionId, cwd: "", mcpServers: [] });
        const send = (text: string, clientPromptId = randomUUID()) =>
          client.request("session/prompt", { sessionId, prompt: [{ type: "text", text }], _meta: { codeaw: { clientPromptId } } });
        const first = send("original ".concat("茶".repeat(5000)));
        await vi.waitFor(() => expect(fetched).toHaveBeenCalledTimes(1));
        const id = randomUUID();
        const followUp = "follow-up ".concat("茶".repeat(7000));
        const steering = send(followUp, id);
        await client.waitFor(() => client.updates(sessionId).some(row => row.update?._meta?.codeaw?.promptId === id && row.update._meta.codeaw.queued));
        release();
        expect(await Promise.all([first, steering])).toMatchObject([{ stopReason: "end_turn" }, { stopReason: "end_turn" }]);
        expect(turns).toHaveLength(3);
        expect(turns[1].input.at(-1)).toMatchObject({ type: "function_call_output", call_id: "fixture_fetch", output: expect.stringContaining("fixture contents") });
        expect(turns[2].input.at(-1)).toMatchObject({ role: "user", content: [{ type: "input_text", text: followUp }] });
        expect(client.text(sessionId)).toBe("original answerfollow-up answer");
      } finally { release(); client.close(); }
    } finally { await bridge.stop(); }
  });
});
