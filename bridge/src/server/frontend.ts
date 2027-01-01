import crypto from "node:crypto";
import * as acp from "@agentclientprotocol/sdk";
import type { AgentRegistry } from "../backend/registry.js";
import type { PushNotifier } from "../notify/ntfy.js";
import type { ClientHandle, SessionManager } from "../session/manager.js";
import { logger } from "../util/log.js";
import { createDirectory, gitDiff, gitStatus, listDir, readFile, searchFiles, type PathGuard } from "./ext.js";
import type { TerminalManager } from "../terminal/manager.js";
import { CpaUsageService } from "./cpa.js";
import { codeawMeta } from "../session/types.js";
import { agentAuthRequired } from "../backend/authentication.js";
import { bridgeUpdateClientStatus, type BridgeUpdater } from "../updater.js";
import type { CompanionService } from "../companion/service.js";
import { PortraitJobs } from "../companion/portraits.js";
import type { AgentAdmin } from "../agents/manage.js";
import { memoryErrorData, memoryRpc } from "../memory/rpc.js";
import { MemoryError } from "../memory/store.js";
import type { TermuxCapabilities } from "../termux/capabilities.js";

const log = logger("client");

export interface FrontendDeps {
  manager: SessionManager;
  registry: AgentRegistry;
  guard: PathGuard;
  notifier: PushNotifier;
  terminals: TerminalManager;
  cpa?: CpaUsageService;
  bridgeUpdater?: BridgeUpdater;
  companion?: CompanionService;
  agentAdmin?: AgentAdmin;
  termuxCapabilities?: TermuxCapabilities;
}

const passthrough = (params: unknown) => (params ?? {}) as Record<string, any>;

/**
 * One app connection. Owns an ACP AgentApp (the SDK handles JSON-RPC framing and
 * validation); every handler delegates to the shared SessionManager.
 */
export class FrontendConnection implements ClientHandle {
  readonly id = "c_" + crypto.randomBytes(5).toString("hex");
  foreground = true;
  activeSessionId?: string;
  notices = false;
  readonly app: acp.AgentApp;
  private ctx?: acp.AgentContext;
  private chain: Promise<void> = Promise.resolve();
  private readonly unsubscribeBridgeUpdate?: () => void;
  private disposed = false;
  private readonly portraits = new PortraitJobs();

