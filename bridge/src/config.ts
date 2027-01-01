import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { codeawHome, expandHome } from "./util/paths.js";
import { DEFAULT_COMPANION_PERSONA, hasLegacyCompanionIdentity, LEGACY_COMPANION_PERSONALITY, personaLimits, PERSONA_PRESETS } from "./companion/persona.js";
import { ChannelsSchema } from "./companion/channels/config.js";
import { resolveCommand } from "./util/environment.js";
import { checkTermuxPath, termux } from "./util/termux.js";
import { AutoAcceptModeSchema } from "./session/auto-accept.js";

const AgentConfigSchema = z.object({
  name: z.string(),
  command: z.string(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  /** AGY uses NDJSON rather than ACP; `companion` runs inside the bridge. Omitted for ordinary ACP adapters. */
  transport: z.enum(["acp", "agy", "companion"]).optional(),
  /** Opt in to CC Switch's Gemini provider file. Only Gemini variables are read. */
  geminiEnvFile: z.string().optional(),
  /** Working directory of the agent process itself (sessions carry their own cwd). */
  cwd: z.string().optional(),
  enabled: z.boolean().default(true),
  /** Set to false to keep the bridge's own tools (see `mcp`) away from this agent. */
  mcp: z.boolean().optional(),
  /** Default bridge-side permission auto-accept mode for this agent's chats. */
  autoAccept: AutoAcceptModeSchema.optional(),
  /** Windows Codex: attach to a desktop owner before resuming through ACP. */
  desktopSync: z.union([z.boolean(), z.object({
    pipe: z.string().optional(),
    archivePath: z.string().optional(),
    modelCatalogPath: z.string().optional(),
    /** Where Codex keeps its transcripts, when not CODEX_HOME or ~/.codex. */
    codexHome: z.string().optional(),
    timeoutMs: z.number().int().min(100).max(60000).optional(),
    /** Reopen Codex Desktop when a linked chat's owner is gone (default true). */
    autoLaunch: z.boolean().optional(),
  })]).optional(),
});
export type AgentConfig = z.infer<typeof AgentConfigSchema>;

const NtfySchema = z.object({
  server: z.string().default("https://ntfy.sh"),
  topic: z.string().min(1),
  token: z.string().optional(),
  /** Include session titles / tool names in pushes. Off by default: ntfy.sh is a public relay. */
  includeDetails: z.boolean().default(false),
  /** Wait this long (and confirm nobody connected) before pushing. */
  delaySeconds: z.number().min(0).default(20),
  onPermission: z.boolean().default(true),
  onTurnEnd: z.boolean().default(true),
  onError: z.boolean().default(true),
});
export type NtfyConfig = z.infer<typeof NtfySchema>;

const LiveActivitySchema = z.object({
  teamId: z.string().regex(/^[A-Z0-9]{10}$/),
  keyId: z.string().regex(/^[A-Z0-9]{10}$/),
  privateKeyPath: z.string().min(1),
  bundleId: z.string().regex(/^[A-Za-z0-9.-]+$/).default("tw.avianjay.codeaw"),
  environment: z.enum(["production", "sandbox"]).default("production"),
  /** Allow project names / command and summary excerpts to pass through Apple APNs. */
  includeDetails: z.boolean().default(false),
});
export type LiveActivityConfig = z.infer<typeof LiveActivitySchema>;

const McpServerSpecSchema = z.object({
  type: z.enum(["stdio", "http"]).optional(),
  command: z.string().optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  url: z.string().optional(),
  headers: z.record(z.string(), z.string()).default({}),
});
export type McpServerSpec = z.infer<typeof McpServerSpecSchema>;

const ClockSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

/** The built-in assistant (see docs/protocol.md "Companion"). Off until it has an API key. */
export const CompanionSchema = z.object({
  provider: z.enum(["custom", "den", "cpa"]).default("custom"),
  /** Opaque bridge-only reference. Older local config files can still use apiKey. */
  credentialRef: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  enabled: z.boolean().default(true),
  /** An OpenAI Responses-compatible endpoint, e.g. a CLIProxyAPI root or https://api.openai.com/v1. */
  baseUrl: z.string().default("https://api.openai.com/v1"),
  apiKey: z.string().optional(),
  model: z.string().default("gpt-5.5"),
  effort: z.enum(["default", "none", "minimal", "low", "medium", "high", "xhigh", "max"]).default("medium"),
  /** Ask for priority processing (`service_tier: "priority"`). */
  fast: z.boolean().default(false),
  /** Conservative total window, including the output reserve. */
  contextWindowTokens: z.number().int().min(16384).max(1000000).default(65536),
  protocol: z.enum(["responses", "chat"]).default("responses"),
  paused: z.boolean().default(false),
  /** Separate local-day cap for after-turn extraction, including retries. */
  dailyMemoryCalls: z.number().int().min(0).max(10000).default(20),
  /** Opt in to model-assisted summaries and memory suggestions. */
  utilityModel: z.string().optional(),
  /** Explicit Images API override; an omitted value follows the saved provider's discovery. */
  imageModel: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:+/-]{0,199}$/).optional(),
  /** Optional model ID for OpenAI-compatible /audio/transcriptions voice input. */
  audioModel: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:+/-]{0,199}$/).optional(),
  /** Interactive permissions. Wake-ups always use a restricted tool set. */
  mode: z.enum(["full", "ask"]).default("ask"),
  orchestratorMode: z.boolean().default(true),
  autoApproveMemory: z.boolean().default(true),
  toolGroups: z.object({
    scripts: z.boolean().default(true),
    creative: z.boolean().default(true),
    web: z.boolean().default(true),
    orchestrator: z.boolean().default(true),
  }).default({ scripts: true, creative: true, web: true, orchestrator: true }),
  personaPreset: z.enum(["orchestrator"]).optional(),
  channels: ChannelsSchema,
  persona: z.object({
    name: z.string().min(1).max(personaLimits.name).default(DEFAULT_COMPANION_PERSONA.name),
    character: z.string().max(personaLimits.character).optional(),
    vibe: z.string().max(personaLimits.vibe).optional(),
    emoji: z.string().max(personaLimits.emoji).optional(),
    style: z.string().max(personaLimits.style).optional(),
    personality: z.string().max(personaLimits.personality).default(DEFAULT_COMPANION_PERSONA.personality),
    language: z.string().max(personaLimits.language).default(DEFAULT_COMPANION_PERSONA.language),
    /** A Codex pet under ~/.codex/pets (or CODEX_HOME) used as the animated avatar. */
    petId: z.string().max(200).optional(),
  }).default(DEFAULT_COMPANION_PERSONA),
  /** Set only by a v3 atlas save; not a writable top-level settings field. */
  animationFrameMs: z.number().int().min(80).max(300).optional(),
  animationPlayOnIdle: z.boolean().optional(),
  /** The chat that wake-ups and the app's companion screen use; created on first use. */
  homeSessionId: z.string().optional(),
  briefing: z.object({
    enabled: z.boolean().default(true),
    time: ClockSchema.default("07:30"),
    allowedTools: z.array(z.string().max(80)).max(20).optional(),
  }).default({ enabled: true, time: "07:30" }),
  checkins: z.object({
    enabled: z.boolean().default(true),
    everyHours: z.number().min(1).max(24).default(3),
    from: ClockSchema.default("09:00"),
    to: ClockSchema.default("22:00"),
    allowedTools: z.array(z.string().max(80)).max(20).optional(),
  }).default({ enabled: true, everyHours: 3, from: "09:00", to: "22:00" }),
  /** No proactive messages in this window (reminders the user asked for still fire). */
  quietHours: z.object({ from: ClockSchema, to: ClockSchema }).optional(),
  /** Also use the MCP servers configured for Claude Code (~/.claude.json). */
  importClaudeMcp: z.boolean().default(false),
  mcpServers: z.record(z.string().regex(/^[A-Za-z0-9_-]+$/), McpServerSpecSchema).default({}),
  /** MCP servers (by name) the companion must not use. */
  disabledMcpServers: z.array(z.string()).default([]),
  maxSteps: z.number().int().min(1).max(10000).optional(),
}).transform(config => {
  const { persona } = config;
  if (hasLegacyCompanionIdentity(persona)) {
    return { ...config, personaPreset: "orchestrator" as const, persona: {
      ...persona, name: DEFAULT_COMPANION_PERSONA.name, petId: undefined,
      personality: persona.personality === LEGACY_COMPANION_PERSONALITY ? DEFAULT_COMPANION_PERSONA.personality : persona.personality,
      style: persona.style ?? PERSONA_PRESETS.orchestrator.style,
    } };
  }
  if (!config.personaPreset && persona.name === DEFAULT_COMPANION_PERSONA.name &&
      persona.personality === DEFAULT_COMPANION_PERSONA.personality) {
    config.personaPreset = "orchestrator";
  }
  return config;
});
export type CompanionConfig = z.infer<typeof CompanionSchema>;

