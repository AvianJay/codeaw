import crypto from "node:crypto";
import type http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import type { DeviceStore } from "./auth.js";

const digest = (key: string, data: string) => crypto.createHmac("sha256", Buffer.from(key, "hex")).update(data).digest();

// Never send a device token to an HTTP origin to learn whether it is trustworthy.
// A nonce-bound, device-authenticated challenge obtains the server cert pin.
// Even a proxy relaying both messages cannot terminate the ensuing TLS session.
export class DeviceTls {
  private readonly listeners = new Map<string, Promise<{ server: https.Server; port: number; pin: string }>>();
  private stopped = false;

  constructor(private readonly devices: DeviceStore, private readonly id: () => string,
    private readonly request: http.RequestListener,
    private readonly upgrade: (req: http.IncomingMessage, socket: Duplex, head: Buffer) => void) {}

  private async listen(host: string) {
    const { generate } = await import("selfsigned");
    const pem = await generate([{ name: "commonName", value: "codeaw.invalid" }], {
      keyType: "ec", curve: "P-256", algorithm: "sha256",
      extensions: [{ name: "basicConstraints", cA: false }, { name: "keyUsage", digitalSignature: true }],
    });
    const pin = crypto.createHash("sha256").update(new crypto.X509Certificate(pem.cert).raw).digest("hex");
    if (this.stopped) throw new Error("Stopping");
    const server = https.createServer({ cert: pem.cert, key: pem.private, minVersion: "TLSv1.2" }, (req, res) => {
      if (!req.headers.authorization && !(req.method === "POST" && req.url === "/api/pair")) {
        res.writeHead(401); res.end(); return;
      }
      this.request(req, res);
    });
    server.on("upgrade", this.upgrade);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, host, () => resolve());
    });
    return { server, pin, port: (server.address() as AddressInfo).port };
  }

  async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    try {
      const { "x-codeaw-id": id, "x-codeaw-nonce": nonce, "x-codeaw-proof": proof } = req.headers;
      const host = req.socket.localAddress;
      if (this.stopped || !host || req.method !== "POST" || typeof id !== "string" || id.length > 128 ||
          typeof nonce !== "string" || !/^[a-f0-9]{64}$/.test(nonce) ||
          typeof proof !== "string" || !/^[a-f0-9]{64}$/.test(proof)) throw new Error();
      const key = this.devices.transportKeys(id).find(secret => crypto.timingSafeEqual(
        digest(secret, `codeaw.tls.v1:client:${id}:${nonce}`), Buffer.from(proof, "hex")));
      if (!key) throw new Error();
      const bridgeId = this.id();
      if (req.headers["x-codeaw-transport"] === "origin") {
        const mac = digest(key, `codeaw.tls.v1:origin:${id}:${nonce}:${bridgeId}`).toString("hex");
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ bridgeId, mac }));
        return;
      }
      if (!this.listeners.has(host)) {
        this.listeners.set(host, this.listen(host).catch(error => { this.listeners.delete(host); throw error; }));
      }
      const { pin, port } = await this.listeners.get(host)!;
      const mac = digest(key, `codeaw.tls.v1:server:${id}:${nonce}:${bridgeId}:${port}:${pin}`).toString("hex");
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ bridgeId, port, pin, mac }));
    } catch {
      res.writeHead(401, { "Cache-Control": "no-store" });
      res.end();
    }
  }

  async close() {
    this.stopped = true;
    await Promise.allSettled([...this.listeners.values()].map(async entry => {
      const { server } = await entry;
      server.closeAllConnections?.();
      server.close();
    }));
  }
}
