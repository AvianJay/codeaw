import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { bridgeInvocation } from "./process.js";
import { launchdPlist, quoteWindowsArgument, serviceName } from "./service.js";
import { windowsLauncher } from "./windows-launcher.js";
import { termux } from "../util/termux.js";
import { TermuxCapabilities, termuxBootScriptPath } from "../termux/capabilities.js";

export function loginPlistPath(file: string): string {
  return path.join(os.homedir(), "Library", "LaunchAgents", `tw.codeaw.${serviceName(file)}.tray.plist`);
}

const exec = promisify(execFile);
const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";

export function loginCommand(file: string, invocation = bridgeInvocation(), launcher = windowsLauncher()): string {
  // Keep the installed Run entry short; don't repeat the state and install paths.
  if (!invocation.args.length && path.win32.basename(invocation.executable).toLowerCase() === "codeaw-bridge.exe") {
    return [launcher, "--open", "tray", "--config", file].map(quoteWindowsArgument).join(" ");
  }
  const args = [...invocation.args, "tray", "--config", file];
  return [launcher, "--launch", path.dirname(file), path.join(path.dirname(file), "desktop-launch.log"), invocation.executable, ...args]
    .map(quoteWindowsArgument).join(" ");
}

export async function loginStartupEnabled(file: string): Promise<boolean> {
  if (termux) return fs.existsSync(termuxBootScriptPath());
  if (process.platform === "darwin") return fs.existsSync(loginPlistPath(file));
  if (process.platform !== "win32") throw new Error("Login tray startup is available on Windows");
  try {
    await exec("reg.exe", ["query", RUN_KEY, "/v", serviceName(file)], { windowsHide: true, timeout: 5000 });
    return true;
  } catch (err) {
    if ((err as { code?: number }).code === 1) return false;
    throw new Error("Cannot query Windows login startup");
  }
}

export async function setLoginStartup(file: string, enabled: boolean): Promise<void> {
  if (termux) {
    await new TermuxCapabilities({ file }).setAutostart(enabled);
    return;
  }
  if (process.platform === "darwin") {
    const target = loginPlistPath(file);
    if (enabled) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const plist = launchdPlist(file, `tw.codeaw.${serviceName(file)}.tray`, bridgeInvocation(), true)
        .replace("<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>\n", "");
      fs.writeFileSync(target, plist, { mode: 0o600 });
    } else {
      const label = `gui/${process.getuid!()}/tw.codeaw.${serviceName(file)}.tray`;
      try { await exec("launchctl", ["bootout", label], { timeout: 5000 }); }
      catch (error) { if (!Number.isInteger((error as { code?: number }).code)) throw error; }
      fs.rmSync(target, { force: true });
    }
    return;
  }
  if (process.platform !== "win32") throw new Error("Login tray startup is available on Windows");
  if (enabled) await exec("reg.exe", ["add", RUN_KEY, "/v", serviceName(file), "/t", "REG_SZ", "/d", loginCommand(file), "/f"], { windowsHide: true });
  else if (await loginStartupEnabled(file)) await exec("reg.exe", ["delete", RUN_KEY, "/v", serviceName(file), "/f"], { windowsHide: true });
}
