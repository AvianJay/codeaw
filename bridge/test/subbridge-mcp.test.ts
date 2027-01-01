import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { newFakeSession, promptText, startTestBridge, TestClient, type TestBridge } from "./helpers.js";

const nodes = new Set<TestBridge>();
const clients = new Set<TestClient>();

afterEach(async () => {
  vi.restoreAllMocks();
  for (const client of clients) client.close();
  for (const node of nodes) await node.stop();
  clients.clear();
  nodes.clear();
});

async function pair() {
  const options = { mcpHttp: true, mcp: { conversations: true } };
  const main = await startTestBridge(options);
  nodes.add(main);
  const worker = await startTestBridge({ ...options, steering: true, modelSettings: true, runtime: { workers: 1 } });
  nodes.add(worker);
  const a = main.bridge.subbridges, b = worker.bridge.subbridges;
  a.link(b.descriptor(worker.http), ["delegate"]);
  b.link(a.descriptor(main.http), ["delegate"]);
  await a.refresh();
  const phone = await TestClient.connect(main.url, main.tokenFor("phone"));
  clients.add(phone);
  const source = (await newFakeSession(phone, main.home, { autoAccept: "all" })).sessionId as string;
  phone.permissionAnswer = () => ({ outcome: { outcome: "selected", optionId: "confirm" } });
  // Real WS → ACP process → per-chat MCP HTTP → authenticated peer HTTP → ACP process.
  async function invoke(name: string, args: object, chat = source) {
    const start = phone.text(chat).length;
    await phone.request("session/prompt", promptText(chat, `mcp ${name} ${JSON.stringify(args)}`));
    const text = phone.text(chat).slice(start);
    if (!text.startsWith("tool-ok: ")) throw new Error(text.slice(0, 350));
    return JSON.parse(text.slice("tool-ok: ".length));
  }
  const create = () => invoke("create_conversation", { bridgeId: b.bridgeId, agentId: "fake", cwd: worker.home, mutationId: randomUUID() });
  const policy = (overrides: object = {}) => ({
    scope: "persistent", sourceSessionId: source, bridgeId: b.bridgeId,
    agents: ["fake"], models: ["deep"], reasoning: ["high"], workspaces: [worker.home],
    operations: ["list_conversations", "create_conversation", "continue_conversation", "follow_conversation",
      "get_conversation_settings", "set_conversation_setting", "steer_conversation", "cancel_conversation"],
    permissions: ["user"], maxConcurrency: 1, maxTasks: 2, maxMinutes: 1, ...overrides,
  });
  async function admin(name = "", input?: object) {
    const response = await fetch(`${main.http}/api/subbridges/policies${name}`, {
      method: input ? "POST" : "GET", body: input && JSON.stringify(input),
      headers: { Authorization: `Bearer ${main.tokenFor("phone")}`, "Content-Type": "application/json" },
    });
    if (!response.ok) throw new Error(`Admin operation failed: ${response.status}`);
    return await response.json() as any;
  }
  return { main, worker, phone, source, invoke, create, a, b, bridgeId: b.bridgeId, admin, policy };
}

it("advertises only conversation actions permitted by the peer's active policy", async () => {
  const { invoke, create, admin, policy } = await pair();
  const idle = await create(), running = await create();
  await invoke("continue_conversation", { sessionId: running.sessionId, message: "slow 500", mutationId: randomUUID() });
  await invoke("steer_conversation", { sessionId: running.sessionId, message: "echo queued", delivery: "after_turn", mutationId: randomUUID() });
  await admin("/grant", policy({ operations: ["follow_conversation"], models: ["fast"], reasoning: ["low"] }));
  expect(await invoke("follow_conversation", { sessionId: idle.sessionId })).toMatchObject({ state: "idle", actions: [], canSteer: false });
  expect(await invoke("follow_conversation", { sessionId: running.sessionId })).toMatchObject({ state: "running", actions: [], canSteer: false });
  await admin("/grant", policy({ operations: ["follow_conversation", "continue_conversation"], models: ["fast"], reasoning: ["low"] }));
  expect(await invoke("follow_conversation", { sessionId: idle.sessionId })).toMatchObject({ actions: ["continue"] });
  expect(await invoke("follow_conversation", { sessionId: running.sessionId })).toMatchObject({ actions: ["queue_after_turn"] });
}, 40_000);

