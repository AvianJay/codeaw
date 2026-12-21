import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { startTestBridge, TestClient, type TestBridge } from "./helpers.js";

export function credentials(token: string, bridgeId: string) {
  const scoped = createHmac("sha256", token).update(`codeaw-subbridge-v1:${bridgeId}`).digest("hex");
  return { scoped, body: { bridgeId, tokenHash: createHash("sha256").update(scoped).digest("hex") } };
}

export function api(node: TestBridge, token: string, path = "", data?: unknown) {
  return fetch(`${node.http}/api/subbridges${path}`, {
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(data !== undefined && { method: "POST", body: JSON.stringify(data) }),
  });
}

export async function link(main: TestBridge, remote: TestBridge) {
  const a = main.bridge.subbridges, b = remote.bridge.subbridges;
  a.link(b.descriptor(remote.url), ["devices"]);
  b.link(a.descriptor(main.url), ["devices"]);
  await a.refresh();
}

/** Runs in Node CI and as a compiled Linux binary against Bun's native PTY. */
export async function terminalSmoke() {
  const main = await startTestBridge();
  const remote = await startTestBridge();
  const clients: TestClient[] = [];
  try {
    await link(main, remote);
    const token = main.tokenFor("owner");
    const { scoped, body } = credentials(token, remote.bridge.subbridges.bridgeId);
    assert.equal((await api(main, token, "/grant", body)).status, 200);
    const connect = async (key: string) => {
      const client = await TestClient.connect(remote.url, key);
      clients.push(client);
      return client;
    };
    const first = await connect(scoped);
    assert.equal(first.init._meta.codeaw.bridgeId, body.bridgeId);
    const open = { cwd: remote.home, createNew: true, creationId: "alpha" };
    const { terminalId } = await first.request("_codeaw/terminal/open", open);
    assert.equal((await first.request("_codeaw/terminal/open", open)).terminalId, terminalId);
    const tab = await first.request("_codeaw/terminal/open", { ...open, creationId: "beta" });
    assert.notEqual(tab.terminalId, terminalId);
    const other = await connect(remote.tokenFor("unrelated"));
    assert.deepEqual((await other.request("_codeaw/terminal/list", {})).terminals, []);
    await assert.rejects(other.request("_codeaw/terminal/write", { terminalId, data: "exit\r" }), /not found/);
    const text = (c: TestClient) => c.received.filter(e => e.params.terminalId === terminalId).map(e => e.params.data).join("");
    const win = process.platform === "win32";
    await first.waitFor(() => win ? text(first).includes("> ") : !!text(first));
    await first.request("_codeaw/terminal/resize", { terminalId, cols: 90, rows: 25 });
    await first.request("_codeaw/terminal/write", {
      terminalId, data: win ? "$v='alive'; Write-Output ('before-' + $v)\r" : "v=alive; printf 'before-%s\\n' \"$v\"\r",
    });
    await first.waitFor(() => text(first).includes("before-alive"));
    first.close();
    await main.bridge.stop();
    const resumed = await connect(scoped);
    const tabs = await resumed.request("_codeaw/terminal/list", {});
    assert.equal(tabs.terminals.length, 2);
    const replay = await resumed.request("_codeaw/terminal/open", { terminalId });
    assert.ok(replay.events.map((e: { data: string }) => e.data).join("").includes("before-alive"));
    await resumed.request("_codeaw/terminal/write", {
      terminalId, data: win ? "Write-Output ('after-' + $v)\r" : "printf 'after-%s\\n' \"$v\"\r",
    });
    await resumed.waitFor(() => text(resumed).includes("after-alive"));
    for (const t of tabs.terminals) await resumed.request("_codeaw/terminal/close", { terminalId: t.terminalId });
  } finally {
    for (const client of clients) client.close();
    await main.stop();
    await remote.stop();
  }
}
