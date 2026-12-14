import { randomUUID } from "node:crypto";
import { checkPrivate, protect } from "../util/private-file.js";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

// Independent of the direct ACP DeviceStore. In particular a generic Tako
// account credential, URL query string or executable provider config is invalid.
export function denServer(value: string): string {
  const url = URL.parse(value);
  if (!url || value.length > 2048 || /[?#\\\x00-\x20]/.test(value) || url.username || url.password || url.search || url.hash ||
      !(url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)))) {
    throw new Error("Use an HTTPS Den address without credentials, query or fragment (or numeric loopback for tests).");
  }
  return url.href.replace(/\/+$/, "");
}

export const grantSchema = z.strictObject({
  v: z.literal(1),
  deviceId: z.string().regex(/^[a-z0-9]{21}$/),
  token: z.string().regex(/^codeaw_[a-zA-Z0-9_-]{43}$/),
  expiresAt: z.int().positive().max(8_640_000_000_000_000),
  scopes: z.union([
    z.tuple([z.literal("presence:publish")]),
    z.tuple([z.literal("presence:publish"), z.literal("runs:publish")]),
  ]),
});
export const serviceScope = z.enum(["agents:delegate", "commands:execute", "artifacts:share", "memory:sync", "gateway:models", "connectors:invoke", "mobile:request"]);
export type ServiceScope = z.infer<typeof serviceScope>;
export const serviceSchema = z.strictObject({
  v: z.literal(1),
  deviceId: z.string().regex(/^[a-z0-9]{21}$/),
  grantId: z.string().regex(/^[a-z0-9]{21}$/),
  scope: serviceScope,
  token: z.string().regex(/^codsvc_[a-zA-Z0-9_-]{43}$/),
  expiresAt: z.int().positive().max(8_640_000_000_000_000),
});
const localService = serviceSchema.extend({
  mobileKey: z.string().regex(/^[a-zA-Z0-9_-]{43}$/).optional(),
  delegation: z.strictObject({ incoming: z.boolean(), outgoing: z.boolean(), revision: z.int().positive() }).optional(),
  commandKey: z.string().regex(/^[a-zA-Z0-9_-]{43}$/).optional(),
});
export type ServiceGrant = z.infer<typeof localService>;
export function serviceGrant(c: Connection | undefined, scope: ServiceScope): ServiceGrant | undefined {
  if (!c || c.disconnecting || c.expiresAt <= Date.now()) return;
  return c.services?.find(g => g.scope === scope && g.deviceId === c.deviceId && g.expiresAt > Date.now());
}
const connectionSchema = grantSchema.extend({
  services: z.array(localService).max(serviceScope.options.length).optional(),
  server: z.string().max(2048).refine(value => denServer(value) === value),
  selection: z.int().nonnegative(),
  shares: z.array(z.strictObject({ runId: z.uuidv4(), alias: z.uuidv4() })).max(32),
  disconnecting: z.boolean(),
}).refine(c => (!c.services || (new Set(c.services.map(g => g.scope)).size === c.services.length &&
  c.services.every(g => g.deviceId === c.deviceId && g.expiresAt <= c.expiresAt &&
    (g.scope === "commands:execute" || g.scope === "agents:delegate") === !!g.commandKey &&
    (!g.delegation || g.scope === "agents:delegate") &&
    (g.scope === "mobile:request") === !!g.mobileKey &&
    (g.scope !== "artifacts:share" || c.scopes.length === 2)))) &&
  (!c.shares.length || c.scopes.length === 2) &&
  new Set(c.shares.map(s => s.alias)).size === c.shares.length &&
  new Set(c.shares.map(s => s.runId)).size === c.shares.length);
export type Connection = z.infer<typeof connectionSchema>;

export const pairingDirectory = (home: string) => path.join(home, "den-readonly");

/** Owner-only directory + file (DPAPI envelope on Windows). Never in config,
 * history, ordinary control responses, telemetry or inherited environment. */
export class ConnectionStore {
  private readonly dir: string;
  private readonly file: string;
  private cached?: { encoded: string; value: Connection };
  constructor(home: string) {
    this.dir = pairingDirectory(home);
    this.file = path.join(this.dir, "connection");
  }

  read(): Connection | undefined {
    if (!fs.existsSync(this.file)) { this.cached = undefined; return; }
    checkPrivate(this.dir, true, "Den pairing");
    checkPrivate(this.file, false, "Den pairing");
    const encoded = fs.readFileSync(this.file, "utf8");
    if (this.cached?.encoded === encoded) return structuredClone(this.cached.value);
    try {
      const value = connectionSchema.parse(JSON.parse(protect(encoded, true)));
      this.cached = { encoded, value };
      return structuredClone(value);
    } catch { throw new Error("Invalid or unreadable Den pairing. No data sent."); }
  }

  async edit<T>(fn: (c: Connection | undefined, save: (next?: Connection) => void) => Promise<T>): Promise<T> {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    checkPrivate(this.dir, true, "Den pairing");
    const lock = path.join(this.dir, "editing");
    try { fs.writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 }); }
    catch { throw new Error("Another Den configuration edit is in progress; retry when it finishes."); }
    try {
      return await fn(this.read(), (value) => {
        if (!value) { fs.rmSync(this.file, { force: true }); this.cached = undefined; return; }
        const checked = connectionSchema.safeParse(value);
        if (!checked.success) throw new Error("Invalid Den consent or pairing");
        const tmp = path.join(this.dir, randomUUID());
        try {
          fs.writeFileSync(tmp, protect(JSON.stringify(checked.data), false), { flag: "wx", mode: 0o600, flush: true });
          fs.renameSync(tmp, this.file);
        } finally { fs.rmSync(tmp, { force: true }); }
      });
    } finally { fs.unlinkSync(lock); }
  }
}
