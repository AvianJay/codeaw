import crypto from "node:crypto";
import { expect, it } from "vitest";
import { startTestBridge } from "./helpers.js";

it("authenticates before returning a TLS route, isolates devices and retires pairing proofs", async () => {
  const a = await startTestBridge(), b = await startTestBridge();
  try {
    const secret = crypto.randomBytes(32).toString("hex");
    const code = a.bridge.devices.createPairingCode(Date.now(), secret);
    const nonce = crypto.randomBytes(32).toString("hex");
    const mac = (key: string, data: string) => crypto.createHmac("sha256", crypto.createHash("sha256").update(key).digest())
      .update(`codeaw.tls.v1:${data}`).digest("hex");
    const route = (url: string, id: string, key: string, origin = false) =>
      fetch(url + "/api/device/tls", { method: "POST", redirect: "error", headers: {
        "X-Codeaw-Id": id, "X-Codeaw-Nonce": nonce, "X-Codeaw-Proof": mac(key, `client:${id}:${nonce}`),
        ...(origin && { "X-Codeaw-Transport": "origin" }),
      } });
    expect((await route(a.http, "pair", code)).status).toBe(401);
    expect((await route(b.http, "pair", secret)).status).toBe(401);
    const challenge = await route(a.http, "pair", secret);
    expect(challenge.status).toBe(200);
    const { bridgeId, pin, port, mac: proof } = await challenge.json() as {
      bridgeId: string; pin: string; port: number; mac: string;
    };
    expect(bridgeId).toBe(a.bridge.subbridges.bridgeId);
    expect(pin).toMatch(/^[a-f0-9]{64}$/);
    expect(proof === mac(secret, `server:pair:${nonce}:${bridgeId}:${port}:${pin}`)).toBe(true);
    const paired = a.bridge.devices.pair(code, "native");
    if ("error" in paired) throw new Error("Fixture registration failed");
    expect((await route(a.http, "pair", secret)).status).toBe(401);
    const { device: { id }, token } = paired;
    expect((await route(a.http, id, secret)).status).toBe(401);
    expect((await route(b.http, id, token)).status).toBe(401);
    const proxy = await route(a.http, id, token, true);
    const body = await proxy.json() as { mac: string };
    expect(body.mac === mac(token, `origin:${id}:${nonce}:${bridgeId}`)).toBe(true);
    a.bridge.devices.revokeId(id);
    expect((await route(a.http, id, token)).status).toBe(401);
  } finally {
    await a.stop();
    await b.stop();
  }
});
