/** A separate Bridge process. Exit at a specific durable boundary, never through shutdown(). */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { promptText, startTestBridge, TestClient } from "../helpers.js";

const [home, point] = process.argv.slice(2);
const tb = await startTestBridge({ home, steering: point.startsWith("steering"), mcpHttp: true, mcp: { conversations: true } });
const { bridge } = tb;
const { manager } = bridge;
const internal = manager as any, { runs } = internal;
assert.equal(runs.available, true);
const chat = async () => (await manager.newSession(undefined, { cwd: home, mcpServers: [], _meta: { codeaw: { agentId: "fake" } } })).sessionId;
const a = await chat(), b = await chat(), s = internal.sessions.get(b);
const crash = (extra = {}): never => {
  fs.writeFileSync(path.join(home, "checkpoint.json"), JSON.stringify({ a, b, point, ...extra }));
  process.exit(86);
};
const queue = (name: string) => manager.mcpQueueMessage(a, b, `echo ${name}`);

if (point === "legacy") {
  // cf2b682 wrote both of these before the durable start, even though no provider could have run.
  runs.hasSlot = () => false;
  const first = await queue("REMOVE"), second = await queue("RELEASE");
  for (const { promptId, runId } of [first, second]) {
    internal.appendEvent(s, { type: "dequeued", promptId });
    if (promptId === second.promptId) internal.appendEvent(s, { type: "state", state: "running", runId, turnPromptId: promptId, queued: 0 });
  }
  crash({ first, second });
}

if (point === "torn-log" || point === "hold-only") {
  const log = internal.logUserMessage.bind(internal);
  internal.logUserMessage = (chat: unknown, _blocks: unknown, promptId: string, flags: object) => {
    assert.equal(runs.find(b, promptId).attempt, 0);
    if (point === "torn-log") fs.appendFileSync(path.join(internal.store.dir(b), "events.jsonl"), '{"seq":');
    else log(chat, [{ type: "text", text: "" }], promptId, { ...flags, held: "restart" });
    crash({ promptId });
  };
  await queue("PRESERVE");
}

if (point === "before-start" || point === "committed") {
  const start = runs.start.bind(runs);
  runs.start = (runId: string, promptId: string) => {
    if (point === "committed") assert.equal(start(runId, promptId), runId);
    crash({ runId, promptId });
  };
  await queue("BOUNDARY");
}

if (point === "no-running" || point === "only-dequeued") {
  const cursor = internal.positionOf(s);
  const first = await manager.startDelegatedConversation(a, b, "echo FIRST");
  await first.done;
  const publish = internal.appendEvent.bind(internal);
  internal.appendEvent = (chat: unknown, event: any) => {
    if (event.type === "dequeued" && !event.cancelled) {
      assert.equal(runs.find(b, event.promptId).attempt, 1);
      if (point === "only-dequeued") publish(chat, event);
      crash({ cursor, first: first.promptId, promptId: event.promptId });
    }
    publish(chat, event);
  };
  await queue("NOT_SENT");
}

if (point === "steering-device" || point === "steering-bubble") {
  const c = await TestClient.connect(tb.url, tb.tokenFor("phone"));
  await c.request("session/load", { sessionId: b, cwd: home, mcpServers: [] });
  void c.request("session/prompt", promptText(b, "slow 300"));
  await c.waitFor(() => c.text(b).includes("0 "));
  const steer = runs.steer.bind(runs);
  runs.steer = (run: string, promptId: string) => {
    steer(run, promptId);
    if (point === "steering-device") crash({ promptId, target: s.turn.promptId });
  };
  const log = internal.logUserMessage.bind(internal);
  internal.logUserMessage = (chat: unknown, blocks: unknown, promptId: string, flags: any) => {
    log(chat, blocks, promptId, flags);
    if (flags.queued === false && flags.steered === true) crash({ promptId, target: s.turn.promptId });
  };
  await c.request("session/prompt", promptText(b, "DEVICE"));
}

