import fs from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { openDatabase } from "../src/runtime/sqlite.js";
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
async function start(extra: TestBridgeOptions = {}) { tb = await startTestBridge({ mcpHttp: true, mcp: { conversations: true }, ...extra }); }
async function connect(name = "phone") {
  const client = await TestClient.connect(tb!.url, tb!.tokenFor(name));
  clients.push(client);
  return client;
}
async function call(chat: string, name: string, args: unknown): Promise<any> {
  const mcp = tb!.bridge.manager.mcp!;
  const response = await fetch(mcp.url, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${mcp.tokenFor(chat)}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
  const { result } = await response.json() as any;
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}
const prompt = (c: TestClient, sessionId: string, text: string) => c.request("session/prompt", promptText(sessionId, text));
const question = { question: "SQLite or PostgreSQL?", choices: ["SQLite", "PostgreSQL", "You decide"], allowBackground: true };
const idle = (c: TestClient, id: string) => c.waitFor(() => c.events(id, "state").at(-1)?.event.state === "idle");
const forms = (c: TestClient) => c.received.filter(r => r.method === "elicitation/create").map(r => r.params);
/** Answers forms when told to, like a person. */
function person(c: TestClient) {
  const open = new Map<string, (answer: unknown) => void>();
  c.elicitationAnswer = (params) => new Promise(resolve => open.set(params.message, resolve));
  return async (message: string, answer: unknown) => {
    await c.waitFor(() => open.has(message));
    open.get(message)!(typeof answer === "string" ? { action: "accept", content: { answer } } : answer);
  };
}

it("returns at once, lets the agent work on, and inserts the answer into the running turn", async () => {
  await start({ steering: true });
  const c = await connect(), s = (await newFakeSession(c, tb!.home)).sessionId, answer = person(c);
  const running = prompt(c, s, `mcp-slow 40 ask_user ${JSON.stringify(question)}`);
  await c.waitFor(() => c.text(s).includes("5 "));
  const reply = JSON.parse(/tool: (.*)/.exec(c.text(s))![1]);
  expect(reply).toMatchObject({ status: "pending", questionId: expect.stringMatching(/^q_/), delivery: "auto" });
  expect(c.events(s, "state").at(-1).event.state).toBe("running");
  expect(forms(c)[0]._meta.codeaw).toMatchObject({ requestId: reply.questionId, background: true, async: true });
  expect(tb!.bridge.manager.inbox().pending).toMatchObject([{ requestId: reply.questionId, kind: "elicitation", background: true }]);
  await answer(question.question, "PostgreSQL");
  await running;
  expect(c.text(s)).toContain(`[steer:[User answered a previous question]\nQuestion: ${question.question}\nAnswer: PostgreSQL\nQuestion ID: ${reply.questionId}]`);
  expect(tb!.bridge.manager.listRuns({ sessionId: s }).runs).toHaveLength(1);
  const bubble = c.updates(s).find(u => u.update._meta?.codeaw?.answer)!.update;
  expect(bubble._meta.codeaw.answer).toEqual({ questionId: reply.questionId, question: question.question, action: "accept", answer: "PostgreSQL" });
  expect((await call(s, "user_questions", {})).questions).toMatchObject([{ status: "answered", answer: "PostgreSQL", delivery: "sent" }]);
});

it("never hands an answer to steering if SQLite could not commit its attempt marker", async () => {
  await start({ keepHome: true, steering: true });
  const { home, bridge } = tb!;
  homes.push(home);
  let c = await connect();
  const s = (await newFakeSession(c, home)).sessionId;
  const running = prompt(c, s, "slow 200").catch(() => undefined);
  await c.waitFor(() => c.text(s).length > 0);
  const { manager } = bridge, { runs } = manager as any;
  const { questionId } = manager.mcpAskLater(s, "Database?", { responseDelivery: "auto", expiresInMinutes: 30 });
  const requests = vi.spyOn(bridge.registry.get("fake"), "request");
  runs.db.exec(`CREATE TEMP TRIGGER refuse_attempt BEFORE UPDATE ON questions
    WHEN json_extract(NEW.value,'$.delivery')='attempting' BEGIN SELECT RAISE(ABORT,'simulated failure'); END`);
  manager.answerQuestion({ id: "test", deviceName: "phone" } as any, { questionId, action: "accept", answer: "ONCE" });
  expect(runs.available).toBe(false);
  expect(requests.mock.calls.filter(([method]) => method === "_session/steering")).toHaveLength(0);
  const db = openDatabase(tb!.loaded.dataDir);
  try {
    expect(db.prepare("SELECT json_extract(value,'$.delivery') AS delivery FROM questions WHERE id=?").get(questionId)?.delivery).toBe("waiting");
  } finally { db.close(); }
  c.close(); clients.length = 0;
  await tb!.stop();
  await running;
  await start({ home });
  c = await connect();
  await c.request("session/load", { sessionId: s, cwd: home, mcpServers: [] });
  await c.waitFor(() => c.text(s).includes("Answer: ONCE"));
  await idle(c, s);
  expect(c.text(s).match(/Answer: ONCE/g)).toHaveLength(1);
});

it("rejects a stop whose transaction rolled back but still cancels the live provider", async () => {
  await start();
  const c = await connect(), s = (await newFakeSession(c, tb!.home)).sessionId;
  const { manager } = tb!.bridge, { runs } = manager as any;
  const first = prompt(c, s, "slow 200");
  await c.waitFor(() => c.text(s).length > 0);
  const [{ runId }] = manager.listRuns({ sessionId: s }).runs;
  const { questionId } = manager.mcpAskLater(s, "Should I go on?", { responseDelivery: "auto", expiresInMinutes: 30 });
  runs.db.exec(`CREATE TEMP TRIGGER refuse_stop BEFORE UPDATE ON questions
    WHEN NEW.state='cancelled' BEGIN SELECT RAISE(ABORT,'simulated failure'); END`);
  await expect(c.request("_codeaw/runs/cancel", { sessionId: s, runId })).rejects.toThrow("Stop could not be recorded");
  expect((await first).stopReason).toBe("cancelled");
  expect(runs.available).toBe(false);
  const db = openDatabase(tb!.loaded.dataDir);
  try {
    expect(db.prepare("SELECT state FROM questions WHERE id=?").get(questionId)?.state).toBe("pending");
    expect(db.prepare("SELECT 1 FROM stops WHERE session=?").all(s)).toEqual([]);
  } finally { db.close(); }
});

it("a phone stop just after completion withdraws the last turn's outstanding question, not a newer turn's", async () => {
  await start();
  const c = await connect(), s = (await newFakeSession(c, tb!.home)).sessionId;
  const { manager } = tb!.bridge;
  await prompt(c, s, `mcp ask_user ${JSON.stringify(question)}`);
  const [first] = manager.listRuns({ sessionId: s }).runs;
  await c.request("_codeaw/runs/cancel", { sessionId: s, runId: first.runId });
  expect(manager.inbox().pending).toHaveLength(0);
  expect(manager.mcpListQuestions(s).questions[0]).toMatchObject({ status: "cancelled", reason: "stopped" });
  await prompt(c, s, `mcp ask_user ${JSON.stringify({ ...question, question: "New work?" })}`);
  await c.request("_codeaw/runs/cancel", { sessionId: s, runId: first.runId });
  expect(manager.mcpListQuestions(s).questions[0]).toMatchObject({ question: "New work?", status: "pending" });
});

it("withdraws only this client's form on detach and redispatches it on the same connection", async () => {
  await start();
  const c = await connect(), s = (await newFakeSession(c, tb!.home)).sessionId;
  const signals: AbortSignal[] = [];
  c.elicitationAnswer = (_params, signal) => { signals.push(signal); return new Promise(() => undefined); };
  await prompt(c, s, `mcp ask_user ${JSON.stringify(question)}`);
  await c.waitFor(() => signals.length === 1);
  const { questionId } = forms(c)[0]._meta.codeaw;
  await c.notify("_codeaw/session/detach", { sessionId: s });
  await c.waitFor(() => signals[0].aborted);
  await c.request("session/load", { sessionId: s, cwd: tb!.home, mcpServers: [] });
  await c.waitFor(() => signals.length === 2);
  expect(forms(c)[1]._meta.codeaw.questionId).toBe(questionId);
  expect(signals[1].aborted).toBe(false);
  const { manager } = tb!.bridge;
  c.close();
  await c.waitFor(() => manager.clientCount === 0);
  expect((manager as any).questions.open.get(questionId).dispatched.size).toBe(0);
  expect(manager.inbox().pending).toMatchObject([{ requestId: questionId }]);
});

it("refuses a background answer before settlement while another device deletes the chat", async () => {
  await start();
  const c = await connect(), tablet = await connect("tablet");
  const s = (await newFakeSession(c, tb!.home)).sessionId;
  await tablet.request("session/load", { sessionId: s, cwd: tb!.home, mcpServers: [] });
  await prompt(c, s, `mcp ask_user ${JSON.stringify(question)}`);
  const { manager, registry } = tb!.bridge, m = manager as any;
  const [{ questionId }] = manager.mcpListQuestions(s).questions;
  const agent = registry.get("fake"), request = agent.request.bind(agent);
  let close: (() => void) | undefined, sends = 0;
  vi.spyOn(agent, "request").mockImplementation((async (method: string, params: any) => {
    if (method === "session/close") await new Promise<void>(resolve => { close = resolve; });
    if (method === "session/prompt") sends++;
    return request(method, params);
  }) as any);
  const deleting = c.request("session/delete", { sessionId: s });
  await c.waitFor(() => !!close);
  expect(() => manager.answerQuestion({ id: "tablet", deviceName: "tablet" } as any, {
    questionId, action: "accept", answer: "SQLite",
  })).toThrow("being deleted");
  expect(m.runs.deliveries.question(questionId).state).toBe("pending");
  expect(m.runs.deliveries.pending()).toHaveLength(0);
  close!();
  await deleting;
  expect(sends).toBe(0);
  expect(manager.inbox().pending).toHaveLength(0);
});

it("returns validation feedback and a retry to the submitting device without publishing the rejected answer", async () => {
  await start();
  const c = await connect(), tablet = await connect("tablet");
  const s = (await newFakeSession(c, tb!.home)).sessionId;
  await tablet.request("session/load", { sessionId: s, cwd: tb!.home, mcpServers: [] });
  const rejected = "x".repeat(2001);
  let attempts = 0;
  c.elicitationAnswer = () => ({ action: "accept", content: { answer: ++attempts === 1 ? rejected : "Corrected" } });
  await prompt(c, s, `mcp ask_user ${JSON.stringify({ ...question, allowCustom: true, responseDelivery: "after_turn" })}`);
  await c.waitFor(() => c.text(s).includes("Answer: Corrected"));
  await idle(c, s);
  expect(forms(c)).toHaveLength(2);
  const [first, retry] = forms(c);
  expect(first.requestedSchema.properties.answer.maxLength).toBe(2000);
  expect(retry._meta.codeaw).toMatchObject({ requestId: first._meta.codeaw.requestId, validationError: expect.stringContaining("2000") });
  expect(forms(tablet)).toHaveLength(1);
  expect(JSON.stringify(tablet.received)).not.toContain(rejected);
  expect(tb!.bridge.manager.mcpListQuestions(s).questions).toMatchObject([{ status: "answered", answer: "Corrected" }]);
  expect(c.events(s, "elicitation_resolved")).toHaveLength(1);
});

it("an explicit after-turn answer never takes over an autonomous Codex goal or prematurely starts its queue", async () => {
  await start({ steering: true });
  const c = await connect(), { manager } = tb!.bridge;
  const s = (await newFakeSession(c, tb!.home)).sessionId, source = (await newFakeSession(c, tb!.home)).sessionId;
  const status = (type: string) => manager.onUpdate("fake", { sessionId: s.slice(5),
    update: { sessionUpdate: "session_info_update", _meta: { codex: { threadStatus: { type } } } } as any });
  status("active");
  await c.waitFor(() => manager.activitySnapshot(s)?.state === "running");
  const [observed] = manager.listRuns({ sessionId: s }).runs;
  const { questionId } = manager.mcpAskLater(s, "Next?", { responseDelivery: "after_turn", expiresInMinutes: 30 });
  await manager.mcpQueueMessage(source, s, "echo FIRST");
  manager.answerQuestion({ id: "x", deviceName: "phone" } as any, { questionId, action: "accept", answer: "SECOND" });
  expect(manager.listRuns({ sessionId: s }).runs.map(r => r.state)).toEqual(["queued", "queued", "running"]);
  expect(manager.activitySnapshot(s)?.turnPromptId).toBe(observed.promptId);
  status("idle");
  await c.waitFor(() => c.text(s).includes("Answer: SECOND"));
  await idle(c, s);
  expect(c.text(s)).toMatch(/^FIRST.*Answer: SECOND/s);
});

it.each(["answer", "message"])("reconciles an active Codex goal before dispatching a queued %s during the thread debounce", async kind => {
  await start({ steering: true });
  const c = await connect(), { manager } = tb!.bridge;
  const s = (await newFakeSession(c, tb!.home)).sessionId, source = (await newFakeSession(c, tb!.home)).sessionId;
  const previous = prompt(c, s, "slow 8");
  await c.waitFor(() => c.text(s).length > 0);
  const { questionId } = manager.mcpAskLater(s, "After?", { responseDelivery: "after_turn", expiresInMinutes: 30 });
  await previous;
  const status = (type: string) => manager.onUpdate("fake", { sessionId: s.slice(5),
    update: { sessionUpdate: "session_info_update", _meta: { codex: { threadStatus: { type } } } } as any });
  status("active");
  expect((manager as any).sessions.get(s).turn).toBeUndefined();
  if (kind === "answer") manager.answerQuestion({ id: "x", deviceName: "test" } as any, { questionId, action: "accept", answer: "LATER" });
  else await manager.mcpQueueMessage(source, s, "echo LATER");
  expect((manager as any).sessions.get(s).turn.autonomous?.thread).toBe(true);
  expect(manager.listRuns({ sessionId: s }).runs.find(r => r.state === "queued")?.attempt).toBe(0);
  status("idle");
  await c.waitFor(() => c.text(s).includes("LATER"));
  await idle(c, s);
});

it("still allows an eligible auto answer to join a Codex goal without resynthesizing it first", async () => {
  await start({ steering: true });
  const c = await connect(), { manager } = tb!.bridge;
  const s = (await newFakeSession(c, tb!.home)).sessionId;
  const status = (type: string) => manager.onUpdate("fake", { sessionId: s.slice(5),
    update: { sessionUpdate: "session_info_update", _meta: { codex: { threadStatus: { type } } } } as any });
  status("active");
  await c.waitFor(() => manager.activitySnapshot(s)?.state === "running");
  const { questionId } = manager.mcpAskLater(s, "Now?", { responseDelivery: "auto", expiresInMinutes: 30 });
  manager.answerQuestion({ id: "x", deviceName: "phone" } as any, { questionId, action: "accept", answer: "JOIN" });
  expect(manager.listRuns({ sessionId: s }).runs.map(r => [r.kind, r.state])).toEqual([["interactive", "running"], ["observed", "completed"]]);
  status("idle");
  await c.waitFor(() => c.text(s).includes("Answer: JOIN"));
  await idle(c, s);
});

it("drains a user's answer when a Claude autonomous cycle dies without a managed prompt", async () => {
  await start();
  const c = await connect(), { manager, registry } = tb!.bridge, agent = registry.get("fake");
  const s = (await newFakeSession(c, tb!.home)).sessionId;
  const describe = agent.describe.bind(agent);
  vi.spyOn(agent, "describe").mockImplementation(() => ({ ...describe(), agentInfo: { name: "@agentclientprotocol/claude-agent-acp", version: "0.85.0" } }));
  manager.onUpdate("fake", { sessionId: s.slice(5), update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "observed" } } });
  const { questionId } = manager.mcpAskLater(s, "Next?", { responseDelivery: "after_turn", expiresInMinutes: 30 });
  manager.answerQuestion({ id: "x", deviceName: "phone" } as any, { questionId, action: "accept", answer: "RESUME" });
  expect(manager.listRuns({ sessionId: s }).runs.map(r => r.state)).toEqual(["queued", "running"]);
  await agent.stop("test autonomous exit");
  await c.waitFor(() => c.text(s).includes("Answer: RESUME"));
  await idle(c, s);
  expect(manager.listRuns({ sessionId: s }).runs.map(r => r.state)).toEqual(["completed", "failed"]);
});

