import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { newFakeSession, promptText, rawLog, startTestBridge, TestClient, type TestBridge, type TestBridgeOptions } from "./helpers.js";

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
  const part = await follow({ order: "oldest", finalOnly: true, maxChars: 500 });
  expect(part.nextCursor).toMatch(/^f:/);
  const rest = await follow({ cursor: part.nextCursor });
  expect(part.messages[0].text + rest.messages[0].text).toBe(result.messages[0].text);
  const external = await tb!.bridge.manager.externalTranscript(b, { cursor: part.nextCursor }) as any;
  expect(external.messages[0].text).toBe(rest.messages[0].text);
  await expect(follow({ cursor: part.nextCursor, finalOnly: false })).rejects.toThrow("finalOnly");
});

it("records a late phone stop of the latest turn before an after-turn message has arrived", async () => {
  const { c, b, queue } = await pair();
  await ask(c, b, "echo FIRST");
  const [first] = tb!.bridge.manager.listRuns({ sessionId: b }).runs;
  const stop = () => c.request("_codeaw/runs/cancel", { sessionId: b, runId: first.runId });
  await stop();
  await expect(queue("echo STALE", { promptId: first.promptId })).rejects.toThrow("stopped");
  await expect(queue("echo STALE")).rejects.toThrow("stopped");
  await ask(c, b, "echo NEW");
  await stop(); // Stale cancellation must not fence the independent replacement.
  await queue("echo ALLOWED");
  await c.waitFor(() => c.text(b).includes("ALLOWED"));
  expect(c.text(b)).toBe("FIRSTNEWALLOWED");
});

it.each([true, false])("links an explicitly addressed late admission to the just-finished turn (started: %s)", async started => {
  const { c, b, queue } = await pair();
  const { manager } = tb!.bridge;
  await ask(c, b, "echo FIRST");
  const [first] = manager.listRuns({ sessionId: b }).runs;
  if (!started) vi.spyOn((manager as any).runs, "hasSlot").mockReturnValue(false);
  const later = await queue("slow 300", { promptId: first.promptId });
  expect(manager.runDetails(later).run.state).toBe(started ? "running" : "queued");
  await c.request("_codeaw/runs/cancel", { sessionId: b, runId: first.runId });
  await c.waitFor(() => manager.runDetails(later).run.state === "cancelled");
  expect(manager.runDetails(later).run.attempt).toBe(Number(started));
});

