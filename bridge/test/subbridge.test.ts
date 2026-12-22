import { afterEach, expect, it, vi } from "vitest";
import { startTestBridge, TestClient, type TestBridge } from "./helpers.js";
import { api, credentials, link, terminalSmoke } from "./subbridge-fixture.js";
import { endpoint } from "../src/subbridge/identity.js";
import { RPC_PATH, send } from "../src/subbridge/transport.js";
import { randomUUID } from "node:crypto";
import type { Subbridges } from "../src/subbridge/network.js";

const nodes: TestBridge[] = [];
async function statusOf(instance: TestBridge, token: string) {
  return (await api(instance, token)).json() as Promise<ReturnType<Subbridges["management"]>>;
}
async function node(restart?: TestBridge) {
  const instance = await startTestBridge(restart && { home: restart.home, port: restart.bridge.port() });
  nodes.unshift(instance);
  return instance;
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const instance of nodes.splice(0)) await instance.stop();
});

it("keeps independent device-owned terminals alive without Main", terminalSmoke, 40_000);

it("pairs once, scopes direct credentials per target and refuses re-delegating a device", async () => {
  const a = await node(), b = await node(), c = await node();
  await link(a, b);
  await link(a, c);
  const pairing = await fetch(a.http + "/api/pair", {
    method: "POST", body: JSON.stringify({ code: a.bridge.devices.createPairingCode(), deviceName: "phone" }),
  });
  const { token, bridge } = await pairing.json() as { token: string; bridge: { bridgeId: string } };
  expect(bridge.bridgeId).toBe(a.bridge.subbridges.bridgeId);
  const status = await statusOf(a, token);
  expect(status.canManage).toBe(true);
  expect(status.peers).toHaveLength(2);
  for (const peer of status.peers) {
    expect(peer).toMatchObject({ online: true, agents: [{ id: "fake" }], activeSessions: 0, versions: [1] });
    expect(peer.ramTotalBytes).toBeGreaterThan(0);
    expect(peer.version).toBeTruthy();
    expect(peer).not.toHaveProperty("publicKey");
  }
  expect(JSON.stringify(status).includes("tokenHash")).toBe(false);
  const first = credentials(token, b.bridge.subbridges.bridgeId);
  const second = credentials(token, c.bridge.subbridges.bridgeId);
  const grant = async (body: object) => (await api(a, token, "/grant", body)).json() as Promise<{ deviceId: string }>;
  const one = await grant(first.body), two = await grant(second.body);
  expect(one.deviceId).toMatch(/^dg_/);
  expect(one.deviceId).not.toEqual(two.deviceId);
  expect(await grant(first.body)).toEqual(one);
  expect((await api(a, token, "/grant", { ...first.body, tokenHash: second.body.tokenHash })).status).toBe(403);
  expect((await api(c, first.scoped)).status).toBe(401);
  expect((await api(a, first.scoped)).status).toBe(401);
  expect((await api(b, token)).status).toBe(401);
  expect((await api(c, second.scoped)).status).toBe(200);
  expect((await statusOf(b, first.scoped)).canManage).toBe(false);
  for (const action of ["grant", "ssh", "forget", "revoke"]) {
    expect((await api(b, first.scoped, `/${action}`, first.body)).status).toBe(403);
  }
  const direct = b.tokenFor("local");
  expect((await api(b, direct, "/revoke", one)).status).toBe(200);
  expect((await api(b, first.scoped)).status).toBe(401);
  expect((await api(a, token, "/grant", first.body)).status).toBe(403);
  expect((await api(c, second.scoped)).status).toBe(200);
  const forgotten = await api(a, token, "/forget", { bridgeId: c.bridge.subbridges.bridgeId });
  expect(await forgotten.json()).toMatchObject({ confirmed: true });
  expect((await api(c, second.scoped)).status).toBe(401);
});

it("keeps working during a partition, then reconciles issuer revocation and drops a live socket", async () => {
  const main = await node(), worker = await node();
  await link(main, worker);
  const id = main.bridge.subbridges.bridgeId;
  const token = main.tokenFor("phone");
  const origin = main.bridge.devices.authenticate(token)!.id;
  const { scoped, body } = credentials(token, worker.bridge.subbridges.bridgeId);
  expect((await api(main, token, "/grant", body)).status).toBe(200);
  const other = worker.tokenFor("other");
  await main.bridge.stop();
  await worker.bridge.subbridges.refresh();
  expect((await statusOf(worker, other)).peers[0].online).toBe(false);
  expect(main.bridge.devices.revoke("phone")).toBe(true);
  const client = await TestClient.connect(worker.url, scoped);
  try {
    const restored = await node(main);
    expect(restored.bridge.subbridges.bridgeId).toBe(id);
    await restored.bridge.subbridges.refresh();
    await worker.bridge.subbridges.refresh();
    expect((await api(worker, scoped)).status).toBe(401);
    const delayed = await send(restored.bridge.subbridges, restored.bridge.subbridges.find(body.bridgeId)!,
      { op: "grant", version: 1, deviceId: origin, name: "phone", tokenHash: body.tokenHash }, 3000, new AbortController().signal);
    expect(delayed).toEqual({});
    expect((await api(worker, scoped)).status).toBe(401);
    expect((await api(worker, other)).status).toBe(200);
    await client.waitFor(() => worker.bridge.manager.clientCount === 0);
    expect((await statusOf(worker, other)).peers[0].online).toBe(true);
  } finally { client.close(); }
});

