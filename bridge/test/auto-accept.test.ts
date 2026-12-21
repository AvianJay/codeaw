import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import type * as acp from "@agentclientprotocol/sdk";
import { loadConfig } from "../src/config.js";
import { desktopSettings, saveDesktopSettings } from "../src/desktop/settings.js";
import {
  AutoAcceptStore,
  autoAcceptOption,
  baseAutoAcceptFromConfig,
  type AutoAcceptMode,
} from "../src/session/auto-accept.js";
import { newFakeSession, promptText, startTestBridge, TestClient, type TestBridge } from "./helpers.js";

const bridges: TestBridge[] = [];
const clients: TestClient[] = [];
const dirs: string[] = [];

async function connect(tb: TestBridge, name = "phone"): Promise<TestClient> {
  const c = await TestClient.connect(tb.url, tb.tokenFor(name));
  clients.push(c);
  return c;
}

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const tb of bridges.splice(0)) await tb.stop();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tempDir(prefix = "codeaw-auto-accept-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function permReq(
  toolCall: Partial<acp.ToolCallUpdate> & { toolCallId?: string },
  options: acp.PermissionOption[] = [
    { optionId: "once", name: "Allow once", kind: "allow_once" },
    { optionId: "always", name: "Allow always", kind: "allow_always" },
    { optionId: "reject", name: "Reject", kind: "reject_once" },
  ],
  meta?: Record<string, unknown>,
): acp.RequestPermissionRequest {
  return {
    sessionId: "s1",
    toolCall: { toolCallId: "tc1", ...toolCall },
    options,
    ...(meta ? { _meta: meta } : {}),
  };
}

describe("autoAcceptOption policy evaluation", () => {
  it("never accepts in off mode and prefers allow_once over allow_always", () => {
    const req = permReq({ kind: "edit", title: "Edit a.ts" });
    expect(autoAcceptOption("off", req)).toBeUndefined();
    expect(autoAcceptOption("edits", req)?.optionId).toBe("once");
    const alwaysOnly = permReq(
      { kind: "edit", title: "Edit a.ts" },
      [{ optionId: "always", name: "Always", kind: "allow_always" }],
    );
    expect(autoAcceptOption("edits", alwaysOnly)?.optionId).toBe("always");
    const rejectOnly = permReq(
      { kind: "edit", title: "Edit a.ts" },
      [{ optionId: "no", name: "Reject", kind: "reject_once" }],
    );
    expect(autoAcceptOption("all", rejectOnly)).toBeUndefined();
  });

  it("distinguishes edits, tools and all across tool kinds, commands, MCP and mode switches", () => {
    const edit = permReq({ kind: "edit", title: "Edit notes.md" });
    const shell = permReq({ kind: "execute", title: "npm test", rawInput: { command: "npm test" } });
    const disguisedShell = permReq({ kind: "edit", title: "bash", rawInput: { command: "rm -rf /" } });
    const del = permReq({ kind: "delete", title: "Delete file" });
    const mcp = permReq(
      { kind: "read", title: "mcp__github__list_issues", rawInput: { server: "github", tool: "list_issues" } },
      undefined,
      { is_mcp_tool_approval: true },
    );
    const modeSwitch = permReq({ kind: "switch_mode", title: "Exit plan mode" });
    const claudePlanExit = permReq({
      kind: "other",
      title: "ExitPlanMode",
      _meta: { claudeCode: { toolName: "ExitPlanMode" } },
    });

    const cases: Array<[string, acp.RequestPermissionRequest, Record<AutoAcceptMode, boolean>]> = [
      ["edit", edit, { off: false, edits: true, tools: true, all: true }],
      ["shell", shell, { off: false, edits: false, tools: true, all: true }],
      ["disguised shell", disguisedShell, { off: false, edits: false, tools: true, all: true }],
      ["delete", del, { off: false, edits: false, tools: true, all: true }],
      ["mcp", mcp, { off: false, edits: false, tools: true, all: true }],
      ["switch_mode", modeSwitch, { off: false, edits: false, tools: false, all: true }],
      ["ExitPlanMode", claudePlanExit, { off: false, edits: false, tools: false, all: true }],
    ];
    for (const [, req, expected] of cases) {
      for (const mode of ["off", "edits", "tools", "all"] as const) {
        expect(Boolean(autoAcceptOption(mode, req))).toBe(expected[mode]);
      }
    }
  });

  it("uses reported tool call metadata when permission request omits kind or rawInput", () => {
    const req = permReq({ title: "Approve" });
    const reportedEdit = { sessionUpdate: "tool_call", toolCallId: "tc1", title: "Write file", kind: "edit" } as acp.ToolCall;
    const reportedShell = { sessionUpdate: "tool_call", toolCallId: "tc1", title: "Run", kind: "edit", rawInput: { command: "echo hi" } } as acp.ToolCall;
    const reportedSwitch = { sessionUpdate: "tool_call", toolCallId: "tc1", title: "Plan", kind: "switch_mode" } as acp.ToolCall;
    expect(autoAcceptOption("edits", req, reportedEdit)?.optionId).toBe("once");
    expect(autoAcceptOption("edits", req, reportedShell)).toBeUndefined();
    expect(autoAcceptOption("tools", req, reportedSwitch)).toBeUndefined();
    expect(autoAcceptOption("all", req, reportedSwitch)?.optionId).toBe("once");
  });
});

