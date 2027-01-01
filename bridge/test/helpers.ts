import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import * as acp from "@agentclientprotocol/sdk";
import { createWebSocketStream } from "@agentclientprotocol/sdk/experimental/ws-client";
import { ConfigSchema, type LoadedConfig } from "../src/config.js";
import type { AgentConfig } from "../src/config.js";
import { startBridge, type Bridge, type BridgeOptions } from "../src/bridge.js";
import { setLogSilent } from "../src/util/log.js";
import { SessionStore } from "../src/session/store.js";

setLogSilent(process.env.CODEAW_TEST_LOG !== "1");

const here = path.dirname(fileURLToPath(import.meta.url));
export const BRIDGE_DIR = path.resolve(here, "..");
export const FAKE_AGENT = path.join(here, "fake-agent.ts");

export interface TestBridgeOptions {
  steering?: boolean;
  /** The fake agent supports `session/fork` from a message, like codex-acp ≥ 1.8. */
  fork?: boolean;
  ntfy?: Record<string, unknown>;
  fetchImpl?: typeof fetch;
  home?: string;
  /** Keep the fake agent's own state but give the bridge a fresh data dir. */
  freshData?: boolean;
  port?: number;
  hosts?: string[];
  /** Keep the temp home after stop() (to restart a bridge on the same agent state). */
  keepHome?: boolean;
  webRoot?: string;
  desktopSync?: AgentConfig["desktopSync"];
  /** The fake agent rewrites a session and repeats a warning whenever it is opened, like real adapters. */
  touchOnOpen?: boolean;
  /** The fake agent reaches MCP servers over HTTP, like Claude Code and Codex. Default: stdio only. */
  mcpHttp?: boolean;
  /** `mcp` section of the bridge config. */
  mcp?: Record<string, unknown>;
  /** Extra fields of the fake agent's config entry. */
  agent?: Record<string, unknown>;
  /** The fake agent's id, default `fake`; an id with "claude" in it reads Claude Code's files. */
  agentId?: string;
  claudeProcessAlive?: (pid: number) => boolean;
  /** Stands in for ending the desktop app's process for a chat. */
  endClaudeProcess?: BridgeOptions["endClaudeProcess"];
  /** Checks for turns taken in another app; off by default, tests call `manager.follow()`. */
  followMs?: number;
  /** The fake agent re-reads its saved state on every load, so a test can add turns "elsewhere". */
  reloadOnLoad?: boolean;
  otherAgents?: string[];
  modelSettings?: boolean;
  /** `autoAccept` section of the bridge config. */
  autoAccept?: Record<string, unknown>;
  /** `companion` section of the bridge config. */
  companion?: Record<string, unknown>;
  runtime?: Record<string, unknown>;
  /** `memory` section of the bridge config. Native histories are off unless a test points `memoryHome` at its own folder. */
  memory?: Record<string, unknown>;
  memoryHome?: string;
  termuxCapabilities?: BridgeOptions["termuxCapabilities"];
}

export interface TestBridge {
  bridge: Bridge;
  home: string;
  url: string;
  http: string;
  loaded: LoadedConfig;
  tokenFor(name: string): string;
  stop(): Promise<void>;
}