it("enforces scoped grants on the actual remote workspace, model, effort and permissions without repeating prompts", async () => {
  const { main, worker, phone, invoke, create, bridgeId, admin, policy } = await pair();
  await expect(admin("/grant", policy({ maxMinutes: 0 }))).rejects.toThrow("400");
  await expect(admin("/grant", policy({ expiresAt: Date.now() - 1 }))).rejects.toThrow("400");
  await expect(admin("/grant", policy({ scope: "run", sourceRunId: randomUUID() }))).rejects.toThrow("400");
  const grant = await admin("/grant", policy());
  const { sessionId } = await create();
  const other = await create();
  expect(await invoke("list_conversations", { bridgeId })).toMatchObject({ agents: [{ agentId: "fake" }] });
  await expect(invoke("create_conversation", { bridgeId, agentId: "fake", mutationId: randomUUID() })).rejects.toThrow("Workspace");
  await expect(invoke("create_conversation", { bridgeId, agentId: "alien", mutationId: randomUUID() })).rejects.toThrow("Agent");
  const send = (args: object = {}) => invoke("continue_conversation", { sessionId, mutationId: randomUUID(), message: "perm", ...args });
  await expect(send({ permissions: "auto_approve" })).rejects.toThrow("Permission mode");
  await expect(send()).rejects.toThrow("Current model");
  const set = (sessionId: string, configId: string, value: string) =>
    invoke("set_conversation_setting", { sessionId, configId, value, mutationId: randomUUID() });
  await expect(set(sessionId, "model", "fast")).rejects.toThrow("Model or reasoning");
  for (const id of [sessionId, other.sessionId]) {
    await set(id, "model", "deep");
    await set(id, "reasoning_effort", "high");
  }
  const started = await send({ message: "slow 500" });
  const child = worker.bridge.manager.runDetails({ sessionId: sessionId.slice(35), promptId: started.promptId }).run;
  expect(child.delegationDeadline! - child.createdAt).toBeLessThanOrEqual(60000);
  expect(child.delegationPolicyId).toBe(grant.id);
  await expect(send({ sessionId: other.sessionId })).rejects.toThrow("policy concurrency");
  expect((await invoke("follow_conversation", { sessionId })).canSteer).toBe(true);
  const control = { sessionId, promptId: started.promptId };
  await invoke("steer_conversation", { ...control, message: "another direction", mutationId: randomUUID() });
  await invoke("cancel_conversation", { ...control, mutationId: randomUUID() });
  await phone.waitFor(() => worker.bridge.manager.activeSessionCount === 0);
  const finish = await send({ message: "echo done" });
  expect((await invoke("follow_conversation", { sessionId, cursor: finish.cursor, waitMs: 3000 })).runState).toBe("completed");
  await expect(send()).rejects.toThrow("task limit");
  expect(phone.permissionSignals).toHaveLength(0);
  expect((await admin()).policies).toMatchObject([{ id: grant.id, used: 2, active: 0 }]);
  await admin("/revoke", { id: grant.id });
  const summary = await admin();
  expect(summary.policies).toHaveLength(0);
  expect(summary.audit).toEqual(expect.arrayContaining([expect.objectContaining({ event: "granted" }),
    expect.objectContaining({ event: "denied" }), expect.objectContaining({ event: "revoked" })]));
  expect(JSON.stringify(summary.audit)).not.toContain("another direction");
  phone.permissionAnswer = () => ({ outcome: { outcome: "selected", optionId: "reject" } });
  await expect(create()).rejects.toThrow("did not confirm");
  expect(main.bridge.manager.activeSessionCount).toBe(0);
}, 40000);

