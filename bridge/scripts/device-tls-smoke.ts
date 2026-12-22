import crypto from "node:crypto";
import tls from "node:tls";
import { startTestBridge } from "../test/helpers.js";

// Use the same standalone Bun build as the Bridge; do not use any external
// certificate authority or send credentials to a socket before checking its pin.
const instance = await startTestBridge();
try {
  const token = crypto.randomBytes(32).toString("hex");
  const { id } = instance.bridge.devices.addDeviceWithToken("smoke", token);
  const key = crypto.createHash("sha256").update(token).digest();
  const mac = (value: string) => crypto.createHmac("sha256", key).update(value).digest("hex");
  const nonce = crypto.randomBytes(32).toString("hex");
  const request = (proof: string) => fetch(`${instance.http}/api/device/tls`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
    headers: { "x-codeaw-id": id, "x-codeaw-nonce": nonce, "x-codeaw-proof": proof },
  });
  if ((await request("0".repeat(64))).status !== 401) throw new Error("Unexpected status for invalid proof");
  const result = await request(mac(`codeaw.tls.v1:client:${id}:${nonce}`));
  if (result.status !== 200) throw new Error(`TLS bootstrap returned ${result.status}`);
  const payload = await result.json() as { bridgeId: string; port: number; pin: string; mac: string };
  const { bridgeId, port, pin } = payload;
  if (bridgeId !== instance.bridge.subbridges.bridgeId ||
      payload.mac !== mac(`codeaw.tls.v1:server:${id}:${nonce}:${bridgeId}:${port}:${pin}`)) {
    throw new Error("Invalid server proof");
  }
  await new Promise<void>((resolve, reject) => {
    // Self-signed certificate: verify the authenticated pin instead of a CA.
    const socket = tls.connect({ host: "127.0.0.1", port, rejectUnauthorized: false, minVersion: "TLSv1.2" });
    const fail = (reason: string) => { socket.destroy(); reject(new Error(reason)); };
    socket.once("secureConnect", () => {
      const raw = socket.getPeerCertificate()?.raw;
      if (!raw || crypto.createHash("sha256").update(raw).digest("hex") !== pin) return fail("TLS peer pin mismatch");
      socket.write(`GET /api/device HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`);
    });
    socket.setTimeout(5000, () => fail("Timed out waiting for HTTPS response"));
    socket.on("error", () => fail("TLS socket error"));
    let response = "";
    socket.on("data", chunk => { response += chunk; });
    socket.on("end", () => {
      if (!response.startsWith("HTTP/1.1 200 ") || !response.includes(JSON.stringify({ deviceId: id }))) {
        return fail("Unexpected HTTPS device response");
      }
      resolve();
    });
  });
  console.log("Device TLS smoke passed: invalid proof denied, authenticated pin matched, HTTPS /api/device succeeded.");
} finally {
  await instance.stop();
}
