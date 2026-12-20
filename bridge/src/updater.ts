import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { BUILD_NUMBER, BUILD_TARGET, UPDATE_CHANNEL, UPDATE_REPOSITORY, VERSION } from "./version.js";
import { bridgeInvocation } from "./desktop/process.js";
import { serviceName } from "./desktop/service.js";
import { launchWindowsUpdate, readUpdateAttempt, UPDATE_INSTALL_TIMEOUT, type UpdateAttempt } from "./desktop/windows-update.js";
import { defaultConfigFile } from "./config.js";
import { isInside, readJson, realPath, writeFileAtomic } from "./util/paths.js";

export type UpdateChannel = "release" | "nightly";
export type UpdateKind = "installer" | "portable";
const MAX_DOWNLOAD = 512 * 1024 * 1024;
const AssetSchema = z.object({ url: z.url(), sha256: z.string().regex(/^[a-f0-9]{64}$/i), size: z.number().int().positive().max(MAX_DOWNLOAD) });
const ReleaseSchema = z.object({
  schemaVersion: z.literal(1), channel: z.enum(["release", "nightly"]),
  version: z.string().regex(/^\d+\.\d+\.\d+$/), buildNumber: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  releaseUrl: z.url(), assets: z.record(z.string(), AssetSchema),
});
export type BridgeRelease = z.infer<typeof ReleaseSchema>;
export type UpdateAsset = z.infer<typeof AssetSchema>;

export function updateTarget(platform: string = process.platform, arch: string = process.arch): string {
  return `${platform === "win32" ? "windows" : platform === "darwin" ? "macos" : platform}-${arch}`;
}

export function parseBridgeRelease(input: unknown, repository: string, channel: UpdateChannel): BridgeRelease {
  const parsed = ReleaseSchema.safeParse(input);
  if (!parsed.success) throw new Error("Invalid bridge update manifest");
  const release = parsed.data;
  const tag = channel === "nightly" ? "nightly" : `v${release.version}`;
  const base = `https://github.com/${repository}/releases`;
  if (release.channel !== channel || release.releaseUrl !== `${base}/tag/${tag}`) throw new Error("Bridge update channel or repository mismatch");
  for (const [target, asset] of Object.entries(release.assets)) {
    if (!/^(windows-(x64|arm64)(-setup)?|(linux|macos)-(x64|arm64)(-musl)?)$/.test(target)) throw new Error("Invalid bridge update target");
    const suffix = target.endsWith("-setup") ? ".exe" : target.startsWith("windows-") ? ".zip" : ".tar.gz";
    if (asset.url !== `${base}/download/${tag}/codeaw-bridge-${target}${suffix}`) throw new Error("Invalid bridge update download URL");
    asset.sha256 = asset.sha256.toLowerCase();
  }
  return release;
}

export function newerBridgeRelease(release: Pick<BridgeRelease, "version" | "buildNumber">, version: string, build: number): boolean {
  const next = release.version.split(".").map(Number);
  const current = version.split(".").map(Number);
  for (let i = 0; i < 3; i++) { if (next[i] !== current[i]) return next[i] > current[i]; }
  return release.buildNumber > build;
}

/** Stream to a fresh file; an oversized, truncated or corrupt payload is never handed to an installer. */
export async function downloadBridgeUpdate(asset: UpdateAsset, file: string, signal: AbortSignal,
  progress: (value: number) => void = () => undefined): Promise<void> {
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(300_000)]);
  const response = await fetch(asset.url, { signal: bounded, headers: { "Cache-Control": "no-cache" } });
  if (!response.ok || !response.body) throw new Error("Cannot download the bridge update. Check your connection and retry.");
  const length = response.headers.get("content-length");
  if (length !== null && Number(length) !== asset.size) {
    await response.body.cancel();
    throw new Error("Bridge update size mismatch. Check for updates again and retry.");
  }
  let bytes = 0;
  const hash = crypto.createHash("sha256");
  const check = new Transform({ transform(chunk: Buffer, _encoding, callback) {
    bytes += chunk.length;
    if (bytes > asset.size || bytes > MAX_DOWNLOAD) { callback(new Error("Bridge update exceeds its expected size")); return; }
    hash.update(chunk); progress(bytes / asset.size); callback(null, chunk);
  } });
  try {
    await pipeline(Readable.fromWeb(response.body as any), check, fs.createWriteStream(file, { flags: "wx", mode: 0o600 }), { signal: bounded });
    if (bytes !== asset.size || hash.digest("hex") !== asset.sha256.toLowerCase()) throw new Error("Bridge update failed its size or SHA-256 check. Check for updates again and retry.");
  } catch (error) {
    fs.rmSync(file, { force: true });
    throw error;
  }
}

