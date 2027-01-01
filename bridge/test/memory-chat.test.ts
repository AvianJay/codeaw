import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { newFakeSession, promptText, rawLog, startTestBridge, TestClient, type TestBridge, type TestBridgeOptions } from "./helpers.js";
import { claudeHome, codexHome, repository } from "./memory-fixtures.js";
import { credentials, link, api } from "./subbridge-fixture.js";

let tb: TestBridge | undefined;
const clients: TestClient[] = [];
afterEach(async () => { clients.splice(0).forEach(c => c.close()); await tb?.stop(); tb = undefined; });

async function setup(opts: TestBridgeOptions = {}) {
  tb = await startTestBridge({ mcpHttp: true, otherAgents: ["claude", "coder"], ...opts });
  const repo = repository(tb.home, "yabus", "https://github.com/example/YABus.git", "feature/ios-push");
  return { tb, repo, c: await connect() };
}
async function connect(name = "owner") { const c = await TestClient.connect(tb!.url, tb!.tokenFor(name)); clients.push(c); return c; }
const chat = async (c: TestClient, cwd: string, agentId = "fake") => (await newFakeSession(c, cwd, { agentId })).sessionId as string;
/** What the agent itself was sent, which the app never shows. */
const sent = (id: string) => {
  const [agent, backend] = id.split(":");
  const state = JSON.parse(fs.readFileSync(path.join(tb!.home, agent === "fake" ? "fake-state.json" : `${agent}-state.json`), "utf8"));
  return state[backend].history.filter((u: any) => u.sessionUpdate === "user_message_chunk").map((u: any) => u.content.text as string);
};
const cards = (c: TestClient, id: string, kind: string) => c.events(id, "card").map(e => e.event.card).filter(x => x.kind === kind);
const say = (c: TestClient, id: string, text: string, meta?: Record<string, unknown>) => c.request("session/prompt", promptText(id, text, meta));

it("lets a new chat with another agent pick up a finished one", async () => {
  const { tb, repo, c } = await setup();
  const old = await chat(c, repo, "claude");
  await say(c, old, "echo We chose APNs over FCM for the push notifications");
  await c.request("session/close", { sessionId: old }).catch(() => undefined);
  const next = await chat(c, repo, "coder");
  await say(c, next, "繼續 claude 剛剛做的 push notifications");
  const [first] = sent(next);
  expect(first).toMatch(/^繼續 claude 剛剛做的 push notifications/);
  expect(first).toContain("<codeaw-memory>");
  expect(first).toContain(`conv:${old}`);
  expect(first).toContain("memory_handoff");
  // The app shows what the user wrote, and separately what was used.
  expect(rawLog(tb, next).filter(r => r.params.update?.sessionUpdate === "user_message_chunk").map(r => r.params.update.content.text)).toEqual(["繼續 claude 剛剛做的 push notifications"]);
  await c.waitFor(() => cards(c, next, "memory_use").length === 1);
  expect(cards(c, next, "memory_use")[0]).toMatchObject({ turnPromptId: expect.any(String), items: [{ ref: `conv:${old}`, how: "recall", sessionId: old, agent: "claude" }] });
  // Told once, not on every message.
  await say(c, next, "echo go on with claude's push notifications");
  expect(sent(next)[1]).not.toContain("<codeaw-memory>");

  await say(c, next, 'mcp memory_handoff {"query":"push notifications","agent":"claude"}');
  expect(c.text(next)).toContain("We chose APNs over FCM");
  await say(c, next, 'mcp memory_write {"title":"Push","content":"Push uses APNs directly, not FCM"}');
  await c.waitFor(() => cards(c, next, "memory").length === 1);
  expect(tb.bridge.memory!.store.list()[0]).toMatchObject({ owner: "coder", project: "git:github.com/example/yabus", projectName: "YABus" });
  const third = await chat(c, repo, "claude");
  await say(c, third, "echo hello");
  expect(sent(third)[0]).toContain("Push uses APNs directly");
});

it("adds nothing to commands, nothing when turned off, and only what the user picked otherwise", async () => {
  const { tb, repo, c } = await setup();
  const m = tb.bridge.memory!;
  const { saved } = await m.write({ kind: "user", id: "x" }, { scope: "shared", title: "Deploy", body: "Deploys go through Tuesday" });
  const id = await chat(c, repo);
  await say(c, id, "/hello there");
  expect(sent(id)[0]).toBe("/hello there");
  m.configure({ ...m.settings, recall: { ...m.settings.recall, mode: "off" } });
  await say(c, id, "echo what do you remember about deploys from before");
  expect(sent(id)[1]).not.toContain("codeaw-memory");
  await say(c, id, "echo use this", { memoryRefs: [saved!.id, "mem_nonsense"] });
  expect(sent(id)[2]).toContain("Deploys go through Tuesday");
  await c.waitFor(() => cards(c, id, "memory_use").length === 1);
  expect(cards(c, id, "memory_use")[0].items).toEqual([expect.objectContaining({ ref: saved!.id, how: "picked" })]);
  m.configure({ ...m.settings, enabled: false });
  await say(c, id, "echo again", { memoryRefs: [saved!.id] });
  expect(sent(id)[3]).not.toContain("codeaw-memory");
  await say(c, id, 'mcp memory_search {"query":"deploy"}');
  expect(c.text(id)).toMatch(/Memory is turned off|not found|Unknown tool/i);
});