export async function startTestBridge(opts: TestBridgeOptions = {}): Promise<TestBridge> {
  const home = opts.home ?? fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-test-"));
  const config = ConfigSchema.parse({
    workspaces: [home],
    runtime: opts.runtime,
    // Never read the histories of whoever runs the tests.
    memory: { native: !!opts.memoryHome, ...opts.memory },
    agents: Object.fromEntries([opts.agentId ?? "fake", ...(opts.otherAgents ?? [])].map((id) => {
      const primary = id === (opts.agentId ?? "fake");
      return [id, {
        name: primary ? "Fake" : id,
        command: process.execPath,
        args: ["--import", "tsx", FAKE_AGENT],
        cwd: BRIDGE_DIR,
        env: {
          FAKE_AGENT_STATE: path.join(home, primary ? "fake-state.json" : `${id}-state.json`),
          FAKE_AGENT_STEERING: opts.steering ? "1" : "0",
          FAKE_AGENT_FORK: opts.fork ? "1" : "0",
          FAKE_AGENT_TOUCH_ON_OPEN: opts.touchOnOpen ? "1" : "0",
          FAKE_AGENT_MCP: opts.mcpHttp ? "http" : "stdio",
          FAKE_AGENT_RELOAD: opts.reloadOnLoad ? "1" : "0",
          FAKE_AGENT_MODEL_SETTINGS: opts.modelSettings ? "1" : "0",
        },
        ...(opts.desktopSync !== undefined ? { desktopSync: opts.desktopSync } : {}),
        ...opts.agent,
      }];
    })),
    ...(opts.mcp ? { mcp: opts.mcp } : {}),
    ...(opts.autoAccept ? { autoAccept: opts.autoAccept } : {}),
    ...(opts.companion ? { companion: opts.companion } : {}),
    notifications: opts.ntfy ? { ntfy: opts.ntfy } : {},
  });
  const dataDir = path.join(home, opts.freshData ? `data-${Date.now()}` : "data");
  const loaded: LoadedConfig = { config, file: path.join(home, "config.yaml"), home, dataDir };
  const bridge = await startBridge(loaded, { hosts: opts.hosts ?? ["127.0.0.1"], port: opts.port ?? 0, fetchImpl: opts.fetchImpl, webRoot: opts.webRoot, claudeProcessAlive: opts.claudeProcessAlive, endClaudeProcess: opts.endClaudeProcess, followMs: opts.followMs ?? 0, termuxCapabilities: opts.termuxCapabilities,
    memory: { home: opts.memoryHome ?? home, env: {}, autoStart: false } });
  const tokens = new Map<string, string>();
  return {
    bridge,
    home,
    loaded,
    url: `ws://${opts.hosts?.[0] && opts.hosts[0] !== "0.0.0.0" ? opts.hosts[0] : "127.0.0.1"}:${bridge.port()}/acp`,
    http: `http://${opts.hosts?.[0] && opts.hosts[0] !== "0.0.0.0" ? opts.hosts[0] : "127.0.0.1"}:${bridge.port()}`,
    tokenFor(name: string) {
      let token = tokens.get(name);
      if (!token) {
        token = Buffer.from(name.padEnd(32, "x")).toString("hex").slice(0, 64);
        bridge.devices.addDeviceWithToken(name, token);
        tokens.set(name, token);
      }
      return token;
    },
    async stop() {
      await bridge.stop();
      // Temp homes we created ourselves are removed; a caller-provided home is left alone.
      if (!opts.home && !opts.keepHome) fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}

export interface Received {
  method: string;
  params: any;
}

/** ACP client over WebSocket that records everything it receives. */
export class TestClient {
  received: Received[] = [];
  /** Transport arrival order, before the ACP SDK dispatches independent handlers. */
  readonly wireReceived: Received[] = [];
  permissionAnswer?: (params: any, signal: AbortSignal) => Promise<any> | any;
  elicitationAnswer?: (params: any, signal: AbortSignal) => Promise<any> | any;
  permissionSignals: AbortSignal[] = [];
  /** Answer to `_codeaw/notify`: whether this device showed the notice. Unset = never answers. */
  noticeShown?: boolean = true;
  init: any;
  private conn!: acp.ClientConnection;

  static async connect(url: string, token: string): Promise<TestClient> {
    const c = new TestClient();
    const record = (method: string) => (ctx: { params: any }) => {
      c.received.push({ method, params: ctx.params });
      if (method === "_codeaw/terminal/event" && ctx.params.data?.includes("\x1b[6n")) {
        void c.request("_codeaw/terminal/write", { terminalId: ctx.params.terminalId, data: "\x1b[1;1R" });
      }
    };
    const any = (p: unknown) => p as any;
    const app = acp
      .client({ name: "test-client" })
      .onNotification("session/update", record("session/update"))
      .onNotification("_codeaw/event", any, record("_codeaw/event"))
      .onNotification("_codeaw/companion/pose", any, record("_codeaw/companion/pose"))
      .onNotification("_codeaw/companion/personaChanged", any, record("_codeaw/companion/personaChanged"))
      .onNotification("_codeaw/companion/play", any, record("_codeaw/companion/play"))
      .onNotification("_codeaw/replay", any, record("_codeaw/replay"))
      .onNotification("_codeaw/history/page", any, record("_codeaw/history/page"))
      .onNotification("_codeaw/inbox/changed", any, record("_codeaw/inbox/changed"))
      .onNotification("_codeaw/runs/child", any, record("_codeaw/runs/child"))
      .onNotification("_codeaw/activity", any, record("_codeaw/activity"))
      .onNotification("_codeaw/memory/changed", any, record("_codeaw/memory/changed"))
      .onNotification("_codeaw/auto_accept", any, record("_codeaw/auto_accept"))
      .onNotification("_codeaw/session/auto_accept", any, record("_codeaw/session/auto_accept"))
      .onRequest("_codeaw/notify", any, async (ctx) => {
        c.received.push({ method: "_codeaw/notify", params: ctx.params });
        if (c.noticeShown === undefined) return new Promise<never>(() => undefined);
        return { shown: c.noticeShown };
      })
      .onNotification("_codeaw/terminal/event", any, record("_codeaw/terminal/event"))
      .onRequest("session/request_permission", async (ctx) => {
        c.received.push({ method: "session/request_permission", params: ctx.params });
        c.permissionSignals.push(ctx.signal);
        if (!c.permissionAnswer) return new Promise<never>(() => undefined);
        return c.permissionAnswer(ctx.params, ctx.signal);
      })
      .onRequest("elicitation/create", async (ctx) => {
        c.received.push({ method: "elicitation/create", params: ctx.params });
        if (!c.elicitationAnswer) return new Promise<never>(() => undefined);
        return c.elicitationAnswer(ctx.params, ctx.signal);
      });
    const stream = createWebSocketStream(url, { WebSocket: WebSocket as any, headers: { Authorization: `Bearer ${token}` } });
    // Typed and custom ACP notifications may finish handler dispatch in different
    // orders. Retain wire order as well for replay/boundary assertions; never
    // infer the sequence of frames from asynchronous handler completion order.
    const readable = stream.readable.pipeThrough(new TransformStream<acp.AnyMessage, acp.AnyMessage>({
      transform(message, controller) {
        if ("method" in message) c.wireReceived.push({ method: message.method, params: message.params });
        controller.enqueue(message);
      },
    }));
    c.conn = app.connect({ readable, writable: stream.writable });
    c.init = await c.request("initialize", { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} });
    return c;
  }

  request<T = any>(method: string, params: unknown): Promise<T> {
    return this.conn.agent.request(method, params as never) as Promise<T>;
  }

  notify(method: string, params: unknown): Promise<void> {
    return this.conn.agent.notify(method, params as never);
  }

  close(): void {
    this.conn.close();
  }

  updates(sessionId: string): any[] {
    return this.received.filter((r) => r.method === "session/update" && r.params.sessionId === sessionId).map((r) => r.params);
  }

  events(sessionId: string, type?: string): any[] {
    return this.received
      .filter((r) => r.method === "_codeaw/event" && r.params.sessionId === sessionId && (!type || r.params.event.type === type))
      .map((r) => r.params);
  }

  /** session/update + _codeaw/event messages for one session, in arrival order. */
  log(sessionId: string): Received[] {
    return this.received.filter((r) => (r.method === "session/update" || r.method === "_codeaw/event") && r.params.sessionId === sessionId);
  }

  text(sessionId: string, kind = "agent_message_chunk"): string {
    return this.updates(sessionId)
      .filter((p) => p.update.sessionUpdate === kind && p.update.content.type === "text")
      .map((p) => p.update.content.text)
      .join("");
  }

  async waitFor(pred: () => boolean, timeoutMs = 8000): Promise<void> {
    const start = Date.now();
    while (!pred()) {
      if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
      await new Promise((r) => setTimeout(r, 20));
    }
  }
}

export async function newFakeSession(c: TestClient, cwd: string, extra: Record<string, unknown> = {}): Promise<any> {
  return c.request("session/new", { cwd, mcpServers: [], _meta: { codeaw: { agentId: "fake", ...extra } } });
}

export function promptText(sessionId: string, text: string, meta?: Record<string, unknown>) {
  return { sessionId, prompt: [{ type: "text", text }], ...(meta ? { _meta: { codeaw: meta } } : {}) };
}

/** The session's complete log as stored on disk, shaped like the notifications clients get. */
export function rawLog(tb: TestBridge, sessionId: string): Received[] {
  return new SessionStore(tb.loaded.dataDir).readEntries(sessionId).map((e) =>
    e.kind === "update"
      ? { method: "session/update", params: { sessionId, update: e.update, _meta: { codeaw: { seq: e.seq } } } }
      : { method: "_codeaw/event", params: { sessionId, event: e.event, _meta: { codeaw: { seq: e.seq } } } },
  );
}
