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
  return { main, worker, phone, source, invoke, create, a, b, bridgeId: b.bridgeId };
}

it("discovers eligible agents, confirms remote writes and limits settings, ownership, depth, concurrency and review", async () => {
  const { main, worker, phone, invoke, create, a, b, bridgeId } = await pair();
  expect(main.bridge.manager.mcp!.toolNames).toContain("cancel_conversation");
  expect(main.bridge.manager.mcp!.instructions).toContain("mutationId");
  expect((await invoke("list_conversations", {})).bridges).toMatchObject([{ bridgeId, online: true }]);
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
  const follow = () => invoke("follow_conversation", { sessionId, cursor: started.cursor, waitMs: 1500 });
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
  expect((await invoke("follow_conversation", { sessionId, cursor: nested.cursor, waitMs: 3000 })).chunks[0].text).toContain("delegated turn");
  await expect(a.call(bridgeId, { depth: 2, sourceSessionId: "fake:x", command: { name: "list_conversations" } }))
    .rejects.toThrow("Invalid peer");
  b.link(a.descriptor(main.http), ["devices"]);
  await a.refresh();
  await expect(invoke("list_conversations", { bridgeId })).rejects.toThrow("tool-error");
  a.unlink(bridgeId);
  expect(main.bridge.manager.mcp!.toolNames).not.toContain("cancel_conversation");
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
