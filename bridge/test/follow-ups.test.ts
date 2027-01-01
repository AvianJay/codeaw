import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { newFakeSession, promptText, startTestBridge, TestClient, type TestBridge, type TestBridgeOptions } from "./helpers.js";

let tb: TestBridge | undefined;
const clients: TestClient[] = [];
const homes: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const client of clients.splice(0)) client.close();
  await tb?.stop(); tb = undefined;
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const options = { mcpHttp: true, mcp: { conversations: true } };
async function start(extra: TestBridgeOptions = {}) {
  tb = await startTestBridge({ ...options, ...extra });
  return tb;
}
async function connect(name = "phone") {
  const client = await TestClient.connect(tb!.url, tb!.tokenFor(name));
  clients.push(client);
  return client;
}
async function restart(extra: TestBridgeOptions = {}) {
  for (const client of clients.splice(0)) client.close();
  const { home } = tb!;
  await tb!.stop();
  if (!homes.includes(home)) homes.push(home);
  await start({ ...extra, home });
  return connect();
}
/** A tool call as the chat's agent makes it, without a turn of its own. */
async function call(chat: string, name: string, args: unknown): Promise<any> {
  const mcp = tb!.bridge.manager.mcp!;
  const response = await fetch(mcp.url, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${mcp.tokenFor(chat)}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
  const { result } = await response.json() as any;
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}
const ask = (c: TestClient, sessionId: string, text: string) => c.request("session/prompt", promptText(sessionId, text));
const idle = (c: TestClient, id: string) => c.waitFor(() => c.events(id, "state").at(-1)?.event.state === "idle" && c.events(id, "state").at(-1).event.queued === 0);
const working = (c: TestClient, id: string, n = 0) => c.waitFor(() => c.text(id).slice(n).length > 0);
async function pair(extra: TestBridgeOptions = {}) {
  await start(extra);
  const c = await connect();
  const a = (await newFakeSession(c, tb!.home)).sessionId as string, b = (await newFakeSession(c, tb!.home)).sessionId as string;
  const queue = (message: string, more = {}) => call(a, "steer_conversation", { sessionId: b, message, delivery: "after_turn", ...more });
  const follow = (more = {}) => call(a, "follow_conversation", { sessionId: b, ...more });
  return { c, a, b, queue, follow };
}

it("runs two queued messages in order after the current turn, though the sender's turn is long over and the agent cannot be steered", async () => {
  const { c, a, b, follow } = await pair();
  const running = ask(c, b, "slow 30");
  await working(c, b);
  const active = (await follow()).activePromptId;
  for (const message of ["echo FIRST", "echo SECOND"]) {
    await ask(c, a, `mcp steer_conversation ${JSON.stringify({ sessionId: b, message, delivery: "after_turn", promptId: active })}`);
  }
  const reply = JSON.parse(c.text(a).split("tool-ok: ")[1]);
  expect(reply).toMatchObject({ delivery: "after_turn", status: "queued", position: 1, state: "running" });
  await idle(c, a);
  expect(c.text(b)).not.toContain("FIRST");
  const page = await follow();
  expect(page).toMatchObject({ canSteer: false, queue: [{ status: "queued", text: "echo FIRST" }, { status: "queued", text: "echo SECOND" }] });
  expect(page.actions).toEqual(["queue_after_turn", "cancel_queued"]);
  expect(c.events(b, "state").at(-1).event.queued).toBe(2);
  expect((await running as any).stopReason).toBe("end_turn");
  await c.waitFor(() => c.text(b).includes("SECOND"));
  await idle(c, b);
  expect(c.text(b)).toBe(Array.from({ length: 30 }, (_, i) => `${i} `).join("") + "FIRST" + "SECOND");
  const { runs } = tb!.bridge.manager.listRuns({ sessionId: b });
  expect(runs.map(r => [r.kind, r.state])).toEqual([["delegated", "completed"], ["delegated", "completed"], ["interactive", "completed"]]);
  expect(runs[0].parentRunId).toBeTruthy();
  expect((await follow()).queue.map((q: any) => q.status)).toEqual(["completed", "completed"]);
});

it("withdraws one message from the phone or by its sender, and drops all of them when the user stops the work", async () => {
  const { c, b, queue, follow } = await pair();
  const first = ask(c, b, "slow 25");
  await working(c, b);
  const gone = await queue("echo GONE"), taken = await queue("echo TAKEN"), kept = await queue("echo KEPT");
  expect(await c.request("_codeaw/session/remove_prompt", { sessionId: b, promptId: gone.promptId })).toEqual({ removed: true });
  expect(await call((await newFakeSession(c, tb!.home)).sessionId, "cancel_conversation", { sessionId: b, promptId: taken.promptId }).catch(e => e.message)).toContain("No matching");
  const { queue: list } = await follow();
  expect(list.map((q: any) => q.status)).toEqual(["cancelled", "queued", "queued"]);
  await call(clientsSource(c), "list_conversations", {});
  await first;
  await c.waitFor(() => c.text(b).includes("KEPT"));
  await idle(c, b);
  expect(c.text(b)).not.toContain("GONE");
  expect((await follow()).queue.find((q: any) => q.promptId === kept.promptId).status).toBe("completed");

  const before = c.text(b).length;
  const second = ask(c, b, "slow 100");
  await working(c, b, before);
  const active = (await follow()).activePromptId;
  const late = await queue("echo NEVER");
  const run = tb!.bridge.manager.listRuns({ sessionId: b }).runs.find(r => r.promptId === active)!;
  await c.request("_codeaw/runs/cancel", { sessionId: b, runId: run.runId });
  expect((await second as any).stopReason).toBe("cancelled");
  await expect(queue("echo NEVER", { promptId: active })).rejects.toThrow("stopped");
  await expect(queue("echo NEVER")).rejects.toThrow("stopped");
  await new Promise(r => setTimeout(r, 300));
  expect(c.text(b)).not.toContain("NEVER");
  expect((await follow()).queue.find((q: any) => q.promptId === late.promptId).status).toBe("cancelled");

  function clientsSource(client: TestClient) { return client.updates(b).find(u => u.update._meta?.codeaw?.sourceSessionId)!.update._meta.codeaw.sourceSessionId; }
});

it("lets the sender cancel its own queued message", async () => {
  const { c, a, b, queue } = await pair();
  const first = ask(c, b, "slow 15");
  await working(c, b);
  const { promptId } = await queue("echo NO");
  expect(await call(a, "cancel_conversation", { sessionId: b, promptId })).toEqual({ promptId, removed: true });
  await first;
  await idle(c, b);
  expect(c.text(b)).not.toContain("NO");
  // Withdrawing a message is not stopping the work: the last turn is still the one that ended well.
  expect(await call(a, "follow_conversation", { sessionId: b })).toMatchObject({ state: "idle", runState: "completed" });
  await queue("echo YES");
  await c.waitFor(() => c.text(b).includes("YES"));
});

it("holds messages when the turn fails, and goes on after the next turn that ends normally or when the user says so", async () => {
  const { c, b, queue, follow } = await pair();
  const first = ask(c, b, "crash");
  await c.waitFor(() => c.text(b).includes("about to crash"));
  await queue("echo ONE");
  await expect(first).rejects.toThrow();
  await c.waitFor(() => c.updates(b).some(u => u.update._meta?.codeaw?.held === "failed"));
  expect(c.events(b, "state").at(-1).event.queued).toBe(0);
  expect(await queue("echo TWO")).toMatchObject({ status: "held" });
  expect((await follow()).queue).toMatchObject([{ status: "held", heldBecause: "failed" }, { status: "held" }]);
  expect(c.text(b)).not.toContain("ONE");
  await ask(c, b, "echo RECOVERED");
  await c.waitFor(() => c.text(b).includes("TWO"));
  expect(c.text(b)).toMatch(/RECOVERED.*ONE.*TWO/);
  await idle(c, b);

  await ask(c, b, "quota-failure").catch(() => undefined);
  const { promptId } = await queue("echo THREE");
  expect(await c.request("_codeaw/session/release_prompt", { sessionId: b, promptId })).toEqual({ released: true });
  await c.waitFor(() => c.text(b).includes("THREE"));
});

it("queues once per requestId and starts at once in an idle chat", async () => {
  const { c, b, queue } = await pair();
  const requestId = randomUUID();
  const started = await queue("echo ONCE", { requestId });
  expect(started.status).toBe("running");
  await c.waitFor(() => c.text(b).includes("ONCE"));
  await idle(c, b);
  expect(await queue("echo ONCE", { requestId })).toMatchObject({ promptId: started.promptId, duplicate: true, status: "completed" });
  await expect(queue("echo OTHER", { requestId })).rejects.toThrow("already used");
  expect(c.text(b)).toBe("ONCE");
});

it("never passes an elevated grant on, and keeps a worker from queueing work of its own", async () => {
  const { c, a, b, queue } = await pair();
  c.permissionAnswer = (request) => ({ outcome: { outcome: "selected", optionId: request.sessionId === a ? "confirm" : "reject" } });
  const other = (await newFakeSession(c, tb!.home)).sessionId;
  await ask(c, a, `mcp continue_conversation ${JSON.stringify({ sessionId: b, message: "slow 15", permissions: "auto_approve" })}`);
  await queue("perm");
  await c.waitFor(() => c.text(b).includes("rejected"));
  expect(c.text(b)).not.toContain("allowed");
  await idle(c, b);
  await queue(`mcp steer_conversation ${JSON.stringify({ sessionId: other, message: "echo RECURSION", delivery: "after_turn" })}`);
  await c.waitFor(() => c.text(b).includes("tool-error"));
  expect(c.text(b)).toContain("delegated turn cannot");
});

it("keeps waiting messages over a restart without running anything twice, and leaves starting them to the user", async () => {
  await start({ keepHome: true });
  let c = await connect();
  const a = (await newFakeSession(c, tb!.home)).sessionId, b = (await newFakeSession(c, tb!.home)).sessionId;
  void ask(c, b, "slow 200").catch(() => undefined);
  await working(c, b);
  const { promptId } = await call(a, "steer_conversation", { sessionId: b, message: "echo AFTER_RESTART", delivery: "after_turn" });
  c = await restart({ keepHome: true });
  await c.request("session/load", { sessionId: b, cwd: tb!.home, mcpServers: [] });
  await new Promise(r => setTimeout(r, 300));
  expect(c.text(b)).not.toContain("AFTER_RESTART");
  expect(c.updates(b).some(u => u.update._meta?.codeaw?.held === "restart")).toBe(true);
  expect(c.events(b, "dequeued").some(e => e.event.promptId === promptId)).toBe(false);
  await c.request("_codeaw/session/release_prompt", { sessionId: b, promptId });
  await c.waitFor(() => c.text(b).includes("AFTER_RESTART"));
  await idle(c, b);
  c = await restart({ keepHome: true });
  await c.request("session/load", { sessionId: b, cwd: tb!.home, mcpServers: [] });
  await new Promise(r => setTimeout(r, 300));
  expect(c.text(b).match(/AFTER_RESTART/g)).toHaveLength(1);
});

it("reads an answer of thousands of chunks in one call and follows it live without loss", async () => {
  const { c, b, follow } = await pair();
  const running = ask(c, b, "ramble 3000");
  let cursor = "", text = "", calls = 0;
  for (let done = false; !done; calls++) {
    const page = await follow(cursor ? { cursor } : { order: "oldest" });
    for (const m of page.messages) if (m.role === "assistant") text += m.text;
    cursor = page.nextCursor;
    done = page.state === "idle" && !page.hasMore && text.length > 100;
  }
  await running;
  const sent = c.text(b);
  expect(sent.length).toBeGreaterThan(8000);
  expect(text).toBe(sent);
  const result = await follow({ finalOnly: true, limit: 1 });
  expect(result.messages).toHaveLength(1);
  expect("I will look first." + result.messages[0].text).toBe(sent);
});

it("does not let an old promptId, or a message queued before it, hide that the user stopped the work", async () => {
  const { c, b, queue, follow } = await pair();
  const first = ask(c, b, "slow 8");
  await working(c, b);
  const known = (await follow()).activePromptId;
  await first;
  let length = c.text(b).length;
  const second = ask(c, b, "slow 200");
  await working(c, b, length);
  await c.notify("session/cancel", { sessionId: b });
  await second;
  await expect(queue("echo NEVER", { promptId: known })).rejects.toThrow("stopped");

  // Held message, then the turn that releases it: the message began last although it was accepted first.
  await ask(c, b, "crash").catch(() => undefined);
  expect((await queue("slow 200")).status).toBe("held");
  length = c.text(b).length;
  await ask(c, b, "echo RECOVERED");
  await c.waitFor(() => c.text(b).slice(length).includes("RECOVERED0 1 "));
  await c.notify("session/cancel", { sessionId: b });
  await idle(c, b);
  expect(await follow()).toMatchObject({ state: "idle", runState: "cancelled" });
  await expect(queue("echo NEVER")).rejects.toThrow("stopped");
});

it("stops what took a turn's place only if it was lined up behind it, and always the turn's own work", async () => {
  const { c, a, b, queue } = await pair();
  const { manager } = tb!.bridge;
  const runOf = (text: string) => manager.listRuns({ sessionId: b }).runs.find(r => r.promptId === text)!;
  const first = ask(c, b, "slow 10");
  await working(c, b);
  const device = ask(c, b, "slow 30");
  const ended = manager.listRuns({ sessionId: b }).runs.at(-1)!;
  await first;
  await c.request("_codeaw/runs/cancel", { sessionId: b, runId: ended.runId });
  expect((await device as any).stopReason).toBe("end_turn");

  const length = c.text(b).length, third = ask(c, b, "slow 10");
  await working(c, b, length);
  const before = manager.listRuns({ sessionId: b }).runs[0];
  const follower = await queue("slow 200");
  await third;
  await c.request("_codeaw/runs/cancel", { sessionId: b, runId: before.runId });
  await idle(c, b);
  expect(runOf(follower.promptId).state).toBe("cancelled");
  expect(a).toBeTruthy();
});

it("keeps every waiting message over a restart, except one withdrawn just before", async () => {
  await start({ keepHome: true });
  let c = await connect();
  const a = (await newFakeSession(c, tb!.home)).sessionId, b = (await newFakeSession(c, tb!.home)).sessionId;
  void ask(c, b, "slow 300").catch(() => undefined);
  await working(c, b);
  const sent = [];
  for (const name of ["ONE", "TWO", "THREE"]) sent.push(await call(a, "steer_conversation", { sessionId: b, message: `echo ${name}`, delivery: "after_turn" }));
  // The bridge stops between the two writes of a withdrawal.
  const manager = tb!.bridge.manager as any;
  manager.appendEvent(manager.sessions.get(b), { type: "dequeued", promptId: sent[1].promptId, cancelled: true, removed: true });
  c = await restart({ keepHome: true });
  await c.request("session/load", { sessionId: b, cwd: tb!.home, mcpServers: [] });
  expect(c.events(b, "dequeued").map(e => e.event.promptId)).toEqual([sent[1].promptId]);
  await ask(c, b, "echo GO");
  await c.waitFor(() => c.text(b).includes("THREE"));
  await idle(c, b);
  expect(c.text(b)).toMatch(/GO.*ONE.*THREE/);
  expect(c.text(b)).not.toContain("TWO");
});

it("holds messages after a turn that ended without finishing, and refuses ones whose sender lost access", async () => {
  const { c, a, b, queue } = await pair();
  const refused = ask(c, b, "refuse");
  await refused;
  const first = ask(c, b, "slow 15");
  await working(c, b);
  await queue("refuse");
  await queue("echo LATER");
  await first;
  await c.waitFor(() => c.updates(b).some(u => u.update._meta?.codeaw?.held === "failed"));
  await idle(c, b);
  expect(c.text(b)).not.toContain("LATER");
  const { manager } = tb!.bridge, chats = (manager as any).sessions;
  chats.get(a).meta.cwd += "-elsewhere";
  const held = manager.listRuns({ sessionId: b }).runs[0];
  await c.request("_codeaw/session/release_prompt", { sessionId: b, promptId: held.promptId });
  await c.waitFor(() => manager.listRuns({ sessionId: b }).runs[0].state === "failed");
  expect(c.text(b)).not.toContain("LATER");
  expect(c.events(b, "error").at(-1).event.message).toContain("no longer has access");
});

it("never waits for a worker slot that cannot come, and takes the one its effort needs", async () => {
  await start({ runtime: { workers: 2, highWorkers: 0 } });
  const c = await connect(), b = (await newFakeSession(c, tb!.home)).sessionId;
  const { runs, sessions } = tb!.bridge.manager as any, meta = sessions.get(b).meta;
  const bridge = "b_" + "0".repeat(32), links = { parentRunId: `${bridge}/${randomUUID()}`, peerSourceSessionId: `${bridge}/x:y` };
  const create = (high: boolean) => runs.create(meta, randomUUID(), "delegated", links, high, links.peerSourceSessionId, undefined, { hash: "x", payload: {} });
  expect(() => create(true)).toThrow("no such worker");
  const id = create(false);
  expect(runs.hasSlot(id, false)).toBe(true);
  runs.start(id, runs.get(id).promptId);
  expect(() => runs.effort(id, true)).toThrow("High reasoning");
});

it("waits while another app works on the idle chat, and takes in what it wrote before starting", async () => {
  const { c, b, queue, follow } = await pair();
  const manager = tb!.bridge.manager as any;
  let busy = true;
  vi.spyOn(manager, "desktopHolder").mockImplementation(() => busy ? { busy } : undefined);
  await queue("echo AFTER_APP");
  expect(await follow()).toMatchObject({ state: "idle", queue: [{ status: "queued" }] });
  await new Promise(r => setTimeout(r, 2300));
  expect(c.text(b)).toBe("");
  // The app's turn is over, and its messages have to be read first.
  busy = false;
  let moved = true;
  vi.spyOn(manager, "passive").mockReturnValue(true);
  vi.spyOn(manager, "movedElsewhere").mockImplementation(() => moved ? { settled: true, at: new Date().toISOString() } : undefined);
  const catchUp = vi.spyOn(manager, "catchUp").mockImplementation(async () => { expect(c.text(b)).toBe(""); moved = false; return true; });
  await c.waitFor(() => c.text(b).includes("AFTER_APP"), 10_000);
  expect(catchUp).toHaveBeenCalledOnce();
});

it("remembers a stop whatever the turn then reports, and holds work sent after a turn that was refused", async () => {
  const { c, b, queue } = await pair();
  const { runs } = tb!.bridge.manager as any;
  const first = ask(c, b, "slow 200");
  await working(c, b);
  await c.notify("session/cancel", { sessionId: b });
  await first;
  const [run] = tb!.bridge.manager.listRuns({ sessionId: b }).runs;
  for (const state of ["interrupted", "failed", "completed"]) expect(runs.deliveries.stoppedSince({ ...run, state })).toBe(true);
  await ask(c, b, "refuse");
  expect(runs.deliveries.stoppedSince(tb!.bridge.manager.listRuns({ sessionId: b }).runs[0])).toBe(false);
  expect(await queue("echo LATER")).toMatchObject({ status: "held" });
});

it("drops a message that waits for a worker slot when the stop of the turn before it arrives late", async () => {
  const { c, b, queue } = await pair();
  const { runs } = tb!.bridge.manager as any;
  const first = ask(c, b, "slow 15");
  await working(c, b);
  const [before] = tb!.bridge.manager.listRuns({ sessionId: b }).runs;
  const { promptId } = await queue("echo NEVER");
  let free = false;
  vi.spyOn(runs, "hasSlot").mockImplementation(() => free);
  await first;
  await c.request("_codeaw/runs/cancel", { sessionId: b, runId: before.runId });
  free = true;
  await new Promise(r => setTimeout(r, 2300));
  expect(c.text(b)).not.toContain("NEVER");
  expect(runs.find(b, promptId).state).toBe("cancelled");
});

it("does not send a message again whose start was cut off, and keeps noticing another app after logging", async () => {
  await start({ keepHome: true });
  let c = await connect();
  const a = (await newFakeSession(c, tb!.home)).sessionId, b = (await newFakeSession(c, tb!.home)).sessionId;
  void ask(c, b, "slow 300").catch(() => undefined);
  await working(c, b);
  const { promptId } = await call(a, "steer_conversation", { sessionId: b, message: "echo TWICE", delivery: "after_turn" });
  (tb!.bridge.manager as any).appendEvent((tb!.bridge.manager as any).sessions.get(b), { type: "dequeued", promptId });
  c = await restart({ keepHome: true });
  const manager = tb!.bridge.manager as any;
  expect(manager.runs.find(b, promptId).state).toBe("interrupted");
  const s = manager.sessions.get(b) ?? manager.requireLoaded(b), at = new Date(Date.parse(s.meta.updatedAt) + 3_600_000).toISOString();
  vi.spyOn(manager, "passive").mockReturnValue(true);
  vi.spyOn(manager.native, "lastTurn").mockReturnValue({ at, settled: true });
  manager.noteUnread(s);
  s.meta.updatedAt = new Date(Date.parse(at) + 1).toISOString();
  expect(manager.movedElsewhere(s)).toBeTruthy();
});

it("records a stop of work that only waits, and one of a turn paused by its quota", async () => {
  const { c, b, queue } = await pair();
  const manager = tb!.bridge.manager as any;
  const slots = vi.spyOn(manager.runs, "hasSlot").mockReturnValue(false);
  const first = ask(c, b, "slow 10");
  await working(c, b);
  const [known] = manager.listRuns({ sessionId: b }).runs;
  await queue("echo NEVER");
  await first;
  await c.notify("session/cancel", { sessionId: b });
  await c.waitFor(() => c.events(b, "dequeued").some(e => e.event.cancelled));
  await expect(queue("echo NEVER", { promptId: known.promptId })).rejects.toThrow("stopped");
  slots.mockRestore();

  await ask(c, b, "crash").catch(() => undefined);
  const { promptId, runId } = await queue("echo NEVER");
  const [paused] = manager.listRuns({ sessionId: b }).runs.filter((r: any) => r.promptId !== promptId);
  vi.spyOn(manager.runs, "cancelTree").mockReturnValue([{ ...paused, state: "paused" }]);
  await c.request("_codeaw/runs/cancel", { sessionId: b, runId: paused.runId });
  expect(manager.runs.get(runId).state).toBe("cancelled");
});

it("waits for another app's unfinished turn, and holds messages when the chat cannot be read again", async () => {
  const { c, b, queue } = await pair();
  const manager = tb!.bridge.manager as any;
  await ask(c, b, "echo START");
  let settled = false;
  vi.spyOn(manager, "passive").mockReturnValue(true);
  vi.spyOn(manager, "movedElsewhere").mockImplementation(() => ({ settled, at: new Date().toISOString() }));
  const rebuild = vi.spyOn(manager, "rebuild").mockRejectedValue(new Error("unreadable"));
  const { promptId } = await queue("echo SENT");
  await new Promise(r => setTimeout(r, 300));
  expect(rebuild).not.toHaveBeenCalled();
  expect(c.updates(b).some(u => u.update._meta?.codeaw?.held)).toBe(false);
  settled = true;
  await c.waitFor(() => c.updates(b).some(u => u.update._meta?.codeaw?.held === "failed"));
  expect(c.text(b)).not.toContain("SENT");
  await c.request("_codeaw/session/release_prompt", { sessionId: b, promptId });
  await c.waitFor(() => c.text(b).includes("SENT"));
});
