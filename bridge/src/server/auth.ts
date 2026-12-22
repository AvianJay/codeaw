import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readJson, writeFileAtomic } from "../util/paths.js";
import { permitsDevices } from "../subbridge/identity.js";

export interface Device {
  id: string;
  name: string;
  tokenHash: string;
  createdAt: string;
  lastSeenAt?: string;
  /** Imported device grants cannot act as a local pairing authority. */
  issuer?: { bridgeId: string; deviceId: string };
}

interface PairingCode {
  codeHash: string;
  expiresAt: number;
  transportHash?: string;
}

const PAIRING_TTL_MS = 5 * 60_000;
// Crockford-ish alphabet without look-alikes (0/O, 1/I/L).
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

function sha256(s: string): string {
  return crypto.createHash("sha256").update(s).digest("hex");
}

export function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function formatCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/**
 * Devices (`devices.json`) and pending pairing codes (`pairing.json`) live in the codeaw
 * home directory. Pairing codes are written by the CLI and consumed by the server, so
 * creating one only requires access to the user's files — not to a network endpoint.
 * Only SHA-256 hashes of tokens and codes are stored.
 */
export class DeviceStore {
  private readonly devicesFile: string;
  private readonly pairingFile: string;
  private readonly deniedFile: string;
  private cache?: { mtimeMs: number; devices: Device[] };
  private lastSeenWrites = new Map<string, number>();
  private failures: number[] = [];

  constructor(private readonly home: string, private readonly readOnly = false) {
    this.devicesFile = path.join(home, "devices.json");
    this.pairingFile = path.join(home, "pairing.json");
    this.deniedFile = path.join(home, "revoked-grants.json");
    // Device verifiers now authenticate the transport bootstrap. Restrict
    // pre-upgrade files too, not only writes made by the current version.
    if (!readOnly && process.platform !== "win32") {
      for (const file of [this.devicesFile, this.pairingFile]) {
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (stat?.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.() && (stat.mode & 0o077)) {
          fs.chmodSync(file, 0o600);
        }
      }
    }
  }

