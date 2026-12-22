import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const isWindows = process.platform === "win32";
const LEADING_SLASH_WINDOWS_DRIVE = /^\/([a-zA-Z]):([\\/].*)$/;

/**
 * Strips the URL-style leading slash before a Windows drive letter (e.g.
 * `/D:/proj/codeaw` or `/d:/foo` emitted by Antigravity ACP from `file://`
 * URIs) and resolves it to a native Windows path (`D:\proj\codeaw`).
 */
export function normalizeWindowsDrivePath(p: string, windows = isWindows): string {
  if (!windows) return p;
  const match = LEADING_SLASH_WINDOWS_DRIVE.exec(p);
  if (!match) return p;
  return path.win32.resolve(`${match[1].toUpperCase()}:${match[2]}`);
}

/**
 * Normalizes a session `cwd` reported by an agent or loaded from saved metadata.
 * Leaves ordinary paths untouched, and recovers canonical disk casing when a
 * leading-slash Windows drive path exists on this host.
 */
export function normalizeSessionCwd(cwd: string, windows = isWindows): string {
  const normalized = normalizeWindowsDrivePath(cwd, windows);
  if (normalized === cwd) return cwd;
  return windows === isWindows ? realPath(normalized) : normalized;
}

/** Root of all codeaw state: config, devices, pairing codes, data. */
export function codeawHome(): string {
  return process.env.CODEAW_HOME ?? path.join(os.homedir(), ".codeaw");
}

/** Maps any string (e.g. `claude:uuid`) to a file-name-safe token. Reversible enough for debugging. */
export function safeName(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, (c) => "_" + c.charCodeAt(0).toString(16).padStart(2, "0"));
}

export function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** Resolves symlinks/junctions when the path exists; otherwise just normalizes it. */
export function realPath(p: string): string {
  const abs = path.resolve(expandHome(normalizeWindowsDrivePath(p)));
  try {
    return fs.realpathSync.native(abs);
  } catch {
    return abs;
  }
}

function comparable(p: string): string {
  const n = path.normalize(normalizeWindowsDrivePath(p)).replace(/[\\/]+$/, "");
  return isWindows ? n.toLowerCase() : n;
}

/** One spelling per path, for use as a lookup key. The path must already be absolute and resolved. */
export function pathKey(p: string): string {
  return comparable(p);
}

/** True when `child` is `root` or lies below it. Both must already be absolute and resolved. */
export function isInside(root: string, child: string): boolean {
  const r = comparable(root);
  const c = comparable(child);
  if (c === r) return true;
  return c.startsWith(r + path.sep) || (isWindows && c.startsWith(r + "/"));
}

export function samePath(a: string, b: string): boolean {
  return comparable(path.resolve(normalizeWindowsDrivePath(a))) === comparable(path.resolve(normalizeWindowsDrivePath(b)));
}

/** Writes via a temp file + rename so readers never see a half-written file. */
export function writeFileAtomic(file: string, data: string, mode?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, data, { mode });
  fs.renameSync(tmp, file);
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}
