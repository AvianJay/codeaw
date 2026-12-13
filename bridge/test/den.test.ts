import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as control from "../src/desktop/control.js";
import { denCommand } from "../src/den/cli.js";
import { listDir, PathGuard } from "../src/server/ext.js";
import { prepareArchive } from "../src/server/downloads.js";
import { realPath } from "../src/util/paths.js";
import { ConnectionStore, pairingDirectory, denServer, type Connection } from "../src/den/connection.js";
import { claim, DenPublisher, projection, revoke, withdraw } from "../src/den/publisher.js";
import { newFakeSession, promptText, startTestBridge, TestClient, type TestBridge } from "./helpers.js";

const dirs: string[] = [];
function home() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-den-"));
  dirs.push(dir);
  return dir;
}
const grant = {
  v: 1 as const, deviceId: "d".repeat(21), token: "codeaw_" + "x".repeat(43),
  expiresAt: Date.now() + 3_600_000, scopes: ["presence:publish", "runs:publish"] as ["presence:publish", "runs:publish"],
};
const runId = randomUUID();
const alias = randomUUID();
const connection = (): Connection => ({
  ...grant, server: "https://den.test/prefix", selection: 1, shares: [{ runId, alias }], disconnecting: false,
});
const local = {
  kind: "interactive" as const, state: "completed" as const, revision: 3, attempt: 1,
  createdAt: 100, updatedAt: 200, sessionId: "PRIVATE", promptId: "PRIVATE", reason: "PRIVATE", runId,
  ownerRuntimeId: "PRIVATE", agentId: "PRIVATE", backendId: "PRIVATE",
  memory: { scope: "local_private", content: "PRIVATE" }, files: [{ path: "/PRIVATE/report.pdf" }],
  gateway: { apiKey: "PRIVATE" }, connectors: [{ token: "PRIVATE" }],
};
const ok = () => Response.json({ v: 1, ok: true });
async function set(dir: string, c = connection()) {
  const store = new ConnectionStore(dir);
  await store.edit(async (_, save) => { save(c); });
  return store;
}
let bridge: TestBridge | undefined;
let client: TestClient | undefined;
afterEach(async () => {
  client?.close(); client = undefined;
  await bridge?.stop(); bridge = undefined;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Den grant boundary", () => {
  it("only accepts HTTPS or numeric loopback; no embedded credentials, redirects or account token", async () => {
    expect(denServer("http://127.0.0.1:8787/")).toBe("http://127.0.0.1:8787");
    expect(denServer("https://den.test/api/")).toBe("https://den.test/api");
    for (const url of ["http://den.test", "http://127.0.0.1.test", "https://x:pass@den.test",
      "https://den.test/?code=PRIVATE", "https://den.test/#PRIVATE", "file:///tmp"]) expect(() => denServer(url)).toThrow();
    const mock = vi.fn<typeof fetch>(async () => Response.json(grant));
    const c = await claim("https://den.test/", "abcd-efgh-2345", mock);
    expect(c.shares).toEqual([]);
    expect(mock.mock.calls[0][0]).toBe("https://den.test/v1/codeaw/claim");
    expect(mock.mock.calls[0][1]).toMatchObject({ redirect: "error", method: "POST" });
    expect(mock.mock.calls[0][1]?.headers).not.toHaveProperty("authorization");
    expect(JSON.parse(mock.mock.calls[0][1]?.body as string)).toEqual({ v: 1, code: "ABCDEFGH2345" });
    for (const bad of [{ ...grant, token: "tako_" + "z".repeat(43) }, { ...grant, v: 9 },
      { ...grant, scopes: ["runs:create"] }, { ...grant, command: "PRIVATE" }, { ...grant, expiresAt: 1 }]) {
      await expect(claim(c.server, "abcd-efgh-2345", async () => Response.json(bad))).rejects.toThrow("Den: rejected");
    }
    await expect(claim(c.server, "abcd-efgh-2345", async () => new Response("PRIVATE".repeat(1000)))).rejects.toThrow("Den: rejected");
  });

  it("does not write outside the private store or accept broad configuration", async () => {
    const dir = home();
    const store = await set(dir);
    expect(store.read()).toEqual(connection());
    expect(fs.readdirSync(dir)).toEqual(["den-readonly"]);
    const pathname = path.join(dir, "den-readonly", "connection");
    const file = fs.readFileSync(pathname, "utf8");
    expect(file).not.toContain("PRIVATE");
    if (process.platform === "win32") expect(file).not.toContain(grant.token);
    else {
      expect(fs.statSync(pathname).mode & 0o777).toBe(0o600);
      fs.chmodSync(pathname, 0o644);
      expect(() => store.read()).toThrow("not private");
      fs.chmodSync(pathname, 0o600);
    }
    fs.writeFileSync(pathname, '{"token":"PRIVATE"}');
    expect(() => store.read()).toThrow("Invalid or unreadable");
  });

  it("excludes Den credentials from file browsing, previews and archives even in all-paths mode", async () => {
    const dir = realPath(home());
    await set(dir);
    const secret = pairingDirectory(dir);
    const guard = new PathGuard(() => [dir, secret], () => [], () => true, () => [], () => true, [secret]);
    expect(guard.roots().map(r => r.path)).not.toContain(secret);
    expect(listDir(guard, dir).entries).toEqual([]);
    expect(() => guard.resolveReadable(path.join(secret, "connection"))).toThrow("outside");
    await expect(prepareArchive(guard, { path: dir, paths: [secret] })).rejects.toMatchObject({ status: 403 });
  });

  it("uses the local CLI consent path: refuse unknown jobs, idempotently select one UUID and never print the grant", async () => {
    const dir = home();
    const store = await set(dir, { ...connection(), shares: [] });
    const ipc = vi.spyOn(control, "requestControl").mockImplementation(async (_file, req) =>
      req.command === "denRuns" ? (req.runId === runId ? { runId } : undefined) : { result: "published" });
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const select = (id: string) => denCommand("fixture", dir, ["share", id]);
    await expect(select(randomUUID())).rejects.toThrow("Unknown local run");
    expect(store.read()?.shares).toEqual([]);
    await select(runId);
    const first = store.read()!;
    expect(first.shares).toHaveLength(1);
    expect(first.shares[0].alias).not.toBe(runId);
    await select(runId);
    expect(store.read()).toEqual(first);
    await denCommand("fixture", dir, ["status"]);
    const text = out.mock.calls.map(([message]) => message).join("");
    expect(text).not.toContain(grant.token);
    expect(text).toContain("tako://codeaw/" + grant.deviceId + "/runs/" + first.shares[0].alias);
    expect(ipc).toHaveBeenCalledWith("fixture", { command: "denRuns", runId });
  });

  it("only publishes explicit aliases, never maps unrelated IDs, and cannot expand a presence grant", () => {
    const c = connection();
    const read = vi.fn(() => local);
    const payload = projection(c, ["personal", "companion", "codex", "claude", "PRIVATE"], read);
    expect(read).toHaveBeenCalledExactlyOnceWith(runId);
    expect(JSON.stringify(payload)).not.toContain("PRIVATE");
    expect(JSON.stringify(payload)).not.toContain(runId);
    expect(payload.agents).toEqual(["personal", "claude", "codex"]);
    expect(payload.runs[0]).toEqual({ id: alias, kind: "interactive", state: "completed",
      revision: 3, attempt: 1, createdAt: 100, updatedAt: 200 });
    expect(projection(c, [], () => undefined).runs).toEqual([]);
    expect(() => projection({ ...c, scopes: ["presence:publish"] }, [], read)).toThrow("No grant");
    expect(() => projection(c, [], () => ({ ...local, state: "PRIVATE" as "running" }))).toThrow("Invalid run summary");
  });

  it("selected waiting runs expose only an attention category, never request or answer bytes", () => {
    const waiting = { ...local, state: "waiting" as const, attention: "approval" as const,
      operationId: "PRIVATE", options: [{ id: "PRIVATE" }], answer: "PRIVATE" };
    const payload = projection(connection(), [], () => waiting);
    expect(payload.runs[0].attention).toBe("approval");
    expect(JSON.stringify(payload)).not.toContain("PRIVATE");
  });

  it("withdrawal only sends retained aliases; revocation is idempotent and does not leak errors", async () => {
    const calls = vi.fn<typeof fetch>().mockResolvedValueOnce(ok())
      .mockResolvedValueOnce(new Response("PRIVATE", { status: 401 }))
      .mockRejectedValueOnce(new Error("PRIVATE"));
    await withdraw(connection(), calls);
    await revoke(connection(), calls);
    expect(JSON.parse(calls.mock.calls[0][1]?.body as string)).toEqual({ v: 1, selection: 1, keep: [alias] });
    expect(calls.mock.calls[1][1]?.method).toBe("DELETE");
    await expect(revoke(connection(), calls)).rejects.toThrow("Den: unreachable");
  });
});

