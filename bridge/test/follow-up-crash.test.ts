import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { openDatabase, type Database } from "../src/runtime/sqlite.js";
import { RunLedger } from "../src/runtime/runs.js";
import { SessionStore } from "../src/session/store.js";
import { BRIDGE_DIR, promptText, startTestBridge, TestClient, type TestBridge } from "./helpers.js";

let home: string, tb: TestBridge | undefined, phone: TestClient | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  phone?.close(); phone = undefined;
  await tb?.stop(); tb = undefined;
  if (home) fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function crash(point: string, inspect?: (db: Database, saved: any, store: SessionStore) => void) {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-crash-"));
  const child = spawnSync(process.execPath, ["--import", "tsx", "test/fixtures/follow-up-crash.ts", home, point],
    { cwd: BRIDGE_DIR, encoding: "utf8", windowsHide: true, timeout: 15_000 });
  expect(child.status, child.error?.message ?? child.stderr).toBe(86);
  const saved = JSON.parse(fs.readFileSync(path.join(home, "checkpoint.json"), "utf8"));
  expect(saved.point).toBe(point);
  // Observe the real commit before another RunLedger gets the chance to reconcile anything.
  const dir = path.join(home, "data"), db = openDatabase(dir);
  try { inspect?.(db, saved, new SessionStore(dir)); } finally { db.close(); }
  return saved;
}

async function restart() {
  phone?.close();
  await tb?.stop();
  tb = await startTestBridge({ home, mcpHttp: true, mcp: { conversations: true } });
  const c = phone = await TestClient.connect(tb.url, tb.tokenFor("phone"));
  const { manager } = tb.bridge;
  expect(c.init._meta.codeaw.runActivity).toBeTruthy();
  return { manager, c, load: (sessionId: string) => c.request("session/load", { sessionId, cwd: home, mcpServers: [] }) };
}

it("recovers premature dequeues as held, retracts the false starts on replay, and lets the user withdraw or send exactly once", async () => {
  const { a, b, first, second } = crash("legacy", (db, { b }) => {
    expect(db.prepare("SELECT state,json_extract(snapshot,'$.attempt') AS attempt FROM runs WHERE session=?").all(b))
      .toEqual([{ state: "queued", attempt: 0 }, { state: "queued", attempt: 0 }]);
  });
  for (let pass = 0; pass < 2; pass++) {
    const { c, manager, load } = await restart();
    await load(b);
    const page = await manager.mcpFollowConversation(a, b) as any;
    expect(page.queue).toMatchObject([first, second].map(({ promptId }) => ({ promptId, status: "held", heldBecause: "restart" })));
    expect(page.messages).toEqual([]);
    expect(c.events(b, "dequeued")).toEqual([]);
    expect(c.events(b, "state").at(-1)?.event.state).toBe("idle");
    expect(c.updates(b).filter(u => u.update._meta?.codeaw?.held === "restart")).toHaveLength(2);
    if (!pass) continue;
    expect(manager.removePrompt({ sessionId: b, promptId: first.promptId })).toEqual({ removed: true });
    expect(manager.releasePrompt({ sessionId: b, promptId: second.promptId })).toEqual({ released: true });
    // The ledger commits before the last chunks and end event reach the WebSocket.
    await c.waitFor(() => c.events(b, "state").some(e => e.event.completedTurn?.promptId === second.promptId));
    expect(manager.runDetails({ sessionId: b, runId: second.runId }).run.state).toBe("completed");
    expect(c.text(b)).toBe("RELEASE");
  }
  const { c, manager, load } = await restart();
  await load(b);
  expect(c.text(b)).toBe("RELEASE");
  expect(manager.listRuns({ sessionId: b }).runs.map(r => [r.state, r.attempt])).toEqual([["completed", 1], ["cancelled", 0]]);
  expect((await manager.mcpFollowConversation(a, b) as any).messages.map((m: any) => m.text)).toEqual(["echo RELEASE", "RELEASE"]);
});

it.each(["torn-log", "hold-only"])("keeps the original input through two restarts after a partial log write: %s", async point => {
  const { b, promptId } = crash(point);
  for (let pass = 0; pass < 2; pass++) {
    const { manager, c, load } = await restart();
    await load(b);
    expect(c.text(b, "user_message_chunk")).toBe("echo PRESERVE");
    expect(c.text(b)).toBe("");
    expect(manager.listRuns({ sessionId: b }).runs).toMatchObject([{ promptId, state: "queued", attempt: 0 }]);
    if (!pass) continue;
    expect(manager.releasePrompt({ sessionId: b, promptId })).toEqual({ released: true });
    await c.waitFor(() => c.text(b) === "PRESERVE");
  }
});