export interface UpdaterOptions {
  version?: string; buildNumber?: number; buildChannel?: UpdateChannel; repository?: string; target?: string;
  installation?: () => string | undefined;
}
export interface BridgeUpdateStatus {
  state: "idle" | "checking" | "available" | "current" | "downloading" | "ready" | "installing" | "error";
  channel: UpdateChannel; buildChannel: UpdateChannel; installedVersion: string; target: string;
  canInstall: boolean; releaseUrl: string; release?: BridgeRelease; updateAvailable: boolean;
  checkedAt?: string; progress?: number; file?: string; kind?: UpdateKind; message: string;
}

/** The update information safe to expose to an authenticated phone client. */
export function bridgeUpdateClientStatus(status: BridgeUpdateStatus): Record<string, unknown> {
  return {
    state: status.state,
    channel: status.channel,
    buildChannel: status.buildChannel,
    installedVersion: status.installedVersion,
    target: status.target,
    updateAvailable: status.updateAvailable,
    checkedAt: status.checkedAt,
    progress: status.progress,
    kind: status.kind,
    releaseVersion: status.release ? `${status.release.version}+${status.release.buildNumber}` : undefined,
    message: status.message,
  };
}

/** Only an installed standalone Windows bridge can invoke NSIS against its current directory. */
export function bridgeInstallation(): string | undefined {
  if (process.platform !== "win32") return;
  const invocation = bridgeInvocation();
  if (invocation.args.length) return;
  const directory = path.dirname(invocation.executable);
  if (fs.existsSync(path.join(directory, "uninstall.exe")) && fs.existsSync(path.join(directory, "codeaw-launcher.exe"))) return directory;
}

export class BridgeUpdater {
  readonly version: string;
  readonly buildNumber: number;
  readonly buildChannel: UpdateChannel;
  readonly repository: string;
  readonly target: string;
  private readonly preferences: string;
  private readonly installation: () => string | undefined;
  private channel: UpdateChannel;
  private status: Pick<BridgeUpdateStatus, "state" | "message" | "release" | "checkedAt" | "progress" | "file" | "kind"> = { state: "idle", message: "Check for bridge updates." };
  private pending?: Promise<void>;
  private controller?: AbortController;
  private readonly listeners = new Set<(status: BridgeUpdateStatus) => void>();
  private lastProgressNotification = -1;
  private stopped = false;
  private installMonitor?: ReturnType<typeof setInterval>;

  constructor(readonly file: string, options: UpdaterOptions = {}) {
    this.version = options.version ?? VERSION;
    this.buildNumber = options.buildNumber ?? BUILD_NUMBER;
    this.buildChannel = options.buildChannel ?? UPDATE_CHANNEL;
    this.repository = options.repository ?? UPDATE_REPOSITORY;
    this.target = options.target ?? (BUILD_TARGET || updateTarget());
    this.installation = options.installation ?? bridgeInstallation;
    if (!/^[\w.-]+\/[\w.-]+$/.test(this.repository)) throw new Error("Invalid bridge update repository");
    this.preferences = path.join(path.dirname(file), `bridge-update-${this.buildChannel}.json`);
    const saved = readJson<{ channel?: string } | null>(this.preferences, null)?.channel;
    this.channel = saved === "release" || saved === "nightly" ? saved : this.buildChannel;
    const attempt = readUpdateAttempt(file);
    if (attempt && !this.installedAttempt(attempt) && this.installation()) {
      this.status = { state: "error", message: "Bridge update did not complete. Automatic retry paused; check for updates to retry manually. See bridge-update.log." };
    }
  }