  constructor(
    readonly deviceName: string,
    private readonly deps: FrontendDeps,
    private readonly deviceId: string,
    private readonly isLocalDevice = true,
  ) {
    const { manager } = deps;
    const cpa = deps.cpa ?? new CpaUsageService();
    const cpaResult = async (query: Promise<unknown>) => {
      try { return await query; }
      catch (error) { throw acp.RequestError.invalidParams(undefined, error instanceof Error ? error.message : "CPA 查詢失敗"); }
    };
    const companionCall = async <T>(run: (c: CompanionService) => T | Promise<T>): Promise<T> => {
      if (!deps.companion) throw acp.RequestError.methodNotFound("_codeaw/companion");
      try { return await run(deps.companion); }
      catch (error) { throw acp.RequestError.invalidParams(undefined, error instanceof Error ? error.message : "Companion request failed"); }
    };
    const agentAdminCall = async <T>(run: (admin: AgentAdmin) => T | Promise<T>): Promise<T> => {
      if (!deps.agentAdmin) throw acp.RequestError.methodNotFound("_codeaw/agents/manage");
      if (!this.isLocalDevice) throw acp.RequestError.invalidRequest(undefined, "Agent management requires a locally paired device");
      try { return await run(deps.agentAdmin); }
      catch (error) { throw acp.RequestError.invalidParams(undefined, error instanceof Error ? error.message : "Agent management request failed"); }
    };
    const termuxCall = async <T>(run: (t: TermuxCapabilities) => T | Promise<T>): Promise<T> => {
      if (!deps.termuxCapabilities) throw acp.RequestError.methodNotFound("_codeaw/termux");
      if (!this.isLocalDevice) throw acp.RequestError.invalidRequest(undefined, "Termux controls require a locally paired device");
      try { return await run(deps.termuxCapabilities); }
      catch (error) { throw acp.RequestError.invalidParams(undefined, error instanceof Error ? error.message : "Termux request failed"); }
    };
    const bind = <T extends { client: acp.AgentContext }>(ctx: T): T => {
      this.ctx ??= ctx.client;
      return ctx;
    };
    if (deps.bridgeUpdater) {
      this.unsubscribeBridgeUpdate = deps.bridgeUpdater.subscribe((status) => {
        void this.notify("_codeaw/bridge/update", bridgeUpdateClientStatus(status));
      });
    }
    this.app = acp
      .agent({ name: "codeaw-bridge" })
      .onConnect((conn) => {
        this.ctx ??= conn.client;
        manager.addClient(this);
        void conn.closed.finally(() => this.dispose());
      })
      .onRequest("initialize", (ctx) => {
        bind(ctx);
        const response = manager.initializeResponse() as acp.InitializeResponse & {
          _meta?: Record<string, unknown>;
        };
        if (deps.bridgeUpdater) {
          const meta = (response._meta ?? {}) as Record<string, unknown>;
          const codeaw = (meta.codeaw ?? {}) as Record<string, unknown>;
          response._meta = { ...meta, codeaw: {
            ...codeaw,
            bridgeUpdate: bridgeUpdateClientStatus(deps.bridgeUpdater.getStatus()),
          } };
        }
        if (deps.companion) {
          const meta = (response._meta ?? {}) as Record<string, unknown>;
          const codeaw = (meta.codeaw ?? {}) as Record<string, unknown>;
          const c = deps.companion;
          response._meta = { ...meta, codeaw: { ...codeaw, companion: {
            supported: true, enabled: c.enabled, configured: !!c.config.apiKey, agentId: "companion",
            orchestratorSession: true,
            name: c.config.persona.name, ...(c.config.persona.petId ? { petId: c.config.persona.petId } : {}),
            ...(c.homeSessionId() ? { homeSessionId: c.homeSessionId() } : {}),
          } } };
        }
        {
          const meta = (response._meta ?? {}) as Record<string, unknown>;
          const codeaw = (meta.codeaw ?? {}) as Record<string, unknown>;
          response._meta = {
            ...meta,
            codeaw: {
              ...codeaw,
              agentManagement: !!deps.agentAdmin && this.isLocalDevice,
              termux: !!deps.termuxCapabilities && this.isLocalDevice,
            },
          };
        }
        return response;
      })
      .onRequest("authenticate", () => ({}))
      .onRequest("session/new", (ctx) => this.flushed(manager.newSession(this, {
        ...bind(ctx).params,
        cwd: codeawMeta(ctx.params).projectless === true ? "" : deps.guard.directory(ctx.params.cwd),
      })))
      .onRequest("session/load", (ctx) => this.flushed(manager.loadSession(this, bind(ctx).params)))
      .onRequest("session/resume", (ctx) => this.flushed(manager.resumeSession(this, bind(ctx).params)))
      .onRequest("session/list", (ctx) => manager.listSessions(this, bind(ctx).params))
      .onRequest("session/prompt", (ctx) => this.flushed(manager.prompt(this, bind(ctx).params)))
      .onRequest("session/set_config_option", (ctx) => this.flushed(manager.setConfigOption(this, bind(ctx).params)))
      .onRequest("session/set_mode", (ctx) => this.flushed(manager.setMode(this, bind(ctx).params)))
      .onRequest("session/close", (ctx) => this.flushed(manager.closeSession(this, bind(ctx).params)))
      .onRequest("session/delete", (ctx) => this.flushed(manager.deleteSession(this, bind(ctx).params)))
      .onNotification("session/cancel", (ctx) => manager.cancel(this, bind(ctx).params))
      .onNotification("_codeaw/client/state", passthrough, (ctx) => manager.setClientState(this, ctx.params))
      .onNotification("_codeaw/session/detach", passthrough, (ctx) => manager.detach(this, ctx.params.sessionId))
      .onRequest("_codeaw/inbox/list", passthrough, () => manager.inbox())
      .onRequest("_codeaw/inbox/respond", passthrough, ctx => manager.respond(this, ctx.params))
      .onRequest("_codeaw/inbox/reconcile", passthrough, ctx => manager.reconcile(ctx.params))
      .onRequest("_codeaw/runs/get", passthrough, ctx => manager.runDetails(ctx.params))
      .onRequest("_codeaw/runs/cancel", passthrough, ctx => manager.cancelRun(ctx.params, true))
      .onRequest("_codeaw/runs/list", passthrough, (ctx) => manager.listRuns(ctx.params))
      .onRequest("_codeaw/runs/events", passthrough, (ctx) => manager.runEvents(ctx.params))
      .onRequest("_codeaw/agents/list", passthrough, () => ({ agents: deps.registry.describe() }))
      .onRequest("_codeaw/agents/authenticate", passthrough, async (ctx) => {
        const { agentId, methodId } = ctx.params;
        if (typeof agentId !== "string" || typeof methodId !== "string") {
          throw acp.RequestError.invalidParams(undefined, "agentId and methodId are required");
        }
        const agent = deps.registry.get(agentId);
        await agent.ensureStarted();
        const methods = agent.describe().authMethods ?? [];
        if (!methods.some((method) => method.id === methodId)) {
          throw acp.RequestError.invalidParams(undefined, "Choose an advertised protocol authentication method");
        }
        try {
          await agent.request("authenticate", { methodId }, { cancellationSignal: ctx.signal });
        } catch {
          if (ctx.signal.aborted) throw acp.RequestError.requestCancelled();
          throw agentAuthRequired(agentId, methods, true);
        }
        return { agent: agent.describe() };
      })
      .onRequest("_codeaw/cpa/accounts", passthrough, (ctx) => cpaResult(cpa.accounts(ctx.params)))
      .onRequest("_codeaw/cpa/quota", passthrough, (ctx) => cpaResult(cpa.quota(ctx.params)))
      .onRequest("_codeaw/cpa/status", passthrough, () => cpa.status())
      .onRequest("_codeaw/cpa/configure", passthrough, (ctx) => cpaResult(Promise.resolve(cpa.configure(ctx.params))))
      .onRequest("_codeaw/cpa/forget", passthrough, () => cpa.forget())
      .onRequest("_codeaw/companion/models", passthrough, ctx => companionCall(c => c.discoverModels(ctx.params)))
      .onRequest("_codeaw/companion/provisionCpa", passthrough, ctx => companionCall(c => c.provisionCpa(cpa.companionProvisioner(ctx.params))))
      .onRequest("_codeaw/companion/get", passthrough, () => companionCall((c) => ({ ...c.info(), pets: c.pets(), cpaEndpoint: cpa.status().endpoint })))
      .onRequest("_codeaw/companion/configure", passthrough, (ctx) => companionCall((c) => ({ ...c.configure(ctx.params.settings ?? {}), pets: c.pets(), cpaEndpoint: cpa.status().endpoint })))
      .onRequest("_codeaw/companion/home", passthrough, () => companionCall(async (c) => {
        if (!c.enabled) throw new Error("Turn on the companion first");
        return { sessionId: await c.ensureHome() };
      }))
      .onRequest("_codeaw/companion/tools/list", passthrough, () => companionCall(c => c.catalog()))
      .onRequest("_codeaw/companion/skills/list", passthrough, () => companionCall(c => ({ skills: c.listSkills() })))
      .onRequest("_codeaw/companion/skills/read", passthrough, ctx => companionCall(c => {
        const skill = c.readSkill(String(ctx.params.id ?? ""));
        if (!skill) throw new Error("Unknown skill");
        return { skill };
      }))
      .onRequest("_codeaw/companion/skills/write", passthrough, ctx => companionCall(c => ({
        skill: c.writeSkill({
          id: String(ctx.params.id ?? ""), title: String(ctx.params.title ?? ""),
          description: String(ctx.params.description ?? ""), body: String(ctx.params.body ?? ""),
        }),
      })))
      .onRequest("_codeaw/companion/skills/delete", passthrough, ctx => companionCall(c => ({
        deleted: c.deleteSkill(String(ctx.params.id ?? "")),
      })))
      .onRequest("_codeaw/companion/art/review", passthrough, ctx => companionCall(c => c.reviewArt(ctx.params)))
      .onRequest("_codeaw/companion/portrait/generate", passthrough, ctx =>
        companionCall(c => this.portraits.generate(c.config, c.fetchImpl, c.artRequest(ctx.params, "portrait"), ctx.signal)))
      .onRequest("_codeaw/companion/animation/generate", passthrough, ctx =>
        companionCall(c => this.portraits.generateAnimation(c.config, c.fetchImpl, c.artRequest(ctx.params, "animation"), ctx.signal)))
      .onRequest("_codeaw/companion/portrait/cancel", passthrough, ctx =>
        ({ cancelled: typeof ctx.params.id === "string" && this.portraits.cancel(ctx.params.id) }))
      .onRequest("_codeaw/companion/pets", passthrough, () => companionCall((c) => ({ pets: c.pets() })))
      .onRequest("_codeaw/companion/memory/list", passthrough, () => companionCall((c) => ({
        usage: c.memoryUsage(), profile: c.memory.profile(), hasProfileHistory: c.memory.hasProfile(),
        memories: c.memory.list(), proposals: c.memory.proposals(), deleted: c.memory.deleted(),
      })))
      .onRequest("_codeaw/companion/memory/review", passthrough, (ctx) => companionCall((c) => {
        if (typeof ctx.params.accept !== "boolean") throw new Error("A review decision is required");
        c.memory.review(String(ctx.params.id ?? ""), ctx.params.accept);
        return {};
      }))
      .onRequest("_codeaw/companion/memory/restore", passthrough, (ctx) => companionCall((c) => {
        c.memory.restore(String(ctx.params.id ?? ""));
        return {};
      }))
      .onRequest("_codeaw/companion/memory/history", passthrough, (ctx) => companionCall((c) => {
        const history = c.memory.history(String(ctx.params.name ?? ""));
        if (!history) throw new Error("No such memory");
        return history;
      }))
      .onRequest("_codeaw/companion/memory/read", passthrough, (ctx) => companionCall((c) => {
        const found = c.memory.read(String(ctx.params.name ?? ""));
        if (!found) throw new Error("No such memory");
        return found;
      }))
      .onRequest("_codeaw/companion/memory/write", passthrough, (ctx) => companionCall((c) => ({ entry: c.memory.write({
        name: String(ctx.params.name ?? ""), description: String(ctx.params.description ?? ""), type: ctx.params.type, body: String(ctx.params.body ?? ""),
        when: typeof ctx.params.when === "string" && ctx.params.when ? ctx.params.when : undefined, source: "app" }) })))
      .onRequest("_codeaw/companion/memory/delete", passthrough, (ctx) => companionCall((c) => ({ deleted: c.memory.delete(String(ctx.params.name ?? "")) })))
      .onRequest("_codeaw/companion/profile/set", passthrough, (ctx) => companionCall((c) => { c.memory.setProfile(String(ctx.params.text ?? "")); return {}; }))
      .onRequest("_codeaw/companion/profile/export", passthrough, () => companionCall(c => c.exportProfile()))
      .onRequest("_codeaw/companion/tasks/list", passthrough, () => companionCall(c => ({
        tasks: c.tasks.list(), workers: c.manager?.taskWorkers() ?? [], paused: c.config.paused,
        memories: c.memory.list("").map(m => m.name),
      })))
      .onRequest("_codeaw/companion/tasks/create", passthrough, ctx => companionCall(c => ({ id: c.tasks.create(ctx.params.task) })))
      .onRequest("_codeaw/companion/tasks/update", passthrough, ctx => companionCall(c => ({ id: c.tasks.update(String(ctx.params.id ?? ""), ctx.params.task) })))
      .onRequest("_codeaw/companion/tasks/state", passthrough, ctx => companionCall(c => {
        c.tasks.setState(ctx.params.id, ctx.params.state);
        return {};
      }))
      .onRequest("_codeaw/companion/tasks/run", passthrough, ctx => companionCall(c => c.tasks.run(ctx.params.id, ctx.params.requestId)))
      .onRequest("_codeaw/companion/orchestrator/get", passthrough, () => companionCall(c => c.orchestratorSnapshot()))
      .onRequest("_codeaw/companion/orchestrator/ticket/upsert", passthrough, ctx => companionCall(c => {
        const t = (ctx.params.ticket ?? {}) as Record<string, any>;
        const id = typeof t.id === "string" && t.id.trim() ? t.id.trim() : undefined;
        const { id: _ignored, ...fields } = t;
        return { ticket: id ? c.orchestrator.updateTicket(id, fields) : c.orchestrator.createTicket(fields as any) };
      }))
      .onRequest("_codeaw/companion/orchestrator/ticket/delete", passthrough, ctx => companionCall(c => ({
        ticket: c.orchestrator.deleteTicket(String(ctx.params.id ?? "")),
      })))
      .onRequest("_codeaw/companion/orchestrator/inbox/resolve", passthrough, ctx => companionCall(c => ({
        item: c.orchestrator.resolveInboxItem(String(ctx.params.id ?? ""), String(ctx.params.resolution ?? "")),
      })))
      .onRequest("_codeaw/companion/orchestrator/run/cancel", passthrough, ctx => companionCall(async c => ({
        run: await c.orchestratorHost.cancelFromApp(String(ctx.params.runId ?? "")),
      })))
      .onRequest("_codeaw/companion/orchestrator/session/new", passthrough, ctx => companionCall(c => c.createOrchestratorSession({
        cwd: typeof ctx.params.cwd === "string" && ctx.params.cwd.trim() ? deps.guard.directory(ctx.params.cwd) : undefined,
        projectless: ctx.params.projectless === true,
        ticketId: typeof ctx.params.ticketId === "string" && ctx.params.ticketId.trim() ? ctx.params.ticketId.trim() : undefined,
        title: typeof ctx.params.title === "string" && ctx.params.title.trim() ? ctx.params.title.trim() : undefined,
      })))
      .onRequest("_codeaw/agents/manage/list", passthrough, () => agentAdminCall(a => a.list()))
      .onRequest("_codeaw/agents/manage/catalog", passthrough, ctx => agentAdminCall(a => a.catalog(ctx.params.refresh === true)))
      .onRequest("_codeaw/agents/manage/install", passthrough, ctx => agentAdminCall(a => a.startInstall(String(ctx.params.id ?? ""))))
      .onRequest("_codeaw/agents/manage/install_npm", passthrough, ctx => agentAdminCall(a => a.startCustomNpmInstall(ctx.params)))
      .onRequest("_codeaw/agents/manage/install_status", passthrough, () => agentAdminCall(a => a.installStatus()))
      .onRequest("_codeaw/agents/manage/detect", passthrough, () => agentAdminCall(a => a.detectLocal()))
      .onRequest("_codeaw/agents/manage/upsert", passthrough, ctx => agentAdminCall(a => a.upsertAgent(ctx.params.agent ?? ctx.params)))
      .onRequest("_codeaw/agents/manage/remove", passthrough, ctx => agentAdminCall(a => a.removeAgent(String(ctx.params.id ?? ""), ctx.params.uninstallManaged === true)))
      .onRequest("_codeaw/agents/manage/apply", passthrough, () => agentAdminCall(async a => { await a.syncAllLiveAgents(); return a.list(); }))
      .onRequest("_codeaw/agents/config/files", passthrough, ctx => agentAdminCall(a => a.listConfigFiles(String(ctx.params.agentId ?? ""))))
      .onRequest("_codeaw/agents/config/read", passthrough, ctx => agentAdminCall(a => a.readConfigFile(String(ctx.params.agentId ?? ""), String(ctx.params.fileId ?? ""))))
      .onRequest("_codeaw/agents/config/write", passthrough, ctx => agentAdminCall(a => a.writeConfigFile(
        String(ctx.params.agentId ?? ""),
        String(ctx.params.fileId ?? ""),
        String(ctx.params.content ?? ""),
        typeof ctx.params.expectedRevision === "string" ? ctx.params.expectedRevision : undefined,
      )))
      .onRequest("_codeaw/agents/config/patch", passthrough, ctx => agentAdminCall(a => a.patchStructuredConfig(
        String(ctx.params.agentId ?? ""),
        String(ctx.params.fileId ?? ""),
        (ctx.params.patch ?? {}) as Record<string, unknown>,
        typeof ctx.params.expectedRevision === "string" ? ctx.params.expectedRevision : undefined,
      )))
      .onRequest("_codeaw/termux/status", passthrough, () => termuxCall(t => t.status()))
      .onRequest("_codeaw/termux/service", passthrough, ctx => termuxCall(t => t.serviceAction(String(ctx.params.action ?? "status"))))
      .onRequest("_codeaw/termux/wakelock", passthrough, ctx => termuxCall(t => t.setWakeLock(ctx.params.enabled === true)))
      .onRequest("_codeaw/termux/autostart", passthrough, ctx => termuxCall(t => t.setAutostart(ctx.params.enabled === true)))
      .onRequest("_codeaw/termux/tmux", passthrough, ctx => termuxCall(t => t.setTmux(ctx.params.enabled === true)))
      .onRequest("_codeaw/termux/pkg_install", passthrough, ctx => termuxCall(t => t.installPackage(String(ctx.params.package ?? ""))))
      .onRequest("_codeaw/companion/channels/get", passthrough, () => companionCall(c => c.channelSettings()))
      .onRequest("_codeaw/companion/channels/configure", passthrough, ctx => companionCall(c => {
        const kind = ctx.params.kind;
        if (kind !== "telegram" && kind !== "discord" && kind !== "imessage") throw new Error("Invalid channel kind");
        const patch = ctx.params.config === null ? null : (ctx.params.config ?? {}) as Record<string, unknown>;
        return c.configureChannel(kind, patch);
      }))
      .onRequest("_codeaw/companion/schedules/list", passthrough, () => companionCall((c) => ({ schedules: c.scheduler.list() })))
      .onRequest("_codeaw/companion/schedules/upsert", passthrough, (ctx) => companionCall((c) => ({ schedule: c.upsertSchedule(ctx.params.schedule ?? {}) })))
      .onRequest("_codeaw/companion/schedules/approve", passthrough, (ctx) => companionCall((c) => ({ schedule: c.scheduler.approve(String(ctx.params.id ?? ""), String(ctx.params.reviewId ?? "")) })))
      .onRequest("_codeaw/companion/schedules/enable", passthrough, (ctx) => companionCall((c) => ({ schedule: c.scheduler.setEnabled(String(ctx.params.id ?? ""), ctx.params.enabled === true) })))
      .onRequest("_codeaw/companion/schedules/delete", passthrough, (ctx) => companionCall((c) => {
        const id = String(ctx.params.id ?? "");
        if (c.scheduler.get(id)?.builtin) throw new Error("Turn the briefing or check-ins off in the companion settings");
        return { deleted: c.scheduler.remove(id) };
      }))
      .onRequest("_codeaw/companion/schedules/run", passthrough, (ctx) => companionCall(async (c) => {
        const r = await c.scheduler.runNow(String(ctx.params.id ?? ""));
        return { outcome: r.outcome, sessionId: r.sessionId, ...(r.error ? { error: r.error } : {}) };
      }))
      .onRequest("_codeaw/companion/activity", passthrough, (ctx) => companionCall((c) => ({ activity: c.scheduler.activity(Math.min(500, Number(ctx.params.limit) || 100)) })))
      .onRequest("_codeaw/agents/restart", passthrough, async (ctx) => {
        const agent = deps.registry.get(String(ctx.params.agentId));
        await agent.stop("restart requested");
        await agent.ensureStarted();
        return { agent: agent.describe() };
      })
      .onRequest("_codeaw/workspaces/list", passthrough, () => ({
        roots: deps.guard.roots().map((r) => ({ ...r, name: r.path.split(/[\\/]/).filter(Boolean).pop() ?? r.path })),
        allowAllPaths: deps.guard.allowsAllPaths,
      }))
      .onRequest("_codeaw/fs/list", passthrough, (ctx) => listDir(deps.guard, ctx.params.path))
      .onRequest("_codeaw/fs/mkdir", passthrough, (ctx) => createDirectory(deps.guard, ctx.params.path, ctx.params.name))
      .onRequest("_codeaw/fs/read", passthrough, (ctx) => readFile(deps.guard, ctx.params.path, ctx.params.maxBytes))
      .onRequest("_codeaw/fs/search", passthrough, (ctx) => searchFiles(deps.guard, ctx.params.cwd, ctx.params.query, ctx.params.limit))
      .onRequest("_codeaw/git/status", passthrough, (ctx) => gitStatus(deps.guard, ctx.params.cwd))
      .onRequest("_codeaw/git/diff", passthrough, (ctx) => gitDiff(deps.guard, ctx.params.cwd, ctx.params.path, ctx.params.staged))
      .onRequest("_codeaw/terminal/list", passthrough, () => deps.terminals.list(this.deviceId))
      .onRequest("_codeaw/terminal/open", passthrough, (ctx) => deps.terminals.open(this.deviceId, this, ctx.params))
      .onRequest("_codeaw/terminal/write", passthrough, (ctx) => deps.terminals.write(this.deviceId, ctx.params))
      .onRequest("_codeaw/terminal/resize", passthrough, (ctx) => deps.terminals.resize(this.deviceId, ctx.params))
      .onRequest("_codeaw/terminal/close", passthrough, (ctx) => deps.terminals.close(this.deviceId, ctx.params.terminalId))
      .onRequest("_codeaw/terminal/detach", passthrough, (ctx) => deps.terminals.detach(this.deviceId, this, ctx.params.terminalId))
      .onRequest("_codeaw/session/reimport", passthrough, (ctx) => this.flushed(manager.reimport(String(ctx.params.sessionId))))
      .onRequest("_codeaw/session/remove_prompt", passthrough, (ctx) => this.flushed(Promise.resolve(manager.removePrompt(ctx.params))))
      .onRequest("_codeaw/session/release_prompt", passthrough, (ctx) => this.flushed(Promise.resolve(manager.releasePrompt(ctx.params))))
      .onRequest("_codeaw/session/fork", passthrough, (ctx) => this.flushed(manager.forkFromMessage(ctx.params)))
      .onRequest("_codeaw/session/auto_accept", passthrough, (ctx) => this.flushed(Promise.resolve(manager.setSessionAutoAccept(ctx.params))))
      .onRequest("_codeaw/auto_accept/get", passthrough, () => manager.autoAcceptState())
      .onRequest("_codeaw/auto_accept/set", passthrough, (ctx) => this.flushed(Promise.resolve(manager.setBridgeAutoAccept(ctx.params))))
      .onRequest("_codeaw/history/tool", passthrough, (ctx) => manager.toolHistory(ctx.params))
      .onRequest("_codeaw/history/page", passthrough, (ctx) => this.flushed(Promise.resolve(manager.historyPage(this, ctx.params))))
      .onRequest("_codeaw/notify/info", passthrough, () => deps.notifier.info())
      .onRequest("_codeaw/live_activity/info", passthrough, () => manager.liveActivity?.info() ?? { enabled: false, ready: false })
      .onRequest("_codeaw/activity/list", passthrough, () => ({ activities: manager.activitySnapshots() }))
      .onRequest("_codeaw/live_activity/register", passthrough, (ctx) => {
        try { return manager.liveActivity?.register(this.deviceId, ctx.params) ?? { registered: false, enabled: false }; }
        catch (error) { throw acp.RequestError.invalidParams(undefined, error instanceof Error ? error.message : "Live Activity registration failed"); }
      })
      .onRequest("_codeaw/live_activity/unregister", passthrough, (ctx) => manager.liveActivity?.unregister(this.deviceId, ctx.params.activityId) ?? {})
      .onRequest("_codeaw/notify/test", passthrough, async () => ({
        sent: await deps.notifier.send({ kind: "turn_end", sessionId: "test:test", agentName: "codeaw 測試通知" }),
      }));
    const memory = memoryRpc(() => manager.memory);
    for (const method of memory.methods) this.app.onRequest(`_codeaw/memory/${method}`, passthrough, async (ctx) => {
      try { return await memory.call(method, ctx.params, { id: deviceId, name: deviceName, local: this.isLocalDevice }); }
      catch (error) {
        if (error instanceof MemoryError) throw acp.RequestError.invalidParams(memoryErrorData(error), error.message);
        log.error(`memory ${method} failed`, error);
        throw acp.RequestError.internalError(undefined, "Memory request failed");
      }
    });
  }