it("binds run and single-use grants; expired, replaced and unlinked grants convey no residual authority", async () => {
  const { main, worker, phone, source, invoke, create, a, b, policy, admin } = await pair();
  await admin("/grant", policy({ scope: "once" }));
  await create();
  expect((await admin()).policies).toHaveLength(0);
  const waiting = phone.request("session/prompt", promptText(source, "slow 500"));
  await phone.waitFor(() => main.bridge.manager.activeSessionCount === 1);
  const { runId } = (await admin()).sources.find((s: any) => s.sessionId === source);
  await admin("/grant", policy({ scope: "run", sourceRunId: runId, operations: ["create_conversation"] }));
  const manager = main.bridge.manager;
  const remoteCreate = () => manager.mcpPeer(source, b.bridgeId,
    { name: "create_conversation", agentId: "fake", cwd: worker.home, mutationId: randomUUID() });
  await expect(remoteCreate()).resolves.toMatchObject({ agentId: "fake" });
  await expect(manager.mcpPeer(source, b.bridgeId, { name: "list_conversations", offset: 0 })).rejects.toThrow("Operation");
  await phone.notify("session/cancel", { sessionId: source });
  await waiting;
  expect(phone.permissionSignals).toHaveLength(0);
  phone.permissionAnswer = () => ({ outcome: { outcome: "selected", optionId: "reject" } });
  await expect(create()).rejects.toThrow("did not confirm");
  await admin("/grant", policy({ expiresAt: Date.now() + 300 }));
  await phone.waitFor(() => manager.delegationPolicies().policies.length === 0);
  await expect(create()).rejects.toThrow("did not confirm");
  await admin("/grant", policy());
  await a.forget(b.bridgeId);
  expect((await admin()).policies).toHaveLength(0);
  await expect(invoke("list_conversations", { bridgeId: b.bridgeId })).rejects.toThrow("not enabled");
}, 40000);

it("reconciles lost replies past older unresolved receipts without another execution", async () => {
  const { main, worker, phone, source, invoke, create, a, bridgeId } = await pair();
  const { sessionId } = await create();
  const manager = main.bridge.manager;
  clearInterval(manager["reconcileTimer"]); // Advance the background sweep explicitly below.
  const ledger = manager["runs"];
  const generation = a.list().find(peer => peer.bridgeId === bridgeId)!.generation;
  const oldest = randomUUID(), fingerprint = "f".repeat(64);
  // Keep one reachable unknown receipt and enough retired links to fill a page.
  const oldSource = { id: "fake:historical", agentId: "fake", backendId: "historical" };
  const oldReservations = Array.from({ length: 64 }, (_, i) => {
    const prompt = randomUUID();
    const parent = ledger.create(oldSource, prompt, "interactive")!;
    ledger.start(parent, prompt);
    const key = `${bridgeId}/${i === 0 ? oldest : randomUUID()}`;
    ledger.reservePeerChild(parent, key, "digest", fingerprint, undefined, i === 0 ? generation : "retired");
    ledger.transition(parent, "completed");
    return { key, parent };
  });
  const lookup = [bridgeId, { lookup: oldest, fingerprint }, generation];
  const peerSend = a.call.bind(a);
  const peerCall = vi.spyOn(a, "call");
  const send = (mutationId: string) => invoke("continue_conversation", { sessionId, mutationId, message: "perm" });
  const admission = async (mutationId: string) => {
    const { runs } = await phone.request("_codeaw/runs/list", { sessionId: source });
    for (const run of runs) {
      const details = await phone.request("_codeaw/runs/get", { sessionId: source, runId: run.runId });
      const entry = details.peerChildren?.find((c: any) => c.request === `${bridgeId}/${mutationId}`);
      if (entry) return { status: entry.status, children: details.budget.children };
    }
    throw new Error("Missing admission");
  };
  const dropNext = () => {
    peerCall.mockImplementationOnce(async (...args) => {
      await peerSend(...args).catch(() => undefined);
      throw new Error("simulated lost response");
    });
  };
  const ok = randomUUID(), rejected = randomUUID(), uncertain = randomUUID();
  dropNext();
  await expect(send(ok)).rejects.toThrow("not confirmed");
  await phone.waitFor(() => worker.bridge.manager.activeSessionCount === 1);
  expect(await admission(ok)).toEqual({ status: "uncertain", children: 1 });
  await expect(send(rejected)).rejects.toThrow("busy");
  expect(await admission(rejected)).toEqual({ status: "rejected", children: 0 });
  dropNext();
  await expect(send(uncertain)).rejects.toThrow("not confirmed");
  expect(await admission(uncertain)).toEqual({ status: "uncertain", children: 1 });
  peerCall.mockClear();
  await manager.reconcilePeerAdmissions();
  expect(peerCall.mock.calls).toEqual([lookup]);
  expect(await admission(ok)).toEqual({ status: "uncertain", children: 1 });

  await manager.reconcilePeerAdmissions();
  expect(await admission(ok)).toEqual({ status: "admitted", children: 1 });
  expect(await admission(uncertain)).toEqual({ status: "rejected", children: 0 });

  peerCall.mockClear();
  await manager.reconcilePeerAdmissions();
  expect(peerCall.mock.calls).toEqual([lookup]);
  for (const { key, parent } of oldReservations) {
    expect(ledger.related(ledger.get(parent)!)?.peerChildren).toMatchObject([{ request: key, status: "uncertain" }]);
    expect(ledger.budget(parent)?.children).toBe(1);
  }
  await expect(send(uncertain)).rejects.toThrow("definitively rejected");
  expect((await send(ok)).duplicate).toBe(true);
  expect(worker.bridge.manager.listRuns({ sessionId: sessionId.slice(35) }).runs).toHaveLength(1);
}, 40000);