it("keeps the entire old transcript and waiting input on disk if the process exits during a native reload", async () => {
  const { b, promptId } = crash("reload", (_db, { b }, store) => {
    const entries = store.readEntries(b);
    const text = entries.flatMap(e => e.kind === "update" &&
      (e.update.sessionUpdate === "user_message_chunk" || e.update.sessionUpdate === "agent_message_chunk") &&
      e.update.content.type === "text" ? [e.update.content.text] : []).join("");
    expect(text).toBe("echo ORIGINALORIGINALecho PRESERVE");
  });
  const { manager, c, load } = await restart();
  await load(b);
  expect(c.text(b)).toBe("ORIGINAL");
  expect(c.text(b, "user_message_chunk")).toBe("echo ORIGINALecho PRESERVE");
  expect(manager.releasePrompt({ sessionId: b, promptId })).toEqual({ released: true });
  await c.waitFor(() => c.text(b) === "ORIGINALPRESERVE");
});

it.each(["before-start", "committed", "dispatched"])("never publishes a start before commit and never resends an uncertain attempt: %s", async point => {
  const { a, b, runId, promptId } = crash(point, (db, { runId, b, promptId }, store) => {
    const row = db.prepare("SELECT state,json_extract(snapshot,'$.attempt') AS attempt FROM runs WHERE id=?").get(runId);
    expect(row).toEqual(point === "before-start" ? { state: "queued", attempt: 0 } : { state: "running", attempt: 1 });
    const events = store.readEntries(b).flatMap(e => e.kind === "event" ? [e.event] : []);
    if (point !== "dispatched") {
      expect(events.some(e => e.type === "dequeued" && e.promptId === promptId)).toBe(false);
      expect(events.some(e => e.type === "state" && e.turnPromptId === promptId)).toBe(false);
    }
  });
  const { manager, c, load } = await restart();
  await load(b);
  const run = () => manager.runDetails({ sessionId: b, runId }).run;
  if (point === "before-start") {
    expect(run()).toMatchObject({ state: "queued", attempt: 0 });
    expect(manager.releasePrompt({ sessionId: b, promptId })).toEqual({ released: true });
    await c.waitFor(() => c.text(b) === "BOUNDARY");
  } else {
    expect(run()).toMatchObject({ state: "interrupted", reason: "restart", attempt: 1 });
    if (point === "dispatched") {
      const page = await manager.mcpFollowConversation(a, b, { promptId, role: "assistant" }) as any;
      expect(page).toMatchObject({ state: "idle", runState: "interrupted", messages: [{ text: "DELIVERED", interrupted: "interrupted" }] });
      expect(page.messages[0].streaming).toBeUndefined();
      expect(page.messages[0].kind).not.toBe("final");
    }
    expect(manager.releasePrompt({ sessionId: b, promptId })).toEqual({ released: false });
    expect(manager.removePrompt({ sessionId: b, promptId })).toEqual({ removed: false, reason: "processing" });
    await c.request("session/prompt", promptText(b, "echo NEXT"));
    expect(c.text(b)).toBe(point === "dispatched" ? "DELIVEREDNEXT" : "NEXT");
    expect(run().attempt).toBe(1);
  }
});

it.each(["stop", "legacy-stop"])("does not revive a stopped chat's open questions or undelivered answers: %s", async point => {
  const { b, pending, answered } = crash(point, (db, { b, pending }) => {
    expect(db.prepare("SELECT 1 FROM stops WHERE session=?").get(b)).toBeTruthy();
    expect(db.prepare("SELECT 1 FROM runs WHERE session=? AND state='queued'").all(b)).toEqual([]);
    expect(db.prepare("SELECT state FROM questions WHERE id=?").get(pending)?.state).toBe(point === "stop" ? "cancelled" : "pending");
  });
  const { manager, c, load } = await restart();
  await load(b);
  expect(manager.inbox().pending).toEqual([]);
  expect(() => manager.answerQuestion({} as any, { questionId: pending, action: "accept", answer: "late" })).toThrow("no longer open");
  expect(manager.mcpListQuestions(b).questions).toEqual(expect.arrayContaining([
    expect.objectContaining({ questionId: pending, status: "cancelled", reason: "stopped" }),
    expect.objectContaining({ questionId: answered, status: "answered", delivery: "cancelled" }),
  ]));
  expect(c.events(b, "elicitation_resolved").filter(e => e.event.requestId === pending)).toHaveLength(1);
  expect(c.received.some(r => r.method === "elicitation/create")).toBe(false);
  await c.request("session/prompt", promptText(b, "echo NEW_WORK"));
  expect(c.text(b)).not.toMatch(/KEEP|WAITING|OTHER|DROP/);
  expect(manager.listRuns({ sessionId: b }).runs.filter(r => r.attempt > 0)).toHaveLength(2);
});