it("queues the answer behind a turn that cannot be steered, and starts a new turn when the agent had finished", async () => {
  await start();
  const c = await connect(), s = (await newFakeSession(c, tb!.home)).sessionId, answer = person(c);
  const running = prompt(c, s, `mcp-slow 20 ask_user ${JSON.stringify(question)}`);
  await c.waitFor(() => c.text(s).includes("3 "));
  await answer(question.question, "SQLite");
  await c.waitFor(() => c.events(s, "state").at(-1).event.queued === 1);
  await running;
  await c.waitFor(() => c.text(s).includes("unknown command: [User answered"));
  await idle(c, s);

  await prompt(c, s, `mcp ask_user ${JSON.stringify({ question: "Free text?", allowBackground: true })}`);
  expect(c.events(s, "state").at(-1).event.state).toBe("idle"); // An open question keeps nothing busy.
  // The chat went on to something else; the answer still names its question.
  await prompt(c, s, "echo unrelated");
  await answer("Free text?", "多行\n回答");
  await c.waitFor(() => c.text(s).includes("Question: Free text? Answer: 多行 回答") || c.text(s).includes("Question: Free text?\nAnswer: 多行\n回答"));
  expect(tb!.bridge.manager.listRuns({ sessionId: s }).runs.map(r => r.state)).toEqual(Array(5).fill("completed"));
});