it("keeps an explicitly queued device prompt's memory attachment in FIFO order", async () => {
  const { tb, repo, c } = await setup();
  const m = tb.bridge.memory!;
  m.configure({ ...m.settings, recall: { ...m.settings.recall, mode: "off" } });
  const { saved } = await m.write({ kind: "user", id: "x" }, { scope: "shared", title: "Deployment", body: "Use the Tuesday deployment window" });
  const id = await chat(c, repo);
  const active = say(c, id, "slow 30");
  await c.waitFor(() => c.text(id).includes("0 "));
  const first = say(c, id, "echo FIRST", { delivery: "queue", memoryRefs: [saved!.id] });
  await c.waitFor(() => c.events(id, "state").at(-1)?.event.queued === 1);
  const second = say(c, id, "echo SECOND", { delivery: "queue" });
  await Promise.all([active, first, second]);
  const history = sent(id);
  expect(history).toHaveLength(3);
  expect(history[1]).toMatch(/^echo FIRST/);
  expect(history[1]).toContain("Use the Tuesday deployment window");
  expect(history[2]).toBe("echo SECOND");
  await c.waitFor(() => cards(c, id, "memory_use").length === 1);
  expect(cards(c, id, "memory_use")[0].items).toEqual([expect.objectContaining({ ref: saved!.id, how: "picked" })]);
});

it("does not hold up a message when recall is slow, and survives its failure", async () => {
  const { tb, repo, c } = await setup();
  const id = await chat(c, repo);
  vi.spyOn(tb.bridge.memory!, "search").mockImplementation(() => new Promise(() => undefined));
  const start = Date.now();
  await say(c, id, "echo as we did before");
  expect(Date.now() - start).toBeLessThan(5000);
  vi.spyOn(tb.bridge.manager.recall!, "forPrompt").mockRejectedValue(new Error("boom"));
  await say(c, id, "echo still works");
  expect(c.text(id)).toContain("still works");
});

