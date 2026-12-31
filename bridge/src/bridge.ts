import { chmod } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import type { AddressInfo } from "node:net";
import type { LoadedConfig } from "./config.js";
import { AgentRegistry } from "./backend/registry.js";
import { PushNotifier } from "./notify/ntfy.js";
import { LiveActivityPush } from "./notify/live-activity.js";
import path from "node:path";
import { expandHome, realPath } from "./util/paths.js";
import { DeviceStore } from "./server/auth.js";
import { PathGuard } from "./server/ext.js";
import { createHttpHandlers } from "./server/http.js";
import { UploadStore } from "./server/uploads.js";
import { pairingDirectory } from "./den/connection.js";
import { DenPublisher } from "./den/publisher.js";
import { SessionManager, type ManagerOptions } from "./session/manager.js";
import { SessionStore } from "./session/store.js";
import { AutoAcceptStore, baseAutoAcceptFromConfig } from "./session/auto-accept.js";
import { logger } from "./util/log.js";
import { tailscaleIPv4 } from "./util/tailscale.js";
import { termux } from "./util/termux.js";
import { TerminalManager } from "./terminal/manager.js";
import { AgentTerminals } from "./terminal/agent.js";
import { terminalDirectory } from "./terminal/tmux.js";
import { CpaUsageService, FileCpaSettingsStore } from "./server/cpa.js";
import { findWebRoot } from "./server/web.js";
import { UPLOAD_TIMEOUT_MS } from "./server/uploads.js";
import { DesktopManager } from "./remote-desktop/manager.js";
import type { BackendFactory } from "./remote-desktop/protocol.js";
import { gatewayRegistration, type GatewayManifest } from "./remote-desktop/gateway-config.js";
import { desktopHelper } from "./remote-desktop/native.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { listenPrivateHttp, type PrivateHttpListener } from "./remote-desktop/private-http.js";
import { MemoryService } from "./memory/service.js";
import { Recall } from "./memory/recall.js";
import type { BridgeUpdater } from "./updater.js";
import { McpServer } from "./mcp/server.js";
import { credentialDirectory } from "./companion/providers.js";
import { CompanionService } from "./companion/service.js";
import { COMPANION_AGENT_ID } from "./companion/backend.js";
import { Subbridges } from "./subbridge/network.js";
import { peerDirectory } from "./subbridge/identity.js";
import { AgentAdmin } from "./agents/manage.js";
import type { AgentInstaller } from "./agents/install.js";
import type { AgentAutoUpdater } from "./agents/auto-update.js";
import { TermuxCapabilities } from "./termux/capabilities.js";

const log = logger("bridge");

export interface BridgeOptions {
  /** Automatically check and install a verified bridge update after startup. */
  autoUpdate?: boolean;
  /** Override `listen.hosts` (tests use 127.0.0.1). */
  hosts?: string[];
  /** Override `listen.port` (0 = random). */
  port?: number;
  agentStartTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Override the public Flutter web asset directory. */
  webRoot?: string;
  desktopBackendFactory?: BackendFactory;
  /** Private user bridge endpoint when the system gateway owns the public port. */
  gatewayPipe?: string;
  /** Runtime-owned updater used to report automatic bridge updates to clients. */
  updater?: BridgeUpdater;
  /** Runtime-owned ACP installer shared between CLI/tray and in-app RPC. */
  installer?: AgentInstaller;
  /** Runtime-owned ACP auto-updater shared between CLI/tray and in-app RPC. */
  agentUpdater?: AgentAutoUpdater;
  /** Optional Termux capability controller (auto-created on Termux; injectable in tests). */
  termuxCapabilities?: TermuxCapabilities;
  /** Tests stand in for a running Claude desktop app. */
  claudeProcessAlive?: (pid: number) => boolean;
  /** Tests stand in for ending the desktop app's process for a chat. */
  endClaudeProcess?: ManagerOptions["endClaudeProcess"];
  /** Overrides for the memory service; tests point it away from the real homes. */
  memory?: Partial<ConstructorParameters<typeof MemoryService>[0]>;
  /** How often open chats are checked for turns taken in another app; 0 turns the check off. */
  followMs?: number;
}

export interface Bridge {
  subbridges: Subbridges;
  webRoot?: string;
  manager: SessionManager;
  den: DenPublisher;
  registry: AgentRegistry;
  agentAdmin: AgentAdmin;
  termuxCapabilities?: TermuxCapabilities;
  companion: CompanionService;
  memory?: MemoryService;
  devices: DeviceStore;
  notifier: PushNotifier;
  /** Addresses actually listening, e.g. ["127.0.0.1:7860", "100.64.0.10:7860"]. */
  addresses(): string[];
  port(): number;
  /** Move listeners without stopping agents, sessions, or existing client connections. */
  activateDesktopGateway(): Promise<void>;
  stop(): Promise<void>;
}