it("records a whole-chat session/cancel even with nothing visible to stop", async () => {
  const { c, b, queue } = await pair();
  await ask(c, b, "echo DONE");
  const m = tb!.bridge.manager as any, [last] = m.listRuns({ sessionId: b }).runs;
  await c.notify("session/cancel", { sessionId: b });
  await c.waitFor(() => m.runs.deliveries.chatStoppedSince(b, last.runId));
  await expect(queue("echo DELAYED", { promptId: last.promptId })).rejects.toThrow("stopped");
  await expect(queue("echo DELAYED")).rejects.toThrow("stopped");
  await ask(c, b, "echo NEW");
  await c.request("session/close", { sessionId: b });
  await queue("echo ALLOWED");
  await c.waitFor(() => c.text(b).includes("ALLOWED"));
  expect(c.text(b)).not.toContain("DELAYED");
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

it("fences a delayed phone stop before a worker slot can become available in the same tick", async () => {
  const { c, b, queue } = await pair(), m = tb!.bridge.manager as any;
  const first = ask(c, b, "slow 10");
  await working(c, b);
  const [before] = m.listRuns({ sessionId: b }).runs;
  const slots = vi.spyOn(m.runs, "hasSlot").mockReturnValue(false);
  const row = await queue("slow 200");
  await first;
  const stopping = m.cancelRun({ sessionId: b, runId: before.runId }, true);
  slots.mockRestore();
  m.startNext(m.sessions.get(b));
  await stopping;
  expect(m.runs.get(row.runId)).toMatchObject({ state: "cancelled", attempt: 0 });
});

it("does not send a message again after the start transaction committed, and keeps noticing another app after logging", async () => {
  await start({ keepHome: true });
  let c = await connect();
  const a = (await newFakeSession(c, tb!.home)).sessionId, b = (await newFakeSession(c, tb!.home)).sessionId;
  void ask(c, b, "slow 300").catch(() => undefined);
  await working(c, b);
  const { runId, promptId } = await call(a, "steer_conversation", { sessionId: b, message: "echo TWICE", delivery: "after_turn" });
  expect((tb!.bridge.manager as any).runs.start(runId, promptId)).toBe(runId);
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

it("honours explicit FIFO behind a waiting worker, but lets auto go first", async () => {
  const { c, b, queue } = await pair({ steering: true });
  const manager = tb!.bridge.manager as any;
  const slots = vi.spyOn(manager.runs, "hasSlot").mockReturnValue(false);
  const first = await queue("echo WORKER");
  const device = c.request("session/prompt", promptText(b, "echo DEVICE", { delivery: "queue" }));
  await c.waitFor(() => manager.listRuns({ sessionId: b }).runs.length === 2);
  expect(manager.listRuns({ sessionId: b }).runs.map((r: any) => r.state)).toEqual(["queued", "queued"]);
  expect(c.text(b)).toBe("");
  await c.request("session/prompt", promptText(b, "echo AUTO", { delivery: "auto" }));
  expect(c.text(b)).toBe("AUTO");
  slots.mockRestore();
  manager.startNext(manager.sessions.get(b));
  expect((await device).stopReason).toBe("end_turn");
  expect(c.text(b)).toBe("AUTOWORKERDEVICE");
  expect(c.events(b, "dequeued")[0].event.promptId).toBe(first.promptId);
});

it("checks the last executed worker, not the last admitted prompt, before allowing idle delegation", async () => {
  const { c, a, b, queue } = await pair();
  await ask(c, b, "refuse");
  expect(await queue("echo WORKER")).toMatchObject({ status: "held" });
  await ask(c, b, "echo USER");
  await c.waitFor(() => c.text(b).includes("WORKER"));
  await idle(c, b);
  expect(c.text(b)).toBe("USERWORKER");
  await expect(call(b, "continue_conversation", { sessionId: a, message: "echo SECOND_HOP" })).rejects.toThrow("new source turn");
  await ask(c, b, "echo FRESH");
  await call(b, "continue_conversation", { sessionId: a, message: "echo ALLOWED" });
  await c.waitFor(() => c.text(a).includes("ALLOWED"));
  expect(c.text(a)).toBe("ALLOWED");
});

it("keeps an explicit queue behind a held message until release, without blocking auto", async () => {
  const { c, b, queue } = await pair();
  await ask(c, b, "refuse");
  const first = await queue("echo HELD");
  const next = c.request("session/prompt", promptText(b, "echo QUEUED", { delivery: "queue" }));
  await c.waitFor(() => c.events(b, "state").at(-1).event.queued === 1);
  expect(c.text(b)).toBe("");
  expect(first.status).toBe("held");
  await ask(c, b, "echo AUTO");
  await next;
  expect(c.text(b)).toBe("AUTOHELDQUEUED");
});

it("keeps send-now available when an earlier explicit FIFO prompt prevents release", async () => {
  const { c, b, queue, follow } = await pair();
  await ask(c, b, "refuse");
  const head = await queue("echo HEAD");
  const device = c.request("session/prompt", promptText(b, "echo DEVICE", { delivery: "queue" }));
  await c.waitFor(() => c.events(b, "state").at(-1).event.queued === 1);
  const later = await queue("echo LAST");
  const release = (promptId: string) => c.request("_codeaw/session/release_prompt", { sessionId: b, promptId });
  expect(await release(later.promptId)).toEqual({ released: false, reason: "blocked" });
  expect((await follow()).queue).toMatchObject([{ status: "held" }, { promptId: later.promptId, status: "held" }]);
  expect(c.text(b)).toBe("");
  expect(await release(head.promptId)).toEqual({ released: true });
  await device;
  await c.waitFor(() => c.text(b).includes("LAST"));
  expect(c.text(b)).toBe("HEADDEVICELAST");
});

it("queues an explicit device prompt without opening another app's busy chat and drains it when the head is withdrawn", async () => {
  const { c, b, queue } = await pair();
  const manager = tb!.bridge.manager as any;
  let busy = true;
  vi.spyOn(manager, "desktopHolder").mockImplementation(() => busy ? { busy } : undefined);
  const first = await queue("echo NEVER");
  const device = c.request("session/prompt", promptText(b, "echo DEVICE", { delivery: "queue" }));
  device.catch(() => undefined);
  await c.waitFor(() => manager.sessions.get(b).queued === 2);
  expect(await c.request("_codeaw/session/remove_prompt", { sessionId: b, promptId: first.promptId })).toEqual({ removed: true });
  manager.startNext(manager.sessions.get(b));
  expect(manager.sessions.get(b).turn).toBeUndefined();
  busy = false;
  manager.startNext(manager.sessions.get(b));
  expect((await device).stopReason).toBe("end_turn");
  expect(c.text(b)).toBe("DEVICE");
});

it("keeps an implicitly queued device input visible through native reload and never dispatches it into a busy writer", async () => {
  const { c, b, queue, follow } = await pair();
  const m = tb!.bridge.manager as any, s = m.sessions.get(b);
  const first = ask(c, b, "slow 14");
  await working(c, b);
  const head = await queue("echo NEVER");
  const promptId = randomUUID();
  const device = c.request("session/prompt", promptText(b, "echo DEVICE", { clientPromptId: promptId }));
  await c.waitFor(() => s.queue.length === 2);
  let busy = true;
  vi.spyOn(m, "desktopHolder").mockImplementation(() => busy ? { busy } : undefined);
  await first;
  expect(m.removePrompt({ sessionId: b, promptId: head.promptId })).toEqual({ removed: true });
  m.startNext(s);
  expect(s.turn).toBeUndefined();
  expect(m.runs.find(b, promptId).attempt).toBe(0);
  vi.spyOn(m.native, "lastTurn").mockReturnValue({ at: new Date(Date.now() + 2_000).toISOString(), settled: true });
  const reload = vi.spyOn(m, "catchUp");
  busy = false;
  m.startNext(s);
  expect((await device).stopReason).toBe("end_turn");
  expect(reload).toHaveBeenCalledOnce();
  expect(rawLog(tb!, b).filter(e => e.params.update?._meta?.codeaw?.promptId === promptId)
    .map(e => e.params.update.content.text)).toEqual(["echo DEVICE"]);
  expect((await follow({ promptId })).messages.map((item: any) => item.text)).toEqual(["echo DEVICE", "DEVICE"]);
  expect(c.text(b)).not.toContain("NEVER");
});

it("limits a delegator's stop to its own work and preserves other senders, questions and the user's answer", async () => {
  const { c, a, b, queue } = await pair();
  const third = (await newFakeSession(c, tb!.home)).sessionId;
  const { manager } = tb!.bridge;
  const question = (text: string) => manager.mcpAskLater(b, text, { responseDelivery: "after_turn", expiresInMinutes: 30 }).questionId;
  const previous = ask(c, b, "slow 10");
  await working(c, b);
  const prior = question("Keep this open?");
  await previous;
  const active = await call(a, "continue_conversation", { sessionId: b, message: "slow 300" });
  const own = await queue("echo OWN");
  const other = await call(third, "steer_conversation", { sessionId: b, message: "echo OTHER", delivery: "after_turn" });
  const open = question("Should be withdrawn?");
  const answered = question("Already answered?");
  manager.answerQuestion({ id: "user", deviceName: "phone" } as any, { questionId: answered, action: "accept", answer: "KEEP" });
  const [answer] = manager.listRuns({ sessionId: b }).runs;
  expect(answer.originRunId).toBe(active.runId);
  await expect(call(a, "cancel_conversation", { sessionId: b, promptId: other.promptId })).rejects.toThrow("No matching");
  expect(await call(a, "cancel_conversation", { sessionId: b, promptId: active.promptId })).toMatchObject({ droppedQueued: 1 });
  await idle(c, b);
  const state = (id: string) => manager.runDetails({ sessionId: b, runId: id }).run.state;
  expect(state(own.runId)).toBe("cancelled");
  expect(state(other.runId)).toBe("queued");
  expect(state(answer.runId)).toBe("queued");
  expect((await call(third, "follow_conversation", { sessionId: b })).queue).toMatchObject([{ status: "held", promptId: other.promptId }]);
  expect((await call(b, "user_questions", {})).questions).toEqual(expect.arrayContaining([
    expect.objectContaining({ questionId: prior, status: "pending" }),
    expect.objectContaining({ questionId: open, status: "cancelled", reason: "stopped" }),
    expect.objectContaining({ questionId: answered, status: "answered", answer: "KEEP", delivery: "held" }),
  ]));
  expect(c.text(b)).not.toMatch(/OTHER|KEEP|OWN/);
  const later = await call(third, "steer_conversation", { sessionId: b, message: "echo LATER", delivery: "after_turn" });
  expect(later.status).toBe("held");
  await call(third, "cancel_conversation", { sessionId: b, promptId: later.promptId });
  await ask(c, b, "echo RESUME");
  await c.waitFor(() => c.text(b).includes("Answer: KEEP"));
  await idle(c, b);
  expect(c.text(b)).toMatch(/RESUMEOTHER.*Answer: KEEP/s);
  expect(c.text(b)).not.toContain("OWN");
  expect(state(answer.runId)).toBe("completed");
  await c.notify("session/cancel", { sessionId: b });
  await c.waitFor(() => manager.inbox().pending.length === 0);
});

it("does not let the original delegator cancel or steer the turn started by a user's answer", async () => {
  const { c, a, b, follow } = await pair({ steering: true });
  const { manager } = tb!.bridge;
  const active = await manager.startDelegatedConversation(a, b, "slow 8");
  const { questionId } = manager.mcpAskLater(b, "Continue?", { responseDelivery: "after_turn", expiresInMinutes: 30 });
  await active.done;
  const agent = tb!.bridge.registry.get("fake"), request = agent.request.bind(agent);
  vi.spyOn(agent, "request").mockImplementation(((method: string, params: any) => request(method, method === "session/prompt"
    ? { ...params, prompt: [{ type: "text", text: "slow 15" }] } : params)) as any);
  manager.answerQuestion({ id: "x", deviceName: "phone" } as any, { questionId, action: "accept", answer: "go" });
  await c.waitFor(() => c.text(b).endsWith("0 ") || c.text(b).includes("7 0 "));
  const page = await follow();
  expect(page.activePromptId).toBeTruthy();
  expect(page.canSteer).toBe(false);
  expect(page.actions).not.toContain("cancel_turn");
  await expect(call(a, "cancel_conversation", { sessionId: b, promptId: page.activePromptId })).rejects.toThrow("No matching");
  await idle(c, b);
  expect(manager.listRuns({ sessionId: b }).runs[0]).toMatchObject({ state: "completed", originRunId: active.runId });
});

it("a direct user stop of a delegated turn still withdraws all waiting messages, answers and open questions", async () => {
  const { c, a, b, queue } = await pair();
  const { manager } = tb!.bridge;
  const other = (await newFakeSession(c, tb!.home)).sessionId;
  const active = await manager.startDelegatedConversation(a, b, "slow 300");
  const ask = (text: string) => manager.mcpAskLater(b, text, { responseDelivery: "after_turn", expiresInMinutes: 30 }).questionId;
  const pending = ask("Still open?"), answered = ask("Already answered?");
  await queue("echo OWN");
  await manager.mcpQueueMessage(other, b, "echo OTHER");
  manager.answerQuestion({ id: "x", deviceName: "phone" } as any, { questionId: answered, action: "accept", answer: "answer" });
  await c.request("_codeaw/runs/cancel", { sessionId: b, runId: active.runId });
  await active.done;
  expect(manager.listRuns({ sessionId: b }).runs.map(r => r.state)).toEqual(Array(4).fill("cancelled"));
  expect(manager.mcpListQuestions(b).questions).toMatchObject([
    { questionId: answered, status: "answered", answer: "answer", delivery: "cancelled" },
    { questionId: pending, status: "cancelled" },
  ]);
});

it.each([
  { wholeChat: false, outcome: "promptRequired", stop: "delegator" },
  { wholeChat: true, outcome: "promptRequired", stop: "delegator" },
  { wholeChat: false, outcome: "cancelled", stop: "delegator" }, // Companion aborted before consuming the insertion.
  { wholeChat: false, outcome: "promptRequired", stop: "timeout" },
  { wholeChat: true, outcome: "promptRequired", stop: "timeout" },
])("late steering $outcome respects a $stop and a subsequent user stop (whole chat: $wholeChat)", async ({ wholeChat, outcome, stop }) => {
  const { c, a, b } = await pair({ steering: true });
  const { manager, registry } = tb!.bridge;
  const active = await manager.startDelegatedConversation(a, b, "slow 200");
  await working(c, b);
  const agent = registry.get("fake"), request = agent.request.bind(agent);
  if (outcome === "cancelled") agent.cancelSteering = () => false;
  let refuse!: () => void;
  vi.spyOn(agent, "request").mockImplementation(((method: string, params: any) => method === "_session/steering"
    ? new Promise(resolve => { refuse = () => resolve({ outcome }); }) : request(method, params)) as any);
  const { questionId } = manager.mcpAskLater(b, "Which?", { responseDelivery: "auto", expiresInMinutes: 30 });
  manager.answerQuestion({ id: "x", deviceName: "test" } as any, { questionId, action: "accept", answer: "LATE" });
  const delivery = () => manager.mcpListQuestions(b).questions[0].delivery;
  expect(delivery()).toBe("attempting");
  if (stop === "timeout") {
    const control = (manager as any).sessions.get(b).turn.control;
    control.arm(Date.now() + 10, () => void manager.cancelRun({ sessionId: b, runId: active.runId }, "timeout"));
  } else await manager.mcpCancelConversation(a, b, active.promptId);
  await active.done;
  if (wholeChat) await manager.cancel({} as any, { sessionId: b });
  refuse();
  await c.waitFor(() => delivery() !== "attempting");
  expect(delivery()).toBe(wholeChat ? "cancelled" : "held");
  await ask(c, b, "echo RESUME");
  if (!wholeChat) await c.waitFor(() => c.text(b).includes("Answer: LATE"));
  await idle(c, b);
  expect(c.text(b).match(/Answer: LATE/g) ?? []).toHaveLength(wholeChat ? 0 : 1);
  expect(manager.mcpListQuestions(b).questions[0].answer).toBe("LATE");
});

it.each(["user", "delegator"])("checks a newer turn's durable %s stop before an older rejected answer can start its fallback", async who => {
  const { c, a, b } = await pair({ steering: true });
  const { manager, registry } = tb!.bridge;
  const first = ask(c, b, "slow 10");
  await working(c, b);
  const agent = registry.get("fake"), request = agent.request.bind(agent);
  let refuse!: () => void;
  vi.spyOn(agent, "request").mockImplementation(((method: string, params: any) => method === "_session/steering"
    ? new Promise(resolve => { refuse = () => resolve({ outcome: "promptRequired" }); }) : request(method, params)) as any);
  const { questionId } = manager.mcpAskLater(b, "Which?", { responseDelivery: "auto", expiresInMinutes: 30 });
  manager.answerQuestion({ id: "x", deviceName: "test" } as any, { questionId, action: "accept", answer: "LATE" });
  await first;
  const length = c.text(b).length;
  if (who === "user") {
    const second = ask(c, b, "slow 200");
    await working(c, b, length);
    const [run] = manager.listRuns({ sessionId: b }).runs;
    await c.request("_codeaw/runs/cancel", { sessionId: b, runId: run.runId });
    await second;
  } else {
    const second = await manager.startDelegatedConversation(a, b, "slow 200");
    await working(c, b, length);
    await manager.mcpCancelConversation(a, b, second.promptId);
    await second.done;
  }
  refuse();
  await c.waitFor(() => manager.mcpListQuestions(b).questions[0].delivery !== "attempting");
  expect(manager.mcpListQuestions(b).questions[0]).toMatchObject({ delivery: who === "user" ? "cancelled" : "held", answer: "LATE" });
  expect(manager.listRuns({ sessionId: b }).runs.filter(r => r.attempt > 0)).toHaveLength(2);
});

it.each(["pending", "handoff", "replacement"])("a late stop fences an in-flight answer without stopping an independent replacement: %s", async phase => {
  const replacement = phase === "replacement";
  const { c, b } = await pair({ steering: true });
  const { manager, registry } = tb!.bridge;
  const first = ask(c, b, "slow 10");
  await working(c, b);
  const [target] = manager.listRuns({ sessionId: b }).runs;
  const agent = registry.get("fake"), request = agent.request.bind(agent);
  let refuse!: () => void;
  vi.spyOn(agent, "request").mockImplementation(((method: string, params: any) => method === "_session/steering"
    ? new Promise(resolve => { refuse = () => resolve({ outcome: "promptRequired" }); }) : request(method, params)) as any);
  const { questionId } = manager.mcpAskLater(b, "Older?", { responseDelivery: "auto", expiresInMinutes: 30 });
  manager.answerQuestion({ id: "x", deviceName: "test" } as any, { questionId, action: "accept", answer: "LATE" });
  await first;
  const length = c.text(b).length;
  const next = replacement ? ask(c, b, "slow 12") : undefined;
  if (next) await working(c, b, length);
  if (phase === "handoff") {
    // The agent just responded, but the continuation that would create a run has not executed.
    refuse();
    await Promise.resolve();
    await manager.cancelRun({ sessionId: b, runId: target.runId }, true);
  } else {
    await c.request("_codeaw/runs/cancel", { sessionId: b, runId: target.runId });
    refuse();
  }
  await c.waitFor(() => manager.mcpListQuestions(b).questions[0].delivery !== "attempting");
  if (next) expect(await next).toMatchObject({ stopReason: "end_turn" });
  else expect((manager as any).runs.deliveries.chatStoppedSince(b, target.runId)).toBe(true);
  expect(manager.mcpListQuestions(b).questions[0]).toMatchObject({ delivery: "cancelled", answer: "LATE" });
  expect(manager.listRuns({ sessionId: b }).runs).toHaveLength(replacement ? 2 : 1);
});

it("the same late stop still reaches a refused answer that started just before the stop arrived", async () => {
  const { c, b } = await pair({ steering: true });
  const { manager, registry } = tb!.bridge, m = manager as any;
  const first = ask(c, b, "slow 8");
  await working(c, b);
  const [target] = manager.listRuns({ sessionId: b }).runs;
  const agent = registry.get("fake"), request = agent.request.bind(agent);
  let refuse!: () => void;
  vi.spyOn(agent, "request").mockImplementation(((method: string, params: any) => {
    if (method === "_session/steering") return new Promise(resolve => { refuse = () => resolve({ outcome: "promptRequired" }); });
    return request(method, method === "session/prompt" ? { ...params, prompt: [{ type: "text", text: "slow 200" }] } : params);
  }) as any);
  const { questionId } = manager.mcpAskLater(b, "Older?", { responseDelivery: "auto", expiresInMinutes: 30 });
  manager.answerQuestion({ id: "x", deviceName: "test" } as any, { questionId, action: "accept", answer: "LATE" });
  await first;
  refuse();
  await c.waitFor(() => m.sessions.get(b).turn?.dispatched);
  const [answer] = manager.listRuns({ sessionId: b }).runs;
  expect(answer.runId).not.toBe(target.runId);
  await c.request("_codeaw/runs/cancel", { sessionId: b, runId: target.runId });
  await c.waitFor(() => manager.runDetails({ sessionId: b, runId: answer.runId }).run.state === "cancelled");
  expect(manager.mcpListQuestions(b).questions[0]).toMatchObject({ delivery: "cancelled", answer: "LATE" });
});

it("withdraws the original turn's refused answer from behind an independent replacement without stopping the replacement", async () => {
  const { c, b, queue } = await pair({ steering: true });
  const { manager, registry } = tb!.bridge;
  const first = ask(c, b, "slow 8");
  await working(c, b);
  const [target] = manager.listRuns({ sessionId: b }).runs;
  const agent = registry.get("fake"), request = agent.request.bind(agent);
  let refuse!: () => void;
  vi.spyOn(agent, "request").mockImplementation(((method: string, params: any) => method === "_session/steering"
    ? new Promise(resolve => { refuse = () => resolve({ outcome: "promptRequired" }); }) : request(method, params)) as any);
  const { questionId } = manager.mcpAskLater(b, "From A?", { responseDelivery: "auto", expiresInMinutes: 30 });
  manager.answerQuestion({ id: "x", deviceName: "test" } as any, { questionId, action: "accept", answer: "LATE" });
  await first;
  const length = c.text(b).length;
  const next = ask(c, b, "slow 20");
  await working(c, b, length);
  refuse();
  await c.waitFor(() => manager.mcpListQuestions(b).questions[0].delivery === "queued");
  const independent = await queue("echo OTHER");
  await c.request("_codeaw/runs/cancel", { sessionId: b, runId: target.runId });
  expect(manager.mcpListQuestions(b).questions[0]).toMatchObject({ delivery: "cancelled", answer: "LATE" });
  expect(manager.runDetails(independent).run.state).toBe("queued");
  expect(await next).toMatchObject({ stopReason: "end_turn" });
  await c.waitFor(() => c.text(b).includes("OTHER"));
  expect(c.text(b)).not.toContain("LATE");
});

it("stops a running refused insertion without withdrawing the replacement's queue or questions", async () => {
  const { c, b, queue, follow } = await pair({ steering: true });
  const { manager, registry } = tb!.bridge, m = manager as any;
  const first = ask(c, b, "slow 8");
  await working(c, b);
  const [target] = manager.listRuns({ sessionId: b }).runs;
  const agent = registry.get("fake"), request = agent.request.bind(agent);
  let refuse!: () => void;
  vi.spyOn(agent, "request").mockImplementation(((method: string, params: any) => {
    if (method === "_session/steering") return new Promise(resolve => { refuse = () => resolve({ outcome: "promptRequired" }); });
    if (method === "session/prompt" && params.prompt[0].text.includes("LATE")) params = { ...params, prompt: [{ type: "text", text: "slow 200" }] };
    return request(method, params);
  }) as any);
  const { questionId } = manager.mcpAskLater(b, "From A?", { responseDelivery: "auto", expiresInMinutes: 30 });
  manager.answerQuestion({ id: "x", deviceName: "test" } as any, { questionId, action: "accept", answer: "LATE" });
  await first;
  const length = c.text(b).length;
  const next = ask(c, b, "slow 30");
  await working(c, b, length);
  refuse();
  await c.waitFor(() => manager.mcpListQuestions(b).questions[0].delivery === "queued");
  const [answer] = manager.listRuns({ sessionId: b }).runs;
  const pending = manager.mcpAskLater(b, "From B?", { responseDelivery: "after_turn", expiresInMinutes: 30 }).questionId;
  const independent = await queue("echo OTHER");
  expect(await next).toMatchObject({ stopReason: "end_turn" });
  await c.waitFor(() => m.sessions.get(b).turn?.runId === answer.runId && m.sessions.get(b).turn.dispatched);
  await c.request("_codeaw/runs/cancel", { sessionId: b, runId: target.runId });
  await c.waitFor(() => m.runs.get(answer.runId).state === "cancelled");
  expect(manager.mcpListQuestions(b).questions).toEqual(expect.arrayContaining([
    expect.objectContaining({ questionId, delivery: "cancelled", answer: "LATE" }),
    expect.objectContaining({ questionId: pending, status: "pending" }),
  ]));
  expect((await follow()).queue).toMatchObject([{ promptId: independent.promptId, status: "held" }]);
  expect(m.runs.deliveries.chatStoppedSince(b, answer.runId)).toBe(false);
  expect(manager.releasePrompt(independent)).toEqual({ released: true });
  await c.waitFor(() => c.text(b).includes("OTHER"));
});

it("defers native replay until a late insertion has handed off its original answer bubble", async () => {
  const { c, b, follow } = await pair({ steering: true });
  const { manager, registry } = tb!.bridge, s = (manager as any).sessions.get(b);
  const first = ask(c, b, "slow 8");
  await working(c, b);
  const agent = registry.get("fake"), request = agent.request.bind(agent);
  let refuse!: () => void;
  vi.spyOn(agent, "request").mockImplementation(((method: string, params: any) => method === "_session/steering"
    ? new Promise(resolve => { refuse = () => resolve({ outcome: "promptRequired" }); }) : request(method, params)) as any);
  const { questionId } = manager.mcpAskLater(b, "Choice?", { responseDelivery: "auto", expiresInMinutes: 30 });
  manager.answerQuestion({ id: "x", deviceName: "test" } as any, { questionId, action: "accept", answer: "VISIBLE" });
  await first;
  const epoch = s.meta.epoch;
  await expect(manager.reimport(b)).rejects.toThrow("busy");
  expect(s.meta.epoch).toBe(epoch);
  refuse();
  await c.waitFor(() => c.text(b).includes("Answer: VISIBLE"));
  await idle(c, b);
  const answers = (await follow({ role: "user" })).messages.filter((item: any) => item.answerTo === questionId);
  expect(answers).toMatchObject([{ text: expect.stringContaining("Answer: VISIBLE") }]);
  expect(rawLog(tb!, b).filter(e => e.params.update?._meta?.codeaw?.answer?.questionId === questionId)).toHaveLength(1);
  expect((await manager.reimport(b)).epoch).not.toBe(epoch);
});

it("an explicit user stop during provider timeout cancellation still withdraws every applicable delivery and question", async () => {
  const { c, a, b, queue } = await pair();
  const { manager, registry } = tb!.bridge, m = manager as any;
  const active = await manager.startDelegatedConversation(a, b, "slow 300");
  await working(c, b);
  const question = (text: string) => manager.mcpAskLater(b, text, { responseDelivery: "after_turn", expiresInMinutes: 30 }).questionId;
  const pending = question("Not answered?"), answer = question("Answered?");
  const queued = await queue("echo NEVER");
  manager.answerQuestion({ id: "x", deviceName: "phone" } as any, { questionId: answer, action: "accept", answer: "NEVER" });
  const agent = registry.get("fake");
  const notify = vi.spyOn(agent, "notify").mockResolvedValueOnce(undefined); // The first cancel has not stopped the provider yet.
  const control = m.sessions.get(b).turn.control;
  control.arm(Date.now() + 10, () => void manager.cancelRun({ sessionId: b, runId: active.runId }, "timeout"));
  await c.waitFor(() => control.timedOut && notify.mock.calls.length === 1);
  expect(manager.inbox().pending).toMatchObject([{ requestId: pending }]);
  expect(manager.runDetails(queued).run.state).toBe("queued");
  await c.notify("session/cancel", { sessionId: b });
  await active.done;
  expect(manager.inbox().pending).toEqual([]);
  expect(manager.mcpListQuestions(b).questions).toMatchObject([{ delivery: "cancelled" }, { status: "cancelled" }]);
  expect(manager.runDetails(queued).run.state).toBe("cancelled");
  expect(c.text(b)).not.toContain("NEVER");
});

it("does not expand a parent stop to the chat of its real quota-paused child", async () => {
  const { c, a, b } = await pair();
  const { manager } = tb!.bridge, m = manager as any;
  const other = (await newFakeSession(c, tb!.home)).sessionId;
  const question = (text: string) => manager.mcpAskLater(b, text, { responseDelivery: "after_turn", expiresInMinutes: 30 }).questionId;
  const previous = ask(c, b, "slow 8");
  await working(c, b);
  const pending = question("Previous question?"), answered = question("Previous answer?");
  await previous;
  const parent = ask(c, a, "slow 200");
  await working(c, a);
  const [root] = manager.listRuns({ sessionId: a }).runs;
  m.sessions.get(b).meta.configOptions.push({ id: "model", category: "model", currentValue: "gpt-fixture" });
  const child = await manager.startDelegatedConversation(a, b, "quota-failure");
  await expect(child.done).rejects.toThrow("quota");
  expect(manager.runDetails(child).run.state).toBe("paused");
  const slots = vi.spyOn(m.runs, "hasSlot").mockReturnValue(false);
  const unrelated = await manager.mcpQueueMessage(other, b, "echo OTHER");
  manager.answerQuestion({ id: "x", deviceName: "phone" } as any, { questionId: answered, action: "accept", answer: "PRESERVE" });
  await c.request("_codeaw/runs/cancel", { sessionId: a, runId: root.runId });
  await parent;
  expect(manager.runDetails(child).run).toMatchObject({ state: "cancelled", reason: "delegator" });
  expect(manager.runDetails(unrelated).run.state).toBe("queued");
  expect(manager.mcpListQuestions(b).questions).toEqual(expect.arrayContaining([
    expect.objectContaining({ questionId: pending, status: "pending" }),
    expect.objectContaining({ questionId: answered, answer: "PRESERVE", delivery: "held" }),
  ]));
  expect(m.runs.deliveries.chatStoppedSince(b, child.runId)).toBe(false);
  slots.mockRestore();
});

it("does not activate a native chat when a device opens it while its queue waits for an external turn", async () => {
  const { c, b, queue } = await pair();
  const m = tb!.bridge.manager as any, s = m.sessions.get(b);
  await m.releaseBackend(s);
  s.meta.origin = "native";
  s.meta.updatedAt = new Date(Date.now() - 20_000).toISOString();
  const at = new Date().toISOString();
  let settled = false;
  vi.spyOn(m.native, "lastTurn").mockImplementation(() => ({ at, settled }));
  // Adapters can finish reporting setup after the release; do not lose the external timestamp.
  m.onUpdate("fake", { sessionId: s.meta.backendId, update: { sessionUpdate: "available_commands_update", availableCommands: [] } });
  expect(m.store.readMeta(b).unread).toBe(true);
  const load = vi.spyOn(m, "ensureActive");
  await queue("echo AFTER");
  const tablet = await connect("tablet");
  await tablet.request("session/load", { sessionId: b, cwd: tb!.home, mcpServers: [] });
  m.startNext(s);
  expect(load).not.toHaveBeenCalled();
  expect(s.backendGen).toBe(0);
  expect(s.queued).toBe(1);
  const catchUp = vi.spyOn(m, "catchUp");
  settled = true;
  m.startNext(s);
  await c.waitFor(() => c.text(b).includes("AFTER"));
  expect(catchUp).toHaveBeenCalledOnce();
});

it("a live but stale backend waits for a terminal turn and reloads before dispatch", async () => {
  const { c, b, queue } = await pair();
  const m = tb!.bridge.manager as any, s = m.sessions.get(b);
  expect(s.backendGen).toBeGreaterThan(0);
  s.meta.updatedAt = new Date(Date.now() - 20_000).toISOString();
  const at = new Date().toISOString();
  let settled = false;
  vi.spyOn(m.native, "lastTurn").mockImplementation(() => ({ at, settled }));
  vi.spyOn(m, "desktopWroteSince").mockReturnValue(false);
  const release = vi.spyOn(m, "releaseBackend"), reload = vi.spyOn(m, "catchUp");
  const row = await queue("echo AFTER_TERMINAL");
  expect(row.status).toBe("queued");
  expect(m.store.readMeta(b).unread).toBe(true);
  expect(release).not.toHaveBeenCalled();
  expect(m.runs.get(row.runId).attempt).toBe(0);
  settled = true;
  m.startNext(s);
  await c.waitFor(() => c.text(b).includes("AFTER_TERMINAL"));
  expect(release).toHaveBeenCalled();
  expect(reload).toHaveBeenCalledOnce();
  expect(m.store.readMeta(b).unread).toBeUndefined();
});

it.each(["at admission", "after admission", "after existing transcript"])("detects an external turn inside the queue timestamp slack: %s", async timing => {
  const { c, b, queue } = await pair();
  const { manager } = tb!.bridge, m = manager as any, s = m.sessions.get(b);
  let position = timing === "at admission" ? { at: new Date(Date.now() + 200).toISOString(), settled: false }
    : timing === "after existing transcript" ? { at: new Date(Date.now() - 20_000).toISOString(), settled: true } : undefined;
  vi.spyOn(m.native, "lastTurn").mockImplementation(() => position);
  vi.spyOn(m, "desktopWroteSince").mockReturnValue(false);
  const slots = timing === "at admission" ? undefined : vi.spyOn(m.runs, "hasSlot").mockReturnValue(false);
  const row = await queue("echo ONLY_AFTER");
  expect(row.status).toBe("queued");
  if (slots) position = { at: new Date(Date.parse(s.meta.updatedAt) + 300).toISOString(), settled: false };
  slots?.mockRestore();
  m.startNext(s);
  expect(s.turn).toBeUndefined();
  expect(manager.runDetails(row).run.attempt).toBe(0);
  position = { ...position!, settled: true };
  const reload = vi.spyOn(m, "catchUp");
  m.startNext(s);
  await c.waitFor(() => c.text(b).includes("ONLY_AFTER"));
  expect(reload).toHaveBeenCalledOnce();
});

it("imports an already settled terminal turn just inside the clock slack before the first admission", async () => {
  const { c, b, queue } = await pair();
  const m = tb!.bridge.manager as any, s = m.sessions.get(b);
  await ask(c, b, "echo BASE");
  const at = new Date(Date.parse(s.meta.updatedAt) + 300).toISOString();
  vi.spyOn(m.native, "lastTurn").mockReturnValue({ at, settled: true });
  vi.spyOn(m, "desktopWroteSince").mockReturnValue(false);
  const request = vi.spyOn(tb!.bridge.registry.get("fake"), "request");
  await queue("echo AFTER");
  await c.waitFor(() => c.text(b).includes("AFTER"));
  const calls = request.mock.calls.map(([name]) => name);
  expect(calls.indexOf("session/load")).toBeGreaterThanOrEqual(0);
  expect(calls.indexOf("session/load")).toBeLessThan(calls.indexOf("session/prompt"));
  expect(calls.filter(name => name === "session/load")).toHaveLength(1);
});

it("keeps broadcasting real withdrawals and question decisions to existing subscribers when a staged import fails", async () => {
  const { c, b, queue } = await pair();
  const { manager, registry } = tb!.bridge, m = manager as any, s = m.sessions.get(b);
  const first = ask(c, b, "slow 7");
  await working(c, b);
  const { questionId } = manager.mcpAskLater(b, "During import?", { responseDelivery: "after_turn", expiresInMinutes: 30 });
  await first;
  await m.releaseBackend(s);
  vi.spyOn(m.native, "lastTurn").mockReturnValue({ at: new Date(Date.now() + 5000).toISOString(), settled: true });
  const agent = registry.get("fake"), request = agent.request.bind(agent);
  let fail: (() => void) | undefined;
  vi.spyOn(agent, "request").mockImplementation((async (method: string, params: any) => {
    if (method !== "session/load") return request(method, params);
    await new Promise<void>(resolve => { fail = resolve; });
    throw new Error("simulated reload failure");
  }) as any);
  const row = await queue("echo NEVER");
  await c.waitFor(() => !!fail);
  const epoch = s.meta.epoch;
  manager.removePrompt({ sessionId: b, promptId: row.promptId });
  manager.answerQuestion({ id: "tester", deviceName: "phone" } as any, { questionId, action: "accept", answer: "VISIBLE" });
  fail!();
  await c.waitFor(() => !s.catchingUp && c.updates(b).some(u => u.update._meta?.codeaw?.held));
  expect(s.meta.epoch).toBe(epoch);
  expect(c.events(b, "dequeued").filter(e => e.event.promptId === row.promptId && e.event.removed)).toHaveLength(1);
  expect(c.events(b, "elicitation_resolved").filter(e => e.event.requestId === questionId && e.event.answer === "VISIBLE")).toHaveLength(1);
  expect(c.text(b, "user_message_chunk").match(/Answer: VISIBLE/g)).toHaveLength(1);
});

it.each(["load", "write"])("retains history and the full queued input across a failed native %s and manual release", async failure => {
  const { c, b, queue, follow } = await pair();
  await ask(c, b, "echo ORIGINAL");
  const { manager, registry } = tb!.bridge, m = manager as any, s = m.sessions.get(b);
  await m.releaseBackend(s);
  const epoch = s.meta.epoch;
  vi.spyOn(m.native, "lastTurn").mockReturnValue({ at: new Date(Date.now() + 5000).toISOString(), settled: true });
  const agent = registry.get("fake"), request = agent.request.bind(agent);
  let attempts = 0;
  vi.spyOn(agent, "request").mockImplementation((async (method: string, params: any) => {
    if (method === "session/load") {
      attempts++;
      manager.onUpdate("fake", { sessionId: s.meta.backendId, update: { sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "PARTIAL-REPLAY" } } });
      if (failure === "load") throw new Error("simulated reload failure");
    }
    return request(method, params);
  }) as any);
  if (failure === "write") vi.spyOn(m.store, "replaceEntries").mockImplementation(() => { throw new Error("simulated replace failure"); });
  const row = await queue("echo PRESERVE_FULL");
  await c.waitFor(() => !s.catchingUp && s.queue[0]?.held === "failed");
  expect(s.meta.epoch).toBe(epoch);
  expect(manager.releasePrompt({ sessionId: b, promptId: row.promptId })).toEqual({ released: true });
  await c.waitFor(() => c.text(b).includes("PRESERVE_FULL"));
  await idle(c, b);
  expect(attempts).toBe(2);
  const log = rawLog(tb!, b);
  expect(log.filter(e => e.params.update?.sessionUpdate === "user_message_chunk").map(e => e.params.update.content.text).join(""))
    .toBe("echo ORIGINALecho PRESERVE_FULL");
  expect(JSON.stringify(log)).not.toContain("PARTIAL-REPLAY");
  expect((await follow({ promptId: row.promptId })).messages.map((message: any) => message.text)).toEqual(["echo PRESERVE_FULL", "PRESERVE_FULL"]);
  expect(manager.runDetails(row).run).toMatchObject({ state: "completed", attempt: 1 });
});

it.each(["holder", "newer-turn"])("checks ownership again when another app changes during asynchronous import: %s", async change => {
  const { c, b, queue } = await pair();
  const { manager, registry } = tb!.bridge, m = manager as any, s = m.sessions.get(b);
  await m.releaseBackend(s);
  const old = Date.now() - 10_000;
  s.meta.updatedAt = new Date(old - 5_000).toISOString();
  let position = { at: new Date(old).toISOString(), settled: true };
  let busy = false, loads = 0, sends = 0;
  vi.spyOn(m.native, "lastTurn").mockImplementation(() => position);
  vi.spyOn(m, "desktopHolder").mockImplementation(() => busy ? { busy } : undefined);
  const agent = registry.get("fake"), request = agent.request.bind(agent);
  vi.spyOn(agent, "request").mockImplementation((async (method: string, params: any) => {
    const result = await request(method, params);
    if (method === "session/load" && ++loads === 1) {
      if (change === "holder") busy = true;
      else position = { at: new Date().toISOString(), settled: false };
    }
    if (method === "session/prompt") sends++;
    return result;
  }) as any);
  const row = await queue("echo AFTER_SECOND");
  await c.waitFor(() => loads === 1 && !s.catchingUp);
  expect(manager.runDetails(row).run).toMatchObject({ attempt: 0, state: "queued" });
  expect(sends).toBe(0);
  if (change === "newer-turn") expect(m.store.readMeta(b).unread).toBe(true);
  busy = false;
  position = { ...position, settled: true };
  m.startNext(s);
  await c.waitFor(() => c.text(b).includes("AFTER_SECOND"));
  await idle(c, b);
  expect(loads).toBe(change === "holder" ? 1 : 2);
  expect(sends).toBe(1);
});

it.each(["answer", "message"])("waits for a Codex goal first discovered during cold activation of a queued %s", async kind => {
  const { c, b, queue } = await pair();
  const { manager, registry } = tb!.bridge, m = manager as any, s = m.sessions.get(b);
  let questionId: string | undefined;
  if (kind === "answer") {
    const previous = ask(c, b, "slow 6");
    await working(c, b);
    questionId = manager.mcpAskLater(b, "Later?", { responseDelivery: "after_turn", expiresInMinutes: 30 }).questionId;
    await previous;
  }
  await m.releaseBackend(s);
  const status = (type: string) => manager.onUpdate("fake", { sessionId: s.meta.backendId,
    update: { sessionUpdate: "session_info_update", _meta: { codex: { threadStatus: { type } } } } as any });
  const agent = registry.get("fake"), request = agent.request.bind(agent);
  let sends = 0;
  vi.spyOn(agent, "request").mockImplementation((async (method: string, params: any) => {
    if (method === "session/prompt") sends++;
    const result = await request(method, params);
    if (method === "session/resume") status("active");
    return result;
  }) as any);
  if (questionId) manager.answerQuestion({ id: "x", deviceName: "test" } as any, { questionId, action: "accept", answer: "LATER" });
  else await queue("echo LATER");
  await c.waitFor(() => !!s.turn?.autonomous?.thread);
  expect(sends).toBe(0);
  expect(m.runs.deliveries.pending()).toMatchObject([{ attempt: 0, state: "queued" }]);
  status("idle");
  await c.waitFor(() => c.text(b).includes("LATER"));
  await idle(c, b);
  expect(sends).toBe(1);
});

it("long-polls autonomous turns until their actual completion", async () => {
  const { c, a, b } = await pair();
  const { manager } = tb!.bridge, s = (manager as any).sessions.get(b);
  const status = (type: string) => manager.onUpdate("fake", { sessionId: s.meta.backendId,
    update: { sessionUpdate: "session_info_update", _meta: { codex: { threadStatus: { type } } } } as any });
  status("active");
  await c.waitFor(() => !!s.turn?.autonomous);
  let returned = false;
  const reply = manager.mcpFollowConversation(a, b, { waitMs: 10_000 }).then(page => { returned = true; return page; });
  await new Promise(resolve => setImmediate(resolve));
  expect(returned).toBe(false);
  status("idle");
  expect(await reply).toMatchObject({ state: "idle", stopReason: "end_turn" });
});

it("a held message does not prevent passive history catch-up and survives the rebuilt log", async () => {
  const { c, b, queue } = await pair();
  const m = tb!.bridge.manager as any, s = m.sessions.get(b);
  await ask(c, b, "refuse");
  const held = await queue("echo FROM_HOLD");
  expect(held.status).toBe("held");
  await m.releaseBackend(s);
  const epoch = s.meta.epoch, at = new Date(Date.now() + 5_000).toISOString();
  vi.spyOn(m.native, "lastTurn").mockReturnValue({ at, settled: true });
  await m.follow();
  expect(s.meta.epoch).not.toBe(epoch);
  expect(s.backendGen).toBe(0);
  expect(m.runs.get(held.runId).attempt).toBe(0);
  const messages = rawLog(tb!, b).filter(e => e.params.update?._meta?.codeaw?.promptId === held.promptId);
  expect(messages.map(e => e.params.update.content.text)).toEqual(["echo FROM_HOLD"]);
  expect(messages[0].params.update._meta.codeaw.held).toBe("failed");
  m.releasePrompt({ sessionId: b, promptId: held.promptId });
  await c.waitFor(() => c.text(b).includes("FROM_HOLD"));
});

it("waits for the target's queued settings change to finish before dispatch", async () => {
  const { a, b, c, queue } = await pair({ modelSettings: true });
  const { manager, registry } = tb!.bridge;
  const source = ask(c, a, "slow 200");
  await working(c, a);
  const agent = registry.get("fake"), original = agent.request.bind(agent);
  let release: (() => void) | undefined;
  const dispatched: unknown[] = [];
  vi.spyOn(agent, "request").mockImplementation((async (method: string, params: any) => {
    if (method === "session/set_config_option") await new Promise<void>(resolve => { release = resolve; });
    if (method === "session/prompt") dispatched.push((manager as any).sessions.get(b).meta.configOptions.find((o: any) => o.id === "model").currentValue);
    return original(method, params);
  }) as any);
  const setting = manager.mcpSetSetting(a, "model", "deep", b);
  await c.waitFor(() => !!release);
  expect(await queue("echo DEEP")).toMatchObject({ status: "queued" });
  expect(dispatched).toEqual([]);
  release!();
  await setting;
  await c.waitFor(() => c.text(b).includes("DEEP"));
  expect(dispatched).toEqual(["deep"]);
  await c.notify("session/cancel", { sessionId: a });
  await source;
});

it("logs an explicit queue request exactly once when it arrives inside native replay", async () => {
  const { a, b, c, queue } = await pair();
  const m = tb!.bridge.manager as any, s = m.sessions.get(b);
  await m.releaseBackend(s);
  s.meta.updatedAt = new Date(Date.now() - 20_000).toISOString();
  vi.spyOn(m.native, "lastTurn").mockReturnValue({ at: new Date().toISOString(), settled: true });
  const agent = tb!.bridge.registry.get("fake"), original = agent.request.bind(agent);
  let resume: (() => void) | undefined;
  vi.spyOn(agent, "request").mockImplementation((async (method: string, params: any) => {
    if (method === "session/load") await new Promise<void>(resolve => { resume = resolve; });
    return original(method, params);
  }) as any);
  await queue("echo HEAD");
  await c.waitFor(() => !!resume);
  const promptId = randomUUID();
  const pending = c.request("session/prompt", promptText(b, "echo DURING", { clientPromptId: promptId, delivery: "queue" }));
  await c.waitFor(() => s.queue.some((q: any) => q.promptId === promptId));
  resume!();
  await pending;
  const rows = rawLog(tb!, b).filter(e => e.params.update?._meta?.codeaw?.promptId === promptId);
  expect(rows.map(r => r.params.update.content.text)).toEqual(["echo DURING"]);
  expect((await m.mcpFollowConversation(a, b, { promptId })).messages.map((item: any) => item.text)).toEqual(["echo DURING", "DURING"]);
});

it("preserves an unlabelled answer across queue-count events and ends it despite an open async form", async () => {
  const { a, b, c, queue, follow } = await pair();
  const { manager, registry } = tb!.bridge;
  const agent = registry.get("fake"), request = agent.request.bind(agent);
  let finish: (() => void) | undefined;
  vi.spyOn(agent, "request").mockImplementation(((method: string, params: any) => method === "session/prompt"
    ? new Promise(resolve => { finish = () => resolve({ stopReason: "end_turn" }); }) : request(method, params)) as any);
  const active = await manager.startDelegatedConversation(a, b, "work");
  await c.waitFor(() => !!finish);
  const say = (text: string) => manager.onUpdate("fake", { sessionId: b.slice(5),
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });
  say("whole ");
  const { questionId } = manager.mcpAskLater(b, "Background?", { responseDelivery: "after_turn", expiresInMinutes: 30 });
  manager.answerQuestion({ id: "x", deviceName: "phone" } as any, { questionId, action: "accept", answer: "Unrelated" });
  const [answer] = manager.listRuns({ sessionId: b }).runs;
  expect(manager.removePrompt({ sessionId: b, promptId: answer.promptId })).toEqual({ removed: true });
  const queued = await queue("echo NEVER");
  await manager.mcpCancelConversation(a, b, queued.promptId);
  say("answer");
  const abort = new AbortController();
  const form = manager.onElicitation("fake", { sessionId: b.slice(5), mode: "form", message: "Later?",
    requestedSchema: { type: "object", properties: {} }, _meta: { codeaw: { async: true } } } as any, abort.signal);
  await c.waitFor(() => c.events(b, "elicitation_request").length > 0);
  finish!();
  await active.done;
  const end = await follow({ cursor: active.cursor, promptId: active.promptId, finalOnly: true });
  expect(end.state).toBe("requires_action");
  expect(end.messages).toMatchObject([{ kind: "final", text: "whole answer" }]);
  expect(end.finalMessageId).toBe(end.messages[0].id);
  abort.abort();
  await form;
  expect((await follow({ promptId: active.promptId, finalOnly: true })).messages).toMatchObject([{ text: "whole answer" }]);
});

it("does not start an in-flight device prompt as a fallback after the user stopped the entire chat", async () => {
  const { c, b } = await pair({ steering: true });
  const first = ask(c, b, "slow 200");
  await working(c, b);
  const agent = tb!.bridge.registry.get("fake"), request = agent.request.bind(agent);
  let refuse: undefined | (() => void);
  vi.spyOn(agent, "request").mockImplementation(((method: string, params: any) => method === "_session/steering"
    ? new Promise(resolve => { refuse = () => resolve({ outcome: "promptRequired" }); }) : request(method, params)) as any);
  const pending = ask(c, b, "echo NEVER");
  await c.waitFor(() => !!refuse);
  await c.notify("session/cancel", { sessionId: b });
  await first;
  refuse!();
  expect(await pending).toMatchObject({ stopReason: "cancelled" });
  expect(c.text(b)).not.toContain("NEVER");
  expect(tb!.bridge.manager.listRuns({ sessionId: b }).runs).toHaveLength(1);
});

it("never borrows the previous finalMessageId for a failed, cancelled, empty or filtered turn", async () => {
  const { c, b, follow } = await pair();
  const send = (promptId: string, text: string) => c.request("session/prompt", promptText(b, text, { clientPromptId: promptId }));
  const cursor = (await follow()).nextCursor, first = randomUUID();
  await send(first, "echo FIRST");
  const page = await follow({ cursor, promptId: first });
  const final = page.messages.find((m: any) => m.kind === "final").id;
  expect(page.finalMessageId).toBe(final);
  expect(await follow({ cursor, role: "user" })).not.toHaveProperty("finalMessageId");
  expect(await follow({ cursor: page.nextCursor })).not.toHaveProperty("finalMessageId");
  for (const text of ["slow 200", "quota-failure", "slow -1"]) {
    const promptId = randomUUID(), before = (await follow()).nextCursor;
    const result = send(promptId, text);
    if (text === "slow 200") {
      await c.waitFor(() => c.text(b).includes("0 "));
      await c.notify("session/cancel", { sessionId: b });
      expect((await result).stopReason).toBe("cancelled");
    } else if (text === "quota-failure") await expect(result).rejects.toThrow("quota");
    else expect((await result).stopReason).toBe("end_turn");
    expect(await follow({ cursor: before, promptId, finalOnly: true })).toMatchObject({ messages: [] });
    expect(await follow({ cursor: before, promptId })).not.toHaveProperty("finalMessageId");
    expect(await follow({ cursor })).not.toHaveProperty("finalMessageId");
    expect(await follow({ cursor, promptId: first })).toHaveProperty("finalMessageId", final);
  }
  expect(await follow({ cursor, promptId: randomUUID() })).not.toHaveProperty("finalMessageId");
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

  // Exercise a real persisted quota pause instead of changing the state on a mocked tree.
  manager.sessions.get(b).meta.configOptions.push({ id: "model", category: "model", currentValue: "gpt-fixture" });
  await expect(ask(c, b, "quota-failure")).rejects.toThrow("quota");
  const { promptId, runId } = await queue("echo NEVER");
  const [paused] = manager.listRuns({ sessionId: b }).runs.filter((r: any) => r.promptId !== promptId);
  expect(paused.state).toBe("paused");
  await c.request("_codeaw/runs/cancel", { sessionId: b, runId: paused.runId });
  expect(manager.runs.get(paused.runId).state).toBe("cancelled");
  expect(manager.runs.get(runId).state).toBe("cancelled");
});

it.each([false, true])("retains the late stop boundary after withdrawing the head (survivor already started: %s)", async started => {
  const { c, a, b, queue } = await pair(), m = tb!.bridge.manager as any;
  const first = ask(c, b, "slow 12");
  await working(c, b);
  const [before] = m.listRuns({ sessionId: b }).runs;
  const head = await queue("echo HEAD"), next = await queue("slow 300");
  const slots = vi.spyOn(m.runs, "hasSlot").mockReturnValue(false);
  await first;
  expect(await m.mcpCancelConversation(a, b, head.promptId)).toMatchObject({ removed: true });
  if (started) {
    slots.mockRestore();
    m.startNext(m.sessions.get(b));
    await c.waitFor(() => m.runs.get(next.runId).state === "running");
  }
  await c.request("_codeaw/runs/cancel", { sessionId: b, runId: before.runId });
  await c.waitFor(() => m.runs.get(next.runId).state === "cancelled");
  expect(m.runs.get(next.runId).attempt).toBe(Number(started));
});

it.each([false, true])("a fast follow-up does not erase the earlier phone stop boundary (last turn started: %s)", async started => {
  const { c, b, queue } = await pair(), m = tb!.bridge.manager as any;
  const first = ask(c, b, "slow 15");
  await working(c, b);
  const [before] = m.listRuns({ sessionId: b }).runs;
  const fast = await queue("echo FAST"), last = await queue("slow 300");
  if (!started) vi.spyOn(m.runs, "hasSlot").mockImplementation(id => id !== last.runId);
  await first;
  await c.waitFor(() => m.runs.get(fast.runId).state === "completed" && (!started || m.runs.get(last.runId).state === "running"));
  await c.request("_codeaw/runs/cancel", { sessionId: b, runId: before.runId });
  await c.waitFor(() => m.runs.get(last.runId).state === "cancelled");
  expect(m.runs.get(last.runId).attempt).toBe(Number(started));
  expect(c.text(b)).toContain("FAST");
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