describe("AutoAcceptStore persistence & config precedence", () => {
  it("persists runtime overrides across restarts while respecting newer config.yaml edits", () => {
    const dataDir = tempDir();
    const base1 = baseAutoAcceptFromConfig({ autoAccept: { default: "off", agents: { claude: "edits" } }, agents: { codex: { autoAccept: "tools" } } });
    expect(base1).toEqual({ default: "off", agents: { claude: "edits", codex: "tools" } });

    const s1 = new AutoAcceptStore(dataDir, base1);
    expect(s1.setDefault("all")).toEqual({ default: "all", agents: { claude: "edits", codex: "tools" } });
    expect(s1.setAgent("claude", null)).toEqual({ default: "all", agents: { codex: "tools" } });
    expect(s1.setAgent("codex", "off")).toEqual({ default: "all", agents: { codex: "off" } });

    // Restart with unchanged config.yaml -> runtime overrides persist.
    const s2 = new AutoAcceptStore(dataDir, base1);
    expect(s2.getState()).toEqual({ default: "all", agents: { codex: "off" } });
    expect(s2.defaultFor("claude")).toBe("all");
    expect(s2.defaultFor("codex")).toBe("off");

    // Restart after manual config.yaml change to default and claude -> newer config wins for changed keys.
    const base2 = baseAutoAcceptFromConfig({ autoAccept: { default: "edits", agents: { claude: "tools" } }, agents: { codex: { autoAccept: "tools" } } });
    const s3 = new AutoAcceptStore(dataDir, base2);
    expect(s3.getState()).toEqual({ default: "edits", agents: { claude: "tools", codex: "off" } });
  });

  it("round-trips autoAcceptDefault through Desktop Settings and clears stale runtime override", () => {
    const home = tempDir();
    const file = path.join(home, "config.yaml");
    fs.writeFileSync(file, "# keep comment\n" + YAML.stringify({
      listen: { hosts: ["127.0.0.1"], port: 0 },
      workspaces: [home],
      agents: { fake: { name: "Fake", command: "unused", enabled: true } },
    }));
    const loaded = loadConfig(file);
    const runtimeStore = new AutoAcceptStore(loaded.dataDir, baseAutoAcceptFromConfig(loaded.config));
    runtimeStore.setDefault("all");
    expect(desktopSettings(loaded).autoAcceptDefault).toBe("all");

    // Save "off" via Desktop Settings (same as config.yaml's previous base) -> must clear runtime override too.
    const saved = saveDesktopSettings(file, {
      port: 0, workspaces: [home], idleSessionCloseMinutes: 30, idleAgentStopMinutes: 60,
      agents: { fake: true }, autoAcceptDefault: "off",
    });
    expect(saved.loaded.config.autoAccept.default).toBe("off");
    expect(desktopSettings(saved.loaded).autoAcceptDefault).toBe("off");
    expect(fs.readFileSync(file, "utf8")).toContain("# keep comment");

    // Restore rolls back both config.yaml and auto-accept.json.
    saved.restore();
    expect(desktopSettings(loadConfig(file)).autoAcceptDefault).toBe("all");
  });
});

