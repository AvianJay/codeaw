import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { ConfigSchema, loadConfig, type AgentConfig } from "../config.js";
import type { AgentRegistry } from "../backend/registry.js";
import { AutoAcceptModeSchema } from "../session/auto-accept.js";
import { desktopEnvironment, resolveCommand } from "../util/environment.js";
import { isInside, writeFileAtomic } from "../util/paths.js";
import { termux } from "../util/termux.js";
import { managedInstall, type AgentAutoUpdater } from "./auto-update.js";
import { listAgentConfigFiles, patchStructuredAgentConfig, readAgentConfigFile, writeAgentConfigFile, type NativeConfigFileInfo } from "./config.js";
import { AgentInstaller, prepareAgent, registerDetectedAgents, registerInstalledAgent, type InstalledAgent, type InstallStatus } from "./install.js";
import { platformTarget, type RegistryAgent } from "./registry.js";

const AgentIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "Agent ID 只能包含小寫英數字、- 與 _");

const AgentUpsertSchema = z.object({
  id: AgentIdSchema,
  name: z.string().trim().min(1).max(120),
  command: z.string().trim().min(1).max(2048),
  args: z.array(z.string().max(1024)).max(64).default([]),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, "無效的環境變數名稱"), z.string().max(16384)).default({}),
  cwd: z.string().trim().max(4096).optional(),
  enabled: z.boolean().default(true),
  transport: z.enum(["acp", "agy"]).optional(),
  mcp: z.boolean().optional(),
  autoAccept: AutoAcceptModeSchema.nullable().optional(),
}).strict();

export type AgentUpsertInput = z.input<typeof AgentUpsertSchema>;

const CustomNpmSchema = z.object({
  id: AgentIdSchema,
  name: z.string().trim().min(1).max(120),
  package: z.string().trim().regex(/^((?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+)(?:@[a-zA-Z0-9_.+-]+)?$/, "無效的 npm 套件名稱"),
  args: z.array(z.string().max(1024)).max(64).default([]),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/), z.string().max(16384)).default({}),
}).strict();

export interface ConfiguredAgentSummary {
  id: string;
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  enabled: boolean;
  transport: string;
  mcp: boolean;
  autoAccept?: string;
  status: string;
  version?: string;
  error?: string;
  managed?: { registryId: string; version: string };
  configFiles: NativeConfigFileInfo[];
}

export interface AgentAdminOptions {
  file: string;
  installer?: AgentInstaller;
  agentUpdater?: AgentAutoUpdater;
  registry?: () => AgentRegistry | undefined;
  onAgentsChanged?: () => void;
}

/**
 * In-app Agent Manager & Configurer backend: bridges the Flutter app's RPC
 * methods with ~/.codeaw/config.yaml, the ACP Registry installer, local CLI
 * detection, and each agent's native config files (config.toml, settings.json, etc.).
 */
export class AgentAdmin {
  readonly installer: AgentInstaller;
  private readonly file: string;
  private readonly agentUpdater?: AgentAutoUpdater;
  private readonly getRegistry: () => AgentRegistry | undefined;
  private readonly onAgentsChanged?: () => void;
  private customStatus: InstallStatus = { state: "idle", message: "" };
  private customPending?: Promise<void>;
  private customController?: AbortController;

  constructor(opts: AgentAdminOptions) {
    this.file = opts.file;
    this.installer = opts.installer ?? new AgentInstaller(opts.file, async (installed) => {
      registerInstalledAgent(opts.file, installed);
      await this.syncLiveAgent(installed.id);
    });
    this.agentUpdater = opts.agentUpdater;
    this.getRegistry = opts.registry ?? (() => undefined);
    this.onAgentsChanged = opts.onAgentsChanged;
  }

  private async syncLiveAgent(id: string): Promise<void> {
    const registry = this.getRegistry();
    if (!registry) return;
    const loaded = loadConfig(this.file);
    const cfg = loaded.config.agents[id];
    if (cfg && cfg.enabled) await registry.upsert(id, cfg);
    else await registry.remove(id);
    this.onAgentsChanged?.();
  }

  async syncAllLiveAgents(): Promise<void> {
    const registry = this.getRegistry();
    if (!registry) return;
    const loaded = loadConfig(this.file);
    await registry.sync(loaded.config.agents);
    this.onAgentsChanged?.();
  }