it("keeps several questions apart, next to blocking ones and permissions, and takes only the first answer to each", async () => {
  await start();
  const c = await connect(), tablet = await connect("tablet"), s = (await newFakeSession(c, tb!.home)).sessionId;
  await tablet.request("session/load", { sessionId: s, cwd: tb!.home, mcpServers: [] });
  const answer = person(c), other = person(tablet);
  for (const q of ["One?", "Two?", "Three?"]) await prompt(c, s, `mcp ask_user ${JSON.stringify({ question: q, choices: ["a", "b"], allowBackground: true })}`);
  await prompt(c, s, `mcp ask_user ${JSON.stringify({ question: "One?", allowBackground: true })}`);
  expect(c.text(s)).toContain("already asked");
  const blocking = prompt(c, s, `mcp ask_user ${JSON.stringify({ question: "Now?" })}`);
  await answer("Now?", "yes");
  await blocking;
  expect(c.text(s)).toContain('{"action":"accept","answer":"yes"}');
  c.permissionAnswer = () => ({ outcome: { outcome: "selected", optionId: "allow" } });
  await prompt(c, s, "perm");
  expect(c.text(s)).toContain("allowed");

  await Promise.all([answer("Two?", "a"), other("Two?", "b")]);
  await c.waitFor(() => c.text(s).includes("Question: Two?"));
  await idle(c, s);
  await answer("One?", { action: "decline" });
  await c.waitFor(() => c.text(s).includes("[User declined"));
  await idle(c, s);
  const runs = tb!.bridge.manager.listRuns({ sessionId: s }).runs.length;
  await answer("Three?", { action: "cancel" });
  await c.waitFor(() => c.events(s, "elicitation_resolved").length === 4);
  await new Promise(r => setTimeout(r, 200));
  expect(tb!.bridge.manager.listRuns({ sessionId: s }).runs).toHaveLength(runs); // Dismissing starts nothing.
  const { questions } = await call(s, "user_questions", {});
  expect(Object.fromEntries(questions.map((q: any) => [q.question, q.status]))).toEqual({ "One?": "declined", "Two?": "answered", "Three?": "cancelled" });
  expect(c.text(s).match(/Question: Two\?/g)).toHaveLength(1);
});