it("acknowledges a lost unlink reply without reviving trust; stale unlink cannot tear down re-enrollment", async () => {
  const a = await node(), b = await node();
  const left = a.bridge.subbridges, right = b.bridge.subbridges;
  const pair = () => {
    const epoch = randomUUID();
    left.link(right.descriptor(b.url), ["devices"], undefined, epoch);
    right.link(left.descriptor(a.url), ["devices"], undefined, epoch);
  };
  pair();
  const stale = left.find(right.bridgeId)!;
  // Deliver exactly one authenticated packet before simulating loss. A stale
  // pooled socket from another restarted fixture would instead test a lost
  // *request*, not a lost acknowledgement.
  const drop = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (_url, init) => {
    await right.receive(JSON.parse(String(init?.body)));
    throw new Error("Lost reply");
  });
  expect(await left.forget(right.bridgeId)).toBe(false);
  drop.mockRestore();
  expect(right.find(left.bridgeId)).toBeUndefined();
  expect(left.pending()).toHaveLength(1);
  await expect(send(left, stale, { op: "hello" }, 3000, new AbortController().signal)).rejects.toThrow();
  await expect.poll(async () => { await left.refresh(); return left.pending().length; }, { timeout: 8000 }).toBe(0);
  pair();
  await expect(send(left, stale, { op: "unlink", version: 1 }, 3000, new AbortController().signal)).rejects.toThrow();
  expect(await left.probe(right.bridgeId)).toBe(true);
  left.retire(right.bridgeId);
  left.confirm(stale);
  expect(left.pending()).toHaveLength(1);
});

it("never issues a new credential through a partition; retries after connectivity returns", async () => {
  const a = await node(), b = await node();
  await link(a, b);
  const left = a.bridge.subbridges;
  await b.bridge.stop();
  await left.refresh();
  const token = a.tokenFor("new-phone");
  const { body, scoped } = credentials(token, b.bridge.subbridges.bridgeId);
  expect((await api(a, token, "/grant", body)).status).toBe(503);
  const restored = await node(b);
  expect((await api(restored, scoped)).status).toBe(401);
  await left.refresh();
  expect((await api(a, token, "/grant", body)).status).toBe(200);
  expect((await api(restored, scoped)).status).toBe(200);
});

it("withdraws trust immediately and finishes an offline unlink when the remote returns", async () => {
  const a = await node(), b = await node();
  await link(a, b);
  const left = a.bridge.subbridges, right = b.bridge.subbridges;
  const token = a.tokenFor("phone");
  const { scoped, body } = credentials(token, right.bridgeId);
  expect((await api(a, token, "/grant", body)).status).toBe(200);
  await b.bridge.stop();
  expect(await left.forget(right.bridgeId)).toBe(false);
  expect(left.links()).toHaveLength(0);
  expect(left.pending()).toHaveLength(1);
  const again = await node(b);
  await left.refresh();
  expect(left.pending()).toHaveLength(0);
  expect(again.bridge.subbridges.links()).toHaveLength(0);
  expect((await api(again, scoped)).status).toBe(401);
});

it("rejects untrusted senders, altered boxes, replays (including after restart), and unscoped operations", async () => {
  const a = await node(), b = await node();
  const left = a.bridge.subbridges, right = b.bridge.subbridges;
  left.link(right.descriptor(b.url), ["devices"]);
  await left.refresh();
  expect(left.management(a.bridge.devices.addDeviceWithToken("test", "test")).peers[0].online).toBe(false);
  right.link(left.descriptor(a.url), []);
  const capture = vi.spyOn(globalThis, "fetch");
  await left.refresh();
  const raw = String(capture.mock.calls.find(call => String(call[0]) === b.http + RPC_PATH)?.[1]?.body);
  capture.mockRestore();
  expect(raw.includes("members")).toBe(false);
  const box = JSON.parse(raw);
  const post = (text: string) => fetch(b.http + RPC_PATH, { method: "POST", body: text });
  expect((await post(raw)).status).toBe(401);
  expect((await post(JSON.stringify({ ...box, nonce: "00".repeat(24) }))).status).toBe(401);
  expect((await post("{}")).status).toBe(401);
  const token = a.tokenFor("device");
  expect((await api(a, token, "/grant", credentials(token, right.bridgeId).body)).status).toBe(503);
  await expect(left.call(right.bridgeId, {})).rejects.toThrow("scope");
  await b.bridge.stop();
  // Let the HTTP pool observe the old server's connection shutdown.
  await new Promise(resolve => setTimeout(resolve, 100));
  await node(b);
  expect((await post(raw)).status).toBe(401);
  expect((await fetch(a.http + "/api/subbridges")).status).toBe(401);
  expect((await api(a, token, "/ssh", { action: "start", host: "127.0.0.1", username: "fixture" })).status).toBe(502);
});

it("rejects cleartext public URLs and credential-bearing or path-confused endpoints", () => {
  for (const url of ["http://example.com", "http://100.64.example.org", "ws://192.168.1.34", "https://u:p@host/", "wss://host/file", "https://host/?token=x"]) {
    expect(() => endpoint(url)).toThrow();
  }
  expect(endpoint("http://100.80.1.2:7860")).toBe("ws://100.80.1.2:7860/acp");
  expect(endpoint("https://bridge.example")).toBe("wss://bridge.example/acp");
});
