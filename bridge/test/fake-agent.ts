/**
 * Scriptable ACP agent used by the tests (and for UI work without spending tokens).
 * Behaviour is chosen by the first word of the prompt:
 *   echo <text>   stream <text> in three chunks
 *   tool          shell-like tool call with streamed terminal output
 *   edit          edit tool call with a diff, then a result that overwrites content (Kimi style)
 *   perm          tool call that asks for permission
 *   elicit        ask a form question (AskUserQuestion style)
 *   slow <n>      n chunks, 40 ms apart; honours cancel and steering
 *   ramble <n>    n small chunks as fast as possible, split anywhere, with a tool call in the middle
 *   mcp-slow <n> <tool> <json>  call a codeaw tool, then go on like slow <n>
 *   title <text>  session_info_update
 *   crash         exit the process mid-turn
 *   stderr <text> write a line to stderr
 *   image         report the image block it received
 *   history       list the user messages the agent remembers (to check forks)
 *   mcp <tool> <json>       call a tool of the MCP server named "codeaw" it was given, then say the result
 *   mcp-perm <tool> <json>  the same, after asking permission for the call like Claude Code does
 *   mcp-codex <tool> <json> the same, reporting the call and asking permission like codex-acp does
 * State is persisted in $FAKE_AGENT_STATE so list/load/resume work across restarts.
 */
import fs from "node:fs";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import readline from "node:readline";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";

interface StoredSession {
  cwd: string;
  title?: string;
  updatedAt: string;
  mode: string;
  model?: string;
  effort?: string;
  history: acp.SessionUpdate[];
  nativeHistory?: acp.SessionNotification[];
  /** The MCP servers each session setup request carried, for tests to inspect. */
  mcp?: { method: string; servers: unknown }[];
}

const stateFile = process.env.FAKE_AGENT_STATE;
const steering = process.env.FAKE_AGENT_STEERING === "1";
/** Advertise a fork-point capable `session/fork`, under a name the bridge recognises. */
const forking = process.env.FAKE_AGENT_FORK === "1";
/** Like the real adapters: opening a session rewrites its file and repeats configuration warnings. */
const touchOnOpen = process.env.FAKE_AGENT_TOUCH_ON_OPEN === "1";
/** Like Claude Code and Codex: MCP servers may be reached over HTTP. Without it, stdio only. */
const mcpHttp = process.env.FAKE_AGENT_MCP === "http";
/** Re-read the saved state on every load, so tests can add turns taken in another app. */
const reloadOnLoad = process.env.FAKE_AGENT_RELOAD === "1";
const CONFIG_WARNING = { sessionUpdate: "notice", severity: "warning", title: "`old_setting` is deprecated.", description: "Remove it from config." };
const sessions: Record<string, StoredSession> = stateFile && fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : {};
const live = new Map<string, { cancelled: boolean; steer: string[]; running: boolean }>();

function save(): void {
  if (stateFile) fs.writeFileSync(stateFile, JSON.stringify(sessions));
}

function opened(client: { notify(method: string, params: any): Promise<void> }, sessionId: string): void {
  if (!touchOnOpen) return;
  sessions[sessionId].updatedAt = new Date().toISOString();
  save();
  setTimeout(() => void client.notify("session/update", { sessionId, update: CONFIG_WARNING }), 0);
}

function configOptions(mode: string, session?: StoredSession): acp.SessionConfigOption[] {
  return [
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: mode,
      options: [
        { value: "ask", name: "Ask" },
        { value: "code", name: "Code" },
      ],
    } as acp.SessionConfigOption,
    ...(process.env.FAKE_AGENT_MODEL_SETTINGS === "1" ? [
      { id: "model", name: "Model", category: "model", type: "select", currentValue: session?.model ?? "fast",
        options: [{ value: "fast", name: "Fast" }, { value: "deep", name: "Deep" }] },
      { id: "reasoning_effort", name: "Effort", category: "thought_level", type: "select", currentValue: session?.effort ?? "low",
        options: [{ value: "low", name: "Low" }, ...(session?.model === "deep" ? [{ value: "high", name: "High" }] : [])] },
    ] as acp.SessionConfigOption[] : []),
  ];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function recordMcp(sessionId: string, method: string, servers: unknown): void {
  const s = sessions[sessionId];
  if (!s) return;
  (s.mcp ??= []).push({ method, servers: servers ?? null });
  save();
}

