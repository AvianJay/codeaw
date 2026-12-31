import path from "node:path";
import fs from "node:fs";
import type net from "node:net";
import { loadConfig, type LoadedConfig } from "../config.js";
import { startBridge, type Bridge, type BridgeOptions } from "../bridge.js";
import { serveControl, type ControlRequest } from "./control.js";
import { createAppLaunch, createPairing } from "./pairing.js";
import { desktopSettings, saveDesktopSettings } from "./settings.js";
import { loginStartupEnabled, setLoginStartup } from "./autostart.js";
import { AgentInstaller, registerDetectedAgents, registerInstalledAgent } from "../agents/install.js";
import { AgentAutoUpdater } from "../agents/auto-update.js";
import { BridgeUpdater, verifiedBridgeInstaller } from "../updater.js";
import { VERSION, BUILD_NUMBER, UPDATE_CHANNEL } from "../version.js";
import { manageDesktopService } from "../remote-desktop/service.js";
import { logger } from "../util/log.js";
import { termux } from "../util/termux.js";
export type DesktopPage = "pair" | "settings" | "devices" | "agents" | "updates";

const log = logger("runtime");

export class BridgeRuntime {
  bridge?: Bridge;
  state = "starting";
  private server?: net.Server;
  private page?: DesktopPage;
  private lastTrayPoll = 0;
  private notices = new Map<string, { message: string; expires: number; relevant?: () => boolean }>();
  private queue: Promise<unknown> = Promise.resolve();
  private stopping?: Promise<void>;
  private automaticUpdate?: Promise<void>;
  private readonly autoUpdate: boolean;
  readonly installer: AgentInstaller;
  readonly updater: BridgeUpdater;
  readonly agentUpdater: AgentAutoUpdater;

  constructor(public loaded: LoadedConfig, private options: BridgeOptions = {}, private onQuit: () => void = () => undefined) {
    this.installer = new AgentInstaller(loaded.file, (agent) => this.serialize(async () => {
      registerInstalledAgent(loaded.file, agent);
      await this.bridge?.agentAdmin.syncAllLiveAgents();
    }));
    this.updater = new BridgeUpdater(loaded.file);
    this.autoUpdate = !termux && (options.autoUpdate ?? true);
    this.agentUpdater = new AgentAutoUpdater(loaded.file, {
      live: () => this.state === "running" ? this.bridge : undefined,
      commit: (agent) => this.serialize(async () => registerInstalledAgent(loaded.file, agent)),
    });
    this.options = { ...options, updater: this.updater, installer: this.installer, agentUpdater: this.agentUpdater };
  }

  async start(): Promise<void> {
    this.server = await serveControl(this.loaded.file, (request) => this.handle(request));
    try {
      this.bridge = await startBridge(this.loaded, this.options);
      this.state = "running";
      if (this.autoUpdate) {
        this.automaticUpdate = this.runAutomaticUpdate();
        this.agentUpdater.start();
      }
    }
    catch (err) { await this.stop(); throw err; }
  }