  list() {
    const loaded = loadConfig(this.file);
    const runtimeById = new Map((this.getRegistry()?.describe() ?? []).map((info) => [info.id, info]));
    const agents: ConfiguredAgentSummary[] = Object.entries(loaded.config.agents).map(([id, cfg]) => {
      const runtime = runtimeById.get(id);
      const version = (runtime?.agentInfo as { version?: unknown } | undefined)?.version;
      const managed = managedInstall(loaded.home, cfg.command);
      return {
        id,
        name: cfg.name,
        command: cfg.command,
        args: cfg.args,
        env: cfg.env,
        ...(cfg.cwd ? { cwd: cfg.cwd } : {}),
        enabled: cfg.enabled,
        transport: cfg.transport ?? "acp",
        mcp: cfg.mcp !== false,
        ...(cfg.autoAccept ? { autoAccept: cfg.autoAccept } : {}),
        status: !cfg.enabled ? "disabled" : (runtime?.status ?? "stopped"),
        ...(typeof version === "string" && version ? { version } : {}),
        ...(runtime?.error ? { error: runtime.error } : {}),
        ...(managed ? { managed: { registryId: managed.registryId, version: managed.version } } : {}),
        configFiles: listAgentConfigFiles(this.file, id),
      };
    });
    const env = desktopEnvironment();
    return {
      agents,
      bridgeConfigFiles: listAgentConfigFiles(this.file, "bridge"),
      installer: this.installStatus(),
      platform: {
        os: process.platform,
        arch: process.arch,
        target: platformTarget(),
        termux: !!termux,
        npmAvailable: !!resolveCommand("npm", env),
        uvAvailable: !!resolveCommand("uv", env),
      },
      ...(this.agentUpdater ? { updates: this.agentUpdater.status() } : {}),
    };
  }

  async catalog(refresh = false) {
    const items = await this.installer.list(refresh);
    const env = desktopEnvironment();
    const npmAvailable = !!resolveCommand("npm", env);
    const uvAvailable = !!resolveCommand("uv", env);
    return {
      agents: items.map((item) => ({
        ...item,
        prerequisiteMissing: item.kind === "npx" && !npmAvailable && process.platform !== "darwin"
          ? (termux ? "請先在 Termux 執行 pkg install nodejs-lts（包含 npm）" : "請先安裝 Node.js 與 npm")
          : item.kind === "uvx" && !uvAvailable
          ? (termux ? "請先在 Termux 安裝 uv" : "請先安裝 uv")
          : undefined,
      })),
      platform: {
        os: process.platform,
        arch: process.arch,
        target: platformTarget(),
        termux: !!termux,
        npmAvailable,
        uvAvailable,
      },
    };
  }

  installStatus(): InstallStatus {
    const reg = this.installer.getStatus();
    if (this.customStatus.state === "installing") return { ...this.customStatus };
    if (reg.state === "installing") return reg;
    return this.customStatus.state !== "idle" && reg.state === "idle" ? { ...this.customStatus } : reg;
  }

  async startInstall(id: string): Promise<InstallStatus> {
    if (this.customStatus.state === "installing") throw new Error("已有安裝工作正在進行中");
    this.customStatus = { state: "idle", message: "" };
    const status = await this.installer.start(id);
    // Sync newly installed agent into live registry when done (for runtimes whose installer doesn't call syncLiveAgent).
    void this.installer.wait().then(async (done) => {
      if (done.state === "succeeded") {
        await this.syncAllLiveAgents().catch(() => undefined);
      }
    });
    return status;
  }