  notify(method: string, params: unknown): Promise<void> {
    const ctx = this.ctx;
    if (this.disposed || !ctx) return Promise.resolve();
    this.chain = this.chain
      .then(() => ctx.notify(method, params as never))
      .catch((err) => log.debug(`notify ${method} to ${this.deviceName} failed: ${(err as Error).message}`));
    return this.chain;
  }

  request<T>(method: string, params: unknown, signal: AbortSignal): Promise<T> {
    const ctx = this.ctx;
    if (this.disposed || !ctx) return Promise.reject(new Error("client gone"));
    return new Promise<T>((resolve, reject) => {
      this.chain = this.chain.then(() => {
        if (signal.aborted) return reject(new Error("withdrawn"));
        ctx.request<T>(method, params as never, { cancellationSignal: signal }).then(resolve, reject);
      });
    });
  }

  flush(): Promise<void> {
    return this.chain;
  }

  /**
   * Responses are written by the SDK directly while notifications go through `chain`;
   * waiting for the chain keeps "updates of a turn arrive before its response".
   */
  private async flushed<T>(result: Promise<T>): Promise<T> {
    try {
      return await result;
    } finally {
      await this.chain;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.portraits.cancel();
    this.unsubscribeBridgeUpdate?.();
    this.deps.manager.removeClient(this);
    this.deps.terminals.removeClient(this);
    log.info(`${this.deviceName} disconnected`);
  }
}