  private records(): Device[] {
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(this.devicesFile).mtimeMs;
    } catch {
      return [];
    }
    if (!this.cache || this.cache.mtimeMs !== mtimeMs) {
      this.cache = { mtimeMs, devices: readJson<Device[]>(this.devicesFile, []) };
    }
    return this.cache.devices;
  }

  list(): Device[] {
    // A concurrent CLI unlink or interrupted cleanup must not resurrect access.
    // Check the current trust policy even when the device file is cached.
    const devices = this.records();
    if (!devices.length) return devices;
    try {
      const denied = this.denied();
      const allowed = new Map<string, boolean>();
      return devices.filter(d => {
        if (denied.has(d.id)) return false;
        if (!d.issuer) return true;
        const id = d.issuer.bridgeId;
        if (!allowed.has(id)) allowed.set(id, permitsDevices(this.home, id));
        return allowed.get(id);
      });
    } catch { return []; }
  }

  private save(devices: Device[]): void {
    writeFileAtomic(this.devicesFile, JSON.stringify(devices, null, 1), 0o600);
    this.cache = undefined;
  }

  /** Returns the device owning `token`, or undefined. Constant-time per comparison. */
  authenticate(token: string | undefined): Device | undefined {
    if (!token) return undefined;
    const hash = Buffer.from(sha256(token), "hex");
    const device = this.list().find((d) => {
      const other = Buffer.from(d.tokenHash, "hex");
      return other.length === hash.length && crypto.timingSafeEqual(other, hash);
    });
    if (device) this.touch(device);
    return device;
  }

  private touch(device: Device): void {
    if (this.readOnly) return;
    const now = Date.now();
    if (now - (this.lastSeenWrites.get(device.id) ?? 0) < 10 * 60_000) return;
    this.lastSeenWrites.set(device.id, now);
    const devices = this.list().map((d) => (d.id === device.id ? { ...d, lastSeenAt: new Date(now).toISOString() } : d));
    try {
      this.save(devices);
    } catch {
      // best effort
    }
  }

  revokeId(id: string): boolean {
    return this.revoke(id, true);
  }

  revoke(idOrName: string, exact = false): boolean {
    const devices = this.list();
    const kept = devices.filter((d) => d.id !== idOrName && (exact || d.name !== idOrName));
    if (kept.length === devices.length) return false;
    // A local veto must survive another enrollment/heartbeat from the issuer
    // or an in-flight update to lastSeenAt by the service.
    const denied = this.denied();
    for (const device of devices) if (!kept.includes(device)) denied.add(device.id);
    writeFileAtomic(this.deniedFile, JSON.stringify([...denied]));
    this.save(kept);
    return true;
  }

  private denied(): Set<string> {
    return new Set(fs.existsSync(this.deniedFile) ? JSON.parse(fs.readFileSync(this.deniedFile, "utf8")) : []);
  }

  revokedPairings(): string[] {
    return [...this.denied()].filter(id => /^d_[a-f0-9]{10}$/.test(id));
  }

  /** A delayed grant must not resurrect a device revoked during a partition.
   * Qualify each veto locally: a peer cannot veto another issuer's devices. */
  withdraw(target: string, issuer: string, revoked: string[]) {
    if (!revoked.length) return;
    const denied = this.denied();
    const size = denied.size;
    for (const id of revoked) denied.add(this.grantId(target, issuer, id));
    if (size !== denied.size) writeFileAtomic(this.deniedFile, JSON.stringify([...denied]));
  }

  private grantId(target: string, issuer: string, deviceId: string) {
    return "dg_" + sha256(`${target}:${issuer}:${deviceId}`).slice(0, 32);
  }

  /** Install only a target-specific verifier. Never accept an update to a live identity. */
  grant(target: string, issuer: NonNullable<Device["issuer"]>, name: string, tokenHash: string): string | undefined {
    const id = this.grantId(target, issuer.bridgeId, issuer.deviceId);
    if (this.denied().has(id)) return undefined;
    const devices = this.list();
    const old = devices.find(d => d.id === id);
    if (old) return old.tokenHash === tokenHash ? id : undefined;
    if (devices.some(d => d.tokenHash === tokenHash)) return undefined;
    this.save([...devices, { id, name, tokenHash, issuer, createdAt: new Date().toISOString() }]);
    return id;
  }

  /** An issuer can remove only its own grants, never a local device or another peer's. */
  reconcile(bridgeId: string, authorized: string[]) {
    const ids = new Set(authorized);
    const devices = this.records();
    const kept = devices.filter(d => d.issuer?.bridgeId !== bridgeId || ids.has(d.issuer.deviceId));
    if (kept.length !== devices.length) this.save(kept);
  }

  /** Creates a fresh single-use code (valid 5 minutes) and returns it in plain text. */
  createPairingCode(now = Date.now(), transportKey?: string): string {
    const bytes = crypto.randomBytes(8);
    let code = "";
    for (const b of bytes) code += ALPHABET[b % ALPHABET.length];
    const codes = readJson<PairingCode[]>(this.pairingFile, []).filter((c) => c.expiresAt > now);
    codes.push({ codeHash: sha256(code), expiresAt: now + PAIRING_TTL_MS,
      transportHash: transportKey && sha256(transportKey) });
    writeFileAtomic(this.pairingFile, JSON.stringify(codes), 0o600);
    return code;
  }

  /** Only QR codes have a high-entropy bootstrap secret. Never derive a
   * network authentication proof from the short, human-entered code. */
  transportKeys(id: string) {
    if (id === "pair") return readJson<PairingCode[]>(this.pairingFile, [])
      .flatMap(p => p.expiresAt > Date.now() && p.transportHash ? [p.transportHash] : []);
    const device = this.list().find(item => item.id === id);
    return device ? [device.tokenHash] : [];
  }

  /** Used by the desktop window to detect a successfully consumed code without exposing device tokens. */
  isPairingCodePending(code: string, now = Date.now()): boolean {
    const hash = sha256(normalizeCode(code));
    return readJson<PairingCode[]>(this.pairingFile, []).some((entry) => entry.codeHash === hash && entry.expiresAt > now);
  }

  /** Too many wrong codes in a minute locks pairing for that minute. */
  private rateLimited(now: number): boolean {
    this.failures = this.failures.filter((t) => now - t < 60_000);
    return this.failures.length >= 10;
  }

  /** Consumes a pairing code and registers a device. Returns the new device token. */
  pair(code: string, deviceName: string, now = Date.now()): { device: Device; token: string } | { error: string; status: number } {
    if (this.rateLimited(now)) return { error: "Too many attempts, wait a minute", status: 429 };
    const hash = sha256(normalizeCode(code));
    const codes = readJson<PairingCode[]>(this.pairingFile, []).filter((c) => c.expiresAt > now);
    const match = codes.find((c) => c.codeHash === hash);
    if (!match) {
      this.failures.push(now);
      writeFileAtomic(this.pairingFile, JSON.stringify(codes), 0o600);
      return { error: "Invalid or expired pairing code", status: 403 };
    }
    writeFileAtomic(this.pairingFile, JSON.stringify(codes.filter((c) => c !== match)), 0o600);
    const token = crypto.randomBytes(32).toString("hex");
    const name = deviceName.trim().slice(0, 60) || "device";
    const device: Device = {
      id: "d_" + crypto.randomBytes(5).toString("hex"),
      name,
      tokenHash: sha256(token),
      createdAt: new Date(now).toISOString(),
    };
    this.save([...this.list(), device]);
    return { device, token };
  }

  /** Test/dev helper: registers a device with a known token. */
  addDeviceWithToken(name: string, token: string): Device {
    const device: Device = { id: "d_" + crypto.randomBytes(5).toString("hex"), name, tokenHash: sha256(token), createdAt: new Date().toISOString() };
    this.save([...this.list(), device]);
    return device;
  }
}