export const ConfigSchema = z.object({
  /** Direct Bridge origin advertised to trusted peers instead of Tailscale auto-discovery. */
  subbridgeUrl: z.string().max(512).optional(),
  listen: z
    .object({
      /** `auto` = this machine's Tailscale IPv4 (if any) + 127.0.0.1. Or a list of addresses. */
      hosts: z.union([z.literal("auto"), z.array(z.string())]).default("auto"),
      port: z.number().int().min(0).max(65535).default(7860),
    })
    .default({ hosts: "auto", port: 7860 }),
  /** Directories the app may browse; session cwds are always allowed as well. */
  workspaces: z.array(z.string()).default([]),
  /** Opt in on the PC: paired devices can access any path this account can access. */
  filesystem: z.object({ allowAllPaths: z.boolean().default(false) }).default({ allowAllPaths: false }),
  /** Local opt-in. Desktop access uses the existing paired-device trust. */
  remoteDesktop: z.object({ enabled: z.boolean().default(false) }).default({ enabled: false }),
  /** Keep Linux terminal shells in per-tab tmux servers across Bridge restarts. */
  terminal: z.object({ tmux: z.boolean().default(false) }).default({ tmux: false }),
  agents: z.record(z.string().regex(/^[a-z0-9][a-z0-9_-]*$/), AgentConfigSchema),
  notifications: z.object({ ntfy: NtfySchema.optional(), liveActivity: LiveActivitySchema.optional() }).default({}),
  /** The bridge's own MCP server for presentation and optional ACP conversation tools. */
  mcp: z.object({
    enabled: z.boolean().default(true),
    /** Allow trusted MCP agents to read and prompt other Codeaw chats in the same directory. */
    conversations: z.boolean().default(false),
    /** Extra text for the agent, after the description of the tools. */
    instructions: z.string().max(4000).optional(),
  }).default({ enabled: true, conversations: false }),
  /** Memories and conversations shared between agents. What is shared is set in the app's Memory Center. */
  memory: z.object({
    enabled: z.boolean().default(true),
    /** Read the agents' own memory files and histories on this computer. Codeaw's own data is always searchable. */
    native: z.boolean().default(true),
  }).default({ enabled: true, native: true }),
  /** Bridge-side permission auto-accept defaults (global and per-agent). */
  autoAccept: z.object({
    default: AutoAcceptModeSchema.default("off"),
    agents: z.record(z.string().regex(/^[a-z0-9][a-z0-9_-]*$/), AutoAcceptModeSchema).default({}),
  }).default({ default: "off", agents: {} }),
  /** Release an idle agent-side session (frees e.g. claude.exe) after this many minutes. */
  idleSessionCloseMinutes: z.number().min(1).default(30),
  /** Stop an agent process with no live sessions after this many minutes. */
  idleAgentStopMinutes: z.number().min(1).default(60),
  /** Once a day, update Codeaw-installed ACP adapters (and so their model lists) from the ACP registry. */
  autoUpdateAgents: z.boolean().default(true),
  runtime: z.object({
    workers: z.number().int().min(1).max(16).optional(),
    highWorkers: z.number().int().min(0).max(16).optional(),
    children: z.number().int().min(0).max(50).optional(),
    modelCalls: z.number().int().min(1).max(500).optional(),
    minutes: z.number().int().min(1).max(1440).optional(),
    dailyBackgroundCalls: z.number().int().min(0).max(10000).optional(),
    allowBackgroundDelegation: z.boolean().optional(),
  }).optional(),
  companion: CompanionSchema.optional(),
  dataDir: z.string().optional(),
});
export type Config = z.infer<typeof ConfigSchema>;

