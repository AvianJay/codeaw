import crypto from "node:crypto";
import fs from "node:fs";
import { isIPv4 } from "node:net";
import os from "node:os";
import path from "node:path";
import nacl from "tweetnacl";
import { z } from "zod";
import { checkPrivate, protect } from "../util/private-file.js";
import { writeFileAtomic } from "../util/paths.js";
import { isTailscaleIPv4, tailscaleIPv4 } from "../util/tailscale.js";
import type { DeviceStore } from "../server/auth.js";

export const bridgeId = z.string().regex(/^b_[0-9a-f]{32}$/);
export const scopes = z.array(z.enum(["devices", "delegate"])).max(2);
export type Scopes = z.infer<typeof scopes>;
const publicKey = z.string().regex(/^[a-f0-9]{64}$/);

// A peer dial address is just a route, not authentication. Keep enrollment
// limited to the existing loopback/tailnet hints and HTTPS. Peer traffic uses
// authenticated boxes and native devices must independently authenticate TLS.
export function endpoint(input: string): string {
  const url = new URL(input);
  if (url.username || url.password || url.search || url.hash || !["/", "/acp"].includes(url.pathname) ||
      !["https:", "wss:", "http:", "ws:"].includes(url.protocol)) throw new Error("Invalid Bridge URL");
  const secure = url.protocol === "https:" || url.protocol === "wss:";
  if (!secure && !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) &&
      !url.hostname.endsWith(".ts.net") && !(isIPv4(url.hostname) && isTailscaleIPv4(url.hostname))) {
    throw new Error("Use Tailscale or HTTPS for the Bridge URL");
  }
  return `${secure ? "wss" : "ws"}://${url.host}/acp`;
}

export const descriptor = z.object({
  bridgeId, name: z.string().min(1).max(255), publicKey,
  urls: z.array(z.string().max(512).transform(endpoint)).min(1).max(4),
});
export type Descriptor = z.infer<typeof descriptor>;
const linkSchema = descriptor.extend({
  scopes,
  generation: z.uuid().optional(),
  ssh: z.object({ host: z.string(), username: z.string(), port: z.int(), fingerprint: z.string() }).optional(),
});
export type Link = z.infer<typeof linkSchema>;
const terminalAccess = z.strictObject({ generation: z.uuid(), publicKey, grantId: z.uuid() });

