import crypto from "node:crypto";
import { z } from "zod";
import type { Device, DeviceStore } from "../server/auth.js";
import { advertisedUrl, bridgeId, descriptor, endpoint, scopes } from "./identity.js";
import type { Subbridges } from "./network.js";

export type Advertise = () => { port: number; url?: string };
const peer = z.object({ bridgeId });
const sshOptions = z.object({
  action: z.string(), host: z.string(), port: z.int().default(22), username: z.string(),
  fingerprint: z.string().optional(), bridgeId: bridgeId.optional(),
  bridgeUrl: z.string().max(512).optional(), scopes: scopes.optional(),
});

export class AdminError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function ssh(net: Subbridges, advertise: Advertise, input: unknown, stillAuthorized: () => boolean) {
  const options = sshOptions.parse(input);
  const { action, host, port, username, fingerprint, bridgeId } = options;
  const installing = action === "install" || action === "upgrade";
  const profile = net.links().find(link =>
    link.ssh?.host === host && link.ssh.port === port && link.ssh.username === username);
  const old = bridgeId ? net.find(bridgeId) : profile;
  if (bridgeId && ((profile && profile.bridgeId !== bridgeId) || (old?.ssh && !profile))) {
    throw new AdminError(409, "SSH account does not match the saved Bridge");
  }
  if (action !== "fingerprint" && old?.ssh && old.ssh.fingerprint !== fingerprint) {
    throw new AdminError(409, "Host key changed. Verify the new key and unlink the old host first.");
  }
  if (action === "remove" && !bridgeId) throw new AdminError(400, "Target Bridge ID required");
  const permissions = options.scopes ?? old?.scopes ?? [];
  let enrollment;
  if (installing || action === "remove") {
    const local = advertise();
    let localUrl, url;
    try {
      localUrl = action === "remove" ? `http://127.0.0.1:${local.port}` : advertisedUrl(local.port, local.url);
      url = options.bridgeUrl ? endpoint(options.bridgeUrl) : old?.urls[0];
    } catch { throw new AdminError(400, "Configure Tailscale or a reachable subbridgeUrl (HTTPS) on the management Bridge and verify the target URL."); }
    const sameScopes = old && permissions.length === old.scopes.length && old.scopes.every(s => permissions.includes(s));
    enrollment = { peer: net.descriptor(localUrl), expected: bridgeId ?? old?.bridgeId, scopes: permissions, url,
      generation: sameScopes && old.generation ? old.generation : crypto.randomUUID() };
  }
  const { runSsh } = await import("./ssh.js");
  let result;
  try { result = await runSsh(input, enrollment); }
  catch (err) { throw new AdminError(502, (err as Error).message); }
  const response = { output: result.output, fingerprint: result.fingerprint };
  if (installing) {
    const remote = descriptor.extend({ generation: z.uuid() }).parse(result.enrollment);
    if (!stillAuthorized() || JSON.stringify(net.find(remote.bridgeId)) !== JSON.stringify(old)) {
      throw new AdminError(409, "Pairing or trust changed. Verify both nodes before retrying enrollment.");
    }
    if (enrollment?.generation !== remote.generation || (enrollment?.expected && enrollment.expected !== remote.bridgeId) ||
        (enrollment?.url && remote.urls[0] !== enrollment.url)) throw new AdminError(409, "Unexpected remote identity or endpoint");
    net.link(remote, permissions, { host, port, username, fingerprint: result.fingerprint }, remote.generation);
    return verifyService(net, remote.bridgeId, response);
  }
  if (action === "remove" && bridgeId) {
    if (net.find(bridgeId)?.generation !== old?.generation) throw new AdminError(409, "Peer trust changed during removal");
    net.unlink(bridgeId);
  }
  if (old && ["start", "restart"].includes(action)) return verifyService(net, old.bridgeId, response);
  return response;
}

async function verifyService(net: Subbridges, bridgeId: string, result: { output: string; fingerprint: string }) {
  for (const wait of [0, 500, 1500]) {
    if (wait) await new Promise(resolve => setTimeout(resolve, wait));
    if (await net.probe(bridgeId)) return { ...result, bridgeId, reachable: true };
  }
  return { ...result, bridgeId, reachable: false,
    output: "Warning: service command accepted, but authenticated Bridge health check failed. Check networking, URL and service logs.\n" + result.output };
}

/** All mutations require an existing *local* device bearer, never a peer RPC
 * credential, imported grant, MCP agent token or browser query parameter. */
export async function manage(net: Subbridges, devices: DeviceStore, advertise: Advertise,
  device: Device, token: string, action: string, input: unknown) {
  if (device.issuer) throw new AdminError(403, "Local pairing required");
  switch (action) {
    case "ssh": return ssh(net, advertise, input, () => devices.authenticate(token)?.id === device.id);
    case "terminal-access": {
      const { bridgeId, generation, enabled } = z.strictObject({
        bridgeId: peer.shape.bridgeId, generation: z.uuid(), enabled: z.boolean(),
      }).parse(input);
      if (!net.setTerminalAccess(bridgeId, generation, enabled)) {
        throw new AdminError(409, "Refresh the linked Bridge and check delegate scope and MCP conversation settings");
      }
      return { enabled };
    }
    case "grant": {
      const { bridgeId, tokenHash } = peer.extend({ tokenHash: z.string().regex(/^[a-f0-9]{64}$/) }).parse(input);
      // Prove the requested verifier is scoped to this peer and the authenticated
      // device. Do not forward or persist the device's original bearer.
      const derived = crypto.createHmac("sha256", token).update(`codeaw-subbridge-v1:${bridgeId}`).digest("hex");
      if (tokenHash !== crypto.createHash("sha256").update(derived).digest("hex") ||
          !net.find(bridgeId)?.scopes.includes("devices")) throw new AdminError(403, "Device grant denied");
      let deviceId;
      try { deviceId = await net.grant(bridgeId, device, tokenHash); }
      catch { throw new AdminError(503, "Peer unavailable; retry after reconnection"); }
      if (!deviceId) throw new AdminError(403, "Device revoked or conflicting grant");
      return { deviceId };
    }
    case "forget": return { confirmed: await net.forget(peer.parse(input).bridgeId) };
    case "revoke": {
      const { deviceId } = z.object({ deviceId: z.string() }).parse(input);
      if (deviceId === device.id || !devices.list().some(d => d.id === deviceId)) throw new AdminError(400, "Invalid device");
      devices.revokeId(deviceId);
      await net.refresh();
      return {};
    }
    default: throw new AdminError(404, "Unknown management action");
  }
}