  private installedAttempt(attempt: UpdateAttempt): boolean {
    return attempt.channel === this.buildChannel && !newerBridgeRelease(attempt, this.version, this.buildNumber);
  }

  private attemptedRelease(status: BridgeUpdateStatus): boolean {
    const attempt = readUpdateAttempt(this.file);
    const release = status.release;
    return !!attempt && !!release && attempt.channel === status.channel && attempt.target === this.target
      && attempt.version === release.version && attempt.buildNumber === release.buildNumber
      && attempt.sha256 === release.assets[`${this.target}-setup`]?.sha256 && !this.installedAttempt(attempt);
  }

  getStatus(): BridgeUpdateStatus {
    const release = this.status.release;
    return { ...this.status, channel: this.channel, buildChannel: this.buildChannel,
      installedVersion: `${this.version}+${this.buildNumber}`, target: this.target,
      canInstall: !!this.installation(), releaseUrl: release?.releaseUrl ??
        `https://github.com/${this.repository}/releases/${this.channel === "nightly" ? "tag/nightly" : "latest"}`,
      updateAvailable: !!release && (this.channel !== this.buildChannel || newerBridgeRelease(release, this.version, this.buildNumber)) };
  }

  /** Subscribe to state changes so connected clients can render live progress. */
  subscribe(listener: (status: BridgeUpdateStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    const snapshot = this.getStatus();
    for (const listener of this.listeners) {
      try { listener(snapshot); } catch { /* client rendering must not break updates */ }
    }
  }

  private busy(): boolean {
    return this.status.state === "checking" || this.status.state === "downloading" || this.status.state === "installing";
  }

  setChannel(value: unknown): BridgeUpdateStatus {
    if (value !== "release" && value !== "nightly") throw new Error("Unknown bridge update channel");
    if (this.busy() || this.stopped) throw new Error("Wait for the current bridge update operation to finish");
    if (value !== this.channel) {
      writeFileAtomic(this.preferences, JSON.stringify({ channel: value }));
      this.channel = value;
      this.status = { state: "idle", message: "Channel changed. Check for updates." };
      this.emit();
    }
    return this.getStatus();
  }

  check(): BridgeUpdateStatus {
    if (this.busy() || this.stopped) return this.getStatus();
    this.status = { state: "checking", message: "Checking for bridge updates…" };
    this.emit();
    this.controller = new AbortController();
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(20_000)]);
    const route = this.channel === "nightly" ? "download/nightly" : "latest/download";
    const url = `https://github.com/${this.repository}/releases/${route}/bridge-update.json?t=${Date.now()}`;
    this.pending = (async () => {
      try {
        const response = await fetch(url, { signal, headers: { "Cache-Control": "no-cache" } });
        if (response.status === 404) throw new Error(`No bridge update manifest is published for ${this.channel} yet.`);
        if (!response.ok || !response.body) throw new Error("Cannot check for bridge updates. Check your connection and retry.");
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of Readable.fromWeb(response.body as any)) {
          size += chunk.length;
          if (size > 128 * 1024) throw new Error("Bridge update manifest is too large");
          chunks.push(Buffer.from(chunk));
        }
        const release = parseBridgeRelease(JSON.parse(Buffer.concat(chunks).toString("utf8")), this.repository, this.channel);
        const available = this.channel !== this.buildChannel || newerBridgeRelease(release, this.version, this.buildNumber);
        this.status = { state: available ? "available" : "current", release, checkedAt: new Date().toISOString(),
          message: available ? `Bridge ${release.version}+${release.buildNumber} is available.` : "Bridge is up to date." };
        this.emit();
      } catch (error) { this.fail(error, "Cannot check for bridge updates. Check your connection and retry."); }
    })();
    return this.getStatus();
  }

  prepare(kind: unknown = this.installation() ? "installer" : "portable"): BridgeUpdateStatus {
    if (this.busy() || this.stopped) throw new Error("Wait for the current bridge update operation to finish");
    if (kind !== "installer" && kind !== "portable") throw new Error("Unknown bridge update download kind");
    const status = this.getStatus();
    if (!status.updateAvailable || !status.release) throw new Error("Check for a newer bridge release first");
    if (kind === "installer" && !status.canInstall) throw new Error("Use the portable download for this bridge installation");
    const asset = status.release.assets[this.target + (kind === "installer" ? "-setup" : "")];
    if (!asset) throw new Error(`No ${kind} update is published for ${this.target}`);
    this.status = { state: "downloading", message: "Downloading and verifying the bridge update…", release: status.release, checkedAt: status.checkedAt, progress: 0, kind };
    this.lastProgressNotification = 0;
    this.emit();
    this.controller = new AbortController();
    const signal = this.controller.signal;
    this.pending = (async () => {
      let directory: string | undefined;
      const root = path.resolve(path.dirname(this.file), "updates");
      try {
        fs.mkdirSync(root, { recursive: true, mode: 0o700 });
        directory = fs.mkdtempSync(path.join(root, "bridge-"));
        const file = path.join(directory, path.posix.basename(new URL(asset.url).pathname));
        await downloadBridgeUpdate(asset, file, signal, (progress) => {
          this.status.progress = progress;
          if (progress >= 1 || progress - this.lastProgressNotification >= 0.01) {
            this.lastProgressNotification = progress;
            this.emit();
          }
        });
        this.status = { ...this.status, state: "ready", file, progress: 1,
          message: kind === "installer" ? "Update verified. Run the installer to finish updating; active turns will stop." : `Update verified. Extract ${file} and replace the bridge and web folder after stopping the bridge.` };
        this.emit();
      } catch (error) {
        // Only the private directory returned by mkdtemp is removed on failure.
        if (directory && path.dirname(path.resolve(directory)) === root && isInside(realPath(root), realPath(directory))) {
          fs.rmSync(directory, { recursive: true, force: true });
        }
        this.fail(error, "Bridge update download failed. Check for updates again and retry.");
      }
    })();
    return this.getStatus();
  }

  private fail(error: unknown, fallback: string): void {
    // Network/runtime errors may contain credentials or URLs from proxy settings.
    const message = error instanceof Error && /^(Invalid bridge|Bridge update|Cannot (check|download)|No bridge)/.test(error.message) ? error.message : fallback;
    this.status = { ...this.status, state: "error", progress: undefined, file: undefined, message };
    this.emit();
  }

  async wait(): Promise<BridgeUpdateStatus> { await this.pending; return this.getStatus(); }

  /** Check, download, verify and hand off an installed Windows update. */
  async autoInstall(): Promise<BridgeUpdateStatus> {
    if (this.stopped) return this.getStatus();
    try {
      // Portable/source builds cannot replace the running executable. Keep
      // those builds manual instead of downloading an archive that cannot be
      // applied unattended.
      const initial = this.getStatus();
      if (!initial.canInstall) return initial;
      if (this.busy()) await this.wait();
      if (this.stopped) return this.getStatus();
      this.check();
      let status = await this.wait();
      if (status.state === "error" || !status.updateAvailable || !status.canInstall) return status;
      // Persisted before handoff: even a power loss or killed watcher must not
      // stop the old bridge on every launch to retry the same broken update.
      if (this.attemptedRelease(status)) {
        this.fail(new Error("Bridge update did not complete. Automatic retry paused; check for updates to retry manually. See bridge-update.log."), "Bridge update failed.");
        return this.getStatus();
      }
      this.prepare("installer");
      status = await this.wait();
      if (status.state !== "ready") return status;
      return await this.install();
    } catch (error) {
      this.fail(error, "Bridge update failed. Check for updates again and retry.");
      return this.getStatus();
    }
  }

  /** Start the verified installer without another desktop confirmation. */
  async install(): Promise<BridgeUpdateStatus> {
    if (this.busy() || this.stopped) throw new Error("Wait for the current bridge update operation to finish");
    const status = this.getStatus();
    if (status.state !== "ready" || status.kind !== "installer" || !status.file) throw new Error("No verified bridge installer is ready");
    // Reserve the operation before verification yields, including manual/auto races.
    this.status = { ...this.status, state: "installing", message: "Installing the verified bridge update…" };
    this.emit();
    try {
      // Verify immediately before changing state so a tampered staged file is
      // rejected while the bridge is still serving clients.
      await installBridgeUpdate(this.file, status, { installation: this.installation });
      if (this.stopped) return this.getStatus();
      const startedAt = Date.now();
      this.installMonitor = setInterval(() => {
        const attempt = readUpdateAttempt(this.file);
        const expired = Date.now() - startedAt > UPDATE_INSTALL_TIMEOUT + 60_000;
        if (attempt?.state === "installing" && !expired) return;
        if (attempt?.state === "installed" && !expired) return; // Give the restarted process time to replace this one.
        clearInterval(this.installMonitor);
        this.installMonitor = undefined;
        this.fail(new Error(expired ? "Bridge update installation timed out. Automatic retry paused; see bridge-update.log."
          : "Bridge update installation failed. Automatic retry paused; see bridge-update.log."), "Bridge update installation failed.");
      }, 500);
      this.installMonitor.unref();
    } catch (error) {
      this.fail(error, "Bridge update installation failed. Check for updates again and retry.");
    }
    return this.getStatus();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.installMonitor);
    this.controller?.abort();
    await this.pending;
  }
}