export interface LoadedConfig {
  config: Config;
  file: string;
  home: string;
  dataDir: string;
}

export function defaultConfigFile(): string {
  return path.join(codeawHome(), "config.yaml");
}

export function loadConfig(file = defaultConfigFile()): LoadedConfig {
  checkTermuxPath(file);
  const raw = YAML.parse(fs.readFileSync(file, "utf8")) ?? {};
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n");
    throw new Error(`Invalid config ${file}:\n${issues}`);
  }
  const config = parsed.data;
  const home = path.dirname(file);
  const dataDir = path.resolve(home, expandHome(config.dataDir ?? "data"));
  if (termux) {
    checkTermuxPath(dataDir);
    for (const workspace of config.workspaces) checkTermuxPath(workspace);
    if (config.filesystem.allowAllPaths) throw new Error("Termux requires explicit workspaces");
    if (config.listen.hosts !== "auto" && config.listen.hosts.some(h => h !== "127.0.0.1")) {
      throw new Error("The Termux Bridge only supports 127.0.0.1");
    }
  }
  return { config, file, home, dataDir };
}

/** Known agents and how to launch them. Only installed ones enter a fresh config. */
export const KNOWN_AGENTS: Array<{ id: string; probe: string; agent: AgentConfig }> = [
  { id: "claude", probe: "claude-agent-acp", agent: { name: "Claude Code", command: "claude-agent-acp", args: [], env: {}, enabled: true } },
  { id: "codex", probe: "codex-acp", agent: { name: "Codex", command: "codex-acp", args: [], env: {}, enabled: true } },
  { id: "gemini", probe: "gemini", agent: { name: "Gemini CLI", command: "gemini", args: ["--experimental-acp"], env: {}, enabled: true } },
  { id: "kimi", probe: "kimi-code", agent: { name: "Kimi Code", command: "kimi-code", args: [], env: {}, enabled: true } },
  { id: "kimi", probe: "kimi", agent: { name: "Kimi Code", command: "kimi", args: ["acp"], env: {}, enabled: true } },
  { id: "hermes", probe: "hermes", agent: { name: "Hermes Agent", command: "hermes", args: ["acp"], env: {}, enabled: true } },
  { id: "omp", probe: "omp", agent: { name: "Oh My Pi", command: "omp", args: ["acp"], env: {}, enabled: true } },
  { id: "pi", probe: "pi-acp", agent: { name: "Pi ACP", command: "pi-acp", args: [], env: {}, enabled: true } },
  { id: "opencode", probe: "opencode", agent: { name: "OpenCode", command: "opencode", args: ["acp"], env: {}, enabled: true } },
  { id: "qwen", probe: "qwen", agent: { name: "Qwen Code", command: "qwen", args: ["--acp"], env: {}, enabled: true } },
  { id: "grok", probe: "grok", agent: { name: "Grok Build", command: "grok", args: ["acp"], env: {}, enabled: true } },
  { id: "cline", probe: "cline", agent: { name: "Cline", command: "cline", args: ["--acp"], env: {}, enabled: true } },
  { id: "antigravity", probe: "agy", agent: { name: "Antigravity CLI", command: "agy", args: [], env: {}, enabled: true, transport: "agy" } },
  { id: "deepseek", probe: "dsh", agent: { name: "DeepSeek Harness", command: "dsh", args: ["--profile", "acp"], env: {}, enabled: true } },
  {
    id: "antigravity",
    probe: process.platform === "win32" ? "agy_acp_server.exe" : "agy_acp_server.par",
    agent: {
      name: "Google Antigravity",
      command: process.platform === "win32" ? "agy_acp_server.exe" : "agy_acp_server.par",
      args: process.platform === "linux" ? ["--uid="] : [],
      env: {},
      enabled: true,
    },
  },
];