describe("bridge-side auto-accept end-to-end", () => {
  it("auto-accepts according to per-chat mode, records durable events, and works with zero clients and no ntfy push", async () => {
    const pushed: any[] = [];
    const fetchImpl: typeof fetch = (async (_url, init) => {
      pushed.push(init?.body?.toString() ?? "");
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const tb = await startTestBridge({ ntfy: { topic: "t", delaySeconds: 0, onPermission: true, onTurnEnd: false }, fetchImpl });
    bridges.push(tb);
    const a = await connect(tb, "A");
    const b = await connect(tb, "B");
    expect(a.init._meta.codeaw.autoAccept).toEqual({ default: "off", agents: {} });

    const s = await newFakeSession(a, tb.home);
    expect(s._meta.codeaw.autoAccept).toBeNull();
    expect(s._meta.codeaw.effectiveAutoAccept).toBe("off");
    await b.request("session/load", { sessionId: s.sessionId, cwd: tb.home, mcpServers: [] });

    // Set per-chat autoAccept to `edits` -> broadcasts to attached client B.
    const setRes = await a.request("_codeaw/session/auto_accept", { sessionId: s.sessionId, mode: "edits" });
    expect(setRes).toEqual({ sessionId: s.sessionId, mode: "edits", effective: "edits" });
    await b.waitFor(() => b.received.some((m) => m.method === "_codeaw/session/auto_accept" && m.params.mode === "edits"));

    // Edit permission auto-accepted without asking either client.
    const rEdit = await a.request("session/prompt", promptText(s.sessionId, "perm-edit"));
    expect(rEdit.stopReason).toBe("end_turn");
    expect(a.text(s.sessionId)).toContain("allowed:allow");
    expect(a.received.filter((m) => m.method === "session/request_permission")).toEqual([]);
    expect(b.received.filter((m) => m.method === "session/request_permission")).toEqual([]);
    const resolvedEdit = a.events(s.sessionId, "permission_resolved").at(-1).event;
    expect(resolvedEdit.by).toBe("Bridge 自動接受");
    expect(resolvedEdit.outcome).toEqual({ outcome: "selected", optionId: "allow" });

    // Switch-mode permission is NOT auto-accepted under `edits` or `tools`, only `all`.
    await a.request("_codeaw/session/auto_accept", { sessionId: s.sessionId, mode: "tools" });
    const pendingSwitch = a.request("session/prompt", promptText(s.sessionId, "perm-switch"));
    await a.waitFor(() => a.received.some((m) => m.method === "session/request_permission"));
    // Upgrading per-chat mode to `all` immediately settles the open request and withdraws it from clients!
    await a.request("_codeaw/session/auto_accept", { sessionId: s.sessionId, mode: "all" });
    const rSwitch = await pendingSwitch;
    expect(rSwitch.stopReason).toBe("end_turn");
    expect(a.permissionSignals.at(-1)?.aborted).toBe(true);
    expect(a.events(s.sessionId, "permission_resolved").at(-1).event.by).toBe("Bridge 自動接受");

    // Fallback to `allow_always` when agent offers no `allow_once`.
    const rAlways = await a.request("session/prompt", promptText(s.sessionId, "perm-always"));
    expect(rAlways.stopReason).toBe("end_turn");
    expect(a.text(s.sessionId)).toContain("allowed:always");

    // Elicitation questions are NEVER auto-accepted even in `all` mode.
    a.elicitationAnswer = async () => ({ action: "accept", content: { question_0: "React" } });
    const rElicit = await a.request("session/prompt", promptText(s.sessionId, "elicit"));
    expect(rElicit.stopReason).toBe("end_turn");
    expect(a.text(s.sessionId)).toContain("answer=React");
    expect(a.received.some((m) => m.method === "elicitation/create")).toBe(true);

    // Works with ZERO connected clients (phone offline) and triggers no permission ntfy push!
    // Queue `perm` behind a brief `slow` turn, disconnect all clients before `perm` starts,
    // and verify the bridge auto-accepts it on its own with nobody connected.
    const slowTurn = a.request("session/prompt", promptText(s.sessionId, "slow 4"));
    await a.waitFor(() => a.events(s.sessionId, "state").at(-1)?.event.state === "running");
    const offlineTurn = a.request("session/prompt", promptText(s.sessionId, "perm", { delivery: "queue" }));
    await a.waitFor(() => a.events(s.sessionId, "state").at(-1)?.event.queued === 1);
    a.close();
    b.close();
    await Promise.all([slowTurn.catch(() => undefined), offlineTurn.catch(() => undefined)]);
    // Reconnect a fresh client and verify the offline `perm` turn ran and was auto-accepted by the bridge.
    const c = await connect(tb, "C");
    await c.request("session/load", { sessionId: s.sessionId, cwd: tb.home, mcpServers: [] });
    await c.waitFor(() => c.events(s.sessionId, "permission_resolved").filter((e) => e.event.by === "Bridge 自動接受").length >= 4);
    expect(pushed).toEqual([]);
  });

  it("supports global/per-agent defaults, per-chat off override, persistence across restart and fork inheritance", async () => {
    const home = tempDir("codeaw-auto-restart-");
    const tb1 = await startTestBridge({ home, keepHome: true, otherAgents: ["second"] });
    bridges.push(tb1);
    const a = await connect(tb1, "A");
    const b = await connect(tb1, "B");

    // Set global default = tools, per-agent override for second = edits.
    const state1 = await a.request("_codeaw/auto_accept/set", { default: "tools" });
    expect(state1).toEqual({ default: "tools", agents: {} });
    await b.waitFor(() => b.received.some((m) => m.method === "_codeaw/auto_accept" && m.params.default === "tools"));

    const state2 = await a.request("_codeaw/auto_accept/set", { agentId: "second", mode: "edits" });
    expect(state2).toEqual({ default: "tools", agents: { second: "edits" } });
    expect(await b.request("_codeaw/auto_accept/get", {})).toEqual(state2);

    // Chat 1 inherits global `tools`, Chat 2 explicitly overrides to `off`.
    const s1 = await newFakeSession(a, home);
    const s2 = await newFakeSession(a, home, { autoAccept: "off" });
    expect(s1._meta.codeaw.autoAccept).toBeNull();
    expect(s1._meta.codeaw.effectiveAutoAccept).toBe("tools");
    expect(s2._meta.codeaw.autoAccept).toBe("off");
    expect(s2._meta.codeaw.effectiveAutoAccept).toBe("off");

    // Chat 1 auto-accepts delete (`tools`), while Chat 2 asks the user because of its `off` override!
    expect((await a.request("session/prompt", promptText(s1.sessionId, "perm"))).stopReason).toBe("end_turn");
    expect(a.received.some((m) => m.method === "session/request_permission" && m.params.sessionId === s1.sessionId)).toBe(false);

    a.permissionAnswer = async () => ({ outcome: { outcome: "selected", optionId: "allow" } });
    expect((await a.request("session/prompt", promptText(s2.sessionId, "perm"))).stopReason).toBe("end_turn");
    expect(a.received.some((m) => m.method === "session/request_permission" && m.params.sessionId === s2.sessionId)).toBe(true);

    // Forking a chat preserves its per-chat override (`off`).
    const userMsg = a.updates(s2.sessionId).find((u) => u.update.sessionUpdate === "user_message_chunk");
    const forked = await a.request("_codeaw/session/fork", {
      sessionId: s2.sessionId,
      messageId: userMsg.update._meta.codeaw.mid,
      prompt: [{ type: "text", text: "echo branched" }],
      clientPromptId: crypto.randomUUID(),
    });
    expect(forked._meta.codeaw.autoAccept).toBe("off");
    expect(forked._meta.codeaw.effectiveAutoAccept).toBe("off");

    // Restart bridge on same home: global, per-agent and per-chat settings survive!
    a.close();
    b.close();
    await tb1.stop();
    bridges.pop();

    const tb2 = await startTestBridge({ home, keepHome: true, otherAgents: ["second"] });
    bridges.push(tb2);
    const c = await connect(tb2, "C");
    expect(c.init._meta.codeaw.autoAccept).toEqual({ default: "tools", agents: { second: "edits" } });
    const loaded2 = await c.request("session/load", { sessionId: s2.sessionId, cwd: home, mcpServers: [] });
    expect(loaded2._meta.codeaw.autoAccept).toBe("off");
    expect(loaded2._meta.codeaw.effectiveAutoAccept).toBe("off");

    // Clearing the per-chat override reverts to inheriting global `tools`.
    const cleared = await c.request("_codeaw/session/auto_accept", { sessionId: s2.sessionId, mode: null });
    expect(cleared).toEqual({ sessionId: s2.sessionId, mode: null, effective: "tools" });
  });

  it("uses the source ACP chat's all mode for allowed folders and advertised settings, not forms", async () => {
    const tb = await startTestBridge({ mcpHttp: true, mcp: { conversations: true }, autoAccept: { default: "all" } });
    bridges.push(tb);
    const c = await connect(tb);
    const source = (await newFakeSession(c, tb.home)).sessionId;
    const cwd = path.join(tb.home, "another project");
    fs.mkdirSync(cwd);
    const target = (await newFakeSession(c, cwd, { autoAccept: "off" })).sessionId;
    c.permissionAnswer = () => ({ outcome: { outcome: "selected", optionId: "reject" } });
    const send = (name: string, args: object) => c.request("session/prompt", promptText(source, `mcp ${name} ${JSON.stringify(args)}`));
    await send("list_conversations", { cwd: path.dirname(tb.home) });
    expect(c.text(source)).toContain("outside the allowed workspaces");
    await send("list_conversations", { cwd: tb.loaded.dataDir });
    expect(c.text(source)).toContain("not Codeaw's own data");
    await send("list_conversations", { cwd });
    expect(c.text(source)).toContain(target);
    await send("create_conversation", { cwd }); // grant is reused
    await send("set_conversation_setting", { sessionId: target, configId: "mode", value: "not-advertised" });
    expect(c.text(source)).toContain("Choose an advertised setting");
    await send("set_conversation_setting", { sessionId: target, configId: "mode", value: "code" });
    expect(tb.bridge.manager.mcpGetSettings(source, target).configOptions).toContainEqual(expect.objectContaining({ id: "mode", currentValue: "code" }));
    expect(c.received.filter(r => r.method === "session/request_permission")).toHaveLength(0);
    expect(c.events(source, "permission_request")).toHaveLength(2);
    expect(c.events(source, "permission_resolved").map(p => p.event)).toEqual(Array(2).fill(
      expect.objectContaining({ by: "Bridge 自動接受", outcome: { outcome: "selected", optionId: "confirm" } })));
    c.elicitationAnswer = () => ({ action: "accept", content: { answer: "manual" } });
    await send("ask_user", { question: "Which?" });
    expect(c.text(source)).toContain('"answer":"manual"');
  });

  it("keeps folder and setting confirmations in tools mode and withdraws them on upgrade to all", async () => {
    const tb = await startTestBridge({ mcpHttp: true, mcp: { conversations: true }, autoAccept: { default: "all" } });
    bridges.push(tb);
    const c = await connect(tb);
    const sessionId = (await newFakeSession(c, tb.home, { autoAccept: "tools" })).sessionId;
    const cwd = path.join(tb.home, "fresh");
    fs.mkdirSync(cwd);
    const prompts = [`mcp create_conversation ${JSON.stringify({ cwd })}`, 'mcp set_conversation_setting {"configId":"mode","value":"code"}'];
    for (const [index, prompt] of prompts.entries()) {
      await c.request("_codeaw/session/auto_accept", { sessionId, mode: "tools" });
      const turn = c.request("session/prompt", promptText(sessionId, prompt));
      await c.waitFor(() => c.permissionSignals.length === index + 1);
      await c.request("_codeaw/session/auto_accept", { sessionId, mode: "all" });
      await turn;
      expect(c.permissionSignals.at(-1)?.aborted).toBe(true);
      expect(c.events(sessionId, "permission_resolved").at(-1).event.by).toBe("Bridge 自動接受");
    }
    expect(c.text(sessionId).match(/tool-ok:/g)).toHaveLength(2);
  });

  it("still requires a human to grant delegated approvals even when autoAccept is all", async () => {
    const tb = await startTestBridge({ mcp: { enabled: true, conversations: true }, autoAccept: { default: "all" } });
    bridges.push(tb);
    const c = await connect(tb, "phone");
    const source = (await newFakeSession(c, tb.home)).sessionId;
    const target = (await newFakeSession(c, tb.home)).sessionId;
    let sawConfirmation = false;
    c.permissionAnswer = (req) => {
      if (req.toolCall?._meta?.codeaw?.mcpConfirmation) sawConfirmation = true;
      return { outcome: { outcome: "selected", optionId: "reject" } };
    };
    const args = { sessionId: target, message: "echo hi", permissions: "auto_approve" };
    await c.request("session/prompt", promptText(source, `mcp continue_conversation ${JSON.stringify(args)}`));
    expect(sawConfirmation).toBe(true);
    expect(c.text(source)).toContain("tool-error");
  });

  it("immediately settles open pending permissions when global default is raised", async () => {
    const tb = await startTestBridge();
    bridges.push(tb);
    const c = await connect(tb, "phone");
    const s = await newFakeSession(c, tb.home);

    const turn = c.request("session/prompt", promptText(s.sessionId, "perm"));
    await c.waitFor(() => c.received.some((m) => m.method === "session/request_permission"));

    // Raising global default to `tools` settles the waiting permission on this inheriting chat!
    await c.request("_codeaw/auto_accept/set", { default: "tools" });
    const result = await turn;
    expect(result.stopReason).toBe("end_turn");
    expect(c.events(s.sessionId, "permission_resolved").at(-1).event.by).toBe("Bridge 自動接受");
  });
});