it("discovers eligible agents, confirms remote writes and limits settings, ownership, depth, concurrency and review", async () => {
  const { main, worker, phone, invoke, create, a, b, bridgeId } = await pair();
  expect(main.bridge.manager.mcp!.toolNames).toContain("cancel_conversation");
  expect(main.bridge.manager.mcp!.instructions).toContain("mutationId");
  expect((await invoke("list_conversations", {})).bridges).toMatchObject([{ bridgeId, online: true }]);
  const local = await newFakeSession(phone, "", { projectless: true });
  expect(await invoke("list_conversations", { projectless: true })).toMatchObject({ conversations: [{ sessionId: local.sessionId }] });
  await expect(invoke("list_conversations", { bridgeId, projectless: true })).rejects.toThrow("projectless is local only");
  expect(await invoke("list_conversations", { bridgeId })).toMatchObject({ agents: [{ agentId: "fake" }], conversations: [] });
  phone.permissionAnswer = () => ({ outcome: { outcome: "selected", optionId: "reject" } });
  await expect(create()).rejects.toThrow("did not confirm");
  phone.permissionAnswer = () => ({ outcome: { outcome: "selected", optionId: "confirm" } });
  await expect(invoke("create_conversation", { bridgeId, agentId: "fake", cwd: main.home, mutationId: randomUUID() }))
    .rejects.toThrow("unauthorized remote folder");
  const { sessionId } = await create();
  const other = await create();
  expect(sessionId.startsWith(`${bridgeId}/fake:`)).toBe(true);
  const stranger = (await newFakeSession(phone, main.home)).sessionId;
  await expect(invoke("follow_conversation", { sessionId }, stranger)).rejects.toThrow("eligible chat");
  await expect(invoke("follow_conversation", { sessionId, bridgeId: a.bridgeId })).rejects.toThrow("qualified");
  await expect(invoke("continue_conversation", { sessionId, message: "perm" })).rejects.toThrow("mutationId");
  const set = (configId: string, value: string) => invoke("set_conversation_setting", { sessionId, configId, value, mutationId: randomUUID() });
  await expect(set("mode", "code")).rejects.toThrow("configId");
  await set("model", "deep");
  await set("reasoning_effort", "high");
  expect((await invoke("get_conversation_settings", { sessionId })).configOptions)
    .toContainEqual(expect.objectContaining({ id: "reasoning_effort", currentValue: "high" }));
  const started = await invoke("continue_conversation", { sessionId, message: "perm", permissions: "review", mutationId: randomUUID() });
  const follow = () => invoke("follow_conversation", { sessionId, cursor: started.cursor, waitMs: 1500, format: "chunks" });
  const page = await follow();
  expect(page.permissions).toMatchObject([{ promptId: started.promptId, decisions: ["allow", "reject"] }]);
  expect(page.toolCalls).toMatchObject([{ kind: "delete", status: "pending" }]);
  await expect(invoke("continue_conversation", { sessionId: other.sessionId, message: "echo extra", mutationId: randomUUID() }))
    .rejects.toThrow("concurrency");
  const answer = { sessionId, promptId: started.promptId, requestId: page.permissions[0].requestId, decision: "reject", mutationId: randomUUID() };
  await expect(invoke("respond_conversation_permission", answer, stranger)).rejects.toThrow("eligible chat");
  await invoke("respond_conversation_permission", { ...answer, mutationId: randomUUID() });
  expect((await follow()).chunks).toMatchObject([{ text: "rejected" }]);
  const nested = await invoke("continue_conversation", { sessionId, message: "mcp create_conversation {}", mutationId: randomUUID() });
  expect((await invoke("follow_conversation", { sessionId, cursor: nested.cursor, waitMs: 3000, format: "chunks" })).chunks[0].text).toContain("delegated turn");
  await expect(a.call(bridgeId, { depth: 2, sourceSessionId: "fake:x", command: { name: "list_conversations" } }))
    .rejects.toThrow("Invalid peer");
  b.link(a.descriptor(main.http), ["devices"]);
  await a.refresh();
  await expect(invoke("list_conversations", { bridgeId })).rejects.toThrow("tool-error");
  a.unlink(bridgeId);
  expect(main.bridge.manager.mcp!.toolNames).toContain("cancel_conversation");
  expect(main.bridge.manager.mcp!.instructions).not.toContain("mutationId");
  await expect(create()).rejects.toThrow("not enabled");
  expect(worker.bridge.manager.activeSessionCount).toBe(0);
}, 40000);

