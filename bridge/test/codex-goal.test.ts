import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentCommand } from "../src/session/commands.js";
import { newFakeSession, promptText, rawLog, startTestBridge, TestClient, type TestBridge } from "./helpers.js";

let tb: TestBridge | undefined;
const clients: TestClient[] = [];

afterEach(async () => {
  clients.splice(0).forEach((c) => c.close());
  vi.restoreAllMocks();
  await tb?.stop();
  tb = undefined;
});

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const thread = (type: string) => ({ sessionUpdate: "session_info_update", _meta: { codex: { threadStatus: { type } } } });
const text = (value: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } });

function chat(c: TestClient, id: string) {
  const backendId = id.slice(id.indexOf(":") + 1);
  const manager = tb!.bridge.manager;
  const emit = (update: object) => manager.onUpdate("fake", { sessionId: backendId, update: update as acp.SessionUpdate });
  const states = () => c.events(id, "state").map((e) => e.event);
  return {
    c, id, backendId, manager, emit, states,
    status: (type: string) => emit(thread(type)),
    state: () => manager.activitySnapshot(id)!.state,
    reaches: (state: string, count = 1) => c.waitFor(() => states().filter((e) => e.state === state).length >= count),
    reported: () => c.received.filter((r) => r.method === "_codeaw/activity" && r.params.sessionId === id).map((r) => r.params.state),
  };
}

async function setup() {
  // Steering is on, as it is for codex-acp: a goal's turn must not depend on it.
  tb = await startTestBridge({ steering: true });
  const c = await TestClient.connect(tb.url, tb.tokenFor("phone"));
  clients.push(c);
  const session = await newFakeSession(c, tb.home);
  return { ...chat(c, session.sessionId), agent: tb.bridge.registry.get("fake") };
}

/** A chat whose goal Codex is working on without a prompt, e.g. after the chat was reopened. */
async function working() {
  const t = await setup();
  t.status("active");
  await t.reaches("running");
  return t;
}