export function detectAgents(): Record<string, AgentConfig> {
  const found: Record<string, AgentConfig> = {};
  for (const entry of KNOWN_AGENTS) {
    // Prefer the CLI when both Antigravity transports are installed.
    if (found[entry.id]) continue;
    let command = resolveCommand(entry.probe);
    // The standalone Windows installer need not add its directory to PATH.
    if (!command && entry.id === "omp" && process.platform === "win32") {
      const local = process.env.LOCALAPPDATA ?? process.env.LocalAppData ?? path.join(os.homedir(), "AppData", "Local");
      command = resolveCommand(path.join(local, "omp", "omp.exe"));
    }
    if (command) found[entry.id] = { ...entry.agent, command };
  }
  return found;
}

/** Writes a commented starter config. Returns false when one already exists. */
export function writeDefaultConfig(file = defaultConfigFile()): boolean {
  checkTermuxPath(file);
  if (fs.existsSync(file)) return false;
  if (termux) {
    const workspace = path.join(os.homedir(), "projects");
    checkTermuxPath(workspace);
    fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, YAML.stringify({
      listen: { hosts: ["127.0.0.1"], port: 7860 },
      workspaces: [workspace], agents: {}, autoUpdateAgents: false,
      companion: { enabled: true, mode: "ask", briefing: { enabled: false }, checkins: { enabled: false } },
    }), { flag: "wx", mode: 0o600 });
    return true;
  }
  const agents = detectAgents();
  const topic = "codeaw-" + crypto.randomBytes(12).toString("hex");
  const doc = {
    listen: { hosts: "auto", port: 7860 },
    workspaces: [] as string[],
    agents,
    notifications: { ntfy: { server: "https://ntfy.sh", topic, includeDetails: false, delaySeconds: 20 } },
    idleSessionCloseMinutes: 30,
    idleAgentStopMinutes: 60,
  };
  const header = [
    "# codeaw-bridge config",
    "# listen.hosts: 'auto' binds this PC's Tailscale IP + 127.0.0.1. Never use 0.0.0.0 unless you know why.",
    "# workspaces: folders the phone may browse and start sessions in (session folders are always allowed).",
    "# agents.<id>.env: extra environment for that agent, e.g. ANTHROPIC_BASE_URL. By default each agent",
    "#   inherits your normal setup (~/.claude/settings.json, ~/.codex/config.toml, ...).",
    "# notifications.ntfy: install the ntfy app and subscribe to the topic below to get pushes when no",
    "#   device is connected. Delete this block to disable pushes.",
    "",
  ].join("\n");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, header + YAML.stringify(doc));
  return true;
}
