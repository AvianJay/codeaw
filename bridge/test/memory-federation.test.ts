import crypto from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MemoryService } from "../src/memory/service.js";
import type { Actor, BridgeGrant, Policy } from "../src/memory/policy.js";
import { runMemoryTool } from "../src/memory/tools.js";
import { repository } from "./memory-fixtures.js";
import { newFakeSession, promptText, startTestBridge, TestClient, type TestBridge } from "./helpers.js";
import { link } from "./subbridge-fixture.js";

let a: TestBridge, b: TestBridge, client: TestClient;
let chatB: string, repoA: string, repoB: string;
const REMOTE = "https://github.com/example/yabus.git";
const mem = (t: TestBridge): MemoryService => t.bridge.memory!;
const id = (t: TestBridge) => t.bridge.subbridges.bridgeId;
const agent = (t: TestBridge, cwd: string): Extract<Actor, { kind: "agent" }> => mem(t).agentActor({ id: "fake:reader", agentId: "fake", backendId: "reader", cwd, createdAt: "", updatedAt: "", origin: "bridge", epoch: "e", lastSeq: 0 });
const user: Actor = { kind: "user", id: "phone" };
const grant = (from: TestBridge, to: TestBridge, g: Partial<BridgeGrant> = {}, policy: Partial<Policy> = {}) => mem(from).setPolicy({ ...mem(from).store.policy, preset: "trusted", ...policy,
  bridges: { [id(to)]: { generation: "ignored", memory: true, conversations: "full", projects: "same", incoming: "review", sync: false, ...g } } });
const exchange = async () => { await a.bridge.subbridges.refresh(); await b.bridge.subbridges.refresh(); };
const search = async (t: TestBridge, actor: Actor, query: string, extra = {}) => JSON.parse((await runMemoryTool("memory_search", { query, ...extra }, actor, mem(t))).text);

beforeEach(async () => {
  [a, b] = await Promise.all([startTestBridge(), startTestBridge()]);
  repoA = repository(a.home, "yabus", REMOTE); repoB = repository(b.home, "checkout", REMOTE);
  client = await TestClient.connect(b.url, b.tokenFor("owner"));
  chatB = (await newFakeSession(client, repoB)).sessionId;
  await client.request("session/prompt", promptText(chatB, "echo The flamingo cache must be flushed after login"));
  await link(a, b); await exchange();
});
afterEach(async () => { client.close(); await Promise.all([a.stop(), b.stop()]); });

it("searches, reads and takes over work on another computer, but only once it is allowed", async () => {
  // Linked is not shared.
  expect((await search(a, agent(a, repoA), "flamingo cache")).results).toBeUndefined();
  await expect(runMemoryTool("memory_read", { id: `${id(b)}/conv:${chatB}` }, agent(a, repoA), mem(a))).rejects.toThrow(/does not share/);
  // Even a request that ignores the advertised capability is refused by the other bridge.
  await expect(b.bridge.memory!.peer(id(a), { version: 1, depth: 1, requestId: crypto.randomUUID(), source: { agentId: "user" }, call: { op: "search", args: { query: "flamingo" } } })).rejects.toThrow(/not shared/);

  grant(b, a); await exchange();
  const found = await search(a, agent(a, repoA), "flamingo cache");
  expect(found.results[0]).toMatchObject({ id: expect.stringContaining(`${id(b)}/conv:${chatB}#`), kind: "conversation", bridge: expect.any(String) });
  const read = JSON.parse((await runMemoryTool("memory_read", { id: found.results[0].id }, agent(a, repoA), mem(a))).text);
  expect(JSON.stringify(read.messages)).toContain("flushed after login");
  const handoff = JSON.parse((await runMemoryTool("memory_handoff", { query: "continue the flamingo cache work" }, agent(a, repoA), mem(a))).text);
  expect(handoff).toMatchObject({ bridgeId: id(b), project: "yabus" });
  expect(handoff).not.toHaveProperty("cwd");
  // Both sides know who read what.
  expect(mem(b).store.access({}).find(r => r.action === "read")).toMatchObject({ actor: "peer", bridge: id(a), ref: `conv:${chatB}` });
  expect(mem(a).store.access({}).find(r => r.action === "read")).toMatchObject({ actor: "agent", ref: expect.stringContaining(id(b)) });
  // Another project over there stays out of reach, from this project and from none.
  expect((await search(a, agent(a, a.home), "flamingo cache")).results).toBeUndefined();

  // Withdrawn at once, before the other side has even heard about it.
  mem(b).setPolicy({ ...mem(b).store.policy, bridges: {} });
  const after = await search(a, agent(a, repoA), "flamingo cache");
  expect(after.results).toBeUndefined();
  await exchange();
  expect(mem(a).status().bridges[0]).toMatchObject({ memory: false });
});