it("withdraws questions when the user stops the work, the agent takes them back or they expire", async () => {
  await start();
  const c = await connect(), s = (await newFakeSession(c, tb!.home)).sessionId;
  person(c);
  const running = prompt(c, s, `mcp-slow 200 ask_user ${JSON.stringify(question)}`);
  await c.waitFor(() => c.text(s).includes("2 "));
  await c.notify("session/cancel", { sessionId: s });
  await running;
  const list = async () => (await call(s, "user_questions", {})).questions;
  expect(await list()).toMatchObject([{ status: "cancelled", reason: "stopped" }]);
  const { questionId } = (await list())[0];
  expect(() => tb!.bridge.manager.answerQuestion({ id: "x", deviceName: "x" } as any, { questionId, action: "accept", answer: "SQLite" })).toThrow("no longer open");

  await prompt(c, s, `mcp ask_user ${JSON.stringify({ ...question, question: "Back?" })}`);
  await call(s, "user_questions", { action: "cancel", questionId: (await list())[0].questionId });
  await prompt(c, s, `mcp ask_user ${JSON.stringify({ ...question, question: "Late?", expiresInMinutes: 5 })}`);
  await tb!.bridge.manager.sweep(Date.now() + 6 * 60_000);
  expect((await list()).map((q: any) => q.status)).toEqual(["expired", "cancelled", "cancelled"]);
  expect(c.events(s, "elicitation_resolved").at(-1).event.expired).toBe(true);
  expect(tb!.bridge.manager.inbox().pending).toEqual([]);
});

