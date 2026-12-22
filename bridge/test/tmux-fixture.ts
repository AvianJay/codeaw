import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { startBridge, type Bridge } from "../src/bridge.js";
import { ConfigSchema } from "../src/config.js";
import { terminalDirectory, Tmux } from "../src/terminal/tmux.js";
import { TestClient } from "./helpers.js";

/** Also used by the Linux standalone smoke build (Bun's own PTY). */
export async function tmuxSmoke() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-tmux-test-"));
  const cwd = path.join(home, "workspace with spaces; notes");
  fs.mkdirSync(cwd);
  const loaded = {
    home, dataDir: path.join(home, "data"), file: path.join(home, "config.yaml"),
    config: ConfigSchema.parse({ agents: {}, workspaces: [home], terminal: { tmux: true } }),
  };
  const boot = () => startBridge(loaded, { hosts: ["127.0.0.1"], port: 0 });
  let bridge: Bridge | undefined;
  const clients: TestClient[] = [];
  async function connect(token: string) {
    const client = await TestClient.connect(`ws://127.0.0.1:${bridge!.port()}/acp`, token);
    clients.push(client);
    return client;
  }
  const token = crypto.randomBytes(32).toString("hex");
  const other = crypto.randomBytes(32).toString("hex");
  let cleanup: { bridgeId: string; owner: string } | undefined;
  try {
    bridge = await boot();
    const { id: owner } = bridge.devices.addDeviceWithToken("owner", token);
    bridge.devices.addDeviceWithToken("other", other);
    cleanup = { bridgeId: bridge.subbridges.bridgeId, owner };
    const first = await connect(token);
    const params = { cwd, createNew: true, creationId: "first" };
    const tab = await first.request("_codeaw/terminal/open", params);
    const { terminalId } = tab;
    assert.equal(tab.backend, "tmux");
    const second = await first.request("_codeaw/terminal/open", { ...params, creationId: "second" });
    const text = (client: TestClient) => client.received.filter(e => e.params.terminalId === terminalId)
      .map(e => e.params.data).join("");
    await first.waitFor(() => text(first).length > 0);
    await first.request("_codeaw/terminal/write", {
      terminalId, data: `v=persistent; printf 'before-%s\\n' "$v"; sleep 1; printf 'detached-%s\\n' "$v"\r`,
    });
    await first.waitFor(() => text(first).includes("before-persistent"));
    const prior = Math.max(...first.received.filter(e => e.params.terminalId === terminalId).map(e => e.params.seq));
    await first.request("_codeaw/terminal/detach", { terminalId });
    first.close();
    await bridge.stop();
    bridge = undefined;
    const differentBridge = Tmux.available({ home, bridgeId: "different-bridge", authorized: () => true });
    assert.ok(differentBridge);
    assert.deepEqual(differentBridge.discover(owner), []);
    await new Promise(resolve => setTimeout(resolve, 1300));
    bridge = await boot();
    const foreign = await connect(other);
    assert.deepEqual((await foreign.request("_codeaw/terminal/list", {})).terminals, []);
    for (const action of ["open", "resize", "write", "detach", "close"]) {
      await assert.rejects(foreign.request(`_codeaw/terminal/${action}`, { terminalId, data: "exit\r" }), /not found/);
    }
    const resumed = await connect(token);
    await assert.rejects(resumed.request("_codeaw/terminal/open", { cwd: terminalDirectory(home) }), /outside/);
    const list = await resumed.request("_codeaw/terminal/list", {});
    assert.deepEqual(list.terminals.map((t: { terminalId: string }) => t.terminalId), [terminalId, second.terminalId]);
    assert.equal(list.activeTerminalId, second.terminalId);
    const snapshot = await resumed.request("_codeaw/terminal/open", { ...params, afterSeq: prior });
    assert.equal(snapshot.terminalId, terminalId);
    assert.equal(snapshot.full, true);
    assert.ok(snapshot.events.some((e: { data: string }) => e.data.includes("detached-persistent")));
    await resumed.waitFor(() => text(resumed).length > 0);
    await resumed.request("_codeaw/terminal/resize", { terminalId, cols: 93, rows: 31 });
    await resumed.request("_codeaw/terminal/write", { terminalId, data: `printf 'after-%s\\n' "$v"; stty size\r` });
    await resumed.waitFor(() => text(resumed).includes("after-persistent") && text(resumed).includes("31 93"));
    await resumed.request("_codeaw/terminal/close", { terminalId });
    await assert.rejects(resumed.request("_codeaw/terminal/open", { terminalId }), /not found/);
    const fresh = await resumed.request("_codeaw/terminal/open", params);
    assert.notEqual(fresh.terminalId, terminalId);
    for (const tab of [fresh, second]) await resumed.request("_codeaw/terminal/close", { terminalId: tab.terminalId });
    assert.deepEqual(fs.readdirSync(terminalDirectory(home)), []);
  } finally {
    for (const client of clients) client.close();
    await bridge?.stop();
    if (cleanup) {
      const store = Tmux.available({ home, bridgeId: cleanup.bridgeId, authorized: () => true });
      if (store) for (const tab of store.discover(cleanup.owner)) store.terminate(tab);
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
}