it("retains run links, steers and cancels only the selected turn, and handles a lost reply without restarting a child", async () => {
  const { main, worker, phone, source, create, invoke, a, bridgeId } = await pair();
  const { sessionId } = await create();
  const local = sessionId.slice(bridgeId.length + 1);
  const task = { sessionId, message: "slow 500", mutationId: randomUUID() };
  const send = a.call.bind(a);
  vi.spyOn(a, "call").mockImplementationOnce(async (...args) => {
    await send(...args);
    throw new Error("connection dropped after admission");
  });
  await expect(invoke("continue_conversation", task)).rejects.toThrow("not confirmed");
  const started = await invoke("continue_conversation", task);
  expect(started.duplicate).toBe(true);
  const promptId = started.promptId;
  await expect(invoke("continue_conversation", { ...task, message: "different" })).rejects.toThrow("already used");
  const child = worker.bridge.manager.runDetails({ sessionId: local, promptId }).run;
  expect(child).toMatchObject({ peerSourceSessionId: `${a.bridgeId}/${source}`, kind: "delegated", state: "running" });
  const parent = await phone.request("_codeaw/runs/get", { sessionId: source, runId: child.parentRunId!.slice(a.bridgeId.length + 1) });
  expect(parent.peerChildren).toMatchObject([{ sessionId, runId: started.runId }]);
  const steer = (promptId: string) => invoke("steer_conversation", { sessionId, promptId, message: "add", mutationId: randomUUID() });
  await expect(steer(randomUUID())).rejects.toThrow("changed");
  expect(await steer(promptId)).toMatchObject({ runId: started.runId, steered: true });
  await invoke("cancel_conversation", { sessionId, promptId, mutationId: randomUUID() });
  await phone.waitFor(() => worker.bridge.manager.activeSessionCount === 0);
  expect(worker.bridge.manager.runDetails({ sessionId: local, promptId }).run).toMatchObject({ state: "cancelled" });
  // Hold the provider at an actual permission boundary, not a timing race.
  const next = await invoke("continue_conversation", { sessionId, message: "perm", mutationId: randomUUID() });
  await phone.waitFor(() => worker.bridge.manager.externalSessionInfo(local).state === "requires_action");
  phone.close();
  clients.delete(phone);
  await main.stop();
  nodes.delete(main);
  expect(worker.bridge.manager.activeSessionCount).toBe(1);
  const direct = await TestClient.connect(worker.url, worker.tokenFor("second"));
  clients.add(direct);
  direct.permissionAnswer = () => ({ outcome: { outcome: "selected", optionId: "reject" } });
  await direct.request("session/load", { sessionId: local, cwd: worker.home, mcpServers: [] });
  await direct.waitFor(() => direct.events(local, "state").some(e => e.event.completedTurn?.promptId === next.promptId));
  expect(direct.text(local)).toContain("rejected");
  const { runs } = await direct.request("_codeaw/runs/list", { sessionId: local });
  expect(runs).toMatchObject([{ state: "completed", promptId: next.promptId }, { state: "cancelled", promptId }]);
}, 40000);