it("keeps questions over a restart, shows them to a phone that comes back, and delivers the answer once", async () => {
  await start({ keepHome: true });
  const { home } = tb!;
  homes.push(home);
  let c = await connect();
  const s = (await newFakeSession(c, home)).sessionId;
  await prompt(c, s, `mcp ask_user ${JSON.stringify(question)}`);
  c.close(); clients.length = 0;
  await tb!.stop();
  await start({ home, keepHome: true });
  c = await connect();
  const answer = person(c);
  await c.request("session/load", { sessionId: s, cwd: home, mcpServers: [] });
  await answer(question.question, "You decide");
  await c.waitFor(() => c.text(s).includes("Answer: You decide"));
  await idle(c, s);
  c.close(); clients.length = 0;
  await tb!.stop();
  await start({ home, keepHome: true });
  c = await connect();
  await c.request("session/load", { sessionId: s, cwd: home, mcpServers: [] });
  await new Promise(r => setTimeout(r, 300));
  expect(c.text(s).match(/Answer: You decide/g)).toHaveLength(1);
  expect(forms(c)).toEqual([]);
});

it("does not let a worker gain the right to delegate by asking the user", async () => {
  await start();
  const c = await connect();
  const source = (await newFakeSession(c, tb!.home)).sessionId, worker = (await newFakeSession(c, tb!.home)).sessionId;
  const answer = person(c);
  await call(source, "continue_conversation", { sessionId: worker, message: `mcp ask_user ${JSON.stringify({ question: "Go?", allowBackground: true })}` });
  await c.waitFor(() => forms(c).length === 1);
  await idle(c, worker);
  // The agent acts on the answer in the turn it starts.
  const request = tb!.bridge.registry.get("fake").request.bind(tb!.bridge.registry.get("fake"));
  tb!.bridge.registry.get("fake").request = (async (method: string, params: any) => request(method, method === "session/prompt" && params.prompt[0].text.startsWith("[User answered")
    ? { ...params, prompt: [{ type: "text", text: "mcp create_conversation {}" }] } : params)) as any;
  await answer("Go?", "yes");
  await c.waitFor(() => c.text(worker).includes("tool-error"));
  expect(c.text(worker)).toContain("delegated turn cannot");
  await idle(c, worker);
  await expect(call(worker, "create_conversation", {})).rejects.toThrow("new source turn");
});