/** One MCP request to a server from `mcpServers`, over whichever transport the entry describes. */
async function mcpRequest(server: any, method: string, params: unknown): Promise<any> {
  const message = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  if (server.type === "http") {
    const response = await fetch(server.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...Object.fromEntries(server.headers.map((h: any) => [h.name, h.value])) },
      body: message,
    });
    return response.json();
  }
  const child = spawn(server.command, server.args, {
    env: { ...process.env, ...Object.fromEntries(server.env.map((e: any) => [e.name, e.value])) },
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  try {
    const lines = readline.createInterface({ input: child.stdout! });
    child.stdin!.write(message + "\n");
    for await (const line of lines) return JSON.parse(line);
    throw new Error("MCP server exited without answering");
  } finally {
    child.stdin!.end();
  }
}

/** Markdown with code, blank lines and emoji, 3 characters per chunk. */
const ramble = (n: number) => "## 標題 🎉\n\n- 項目 `code`\n\n```ts\nconst a = 1;\n```\n\n".repeat(Math.ceil(n * 3 / 40)).slice(0, n * 3);

const app = acp
  .agent({ name: "fake-agent" })
  .onRequest("initialize", () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: true, embeddedContext: true },
      ...(mcpHttp ? { mcpCapabilities: { http: true, sse: false } } : {}),
      sessionCapabilities: { list: {}, resume: {}, close: {}, delete: {}, ...(forking ? { fork: {} } : {}) },
    },
    agentInfo: forking ? { name: "@agentclientprotocol/codex-acp", version: "2.1.1" } : { name: "fake-agent", version: "1.0.0" },
    authMethods: [],
    ...(steering ? { _meta: { steering: { supported: true } } } : {}),
  }))
  .onRequest("session/new", (ctx) => {
    const id = "s" + crypto.randomBytes(4).toString("hex");
    sessions[id] = { cwd: ctx.params.cwd, updatedAt: new Date().toISOString(), mode: "ask", history: [] };
    save();
    recordMcp(id, "session/new", ctx.params.mcpServers);
    live.set(id, { cancelled: false, steer: [], running: false });
    setTimeout(() => {
      void ctx.client.notify("session/update", {
        sessionId: id,
        update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "hello", description: "say hi", input: null }] },
      });
    }, 0);
    return { sessionId: id, configOptions: configOptions("ask"), modes: { currentModeId: "ask", availableModes: [{ id: "ask", name: "Ask" }, { id: "code", name: "Code" }] } };
  })
  .onRequest("session/list", () => ({
    sessions: Object.entries(sessions).map(([sessionId, s]) => ({ sessionId, cwd: s.cwd, title: s.title ?? null, updatedAt: s.updatedAt })),
  }))
  .onRequest("session/load", async (ctx) => {
    // Like a transcript another app kept writing: the saved state may have moved on.
    if (reloadOnLoad && stateFile && fs.existsSync(stateFile)) Object.assign(sessions, JSON.parse(fs.readFileSync(stateFile, "utf8")));
    const s = sessions[ctx.params.sessionId];
    if (!s) throw acp.RequestError.invalidParams(undefined, "unknown session");
    recordMcp(ctx.params.sessionId, "session/load", ctx.params.mcpServers);
    live.set(ctx.params.sessionId, live.get(ctx.params.sessionId) ?? { cancelled: false, steer: [], running: false });
    if (s.nativeHistory) {
      for (const notification of s.nativeHistory) await ctx.client.notify("session/update", notification);
    } else {
      for (const update of s.history) await ctx.client.notify("session/update", { sessionId: ctx.params.sessionId, update });
    }
    opened(ctx.client, ctx.params.sessionId);
    return { configOptions: configOptions(s.mode, s) };
  })
  .onRequest("session/resume", (ctx) => {
    const s = sessions[ctx.params.sessionId];
    if (!s) throw acp.RequestError.invalidParams(undefined, "unknown session");
    recordMcp(ctx.params.sessionId, "session/resume", ctx.params.mcpServers);
    live.set(ctx.params.sessionId, live.get(ctx.params.sessionId) ?? { cancelled: false, steer: [], running: false });
    // Like Codex: resume resets the mode.
    s.mode = "ask";
    opened(ctx.client, ctx.params.sessionId);
    return { configOptions: configOptions(s.mode, s) };
  })
  .onRequest("session/fork", (ctx) => {
    const s = sessions[ctx.params.sessionId];
    if (!s) throw acp.RequestError.invalidParams(undefined, "unknown session");
    // Like codex-acp: keep the turn holding the fork point, drop everything after it.
    const point = (ctx.params._meta as any)?.jetbrains?.air?.fork?.messageId;
    let history = s.history;
    if (point !== undefined) {
      const at = history.findLastIndex((u: any) => u.messageId === point);
      if (at < 0) throw acp.RequestError.invalidParams(undefined, `Fork point message ${point} was not found`);
      const next = history.findIndex((u, i) => i > at && u.sessionUpdate === "user_message_chunk");
      history = history.slice(0, next < 0 ? history.length : next);
    }
    const id = "s" + crypto.randomBytes(4).toString("hex");
    // Like Claude: the fork has to be resumed before it can be prompted.
    sessions[id] = { cwd: ctx.params.cwd, title: s.title, updatedAt: new Date().toISOString(), mode: "ask", history: [...history] };
    save();
    recordMcp(id, "session/fork", ctx.params.mcpServers);
    return { sessionId: id };
  })
  .onRequest("session/close", (ctx) => {
    live.delete(ctx.params.sessionId);
    return {};
  })
  .onRequest("session/delete", (ctx) => {
    delete sessions[ctx.params.sessionId];
    save();
    return {};
  })
  .onRequest("session/set_config_option", (ctx) => {
    const s = sessions[ctx.params.sessionId];
    const value = String((ctx.params as any).value);
    if (process.env.FAKE_AGENT_MODEL_SETTINGS === "1" && ctx.params.configId === "model") {
      s.model = value;
      s.effort = "low";
    } else if (process.env.FAKE_AGENT_MODEL_SETTINGS === "1" && ctx.params.configId === "reasoning_effort") {
      s.effort = value;
    } else {
      s.mode = value;
    }
    save();
    return { configOptions: configOptions(s.mode, s) };
  })
  .onNotification("session/cancel", (ctx) => {
    const l = live.get(ctx.params.sessionId);
    if (l) l.cancelled = true;
  })
  .onRequest("_session/steering", (p: unknown) => p as { sessionId: string; prompt: acp.ContentBlock[] }, (ctx) => {
    const l = live.get(ctx.params.sessionId);
    if (!l?.running) return { outcome: "promptRequired", reason: "noRunningTurn" };
    l.steer.push(ctx.params.prompt.map((b: any) => b.text ?? "").join(""));
    return { outcome: "injected" };
  })
  .onRequest("session/prompt", async (ctx) => {
    const sessionId = ctx.params.sessionId;
    const s = sessions[sessionId];
    if (!s) throw acp.RequestError.invalidParams(undefined, "unknown session");
    const l = live.get(sessionId);
    if (!l) throw acp.RequestError.invalidRequest(undefined, "session not loaded");
    l.cancelled = false;
    l.running = true;
    const send = async (update: acp.SessionUpdate) => {
      s.history.push(update);
      await ctx.client.notify("session/update", { sessionId, update });
    };
    const say = (text: string, messageId = "a" + crypto.randomBytes(3).toString("hex")) =>
      send({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
    const text = ctx.params.prompt.map((b: any) => (b.type === "text" ? b.text : "")).join(" ").trim();
    s.history.push({ sessionUpdate: "user_message_chunk", content: { type: "text", text } });
    // Context the bridge adds after the user's words is remembered, but is not part of a command.
    const [cmd, ...rest] = text.replace(/\s*<codeaw-memory>[\s\S]*<\/codeaw-memory>/, "").split(/\s+/);
    const arg = rest.join(" ");
    try {
      switch (cmd) {
        case "quota-failure": throw acp.RequestError.internalError(undefined, "quota exceeded");
        case "native-subagents": {
          s.nativeHistory = [{ sessionId, update: s.history.at(-1)! }];
          const native = async (owner: string, update: any) => {
            const notification = { sessionId: owner, update };
            s.nativeHistory!.push(notification);
            await ctx.client.notify("session/update", notification);
          };
          const spawnChild = (parent: string, child: string) => native(parent, {
            sessionUpdate: "subagent_spawned", subagentSessionId: child,
            name: child, task: `Work on ${child}`, capabilities: {},
          });
          const child = `${sessionId}-child`, sibling = `${sessionId}-sibling`, nested = `${sessionId}-nested`;
          await spawnChild(sessionId, child);
          await spawnChild(sessionId, sibling);
          await spawnChild(child, nested);
          await native(sessionId, { sessionUpdate: "agent_message_chunk", messageId: "shared", content: { type: "text", text: "Main answer" } });
          for (const id of [child, sibling, nested]) {
            await native(id, { sessionUpdate: "agent_message_chunk", messageId: "shared", content: { type: "text", text: `Work by ${id}` } });
            await native(id, { sessionUpdate: "tool_call", toolCallId: "shared-tool", title: "Read file", kind: "read", status: "in_progress" });
          }
          // Child snapshots must not replace the root's settings or quota.
          await native(child, { sessionUpdate: "config_option_update", configOptions: [] });
          await native(child, { sessionUpdate: "usage_update", used: 999, size: 1000 });
          const permission = await ctx.client.request("session/request_permission", {
            sessionId: child, toolCall: { toolCallId: "shared-tool", title: "Read file" },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          });
          if (permission.outcome.outcome !== "selected") throw new Error("Child permission did not reach root");
          const answer = await ctx.client.request("elicitation/create", {
            sessionId: sibling, mode: "form", message: "Child question",
            requestedSchema: { type: "object", properties: { answer: { type: "string" } } },
          });
          if (answer.action !== "accept") throw new Error("Child question did not reach root");
          for (const id of [child, sibling, nested]) {
            await native(id, { sessionUpdate: "tool_call_update", toolCallId: "shared-tool", status: "completed" });
          }
          await native(child, { sessionUpdate: "subagent_state_update", subagentSessionId: nested, state: "cancelled" });
          await native(sessionId, { sessionUpdate: "subagent_state_update", subagentSessionId: child, state: "completed" });
          await native(sessionId, { sessionUpdate: "subagent_state_update", subagentSessionId: sibling, state: "failed" });
          break;
        }
        case "echo": {
          const id = "m" + crypto.randomBytes(3).toString("hex");
          const third = Math.ceil(arg.length / 3);
          for (let i = 0; i < 3; i++) await say(arg.slice(i * third, (i + 1) * third), id);
          break;
        }
        case "tool": {
          await send({ sessionUpdate: "tool_call", toolCallId: "t1", title: "npm test", kind: "execute", status: "pending", content: [{ type: "terminal", terminalId: "t1" }], _meta: { terminal_info: { terminal_id: "t1" } } } as any);
          await send({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress", _meta: { terminal_output: { terminal_id: "t1", data: "line1\n" } } } as any);
          await send({ sessionUpdate: "tool_call_update", toolCallId: "t1", _meta: { terminal_output: { terminal_id: "t1", data: "line2\n" } } } as any);
          await send({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: { exit_code: 0 }, _meta: { terminal_exit: { terminal_id: "t1", exit_code: 0, signal: null } } } as any);
          await say("done");
          break;
        }
        case "tools": {
          for (let i = 1; i <= Number(arg); i++) {
            // Let a session/cancel sent in reply to the last call arrive first.
            await new Promise((resolve) => setTimeout(resolve, 5));
            if (l.cancelled) return { stopReason: "cancelled" };
            await send({ sessionUpdate: "tool_call", toolCallId: `r${i}`, title: `Read ${i}`, kind: "read", status: "pending" });
            await send({ sessionUpdate: "tool_call_update", toolCallId: `r${i}`, status: "completed" });
          }
          await say("done");
          break;
        }
        case "edit": {
          await send({ sessionUpdate: "tool_call", toolCallId: "e1", title: "Edit a.ts", kind: "edit", status: "in_progress", content: [{ type: "diff", path: "/p/a.ts", oldText: "foo()", newText: "bar()" }], locations: [{ path: "/p/a.ts", line: 3 }] });
          await send({ sessionUpdate: "tool_call_update", toolCallId: "e1", status: "completed", content: [{ type: "content", content: { type: "text", text: "Edited 1 line" } }] });
          break;
        }
        case "subagents": {
          const childMeta = { claudeCode: { parentToolUseId: "delegate" } };
          await send({ sessionUpdate: "tool_call", toolCallId: "delegate", title: "Review the patch", kind: "other", status: "in_progress", rawInput: { description: "Review the patch", prompt: "Check correctness and tests", subagent_type: "Explore" }, _meta: { claudeCode: { toolName: "Agent" } } });
          // Explicit IDs are allowed to repeat in distinct subagent transcripts.
          await send({ sessionUpdate: "agent_message_chunk", messageId: "shared", content: { type: "text", text: "Main answer" } });
          await send({ sessionUpdate: "agent_message_chunk", messageId: "shared", content: { type: "text", text: "Child answer" }, _meta: childMeta });
          await send({ sessionUpdate: "tool_call", toolCallId: "child-read", title: "Read main.dart", kind: "read", status: "in_progress", _meta: childMeta });
          await send({ sessionUpdate: "tool_call_update", toolCallId: "child-read", status: "completed" });
          // Older adapters omit messageId: changing the owner must split the run.
          await send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Root only" } });
          await send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Child only" }, _meta: childMeta });
          await send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: " continued" }, _meta: childMeta });
          await send({ sessionUpdate: "tool_call_update", toolCallId: "delegate", status: "completed", rawOutput: "Review complete" });
          break;
        }
        case "perm":
        case "perm-edit":
        case "perm-switch":
        case "perm-always": {
          const kind = cmd === "perm-edit" ? "edit" : cmd === "perm-switch" ? "switch_mode" : "delete";
          const title = cmd === "perm-edit" ? "Edit notes.md" : cmd === "perm-switch" ? "Exit Plan Mode" : "rm -rf build";
          const options: acp.PermissionOption[] = cmd === "perm-always"
            ? [{ optionId: "always", name: "Allow Always", kind: "allow_always" }, { optionId: "reject", name: "Reject", kind: "reject_once" }]
            : [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }];
          const callId = "p_" + crypto.randomBytes(3).toString("hex");
          await send({ sessionUpdate: "tool_call", toolCallId: callId, title, kind, status: "pending" });
          const answer = await ctx.client.request("session/request_permission", {
            sessionId,
            toolCall: { toolCallId: callId, title, kind },
            options,
          });
          if (answer.outcome.outcome === "cancelled") return { stopReason: "cancelled" };
          const ok = answer.outcome.optionId === "allow" || answer.outcome.optionId === "always";
          await send({ sessionUpdate: "tool_call_update", toolCallId: callId, status: ok ? "completed" : "failed" });
          await say(ok ? (cmd === "perm" ? "allowed" : `allowed:${answer.outcome.optionId}`) : "rejected");
          break;
        }
        case "elicit": {
          const r: any = await ctx.client.request("elicitation/create", {
            mode: "form",
            sessionId,
            message: "Which framework?",
            requestedSchema: { type: "object", properties: { question_0: { type: "string", title: "Framework", oneOf: [{ const: "React", title: "React" }, { const: "Vue", title: "Vue" }] } } },
          } as any);
          await say(r.action === "accept" ? `answer=${r.content?.question_0}` : `action=${r.action}`);
          break;
        }
        case "slow": {
          const n = Number(arg) || 20;
          const id = "slow" + crypto.randomBytes(3).toString("hex");
          for (let i = 0; i < n; i++) {
            if (l.cancelled) return { stopReason: "cancelled" };
            while (l.steer.length) await say(`[steer:${l.steer.shift()}]`, "st" + i);
            await say(`${i} `, id);
            await sleep(40);
          }
          if (l.cancelled) return { stopReason: "cancelled" };
          break;
        }
        case "ramble": {
          const n = Number(arg), id = "ramble" + crypto.randomBytes(3).toString("hex");
          await say("I will look first.");
          await send({ sessionUpdate: "tool_call", toolCallId: id, title: "Read file", kind: "read", status: "pending" });
          await send({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed" });
          const full = ramble(n);
          for (let i = 0; i < n; i++) await say(full.slice(i * 3, i * 3 + 3), id);
          break;
        }
        case "mcp-slow": {
          const server = (s.mcp?.at(-1)?.servers as any[]).find((candidate) => candidate.name === "codeaw");
          const reply = await mcpRequest(server, "tools/call", { name: rest[1], arguments: JSON.parse(rest.slice(2).join(" ")) });
          await say(`tool: ${reply.result.content[0].text}\n`);
          for (let i = 0; i < Number(rest[0]); i++) {
            if (l.cancelled) return { stopReason: "cancelled" };
            while (l.steer.length) await say(`[steer:${l.steer.shift()}]`);
            await say(`${i} `, "work");
            await sleep(40);
          }
          break;
        }
        case "refuse": return { stopReason: "refusal" };
        case "title": {
          s.title = arg;
          await send({ sessionUpdate: "session_info_update", title: arg });
          await say("ok");
          break;
        }
        case "crash": {
          await say("about to crash");
          setTimeout(() => process.exit(3), 20);
          await sleep(1000);
          break;
        }
        case "stderr": {
          process.stderr.write(arg + "\n");
          break;
        }
        case "image": {
          const img: any = ctx.params.prompt.find((b: any) => b.type === "image");
          await say(img ? `got image ${img.mimeType} ${img.data.length}` : "no image");
          break;
        }
        case "mcp":
        case "mcp-perm":
        case "mcp-codex": {
          const [tool, ...json] = rest;
          const args = JSON.parse(json.join(" ") || "{}");
          const server = (s.mcp?.at(-1)?.servers as any[] | null)?.find((candidate) => candidate.name === "codeaw");
          if (!server) { await say("no codeaw server"); break; }
          const toolCallId = "mcp" + crypto.randomBytes(3).toString("hex");
          const toolName = `mcp__codeaw__${tool}`;
          // codex-acp reports an MCP call as a command with the server and tool in its input,
          // and asks for approval with nothing but the id of that call.
          const codex = cmd === "mcp-codex";
          await send(codex
            ? { sessionUpdate: "tool_call", toolCallId, title: `mcp.codeaw.${tool}`, kind: "execute", status: "pending", rawInput: { server: "codeaw", tool, arguments: args } }
            : { sessionUpdate: "tool_call", toolCallId, title: toolName, kind: "other", status: "pending", rawInput: args, _meta: { claudeCode: { toolName } } });
          if (cmd !== "mcp") {
            const answer = await ctx.client.request("session/request_permission", {
              sessionId,
              toolCall: codex ? { toolCallId, kind: "execute", status: "pending" } : { toolCallId, title: toolName, rawInput: args },
              ...(codex ? { _meta: { is_mcp_tool_approval: true } } : {}),
              options: [
                { optionId: "always", name: "Always allow", kind: "allow_always" },
                { optionId: "allow", name: "Allow", kind: "allow_once" },
                { optionId: "reject", name: "Reject", kind: "reject_once" },
              ],
            });
            if (answer.outcome.outcome !== "selected" || answer.outcome.optionId !== "allow") {
              await send({ sessionUpdate: "tool_call_update", toolCallId, status: "failed" });
              await say(`permission=${answer.outcome.outcome === "selected" ? answer.outcome.optionId : answer.outcome.outcome}`);
              break;
            }
          }
          const reply = await mcpRequest(server, "tools/call", { name: tool, arguments: args });
          const result = reply.result;
          await send({ sessionUpdate: "tool_call_update", toolCallId, status: result && !result.isError ? "completed" : "failed", rawOutput: result ?? reply.error });
          await say(result ? `${result.isError ? "tool-error" : "tool-ok"}: ${result.content[0].text}` : `rpc-error: ${reply.error.message}`);
          break;
        }
        case "history": {
          const users = s.history.slice(0, -1).filter((u) => u.sessionUpdate === "user_message_chunk").map((u: any) => u.content.text);
          await say(`remembers: ${users.join(" | ")}`);
          break;
        }
        default:
          await say(`unknown command: ${text}`);
      }
      return { stopReason: "end_turn" };
    } finally {
      l.running = false;
      s.updatedAt = new Date().toISOString();
      save();
    }
  });

app.connect(
  acp.ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>,
  ),
);
