import fs from "node:fs";
import http from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { AcpServer } from "@agentclientprotocol/sdk/experimental/server";
import * as acp from "@agentclientprotocol/sdk";
import { logger } from "../util/log.js";
import { VERSION } from "../version.js";
import type { DeviceStore } from "./auth.js";
import { mimeFor, type PathGuard } from "./ext.js";
import { FrontendConnection, type FrontendDeps } from "./frontend.js";
import { enableGzipFrames } from "./compression.js";
import type { SessionStore } from "../session/store.js";
import { receiveUpload, UploadError, UploadTooLargeError, type UploadStore } from "./uploads.js";
import { findWebRoot, serveWeb } from "./web.js";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { attachmentHeader, DownloadError, sendArchive } from "./downloads.js";
import type { DesktopManager } from "../remote-desktop/manager.js";
import { handleExternalMcp } from "../mcp/external.js";
import { createExternalMcpMethods } from "../mcp/external-tools.js";
import type { Subbridges } from "../subbridge/network.js";
import { MAX_BOX, RPC_PATH } from "../subbridge/transport.js";
import { AdminError, manage, type Advertise } from "../subbridge/admin.js";
import { DeviceTls } from "./device-tls.js";
import { bridgeInbox } from "../subbridge/inbox.js";
import { MAX_AUDIO_BYTES } from "../companion/audio.js";

const log = logger("http");
const HEARTBEAT_MS = 20_000;
const MAX_PAIR_BODY = 4096;

export interface HttpDeps extends FrontendDeps {
  subbridges?: Subbridges;
  advertise?: Advertise;
  devices: DeviceStore;
  store: SessionStore;
  uploads: UploadStore;
  hostName: string;
  webRoot?: string;
  desktop?: DesktopManager;
}

function bearer(req: http.IncomingMessage, url: URL): string | undefined {
  const h = req.headers.authorization;
  if (h?.startsWith("Bearer ")) return h.slice(7).trim();
  return url.searchParams.get("token") ?? undefined;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(data), "Cache-Control": "no-store" });
  res.end(data);
}

