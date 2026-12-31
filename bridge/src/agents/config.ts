import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import YAML from "yaml";
import { ConfigSchema, loadConfig, type AgentConfig } from "../config.js";
import { patchCodexDefaults } from "../backend/codex-defaults.js";
import { expandHome, writeFileAtomic } from "../util/paths.js";
import { checkTermuxPath } from "../util/termux.js";

const MAX_CONFIG_BYTES = 1024 * 1024; // 1 MiB

export type NativeFileFormat = "toml" | "json" | "yaml" | "markdown" | "env";
export type NativeFileCategory = "config" | "instructions" | "credentials";

export interface NativeConfigFileInfo {
  id: string;
  label: string;
  description: string;
  path: string;
  exists: boolean;
  format: NativeFileFormat;
  category: NativeFileCategory;
  sensitive: boolean;
  structuredKind?: "codex" | "claude";
}

export interface NativeConfigFileContent extends NativeConfigFileInfo {
  content: string;
  revision: string;
  structured?: Record<string, unknown>;
}

interface FileDescriptor {
  id: string;
  label: string;
  description: string;
  path: string;
  format: NativeFileFormat;
  category: NativeFileCategory;
  sensitive?: boolean;
  structuredKind?: "codex" | "claude";
  validate?: (text: string) => void;
}

/** Resolve an environment variable using an agent's config overlay over process.env (same rule as codeg). */
function envValue(env: Record<string, string>, key: string): string | undefined {
  if (Object.hasOwn(env, key)) {
    const val = env[key]?.trim();
    return val ? val : undefined;
  }
  const host = process.env[key]?.trim();
  return host ? host : undefined;
}

function userHome(env: Record<string, string>): string {
  const configured = envValue(env, "HOME") ?? (process.platform === "win32" ? envValue(env, "USERPROFILE") : undefined);
  return configured ? path.resolve(configured) : os.homedir();
}

function resolveEnvPath(raw: string | undefined, fallback: string, home: string): string {
  if (!raw) return path.resolve(fallback);
  if (raw === "~") return home;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return path.resolve(home, raw.slice(2));
  return path.resolve(expandHome(raw));
}

function firstExisting(dir: string, names: string[], fallback = names[0]!): string {
  for (const name of names) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return path.join(dir, fallback);
}

/** Normalize an agent ID or command into its known agent family for native config discovery. */
export function agentFamily(agentId: string, config?: Pick<AgentConfig, "command" | "transport">): string {
  const id = agentId.toLowerCase();
  const cmd = path.basename(config?.command ?? "").toLowerCase();
  if (id === "bridge") return "bridge";
  if (id === "codex" || id === "codex-acp" || cmd.startsWith("codex")) return "codex";
  if (id === "claude" || id === "claude-acp" || id === "claude-code" || cmd.includes("claude")) return "claude";
  if (id === "gemini" || id === "gemini-cli" || cmd.startsWith("gemini")) return "gemini";
  if (id === "kimi" || id === "kimi-code" || cmd.startsWith("kimi")) return "kimi";
  if (id === "hermes" || cmd.startsWith("hermes")) return "hermes";
  if (id === "omp" || id === "pi" || id === "pi-acp" || cmd === "omp" || cmd.startsWith("omp.") || cmd.startsWith("pi")) return "pi";
  if (id === "deepseek" || id === "dsh" || cmd === "dsh" || cmd.startsWith("dsh.")) return "deepseek";
  if (id === "opencode" || id === "opencode-v2" || cmd.startsWith("opencode")) return "opencode";
  if (id === "antigravity" || id === "antigravity-acp" || config?.transport === "agy" || cmd.startsWith("agy")) return "antigravity";
  if (id === "grok" || id === "grok-build" || cmd.startsWith("grok")) return "grok";
  if (id === "cline" || cmd.startsWith("cline")) return "cline";
  if (id === "qwen" || id === "qwen-code" || cmd.startsWith("qwen")) return "qwen";
  return id;
}