it("lets the user of one bridge search the other, and stops at the expiry", async () => {
  grant(b, a, { projects: "*", expires: Date.now() + 60_000 }); await exchange();
  expect((await mem(a).search(user, { query: "flamingo" })).results).toHaveLength(1);
  // The asking side has not heard of it yet; the answering side decides.
  grant(b, a, { projects: "*", expires: Date.now() - 1 });
  const { results, bridges } = await mem(a).search(user, { query: "flamingo" });
  expect(results).toEqual([]);
  expect(bridges?.[0]?.status ?? "").toMatch(/not shared|^$/);
});

it("offers a memory for review and merges the same fact found on both sides", async () => {
  grant(b, a, { projects: "*" }); await exchange();
  const { memory: _m, ...rest } = { memory: 0, ...(await mem(a).write(agent(a, repoA), { title: "Cache", body: "Flush the flamingo cache after login" })) };
  await expect(mem(b).shareWithBridge(rest.saved!.id, id(a))).rejects.toThrow(/No such memory/);
  expect(await mem(a).shareWithBridge(rest.saved!.id, id(b))).toEqual([expect.stringMatching(/waiting for review there/)]);
  const [p] = mem(b).store.proposals();
  expect(p).toMatchObject({ kind: "create", author: { bridge: id(a) } });
  mem(b).store.review(p.id, true, { agent: "user" });
  expect(mem(b).store.list()[0]).toMatchObject({ scope: "project", project: "git:github.com/example/yabus", title: "Cache" });
  expect((await search(a, agent(a, repoA), "flush flamingo cache", { kind: "memory" })).results).toHaveLength(1);
  // Not accepted at all.
  mem(b).setPolicy({ ...mem(b).store.policy, bridges: { [id(a)]: { ...mem(b).store.policy.bridges[id(a)], incoming: "off" } } });
  const other = await mem(a).write(user, { scope: "shared", title: "x", body: "Something else entirely" });
  expect((await mem(a).shareWithBridge(other.saved!.id, id(b)))[0]).toMatch(/not accepted/);
});

it("keeps copies only while they are offered, and they work offline", async () => {
  const kept = await mem(b).write(user, { scope: "shared", title: "Printer", body: "The office printer is at 10.0.0.9" });
  await mem(b).write(user, { scope: "personal", title: "Private", body: "Personal pelican fact" });
  grant(b, a, { projects: "*", sync: false }, { conversations: "off" }); await exchange();
  mem(a).store.setSettings({ ...mem(a).settings, sync: { ...mem(a).settings.sync, from: [id(b)] } });
  expect((await mem(a).syncAll())[id(b)]).toMatch(/withdrawn/);
  grant(b, a, { projects: "*", sync: true }); await exchange();
  expect((await mem(a).syncAll())[id(b)]).toMatch(/1 new/);
  grant(b, a, { projects: "*", sync: true }, { preset: "full" });
  expect((await mem(a).syncAll())[id(b)]).toMatch(/2 copies, 1 new/);
  mem(b).store.setStatus(kept.saved!.id, "deleted", { agent: "user" });
  expect((await mem(a).syncAll())[id(b)]).toMatch(/1 removed/);
  mem(b).store.revert(kept.saved!.id, 1, { agent: "user" });
  await mem(a).syncAll();

  await b.bridge.stop();
  await a.bridge.subbridges.refresh();
  const offline = await mem(a).search(user, { query: "office printer" });
  expect(offline.results[0]).toMatchObject({ title: "Printer", cached: true });
  expect((await mem(a).syncAll())[id(b)]).toMatch(/kept/);
  await expect(mem(a).search(user, { query: "printer", bridge: id(b) })).rejects.toThrow(/offline|answer/);

  a.bridge.subbridges.unlink(id(b));
  expect(mem(a).store.list()).toEqual([]);
  expect(mem(a).settings.sync.from).toEqual([]);
});