function readBody(req: http.IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendFile(res: http.ServerResponse, file: string, mimeType: string): void {
  const st = fs.statSync(file);
  res.writeHead(200, { "Content-Type": mimeType, "Content-Length": st.size, "Cache-Control": "private, max-age=31536000, immutable" });
  fs.createReadStream(file).pipe(res);
}

/**
 * HTTP server: REST helpers + the `/acp` WebSocket endpoint. Each upgrade gets its own
 * ACP AgentApp bound to the authenticated device.
 */
export interface HttpHandlers {
  onRequest: http.RequestListener;
  onUpgrade: (req: http.IncomingMessage, socket: Duplex, head: Buffer) => void;
  close: () => Promise<void>;
}

export function createHttpHandlers(deps: HttpDeps): HttpHandlers {
  const webRoot = deps.webRoot ?? findWebRoot();
  const mcp = createExternalMcpMethods(deps);
  const acpServer = new AcpServer({
    // Every connection supplies its own agent in prepareWebSocketUpgrade(); this is never used.
    createAgent: () => acp.agent({ name: "codeaw-unbound" }),
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024,
    perMessageDeflate: {
      serverNoContextTakeover: true, clientNoContextTakeover: true,
      concurrencyLimit: 4, threshold: 1024,
      zlibDeflateOptions: { level: 3, memLevel: 7 },
    },
  });
  const sockets = new Map<WebSocket, string>();
  // Revocation may arrive from the CLI, a local device or a peer heartbeat.
  // Drop existing authenticated connections too, including active PTY streams.
  const checkDevices = setInterval(() => {
    if (!sockets.size && !deps.terminals.hasTermuxTabs) return;
    const allowed = new Set(deps.devices.list().map(d => d.id));
    for (const [ws, id] of sockets) if (!allowed.has(id)) ws.terminate();
    if (deps.terminals.hasTermuxTabs) deps.terminals.closeRevoked(allowed);
  }, 2000);
  checkDevices.unref();

  const onRequest: http.RequestListener = async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (tls && url.pathname === "/api/device/tls") return tls.handle(req, res);
      if (deps.subbridges && url.pathname === RPC_PATH && req.method === "POST") {
        // Peer authentication lives in the encrypted box, never a device token.
        try {
          const reply = await deps.subbridges.receive(JSON.parse(await readBody(req, MAX_BOX)));
          return sendJson(res, 200, reply);
        } catch { return sendJson(res, 401, { error: "Unauthorized" }); }
      }
      if (deps.subbridges && deps.advertise && /^\/api\/subbridges(\/|$)/.test(url.pathname)) {
        const token = req.headers.authorization?.startsWith("Bearer ") ? bearer(req, url) : undefined;
        const device = deps.devices.authenticate(token);
        if (!token || !device) return sendJson(res, 401, { error: "Unauthorized" });
        if (req.method === "GET" && url.pathname === "/api/subbridges/inbox") {
          return sendJson(res, 200, bridgeInbox(deps, device.id, deps.subbridges.bridgeId));
        }
        if (req.method === "GET" && url.pathname === "/api/subbridges/policies") {
          if (device.issuer) return sendJson(res, 403, { error: "Local pairing required" });
          return sendJson(res, 200, deps.manager.delegationPolicies());
        }
        if (req.method === "GET" && url.pathname === "/api/subbridges") {
          return sendJson(res, 200, deps.subbridges.management(device));
        }
        if (req.method !== "POST") return sendJson(res, 405, { error: "POST required" });
        const address = req.socket.localAddress?.replace(/^::ffff:/, "");
        if (address && !["127.0.0.1", "::1"].includes(address) && !("encrypted" in req.socket && req.socket.encrypted)) {
          return sendJson(res, 403, { error: "Use authenticated Bridge TLS or a local HTTPS proxy" });
        }
        try {
          const input = JSON.parse(await readBody(req, 64 * 1024));
          if (!deps.devices.authenticate(token)) return sendJson(res, 401, { error: "Unauthorized" });
          if (url.pathname.startsWith("/api/subbridges/policies/")) {
            if (device.issuer) return sendJson(res, 403, { error: "Local pairing required" });
            if (url.pathname === "/api/subbridges/policies/grant") {
              return sendJson(res, 200, await deps.manager.grantDelegation(input, device.id));
            }
            if (url.pathname === "/api/subbridges/policies/revoke") {
              return sendJson(res, 200, await deps.manager.revokeDelegation(input?.id, device.id));
            }
          }
          return sendJson(res, 200, await manage(deps.subbridges, deps.devices, deps.advertise, device, token,
            url.pathname.slice("/api/subbridges/".length), input));
        } catch (err) {
          // In particular never log validation errors, request bodies or SSH diagnostics.
          if (err instanceof AdminError) return sendJson(res, err.status, { error: err.message });
          return sendJson(res, 400, { error: "Invalid Subbridge request or trust record" });
        }
      }
      if (url.pathname === "/mcp") {
        const device = deps.devices.authenticate(req.headers.authorization?.startsWith("Bearer ") ? bearer(req, url) : undefined);
        return await handleExternalMcp(req, res, device && mcp(device));
      }
      if (await deps.desktop?.onRequest(req, res, url)) return;
      if (serveWeb(req, res, url.pathname, webRoot)) return;
      if (["GET", "HEAD"].includes(req.method ?? "") && !/^\/(api|acp|mcp)(\/|$)/.test(url.pathname)) {
        return sendJson(res, 404, { error: "Web app not found. Run npm run build:web in bridge, or install a release with its web folder." });
      }
      if (req.method === "GET" && url.pathname === "/api/health") {
        return sendJson(res, 200, { ok: true, name: "codeaw-bridge", version: VERSION, host: deps.hostName });
      }
      if (req.method === "POST" && url.pathname === "/api/pair") {
        let body: any;
        try {
          body = JSON.parse(await readBody(req, MAX_PAIR_BODY));
        } catch {
          return sendJson(res, 400, { error: "Invalid JSON body" });
        }
        const result = deps.devices.pair(String(body?.code ?? ""), String(body?.deviceName ?? "device"));
        if ("error" in result) return sendJson(res, result.status, { error: result.error });
        log.info(`paired new device "${result.device.name}" (${result.device.id})`);
        return sendJson(res, 200, {
          deviceId: result.device.id,
          token: result.token,
          bridge: { name: deps.hostName, version: VERSION, bridgeId: deps.subbridges?.bridgeId },
        });
      }
      const device = deps.devices.authenticate(bearer(req, url));
      if (!device) return sendJson(res, 401, { error: "Unauthorized" });

      if (req.method === "GET" && url.pathname === "/api/device") {
        return sendJson(res, 200, { deviceId: device.id });
      }

      const blob = url.pathname.match(/^\/api\/blobs\/([0-9a-f]{64})$/);
      if (req.method === "GET" && blob) {
        const found = deps.store.blob(blob[1]);
        if (!found) return sendJson(res, 404, { error: "Not found" });
        return sendFile(res, found.file, found.mimeType);
      }
      if (req.method === "POST" && url.pathname === "/api/companion/transcribe") {
        if (!deps.companion) return sendJson(res, 404, { error: "Companion unavailable" });
        const chunks: Buffer[] = [];
        let size = 0;
        try {
          await new Promise<void>((resolve, reject) => {
            req.on("data", (chunk: Buffer) => {
              size += chunk.length;
              if (size > MAX_AUDIO_BYTES) { req.destroy(); reject(new Error("音訊檔案超過 25 MiB 上限")); return; }
              chunks.push(chunk);
            });
            req.on("end", () => resolve());
            req.on("error", reject);
          });
          const result = await deps.companion.transcribe(
            Buffer.concat(chunks),
            url.searchParams.get("filename") ?? "voice.m4a",
            req.headers["content-type"],
            url.searchParams.get("language") ?? undefined,
          );
          return sendJson(res, 200, result);
        } catch (err) {
          return sendJson(res, 400, { error: (err as Error).message || "語音轉錄失敗" });
        }
      }
      const pet = url.pathname.match(/^\/api\/companion\/pet\/([A-Za-z0-9._-]{1,100})\/sprite$/);
      if (req.method === "GET" && pet) {
        const file = deps.companion?.petFile(pet[1]);
        if (!file) return sendJson(res, 404, { error: "Not found" });
        res.writeHead(200, { "Content-Type": file.toLowerCase().endsWith(".png") ? "image/png" : "image/webp", "Content-Length": fs.statSync(file).size,
          "Cache-Control": "private, max-age=600", "X-Content-Type-Options": "nosniff" });
        await pipeline(fs.createReadStream(file), res);
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/fs/raw") {
        let file: string;
        try {
          file = deps.guard.resolveReadable(url.searchParams.get("path"));
        } catch (err) {
          return sendJson(res, 403, { error: (err as Error).message });
        }
        if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return sendJson(res, 404, { error: "Not found" });
        if (url.searchParams.get("download") === "1") {
          const source = fs.createReadStream(file);
          res.writeHead(200, { "Content-Type": mimeFor(file) ?? "application/octet-stream", "Content-Length": fs.statSync(file).size,
            ...(url.searchParams.get("inline") === "1" ? {} : { "Content-Disposition": attachmentHeader(path.basename(file)) }),
            "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
          await pipeline(source, res);
          return;
        }
        return sendFile(res, file, mimeFor(file) ?? "application/octet-stream");
      }
      if (req.method === "POST" && url.pathname === "/api/fs/archive") {
        let body: unknown;
        try { body = JSON.parse(await readBody(req, 64 * 1024)); }
        catch { return sendJson(res, 400, { error: "Invalid or oversized archive request" }); }
        try { await sendArchive(res, deps.guard, body, url.searchParams.get("inline") === "1"); }
        catch (error) {
          if (error instanceof DownloadError && !res.headersSent) return sendJson(res, error.status, { error: error.message });
          if (!res.destroyed) throw error;
        }
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/uploads") {
        if (url.searchParams.has("sessionId")) {
          try {
            const cwd = deps.guard.directory(deps.manager.uploadCwd(url.searchParams.get("sessionId")));
            return sendJson(res, 201, await receiveUpload(req, cwd, url.searchParams.get("name")));
          } catch (error) {
            req.resume();
            if (error instanceof UploadError) return sendJson(res, error.status, { error: error.message });
            if (error instanceof acp.RequestError) return sendJson(res, 400, { error: error.message });
            throw error;
          }
        }
        const tooLarge = () => {
          sendJson(res, 413, { error: new UploadTooLargeError(deps.uploads.limit).message });
          req.resume();
        };
        if (Number(req.headers["content-length"]) > deps.uploads.limit) return tooLarge();
        req.setTimeout(120_000, () => req.destroy(new UploadError(408, "Upload stalled for two minutes")));
        try {
          const file = await deps.uploads.save(url.searchParams.get("name"), req.headers["content-type"], req);
          log.info(`${device.name} uploaded ${file.name} (${file.size} bytes)`);
          return sendJson(res, 200, file);
        } catch (err) {
          req.resume();
          if (err instanceof UploadTooLargeError) return tooLarge();
          throw err;
        } finally {
          req.setTimeout(0);
        }
      }
      return sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      log.error(`${req.method} ${url.pathname} failed`, err);
      if (!res.headersSent) sendJson(res, 500, { error: "Internal error" });
      else res.destroy();
    }
  };

  const onUpgrade = (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (deps.desktop?.onUpgrade(req, socket, head, url)) return;
    if (url.pathname !== "/acp") {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }
    const device = deps.devices.authenticate(bearer(req, url));
    if (!device) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    const frontend = new FrontendConnection(device.name, deps, device.id, !device.issuer);
    const upgrade = acpServer.prepareWebSocketUpgrade({ agent: frontend.app });
    const onHeaders = (headers: string[], request: http.IncomingMessage) => {
      if (request === req) headers.push(`Acp-Connection-Id: ${upgrade.connectionId}`);
    };
    wss.on("headers", onHeaders);
    const failed = () => {
      wss.off("headers", onHeaders);
      upgrade.reject();
    };
    socket.once("error", failed);
    try {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.off("headers", onHeaders);
        socket.off("error", failed);
        sockets.set(ws, device.id);
        if (url.searchParams.get("codeawCompression") === "gzip") enableGzipFrames(ws);
        heartbeat(ws);
        ws.once("close", () => {
          sockets.delete(ws);
          frontend.dispose();
        });
        upgrade.accept(ws as never);
        log.info(`${device.name} connected`);
      });
    } catch (err) {
      failed();
      socket.destroy(err as Error);
    }
  };

  const tls = deps.subbridges && new DeviceTls(deps.devices, () => deps.subbridges!.bridgeId, onRequest, onUpgrade);
  const close = async () => {
    clearInterval(checkDevices);
    for (const ws of sockets.keys()) ws.terminate();
    await tls?.close();
    await acpServer.close();
  };
  return { onRequest, onUpgrade, close };
}

function heartbeat(ws: WebSocket): void {
  let missed = 0;
  ws.on("pong", () => {
    missed = 0;
  });
  const timer = setInterval(() => {
    if (missed >= 2) {
      ws.terminate();
      return;
    }
    missed++;
    try {
      ws.ping();
    } catch {
      ws.terminate();
    }
  }, HEARTBEAT_MS);
  timer.unref();
  ws.once("close", () => clearInterval(timer));
}