export interface InstallerChecks {
  installation?: () => string | undefined;
  serviceInstalled?: (config: string) => boolean;
}

export async function verifiedBridgeInstaller(file: string, status: BridgeUpdateStatus, checks: InstallerChecks = {}): Promise<{ file: string; directory: string; stopCustomProfile: boolean }> {
  const directory = (checks.installation ?? bridgeInstallation)();
  if (!directory || status.state !== "ready" || status.kind !== "installer" || !status.file || !status.release) throw new Error("No verified bridge installer is ready");
  const serviceInstalled = checks.serviceInstalled ?? ((config: string) => {
    const service = spawnSync("sc.exe", ["query", serviceName(config)], {
      windowsHide: true, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", timeout: 5000, maxBuffer: 64 * 1024,
    });
    // Windows Bun builds truncate 1060 (ERROR_SERVICE_DOES_NOT_EXIST) to 36.
    // Require sc.exe's numeric diagnostic too; exit 36 alone is not proof of absence.
    const missing = service.status === 1060 || (service.status === (1060 & 0xff)
      && /^\[SC\][^\r\n]*\b1060:/m.test(service.stdout ?? ""));
    if (service.error || (service.status !== 0 && !missing)) throw new Error("Cannot verify Windows service status before updating.");
    return service.status === 0;
  });
  for (const config of new Set([file, defaultConfigFile()])) {
    if (serviceInstalled(config)) throw new Error("Remove the registered Windows service from an administrator terminal before updating.");
  }
  const asset = status.release.assets[`${status.target}-setup`];
  // Verify again at handoff in case the staged file changed after download.
  if (!asset || fs.statSync(status.file).size !== asset.size) throw new Error("Bridge update failed its size check");
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(status.file)) hash.update(chunk);
  if (hash.digest("hex") !== asset.sha256) throw new Error("Bridge update failed its SHA-256 check");
  return { file: status.file, directory, stopCustomProfile: path.resolve(file).toLowerCase() !== path.resolve(defaultConfigFile()).toLowerCase() };
}

/** Run in the caller's desktop session, after verification and an explicit install action. */
export async function installBridgeUpdate(file: string, status: BridgeUpdateStatus, checks: InstallerChecks = {}): Promise<void> {
  const installer = await verifiedBridgeInstaller(file, status, checks);
  const release = status.release!;
  await launchWindowsUpdate(file, installer, { id: crypto.randomUUID(), channel: status.channel,
    version: release.version, buildNumber: release.buildNumber, target: status.target,
    sha256: release.assets[`${status.target}-setup`].sha256, state: "installing", startedAt: Date.now() });
}