describe("Codex goals", () => {
  it("shows a turn Codex starts by itself as running until its thread is idle", async () => {
    const { c, id, emit, status, state, states, reaches, manager } = await working();
    const { turnPromptId, turnStartedAt } = states()[0];
    emit({ sessionUpdate: "tool_call", toolCallId: "t1", title: "npm test", kind: "execute", status: "in_progress" });
    expect(manager.activitySnapshot(id)).toMatchObject({ state: "running", turnPromptId, work: { phase: "command", summary: "npm test" } });
    // A long command must not get the chat closed, or the agent replaced by an update.
    await manager.sweep(Date.now() + 24 * 60 * 60_000);
    expect(manager.agentIdle("fake")).toBe(false);
    expect(state()).toBe("running");
    emit(text("Done"));
    status("idle");
    await reaches("idle");
    expect(states()).toHaveLength(2);
    expect(states()[1]).toMatchObject({ stopReason: "end_turn", completedTurn: { promptId: turnPromptId, startedAt: turnStartedAt } });
    expect(manager.listRuns({ sessionId: id }).runs).toMatchObject([{ kind: "observed", state: "completed", promptId: turnPromptId }]);
    expect(rawLog(tb!, id).some((e) => e.params.update?.sessionUpdate === "user_message_chunk")).toBe(false);
    expect(c.updates(id).find((u) => u.update.sessionUpdate === "agent_message_chunk").update._meta.codeaw.turnPromptId).toBe(turnPromptId);
  });

  it("goes back to running when `/goal resume` is answered during the goal's turn", async () => {
    const { c, id, status, states, reaches } = await working();
    await expect(c.request("session/prompt", promptText(id, "/goal resume"))).resolves.toMatchObject({ stopReason: "end_turn" });
    await reaches("running", 3);
    expect(states().map((e) => e.state)).toEqual(["running", "idle", "running", "idle", "running"]);
    status("idle");
    await reaches("idle", 3);
  });

  it("does not take the end of an ordinary prompt for a goal", async () => {
    const { c, id, status, states } = await setup();
    const prompted = c.request("session/prompt", promptText(id, "slow 3"));
    await c.waitFor(() => c.text(id).length > 0);
    status("active");
    await prompted;
    await pause(50);
    status("idle"); // Usually it comes first.
    // A turn that was cancelled before it began still starts for a moment.
    status("active");
    await pause(100);
    status("idle");
    await pause(500);
    expect(states().map((e) => e.state)).toEqual(["running", "idle"]);
  });

  it("reads the status that comes with a reopened chat's history", async () => {
    tb = await startTestBridge();
    const saved = (type: string) => ({ cwd: tb!.home, updatedAt: new Date().toISOString(), mode: "ask", history: [text("Earlier"), thread("active"), thread(type)] });
    fs.writeFileSync(path.join(tb.home, "fake-state.json"), JSON.stringify({ busy: saved("active"), done: saved("idle") }));
    const c = await TestClient.connect(tb.url, tb.tokenFor("phone"));
    clients.push(c);
    for (const id of ["fake:busy", "fake:done"]) await c.request("session/load", { sessionId: id, cwd: tb.home, mcpServers: [] });
    const busy = chat(c, "fake:busy"), done = chat(c, "fake:done");
    await busy.reaches("running");
    expect(done.states()).toEqual([]);
    busy.status("idle");
    await busy.reaches("idle");
  });

  it("keeps showing a goal that Codex went on with because another app's turns were read", async () => {
    const backendId = "01a2b582-0000-7000-8000-000000000001", id = `codex-fake:${backendId}`;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-goal-"));
    try {
      const sessions = path.join(home, "codex", "sessions", "2026", "12", "29");
      fs.mkdirSync(sessions, { recursive: true });
      const state = path.join(home, "fake-state.json");
      const save = (type: string) => fs.writeFileSync(state, JSON.stringify({ [backendId]: { cwd: home, updatedAt: new Date().toISOString(), mode: "ask", history: [text("Earlier"), thread(type)] } }));
      /** The end of a turn in Codex's own transcript. */
      const ended = (at: number) => fs.writeFileSync(path.join(sessions, `rollout-2026-12-29T00-00-00-${backendId}.jsonl`),
        JSON.stringify({ timestamp: new Date(at).toISOString(), type: "event_msg", payload: { type: "task_complete" } }) + "\n");
      save("idle");
      ended(Date.now() - 60_000);
      tb = await startTestBridge({ home, agentId: "codex-fake", agent: { env: { FAKE_AGENT_STATE: state, FAKE_AGENT_RELOAD: "1", CODEX_HOME: path.join(home, "codex") } } });
      const c = await TestClient.connect(tb.url, tb.tokenFor("phone"));
      clients.push(c);
      await c.request("session/load", { sessionId: id, cwd: home, mcpServers: [] });
      const agent = tb.bridge.registry.get("codex-fake");
      await agent.stop("test restart");
      await c.waitFor(() => !agent.running);
      save("active");
      ended(Date.now() + 5000); // Later than codeaw's own contact with the chat.
      const request = vi.spyOn(agent, "request");
      await tb.bridge.manager.follow();
      expect(request.mock.calls.map(([method]) => method)).toEqual(["session/load"]);
      await c.waitFor(() => c.events(id, "state").at(-1)?.event.state === "running");
    } finally {
      clients.splice(0).forEach((c) => c.close());
      await tb?.stop();
      tb = undefined;
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("sends a message into the goal's turn instead of steering or queueing it", async () => {
    const { c, id, agent, states, reaches } = await working();
    const request = vi.spyOn(agent, "request");
    await expect(c.request("session/prompt", promptText(id, "echo joined"))).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(c.text(id)).toBe("joined");
    expect(request.mock.calls.map(([method]) => method)).toEqual(["session/prompt"]);
    const message = c.updates(id).find((u) => u.update.sessionUpdate === "user_message_chunk").update._meta.codeaw;
    expect(message).toMatchObject({ steered: false, queued: false });
    await reaches("running", 3);
    expect(states()[1].completedTurn.promptId).toBe(states()[0].turnPromptId);
    expect(states()[2].turnPromptId).toBe(message.promptId);
  });

  it("keeps a queued message waiting until the goal's turn ends", async () => {
    const { c, id, status, states } = await working();
    const queued = c.request("session/prompt", promptText(id, "echo later", { delivery: "queue" }));
    await c.waitFor(() => states().some((e) => e.queued === 1));
    await pause(100);
    expect(c.text(id)).toBe("");
    status("idle");
    await queued;
    expect(c.text(id)).toBe("later");
  });

  it("keeps a question open for the message that takes over the goal's turn", async () => {
    const { c, id, manager, states, reaches } = await working();
    let answer!: (value: unknown) => void;
    c.elicitationAnswer = () => new Promise((resolve) => { answer = resolve; });
    const asked = manager.mcpAskUser(id, "Which one?", ["A", "B"]);
    await reaches("requires_action");
    const prompted = c.request("session/prompt", promptText(id, "slow 20"));
    await c.waitFor(() => c.text(id).length > 0);
    expect(states().at(-1)).toMatchObject({ state: "requires_action", turnPromptId: expect.any(String) });
    expect(states().at(-1).turnPromptId).not.toBe(states()[0].turnPromptId);
    answer({ action: "accept", content: { answer: "B" } });
    await expect(asked).resolves.toEqual({ action: "accept", answer: "B" });
    await prompted;
  });

  it("stops the goal's turn once Codex reports it, and only then sends what was written meanwhile", async () => {
    const { c, id, backendId, agent, manager, status, state, states } = await working();
    const notify = vi.spyOn(agent, "notify");
    await c.notify("session/cancel", { sessionId: id });
    await c.waitFor(() => notify.mock.calls.length > 0);
    expect(notify).toHaveBeenCalledWith("session/cancel", { sessionId: backendId });
    expect(state()).toBe("running");
    expect(manager.listRuns({ sessionId: id }).runs[0].state).toBe("cancelling");
    const next = c.request("session/prompt", promptText(id, "echo next"));
    await c.waitFor(() => states().some((e) => e.queued === 1));
    expect(c.text(id)).toBe("");
    status("idle");
    await next;
    expect(c.text(id)).toBe("next");
    expect(states().find((e) => e.completedTurn)).toMatchObject({ stopReason: "cancelled", completedTurn: { promptId: states()[0].turnPromptId } });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("joins a turn codex-acp lost track of to stop it", async () => {
    const { c, id, agent, status, states } = await working();
    const calls: string[] = [];
    const request = agent.request.bind(agent);
    vi.spyOn(agent, "request").mockImplementation((method: string, params: any, options) => {
      if (method !== "session/prompt") return request(method, params, options);
      calls.push(`prompt ${JSON.stringify(params.prompt[0].text)}`);
      return new Promise(() => undefined);
    });
    vi.spyOn(agent, "notify").mockImplementation(async (method) => {
      calls.push(method);
      if (calls.length > 2) status("idle"); // Only a turn it knows can be cancelled.
    });
    await c.notify("session/cancel", { sessionId: id });
    await c.waitFor(() => states().at(-1).stopReason === "cancelled");
    expect(calls).toEqual(["session/cancel", 'prompt " "', "session/cancel"]);
    expect(rawLog(tb!, id).some((e) => e.params.update?.sessionUpdate === "user_message_chunk" || e.params.event?.type === "error")).toBe(false);
  });

  it("closes the chat only after the goal's turn has stopped", async () => {
    const { c, id, agent, status, state } = await working();
    const request = vi.spyOn(agent, "request");
    const closed = c.request("session/close", { sessionId: id });
    await pause(200);
    expect(request).not.toHaveBeenCalled();
    status("idle");
    await closed;
    expect(request.mock.calls.map(([method]) => method)).toEqual(["session/close"]);
    expect(state()).toBe("idle");
  });

  it("does not take the turn Codex has just begun by itself for another app's", async () => {
    const { c, id, agent, status, manager } = await setup();
    const request = vi.spyOn(agent, "request");
    vi.spyOn((manager as any).native, "lastTurn").mockImplementation(() => ({ at: new Date().toISOString(), settled: false }));
    status("active"); // The bridge shows that turn a moment later.
    expect((await c.request("session/prompt", promptText(id, "echo right then"))).stopReason).toBe("end_turn");
    expect(request.mock.calls.some(([method]) => method === "session/close")).toBe(false);
    expect((manager as any).sessions.get(id).meta.unread).toBeUndefined();
  });

  it("does not report the pause between two turns of a goal as the end of the work", async () => {
    const { c, id, manager, status, reaches, reported } = await setup();
    const notices: string[] = [];
    manager.desktopNotice = (_id, kind) => notices.push(kind);
    /** How often devices were told that running work ended. */
    const ends = () => reported().join(" ").split("running idle").length - 1;
    status("idle"); // Reported when the chat opened.
    await c.request("session/prompt", promptText(id, "/goal count"));
    await pause(800); // Codex needs about this long.
    expect(manager.agentIdle("fake")).toBe(false);
    status("active");
    await reaches("running", 2);
    status("idle");
    await reaches("idle", 2);
    expect(ends()).toBe(0);
    await c.waitFor(() => ends() === 1);
    expect(notices).toEqual(["turn_end"]);
    // A stopped goal does not go on by itself.
    status("active");
    await reaches("running", 3);
    await c.notify("session/cancel", { sessionId: id });
    await c.waitFor(() => manager.listRuns({ sessionId: id }).runs[0].state === "cancelling");
    status("idle");
    await c.waitFor(() => ends() === 2, 1000);
  });

  it("reports the end of an ordinary Codex turn at once", async () => {
    const { c, id, status, reported } = await setup();
    status("idle");
    await c.request("session/prompt", promptText(id, "echo hi"));
    await c.waitFor(() => reported().at(-1) === "idle", 1000);
  });

  it("ends a failed turn with its reason", async () => {
    const { c, id, emit, status, states, reaches } = await working();
    status("systemError");
    emit(text("The model failed"));
    await reaches("idle");
    expect(states().at(-1)).toMatchObject({ stopReason: "error" });
    expect(c.updates(id).at(-1).update._meta.codeaw.turnPromptId).toBe(states()[0].turnPromptId);
  });

  it("ends the turn when the agent or the app-server behind it dies", async () => {
    const { c, id, agent, manager, status, states, reaches } = await working();
    const lost = vi.spyOn(manager, "onBackendLost");
    const other = chat(c, (await newFakeSession(c, tb!.home)).sessionId);
    await c.request("session/prompt", promptText(other.id, "stderr [APP-SERVER EXIT] stopped by the adapter"));
    await c.request("session/prompt", promptText(other.id, "stderr [SYSTEM_ERROR] [APP-SERVER EXIT] The Codex app-server exited with code 1"));
    await reaches("idle");
    expect(lost).toHaveBeenCalledTimes(1);
    expect(states().at(-1).stopReason).toBe("error");
    expect(c.events(id, "error").at(-1).event.message).toContain("app-server");
    // Its last status does not count for the prompt that starts the next app-server.
    await c.request("session/prompt", promptText(id, "echo back"));
    await pause(500);
    expect(states().at(-1).state).toBe("idle");
    status("active");
    await reaches("running", 3);
    await agent.stop("test exit");
    await reaches("idle", 3);
    expect(states().at(-1).stopReason).toBe("error");
  });

  it("notices a lost app-server once when its message arrives in pieces", async () => {
    const { agent, manager } = await working();
    const lost = vi.spyOn(manager, "onBackendLost");
    for (const part of ["[SYSTEM_ERROR] [APP-SERVER EX", "IT] The Codex app-ser", "ver exited with code 1: {}\n", "later output\n"]) (agent as any).onStderr(Buffer.from(part));
    expect(lost).toHaveBeenCalledTimes(1);
  });
});

describe("Codex commands during a turn", () => {
  /** A chat whose agent runs `/goal` and `/compact` itself. `goal` answers `_session/goal`. */
  async function commands(goal: () => Promise<unknown> = async () => ({})) {
    // With `fork` the fake agent calls itself codex-acp.
    tb = await startTestBridge({ steering: true, fork: true });
    const c = await TestClient.connect(tb.url, tb.tokenFor("phone"));
    clients.push(c);
    const t = chat(c, (await newFakeSession(c, tb.home)).sessionId);
    await c.waitFor(() => c.updates(t.id).some((u) => u.update.sessionUpdate === "available_commands_update"));
    t.emit({ sessionUpdate: "available_commands_update", availableCommands: ["goal", "compact", "$pdf"].map((name) => ({ name, description: name })) });
    const agent = tb.bridge.registry.get("fake"), request = agent.request.bind(agent);
    const calls: string[] = [];
    vi.spyOn(agent, "request").mockImplementation((method: string, params: any, options) => {
      const { sessionId, prompt, _meta, ...rest } = params;
      calls.push(`${method} ${prompt?.[0].text ?? JSON.stringify(rest)}`);
      return method === "_session/goal" ? goal() as Promise<any> : request(method, params, options);
    });
    const message = (value: string) => c.updates(t.id).filter((u) => u.update.sessionUpdate === "user_message_chunk" && [value, ""].includes(u.update.content.text)).at(-1)?.update._meta.codeaw;
    const send = (value: string) => c.request("session/prompt", promptText(t.id, value));
    /** Runs a turn that goes on for `steps` of 40 ms. */
    const work = async (steps: number) => {
      const done = send(`slow ${steps}`);
      await c.waitFor(() => c.text(t.id).length > 0);
      return { done };
    };
    return { ...t, agent, calls, message, send, work, receipt: (value: string) => c.events(t.id, "prompt_receipt").filter((e) => e.event.promptId === message(value)?.promptId).at(-1)?.event.status };
  }

  it("changes the goal while the turn goes on, without telling the model", async () => {
    const { c, id, calls, message, receipt, send, state, states, work } = await commands();
    const { done } = await work(15);
    const paused = send("/goal pause");
    await c.waitFor(() => receipt("/goal pause") === "read");
    expect(state()).toBe("running");
    expect(message("/goal pause")).toMatchObject({ steered: true, queued: false });
    await expect(Promise.all([done, paused])).resolves.toMatchObject([{ stopReason: "end_turn" }, { stopReason: "end_turn" }]);
    expect(calls).toEqual(["session/prompt slow 15", '_session/goal {"action":"pause"}']);
    expect(c.text(id)).not.toContain("steer");
    expect(states().map((e) => e.state)).toEqual(["running", "idle"]);
  });

  it("takes a new objective for accepted although codex-acp answers only when the turn ends", async () => {
    const { c, id, calls, receipt, send, state, work } = await commands(() => new Promise(() => undefined));
    const { done } = await work(200);
    const set = send("/goal Ship the change");
    await c.waitFor(() => receipt("/goal Ship the change") === "read", 5000);
    expect(state()).toBe("running");
    expect(calls.at(-1)).toBe('_session/goal {"action":"set","objective":"Ship the change"}');
    await c.notify("session/cancel", { sessionId: id });
    await Promise.all([done, set]);
  });

  it("reports a refused change of the goal without failing the turn", async () => {
    const { c, id, receipt, send, states, work } = await commands(async () => { throw new Error("no goal exists"); });
    const { done } = await work(15);
    await expect(send("/goal resume")).rejects.toMatchObject({ data: { details: "no goal exists" } });
    expect(receipt("/goal resume")).toBe("failed");
    await expect(done).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(states().map((e) => e.state)).toEqual(["running", "idle"]);
    expect(c.events(id, "error")).toEqual([]);
  });

  it.each(["a prompt's turn", "a turn Codex began by itself"])("runs another command after %s, not during it", async (kind) => {
    const { c, calls, send, status, states, reaches, work } = await commands();
    const prompted = kind === "a prompt's turn";
    if (prompted) await work(10);
    else status("active");
    await reaches("running");
    const compact = send("/compact");
    await c.waitFor(() => states().at(-1).queued === 1);
    await pause(100);
    expect(calls).toEqual(prompted ? ["session/prompt slow 10"] : []);
    if (!prompted) status("idle");
    await compact;
    expect(calls.slice(prompted ? 1 : 0)).toEqual(["session/prompt /compact"]);
  });

  it("does not show a command as stopped when it replaced the goal's next turn", async () => {
    const { c, agent, send, status, states, reaches } = await commands();
    const cancelled = () => vi.mocked(agent.request).mockResolvedValueOnce({ stopReason: "cancelled" });
    cancelled();
    await expect(send("/compact")).resolves.toMatchObject({ stopReason: "cancelled" }); // There is no goal yet.
    status("active");
    await reaches("running", 2);
    const compact = send("/compact");
    await c.waitFor(() => states().at(-1).queued === 1);
    cancelled(); // codex-acp reports the end of the turn that made way for the command.
    status("idle");
    await expect(compact).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(states().slice(2).some((e) => e.stopReason === "cancelled")).toBe(false);
  });

  it("still steers text that only looks like a command", async () => {
    const { c, id, send, work } = await commands();
    const { done } = await work(15);
    await Promise.all([done, send("/etc/hosts looks wrong"), send("/$pdf read it")]);
    expect(c.text(id)).toContain("[steer:/etc/hosts looks wrong]");
    expect(c.text(id)).toContain("[steer:/$pdf read it]");
  });

  it("reads a command like codex-acp and leaves other agents alone", () => {
    const codex = { name: "@agentclientprotocol/codex-acp", version: "2.18.0" }, offered = new Set(["goal", "compact", "$pdf"]);
    const read = (value: string, agent = codex, names: Set<string> | undefined = offered) => agentCommand([{ type: "text", text: value }], agent, names);
    expect(read(" / Goal  Pause ")).toEqual({ name: "goal", goal: { action: "pause" } });
    expect(read("/goal Ship it\nby Friday")).toEqual({ name: "goal", goal: { action: "set", objective: "Ship it\nby Friday" } });
    expect(read("/goal")).toEqual({ name: "goal" });
    expect(read("/compact now")).toEqual({ name: "compact" });
    for (const value of ["goal pause", "/", "/other", "/$pdf read it"]) expect(read(value)).toBeUndefined();
    expect(read("/goal pause", { ...codex, version: "1.1.13" })).toBeUndefined(); // Before `_session/goal` could do it all.
    expect(read("/goal pause", { ...codex, name: "@agentclientprotocol/claude-agent-acp" })).toBeUndefined();
    expect(agentCommand([{ type: "text", text: "/goal pause" }], codex)).toBeUndefined();
  });
});
