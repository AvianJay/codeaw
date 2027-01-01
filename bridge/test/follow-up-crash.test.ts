import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { openDatabase, type Database } from "../src/runtime/sqlite.js";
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
    await c.waitFor(() => manager.runDetails({ sessionId: b, runId: second.runId }).run.state === "completed");
    expect(c.text(b)).toBe("RELEASE");
  }
  const { c, manager, load } = await restart();
  await load(b);
  expect(c.text(b)).toBe("RELEASE");
  expect(manager.listRuns({ sessionId: b }).runs.map(r => [r.state, r.attempt])).toEqual([["completed", 1], ["cancelled", 0]]);
  expect((await manager.mcpFollowConversation(a, b) as any).messages.map((m: any) => m.text)).toEqual(["echo RELEASE", "RELEASE"]);
});

it.each(["before-start", "committed", "dispatched"])("never publishes a start before commit and never resends an uncertain attempt: %s", async point => {
  const { b, runId, promptId } = crash(point, (db, { runId, b, promptId }, store) => {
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

it("never retries a background answer whose steering acknowledgement was lost", async () => {
  const { b, answered } = crash("steering");
  const { manager, c, load } = await restart();
  await load(b);
  expect(manager.mcpListQuestions(b).questions.find(q => q.questionId === answered)).toMatchObject({ delivery: "uncertain" });
  await c.request("session/prompt", promptText(b, "echo NEXT"));
  expect(c.text(b)).not.toContain("MAYBE");
  expect(manager.listRuns({ sessionId: b }).runs.filter(r => r.attempt > 0)).toHaveLength(2);
});

it("remembers unread external history across close, further logging and process exit, and clears it after import", async () => {
  const { b, at } = crash("unread", (_, { b, at }, store) => {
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