if (["waiting", "chain", "replacement"].includes(point)) {
  const first = await manager.startDelegatedConversation(a, b, "slow 10");
  let fast: { runId: string } | undefined;
  if (point === "chain") fast = await queue("FAST");
  runs.hasSlot = (runId: string) => fast?.runId === runId;
  const waiting = await queue("WAITING");
  await first.done;
  if (fast) {
    while (runs.get(fast.runId).state !== "completed") await new Promise(resolve => setTimeout(resolve, 10));
  }
  if (point === "replacement") {
    await manager.externalPrompt({} as any, b, "echo INDEPENDENT", crypto.randomUUID(), () => undefined, "auto");
  }
  assert.equal(runs.get(waiting.runId).attempt, 0);
  crash({ first: first.runId, waiting });
}

if (point === "reload") {
  await (await manager.startDelegatedConversation(a, b, "echo ORIGINAL")).done;
  await internal.releaseBackend(s);
  s.meta.updatedAt = new Date(Date.now() - 20_000).toISOString();
  const at = new Date().toISOString();
  internal.native.lastTurn = () => ({ at, settled: true });
  const agent = bridge.registry.get("fake"), request = agent.request.bind(agent);
  agent.request = (async (method: string, params: any) => {
    if (method === "session/load") {
      manager.onUpdate("fake", { sessionId: s.meta.backendId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PARTIAL" } } });
      crash({ promptId: s.queue[0].promptId });
    }
    return request(method, params);
  }) as typeof agent.request;
  await queue("PRESERVE");
  await s.catchingUp;
  throw new Error("Reload crash point not reached");
} else if (point === "dispatched") {
  const agent = bridge.registry.get("fake"), request = agent.request.bind(agent);
  agent.request = (async (method: string, params: any) => {
    const result = await request(method, params);
    if (method === "session/prompt") {
      const { runId, promptId } = s.turn;
      crash({ runId, promptId });
    }
    return result;
  }) as typeof agent.request;
  await queue("DELIVERED");
} else if (point === "quota-stop") {
  s.meta.configOptions.push({ id: "model", category: "model", currentValue: "gpt-fixture" });
  const earlier = await manager.startDelegatedConversation(a, b, "slow 5");
  const pending = manager.mcpAskLater(b, "Resume on recovery?", { responseDelivery: "after_turn", expiresInMinutes: 30 }).questionId;
  await earlier.done;
  const promptId = crypto.randomUUID();
  await assert.rejects(manager.externalPrompt({} as any, b, "quota-failure", promptId, () => undefined), /quota/);
  const paused = runs.find(b, promptId);
  assert.equal(paused.state, "paused");
  const waiting = await queue("NEVER");
  const stop = runs.stop.bind(runs);
  runs.stop = (...args: unknown[]) => { stop(...args); crash({ pending, paused: paused.runId, waiting: waiting.runId }); };
  await manager.cancel({} as any, { sessionId: b });
  throw new Error("Paused stop crash point not reached");
} else if (point === "incomplete" || point === "completed") {
  const cursor = internal.positionOf(s);
  const transition = runs.transition.bind(runs);
  runs.transition = (id: string, state: string, ...args: unknown[]) => {
    transition(id, state, ...args);
    if (state === "completed") crash({ id, cursor, promptId: runs.get(id).promptId });
  };
  await (await manager.startDelegatedConversation(a, b, point === "incomplete" ? "refuse" : "echo FINAL")).done;
  throw new Error("Completion crash point not reached");
} else if (point === "unread" || point === "unread-live") {
  const at = new Date(Date.now() - 10_000).toISOString();
  s.meta.updatedAt = new Date(Date.now() - 20_000).toISOString();
  internal.native.lastTurn = () => ({ at, settled: true });
  if (point === "unread") await internal.releaseBackend(s);
  else {
    internal.desktopWroteSince = () => true;
    internal.desktopHolder = () => ({ busy: true });
  }
  // Closing and logging advance updatedAt past the external turn; only the unread flag can remember it.
  runs.hasSlot = () => false;
  await queue("AFTER_APP");
  internal.saveMeta(s, true);
  crash({ at });
} else if (["stop", "rollback-stop", "legacy-stop", "delegator-stop", "steering", "steering-refused", "steering-recorded", "fifo", "legacy-fifo"].includes(point)) {
  const other = await chat();
  const turn = await manager.startDelegatedConversation(a, b, "slow 300");
  const user = { id: "user", deviceName: "phone" } as any;
  if (point.startsWith("steering")) {
    const answered = manager.mcpAskLater(b, "In flight?", { responseDelivery: "auto", expiresInMinutes: 60 }).questionId;
    const agent = bridge.registry.get("fake"), request = agent.request.bind(agent);
    if (point === "steering-recorded") {
      const steer = runs.steer.bind(runs);
      runs.steer = (run: string, prompt: string) => { steer(run, prompt); crash({ answered }); };
    }
    const mark = runs.deliveries.answerDelivery.bind(runs.deliveries);
    runs.deliveries.answerDelivery = (...args: unknown[]) => {
      const ok = mark(...args);
      // A definite refusal was saved, but the fallback run was not created yet.
      if (point === "steering-refused" && args[1] === "waiting") crash({ answered });
      return ok;
    };
    agent.request = (async (method: string, params: any) => {
      if (point === "steering-refused" && method === "_session/steering") return { outcome: "promptRequired" };
      const result = await request(method, params);
      if (method === "_session/steering" && point === "steering") {
        // The agent accepted the answer but the Bridge never got the acknowledgement.
        assert.equal((result as any).outcome, "injected");
        crash({ answered });
      }
      return result;
    }) as typeof agent.request;
    while (!s.turn?.dispatched || !s.entries.some((e: any) => e.update?.sessionUpdate === "agent_message_chunk")) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    manager.answerQuestion(user, { questionId: answered, action: "accept", answer: "MAYBE" });
    await turn.done;
    throw new Error("Steering crash point not reached");
  }
  const ask = (text: string) => manager.mcpAskLater(b, text, { responseDelivery: "after_turn", expiresInMinutes: 60 }).questionId;
  const pending = ask("Still open?"), answered = ask("Delivered later?");
  const own = await queue("DROP"), theirs = await manager.mcpQueueMessage(other, b, "echo OTHER");
  const checkpoint = { pending, answered, own, theirs, other, active: turn.runId };
  if (point === "legacy-stop") {
    // The previous stop transaction committed, but it did not include question withdrawals.
    runs.deliveries.settleQuestion(answered, { state: "answered", answer: "WAITING", answerPromptId: crypto.randomUUID(), delivery: "waiting" });
    runs.transition(own.runId, "cancelled");
    runs.transition(theirs.runId, "cancelled");
    runs.db.prepare("INSERT INTO stops SELECT ?, rowid FROM events WHERE run=? AND json_extract(envelope,'$.type')='run.started'").run(b, turn.runId);
    crash(checkpoint);
  }
  manager.answerQuestion(user, { questionId: answered, action: "accept", answer: "KEEP" });
  if (point === "fifo" || point === "legacy-fifo") {
    if (point === "legacy-fifo") runs.db.exec(`UPDATE deliveries SET payload=json_remove(payload,'$.followUp.responseDelivery') WHERE source=''`);
    crash(checkpoint);
  }
  const stop = runs.stop.bind(runs);
  runs.stop = (...args: unknown[]) => {
    if (point === "rollback-stop") {
      const db = runs.db, exec = db.exec.bind(db);
      db.exec = (sql: string) => {
        if (sql === "COMMIT") {
          assert.equal(db.prepare("SELECT state FROM questions WHERE id=?").get(pending)?.state, "cancelled");
          assert.equal(db.prepare("SELECT COUNT(*) AS n FROM runs WHERE session=? AND state='queued'").get(b).n, 0);
          crash(checkpoint);
        }
        exec(sql);
      };
    }
    stop(...args);
    crash(checkpoint);
  };
  if (point === "delegator-stop") await manager.mcpCancelConversation(a, b, turn.promptId);
  else await manager.cancel({} as any, { sessionId: b });
} else {
  throw new Error(`Crash point not reached: ${point}`);
}
