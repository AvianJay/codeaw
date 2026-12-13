import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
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
const connectionSchema = grantSchema.extend({
  server: z.string().max(2048).refine(value => denServer(value) === value),
  selection: z.int().nonnegative(),
  shares: z.array(z.strictObject({ runId: z.uuidv4(), alias: z.uuidv4() })).max(32),
  disconnecting: z.boolean(),
}).refine(c => (!c.shares.length || c.scopes.length === 2) &&
  new Set(c.shares.map(s => s.alias)).size === c.shares.length &&
  new Set(c.shares.map(s => s.runId)).size === c.shares.length);
export type Connection = z.infer<typeof connectionSchema>;

function protect(value: string, decrypt: boolean): string {
  if (process.platform !== "win32") return value;
  // DPAPI, CurrentUser only. Never pass either credential or code on argv.
  const ps = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
    "$v=[Console]::In.ReadToEnd(); $e=[Text.Encoding]::UTF8; $s=[Security.Cryptography.DataProtectionScope]::CurrentUser; " +
    (decrypt
      ? "[Console]::Write($e.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($v),$null,$s)))"
      : "[Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($e.GetBytes($v),$null,$s)))");
  try {
    return execFileSync(ps, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      { encoding: "utf8", input: value, timeout: 5_000, windowsHide: true, stdio: "pipe" });
  } catch { throw new Error("Cannot access the current user's Windows DPAPI store"); }
}

function checkPrivate(file: string, directory: boolean) {
  const stat = fs.lstatSync(file);
  if ((directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1 || stat.size > 32768) ||
      (process.platform !== "win32" && (stat.uid !== process.getuid?.() || (stat.mode & 0o077)))) {
    throw new Error("Den pairing storage is not private; check ownership and permissions.");
  }
}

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
    checkPrivate(this.dir, true);
    checkPrivate(this.file, false);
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
    checkPrivate(this.dir, true);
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