  private async runAutomaticUpdate(): Promise<void> {
    try {
      const status = await this.updater.autoInstall();
      if (status.state === "error") log.warn(status.message);
    } catch (error) {
      log.warn(`automatic bridge update failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  status() {
    return { state: this.state, pid: process.pid, version: VERSION, buildNumber: BUILD_NUMBER, channel: UPDATE_CHANNEL,
      port: this.bridge?.port(), addresses: this.bridge?.addresses() ?? [],
      clients: this.bridge?.manager.clientCount ?? 0, devices: this.bridge?.devices.list().length ?? 0,
      configFile: this.loaded.file, logFile: path.join(this.loaded.home, "bridge.log"),
      agents: this.bridge?.registry.describe().map(({ id, name, status }) => ({ id, name, status })) ?? [] };
  }

  openDesktop(page?: DesktopPage): void {
    if (!["win32", "darwin", "linux"].includes(process.platform)) throw new Error("No desktop helper for this platform");
    this.page = page;
  }

  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = this.queue.then(action);
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** Avoid device-store reads, agent discovery and registry queries on the tray heartbeat. */
  private trayPoll() {
    const page = this.page;
    this.page = undefined;
    this.lastTrayPoll = Date.now();
    const manager = this.bridge?.manager;
    if (manager) {
      manager.desktopNotice ??= (sessionId, kind, relevant) => {
        if (manager.clientCount || Date.now() - this.lastTrayPoll > 6000) return;
        const message = { permission: "需要你的批准", turn_end: "回合已完成", error: "回合發生錯誤", message: "Agent 有訊息給你" }[kind];
        this.notices.set(sessionId, { message, relevant, expires: Date.now() + 30_000 });
        if (this.notices.size > 8) this.notices.delete(this.notices.keys().next().value!);
      };
    }
    // Connected clients handle their own detailed notifications. Never replay
    // old events on reconnect or after a desktop has been asleep.
    if (!manager || manager.clientCount) this.notices.clear();
    let notice;
    for (const [sessionId, entry] of this.notices) {
      this.notices.delete(sessionId);
      if (entry.expires > Date.now() && (!entry.relevant || entry.relevant())) {
        notice = { sessionId, message: entry.message };
        break;
      }
    }
    return { state: this.state, port: this.bridge?.port(), clients: manager?.clientCount ?? 0, page, notice };
  }

  async restart(loaded = loadConfig(this.loaded.file)): Promise<void> {
    this.state = "restarting";
    await this.bridge?.stop();
    this.notices.clear();
    this.bridge = undefined;
    try { this.bridge = await startBridge(loaded, this.options); this.loaded = loaded; this.state = "running"; }
    catch (err) { this.state = "error"; throw err; }
  }

  private async handle(request: ControlRequest): Promise<unknown> {
    if (termux && !["status", "pair", "pairingStatus", "stop", "restart", "devices", "revoke",
      "denStatus", "denRefresh", "denRuns",
      "agentCatalog", "detectAgents", "installAgent", "installerStatus", "agentUpdateStatus", "checkAgentUpdates",
      "autostart", "setAutostart"].includes(request.command)) {
      throw new Error("This control is unavailable on Termux");
    }
    switch (request.command) {
      case "status": return this.status();
      // Local IPC only. Pairing and selection edits never traverse an HTTP
      // listener, a model tool, or the generic ACP command dispatcher.
      case "denStatus": return this.bridge?.den.status();
      case "denRefresh": {
        if (!this.bridge) throw new Error("Bridge is not running");
        const den = this.bridge.den;
        await den.refresh();
        return den.status();
      }
      case "denRuns": {
        if (!this.bridge) throw new Error("Bridge is not running");
        const manager = this.bridge.manager;
        if (typeof request.runId === "string") return manager.denRun(request.runId);
        return manager.listRuns({ all: true }).runs.map(({ runId, kind, state, updatedAt }) => ({ runId, kind, state, updatedAt }));
      }
      case "poll": { const page = this.page; this.page = undefined; return { ...this.status(), page }; }
      case "trayPoll": return this.trayPoll();
      case "show": {
        if (request.page !== undefined && !["pair", "settings", "devices", "agents", "updates"].includes(String(request.page))) throw new Error("Unknown desktop page");
        this.openDesktop(request.page as DesktopPage | undefined);
        return this.status();
      }
      case "pair": {
        if (!this.bridge || this.state !== "running") throw new Error("Bridge is not running");
        return createPairing(this.loaded.home, this.bridge.port(), this.bridge.addresses());
      }
      case "desktopApp":
      case "app": {
        if (!this.bridge || this.state !== "running") throw new Error("Bridge is not running");
        if (request.command === "app" && (!this.bridge.webRoot || !fs.existsSync(path.join(this.bridge.webRoot, "index.html")))) throw new Error("Web app not found. Run npm run build:web in bridge, or install a release with its web folder.");
        const launch = createAppLaunch(this.loaded.home, this.bridge.port(), this.bridge.addresses());
        if (request.command === "desktopApp" && typeof request.session === "string" && request.session) {
          const url = new URL(launch.url);
          url.searchParams.set("session", request.session);
          launch.url = url.toString();
        }
        return launch;
      }
      case "settings": return desktopSettings(loadConfig(this.loaded.file));
      case "installDesktopService": await manageDesktopService(this.loaded.file, "install"); return this.status();
      case "uninstallDesktopService": await manageDesktopService(this.loaded.file, "uninstall"); return this.status();
      case "activateDesktopGateway": return this.serialize(async () => {
        if (!this.bridge || this.state !== "running") throw new Error("Bridge is not running");
        await this.bridge.activateDesktopGateway();
        return this.status();
      });
      case "agentCatalog": return this.installer.list(request.refresh === true);
      case "detectAgents": return this.serialize(async () => registerDetectedAgents(this.loaded.file));
      case "installAgent": {
        if (typeof request.id !== "string") throw new Error("Missing agent id");
        return this.installer.start(request.id);
      }
      case "installerStatus": return this.installer.getStatus();
      case "agentUpdateStatus": return this.agentUpdater.status();
      case "checkAgentUpdates": void this.agentUpdater.run(true); return this.agentUpdater.status();
      case "updaterStatus": return this.updater.getStatus();
      case "checkUpdate": return this.updater.check();
      case "setUpdateChannel": return this.updater.setChannel(request.channel);
      case "prepareBridgeUpdate": return this.updater.prepare(request.kind);
      case "bridgeUpdateInstaller": return verifiedBridgeInstaller(this.loaded.file, this.updater.getStatus());
      case "installBridgeUpdate": return this.updater.install();
      case "autostart": return { enabled: await loginStartupEnabled(this.loaded.file) };
      case "setAutostart": {
        if (typeof request.enabled !== "boolean") throw new Error("Missing startup preference");
        await setLoginStartup(this.loaded.file, request.enabled);
        return { enabled: request.enabled };
      }
      case "pairingStatus": {
        if (typeof request.code !== "string") throw new Error("Missing pairing code");
        return { pending: this.bridge?.devices.isPairingCodePending(request.code) ?? false };
      }
      case "saveSettings": return this.serialize(async () => {
        const previous = this.loaded;
        const options = this.options;
        const saved = saveDesktopSettings(this.loaded.file, request.settings);
        // A saved listen port becomes effective even if startup had a CLI port override.
        this.options = { ...this.options, port: undefined };
        try { await this.restart(saved.loaded); }
        catch {
          saved.restore();
          this.options = options;
          await this.restart(previous);
          throw new Error("Cannot start with these settings. Previous settings were restored (check the port is free).");
        }
        return this.status();
      });
      case "devices": return this.bridge?.devices.list().map(({ tokenHash: _secret, ...device }) => device) ?? [];
      case "revoke": {
        if (typeof request.id !== "string") throw new Error("Missing device id");
        return { revoked: this.bridge?.devices.revoke(request.id) ?? false };
      }
      case "restart": return this.serialize(async () => { await this.restart(); return this.status(); });
      case "stop": {
        setTimeout(() => this.onQuit(), 100);
        return { stopping: true };
      }
      default: throw new Error("Unknown control command");
    }
  }

  stop(): Promise<void> {
    return this.stopping ??= (async () => {
      await this.installer.stop();
      await this.agentUpdater.stop();
      await this.updater.stop();
      await this.automaticUpdate?.catch(() => undefined);
      await this.serialize(async () => {
        this.state = "stopping";
        await this.bridge?.stop();
        this.bridge = undefined;
        await new Promise<void>((resolve) => this.server ? this.server.close(() => resolve()) : resolve());
        this.state = "stopped";
      });
    })();
  }
}
