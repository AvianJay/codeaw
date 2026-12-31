import { execFile as execFileCb, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import YAML from "yaml";
import { ConfigSchema, loadConfig } from "../config.js";
import { bridgeInvocation } from "../desktop/process.js";
import { serviceName } from "../desktop/service.js";
import { writeFileAtomic } from "../util/paths.js";
import { checkTermuxPath, termux as runtimeTermux } from "../util/termux.js";

const execFile = promisify(execFileCb);

export const TERMUX_OPTIONAL_PACKAGES = [
  { id: "termux-services", label: "Termux Services (runit)", description: "背景守護程序管理（sv up/down/restart），讓 Bridge 在背景自動重啟" },
  { id: "tmux", label: "tmux", description: "持久終端分頁與多重會話管理" },
  { id: "python", label: "Python", description: "執行 Companion Python 腳本與 Python 型 Agent" },
  { id: "uv", label: "uv", description: "快速安裝與隔離 Python ACP Agent（uvx）" },
  { id: "termux-api", label: "Termux:API", description: "喚醒鎖、系統通知、剪貼簿、電量與 Android 整合（需搭配 Termux:API App）" },
  { id: "gh", label: "GitHub CLI (gh)", description: "Orchestrator 建立/審查 PR 與檢視 CI 紀錄" },
  { id: "ripgrep", label: "ripgrep (rg)", description: "極速程式碼全文搜尋" },
  { id: "openssh", label: "OpenSSH", description: "SSH 連線與 Subbridge 遠端部署" },
  { id: "jq", label: "jq", description: "JSON 命令列處理工具" },
] as const;

const ALLOWED_PACKAGES = new Set<string>(TERMUX_OPTIONAL_PACKAGES.map((p) => p.id));

const quoteSh = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

export interface TermuxExecResult {
  stdout: string;
  stderr: string;
  status: number;
}

export type TermuxRunner = (cmd: string, args: string[], timeoutMs?: number) => Promise<TermuxExecResult>;

async function defaultRunner(cmd: string, args: string[], timeoutMs = 15_000): Promise<TermuxExecResult> {
  try {
    const { stdout, stderr } = await execFile(cmd, args, {
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      encoding: "utf8",
    });
    return { stdout: stdout ?? "", stderr: stderr ?? "", status: 0 };
  } catch (err: any) {
    return {
      stdout: typeof err?.stdout === "string" ? err.stdout : "",
      stderr: typeof err?.stderr === "string" ? err.stderr : (err?.message ?? String(err)),
      status: typeof err?.code === "number" ? err.code : 1,
    };
  }
}

export function termuxServiceBaseDir(prefix: string, env = process.env): string {
  const svdir = env.SVDIR?.trim();
  if (svdir && svdir.startsWith(prefix + "/")) return svdir;
  return path.posix.join(prefix, "var", "service");
}

export function termuxServiceDir(file: string, prefix: string, env = process.env): string {
  return path.posix.join(termuxServiceBaseDir(prefix, env), serviceName(file));
}

export function termuxBootScriptPath(home = os.homedir()): string {
  return path.join(home, ".termux", "boot", "codeaw-bridge.sh");
}

export function termuxRunitScripts(
  file: string,
  prefix: string,
  home: string,
  invocation = bridgeInvocation(),
): { run: string; logRun: string; logDir: string } {
  const config = path.resolve(file);
  const configHome = path.dirname(config);
  const logDir = path.join(configHome, "logs", "service");
  const binPath = path.posix.join(prefix, "bin");
  const args = [invocation.executable, ...invocation.args, "start", "--headless", "--config", config]
    .map(quoteSh)
    .join(" ");
  const run = [
    `#!${binPath}/sh`,
    "exec 2>&1",
    "umask 077",
    `export HOME=${quoteSh(home)}`,
    `export PREFIX=${quoteSh(prefix)}`,
    `export PATH=${quoteSh(`${binPath}:${home}/.local/bin`)}`,
    `cd ${quoteSh(configHome)} || exit 1`,
    `exec ${args}`,
    "",
  ].join("\n");
  const logRun = [
    `#!${binPath}/sh`,
    `exec ${quoteSh(path.posix.join(binPath, "svlogd"))} -tt ${quoteSh(logDir)}`,
    "",
  ].join("\n");
  return { run, logRun, logDir };
}

export function termuxBootScript(
  file: string,
  prefix: string,
  home: string,
  invocation = bridgeInvocation(),
): string {
  const name = serviceName(file);
  const binPath = path.posix.join(prefix, "bin");
  const svDir = termuxServiceDir(file, prefix);
  const config = path.resolve(file);
  const logFile = path.join(path.dirname(config), "bridge.log");
  const startCmd = [invocation.executable, ...invocation.args, "start", "--headless", "--config", config]
    .map(quoteSh)
    .join(" ");
  return [
    `#!${binPath}/sh`,
    "# Managed by codeaw-bridge (Termux:Boot)",
    "umask 077",
    `export HOME=${quoteSh(home)}`,
    `export PREFIX=${quoteSh(prefix)}`,
    `export PATH=${quoteSh(`${binPath}:${home}/.local/bin`)}`,
    'command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock || true',
    `if [ -d ${quoteSh(svDir)} ] && command -v sv >/dev/null 2>&1; then`,
    `  sv up ${quoteSh(name)} >/dev/null 2>&1 || true`,
    "else",
    `  nohup ${startCmd} >> ${quoteSh(logFile)} 2>&1 &`,
    "fi",
    "",
  ].join("\n");
}

function hasTool(prefix: string, name: string): boolean {
  const direct = path.join(prefix, "bin", name);
  try {
    fs.accessSync(direct, fs.constants.X_OK);
    return true;
  } catch { /* check PATH */ }
  const which = spawnSync(process.platform === "win32" ? "where" : "which", [name], { stdio: "ignore", timeout: 1500 });
  return which.status === 0;
}

export interface TermuxCapabilitiesDeps {
  file: string;
  prefix?: string;
  home?: string;
  run?: TermuxRunner;
  probeTool?: (name: string) => boolean;
  invocation?: () => { executable: string; args: string[] };
}

export class TermuxCapabilities {
  private readonly file: string;
  private readonly prefix: string | undefined;
  private readonly home: string;
  private readonly run: TermuxRunner;
  private readonly probeTool: (name: string) => boolean;
  private readonly invocation: () => { executable: string; args: string[] };
  private wakeLockHeld = false;

  constructor(deps: TermuxCapabilitiesDeps) {
    this.file = path.resolve(deps.file);
    this.prefix = deps.prefix ?? runtimeTermux;
    this.home = deps.home ?? os.homedir();
    this.run = deps.run ?? defaultRunner;
    this.probeTool = deps.probeTool ?? ((name) => !!this.prefix && hasTool(this.prefix, name));
    this.invocation = deps.invocation ?? bridgeInvocation;
  }

  private requirePrefix(): string {
    if (!this.prefix) throw new Error("此功能僅支援原生 Android Termux 環境");
    return this.prefix;
  }

  private readServiceLogs(maxLines = 120): string {
    const configHome = path.dirname(this.file);
    const candidates = [
      path.join(configHome, "logs", "service", "current"),
      path.join(configHome, "bridge.log"),
    ];
    for (const candidate of candidates) {
      if (!fs.existsSync(candidate)) continue;
      try {
        const text = fs.readFileSync(candidate, "utf8");
        const lines = text.split(/\r?\n/);
        return lines.slice(-maxLines).join("\n").trim() || "(目前沒有日誌輸出)";
      } catch { /* try next */ }
    }
    return "(尚未產生服務日誌)";
  }

  async status() {
    const prefix = this.requirePrefix();
    const name = serviceName(this.file);
    const svcDir = termuxServiceDir(this.file, prefix);
    const svAvailable = this.probeTool("sv");
    const installed = fs.existsSync(path.join(svcDir, "run"));
    let running = false;
    let statusText = installed ? "已安裝" : "尚未安裝";
    if (installed && svAvailable) {
      const res = await this.run(path.join(prefix, "bin", "sv"), ["status", name], 5000);
      statusText = (res.stdout || res.stderr).trim() || statusText;
      running = /^run:/i.test(statusText);
    } else if (!svAvailable) {
      statusText = "尚未安裝 termux-services（請執行 pkg install termux-services 後重開 Termux）";
    }
    const bootPath = termuxBootScriptPath(this.home);
    const bootInstalled = fs.existsSync(bootPath);
    const wakeLockSupported = this.probeTool("termux-wake-lock");
    let tmuxEnabled = false;
    try { tmuxEnabled = !!loadConfig(this.file).config.terminal?.tmux; } catch { /* ignore */ }
    const tools: Record<string, boolean> = {
      node: this.probeTool("node"),
      npm: this.probeTool("npm"),
      git: this.probeTool("git"),
      python: this.probeTool("python") || this.probeTool("python3"),
      uv: this.probeTool("uv"),
      tmux: this.probeTool("tmux"),
      sv: svAvailable,
      wakeLock: wakeLockSupported,
      termuxApi: this.probeTool("termux-notification") || this.probeTool("termux-battery-status"),
      gh: this.probeTool("gh"),
      rg: this.probeTool("rg"),
      sshd: this.probeTool("sshd"),
      jq: this.probeTool("jq"),
    };
    const pkgInstalled: Record<string, boolean> = {
      "termux-services": tools.sv,
      tmux: tools.tmux,
      python: tools.python,
      uv: tools.uv,
      "termux-api": tools.termuxApi,
      gh: tools.gh,
      ripgrep: tools.rg,
      openssh: tools.sshd,
      jq: tools.jq,
    };
    return {
      prefix,
      home: this.home,
      nodeVersion: process.version,
      tools,
      packages: TERMUX_OPTIONAL_PACKAGES.map((pkg) => ({
        ...pkg,
        installed: !!pkgInstalled[pkg.id],
      })),
      service: {
        name,
        dir: svcDir,
        svAvailable,
        installed,
        running,
        statusText,
      },
      boot: {
        installed: bootInstalled,
        path: bootPath,
      },
      wakeLock: {
        supported: wakeLockSupported,
        held: this.wakeLockHeld,
      },
      tmux: {
        available: tools.tmux,
        enabled: tmuxEnabled,
      },
    };
  }

  async serviceAction(action: string): Promise<{ ok: boolean; output: string; status: Awaited<ReturnType<TermuxCapabilities["status"]>> }> {
    const prefix = this.requirePrefix();
    const valid = ["install", "uninstall", "start", "stop", "restart", "status", "logs"] as const;
    if (!valid.includes(action as any)) {
      throw new Error(`不支援的 Termux 服務動作：${action}`);
    }
    const name = serviceName(this.file);
    const svcDir = termuxServiceDir(this.file, prefix);
    const svBin = path.join(prefix, "bin", "sv");

    if (action === "logs") {
      return { ok: true, output: this.readServiceLogs(), status: await this.status() };
    }

    if (action === "install") {
      if (!this.probeTool("sv")) {
        throw new Error("尚未安裝 termux-services。請先在 Termux 執行 `pkg install termux-services`，並重新開啟 Termux 後再安裝服務。");
      }
      const { run, logRun, logDir } = termuxRunitScripts(this.file, prefix, this.home, this.invocation());
      fs.mkdirSync(path.join(svcDir, "log"), { recursive: true, mode: 0o700 });
      fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
      writeFileAtomic(path.join(svcDir, "run"), run);
      writeFileAtomic(path.join(svcDir, "log", "run"), logRun);
      try {
        fs.chmodSync(path.join(svcDir, "run"), 0o700);
        fs.chmodSync(path.join(svcDir, "log", "run"), 0o700);
      } catch { /* non-posix host tests */ }
      fs.rmSync(path.join(svcDir, "down"), { force: true });
      return {
        ok: true,
        output: `已安裝 Termux runit 服務 ${name}（${svcDir}）。可執行 sv up ${name} 或在下方按「啟動」。`,
        status: await this.status(),
      };
    }

    if (action === "uninstall") {
      if (this.probeTool("sv")) {
        await this.run(svBin, ["down", name], 5000).catch(() => undefined);
      }
      fs.rmSync(svcDir, { recursive: true, force: true });
      return {
        ok: true,
        output: `已移除 Termux 服務 ${name}。`,
        status: await this.status(),
      };
    }

    if (!this.probeTool("sv")) {
      throw new Error("找不到 sv 指令，請先安裝 termux-services（pkg install termux-services）");
    }
    const svCmd = { start: "up", stop: "down", restart: "restart", status: "status" }[action as "start" | "stop" | "restart" | "status"];
    const res = await this.run(svBin, [svCmd, name], 10_000);
    if (res.status !== 0 && action !== "status") {
      throw new Error((res.stderr || res.stdout || `sv ${svCmd} 失敗`).trim());
    }
    return {
      ok: res.status === 0,
      output: (res.stdout || res.stderr || `sv ${svCmd} 完成`).trim(),
      status: await this.status(),
    };
  }

  async setWakeLock(enabled: boolean) {
    const prefix = this.requirePrefix();
    const cmd = enabled ? "termux-wake-lock" : "termux-wake-unlock";
    if (!this.probeTool(cmd)) {
      throw new Error(`找不到 ${cmd}。請確認已使用原生 Termux 環境。`);
    }
    const res = await this.run(path.join(prefix, "bin", cmd), [], 5000);
    if (res.status !== 0) {
      throw new Error((res.stderr || res.stdout || `${cmd} 失敗`).trim());
    }
    this.wakeLockHeld = enabled;
    return { ok: true, held: this.wakeLockHeld, status: await this.status() };
  }

  async setAutostart(enabled: boolean) {
    const prefix = this.requirePrefix();
    const bootPath = termuxBootScriptPath(this.home);
    checkTermuxPath(bootPath);
    if (enabled) {
      fs.mkdirSync(path.dirname(bootPath), { recursive: true, mode: 0o700 });
      writeFileAtomic(bootPath, termuxBootScript(this.file, prefix, this.home, this.invocation()));
      try { fs.chmodSync(bootPath, 0o700); } catch { /* non-posix host tests */ }
    } else {
      fs.rmSync(bootPath, { force: true });
    }
    return { ok: true, installed: enabled, path: bootPath, status: await this.status() };
  }

  async setTmux(enabled: boolean) {
    this.requirePrefix();
    const doc = YAML.parseDocument(fs.readFileSync(this.file, "utf8"));
    if (doc.errors.length) throw new Error("config.yaml 包含無效的 YAML");
    doc.setIn(["terminal", "tmux"], enabled);
    if (!ConfigSchema.safeParse(doc.toJSON()).success) throw new Error("無效的 terminal.tmux 設定");
    writeFileAtomic(this.file, doc.toString());
    return { ok: true, enabled, status: await this.status() };
  }

  async installPackage(pkg: string) {
    const prefix = this.requirePrefix();
    if (!ALLOWED_PACKAGES.has(pkg)) {
      throw new Error(`不允許直接安裝的套件：${pkg}`);
    }
    const pkgBin = path.join(prefix, "bin", "pkg");
    const res = await this.run(pkgBin, ["install", "-y", pkg], 300_000);
    if (res.status !== 0) {
      throw new Error(`安裝 ${pkg} 失敗：${(res.stderr || res.stdout).trim().slice(0, 600)}`);
    }
    return {
      ok: true,
      package: pkg,
      output: (res.stdout || `已安裝 ${pkg}`).trim().slice(-2000),
      status: await this.status(),
    };
  }
}