export async function startBridge(loaded: LoadedConfig, opts: BridgeOptions = {}): Promise<Bridge> {
  const { config, home, dataDir } = loaded;
  // Pin all starts, restarts and retries, including legacy "auto" configs.
  if (termux) opts = { ...opts, hosts: ["127.0.0.1"], updater: undefined };
  let gateway = gatewayRegistration(loaded.file);
  opts = { ...opts, gatewayPipe: opts.gatewayPipe ?? gateway?.backendPipe };
  const webRoot = opts.webRoot ?? findWebRoot();
  const store = new SessionStore(dataDir);
  const devices = new DeviceStore(home);
  // The registry and the manager reference each other through the handler interface.
  let manager!: SessionManager;
  let agentTerminals: AgentTerminals | undefined;
  let memory: MemoryService | undefined;
  const subbridges = new Subbridges(home, devices, {
    describe: () => ({
      agents: registry.describe(), activeSessions: manager.activeSessionCount,
      delegate: config.mcp.enabled && config.mcp.conversations && !!manager.mcp,
    }),
    delegate: (id, payload) => manager.peerConversation(id, payload),
    terminal: termux ? undefined : (id, generation, grantId, payload) => {
      agentTerminals ??= new AgentTerminals(guard,
        (peer, epoch, grant) => subbridges.permitsTerminal(peer, epoch, grant));
      return manager.peerTerminal(agentTerminals, id, generation, grantId, payload);
    },
    endTerminals: id => agentTerminals?.revoke(id),
    revoked: id => manager.revokeDelegationsTo(id),
    memory: {
      serves: id => memory?.serves(id) ?? false,
      answer: (id, payload) => memory!.peer(id, payload),
      unlinked: id => memory?.unlinked(id),
    },
  });
  const companion = new CompanionService(loaded, os.hostname(), opts.fetchImpl);
  // The companion runs inside the bridge; it is never written to `agents` in the config.
  const agentConfigs = CompanionService.wanted(loaded) && !config.agents[COMPANION_AGENT_ID]
    ? { ...config.agents, [COMPANION_AGENT_ID]: companion.agentConfig() }
    : config.agents;
  const registry = new AgentRegistry(
    agentConfigs,
    {
      onUpdate: (a, p) => manager.onUpdate(a, p),
      onPermission: (a, p, s) => manager.onPermission(a, p, s),
      onElicitation: (a, p, s) => manager.onElicitation(a, p, s),
      onExit: (a, g, d) => manager.onExit(a, g, d),
      onBackendLost: (a) => manager.onBackendLost(a),
      onHistoryReset: (a, id, updates) => manager.onHistoryReset(a, id, updates),
      onSessionState: (a, id, state) => manager.onSessionState(a, id, state),
      onSessionError: (a, id, message) => manager.onSessionError(a, id, message),
      agentInstructions: (a) => manager.agentInstructions(a),
    },
    dataDir,
    opts.agentStartTimeoutMs,
    { companion: (id, _cfg, handlers) => companion.createBackend(id, handlers) },
  );
  companion.registry = registry;
  const autoAccept = new AutoAcceptStore(dataDir, baseAutoAcceptFromConfig(config));
  manager = new SessionManager(registry, store, {
    idleSessionCloseMs: config.idleSessionCloseMinutes * 60_000,
    idleAgentStopMs: config.idleAgentStopMinutes * 60_000,
    hostName: os.hostname(),
    claudeProcessAlive: opts.claudeProcessAlive,
    endClaudeProcess: opts.endClaudeProcess,
    followMs: opts.followMs,
    runtime: config.runtime,
    autoAccept,
  });
  manager.peers = subbridges;
  if (config.memory.enabled) {
    const agentName = (id: string) => registry.has(id) ? registry.get(id).config.name : undefined;
    try {
      memory = new MemoryService({ dataDir, hostName: os.hostname(), sessions: store, agents: agentConfigs, companion: companion.memory, live: id => manager.liveMeta(id), agentName,
        native: config.memory.native, fetchImpl: opts.fetchImpl, distill: text => companion.lessons(text), ...opts.memory });
      memory.peers = subbridges;
      memory.onChanged = what => manager.broadcastMemoryChanged(what);
      manager.memory = memory;
      manager.recall = new Recall(memory, () => registry.describe().map(({ id, name }) => ({ id, name })));
    } catch (error) { log.error("memory is unavailable; chats work without it", error); } // For example a Node without SQLite.
  }
  const cpa = new CpaUsageService(opts.fetchImpl, Date.now, new FileCpaSettingsStore(dataDir));
  manager.cpa = cpa;
  cpa.onQuotaRecovered = (provider) => { void manager.continueQuotaBlocked(provider); };
  cpa.startAutoRefresh();
  const notifier = new PushNotifier(config.notifications.ntfy, () => manager.clientCount > 0, opts.fetchImpl);
  manager.notifier = notifier;
  const liveConfig = config.notifications.liveActivity;
  const liveActivity = new LiveActivityPush(liveConfig ? { ...liveConfig,
    privateKeyPath: path.resolve(home, expandHome(liveConfig.privateKeyPath)) } : undefined,
    (id) => devices.list().some((d) => d.id === id), (id) => manager.activitySnapshot(id));
  manager.liveActivity = liveActivity;
  let mcp: McpServer | undefined;
  if (config.mcp.enabled) {
    mcp = new McpServer(manager, { hostName: os.hostname(), ...config.mcp });
    // Agents work without the bridge's tools; a busy loopback must not stop the bridge.
    try { await mcp.start(); manager.mcp = mcp; }
    catch (err) { log.warn(`agents will not get codeaw tools: ${(err as Error).message}`); mcp = undefined; }
  }
  const den = new DenPublisher(home, () => registry.ids(), id => manager.denRun(id), opts.fetchImpl);
  manager.start();
  memory?.start();
  companion.manager = manager;
  manager.onBridgeEvent = (ev) => companion.onBridgeEvent(ev);
  if (CompanionService.wanted(loaded)) companion.start();
  const uploads = new UploadStore(dataDir);
  uploads.prune();
  const pruneUploads = setInterval(() => uploads.prune(), 12 * 60 * 60_000);
  pruneUploads.unref();
  const guard = new PathGuard(() => config.workspaces, () => manager.knownCwds(), () => config.filesystem.allowAllPaths, () => [uploads.dir],
    (file) => manager.isShared(file), [pairingDirectory(realPath(home)), credentialDirectory(realPath(home)),
      ...["devices.json", "pairing.json"].map(file => realPath(path.join(home, file))),
      peerDirectory(realPath(home)), terminalDirectory(realPath(home))]);
  manager.pathGuard = guard;
  const terminals = new TerminalManager(guard, config.terminal?.tmux ? {
    home, bridgeId: subbridges.bridgeId, authorized: id => devices.list().some(device => device.id === id),
  } : undefined);
  const desktop = new DesktopManager({ devices, enabled: () => config.remoteDesktop.enabled,
    backendFactory: opts.desktopBackendFactory, ...(opts.desktopBackendFactory ? { available: () => true } : {}) });
  const agentAdmin = new AgentAdmin({
    file: loaded.file,
    installer: opts.installer,
    agentUpdater: opts.agentUpdater,
    registry: () => registry,
    onAgentsChanged: () => manager.broadcastAgentsChanged(),
  });
  const termuxCapabilities = opts.termuxCapabilities ?? (termux ? new TermuxCapabilities({ file: loaded.file }) : undefined);
  const handlers = createHttpHandlers({ manager, registry, guard, notifier, terminals, cpa, devices, store, uploads, hostName: os.hostname(), webRoot, desktop, bridgeUpdater: opts.updater, companion,
    agentAdmin, termuxCapabilities, subbridges, advertise: () => ({ port, url: config.subbridgeUrl }) });

  const servers = new Map<string, PrivateHttpListener>();
  const draining = new Set<PrivateHttpListener>();
  const binding = new Set<string>();
  let stopping: Promise<void> | undefined;
  let retry: NodeJS.Timeout | undefined;
  let port = opts.port ?? config.listen.port;

  const listen = (host: string, target = servers) =>
    new Promise<void>((resolve, reject) => {
      binding.add(host);
      const server = http.createServer({ requestTimeout: UPLOAD_TIMEOUT_MS }, handlers.onRequest);
      server.on("upgrade", handlers.onUpgrade);
      server.once("error", (err) => { binding.delete(host); reject(err); });
      server.listen(port, host, () => {
        server.removeAllListeners("error");
        server.on("error", (err) => log.warn(`listener ${host}: ${err.message}`));
        binding.delete(host);
        if (stopping) { server.close(() => reject(new Error("Bridge is stopping"))); return; }
        port = (server.address() as AddressInfo).port;
        target.set(host, server);
        log.info(`listening on ${host}:${port}`);
        resolve();
      });
    });

  const wanted = (): string[] => {
    if (opts.hosts) return opts.hosts;
    if (config.listen.hosts !== "auto") return config.listen.hosts;
    const ts = tailscaleIPv4();
    return ts ? ["127.0.0.1", ts] : ["127.0.0.1"];
  };

  const stop = (): Promise<void> => stopping ??= (async () => {
    subbridges.stop();
    if (retry) clearInterval(retry);
    clearInterval(pruneUploads);
    den.stop();
    notifier.dispose();
    cpa.stop();
    liveActivity.dispose();
    await desktop.dispose();
    await agentTerminals?.dispose();
    await terminals.dispose();
    await handlers.close();
    await Promise.all([...servers.values(), ...draining].map((server) => new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    })));
    await companion.stop();
    await agentAdmin.stop();
    await manager.shutdown();
    await memory?.stop();
    await registry.stopAll();
    await mcp?.stop();
  })();

  const listenPipe = async (pipe: string, registration?: GatewayManifest) => {
    return listenPrivateHttp(pipe, handlers.onRequest, handlers.onUpgrade, async () => {
      if (process.platform !== "win32") {
        await chmod(pipe, 0o600);
      } else if (registration) {
        const helper = desktopHelper(); if (!helper) throw new Error("Desktop helper is required to protect the backend pipe");
        await promisify(execFile)(helper, ["--protect-pipe", pipe, registration.ownerSid], { windowsHide: true, timeout: 10_000 });
      }
    });
  };

  const startRetry = () => {
    if (opts.gatewayPipe || opts.hosts || config.listen.hosts !== "auto") return;
    retry = setInterval(() => {
      for (const host of wanted()) {
        if (!stopping && !servers.has(host) && !binding.has(host)) listen(host).catch((err) => log.warn(`cannot listen on ${host}: ${(err as Error).message}`));
      }
    }, 30_000);
    retry.unref();
  };

  const activateDesktopGateway = async () => {
    const next = gatewayRegistration(loaded.file);
    const pipe = next?.backendPipe;
    if (pipe === opts.gatewayPipe) return;
    if (stopping) throw new Error("Bridge is stopping");
    if (retry) { clearInterval(retry); retry = undefined; }
    const prepared = new Map<string, PrivateHttpListener>();
    try {
      if (pipe) prepared.set(pipe, await listenPipe(pipe, next));
      else for (const host of wanted()) {
        try { await listen(host, prepared); }
        catch (error) {
          if (!opts.hosts && config.listen.hosts === "auto" && host !== "127.0.0.1") log.warn(`cannot listen on ${host} yet: ${(error as Error).message}`);
          else throw error;
        }
      }
    } catch (error) {
      for (const server of prepared.values()) { server.closeAllConnections?.(); server.close(); }
      startRetry();
      throw error;
    }
    // Stop accepting on old endpoints, but let live ACP connections and jobs continue.
    for (const server of servers.values()) {
      draining.add(server);
      server.close(() => draining.delete(server));
      server.closeIdleConnections?.();
    }
    servers.clear();
    for (const [endpoint, server] of prepared) servers.set(endpoint, server);
    gateway = next;
    opts = { ...opts, gatewayPipe: pipe };
    startRetry();
  };

  try {
    if (opts.gatewayPipe) {
      servers.set(opts.gatewayPipe, await listenPipe(opts.gatewayPipe, gateway));
    }
    for (const host of opts.gatewayPipe ? [] : wanted()) {
      try { await listen(host); }
      catch (err) {
        // A Tailscale adapter may be present before its address is ready at boot.
        if (!opts.hosts && config.listen.hosts === "auto" && host !== "127.0.0.1") {
          log.warn(`cannot listen on ${host} yet: ${(err as Error).message}`);
        } else throw err;
      }
    }
    if (!servers.size) throw new Error("No listen hosts configured");
  } catch (err) { await stop(); throw err; }

  // Tailscale may come up after us (boot, VPN reconnect): keep trying to bind its address.
  startRetry();
  subbridges.start();
  void den.refresh();

  return {
    subbridges,
    den,
    webRoot,
    manager,
    registry,
    agentAdmin,
    termuxCapabilities,
    companion,
    memory,
    devices,
    notifier,
    addresses: () => (gateway ? wanted() : [...servers.keys()]).map((h) => `${h}:${port}`),
    port: () => port,
    stop,
    activateDesktopGateway,
  };
}