function createOnce(file: string, generate: () => string): string {
  if (!fs.existsSync(file)) {
    try { fs.writeFileSync(file, generate(), { mode: 0o600, flag: "wx" }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  checkPrivate(file, false, "Bridge identity");
  return fs.readFileSync(file, "utf8");
}

export function peerDirectory(home: string) {
  return path.join(home, "subbridges");
}

/** Used by the desktop gateway too, without loading the private key. */
export function permitsDevices(home: string, id: string) {
  try {
    const file = path.join(peerDirectory(home), `${bridgeId.parse(id)}.json`);
    const link = linkSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
    return link.bridgeId === id && link.scopes.includes("devices");
  } catch { return false; }
}

/** One trust record per peer. CLI enrollment and running Bridges see atomic changes. */
export class Identity {
  readonly directory: string;
  readonly bridgeId: string;
  private pair?: nacl.BoxKeyPair;

  constructor(home: string, private readonly devices: DeviceStore) {
    this.directory = peerDirectory(home);
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    checkPrivate(this.directory, true, "Subbridge");
    this.bridgeId = bridgeId.parse(createOnce(path.join(this.directory, "id"),
      () => "b_" + crypto.randomBytes(16).toString("hex")));
  }

  // Standalone users do not need to initialize a peer key or access DPAPI.
  get keys(): nacl.BoxKeyPair {
    if (!this.pair) {
      const encoded = createOnce(path.join(this.directory, "key"),
        () => protect(crypto.randomBytes(32).toString("hex"), false));
      this.pair = nacl.box.keyPair.fromSecretKey(Buffer.from(protect(encoded, true), "hex"));
    }
    return this.pair;
  }

  descriptor(url: string): Descriptor {
    return descriptor.parse({
      bridgeId: this.bridgeId, name: os.hostname(), urls: [url],
      publicKey: Buffer.from(this.keys.publicKey).toString("hex"),
    });
  }

  private file(id: string) { return path.join(this.directory, `${bridgeId.parse(id)}.json`); }
  private terminalFile(id: string) { return path.join(this.directory, `${bridgeId.parse(id)}.terminal`); }

  // Destination-local only. Neither an SSH descriptor nor a peer message can
  // set this record. A new enrollment does not inherit an old shell grant.
  terminalGrant(peer: Link): string | undefined {
    if (!peer.generation || !peer.scopes.includes("delegate")) return;
    const file = this.terminalFile(peer.bridgeId);
    if (!fs.existsSync(file)) return;
    try {
      const grant = terminalAccess.parse(JSON.parse(fs.readFileSync(file, "utf8")));
      if (grant.generation === peer.generation && grant.publicKey === peer.publicKey) return grant.grantId;
    } catch { /* invalid, missing or concurrently revoked: deny */ }
  }

  protected setTerminalGrant(peer: Link, enabled: boolean) {
    const file = this.terminalFile(peer.bridgeId);
    if (!enabled) { fs.rmSync(file, { force: true }); return; }
    if (!peer.generation || !peer.scopes.includes("delegate")) throw new Error("Delegate link required");
    if (!this.terminalGrant(peer)) writeFileAtomic(file, JSON.stringify({
      generation: peer.generation, publicKey: peer.publicKey, grantId: crypto.randomUUID(),
    }));
  }

  find(id: string): Link | undefined {
    const file = this.file(id);
    if (!fs.existsSync(file)) return undefined;
    const link = linkSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
    if (link.bridgeId !== id) throw new Error("Invalid peer identity");
    return link;
  }

  links(): Link[] {
    return fs.readdirSync(this.directory).filter(name => /^b_[0-9a-f]{32}\.json$/.test(name))
      .flatMap(name => this.find(name.slice(0, -5)) ?? []);
  }

  link(remote: Descriptor, permissions: Scopes, ssh?: Link["ssh"], generation?: string) {
    const peer = linkSchema.parse({ ...remote, scopes: permissions, ssh, generation });
    const key = Buffer.from(peer.publicKey, "hex");
    if (peer.bridgeId === this.bridgeId || key.equals(this.keys.publicKey) ||
        !nacl.scalarMult(this.keys.secretKey, key).some(Boolean)) throw new Error("Invalid peer key");
    const old = this.find(peer.bridgeId);
    if (old && old.publicKey !== peer.publicKey) throw new Error("Peer key changed; verify and unlink first");
    if (old && !generation) peer.generation = old.generation;
    if (!ssh && old?.ssh) peer.ssh = old.ssh;
    if (!old || old.generation !== peer.generation || !permissions.includes("delegate")) this.setTerminalGrant(peer, false);
    writeFileAtomic(this.file(peer.bridgeId), JSON.stringify(peer));
    fs.rmSync(this.pendingFile(peer.bridgeId), { force: true });
    if (!permissions.includes("devices")) this.devices.reconcile(peer.bridgeId, []);
  }

  unlink(id: string) {
    const old = this.find(id);
    if (old) this.setTerminalGrant(old, false);
    // A reply can be lost after withdrawal. Retain a public descriptor for
    // authenticated duplicate unlink acknowledgments, never for dispatch.
    if (old) fs.renameSync(this.file(id), `${this.file(id)}.retired`);
    this.devices.reconcile(id, []);
  }

  withdrawn(id: string): Link | undefined {
    for (const file of [this.pendingFile(id), `${this.file(id)}.retired`]) {
      if (fs.existsSync(file)) return linkSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
    }
    return undefined;
  }

  private pendingFile(id: string) { return path.join(this.directory, `${bridgeId.parse(id)}.unlink`); }

  retire(id: string) {
    // Atomic withdrawal: no authentication from this peer after the rename.
    // Retain its public descriptor only to deliver a pending reciprocal unlink.
    const old = this.find(id);
    if (old) {
      this.setTerminalGrant(old, false);
      fs.renameSync(this.file(id), this.pendingFile(id));
    }
    this.devices.reconcile(id, []);
  }

  pending() {
    return fs.readdirSync(this.directory).filter(name => /^b_[0-9a-f]{32}\.unlink$/.test(name))
      .map(name => linkSchema.parse(JSON.parse(fs.readFileSync(path.join(this.directory, name), "utf8"))));
  }

  confirm(peer: Link) {
    const file = this.pendingFile(peer.bridgeId);
    if (fs.existsSync(file) && this.withdrawn(peer.bridgeId)?.generation === peer.generation) {
      fs.renameSync(file, `${this.file(peer.bridgeId)}.retired`);
    }
  }
}

export function advertisedUrl(port: number, configured?: string) {
  if (configured) return endpoint(configured);
  const ip = tailscaleIPv4();
  if (!ip) throw new Error("Connect Tailscale or configure subbridgeUrl with a reachable HTTPS origin");
  return endpoint(`http://${ip}:${port}`);
}

/** Only invoked locally, usually via a host-key-pinned SSH session. */
export function enroll(identity: Identity, action: string, input: unknown, port: number, configured?: string) {
  const request = z.object({ peer: descriptor, scopes, expected: bridgeId.optional(), url: z.string().optional(),
    generation: z.uuid().optional() }).parse(input);
  if (request.expected && request.expected !== identity.bridgeId) throw new Error("Wrong target Bridge");
  if (action === "forget" && request.expected) {
    identity.unlink(request.peer.bridgeId);
    return {};
  }
  if (action !== "enroll") throw new Error("Expected enroll or forget with a target ID");
  const local = identity.descriptor(advertisedUrl(port, request.url || configured));
  identity.link(request.peer, request.scopes, undefined, request.generation);
  return { ...local, generation: request.generation };
}