function validateJsonObject(text: string, label: string): void {
  const trimmed = text.trim();
  if (!trimmed) return;
  let parsed: unknown;
  try { parsed = JSON.parse(trimmed); }
  catch (err) { throw new Error(`${label} JSON 格式錯誤：${(err as Error).message}`); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} 根節點必須是 JSON 物件（{ ... }）`);
  }
}

function validateToml(text: string, label: string): void {
  if (!text.trim()) return;
  try { parseToml(text, { integersAsBigInt: "asNeeded" }); }
  catch (err) { throw new Error(`${label} TOML 格式錯誤：${(err as Error).message}`); }
}

function validateYaml(text: string, label: string): void {
  if (!text.trim()) return;
  const doc = YAML.parseDocument(text);
  if (doc.errors.length) {
    throw new Error(`${label} YAML 格式錯誤：${doc.errors[0]!.message}`);
  }
}

function descriptorsFor(agentId: string, config: AgentConfig | undefined, bridgeConfigFile: string): FileDescriptor[] {
  const env = config?.env ?? {};
  const home = userHome(env);
  const family = agentFamily(agentId, config);

  switch (family) {
    case "bridge":
      return [{
        id: "config.yaml",
        label: "config.yaml",
        description: "Codeaw Bridge 主設定檔（listen、workspaces、agents、companion、notifications）",
        path: path.resolve(bridgeConfigFile),
        format: "yaml",
        category: "config",
        sensitive: true,
        validate: (text) => {
          const doc = YAML.parseDocument(text);
          if (doc.errors.length) throw new Error(`config.yaml YAML 語法錯誤：${doc.errors[0]!.message}`);
          const parsed = ConfigSchema.safeParse(doc.toJSON() ?? {});
          if (!parsed.success) {
            const issue = parsed.error.issues[0];
            throw new Error(`config.yaml 設定無效 (${issue?.path.join(".") || "root"})：${issue?.message}`);
          }
        },
      }];

    case "codex": {
      const dir = resolveEnvPath(envValue(env, "CODEX_HOME"), path.join(home, ".codex"), home);
      const instructions = firstExisting(dir, ["AGENTS.override.md", "AGENTS.md"], "AGENTS.md");
      return [
        {
          id: "config.toml",
          label: "config.toml",
          description: "Codex 原生設定（model、model_reasoning_effort、model_provider、approval_policy、sandbox_mode、mcp_servers 等）",
          path: path.join(dir, "config.toml"),
          format: "toml",
          category: "config",
          structuredKind: "codex",
          validate: (t) => validateToml(t, "config.toml"),
        },
        {
          id: "instructions",
          label: path.basename(instructions),
          description: "Codex 全域系統指令（AGENTS.md / AGENTS.override.md）",
          path: instructions,
          format: "markdown",
          category: "instructions",
        },
        {
          id: "auth.json",
          label: "auth.json",
          description: "Codex 驗證與 API 金鑰（包含敏感憑證，請小心編輯）",
          path: path.join(dir, "auth.json"),
          format: "json",
          category: "credentials",
          sensitive: true,
          validate: (t) => validateJsonObject(t, "auth.json"),
        },
      ];
    }

    case "claude": {
      const dir = resolveEnvPath(envValue(env, "CLAUDE_CONFIG_DIR"), path.join(home, ".claude"), home);
      const relocated = !!envValue(env, "CLAUDE_CONFIG_DIR");
      const legacyGlobal = path.join(dir, ".config.json");
      const globalConfig = fs.existsSync(legacyGlobal)
        ? legacyGlobal
        : relocated ? path.join(dir, ".claude.json") : path.join(home, ".claude.json");
      return [
        {
          id: "settings.json",
          label: "settings.json",
          description: "Claude Code 原生設定（model、env、permissions、hooks 等）",
          path: path.join(dir, "settings.json"),
          format: "json",
          category: "config",
          structuredKind: "claude",
          validate: (t) => validateJsonObject(t, "settings.json"),
        },
        {
          id: "instructions",
          label: "CLAUDE.md",
          description: "Claude Code 全域系統指令（~/.claude/CLAUDE.md）",
          path: path.join(dir, "CLAUDE.md"),
          format: "markdown",
          category: "instructions",
        },
        {
          id: "global.json",
          label: path.basename(globalConfig),
          description: "Claude Code 全域狀態與使用者層級 MCP Servers",
          path: globalConfig,
          format: "json",
          category: "config",
          sensitive: true,
          validate: (t) => validateJsonObject(t, path.basename(globalConfig)),
        },
      ];
    }

    case "gemini": {
      const dir = resolveEnvPath(envValue(env, "GEMINI_CLI_HOME"), path.join(home, ".gemini"), home);
      return [
        {
          id: "settings.json",
          label: "settings.json",
          description: "Gemini CLI 原生設定（model、auth、mcpServers、theme 等）",
          path: path.join(dir, "settings.json"),
          format: "json",
          category: "config",
          validate: (t) => validateJsonObject(t, "settings.json"),
        },
        {
          id: "instructions",
          label: "GEMINI.md",
          description: "Gemini CLI 全域系統指令",
          path: path.join(dir, "GEMINI.md"),
          format: "markdown",
          category: "instructions",
        },
      ];
    }

    case "kimi": {
      const custom = envValue(env, "KIMI_CODE_HOME") ?? envValue(env, "KIMI_SHARE_DIR");
      const defaultDir = fs.existsSync(path.join(home, ".kimi-code")) ? path.join(home, ".kimi-code") : path.join(home, ".kimi");
      const dir = resolveEnvPath(custom, defaultDir, home);
      return [
        {
          id: "config.toml",
          label: "config.toml",
          description: "Kimi Code 原生設定（default_model、providers、models 等）",
          path: path.join(dir, "config.toml"),
          format: "toml",
          category: "config",
          validate: (t) => validateToml(t, "config.toml"),
        },
        {
          id: "instructions",
          label: "AGENTS.md",
          description: "Kimi Code 全域系統指令",
          path: path.join(dir, "AGENTS.md"),
          format: "markdown",
          category: "instructions",
        },
      ];
    }

    case "hermes": {
      const dir = resolveEnvPath(envValue(env, "HERMES_HOME"), path.join(home, ".hermes"), home);
      return [
        {
          id: "config.yaml",
          label: "config.yaml",
          description: "Hermes Agent 設定（model、provider、tools、mcp 等）",
          path: path.join(dir, "config.yaml"),
          format: "yaml",
          category: "config",
          validate: (t) => validateYaml(t, "config.yaml"),
        },
        {
          id: "env",
          label: ".env",
          description: "Hermes Agent 環境變數與金鑰",
          path: path.join(dir, ".env"),
          format: "env",
          category: "credentials",
          sensitive: true,
        },
      ];
    }

    case "pi": {
      const custom = envValue(env, "PI_CODING_AGENT_DIR");
      const fallback = agentId === "omp" && fs.existsSync(path.join(home, ".omp", "agent"))
        ? path.join(home, ".omp", "agent")
        : path.join(home, ".pi", "agent");
      const dir = resolveEnvPath(custom, fallback, home);
      const instructions = firstExisting(dir, ["AGENTS.md", "SYSTEM.md"]);
      return [
        {
          id: "settings.json",
          label: "settings.json",
          description: "Pi / Oh My Pi 原生設定（defaultProvider、defaultModel、defaultThinkingLevel）",
          path: path.join(dir, "settings.json"),
          format: "json",
          category: "config",
          validate: (t) => validateJsonObject(t, "settings.json"),
        },
        {
          id: "models.json",
          label: "models.json",
          description: "Pi 自訂 Provider 與模型目錄",
          path: path.join(dir, "models.json"),
          format: "json",
          category: "config",
          validate: (t) => validateJsonObject(t, "models.json"),
        },
        {
          id: "instructions",
          label: path.basename(instructions),
          description: "Pi 全域系統指令",
          path: instructions,
          format: "markdown",
          category: "instructions",
        },
      ];
    }

    case "deepseek": {
      const dir = resolveEnvPath(envValue(env, "DSH_HOME"), path.join(home, ".dsh"), home);
      return [
        {
          id: "config.json",
          label: "config.json",
          description: "DeepSeek Harness 原生設定",
          path: path.join(dir, "config.json"),
          format: "json",
          category: "config",
          validate: (t) => validateJsonObject(t, "config.json"),
        },
        {
          id: "instructions",
          label: "AGENTS.md",
          description: "DeepSeek Harness 全域系統指令",
          path: path.join(dir, "AGENTS.md"),
          format: "markdown",
          category: "instructions",
        },
      ];
    }

    case "opencode": {
      const xdg = envValue(env, "XDG_CONFIG_HOME");
      const fallback = xdg ? path.join(xdg, "opencode") : path.join(home, ".config", "opencode");
      const dir = resolveEnvPath(envValue(env, "OPENCODE_CONFIG_DIR"), fallback, home);
      const cfgPath = firstExisting(dir, ["opencode.json", "opencode.jsonc"]);
      return [
        {
          id: "opencode.json",
          label: path.basename(cfgPath),
          description: "OpenCode 全域設定（model、provider、mcp、plugins 等）",
          path: cfgPath,
          format: "json",
          category: "config",
          validate: (t) => {
            if (!cfgPath.endsWith(".jsonc")) validateJsonObject(t, "opencode.json");
          },
        },
        {
          id: "instructions",
          label: "AGENTS.md",
          description: "OpenCode 全域系統指令",
          path: path.join(dir, "AGENTS.md"),
          format: "markdown",
          category: "instructions",
        },
      ];
    }

    case "antigravity": {
      const dir = fs.existsSync(path.join(home, ".gemini", "antigravity-cli"))
        ? path.join(home, ".gemini", "antigravity-cli")
        : path.join(home, ".gemini", "antigravity");
      return [
        {
          id: "settings.json",
          label: "settings.json",
          description: "Antigravity 設定檔",
          path: path.join(dir, "settings.json"),
          format: "json",
          category: "config",
          validate: (t) => validateJsonObject(t, "settings.json"),
        },
        {
          id: "instructions",
          label: "AGENTS.md",
          description: "Antigravity 全域系統指令（~/.gemini/AGENTS.md）",
          path: path.join(home, ".gemini", "AGENTS.md"),
          format: "markdown",
          category: "instructions",
        },
      ];
    }

    case "grok": {
      const dir = resolveEnvPath(envValue(env, "GROK_HOME"), path.join(home, ".grok"), home);
      return [
        {
          id: "config.toml",
          label: "config.toml",
          description: "Grok Build 原生設定（config.toml）",
          path: path.join(dir, "config.toml"),
          format: "toml",
          category: "config",
          validate: (t) => validateToml(t, "config.toml"),
        },
        {
          id: "instructions",
          label: "AGENTS.md",
          description: "Grok Build 全域系統指令",
          path: path.join(dir, "AGENTS.md"),
          format: "markdown",
          category: "instructions",
        },
      ];
    }

    case "cline": {
      const dir = resolveEnvPath(envValue(env, "CLINE_DIR"), path.join(home, ".cline"), home);
      return [
        {
          id: "mcp_settings.json",
          label: "cline_mcp_settings.json",
          description: "Cline MCP 設定檔",
          path: path.join(dir, "data", "settings", "cline_mcp_settings.json"),
          format: "json",
          category: "config",
          validate: (t) => validateJsonObject(t, "cline_mcp_settings.json"),
        },
        {
          id: "instructions",
          label: "AGENTS.md",
          description: "Cline 全域系統指令",
          path: path.join(home, ".agents", "AGENTS.md"),
          format: "markdown",
          category: "instructions",
        },
      ];
    }

    case "qwen": {
      const dir = path.join(home, ".qwen");
      return [
        {
          id: "settings.json",
          label: "settings.json",
          description: "Qwen Code 原生設定",
          path: path.join(dir, "settings.json"),
          format: "json",
          category: "config",
          validate: (t) => validateJsonObject(t, "settings.json"),
        },
        {
          id: "instructions",
          label: "AGENTS.md",
          description: "Qwen Code 全域系統指令",
          path: path.join(dir, "AGENTS.md"),
          format: "markdown",
          category: "instructions",
        },
      ];
    }

    default:
      return [];
  }
}

function revisionOf(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function extractCodexStructured(text: string): Record<string, unknown> {
  if (!text.trim()) return {};
  try {
    const parsed = parseToml(text, { integersAsBigInt: "asNeeded" }) as Record<string, any>;
    const ws = parsed.sandbox_workspace_write;
    return {
      model: typeof parsed.model === "string" ? parsed.model : "",
      model_reasoning_effort: typeof parsed.model_reasoning_effort === "string" ? parsed.model_reasoning_effort : "",
      model_provider: typeof parsed.model_provider === "string" ? parsed.model_provider : "",
      approval_policy: typeof parsed.approval_policy === "string" ? parsed.approval_policy : "",
      sandbox_mode: typeof parsed.sandbox_mode === "string" ? parsed.sandbox_mode : "",
      network_access: typeof ws === "object" && ws !== null && typeof ws.network_access === "boolean" ? ws.network_access : false,
    };
  } catch {
    return {};
  }
}

function extractClaudeStructured(text: string): Record<string, unknown> {
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text) as Record<string, any>;
    const env = typeof parsed.env === "object" && parsed.env !== null && !Array.isArray(parsed.env) ? parsed.env : {};
    return {
      model: typeof parsed.model === "string" ? parsed.model : "",
      ANTHROPIC_BASE_URL: typeof env.ANTHROPIC_BASE_URL === "string" ? env.ANTHROPIC_BASE_URL : "",
      ANTHROPIC_AUTH_TOKEN: typeof env.ANTHROPIC_AUTH_TOKEN === "string" ? env.ANTHROPIC_AUTH_TOKEN : "",
      ANTHROPIC_MODEL: typeof env.ANTHROPIC_MODEL === "string" ? env.ANTHROPIC_MODEL : "",
      ANTHROPIC_DEFAULT_SONNET_MODEL: typeof env.ANTHROPIC_DEFAULT_SONNET_MODEL === "string" ? env.ANTHROPIC_DEFAULT_SONNET_MODEL : "",
      ANTHROPIC_DEFAULT_OPUS_MODEL: typeof env.ANTHROPIC_DEFAULT_OPUS_MODEL === "string" ? env.ANTHROPIC_DEFAULT_OPUS_MODEL : "",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: typeof env.ANTHROPIC_DEFAULT_HAIKU_MODEL === "string" ? env.ANTHROPIC_DEFAULT_HAIKU_MODEL : "",
    };
  } catch {
    return {};
  }
}

/** Patch top-level string keys and [sandbox_workspace_write].network_access in Codex config.toml while preserving comments. */
export function patchCodexConfigToml(text: string, patch: Record<string, unknown>): string {
  const stringKeys = ["model", "model_reasoning_effort", "model_provider", "approval_policy", "sandbox_mode"] as const;
  const setUpdates: Record<string, string> = {};
  const removeKeys = new Set<string>();
  for (const key of stringKeys) {
    if (!(key in patch)) continue;
    const raw = patch[key];
    if (raw === null || raw === "") removeKeys.add(key);
    else if (typeof raw === "string") setUpdates[key] = raw.trim();
    else throw new Error(`無效的 Codex 欄位 ${key}`);
  }
  let next = text;
  if (Object.keys(setUpdates).length) {
    next = patchCodexDefaults(next, setUpdates);
  }
  if (removeKeys.size) {
    const lines = next.split(/\r?\n/);
    const nl = next.includes("\r\n") ? "\r\n" : "\n";
    let inSection = false;
    const kept: string[] = [];
    for (const line of lines) {
      if (/^\s*\[/.test(line)) inSection = true;
      if (!inSection) {
        const m = line.match(/^\s*(?:"([^"\n]+)"|'([^'\n]+)'|([\w-]+))\s*=/);
        const key = m && (m[1] ?? m[2] ?? m[3]);
        if (key && removeKeys.has(key)) continue;
      }
      kept.push(line);
    }
    next = kept.join(nl);
  }
  if ("network_access" in patch && typeof patch.network_access === "boolean") {
    const value = patch.network_access;
    const nl = next.includes("\r\n") ? "\r\n" : "\n";
    const sectionHeader = /^\[sandbox_workspace_write\]\s*(?:#.*)?$/m;
    const match = sectionHeader.exec(next);
    if (match) {
      const start = match.index + match[0].length;
      const rest = next.slice(start);
      const nextSection = /\r?\n\s*\[/.exec(rest);
      const end = nextSection ? start + nextSection.index : next.length;
      let body = next.slice(start, end);
      const keyLine = /^(\s*network_access\s*=\s*)(?:true|false)(.*)$/m;
      if (keyLine.test(body)) {
        body = body.replace(keyLine, `$1${value}$2`);
      } else {
        body = `${nl}network_access = ${value}${body}`;
      }
      next = next.slice(0, start) + body + next.slice(end);
    } else if (value) {
      const suffix = next.length && !next.endsWith("\n") ? nl : "";
      next = `${next}${suffix}${next.trim() ? nl : ""}[sandbox_workspace_write]${nl}network_access = true${nl}`;
    }
  }
  validateToml(next, "config.toml");
  return next;
}

/** Patch common Claude Code settings.json fields while preserving all unrelated keys. */
export function patchClaudeSettingsJson(text: string, patch: Record<string, unknown>): string {
  const root: Record<string, any> = text.trim() ? JSON.parse(text) : {};
  if (!root || typeof root !== "object" || Array.isArray(root)) {
    throw new Error("settings.json 根節點必須是 JSON 物件");
  }
  if ("model" in patch) {
    const val = typeof patch.model === "string" ? patch.model.trim() : "";
    if (val) root.model = val;
    else delete root.model;
  }
  const envKeys = [
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  ] as const;
  const touchesEnv = envKeys.some((k) => k in patch);
  if (touchesEnv) {
    const env = typeof root.env === "object" && root.env !== null && !Array.isArray(root.env) ? { ...root.env } : {};
    for (const key of envKeys) {
      if (!(key in patch)) continue;
      const val = typeof patch[key] === "string" ? patch[key].trim() : "";
      if (val) env[key] = val;
      else delete env[key];
    }
    if (Object.keys(env).length) root.env = env;
    else delete root.env;
  }
  return JSON.stringify(root, null, 2) + "\n";
}

function resolveDescriptor(bridgeConfigFile: string, agentId: string, fileId: string): FileDescriptor {
  const loaded = loadConfig(bridgeConfigFile);
  const cfg = agentId === "bridge" ? undefined : loaded.config.agents[agentId];
  const files = descriptorsFor(agentId, cfg, bridgeConfigFile);
  const found = files.find((f) => f.id === fileId);
  if (!found) throw new Error(`找不到 Agent「${agentId}」的設定檔「${fileId}」`);
  checkTermuxPath(found.path);
  return found;
}

export function listAgentConfigFiles(bridgeConfigFile: string, agentId: string): NativeConfigFileInfo[] {
  const loaded = loadConfig(bridgeConfigFile);
  const cfg = agentId === "bridge" ? undefined : loaded.config.agents[agentId];
  return descriptorsFor(agentId, cfg, bridgeConfigFile).map((d) => ({
    id: d.id,
    label: d.label,
    description: d.description,
    path: d.path,
    exists: fs.existsSync(d.path),
    format: d.format,
    category: d.category,
    sensitive: !!d.sensitive,
    ...(d.structuredKind ? { structuredKind: d.structuredKind } : {}),
  }));
}

export function readAgentConfigFile(bridgeConfigFile: string, agentId: string, fileId: string): NativeConfigFileContent {
  const d = resolveDescriptor(bridgeConfigFile, agentId, fileId);
  let exists = false;
  let content = "";
  const stat = fs.lstatSync(d.path, { throwIfNoEntry: false });
  if (stat) {
    if (stat.isSymbolicLink()) {
      const target = fs.realpathSync(d.path);
      checkTermuxPath(target);
      const tstat = fs.statSync(target);
      if (!tstat.isFile()) throw new Error("設定路徑不是一般檔案");
      if (tstat.size > MAX_CONFIG_BYTES) throw new Error("設定檔超過 1 MiB 上限，無法在 App 中編輯");
      content = fs.readFileSync(target, "utf8");
      exists = true;
    } else if (stat.isFile()) {
      if (stat.size > MAX_CONFIG_BYTES) throw new Error("設定檔超過 1 MiB 上限，無法在 App 中編輯");
      content = fs.readFileSync(d.path, "utf8");
      exists = true;
    } else {
      throw new Error("設定路徑不是一般檔案");
    }
  }
  const structured = d.structuredKind === "codex" ? extractCodexStructured(content)
    : d.structuredKind === "claude" ? extractClaudeStructured(content)
    : undefined;
  return {
    id: d.id,
    label: d.label,
    description: d.description,
    path: d.path,
    exists,
    format: d.format,
    category: d.category,
    sensitive: !!d.sensitive,
    ...(d.structuredKind ? { structuredKind: d.structuredKind } : {}),
    content,
    revision: revisionOf(content),
    ...(structured ? { structured } : {}),
  };
}

export function writeAgentConfigFile(
  bridgeConfigFile: string,
  agentId: string,
  fileId: string,
  content: string,
  expectedRevision?: string,
): { path: string; revision: string; structured?: Record<string, unknown> } {
  if (typeof content !== "string") throw new Error("設定檔內容必須是文字");
  if (Buffer.byteLength(content, "utf8") > MAX_CONFIG_BYTES) {
    throw new Error("設定檔內容超過 1 MiB 上限");
  }
  const d = resolveDescriptor(bridgeConfigFile, agentId, fileId);
  if (expectedRevision !== undefined) {
    const current = readAgentConfigFile(bridgeConfigFile, agentId, fileId);
    if (current.revision !== expectedRevision) {
      throw new Error("設定檔已在電腦端變更，請重新載入後再儲存");
    }
  }
  d.validate?.(content);
  fs.mkdirSync(path.dirname(d.path), { recursive: true, mode: 0o700 });
  const target = fs.existsSync(d.path) && fs.lstatSync(d.path).isSymbolicLink() ? fs.realpathSync(d.path) : d.path;
  checkTermuxPath(target);
  writeFileAtomic(target, content);
  if (process.platform !== "win32" && (d.sensitive || d.format === "toml" || d.format === "json" || d.format === "yaml")) {
    try { fs.chmodSync(target, 0o600); } catch { /* best effort */ }
  }
  const structured = d.structuredKind === "codex" ? extractCodexStructured(content)
    : d.structuredKind === "claude" ? extractClaudeStructured(content)
    : undefined;
  return { path: d.path, revision: revisionOf(content), ...(structured ? { structured } : {}) };
}

export function patchStructuredAgentConfig(
  bridgeConfigFile: string,
  agentId: string,
  fileId: string,
  patch: Record<string, unknown>,
  expectedRevision?: string,
): { path: string; content: string; revision: string; structured?: Record<string, unknown> } {
  const current = readAgentConfigFile(bridgeConfigFile, agentId, fileId);
  if (expectedRevision !== undefined && current.revision !== expectedRevision) {
    throw new Error("設定檔已在電腦端變更，請重新載入後再儲存");
  }
  let next: string;
  if (current.structuredKind === "codex") {
    next = patchCodexConfigToml(current.content, patch);
  } else if (current.structuredKind === "claude") {
    next = patchClaudeSettingsJson(current.content, patch);
  } else {
    throw new Error("此設定檔不支援快速結構化編輯，請直接編輯原始文字");
  }
  const saved = writeAgentConfigFile(bridgeConfigFile, agentId, fileId, next, current.revision);
  return { ...saved, content: next };
}