it("rolls back the entire stop if the process exits after all writes but before COMMIT", () => {
  crash("rollback-stop", (db, { b, pending, answered }) => {
    expect(db.prepare("SELECT 1 FROM stops WHERE session=?").all(b)).toEqual([]);
    expect(db.prepare("SELECT state FROM questions WHERE id=?").get(pending)?.state).toBe("pending");
    expect(db.prepare("SELECT json_extract(value,'$.answer') AS answer FROM questions WHERE id=?").get(answered)?.answer).toBe("KEEP");
    expect(db.prepare("SELECT COUNT(*) AS n FROM runs WHERE session=? AND state='queued'").get(b)?.n).toBe(3);
    expect(db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE session=? AND payload<>''").get(b)?.n).toBe(3);
  });
});

it.each(["root-budget", "root-rollback"])("commits the parent budget, worker scope, waiting answer and questions together: %s", async point => {
  const committed = point === "root-budget";
  const { a, b, unrelated } = crash(point, (db, { a, b, root, unrelated }) => {
    expect(db.prepare("SELECT cancelled FROM budgets WHERE id=?").get(root)?.cancelled).toBe(Number(committed));
    expect(db.prepare("SELECT session FROM stops").all()).toEqual(committed ? [{ session: b }] : []);
    expect(db.prepare("SELECT state FROM questions WHERE session IN (?,?) AND state='pending'").all(a, b)).toHaveLength(committed ? 0 : 2);
    expect(db.prepare("SELECT state FROM runs WHERE session=? AND state='queued'").all(b)).toHaveLength(committed ? 0 : 1);
    expect(db.prepare("SELECT held FROM deliveries WHERE run=?").get(unrelated.runId)?.held).toBe(committed ? "failed" : "");
  });
  if (!committed) return;
  const { manager, load, c } = await restart();
  await load(b);
  await load(a);
  expect(manager.inbox().pending).toHaveLength(0);
  expect(manager.runDetails(unrelated).run).toMatchObject({ state: "queued", attempt: 0 });
  expect(manager.mcpListQuestions(b).questions).toEqual(expect.arrayContaining([
    expect.objectContaining({ status: "answered", delivery: "cancelled", answer: "KEEP" }),
    expect.objectContaining({ status: "cancelled", reason: "stopped" }),
  ]));
  await c.request("session/prompt", promptText(b, "echo RESUME"));
  expect(c.text(b)).not.toContain("KEEP");
  expect(c.text(a)).not.toContain("OTHER");
});

it("stops a quota-paused chat together with its queue and form even before clearing the session metadata", async () => {
  const { b, paused } = crash("quota-stop", (db, { b, pending, paused, waiting }, store) => {
    expect(store.readMeta(b)?.quotaBlocked?.provider).toBe("codex");
    expect(db.prepare("SELECT state FROM questions WHERE id=?").get(pending)?.state).toBe("cancelled");
    expect(db.prepare("SELECT state FROM runs WHERE id IN (?,?)").all(paused, waiting)).toEqual([{ state: "cancelled" }, { state: "cancelled" }]);
  });
  const { manager } = await restart();
  await manager.continueQuotaBlocked("codex");
  expect(manager.inbox().pending).toEqual([]);
  expect(manager.runDetails({ sessionId: b, runId: paused }).run).toMatchObject({ state: "cancelled", attempt: 1 });
  expect((manager as any).store.readMeta(b).quotaBlocked).toBeUndefined();
});

it("fences delayed messages when a chat is stopped before its first run ever starts", async () => {
  const { a, b, first } = crash("first-stop", (db, { b }) => {
    expect(db.prepare("SELECT state,json_extract(snapshot,'$.attempt') AS attempt FROM runs WHERE session=?").all(b))
      .toEqual([{ state: "cancelled", attempt: 0 }]);
    expect(db.prepare("SELECT 1 FROM stops WHERE session=?").get(b)).toBeTruthy();
  });
  const { manager, c, load } = await restart();
  await load(b);
  await expect(manager.mcpQueueMessage(a, b, "echo DELAYED")).rejects.toThrow("stopped");
  await c.request("session/prompt", promptText(b, "echo NEW"));
  await expect(manager.mcpQueueMessage(a, b, "echo STALE", { promptId: first.promptId })).rejects.toThrow("stopped");
  await manager.mcpQueueMessage(a, b, "echo ALLOWED");
  await c.waitFor(() => c.text(b).includes("ALLOWED"));
  expect(c.text(b)).toBe("NEWALLOWED");
});

it("commits the hold with an older question's answer while scoped cancellation is in flight", async () => {
  const { b, pending } = crash("settle-while-stopping", (db, { pending }) => {
    expect(db.prepare("SELECT json_extract(value,'$.delivery') AS delivery,json_extract(value,'$.answerHold') AS hold FROM questions WHERE id=?").get(pending))
      .toEqual({ delivery: "waiting", hold: "failed" });
    expect(db.prepare("SELECT 1 FROM deliveries").all()).toEqual([]);
  });
  const { manager, c, load } = await restart();
  await load(b);
  expect(manager.mcpListQuestions(b).questions).toMatchObject([{ questionId: pending, status: "answered", answer: "KEEP", delivery: "held" }]);
  const [answer] = manager.listRuns({ sessionId: b }).runs;
  expect(answer).toMatchObject({ state: "queued", attempt: 0 });
  expect(c.text(b)).not.toContain("KEEP");
  expect(manager.releasePrompt({ sessionId: b, promptId: answer.promptId })).toEqual({ released: true });
  await c.waitFor(() => c.events(b, "state").some(e => e.event.completedTurn?.promptId === answer.promptId));
  expect(c.text(b).match(/Answer: KEEP/g)).toHaveLength(1);
});

it("persists a scoped stop and holds a user answer and another sender's work across process death", async () => {
  const { b, own, theirs, answered, pending } = crash("delegator-stop", (db, { b }) => {
    expect(db.prepare("SELECT held FROM deliveries WHERE session=? AND payload<>''").all(b)).toEqual([{ held: "failed" }, { held: "failed" }]);
  });
  const { manager, c, load } = await restart();
  await load(b);
  expect(manager.runDetails({ sessionId: b, runId: own.runId }).run.state).toBe("cancelled");
  expect(manager.runDetails({ sessionId: b, runId: theirs.runId }).run.state).toBe("queued");
  expect(manager.mcpListQuestions(b).questions).toEqual(expect.arrayContaining([
    expect.objectContaining({ questionId: pending, status: "cancelled" }),
    expect.objectContaining({ questionId: answered, status: "answered", answer: "KEEP", delivery: "held" }),
  ]));
  expect(c.updates(b).filter(e => e.update._meta?.codeaw?.held === "failed")).toHaveLength(2);
  expect(c.text(b)).not.toMatch(/OTHER|KEEP/);
  await c.request("session/prompt", promptText(b, "echo RESUME"));
  await c.waitFor(() => c.text(b).includes("Answer: KEEP"));
  expect(c.text(b)).toMatch(/RESUMEOTHER.*Answer: KEEP/s);
  expect(c.text(b)).not.toContain("DROP");
});

it.each(["steering", "steering-recorded"])("keeps a lost or recorded steering acknowledgement consistent on replay: %s", async point => {
  const { a, b, answered } = crash(point);
  const { manager, c, load } = await restart();
  await load(b);
  const uncertain = point === "steering";
  expect(manager.mcpListQuestions(b).questions.find(q => q.questionId === answered)).toMatchObject({ delivery: uncertain ? "uncertain" : "sent" });
  const bubble = c.updates(b).find(e => e.update._meta?.codeaw?.answer?.questionId === answered).update._meta.codeaw;
  expect(bubble.queued).toBe(false);
  expect(c.events(b, "dequeued").filter(e => e.event.promptId === bubble.promptId)).toHaveLength(0);
  expect(c.events(b, "prompt_receipt").findLast(e => e.event.promptId === bubble.promptId)?.event.status).toBe(uncertain ? "unknown" : "read");
  const page = await manager.mcpFollowConversation(a, b, { role: "user" }) as any;
  const answer = page.messages.filter((item: any) => item.answerTo === answered);
  expect(answer).toHaveLength(1);
  expect(answer[0].text).toContain("MAYBE");
  expect(answer[0].uncertain ?? false).toBe(uncertain);
  await c.request("session/prompt", promptText(b, "echo NEXT"));
  expect(c.text(b)).not.toContain("MAYBE");
  expect(manager.listRuns({ sessionId: b }).runs.filter(r => r.attempt > 0)).toHaveLength(2);
});

it.each(["fifo", "legacy-fifo"])("keeps an after-turn answer behind earlier held deliveries across restart: %s", async point => {
  const { b, answered, own } = crash(point);
  const { manager, c, load } = await restart();
  await load(b);
  expect(manager.listRuns({ sessionId: b }).runs.slice(0, 3).map(r => r.attempt)).toEqual([0, 0, 0]);
  expect(manager.mcpListQuestions(b).questions.find(q => q.questionId === answered)?.delivery).toBe("held");
  expect(c.updates(b).filter(e => e.update._meta?.codeaw?.held === "restart")).toHaveLength(3);
  expect(manager.releasePrompt({ sessionId: b, promptId: own.promptId })).toEqual({ released: true });
  await c.waitFor(() => c.text(b).includes("Answer: KEEP"));
  expect(c.text(b)).toMatch(/DROPOTHER.*Answer: KEEP/s);
});

it("recovers a refused insertion as one answer, not a cancelled card and a duplicate", async () => {
  const { b, answered } = crash("steering-refused", (db, { answered }) => {
    expect(db.prepare("SELECT json_extract(value,'$.delivery') AS state FROM questions WHERE id=?").get(answered)?.state).toBe("waiting");
  });
  for (let pass = 0; pass < 2; pass++) {
    const { manager, c, load } = await restart();
    await load(b);
    await c.waitFor(() => c.text(b).includes("Answer: MAYBE"));
    await c.waitFor(() => manager.listRuns({ sessionId: b }).runs[0].state === "completed");
    expect(manager.mcpListQuestions(b).questions.find(q => q.questionId === answered)).toMatchObject({ delivery: "sent" });
    expect(c.text(b, "user_message_chunk").match(/Answer: MAYBE/g)).toHaveLength(1);
    expect(c.text(b).match(/Answer: MAYBE/g)).toHaveLength(1);
    expect(c.events(b, "dequeued").map(e => !!e.event.cancelled)).toEqual([false]);
    expect(manager.listRuns({ sessionId: b }).runs).toHaveLength(2);
  }
});

it("a locked ledger cannot turn a durable delivery into a withdrawal during replay", async () => {
  const { b, runId, promptId } = crash("before-start");
  const writer = new RunLedger(path.join(home, "data"));
  expect(writer.available).toBe(true);
  try {
    const reader = await startTestBridge({ home, mcpHttp: true, mcp: { conversations: true } });
    try {
      const c = await TestClient.connect(reader.url, reader.tokenFor("read-only"));
      try {
        expect(c.init._meta.codeaw.runActivity).toBe(false);
        await c.request("session/load", { sessionId: b, cwd: home, mcpServers: [] });
        expect(c.events(b, "dequeued")).toHaveLength(0);
      } finally { c.close(); }
    } finally { await reader.stop(); }
  } finally { writer.close(); }
  const { manager, c, load } = await restart();
  await load(b);
  expect(manager.runDetails({ sessionId: b, runId }).run).toMatchObject({ state: "queued", attempt: 0 });
  expect(manager.releasePrompt({ sessionId: b, promptId })).toEqual({ released: true });
  await c.waitFor(() => c.text(b) === "BOUNDARY");
});

it.each(["before-start", "steering-refused"])("keeps unsent work if session metadata is temporarily unavailable: %s", async point => {
  const { b } = crash(point);
  const read = SessionStore.prototype.readMeta;
  const unavailable = vi.spyOn(SessionStore.prototype, "readMeta").mockImplementation(function(this: SessionStore, id) {
    return id === b ? undefined : read.call(this, id);
  });
  const first = await restart();
  const ledger = (first.manager as any).runs;
  if (point === "before-start") expect(ledger.deliveries.pending()).toMatchObject([{ held: "restart", attempt: 0, payload: { text: "echo BOUNDARY" } }]);
  else expect(ledger.deliveries.undelivered()).toMatchObject([{ delivery: "waiting", answer: "MAYBE" }]);
  unavailable.mockRestore();
  // Opening the recovered metadata must not tombstone the answer before the next
  // startup gets the chance to finish its admission.
  await first.load(b);
  expect(first.c.events(b, "dequeued").some(e => e.event.cancelled)).toBe(false);
  const { manager, c, load } = await restart();
  await load(b);
  const [row] = (manager as any).runs.deliveries.pending();
  expect(row).toMatchObject({ attempt: 0, held: "restart" });
  expect(manager.releasePrompt({ sessionId: b, promptId: row.promptId })).toEqual({ released: true });
  await c.waitFor(() => c.events(b, "state").some(e => e.event.completedTurn?.promptId === row.promptId));
  expect(c.text(b).match(point === "before-start" ? /BOUNDARY/g : /Answer: MAYBE/g)).toHaveLength(1);
});

it("new agent messages cannot jump a restart hold even if no turn had ever started", async () => {
  const { a, b, promptId } = crash("before-start");
  const { manager, c, load } = await restart();
  await load(b);
  expect(await manager.mcpQueueMessage(a, b, "echo SECOND")).toMatchObject({ status: "held" });
  expect(manager.listRuns({ sessionId: b }).runs.map(r => r.attempt)).toEqual([0, 0]);
  expect(manager.releasePrompt({ sessionId: b, promptId })).toEqual({ released: true });
  await c.waitFor(() => c.text(b) === "BOUNDARYSECOND");
});

it("keeps a refusal durable even before the transcript records it", async () => {
  const { a, b, id } = crash("incomplete", (db, { id }) => {
    expect(db.prepare("SELECT json_extract(snapshot,'$.reason') AS reason FROM runs WHERE id=?").get(id)?.reason).toBe("incomplete");
  });
  const { manager } = await restart();
  expect(manager.runDetails({ sessionId: b, runId: id }).run.reason).toBe("incomplete");
  expect(await manager.mcpQueueMessage(a, b, "echo LATER")).toMatchObject({ status: "held" });
});

it.each(["no-running", "only-dequeued"])("publishes the interrupted boundary even before a running event exists: %s", async point => {
  const { a, b, first, cursor, promptId } = crash(point);
  const { manager, c, load } = await restart();
  await load(b);
  const page = await manager.mcpFollowConversation(a, b, { cursor }) as any;
  expect(page.runState).toBe("interrupted");
  expect(page.finalMessageId).toBeUndefined();
  expect((await manager.mcpFollowConversation(a, b, { cursor, promptId: first }) as any).finalMessageId).toBeDefined();
  expect(c.events(b, "state").at(-1).event).toMatchObject({ completedTurn: { promptId }, stopReason: "interrupted" });
  expect(c.events(b, "prompt_receipt").findLast(e => e.event.promptId === promptId)?.event.status).toBe("unknown");
  expect(c.text(b)).toBe("FIRST");
  expect(manager.releasePrompt({ sessionId: b, promptId })).toEqual({ released: false });
});

it("recovers a proven normal completion and its final before emitState", async () => {
  const { a, b, cursor, promptId } = crash("completed");
  const { manager } = await restart();
  const page = await manager.mcpFollowConversation(a, b, { cursor, promptId, finalOnly: true }) as any;
  expect(page.messages).toMatchObject([{ kind: "final", text: "FINAL" }]);
  expect(page.finalMessageId).toBe(page.messages[0].id);
  expect((await manager.mcpFollowConversation(a, b, { cursor: page.nextCursor, promptId, finalOnly: true }) as any).messages).toEqual([]);
});

it.each(["steering-device", "steering-bubble"])("recovers a committed device insertion without replaying it: %s", async point => {
  const { a, b, target, promptId } = crash(point);
  const { manager, c, load } = await restart();
  await load(b);
  const page = await manager.mcpFollowConversation(a, b, { promptId: target, role: "user" }) as any;
  expect(page.messages.map((m: any) => m.text)).toEqual(["slow 300", "DEVICE"]);
  expect(c.events(b, "prompt_receipt").findLast(e => e.event.promptId === promptId)?.event.status).toBe("read");
  expect(c.events(b, "dequeued").some(e => e.event.promptId === promptId)).toBe(false);
  expect(manager.listRuns({ sessionId: b }).runs).toHaveLength(1);
});

it.each(["waiting", "chain", "replacement", "late-admit"])("rebuilds applicable phone stop boundaries from SQLite, stopping at independent work: %s", async point => {
  const { b, first, waiting } = crash(point);
  const { c, manager, load } = await restart();
  await load(b);
  expect(manager.runDetails(waiting).run).toMatchObject({ attempt: 0, state: "queued" });
  await c.request("_codeaw/runs/cancel", { sessionId: b, runId: first });
  if (point === "replacement") {
    expect(manager.runDetails(waiting).run.state).toBe("queued");
    expect(manager.releasePrompt({ sessionId: b, promptId: waiting.promptId })).toEqual({ released: true });
    await c.waitFor(() => c.text(b).includes("WAITING"));
  } else {
    expect(manager.runDetails(waiting).run).toMatchObject({ attempt: 0, state: "cancelled" });
    await c.request("session/prompt", promptText(b, "echo NEXT"));
    expect(c.text(b)).not.toContain("WAITING");
  }
});

it.each(["question-card", "expired-card"])("replays a durable question exactly once before its resolution even when announcement was interrupted: %s", async point => {
  const { b, original, missing } = crash(point, (db, { b, missing }, store) => {
    expect(db.prepare("SELECT state FROM questions WHERE id=?").get(missing)?.state).toBe("pending");
    expect(store.readEntries(b).some(e => e.kind === "event" && e.event.type === "elicitation_request" && e.event.requestId === missing)).toBe(false);
  });
  for (let pass = 0; pass < 2; pass++) {
    const { c, manager, load } = await restart();
    await load(b);
    expect(c.events(b, "elicitation_request").map(e => e.event.requestId)).toEqual([original, missing]);
    if (point === "question-card" && !pass) {
      manager.answerQuestion({ id: "x", deviceName: "test" } as any, { questionId: missing, action: "accept", answer: "YES" });
      await c.waitFor(() => c.text(b).includes("Answer: YES"));
    }
    const card = c.events(b).filter(e => e.event.requestId === missing);
    expect(card.map(e => e.event.type)).toEqual(["elicitation_request", "elicitation_resolved"]);
    expect(card[1].event).toMatchObject(point === "question-card" ? { action: "accept", answer: "YES" } : { expired: true });
  }
});

it.each(["before-start", "steering-refused"])("rehydrates deferred work on first access, before newer admission, without a second restart: %s", async point => {
  const { a, b } = crash(point);
  const read = SessionStore.prototype.readMeta;
  const unavailable = vi.spyOn(SessionStore.prototype, "readMeta").mockImplementation(function(this: SessionStore, id) {
    return id === b ? undefined : read.call(this, id);
  });
  const { manager, c, load } = await restart();
  unavailable.mockRestore();
  await load(b);
  const [first] = (manager as any).runs.deliveries.pending();
  expect(first).toMatchObject({ held: "restart", attempt: 0 });
  const second = await manager.mcpQueueMessage(a, b, "echo NEWER");
  expect(second.status).toBe("held");
  expect(manager.releasePrompt({ sessionId: b, promptId: first.promptId })).toEqual({ released: true });
  await c.waitFor(() => c.text(b).includes("NEWER"));
  expect(c.text(b)).toMatch(point === "before-start" ? /BOUNDARYNEWER/ : /Answer: MAYBE.*NEWER/s);
});

it.each(["unread", "unread-live"])("remembers external history across logging and exit, and clears it after import: %s", async point => {
  const { b, at } = crash(point, (_, { b, at }, store) => {
    const meta = store.readMeta(b)!;
    expect(meta.updatedAt > at).toBe(true);
    expect(meta.unread).toBe(true);
  });
  const { manager, load } = await restart();
  const m = manager as any, s = m.sessions.get(b);
  vi.spyOn(m.native, "lastTurn").mockReturnValue({ at, settled: true });
  expect(m.movedElsewhere(s)).toBeTruthy();
  await load(b);
  expect(m.store.readMeta(b).unread).toBeUndefined();
  expect(m.movedElsewhere(s)).toBeUndefined();
});