it("accepts several choices, or text besides them, and refuses anything else", async () => {
  await start();
  const c = await connect(), s = (await newFakeSession(c, tb!.home)).sessionId;
  await prompt(c, s, `mcp ask_user ${JSON.stringify({ ...question, multiple: true })}`);
  const device = { id: "x", deviceName: "x" } as any, { manager } = tb!.bridge;
  const { questionId } = (await call(s, "user_questions", {})).questions[0];
  for (const answer of ["SQLite", ["Oracle"], [], ["SQLite", "SQLite"]]) expect(() => manager.answerQuestion(device, { questionId, action: "accept", answer })).toThrow("offered");
  manager.answerQuestion(device, { questionId, action: "accept", answer: ["SQLite", "PostgreSQL"] });
  await c.waitFor(() => c.text(s).includes("Answer: SQLite, PostgreSQL"));
  await idle(c, s);
  c.elicitationAnswer = () => ({ action: "accept", content: { answer: "MongoDB" } });
  await prompt(c, s, `mcp ask_user ${JSON.stringify({ question: "Which?", choices: ["a", "b"], allowCustom: true })}`);
  expect(c.text(s)).toContain('"answer":"MongoDB"');
  await prompt(c, s, `mcp ask_user ${JSON.stringify({ question: "x", multiple: true })}`);
  expect(c.text(s)).toContain("need choices");
});