it("needs the user's grant for this computer, whatever the sharing mode", async () => {
  await mem(b).write(user, { scope: "shared", title: "Printer", body: "The flamingo printer" });
  mem(b).setPolicy({ preset: "full" }); await exchange();
  expect(mem(a).status().bridges[0].memory).toBe(false);
  for (const call of [{ op: "search", args: { query: "flamingo" } }, { op: "sources" }, { op: "export", projects: [] }]) {
    await expect(mem(b).peer(id(a), { version: 1, depth: 1, requestId: crypto.randomUUID(), source: { agentId: "user" }, call })).rejects.toThrow(/not shared/);
  }
});

it("pages through everything both sides have, once each", async () => {
  grant(b, a, { projects: "*" }, { conversations: "off" }); await exchange();
  const name = (i: number) => `${["amber", "birch", "cedar", "delta", "ember"][i % 5]}${i} ${["north", "south", "east"][i % 3]}${i * 7}`;
  for (let i = 0; i < 45; i++) await mem(b).write(user, { scope: "shared", title: name(i), body: `heron ${name(i)}`, allowSimilar: true });
  for (let i = 45; i < 60; i++) await mem(a).write(user, { scope: "shared", title: name(i), body: `heron ${name(i)}`, allowSimilar: true });
  for (const limit of [8, 30]) {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await mem(a).search(user, { query: "heron", limit, cursor });
      seen.push(...page.results.map(r => r.ref));
      cursor = page.nextCursor;
    } while (cursor);
    expect(new Set(seen).size, `${limit}`).toBe(seen.length);
    expect(seen, `${limit}`).toHaveLength(60);
  }
  expect(await (async () => { let n = 0, cursor: string | undefined; do { const p = await mem(a).search(user, { query: "heron", bridge: id(b), limit: 30, cursor }); n += p.results.length; cursor = p.nextCursor; } while (cursor); return n; })()).toBe(45);
});

it("sends nothing about a private project or chat to other computers", async () => {
  grant(b, a, { projects: "*", sync: true }); await exchange();
  const sent = vi.spyOn(mem(a).peers!, "memoryCall");
  const meta = { id: "fake:reader", agentId: "fake", backendId: "reader", cwd: repoA, createdAt: "", updatedAt: "", origin: "bridge", epoch: "e", lastSeq: 0 } as const;
  const { Recall } = await import("../src/memory/recall.js");
  const recall = new Recall(mem(a), () => []), prompt = "continue the flamingo cache work from last time, password=hunter2hunter2";
  await recall.forPrompt(meta, prompt, { first: true, compacted: false });
  expect(sent).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(sent.mock.calls)).toContain("flamingo");
  expect(JSON.stringify(sent.mock.calls)).not.toContain("hunter2");
  sent.mockClear();

  const key = agent(a, repoA).project.key, own = await mem(a).write(agent(a, repoA), { body: "The flamingo launch is secret" });
  for (const policy of [{ privateProjects: [key] }, { privateSessions: ["fake:reader"] }]) {
    mem(a).store.setPolicy({ preset: "full", ...policy });
    await recall.forPrompt(meta, prompt, { first: true, compacted: false });
    await search(a, agent(a, repoA), "flamingo");
    await runMemoryTool("memory_handoff", { query: "flamingo" }, agent(a, repoA), mem(a)).catch(() => undefined);
    await expect(search(a, agent(a, repoA), "flamingo", { bridge: id(b) })).rejects.toThrow(/private/);
    await expect(mem(a).read(agent(a, repoA), { id: `${id(b)}/conv:${chatB}` })).rejects.toThrow(/private/);
    await expect(mem(a).write(agent(a, repoA), { body: "tell them", audience: [`bridge:${id(b)}`] })).rejects.toThrow(/private/);
  }
  mem(a).store.setPolicy({ preset: "full", privateProjects: [key] });
  await expect(mem(a).shareWithBridge(own.saved!.id, id(b))).rejects.toThrow(/private/);
  expect(sent).not.toHaveBeenCalled();
  // Updating copies must not name it either.
  await a.bridge.memory!.indexer.pass(true);
  mem(a).store.setSettings({ ...mem(a).settings, sync: { ...mem(a).settings.sync, from: [id(b)] } });
  await mem(a).syncAll();
  expect(sent).toHaveBeenCalled();
  expect(JSON.stringify(sent.mock.calls)).not.toContain("yabus");
});

