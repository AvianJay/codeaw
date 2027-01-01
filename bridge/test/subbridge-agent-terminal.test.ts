import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { newFakeSession, promptText, startTestBridge, TestClient, type TestBridge } from "./helpers.js";
import { api, credentials } from "./subbridge-fixture.js";

const nodes: TestBridge[] = [];
const clients: TestClient[] = [];
const tools = ["terminal_list", "terminal_create", "terminal_write", "terminal_resize", "terminal_read", "terminal_close"];

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  for (const node of nodes.splice(0)) await node.stop();
});

async function node(restart?: TestBridge) {
  const instance = await startTestBridge({ mcpHttp: true, mcp: { conversations: true },
    ...(restart && { home: restart.home, port: restart.bridge.port() }) });
  nodes.unshift(instance);
  return instance;
}

async function connect(bridge: TestBridge, name: string) {
  const client = await TestClient.connect(bridge.url, bridge.tokenFor(name));
  clients.push(client);
  return client;
}

async function pair(syncDevices = false) {
  const main = await node(), worker = await node();
  const a = main.bridge.subbridges, b = worker.bridge.subbridges;
  const generation = randomUUID(), bridgeId = b.bridgeId;
  const scopes: ("delegate" | "devices")[] = syncDevices ? ["delegate", "devices"] : ["delegate"];
  a.link(b.descriptor(worker.http), scopes, undefined, generation);
  b.link(a.descriptor(main.http), scopes, undefined, generation);
  await a.refresh();
  const phone = await connect(main, "phone");
  const chat = async () => (await newFakeSession(phone, main.home, { autoAccept: "all" })).sessionId as string;
  const source = await chat();
  const confirm = () => ({ outcome: { outcome: "selected", optionId: "confirm" } });
  phone.permissionAnswer = confirm;
  const access = (enabled: boolean, link = generation, token = worker.tokenFor("owner")) =>
    api(worker, token, "/terminal-access", { bridgeId: a.bridgeId, generation: link, enabled });
  async function enable() {
    expect(await (await access(true)).json()).toMatchObject({ enabled: true });
    await a.refresh();
  }
  async function rpc(method: string, params = {}) {
    const mcp = main.bridge.manager.mcp!;
    const response = await fetch(mcp.url, {
      method: "POST", headers: { Authorization: `Bearer ${mcp.tokenFor(source)}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return response.json() as Promise<any>;
  }
  const catalog = async () => (await rpc("tools/list")).result.tools.map((t: { name: string }) => t.name) as string[];
  // WS client → real ACP fixture process → its loopback MCP token → encrypted peer RPC → native PTY.
  async function invoke(name: string, args: object, sessionId = source) {
    const start = phone.text(sessionId).length;
    await phone.request("session/prompt", promptText(sessionId, `mcp ${name} ${JSON.stringify(args)}`));
    const reply = phone.text(sessionId).slice(start);
    if (!reply.startsWith("tool-ok: ")) throw new Error(reply.slice(0, 180));
    return JSON.parse(reply.slice("tool-ok: ".length));
  }
  const cwd = realpathSync.native(worker.home);
  const list = (sessionId = source) => invoke("terminal_list", { bridgeId }, sessionId);
  const create = (mutationId = randomUUID()) => invoke("terminal_create", { bridgeId, cwd, cols: 100, rows: 30, mutationId });
  return { main, worker, a, b, bridgeId, generation, cwd, phone, source, chat, access, enable, confirm, rpc, catalog, invoke, list, create };
}

it("requires an explicit directional grant by a directly paired device, a current link and an interactive non-worker turn", async () => {
  const { main, worker, a, b, bridgeId, generation, phone, source, access, enable, rpc, catalog, invoke, list } = await pair(true);
  expect((await catalog()).filter(name => tools.includes(name))).toEqual([]);
  await expect(list()).rejects.toThrow();
  const { scoped, body } = credentials(main.tokenFor("phone"), bridgeId);
  expect((await api(main, main.tokenFor("phone"), "/grant", body)).status).toBe(200);
  expect((await api(worker, scoped)).status).toBe(200);
  expect((await access(true, generation, scoped)).status).toBe(403);
  expect((await access(true, randomUUID())).ok).toBe(false);
  expect((await access(true, generation, "not-a-device")).status).toBe(401);
  await enable();
  expect(await catalog()).toEqual(expect.arrayContaining(tools));
  expect(a.list()[0].capabilities).toContain("agentTerminal");
  expect(b.list()[0].capabilities).not.toContain("agentTerminal");
  expect((await rpc("tools/call", { name: "terminal_list", arguments: { bridgeId } })).result.isError).toBe(true);
  const message = `mcp terminal_list ${JSON.stringify({ bridgeId })}`;
  const offset = phone.text(source).length;
  const scheduled = await main.bridge.manager.startBridgeTurn(source, message, { wakeup: { scheduleId: randomUUID() } }, { queueIfBusy: false });
  await scheduled.done;
  await phone.waitFor(() => phone.text(source).length > offset);
  expect(phone.text(source).slice(offset)).toMatch(/^(tool|rpc)-error:/);
  // The external device MCP endpoint is not the originating chat's MCP server.
  // A synthetic interactive run from send_message must not become a user prompt.
  const fromDevice = phone.text(source).length;
  const external = await fetch(`${main.http}/mcp`, {
    method: "POST", headers: { Authorization: `Bearer ${main.tokenFor("phone")}`, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "send_message", arguments: { sessionId: source, message, waitMs: 5000 } } }),
  });
  expect((await external.json() as any).result.isError).not.toBe(true);
  await phone.waitFor(() => phone.text(source).length > fromDevice);
  expect(phone.text(source).slice(fromDevice)).toMatch(/^(tool|rpc)-error:/);
  const child = await invoke("create_conversation", {});
  const started = await invoke("continue_conversation", { sessionId: child.sessionId, message, permissions: "auto_approve" });
  const page = await invoke("follow_conversation", { sessionId: child.sessionId, cursor: started.cursor, waitMs: 5000 });
  expect(page.messages[0].text).toMatch(/^(tool|rpc)-error:/);
  expect((await list()).terminals).toEqual([]);
  await a.forget(bridgeId);
  expect((await catalog()).filter(name => tools.includes(name))).toEqual([]);
  const replacement = randomUUID();
  a.link(b.descriptor(worker.http), ["delegate"], undefined, replacement);
  b.link(a.descriptor(main.http), ["delegate"], undefined, replacement);
  await a.refresh();
  expect(a.list()[0].capabilities).not.toContain("agentTerminal");
  expect((await access(true)).ok).toBe(false);
  b.link(a.descriptor(main.http), ["devices"], undefined, replacement);
  expect((await access(true, replacement)).ok).toBe(false);
}, 60_000);

it("uses the owner chat's real interactive remote PTY; replays output and never duplicates input or shares device tabs", async () => {
  const { main, worker, phone, chat, enable, invoke, list, create, bridgeId, cwd } = await pair();
  await enable();
  const inventory = await list();
  expect(inventory.workspaces).toContain(cwd);
  expect(inventory.terminals).toEqual([]);
  expect(phone.permissionSignals).toHaveLength(0);
  await expect(invoke("terminal_create", { bridgeId, cwd })).rejects.toThrow();
  await expect(invoke("terminal_create", { bridgeId, cwd: main.home, mutationId: randomUUID() })).rejects.toThrow();
  const creation = randomUUID();
  const beforeCreate = phone.permissionSignals.length;
  const { terminalId } = await create(creation);
  expect(phone.permissionSignals.length).toBe(beforeCreate + 1);
  expect(terminalId).toMatch(new RegExp(`^${bridgeId}/term_[a-f0-9]+$`));
  expect(await create(creation)).toMatchObject({ terminalId, duplicate: true });
  expect((await list()).terminals).toMatchObject([{ terminalId, cwd }]);
  const stranger = await chat();
  expect((await list(stranger)).terminals).toEqual([]);
  await expect(invoke("terminal_read", { terminalId }, stranger)).rejects.toThrow();
  await expect(invoke("terminal_write", { terminalId, data: "exit\r", mutationId: randomUUID() }, stranger)).rejects.toThrow();
  await expect(invoke("terminal_read", { terminalId: terminalId.slice(35) })).rejects.toThrow();
  await expect(invoke("terminal_read", { terminalId, bridgeId: main.bridge.subbridges.bridgeId })).rejects.toThrow();
  await expect(invoke("terminal_read", { terminalId, sourceSessionId: stranger })).rejects.toThrow();
  await expect(invoke("terminal_read", { terminalId, waitMs: 5001 })).rejects.toThrow();
  const direct = await connect(worker, "owner");
  expect((await direct.request("_codeaw/terminal/list", {})).terminals).toEqual([]);
  await expect(direct.request("_codeaw/terminal/open", { terminalId: terminalId.slice(35) })).rejects.toThrow();
  const tab = await direct.request("_codeaw/terminal/open", { cwd, createNew: true });
  await expect(invoke("terminal_read", { terminalId: `${bridgeId}/${tab.terminalId}` })).rejects.toThrow();
  await direct.request("_codeaw/terminal/close", { terminalId: tab.terminalId });

  const win = process.platform === "win32";
  const read = (afterSeq = 0) => invoke("terminal_read", { terminalId, afterSeq, waitMs: 1000 });
  let afterSeq = 0;
  async function until(marker: string) {
    let text = "";
    for (let i = 0; i < 20; i++) {
      const page = await read(afterSeq);
      expect(page.terminalId).toBe(terminalId);
      expect(page.full).toBe(afterSeq === 0);
      expect(typeof page.hasMore).toBe("boolean");
      for (const event of page.events) {
        expect(event.seq).toBeGreaterThan(afterSeq);
        afterSeq = event.seq;
        text += event.data ?? "";
      }
      if (!page.hasMore) expect(page.lastSeq).toBe(afterSeq);
      if (marker ? text.includes(marker) : text.length > 0) return;
    }
    throw new Error("Timed out waiting for the fixture terminal marker");
  }
  await until(win ? "> " : "");
  const before = phone.permissionSignals.length;
  await invoke("terminal_resize", { terminalId, cols: 110, rows: 28, mutationId: randomUUID() });
  const write = (data: string, mutationId = randomUUID()) => invoke("terminal_write", { terminalId, data, mutationId });
  // The marker is assembled by the shell, not present in the echoed input.
  const count = win ? "$codeawTestN = 1 + $codeawTestN; Write-Output ('pty-count-' + $codeawTestN)\r" :
    "codeawTestN=$((codeawTestN+1)); printf 'pty-count-%s\\n' \"$codeawTestN\"\r";
  const mutation = randomUUID();
  await write(count, mutation);
  expect(phone.permissionSignals.length).toBe(before + 2);
  await until("pty-count-1");
  expect(await write(count, mutation)).toMatchObject({ duplicate: true });
  await expect(write("exit\r", mutation)).rejects.toThrow();
  await write(win ? "Write-Output ('pty-still-' + $codeawTestN)\r" : "printf 'pty-still-%s\\n' \"$codeawTestN\"\r");
  await until("pty-still-1");
  const replay = await read();
  expect(replay.full).toBe(true);
  expect(replay.events.map((e: { data?: string }) => e.data ?? "").join("").includes("pty-count-1")).toBe(true);
  const other = await create();
  await expect(create()).rejects.toThrow();
  expect((await list()).terminals).toHaveLength(2);
  for (const id of [other.terminalId, terminalId]) {
    const close = { terminalId: id, mutationId: randomUUID() };
    const beforeClose = phone.permissionSignals.length;
    expect(await invoke("terminal_close", close)).toMatchObject({ terminalId: id, closed: true });
    expect(phone.permissionSignals.length).toBe(beforeClose + 1);
    expect(await invoke("terminal_close", close)).toMatchObject({ terminalId: id, duplicate: true });
  }
  expect((await list()).terminals).toEqual([]);
}, 60_000);

it("never derives shell consent from conversation policies; cancels outstanding approvals and invalidates old tabs on withdrawal or restart", async () => {
  const { main, worker, a, phone, source, bridgeId, cwd, access, enable, create, list, confirm, invoke } = await pair();
  await enable();
  const grant = {
    scope: "persistent", sourceSessionId: source, bridgeId, agents: ["fake"], models: ["@default"], reasoning: ["@default"],
    workspaces: [cwd], operations: ["create_conversation", "continue_conversation"], permissions: ["auto_approve"],
    maxConcurrency: 1, maxTasks: 2, maxMinutes: 1,
  };
  const authorize = (policy: object) => api(main, main.tokenFor("phone"), "/policies/grant", policy);
  expect((await authorize({ ...grant, operations: ["terminal_write"] })).ok).toBe(false);
  expect((await authorize(grant)).ok).toBe(true);
  phone.permissionAnswer = () => ({ outcome: { outcome: "selected", optionId: "reject" } });
  await expect(create()).rejects.toThrow();
  expect(phone.permissionSignals).toHaveLength(1);
  let late!: () => void;
  phone.permissionAnswer = () => new Promise(resolve => { late = () => resolve(confirm()); });
  const pending = create().then(() => true, () => false);
  await phone.waitFor(() => !!late);
  await phone.notify("session/cancel", { sessionId: source });
  await phone.waitFor(() => phone.permissionSignals.at(-1)!.aborted);
  late();
  expect(await pending).toBe(false);
  // A different grant on the same peer must not inherit an in-flight confirmation.
  let approve!: () => void;
  phone.permissionAnswer = () => new Promise(resolve => { approve = () => resolve(confirm()); });
  const oldGrant = create().then(() => true, () => false);
  await phone.waitFor(() => !!approve);
  expect((await access(false)).ok).toBe(true);
  await enable();
  approve();
  expect(await oldGrant).toBe(false);
  phone.permissionAnswer = confirm;
  expect((await list()).terminals).toEqual([]);
  const old = await create();
  expect(await (await access(false)).json()).toMatchObject({ enabled: false });
  // The source may still have the capability cached. The destination must refuse it now.
  await expect(invoke("terminal_read", { terminalId: old.terminalId })).rejects.toThrow();
  await a.refresh();
  expect(a.list()[0].capabilities).not.toContain("agentTerminal");
  await enable();
  expect((await list()).terminals).toEqual([]);
  const creation = randomUUID();
  const tab = await create(creation);
  await worker.bridge.stop();
  const restarted = await node(worker);
  await a.refresh();
  expect(restarted.bridge.subbridges.bridgeId).toBe(bridgeId);
  expect(await create(creation)).toMatchObject({ terminalId: tab.terminalId, duplicate: true });
  expect((await list()).terminals).toEqual([]);
}, 60_000);
