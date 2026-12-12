import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RunLedger } from "../src/runtime/runs.js";
import { openDatabase } from "../src/runtime/sqlite.js";
import { extId, parseExtId } from "../src/session/identity.js";
import { newFakeSession, promptText, startTestBridge, TestClient, type TestBridge } from "./helpers.js";

const session = { id: "fake:opaque:1", agentId: "fake", backendId: "opaque:1" };
const ledgers: RunLedger[] = [];
const homes: string[] = [];
let tb: TestBridge | undefined;
let c: TestClient | undefined;
function home() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-runs-"));
  homes.push(dir);
  return dir;
}
function open(dir: string) {
  const ledger = new RunLedger(dir);
  ledgers.push(ledger);
  return ledger;
}
async function connect(opts: Parameters<typeof startTestBridge>[0] = {}) {
  tb = await startTestBridge(opts);
  c = await TestClient.connect(tb.url, tb.tokenFor("phone"));
  return { client: c, manager: tb.bridge.manager, sessionId: (await newFakeSession(c, tb.home, { agentId: opts.agentId ?? "fake" })).sessionId as string };
}
afterEach(async () => {
  c?.close(); c = undefined;
  await tb?.stop(); tb = undefined;
  vi.restoreAllMocks();
  for (const ledger of ledgers.splice(0)) ledger.close();
  for (const dir of homes.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe("runtime storage", () => {
  it("keeps backend IDs opaque and scopes idempotency by session", () => {
    expect(parseExtId(extId(session.agentId, session.backendId))).toEqual({ agentId: "fake", backendId: "opaque:1" });
    const ledger = open(home());
    const id = ledger.create(session, "one", "interactive")!;
    expect(ledger.create(session, "one", "interactive")).toBe(id);
    expect(ledger.start(id, "one")).toBe(id);
    expect(ledger.start(id, "one")).toBeUndefined();
    const other = { ...session, id: "fake:two", backendId: "two" };
    const child = ledger.create(other, "one", "delegated", { parentRunId: id });
    expect(child).not.toBe(id);
    expect(ledger.find(other.id, "one")).toMatchObject({ parentRunId: id, rootRunId: id });
    expect(ledger.events(other.id, id)?.events).toEqual([]);
    ledger.forget(session.id);
    expect(ledger.find(session.id, "one")).toBeUndefined();
    expect(ledger.find(other.id, "one")?.runId).toBe(child);
  });

  it("pages by creation order and per-run revision without skipping or repeating records", () => {
    const ledger = open(home());
    const ids = Array.from({ length: 51 }, (_, i) => ledger.create(session, String(i), "interactive")!);
    ledger.start(ids[0], "0");
    for (let i = 0; i < 99; i++) ledger.steer(ids[0], `input-${i}`);
    const first = ledger.list(session.id)!;
    const second = ledger.list(session.id, first.nextBefore!)!;
    expect([...first.runs, ...second.runs].map(r => r.runId)).toEqual([...ids].reverse());
    expect(second.nextBefore).toBeNull();
    const page = ledger.events(session.id, ids[0])!;
    expect(page.nextAfter).toBe(100);
    expect(ledger.events(session.id, ids[0], page.nextAfter!)!).toMatchObject({ events: [{ seq: 101 }], nextAfter: null });
  });

  it("locks out another writer, recovers unfinished runs once and never replays work", () => {
    const dir = home(), ledger = open(dir);
    const id = ledger.create(session, "one", "interactive")!;
    ledger.start(id, "one");
    ledger.transition(id, "waiting", "approval");
    ledger.create(session, "two", "scheduled");
    const owner = ledger.find(session.id, "one")!.ownerRuntimeId;
    expect(open(dir).available).toBe(false);
    expect(ledger.find(session.id, "one")!.state).toBe("waiting");
    ledger.close();
    const recovered = open(dir);
    expect(recovered.list(session.id)?.runs.map(r => r.state)).toEqual(["interrupted", "interrupted"]);
    recovered.transition(id, "completed");
    recovered.shutdown();
    const again = open(dir);
    expect(again.find(session.id, "one")).toMatchObject({ ownerRuntimeId: owner, state: "interrupted", reason: "restart", revision: 4 });
    expect(again.events(session.id, id, 2)?.events.map(e => e.type)).toEqual(["run.waiting", "run.interrupted"]);
  });

  it("rolls back snapshot and input on event failure", () => {
    const dir = home();
    open(dir).close();
    const db = openDatabase(dir);
    db.exec("CREATE TRIGGER reject_write BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'disk failure'); END");
    db.close();
    const ledger = open(dir);
    expect(ledger.create(session, "one", "interactive")).toBeUndefined();
    expect(ledger.available).toBe(false);
    const restarted = open(dir);
    expect(restarted.list(session.id)?.runs).toEqual([]);
    expect(restarted.find(session.id, "one")).toBeUndefined();
  });

  it("preserves newer schemas and refuses to dispatch unrecorded work", async () => {
    const dir = home(), data = path.join(dir, "data");
    fs.mkdirSync(data);
    const db = openDatabase(data);
    db.exec("PRAGMA user_version=42");
    db.close();
    const { client, sessionId, manager } = await connect({ home: dir });
    expect(client.init._meta.codeaw.runEvents).toBe(false);
    const spy = vi.spyOn(tb!.bridge.registry.get("fake"), "request");
    await expect(client.request("session/prompt", promptText(sessionId, "echo unsafe"))).rejects.toThrow();
    await expect(manager.startBridgeTurn(sessionId, "echo unsafe", {}, { queueIfBusy: true })).rejects.toThrow();
    expect(spy.mock.calls.some(([method]) => method === "session/prompt")).toBe(false);
    const check = openDatabase(data);
    expect(check.prepare("PRAGMA user_version").get()?.user_version).toBe(42);
    check.close();
  });
});

describe("bridge run recording", () => {
  it("deduplicates concurrent requests and exposes ordered, content-free events after restart", async () => {
    const dir = home();
    const { client, sessionId } = await connect({ home: dir });
    const promptId = randomUUID(), params = promptText(sessionId, "echo SECRET_INPUT", { clientPromptId: promptId });
    await Promise.all([client.request("session/prompt", params), client.request("session/prompt", params)]);
    expect(client.init._meta.codeaw.runEvents).toBe(1);
    const { runs } = await client.request("_codeaw/runs/list", { sessionId });
    expect(runs).toMatchObject([{ kind: "interactive", sessionId, promptId, state: "completed", attempt: 1 }]);
    const { runId, turnId } = runs[0];
    expect(new Set([runId, turnId, promptId]).size).toBe(3);
    client.close(); await tb!.stop();
    tb = await startTestBridge({ home: dir });
    c = await TestClient.connect(tb.url, tb.tokenFor("tablet"));
    await c.request("session/load", { sessionId, cwd: dir, mcpServers: [] });
    expect((await c.request("session/prompt", params))._meta.codeaw.duplicate).toBe(true);
    expect((await c.request("_codeaw/runs/list", { sessionId })).runs).toEqual(runs);
    const { events } = await c.request("_codeaw/runs/events", { sessionId, runId });
    expect(events).toMatchObject([ { v: 1, seq: 1, type: "run.created" }, { v: 1, seq: 2, type: "run.started", turnId },
      { v: 1, seq: 3, type: "run.completed", turnId, revision: 3, rootRunId: runId } ]);
    expect(JSON.stringify({ runs, events })).not.toContain("SECRET_INPUT");
    await expect(c.request("_codeaw/runs/list", { sessionId, before: -1 })).rejects.toThrow();
  });

  it("separates a queued removal from its waiting parent and delegated child", async () => {
    const { client, sessionId, manager } = await connect({ mcpHttp: true, mcp: { conversations: true } });
    const target = (await newFakeSession(client, tb!.home)).sessionId;
    let answer!: (value: any) => void;
    client.permissionAnswer = () => new Promise(resolve => { answer = resolve; });
    const first = client.request("session/prompt", promptText(sessionId, "perm"));
    await client.waitFor(() => !!answer);
    const queued = await manager.startBridgeTurn(sessionId, "echo never", {}, { queueIfBusy: true });
    const [pending, parent] = manager.listRuns({ sessionId }).runs;
    expect(pending).toMatchObject({ kind: "background", state: "queued", attempt: 0 });
    expect(parent).toMatchObject({ state: "waiting", reason: "approval" });
    manager.removePrompt({ sessionId, promptId: queued.promptId });
    expect((await queued.done).stopReason).toBe("cancelled");
    await manager.mcpContinueConversation(sessionId, target, "echo ok");
    await client.waitFor(() => manager.listRuns({ sessionId: target }).runs[0]?.state === "completed");
    expect(manager.listRuns({ sessionId: target }).runs).toMatchObject([{ kind: "delegated", parentRunId: parent.runId, rootRunId: parent.runId }]);
    answer({ outcome: { outcome: "selected", optionId: "reject" } });
    await first;
    expect(manager.listRuns({ sessionId }).runs.map(r => r.state)).toEqual(["cancelled", "completed"]);
    expect(manager.runEvents({ sessionId, runId: parent.runId }).events.map(e => e.type)).toEqual([
      "run.created", "run.started", "run.waiting", "run.resumed", "run.completed",
    ]);
  });

  it("queues only an explicit steering rejection, never an uncertain send", async () => {
    const { client, sessionId, manager } = await connect({ steering: true });
    const first = client.request("session/prompt", promptText(sessionId, "slow 20"));
    await client.waitFor(() => client.text(sessionId).length > 0);
    const agent = tb!.bridge.registry.get("fake");
    const spy = vi.spyOn(agent, "request");
    spy.mockRejectedValueOnce(new Error("lost acknowledgement"));
    await expect(client.request("session/prompt", promptText(sessionId, "echo never"))).rejects.toThrow();
    spy.mockResolvedValueOnce({ outcome: "promptRequired" });
    const next = client.request("session/prompt", promptText(sessionId, "echo later"));
    await Promise.all([first, next]);
    expect(client.text(sessionId)).not.toContain("never");
    expect(client.text(sessionId)).toContain("later");
    expect(manager.listRuns({ sessionId }).runs.map(r => r.state)).toEqual(["completed", "completed"]);
  });

  it("resumes a quota pause with one new turn, not a new run", async () => {
    const { client, sessionId, manager } = await connect({ agentId: "claude-acp" });
    await expect(client.request("session/prompt", promptText(sessionId, "quota-failure"))).rejects.toThrow();
    const [paused] = manager.listRuns({ sessionId }).runs;
    expect(paused).toMatchObject({ state: "paused", reason: "quota", attempt: 1 });
    await Promise.all([manager.continueQuotaBlocked("claude"), manager.continueQuotaBlocked("claude")]);
    const { runs } = manager.listRuns({ sessionId });
    expect(runs).toMatchObject([{ runId: paused.runId, state: "completed", attempt: 2 }]);
    expect(runs[0].turnId).not.toBe(paused.turnId);
  });

  it("ignores desktop history and repeated snapshots, but records live native state", async () => {
    const { sessionId, manager } = await connect();
    const backend = parseExtId(sessionId).backendId;
    manager.onHistoryReset("fake", backend, [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old" } }]);
    const idle = { connection: "desktop", connected: true, state: "idle", completedTurnId: "past" } as const;
    manager.onSessionState("fake", backend, idle);
    expect(manager.listRuns({ sessionId }).runs).toEqual([]);
    const running = { ...idle, state: "running", turnId: "now" } as const;
    manager.onSessionState("fake", backend, running);
    manager.onSessionState("fake", backend, running);
    manager.onSessionState("fake", backend, { ...idle, completedTurnId: "now", stopReason: "end_turn" });
    expect(manager.listRuns({ sessionId }).runs).toMatchObject([{ kind: "observed", nativeTurnId: "now", state: "completed" }]);
  });
});