it("queues work on the other Bridge behind a running turn, counts it once and survives the end of the source turn", async () => {
  const { worker, phone, source, invoke, create, bridgeId, admin, policy } = await pair();
  const { sessionId } = await create(), local = sessionId.slice(35);
  await admin("/grant", policy({ models: ["fast"], reasoning: ["low"], maxConcurrency: 1, maxTasks: 3 }));
  const started = await invoke("continue_conversation", { sessionId, message: "slow 60", mutationId: randomUUID() });
  const queue = (message: string, more = {}) => invoke("steer_conversation", { sessionId, message, delivery: "after_turn", mutationId: randomUUID(), ...more });
  const mutationId = randomUUID();
  const first = await queue("echo REMOTE_ONE", { mutationId, promptId: started.promptId });
  expect(first).toMatchObject({ bridgeId, sessionId, status: "queued", delivery: "after_turn", runId: expect.stringContaining(bridgeId) });
  expect(await queue("echo REMOTE_ONE", { mutationId, promptId: started.promptId })).toMatchObject({ duplicate: true, promptId: first.promptId });
  await queue("echo REMOTE_TWO");
  await expect(queue("echo THREE")).rejects.toThrow("task limit");
  expect(await invoke("follow_conversation", { sessionId, limit: 1 })).toMatchObject({ state: "running", queue: [{ status: "queued" }, { status: "queued" }] });
  expect(phone.events(source, "state").at(-1).event.state).toBe("idle");
  const entries = () => worker.bridge.manager.listRuns({ sessionId: local }).runs;
  await phone.waitFor(() => entries().length === 3 && entries().every(r => r.state === "completed"), 15000);
  const page = await invoke("follow_conversation", { sessionId, role: "assistant", limit: 2 });
  expect(page.messages.map((m: any) => m.text)).toEqual(["REMOTE_ONE", "REMOTE_TWO"]);
  expect(entries()[0].delegationPolicyId).toBeTruthy();
}, 40000);

it("puts messages together on the executing Bridge, so only the result crosses the link", async () => {
  const { a, invoke, create } = await pair();
  const { sessionId } = await create();
  const started = await invoke("continue_conversation", { sessionId, message: "ramble 2500", mutationId: randomUUID() });
  for (let more = true; more;) more = (await invoke("follow_conversation", { sessionId, waitMs: 5000, limit: 1 })).state !== "idle";
  const spy = vi.spyOn(a, "call");
  const page = await invoke("follow_conversation", { sessionId, cursor: started.cursor, finalOnly: true });
  expect(page.messages).toMatchObject([{ kind: "final", text: expect.stringContaining("```ts\nconst a = 1;\n```") }]);
  expect(page.messages[0].text).toHaveLength(7500);
  expect(spy).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(await spy.mock.results[0].value).length).toBeLessThan(11000);
  const part = await invoke("follow_conversation", { sessionId, cursor: started.cursor, finalOnly: true, maxChars: 500 });
  expect(part.nextCursor).toMatch(/^f:/);
  const rest = await invoke("follow_conversation", { sessionId, cursor: part.nextCursor });
  expect(part.messages[0].text + rest.messages[0].text).toBe(page.messages[0].text);
}, 40000);

it("works with a Bridge that knows neither queueing nor messages", async () => {
  const { main, a, source, invoke, create, bridgeId } = await pair();
  const { sessionId } = await create();
  const started = await invoke("continue_conversation", { sessionId, message: "echo hello", mutationId: randomUUID() });
  const list = a.list.bind(a), call = vi.spyOn(a, "call");
  vi.spyOn(a, "list").mockImplementation(() => list().map(p => ({ ...p, capabilities: p.capabilities?.filter(c => !c.startsWith("conversation")) })) as any);
  await expect(invoke("steer_conversation", { sessionId, message: "echo x", delivery: "after_turn", mutationId: randomUUID() })).rejects.toThrow("too old to queue");
  const page = await invoke("follow_conversation", { sessionId, limit: 5 });
  expect(page).toMatchObject({ note: expect.stringContaining("older"), chunks: expect.any(Array) });
  expect((call.mock.calls.at(-1)![1] as any).command).toEqual({ name: "follow_conversation", sessionId: sessionId.slice(35), waitMs: 0 });
  // The other way round: an older Bridge sends no view and gets what it always got.
  const reply = await a.call(bridgeId, { depth: 1, sourceSessionId: source, command: { name: "follow_conversation", sessionId: sessionId.slice(35), cursor: started.cursor } }) as any;
  expect(reply.chunks.map((c: any) => c.text).join("")).toBe("hello");
  expect(main.bridge.manager.activeSessionCount).toBe(0);
}, 40000);