it("strips what it added when an agent replays the conversation", async () => {
  const { tb, repo, c } = await setup({ keepHome: true });
  await tb.bridge.memory!.write({ kind: "user", id: "x" }, { scope: "shared", pinned: true, title: "Fact", body: "SHOULDNOTAPPEAR in the chat" });
  const id = await chat(c, repo);
  await say(c, id, "echo hi");
  expect(sent(id)[0]).toContain("SHOULDNOTAPPEAR");
  const { home } = tb;
  c.close(); clients.length = 0;
  await tb.stop();
  const again = await startTestBridge({ home, freshData: true, mcpHttp: true });
  const d = await TestClient.connect(again.url, again.tokenFor("owner"));
  try {
    await d.request("session/load", { sessionId: id, cwd: repo, mcpServers: [] });
    await d.waitFor(() => d.text(id, "user_message_chunk").includes("echo hi"));
    expect(d.text(id, "user_message_chunk")).toBe("echo hi");
  } finally { d.close(); await again.stop(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
});

it("forgets a deleted chat everywhere", async () => {
  const { tb, repo, c } = await setup();
  const id = await chat(c, repo);
  await say(c, id, "echo the narwhal password hint");
  expect((await c.request("_codeaw/memory/search", { query: "narwhal" })).results).toHaveLength(1);
  await c.request("session/delete", { sessionId: id });
  expect((await c.request("_codeaw/memory/search", { query: "narwhal" })).results).toEqual([]);
  expect(tb.bridge.memory!.store.handoffs({ session: id })).toEqual([]);
});

it("gives the Memory Center everything it manages", async () => {
  const { tb, repo, c } = await setup();
  claudeHome(tb.home, repo); codexHome(tb.home, repo);
  const m = tb.bridge.memory!;
  (tb.loaded.config.memory as { native: boolean }).native = true;
  await c.notify("_codeaw/client/state", { foreground: true, memory: true });
  const status = await c.request("_codeaw/memory/status", {});
  expect(status).toMatchObject({ enabled: true, canManage: true, policy: { preset: "project" }, settings: { recall: { mode: "smart" } } });
  expect(status.sources.map((s: any) => s.id)).toEqual(expect.arrayContaining(["claude", "codex", "hermes", "companion"]));
  const write = (p: object) => c.request("_codeaw/memory/write", p);
  const { memory } = await write({ scope: "shared", title: "A", body: "First version" });
  await c.waitFor(() => c.received.some(r => r.method === "_codeaw/memory/changed"));
  await write({ id: memory.id, expectedRevision: 1, body: "Second version" });
  await expect(write({ id: memory.id, expectedRevision: 1, body: "Lost" })).rejects.toMatchObject({ data: { memory: "conflict", current: { revision: 2 } } });
  await expect(write({ scope: "shared", title: "A", body: "Second version" })).rejects.toMatchObject({ data: { memory: "duplicate" } });
  expect((await c.request("_codeaw/memory/read", { id: memory.id, view: "history" })).history).toHaveLength(2);
  expect((await c.request("_codeaw/memory/revert", { id: memory.id, revision: 1 })).memory.body).toBe("First version");
  await c.request("_codeaw/memory/status_change", { id: memory.id, status: "archived" });
  expect((await c.request("_codeaw/memory/list", { view: "archived" })).items).toHaveLength(1);
  await c.request("_codeaw/memory/status_change", { id: memory.id, status: "active" });

  const id = await chat(c, repo, "coder");
  await say(c, id, 'mcp memory_write {"content":"The user likes tabs","scope":"personal"}');
  const { proposals } = await c.request("_codeaw/memory/proposals", {});
  expect(proposals).toHaveLength(1);
  await c.request("_codeaw/memory/review", { id: proposals[0].id, accept: true, edit: { body: "The user likes tabs in Go" } });
  expect((await c.request("_codeaw/memory/list", { view: "shared" })).items.map((x: any) => x.body)).toContain("The user likes tabs in Go");
  await say(c, id, `mcp memory_read {"id":"${memory.id}"}`);
  expect((await c.request("_codeaw/memory/access", { ref: memory.id })).records[0]).toMatchObject({ agent: "coder", session: id, action: "read" });

  const saved = await c.request("_codeaw/memory/settings", { settings: { ...status.settings, semantic: { ...status.settings.semantic, apiKey: "sk-private" } } });
  expect(saved).toMatchObject({ hasSemanticKey: true });
  expect(JSON.stringify(saved)).not.toContain("sk-private");
  const data = await c.request("_codeaw/memory/export", {});
  expect(JSON.stringify(data)).not.toContain("sk-private");
  expect(await c.request("_codeaw/memory/import", { data })).toMatchObject({ imported: 0 });
  const { file } = await c.request("_codeaw/memory/backup", {});
  await c.request("_codeaw/memory/status_change", { id: memory.id, status: "deleted" });
  await c.request("_codeaw/memory/purge", { id: memory.id });
  expect(await c.request("_codeaw/memory/restore", { name: path.basename(file) })).toMatchObject({ imported: 1 });
  await expect(c.request("_codeaw/memory/restore", { name: "../../config.yaml" })).rejects.toThrow(/No such backup/);
  await expect(c.request("_codeaw/memory/nope", {})).rejects.toThrow();
  await expect(c.request("_codeaw/memory/search", { query: "" })).rejects.toThrow(/query/);
});

it("lets only directly paired devices change the rules", async () => {
  const { tb, c } = await setup();
  const main = await startTestBridge();
  try {
    await link(main, tb);
    const token = main.tokenFor("phone"), { scoped, body } = credentials(token, tb.bridge.subbridges.bridgeId);
    expect((await api(main, token, "/grant", body)).status).toBe(200);
    const guest = await TestClient.connect(tb.url, scoped);
    clients.push(guest);
    const status = await guest.request("_codeaw/memory/status", {});
    expect(status.canManage).toBe(false);
    for (const [method, params] of [["policy", { policy: { preset: "full" } }], ["settings", { settings: {} }], ["export", {}], ["rebuild", {}], ["purge", { id: "mem_x" }]] as const) {
      await expect(guest.request(`_codeaw/memory/${method}`, params), method).rejects.toThrow(/paired directly/);
    }
    expect((await c.request("_codeaw/memory/policy", { policy: { preset: "full" } })).policy.preset).toBe("full");
  } finally { await main.stop(); }
});

it("treats a chat opened by another bridge as that bridge", async () => {
  const { tb, repo, c } = await setup();
  await tb.bridge.memory!.write({ kind: "user", id: "x" }, { scope: "shared", title: "Internal", body: "The walrus server is internal" });
  const id = await chat(c, repo);
  tb.bridge.manager.liveMeta(id)!.peerOwner = `b_${"e".repeat(32)}/fake:x`;
  await say(c, id, 'mcp memory_search {"query":"walrus server"}');
  expect(sent(id)[0]).not.toContain("walrus server is internal");
  expect(c.text(id)).not.toContain("internal");
});