describe("outbound-only publisher", () => {
  it("no grant means no network, no ledger read and no timer", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn<typeof fetch>();
    const read = vi.fn();
    const publisher = new DenPublisher(home(), () => [], read, fetchImpl);
    await publisher.refresh();
    expect(publisher.status().result).toBe("disabled");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    publisher.stop();
  });

  it("retries a lost response from the authoritative local snapshot; terminal success survives a gap", async () => {
    const dir = home();
    await set(dir);
    const calls = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error("PRIVATE"))
      .mockResolvedValueOnce(ok()).mockResolvedValueOnce(new Response("PRIVATE", { status: 401 }));
    let state: "running" | "completed" = "running";
    const publisher = new DenPublisher(dir, () => ["codex"], () => ({ ...local, state }), calls);
    vi.useFakeTimers();
    await publisher.refresh();
    expect(publisher.status().result).toBe("unreachable");
    state = "completed";
    await vi.advanceTimersByTimeAsync(10_100);
    expect(publisher.status().result).toBe("published");
    expect(calls.mock.calls[1][0]).toBe("https://den.test/prefix/v1/codeaw/self");
    expect(calls.mock.calls[1][1]?.headers).toMatchObject({ authorization: "Bearer " + grant.token });
    expect(JSON.parse(calls.mock.calls[1][1]?.body as string).runs[0].state).toBe("completed");
    await vi.advanceTimersByTimeAsync(90_000);
    expect(calls).toHaveBeenCalledTimes(3);
    expect(publisher.status().result).toBe("revoked");
    expect(JSON.stringify(publisher.status())).not.toContain("PRIVATE");
    expect(JSON.stringify(publisher.status())).not.toContain(grant.token);
    publisher.stop();
  });

  it("coalesces edits racing a heartbeat, honors withdrawal, and bounds local diagnostics", async () => {
    const dir = home();
    const store = await set(dir);
    let release!: (response: Response) => void;
    const mock = vi.fn<typeof fetch>(async () => ok()).mockImplementationOnce(
      () => new Promise<Response>(resolve => { release = resolve; }));
    const publisher = new DenPublisher(dir, () => [], () => local, mock);
    const before = publisher.refresh();
    await store.edit(async (c, save) => save({ ...c!, shares: [], selection: 2 }));
    const after = publisher.refresh();
    release(ok());
    await Promise.all([before, after]);
    expect(mock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(mock.mock.calls[1][1]?.body as string)).toMatchObject({ selection: 2, runs: [] });
    for (let i=0; i<20; i++) await publisher.refresh();
    expect(publisher.status().recent).toHaveLength(16);
    expect(JSON.stringify(publisher.status())).not.toContain(alias);
    publisher.stop();
  });

  it("keeps last Den data on local ledger failure and refuses an untrusted success body", async () => {
    const dir = home();
    await set(dir);
    const calls = vi.fn<typeof fetch>(async () => Response.json({v:1, ok:true, command:"PRIVATE"}));
    let broken = true;
    const publisher = new DenPublisher(dir, () => [], () => {
      if (broken) throw new Error("PRIVATE");
      return local;
    }, calls);
    await publisher.refresh();
    expect(publisher.status().result).toBe("invalid-local");
    expect(calls).not.toHaveBeenCalled();
    broken = false;
    await publisher.refresh();
    expect(publisher.status().result).toBe("rejected");
    expect(JSON.stringify(publisher.status())).not.toContain("PRIVATE");
    publisher.stop();
  });

  it("a real ACP turn stays local until selected, with no prompt or IDs in the projection", async () => {
    const dir = home();
    const calls = vi.fn<typeof fetch>(async () => ok());
    bridge = await startTestBridge({ home: dir, keepHome: true, fetchImpl: calls });
    client = await TestClient.connect(bridge.url, bridge.tokenFor("phone"));
    const session = await newFakeSession(client, dir);
    const promptId = randomUUID();
    await client.request("session/prompt", promptText(session.sessionId, "echo PRIVATE", { clientPromptId: promptId }));
    const { manager, den } = bridge.bridge;
    const [run] = manager.listRuns({ all: true }).runs;
    expect(run.state).toBe("completed");
    expect(calls).not.toHaveBeenCalled();
    await set(dir, { ...connection(), shares: [{ runId: run.runId, alias }] });
    await den.refresh();
    const payload = JSON.parse(calls.mock.calls[0][1]?.body as string);
    expect(payload.runs[0]).toMatchObject({ id: alias, state: "completed" });
    for (const secret of [run.runId, session.sessionId, "PRIVATE", run.ownerRuntimeId, promptId]) {
      expect(JSON.stringify(payload)).not.toContain(secret);
    }
    expect(bridge.bridge.devices.list()).toHaveLength(1);
  });
});