it("does not pass on what a third bridge shared", async () => {
  const third = "b_" + "c".repeat(32);
  grant(b, a, { projects: "*", sync: true }); await exchange();
  mem(b).store.syncCopies(third, [{ id: "mem_1", scope: "shared", owner: "claude", project: "", projectName: "", type: "fact", title: "Axolotl", body: "axolotl tank code", tags: [], audience: ["*"], status: "active", revision: 1, created: 1, updated: Date.now(), author: { agent: "claude" }, sources: [], pinned: false, uses: 0 }]);
  const copy = mem(b).store.list().find(m => m.origin)!;
  const taken = await mem(b).write(user, { scope: "shared", title: "Accepted", body: "axolotl feeding times", sources: [`${third}/mem_2`] });
  await mem(b).write(user, { scope: "shared", title: "Own", body: "axolotl of this computer" });
  expect((await mem(b).search(user, { query: "axolotl" })).results).toHaveLength(3);
  expect((await mem(a).search(user, { query: "axolotl" })).results.map(r => r.title)).toEqual(["Own"]);
  for (const m of [copy.id, taken.saved!.id]) await expect(mem(a).read(user, { id: `${id(b)}/${m}` })).rejects.toThrow(/not shared/);
  mem(a).store.setSettings({ ...mem(a).settings, sync: { ...mem(a).settings.sync, from: [id(b)] } });
  await mem(a).syncAll();
  expect(mem(a).store.list().map(m => m.title)).toEqual(["Own"]);
  // Addressing it there is the user's own decision.
  await mem(b).write(user, { id: taken.saved!.id, audience: ["*", `bridge:${id(a)}`] });
  expect(await mem(a).read(user, { id: `${id(b)}/${taken.saved!.id}` })).toMatchObject({ title: "Accepted" });
});

it("does not wait for a bridge that hangs, and never passes a request on", async () => {
  grant(b, a, { projects: "*" }); await exchange();
  const peers = mem(a).peers!, real = peers.memoryCall.bind(peers);
  let calls = 0;
  mem(a).peers = { ...peers, bridgeId: peers.bridgeId, memoryPeers: () => peers.memoryPeers(), memoryCall: () => { calls++; return Promise.reject(new Error("timeout")); } };
  const local = await mem(a).write(user, { scope: "shared", title: "Local", body: "flamingo notes kept here" });
  const found = await mem(a).search(user, { query: "flamingo" });
  expect(found.results.map(r => r.ref)).toEqual([local.saved!.id]);
  expect(found.bridges![0].status).toMatch(/did not answer/);
  expect(calls).toBe(2);
  mem(a).peers = peers;
  const forwarded = { version: 1, depth: 1, requestId: crypto.randomUUID(), source: { agentId: "user" }, call: { op: "read", args: { id: `${"b_" + "d".repeat(32)}/mem_1` } } };
  await expect(real(id(b), forwarded, 3000)).rejects.toThrow(/not passed on/);
  await expect(real(id(b), { ...forwarded, depth: 2 }, 3000)).rejects.toThrow(/Unsupported/);
  await expect(real(id(b), { ...forwarded, version: 2 }, 3000)).rejects.toThrow(/Unsupported/);
  // A search asked from outside never fans out again.
  const outward = vi.spyOn(mem(b).peers!, "memoryCall");
  await mem(a).search(user, { query: "flamingo" });
  expect(outward).not.toHaveBeenCalled();
});

it("works with a bridge that has memory off, and alone when the main bridge is gone", async () => {
  grant(b, a, { projects: "*" }); await exchange();
  expect(mem(a).status().bridges[0].memory).toBe(true);
  mem(b).configure({ ...mem(b).settings, enabled: false }); await exchange();
  // The same as an older bridge, which does not advertise the capability either.
  expect(mem(a).status().bridges[0].memory).toBe(false);
  expect(await mem(a).search(user, { query: "flamingo" })).toEqual({ results: [] });
  mem(b).configure({ ...mem(b).settings, enabled: true });
  await a.bridge.stop();
  expect((await mem(b).search(user, { query: "flamingo" })).results).toHaveLength(1);
  expect((await client.request("_codeaw/memory/search", { query: "flamingo" })).results).toHaveLength(1);
});