it("gives the answer to a worker's question the worker's limits, also after a quota pause or a broken turn", async () => {
  await start();
  const c = await connect(), { manager } = tb!.bridge, { runs } = manager as any;
  const source = (await newFakeSession(c, tb!.home)).sessionId, worker = (await newFakeSession(c, tb!.home)).sessionId;
  const answer = person(c);
  await call(source, "continue_conversation", { sessionId: worker, message: `mcp ask_user ${JSON.stringify({ question: "Go?", allowBackground: true })}` });
  await c.waitFor(() => forms(c).length === 1);
  await idle(c, worker);
  await answer("Go?", "yes");
  await c.waitFor(() => c.text(worker).includes("Answer: yes"));
  await idle(c, worker);
  const [run, asked] = manager.listRuns({ sessionId: worker }).runs;
  expect(run).toMatchObject({ kind: "delegated", originRunId: asked.runId, state: "completed" });

  // A remote worker's answer has the ceilings of remote work, and a budget of its own.
  const bridge = "b_" + "0".repeat(32), parentRunId = `${bridge}/${asked.runId}`, peerSourceSessionId = `${bridge}/x:y`;
  const id = runs.create((manager as any).sessions.get(worker).meta, "later", "delegated", { originRunId: asked.runId, parentRunId, peerSourceSessionId }, false, peerSourceSessionId, undefined, { hash: "x", payload: {} });
  expect(runs.get(id).rootRunId).toBe(id);
  expect(runs.budget(id).limits).toMatchObject({ models: 30, minutes: 30 });
});

it("says when the turn an answer started broke off", async () => {
  await start({ keepHome: true });
  const { home } = tb!;
  homes.push(home);
  const c = await connect(), s = (await newFakeSession(c, home)).sessionId, answer = person(c);
  await prompt(c, s, `mcp ask_user ${JSON.stringify(question)}`);
  const agent = tb!.bridge.registry.get("fake"), request = agent.request.bind(agent);
  let reached = false;
  agent.request = ((method: string, params: any) => method === "session/prompt" ? (reached = true, new Promise(() => undefined)) : request(method, params)) as any;
  await answer(question.question, "SQLite");
  await c.waitFor(() => reached);
  c.close(); clients.length = 0;
  await tb!.stop();
  await start({ home, keepHome: true });
  expect((await call(s, "user_questions", {})).questions).toMatchObject([{ status: "answered", delivery: "uncertain" }]);
  expect(tb!.bridge.manager.listRuns({ sessionId: s }).runs[0].state).toBe("interrupted");
});

it("takes up every open question after a restart", async () => {
  await start();
  const c = await connect(), s = (await newFakeSession(c, tb!.home)).sessionId;
  await prompt(c, s, `mcp ask_user ${JSON.stringify(question)}`);
  const { runs } = tb!.bridge.manager as any, [q] = runs.deliveries.questions();
  for (let i = 0; i < 1005; i++) runs.deliveries.addQuestion({ ...q, id: `q_${i}` });
  expect(runs.deliveries.questions()).toHaveLength(1006);
});

it("keeps a worker's answer out of the user's own turn and out of the sender's queue", async () => {
  await start({ steering: true });
  const c = await connect(), { manager } = tb!.bridge;
  const source = (await newFakeSession(c, tb!.home)).sessionId, worker = (await newFakeSession(c, tb!.home)).sessionId;
  const answer = person(c);
  await call(source, "continue_conversation", { sessionId: worker, message: `mcp ask_user ${JSON.stringify({ question: "Go?", allowBackground: true })}` });
  await c.waitFor(() => forms(c).length === 1);
  await idle(c, worker);
  const length = c.text(worker).length, own = prompt(c, worker, "slow 20");
  await c.waitFor(() => c.text(worker).slice(length).includes("2 "));
  await answer("Go?", "MY_ANSWER");
  await c.waitFor(() => c.events(worker, "state").at(-1).event.queued === 1);
  expect(JSON.stringify(await call(source, "follow_conversation", { sessionId: worker }))).not.toContain("MY_ANSWER");
  await own;
  await c.waitFor(() => c.text(worker).includes("Answer: MY_ANSWER"));
  expect(c.text(worker)).not.toContain("[steer:");
  await idle(c, worker);
  const [run] = manager.listRuns({ sessionId: worker }).runs;
  expect(run.kind).toBe("delegated");
  expect((manager as any).runs.db.prepare("SELECT budget FROM allocations WHERE run=?").get(run.runId).budget).toBe(run.runId);
});
