import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { providerFailure } from "../src/runtime/budget.js";
import { RunLedger } from "../src/runtime/runs.js";
import { openDatabase } from "../src/runtime/sqlite.js";
import { extId, parseExtId } from "../src/session/identity.js";
import { continuationBackoff, retryDelay } from "../src/session/quota.js";
import { TurnControl } from "../src/session/turn-control.js";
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
/** Makes the agent refuse the next `count` prompts as a provider would. */
function failPrompts(count: number, message: string) {
  const agent = tb!.bridge.registry.get("claude-acp");
  const request = agent.request.bind(agent);
  const seen = { prompts: 0 };
  vi.spyOn(agent, "request").mockImplementation((method: string, ...rest: any[]) =>
    method === "session/prompt" && seen.prompts++ < count ? Promise.reject(new Error(message)) : (request as any)(method, ...rest));
  return seen;
}
let skew = 0;
/** Moves the clock forward without stopping it. */
function clock(ms: number) {
  if (!skew) {
    const now = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => now() + skew);
  }
  skew += ms;
}
afterEach(async () => {
  skew = 0;
  c?.close(); c = undefined;
  await tb?.stop(); tb = undefined;
  vi.restoreAllMocks();
  for (const ledger of ledgers.splice(0)) ledger.close();
  for (const dir of homes.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe("runtime storage", () => {
  it("counts distinct remote chats toward concurrency, unknown requests separately, and every task toward the total", () => {
    const ledger = open(home()), id = ledger.create(session, "root", "interactive")!;
    ledger.start(id, "root");
    const policy = {
      id: randomUUID(), bridgeId: `b_${"f".repeat(32)}`, sourceSessionId: session.id, createdAt: Date.now(), scope: "persistent" as const,
      agents: ["fake"], workspaces: ["@projectless"], models: ["@default"], reasoning: ["@default"],
      operations: ["continue_conversation" as const], permissions: ["user" as const], maxTasks: 5, maxConcurrency: 2, maxMinutes: 1,
    };
    ledger.delegations.grant(policy, "generation", "device");
    const reserve = (key: string, behind?: string) => ledger.reservePeerChild(id, key, key, key, policy, "generation", behind);
    reserve("one");
    ledger.acceptPeerChild("one", "run1", "peer/A");
    reserve("two", "peer/A");
    ledger.acceptPeerChild("two", "run2", "peer/A");
    expect(ledger.delegations.history()?.policies[0]).toMatchObject({ active: 1, used: 2 });
    expect(reserve("three")).toBe(id);
    expect(ledger.delegations.history()?.policies[0]).toMatchObject({ active: 2, used: 3 });
    expect(() => reserve("four")).toThrow("concurrency");
    ledger.acceptPeerChild("three", "run3", "peer/B");
    expect(() => reserve("four")).toThrow("concurrency");
    expect(reserve("four", "peer/A")).toBe(id);
    expect(() => reserve("five", "peer/B")).toThrow("concurrency");
    ledger.acceptPeerChild("four", "run4", "peer/A");
    expect(reserve("five", "peer/B")).toBe(id);
    expect(() => reserve("six", "peer/A")).toThrow("task limit");
  });

  it("persists scoped policy authority, revocation and negative receipts, not original payloads", () => {
    const dir = home(), ledger = open(dir);
    const bridgeId = `b_${"f".repeat(32)}`, id = randomUUID();
    const grant = {
      id, bridgeId, sourceSessionId: session.id, createdAt: Date.now(), scope: "persistent" as const,
      agents: ["fake"], workspaces: ["@projectless"], models: ["@default"], reasoning: ["@default"],
      operations: ["continue_conversation" as const], permissions: ["user" as const], maxTasks: 2, maxConcurrency: 1, maxMinutes: 1,
    };
    ledger.delegations.grant(grant, "generation", "device");
    ledger.beginPeerRequest("mutation", "fingerprint");
    expect(ledger.rejectPeerRequest("mutation", "busy")).toBe(true);
    ledger.close();
    const restored = open(dir);
    expect(restored.delegations.current(session.id, bridgeId, "generation")?.policy).toEqual(grant);
    expect(restored.peerReceipt("mutation", "fingerprint")).toEqual({ outcome: "rejected" });
    expect(restored.peerReceipt("mutation", "different")).toEqual({ outcome: "uncertain" });
    expect(restored.beginPeerRequest("mutation", "fingerprint")?.receipt).toEqual({ rejected: "busy" });
    restored.delegations.revoke(id, "device");
    restored.close();
    const revoked = open(dir);
    expect(revoked.delegations.current(session.id, bridgeId, "generation")?.policy).toBeUndefined();
    expect(revoked.delegations.history()?.audit.map(e => e.event)).toEqual(["revoked", "granted"]);
    revoked.delegations.grant({ ...grant, id: randomUUID() }, "generation", "device");
    expect(revoked.delegations.current(session.id, bridgeId, "new-link")?.policy).toBeUndefined();
  });

  it("releases a confirmed negative reservation exactly once and never refunds accepted or unknown work", () => {
    const dir = home(), ledger = open(dir);
    const parent = ledger.create(session, "prompt", "interactive")!;
    ledger.start(parent, "prompt");
    ledger.reservePeerChild(parent, "peer/negative", "hash");
    ledger.reservePeerChild(parent, "peer/positive", "hash");
    ledger.reservePeerChild(parent, "peer/unknown", "hash");
    ledger.reservePeerChild(parent, "peer/fourth", "hash");
    ledger.acceptPeerChild("peer/positive", "peer/run", "peer/session");
    expect(ledger.rejectPeerChild("peer/negative")).toBe(true);
    expect(ledger.rejectPeerChild("peer/negative")).toBe(false);
    expect(ledger.rejectPeerChild("peer/positive")).toBe(false);
    expect(ledger.budget(parent)?.children).toBe(3);
    ledger.reservePeerChild(parent, "peer/new", "hash");
    ledger.close();
    const reopened = open(dir);
    expect(reopened.budget(parent)?.children).toBe(4);
    expect(() => reopened.reservePeerChild(parent, "peer/negative", "hash")).toThrow("rejected");
    expect(reopened.related(reopened.get(parent)!)?.peerChildren).toEqual(expect.arrayContaining([
      expect.objectContaining({ request: "peer/negative", status: "rejected" }),
      expect.objectContaining({ request: "peer/positive", status: "admitted" }),
      expect.objectContaining({ request: "peer/unknown", status: "uncertain" }),
      expect.objectContaining({ request: "peer/fourth", status: "uncertain" }),
    ]));
  });

  it("preserves peer receipts and refuses to repeat ambiguous operations after restart", () => {
    const dir = home(), ledger = open(dir);
    const parent = ledger.create(session, "prompt", "interactive")!;
    ledger.start(parent, "prompt");
    ledger.reservePeerChild(parent, "request", "digest");
    ledger.reservePeerChild(parent, "request", "digest");
    expect(ledger.budget(parent)?.children).toBe(1);
    expect(ledger.beginPeerRequest("request", "digest")?.receipt).toBeUndefined();
    const receipt = { runId: randomUUID() };
    ledger.completePeerRequest("request", receipt);
    ledger.beginPeerRequest("lost", "other");
    ledger.close();
    const restarted = open(dir);
    expect(restarted.beginPeerRequest("request", "digest")).toEqual({ receipt });
    expect(() => restarted.beginPeerRequest("request", "altered")).toThrow("different arguments");
    expect(() => restarted.beginPeerRequest("lost", "other")).toThrow("already attempted");
    expect(() => restarted.reservePeerChild(parent, "another request", "another")).toThrow("active interactive");
  });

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
    const child = manager.listRuns({ sessionId: target }).runs[0];
    manager.showCard(sessionId, { kind: "files", files: [{ path: "result.txt", name: "result.txt", size: 5 }] });
    expect(manager.runDetails({ sessionId, runId: parent.runId }).artifacts).toBeUndefined();
    expect(manager.runDetails({ sessionId, runId: parent.runId, artifacts: true }).artifacts).toEqual([{ path: "result.txt", name: "result.txt", size: 5 }]);
    expect(manager.runDetails({ sessionId: target, runId: child.runId, artifacts: true }).artifacts).toEqual([]);
    expect(manager.runDetails({ sessionId, promptId: parent.promptId }).children).toContainEqual(child);
    expect(manager.runDetails({ sessionId: target, runId: child.runId }).parent?.runId).toBe(parent.runId);
    expect(() => manager.runDetails({ sessionId, runId: child.runId })).toThrow();
    expect(manager.listRuns({ all: true }).runs.map(r => r.runId)).toContain(child.runId);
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
    expect(manager.runDetails({ ...paused }).budget).toMatchObject({ models: 2 });
  });

  it.each(["session", "legacy-marker"])("never resumes a quota pause across a user stop: %s", async kind => {
    const { client, sessionId, manager } = await connect({ agentId: "claude-acp" });
    await expect(client.request("session/prompt", promptText(sessionId, "quota-failure"))).rejects.toThrow();
    const [paused] = manager.listRuns({ sessionId }).runs;
    expect(paused.state).toBe("paused");
    if (kind === "session") await manager.cancel({} as any, { sessionId });
    else (manager as any).runs.stop(sessionId); // Before the pause was covered by the same transaction.
    await manager.continueQuotaBlocked("claude");
    expect(manager.listRuns({ sessionId }).runs).toMatchObject([{ runId: paused.runId, state: "cancelled", attempt: 1 }]);
    expect((manager as any).store.readMeta(sessionId).quotaBlocked).toBeUndefined();
    expect(client.text(sessionId, "user_message_chunk")).not.toContain("繼續");
  });

  it("does not spend a fresh allowance when a background quota attempt already consumed the limit", async () => {
    const { sessionId, manager } = await connect({ agentId: "claude-acp", runtime: { modelCalls: 1 } });
    await expect(manager.startBridgeTurn(sessionId, "quota-failure", {}, { queueIfBusy: false }).then(t => t.done)).rejects.toThrow();
    const [original] = manager.listRuns({ sessionId }).runs;
    await manager.continueQuotaBlocked("claude");
    await manager.continueQuotaBlocked("claude");
    expect(manager.listRuns({ sessionId }).runs).toMatchObject([{ runId: original.runId, state: "failed", reason: "budget" }]);
    expect(manager.runDetails({ ...original }).budget).toMatchObject({ models: 1 });
  });

  it("resumes an interactive quota pause without enforcing runtime.modelCalls", async () => {
    const { client, sessionId, manager } = await connect({ agentId: "claude-acp", runtime: { modelCalls: 1 } });
    await expect(client.request("session/prompt", promptText(sessionId, "quota-failure"))).rejects.toThrow();
    const [original] = manager.listRuns({ sessionId }).runs;
    await manager.continueQuotaBlocked("claude");
    expect(manager.listRuns({ sessionId }).runs).toMatchObject([{ runId: original.runId, state: "completed", attempt: 2 }]);
    expect(manager.runDetails({ ...original }).budget).toMatchObject({ models: 2, limits: {} });
  });

  it("holds an automatic continuation until the provider's own retry time", async () => {
    const { client, sessionId, manager } = await connect({ agentId: "claude-acp" });
    const limited = failPrompts(1, "API Error: Request rejected (429) · This request would exceed your account's rate limit. Please try again later. (retry after 1h58m34s)");
    await expect(client.request("session/prompt", promptText(sessionId, "echo work"))).rejects.toThrow();
    const blocked = (manager as any).sessions.get(sessionId).meta.quotaBlocked;
    expect(blocked.retryAt - blocked.at).toBe(7_114_000 + 5000);
    // Another account of the same provider has quota. That proves nothing for this chat.
    await manager.continueQuotaBlocked("claude");
    expect(manager.listRuns({ sessionId }).runs).toMatchObject([{ state: "paused", reason: "quota", attempt: 1 }]);
    expect(limited.prompts).toBe(1);
    clock(7_100_000);
    await manager.continueQuotaBlocked("claude");
    expect(limited.prompts).toBe(1);
    clock(20_000);
    await manager.continueQuotaBlocked("claude");
    expect(manager.listRuns({ sessionId }).runs).toMatchObject([{ state: "completed", attempt: 2 }]);
    expect((manager as any).sessions.get(sessionId).meta.quotaBlocked).toBeUndefined();
  });

  it("waits longer after each automatic continuation that hits the limit again", async () => {
    const { client, sessionId, manager } = await connect({ agentId: "claude-acp" });
    const limited = failPrompts(3, "All credentials for model pinned/claude are cooling down (last error: rate_limit_error)");
    const marker = () => (manager as any).sessions.get(sessionId).meta.quotaBlocked;
    await expect(client.request("session/prompt", promptText(sessionId, "echo work"))).rejects.toThrow();
    expect(marker()).not.toHaveProperty("retryAt");
    for (const [minutes, prompts] of [[15, 2], [30, 3]]) {
      await manager.continueQuotaBlocked("claude");
      expect(limited.prompts).toBe(prompts);
      expect(Math.round((marker().retryAt - marker().at) / 60_000)).toBe(minutes);
      // The provider still looks recovered at every later poll.
      await manager.continueQuotaBlocked("claude");
      expect(limited.prompts).toBe(prompts);
      clock(minutes * 60_000 + 1000);
    }
    await manager.continueQuotaBlocked("claude");
    expect(manager.listRuns({ sessionId }).runs).toMatchObject([{ state: "completed", attempt: 4 }]);
    expect(marker()).toBeUndefined();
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

describe("durable decisions and budgets", () => {
  it("separates quota failures from authentication, context and overload", () => {
    expect(["429", "RESOURCE_EXHAUSTED", "401 quota", "context_length_exceeded", "503 capacity", "offline"].map(providerFailure))
      .toEqual(["rate_limit", "quota", "auth", "context", "overload", "provider"]);
  });

  it("reads the wait a provider asks for, and nothing from a date or an unrelated number", () => {
    expect([
      "Request rejected (429) · Please try again later. (retry after 1h58m34s)", "Retry-After: 120", "retry after 120.",
      "Please retry in 36.8s.", "try again in 5 minutes", "retry_after=500ms", "Retry after 1 h 2 min",
    ].map(retryDelay)).toEqual([7_114_000, 120_000, 120_000, 36_800, 300_000, 500, 3_720_000]);
    expect([
      "Please try again later.", "retry after 2026-12-22T09:20:00Z", "try again at 5:20 PM", "retry after 12:30",
      "retry after 3 attempts", "retry after 0s", "retry after 400d",
    ].map(retryDelay)).toEqual(Array(7).fill(undefined));
    expect([0, 1, 2, 3, 4, 9].map(continuationBackoff).map(ms => ms / 60_000)).toEqual([0, 15, 30, 60, 120, 120]);
  });

  it("reserves the last remaining model call for a queued bounded child", () => {
    const ledger = new RunLedger(home(), { modelCalls: 1, allowBackgroundDelegation: true });
    ledgers.push(ledger);
    const root = ledger.create(session, "root", "background")!;
    ledger.start(root, "root");
    const child = ledger.create(session, "child", "delegated", { parentRunId: root }, false)!;
    expect(() => ledger.create(session, "child2", "delegated", { parentRunId: root }, false)).toThrow(/model budget/);
    expect(() => ledger.consume(root, "models")).toThrow(/exhausted/);
    ledger.transition(child, "cancelled");
    ledger.consume(root, "models");
    expect(ledger.budget(root)).toMatchObject({ models: 1, children: 1 });
  });

  it("binds an approval CAS to the original operation, run and deadline; competing replies settle once", async () => {
    const ledger = open(home());
    const controls = ledger.controls;
    const runId = ledger.create(session, "approval", "interactive")!;
    const approval = { sessionId: session.id, runId, requestId: "r", kind: "permission" as const,
      digest: "bound", expiresAt: Date.now() + 60_000, operationId: "action" };
    expect(controls.request(approval)).toBe(true);
    for (const change of [{ runId: "other" }, { operationId: "other" }, { digest: "changed" },
      { expiresAt: approval.expiresAt + 1 }, { kind: "elicitation" as const }]) {
      expect(controls.decide({ ...approval, ...change }, "allow_once", false)).toBe(false);
    }
    const race = await Promise.all(["allow_once", "reject_once"].map(answer =>
      Promise.resolve().then(() => controls.decide(approval, answer, false))));
    expect(race.filter(Boolean)).toHaveLength(1);
    expect(controls.inbox()?.pending).toEqual([]);
    const expired = { ...approval, requestId: "expired", expiresAt: Date.now() - 1 };
    controls.request(expired);
    expect(controls.decide({ ...expired, expiresAt: Date.now() + 120_000 }, "allow_once", false)).toBe(false);
    expect(controls.decide(expired, "allow_once", false)).toBe(false);
  });

  it("invalidates approvals on restart, never repeats a dispatch, and reconciles once", () => {
    const dir = home(), ledger = open(dir);
    const id = ledger.create(session, "one", "interactive")!;
    ledger.start(id, "one");
    const store = ledger.controls;
    const approval = { sessionId: session.id, runId: id, requestId: "q", kind: "permission" as const, digest: "hash", expiresAt: Date.now() + 60_000 };
    store.request(approval);
    const expired = { ...approval, requestId: "old", expiresAt: Date.now() - 1 };
    store.request(expired);
    expect(store.decide(expired, "allow_once", false)).toBe(false);
    const op = store.prepare(session.id, id, "write", "write_file", "hash")!;
    store.prepare(session.id, id, "waiting", "write_file", "hash");
    expect(store.dispatch(op, "changed")).toBe(false);
    expect(store.dispatch(op, "hash")).toBe(true);
    expect(store.dispatch(op, "hash")).toBe(false);
    expect(() => store.prepare(session.id, id, "write", "write_file", "hash")).toThrow(/Duplicate/);
    ledger.close();
    const recovered = open(dir).controls;
    expect(recovered.decide(approval, "allow_once", false)).toBe(false);
    expect(recovered.inbox()).toMatchObject({ pending: [], uncertain: [{ operationId: op, revision: 3 }] });
    expect(recovered.receipts(session.id, id)?.map(r => r.status)).toEqual(["unknown", "failed"]);
    expect(recovered.reconcile(session.id, op, 2)).toBe(false);
    expect(recovered.reconcile("other", op, 3)).toBe(false);
    expect(recovered.reconcile(session.id, op, 3)).toBe(true);
    expect(recovered.reconcile(session.id, op, 3)).toBe(false);
    expect(recovered.inbox()?.uncertain).toEqual([]);
  });

  it("upgrades v1 history without inventing usage, and only allocates a paused root on resume", () => {
    const dir = home(), ledger = open(dir);
    const id = ledger.create(session, "one", "interactive")!;
    ledger.start(id, "one");
    ledger.transition(id, "paused", "quota");
    ledger.close();
    const db = openDatabase(dir);
    db.exec("DROP TABLE approvals; DROP TABLE operations; DROP TABLE allocations; DROP TABLE budgets; DROP TABLE background_usage; PRAGMA user_version=1");
    db.close();
    const upgraded = open(dir);
    expect(upgraded.budget(id)).toBeUndefined();
    expect(upgraded.start(id, "retry", "one")).toBe(id);
    expect(upgraded.budget(id)).toMatchObject({ usage: "unknown" });
    upgraded.close();
    expect(open(dir).get(id)).toMatchObject({ state: "interrupted", attempt: 2 });
  });

  it("shares usage across children and clears pre-upgrade ceilings on interactive resume", () => {
    const dir = home(), ledger = new RunLedger(dir, { modelCalls: 2, children: 1, workers: 1, highWorkers: 0, minutes: 30 });
    ledgers.push(ledger);
    const root = ledger.create(session, "root", "interactive")!;
    ledger.start(root, "root");
    ledger.consume(root, "models");
    ledger.report(root, 15);
    const child = ledger.create(session, "child", "delegated", { parentRunId: root })!;
    ledger.start(child, "child");
    ledger.consume(child, "models");
    ledger.report(child);
    ledger.consume(child, "tools");
    expect(() => ledger.create(session, "nested", "delegated", { parentRunId: child })).toThrow(/depth/);
    expect(ledger.budget(child)).toEqual(ledger.budget(root));
    const op = ledger.controls.prepare(session.id, child, "call", "mcp", "hash")!;
    ledger.controls.dispatch(op, "hash");
    ledger.transition(child, "completed");
    expect(ledger.controls.uncertain(root)).toBe(true);
    ledger.transition(root, "paused", "quota");
    const before = ledger.budget(root);
    ledger.close();
    // A paused run from an older bridge still has all ceilings in its saved profile.
    const db = openDatabase(dir);
    db.prepare("UPDATE budgets SET profile=?,deadline=? WHERE id=?").run(
      JSON.stringify({ workers: 1, highWorkers: 0, children: 1, models: 2, tools: 1, minutes: 30 }),
      Date.now() - 1,
      root,
    );
    db.close();
    const again = open(dir);
    again.start(root, "resume", "root");
    expect(again.budget(root)).toEqual({ ...before, deadline: 0, limits: {} });
    expect(before).toMatchObject({ tokens: 15, usage: "partial", models: 2, tools: 1, children: 1 });
    again.consume(root, "tools", 1000);
    again.consume(root, "models", 40);
    expect(again.budget(root)).toMatchObject({ tools: 1001, models: 42, limits: {} });
    expect(again.available).toBe(true);
  });

  it("leaves a resumed interactive run uncapped without resetting calls or reviving a cancelled root", () => {
    const ledger = new RunLedger(home(), { modelCalls: 2, minutes: 30 });
    ledgers.push(ledger);
    const root = ledger.create(session, "root", "interactive")!, stopped = ledger.create(session, "stopped", "interactive")!;
    for (const [id, prompt] of [[root, "root"], [stopped, "stopped"]]) {
      ledger.start(id, prompt);
      ledger.consume(id, "models");
      ledger.transition(id, "paused", "quota");
    }
    ledger.cancelTree(stopped);
    expect(ledger.budget(root)?.deadline).toBe(0);
    clock(5 * 3_600_000);
    expect(() => ledger.start(stopped, "again", "stopped")).toThrow(/cancelled/);
    expect(ledger.start(root, "resume", "root")).toBe(root);
    expect(ledger.budget(root)).toMatchObject({ deadline: 0, models: 1, limits: {} });
    ledger.consume(root, "models", 50);
    expect(ledger.budget(root)?.models).toBe(51);
  });

  it("admits local work and dispatches reviewed operations long after an interactive prompt started", () => {
    const ledger = new RunLedger(home(), { minutes: 1 });
    ledgers.push(ledger);
    const root = ledger.create(session, "root", "interactive")!;
    ledger.start(root, "root");
    clock(3_600_000);
    ledger.consume(root, "models");
    ledger.reservePeerChild(root, "peer/request", "hash");
    const child = ledger.create(session, "child", "delegated", { parentRunId: root })!;
    ledger.start(child, "child");
    clock(3_600_000);
    for (const id of [root, child]) {
      expect(ledger.budget(id)?.deadline).toBe(0);
      expect(ledger.budget(id)?.limits).not.toHaveProperty("minutes");
      ledger.consume(id, "tools");
      const op = ledger.controls.prepare(session.id, id, "call", "provider", "digest")!;
      expect(ledger.controls.dispatch(op, "digest")).toBe(true);
      ledger.controls.finish(op, "confirmed");
    }
    const pending = ledger.controls.prepare(session.id, child, "next", "provider", "digest")!;
    ledger.cancelTree(root);
    expect(ledger.controls.dispatch(pending, "digest")).toBe(false);
    expect(() => ledger.consume(child, "tools")).toThrow(/stopped/);
    expect(() => ledger.reservePeerChild(root, "peer/later", "hash")).toThrow(/cancelled/);
  });

  it("keeps deadlines for unattended roots, their children and incoming peer work", () => {
    const ledger = new RunLedger(home(), { minutes: 1, allowBackgroundDelegation: true });
    ledgers.push(ledger);
    const scheduled = ledger.create(session, "schedule", "scheduled")!;
    const background = ledger.create(session, "background", "background")!;
    ledger.start(scheduled, "schedule");
    ledger.start(background, "background");
    const child = ledger.create(session, "child", "delegated", { parentRunId: background }, false)!;
    ledger.start(child, "child");
    const peer = `b_${"1".repeat(32)}`;
    const remote = ledger.create(session, "remote", "delegated", {
      parentRunId: `${peer}/${randomUUID()}`, peerSourceSessionId: `${peer}/fake:parent`,
    })!;
    ledger.start(remote, "remote");
    expect(ledger.budget(child)?.deadline).toBe(ledger.budget(background)?.deadline);
    clock(61_000);
    for (const id of [scheduled, background, child, remote]) {
      expect(ledger.budget(id)?.limits.minutes).toBe(1);
      expect(() => ledger.consume(id, "tools")).toThrow(/expired/);
      const op = ledger.controls.prepare(session.id, id, "call", "provider", "digest")!;
      expect(ledger.controls.dispatch(op, "digest")).toBe(false);
    }
    expect(() => ledger.create(session, "late", "delegated", { parentRunId: scheduled }, false)).toThrow(/expired/);
  });

  it("keeps an idle local ACP caller's daily counters without ceilings or timeouts", () => {
    const dir = home(), ledger = new RunLedger(dir, { minutes: 1, children: 2, modelCalls: 2, workers: 1, highWorkers: 0 });
    ledgers.push(ledger);
    const delegate = (name: string) => ledger.create(session, name, "delegated", {}, true, "legacy-source")!;
    const first = delegate("first");
    ledger.start(first, "first");
    ledger.consume(first, "tools", 60);
    ledger.consume(first, "models", 40);
    ledger.transition(first, "completed");
    const second = delegate("second");
    const third = delegate("third");
    ledger.start(second, "second");
    ledger.start(third, "third");
    expect(ledger.budget(third)).toMatchObject({ children: 3, tools: 60, models: 40, deadline: 0, limits: {} });
    clock(3_600_000);
    ledger.consume(third, "tools");
    ledger.consume(third, "models", 5);
    expect(ledger.budget(third)).toMatchObject({ tools: 61, models: 45 });
  });

  it("enforces worker, high-effort, child and model caps for incoming peer delegations", () => {
    const ledger = new RunLedger(home(), { workers: 2, highWorkers: 1, children: 2, modelCalls: 3, minutes: 5 });
    ledgers.push(ledger);
    const peer = `b_${"2".repeat(32)}`;
    const parentRunId = `${peer}/${randomUUID()}`;
    const links = { parentRunId, peerSourceSessionId: `${peer}/fake:parent` };
    const first = ledger.create(session, "first", "delegated", links, true)!;
    ledger.start(first, "first");
    expect(() => ledger.create(session, "high2", "delegated", links, true)).toThrow(/High reasoning/);
    const second = ledger.create(session, "second", "delegated", links, false)!;
    ledger.start(second, "second");
    expect(() => ledger.create(session, "third", "delegated", links, false)).toThrow(/child budget/);
    ledger.consume(first, "models", 2);
    expect(() => ledger.consume(first, "models")).toThrow(/exhausted/);
    ledger.consume(second, "models");
    expect(() => ledger.consume(second, "models")).toThrow(/exhausted/);
    expect(ledger.budget(first)).toMatchObject({ children: 2, models: 3, limits: { workers: 2, highWorkers: 1, children: 2, models: 3, minutes: 5 } });
  });

  it("blocks unattended delegation and shares the daily cap across schedules", () => {
    const ledger = new RunLedger(home(), { dailyBackgroundCalls: 1 });
    ledgers.push(ledger);
    const a = ledger.create(session, "a", "scheduled")!, b = ledger.create(session, "b", "background")!;
    ledger.start(a, "a"); ledger.start(b, "b");
    for (const id of [a, b]) {
      ledger.consume(id, "tools", 60);
      expect(ledger.budget(id)?.tools).toBe(60);
      expect(ledger.budget(id)?.limits).not.toHaveProperty("tools");
    }
    ledger.consume(a, "models");
    expect(() => ledger.consume(b, "models")).toThrow(/Daily/);
    expect(() => ledger.create(session, "c", "delegated", { parentRunId: b }, false)).toThrow(/disabled/);
    expect(ledger.find(session.id, "c")).toBeUndefined();
    expect(ledger.budget(b)).toMatchObject({ children: 0, models: 0 });
    ledger.cancelTree(a);
    expect(() => ledger.consume(a, "tools")).toThrow(/stopped/);
  });

  it("exposes a redacted request to an unattached device and accepts one racing answer", async () => {
    const { client, sessionId } = await connect();
    const tablet = await TestClient.connect(tb!.url, tb!.tokenFor("tablet"));
    try {
      expect(tablet.init._meta.codeaw).toMatchObject({ inbox: true, managedQuota: true });
      await tablet.notify("_codeaw/client/state", { inbox: true });
      await tablet.request("_codeaw/inbox/list", {});
      const first = client.request("session/prompt", promptText(sessionId, "perm"));
      await tablet.waitFor(() => tablet.received.some(r => r.method === "_codeaw/inbox/changed"));
      const { pending: [entry] } = await tablet.request("_codeaw/inbox/list", {});
      expect(entry).toMatchObject({ sessionId, revision: 1, kind: "permission" });
      expect(JSON.stringify(entry)).not.toContain("build");
      const reply = { ...entry, optionId: "allow" };
      for (const wrong of [{ revision: 2 }, { optionId: "fake" }, { runId: "other" }]) {
        await expect(tablet.request("_codeaw/inbox/respond", { ...reply, ...wrong })).rejects.toThrow();
      }
      const decisions = await Promise.allSettled([client, tablet].map(c => c.request("_codeaw/inbox/respond", reply)));
      expect(decisions.filter(d => d.status === "fulfilled")).toHaveLength(1);
      await first;
      expect(client.events(sessionId, "permission_resolved")).toHaveLength(1);
      expect(await tablet.request("_codeaw/inbox/list", {})).toEqual({ pending: [], uncertain: [] });
      expect(await tablet.request("_codeaw/runs/get", entry)).toMatchObject({ receipts: [{ status: "confirmed", requestId: entry.requestId }] });
    } finally { tablet.close(); }
  });

  it("admits concurrent local high-cost workers past legacy ceilings while still blocking nested delegation", async () => {
    const { client, sessionId, manager } = await connect({ mcpHttp: true, mcp: { conversations: true } });
    await client.notify("_codeaw/client/state", { inbox: true });
    const targets: string[] = [];
    for (let i = 0; i < 5; i++) targets.push((await newFakeSession(client, tb!.home)).sessionId);
    const root = client.request("session/prompt", promptText(sessionId, "perm"));
    await client.waitFor(() => manager.inbox().pending.length === 1);
    const results = await Promise.all(targets.slice(0, 4).map(id => manager.mcpContinueConversation(sessionId, id, "slow 10")));
    expect(results).toHaveLength(4);
    const child = results[0];
    await expect(manager.mcpContinueConversation(child.sessionId, targets[4], "echo no")).rejects.toThrow(/delegated/);
    for (const started of results) {
      expect(await manager.mcpFollowConversation(sessionId, started.sessionId, { cursor: started.cursor, waitMs: 3000 })).toMatchObject({ state: "idle" });
    }
    await client.waitFor(() => client.received.some(r => r.method === "_codeaw/runs/child" && r.params.runId === child.runId));
    await manager.mcpContinueConversation(sessionId, targets[4], "echo ok");
    await client.waitFor(() => manager.listRuns({ sessionId: targets[4] }).runs[0]?.state === "completed");
    const [entry] = manager.inbox().pending;
    expect(manager.runDetails(entry).budget).toMatchObject({ children: 5, models: 6, limits: {} });
    await client.request("_codeaw/inbox/respond", { ...entry, optionId: "reject" });
    await root;
  });

  it("lets delegated tools pass 50 calls, then still asks permission and counts each tool once", async () => {
    const { client, sessionId, manager } = await connect({ mcpHttp: true, mcp: { conversations: true } });
    const arm = vi.spyOn(TurnControl.prototype, "arm");
    const target = (await newFakeSession(client, tb!.home)).sessionId;
    const root = client.request("session/prompt", promptText(sessionId, "perm"));
    await client.waitFor(() => manager.inbox().pending.length === 1);
    const [parent] = manager.inbox().pending;
    const child = await manager.startDelegatedConversation(sessionId, target, "tools 60");
    expect(await child.done).toMatchObject({ status: "completed", summary: "done" });
    const next = await manager.startDelegatedConversation(sessionId, target, "perm");
    await client.waitFor(() => manager.inbox().pending.some(p => p.runId === next.runId));
    const approval = manager.inbox().pending.find(p => p.runId === next.runId)!;
    await client.request("_codeaw/inbox/respond", { ...approval, optionId: "allow" });
    expect(await next.done).toMatchObject({ status: "completed", summary: "allowed" });
    expect(manager.runDetails(next).receipts).toMatchObject([{ status: "confirmed" }]);
    await client.request("_codeaw/inbox/respond", { ...parent, optionId: "reject" });
    expect((await root).stopReason).toBe("end_turn");
    const { budget } = manager.runDetails(parent);
    expect(budget).toMatchObject({ tools: 62, children: 2 });
    expect(budget?.limits).not.toHaveProperty("tools");
    expect(arm).not.toHaveBeenCalled();
  });

  it("arms a background timer without treating the tool count as a stop signal", async () => {
    const { sessionId, manager } = await connect({ runtime: { minutes: 1, toolCalls: 1 } });
    const arm = vi.spyOn(TurnControl.prototype, "arm");
    const turn = await manager.startBridgeTurn(sessionId, "tools 30", {}, { queueIfBusy: false });
    expect((await turn.done).stopReason).toBe("end_turn");
    const [run] = manager.listRuns({ sessionId }).runs;
    const { budget } = manager.runDetails({ ...run });
    expect(budget).toMatchObject({ tools: 30, limits: { minutes: 1 } });
    expect(arm).toHaveBeenCalledExactlyOnceWith(budget!.deadline, expect.any(Function));
  });

  it("cancels queued work alone, then stops a root and child but preserves another queued prompt", async () => {
    const { client, sessionId, manager } = await connect({ mcpHttp: true, mcp: { conversations: true } });
    const target = (await newFakeSession(client, tb!.home)).sessionId;
    const root = client.request("session/prompt", promptText(sessionId, "slow 200"));
    await client.waitFor(() => client.text(sessionId).length > 0);
    const child = await manager.mcpContinueConversation(sessionId, target, "slow 200");
    await client.waitFor(() => client.text(target).length > 0);
    clock(3_600_000);
    const remove = await manager.startBridgeTurn(sessionId, "echo never", {}, { queueIfBusy: true });
    const keep = await manager.startBridgeTurn(sessionId, "echo preserved", {}, { queueIfBusy: true });
    const [, queued, active] = manager.listRuns({ sessionId }).runs;
    await client.request("_codeaw/runs/cancel", { sessionId, runId: queued.runId });
    expect((await remove.done).stopReason).toBe("cancelled");
    expect(manager.runDetails({ ...active }).run.state).toBe("running");
    await client.request("_codeaw/runs/cancel", { sessionId, runId: active.runId });
    expect((await root).stopReason).toBe("cancelled");
    await keep.done;
    await client.waitFor(() => manager.runDetails(child).run.state === "cancelled" && client.text(sessionId).includes("preserved"));
    expect(client.text(sessionId)).not.toContain("never");
  });
});