  /** Install any npm ACP package directly into ~/.codeaw/agents/<id> (great for Termux & custom agents). */
  async startCustomNpmInstall(raw: unknown): Promise<InstallStatus> {
    if (this.installer.getStatus().state === "installing" || this.customStatus.state === "installing") {
      throw new Error("已有安裝工作正在進行中");
    }
    const input = CustomNpmSchema.parse(raw);
    const synthetic: RegistryAgent = {
      id: input.id,
      name: input.name,
      version: "custom",
      description: `Custom npm package ${input.package}`,
      distribution: { npx: { package: input.package, args: input.args, env: input.env } },
    };
    this.customController = new AbortController();
    this.customStatus = {
      state: "installing",
      agentId: input.id,
      name: input.name,
      version: "npm",
      message: `正在透過 npm 安裝 ${input.package}…`,
    };
    this.customPending = (async () => {
      try {
        const installed: InstalledAgent = await prepareAgent(
          path.dirname(this.file),
          synthetic,
          (message) => { this.customStatus = { ...this.customStatus, message }; },
          this.customController!.signal,
        );
        installed.id = input.id;
        registerInstalledAgent(this.file, installed);
        await this.syncLiveAgent(input.id);
        this.customStatus = {
          ...this.customStatus,
          state: "succeeded",
          message: `已安裝 ${input.name} 並立即套用。`,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : "安裝失敗";
        this.customStatus = {
          ...this.customStatus,
          state: "failed",
          message: this.customController!.signal.aborted ? "已取消安裝" : message,
        };
      }
    })();
    return { ...this.customStatus };
  }

  async detectLocal() {
    const result = registerDetectedAgents(this.file);
    if (result.added.length) await this.syncAllLiveAgents();
    return { ...result, applied: result.added.length > 0 };
  }

  async upsertAgent(raw: unknown) {
    const input = AgentUpsertSchema.parse(raw);
    if (input.id === "companion") throw new Error("無法在此覆寫內建 Companion");
    const doc = YAML.parseDocument(fs.readFileSync(this.file, "utf8"));
    if (doc.errors.length) throw new Error("config.yaml 包含無效的 YAML");
    const current = loadConfig(this.file);
    const existing = Object.hasOwn(current.config.agents, input.id) ? current.config.agents[input.id] : undefined;
    const entry: Record<string, unknown> = {
      ...(existing ?? {}),
      name: input.name,
      command: input.command,
      args: input.args,
      env: input.env,
      enabled: input.enabled,
    };
    if (input.cwd) entry.cwd = input.cwd;
    else delete entry.cwd;
    if (input.transport) entry.transport = input.transport;
    else delete entry.transport;
    if (input.mcp !== undefined) entry.mcp = input.mcp;
    if (input.autoAccept === null) delete entry.autoAccept;
    else if (input.autoAccept !== undefined) entry.autoAccept = input.autoAccept;
    doc.setIn(["agents", input.id], entry);
    const parsed = ConfigSchema.safeParse(doc.toJSON());
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new Error(`Agent 設定無效 (${issue?.path.join(".") || "agents"})：${issue?.message}`);
    }
    writeFileAtomic(this.file, doc.toString());
    await this.syncLiveAgent(input.id);
    return this.list();
  }

  async removeAgent(id: string, uninstallManaged = false) {
    const parsedId = AgentIdSchema.parse(id);
    if (parsedId === "companion") throw new Error("無法移除內建 Companion");
    const current = loadConfig(this.file);
    const existing = current.config.agents[parsedId];
    if (!existing) throw new Error(`找不到 Agent「${parsedId}」`);
    const managed = uninstallManaged ? managedInstall(current.home, existing.command) : undefined;
    const doc = YAML.parseDocument(fs.readFileSync(this.file, "utf8"));
    if (doc.errors.length) throw new Error("config.yaml 包含無效的 YAML");
    doc.deleteIn(["agents", parsedId]);
    if (!ConfigSchema.safeParse(doc.toJSON()).success) throw new Error("移除後設定檔無效");
    writeFileAtomic(this.file, doc.toString());
    await this.syncLiveAgent(parsedId);
    let uninstalled = false;
    if (managed) {
      const agentsRoot = path.resolve(current.home, "agents");
      const target = path.resolve(managed.directory);
      if (isInside(agentsRoot, target) && target !== agentsRoot) {
        fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        uninstalled = true;
      }
    }
    return { removed: true, uninstalled, ...this.list() };
  }

  listConfigFiles(agentId: string) {
    return { files: listAgentConfigFiles(this.file, agentId) };
  }

  readConfigFile(agentId: string, fileId: string) {
    return readAgentConfigFile(this.file, agentId, fileId);
  }

  async writeConfigFile(agentId: string, fileId: string, content: string, expectedRevision?: string) {
    const saved = writeAgentConfigFile(this.file, agentId, fileId, content, expectedRevision);
    if (agentId === "bridge" && fileId === "config.yaml") {
      await this.syncAllLiveAgents();
    }
    return saved;
  }

  patchStructuredConfig(agentId: string, fileId: string, patch: Record<string, unknown>, expectedRevision?: string) {
    return patchStructuredAgentConfig(this.file, agentId, fileId, patch, expectedRevision);
  }

  async stop(): Promise<void> {
    this.customController?.abort();
    await this.customPending?.catch(() => undefined);
  }
}
