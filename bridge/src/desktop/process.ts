import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { controlAddress, runningStatus } from "./control.js";
import { DIALOG_SCRIPT } from "./windows-dialogs.js";
import { desktopEnvironment } from "../util/environment.js";
import { termux } from "../util/termux.js";
import { writeFileAtomic } from "../util/paths.js";
import { launchWindowsProcess, windowsLauncher } from "./windows-launcher.js";

/** Launch in the caller's interactive session, including when the bridge runs in SCM Session 0. */
export async function launchDesktop(file: string): Promise<void> {
  if (process.platform === "darwin" || process.platform === "linux") return launchUnixDesktop(file);
  if (process.platform !== "win32") throw new Error("No desktop helper for this platform");
  const directory = path.join(path.dirname(file), "runtime");
  fs.mkdirSync(directory, { recursive: true });
  const script = path.join(directory, "dialogs.ps1");
  writeFileAtomic(script, "\ufeff" + DIALOG_SCRIPT);
  const logFile = path.join(path.dirname(file), "desktop.log");
  const readyFile = path.join(directory, `tray-ready-${crypto.randomUUID()}.json`);
  // Standalone builds carry the icon in their PE resources; Node builds ship the ICO asset.
  const invocation = bridgeInvocation();
  const iconPath = invocation.args.length ? fileURLToPath(new URL("../assets/codeaw.ico", import.meta.url)) : invocation.executable;
  const tray = path.join(path.dirname(windowsLauncher()), "codeaw-tray.exe");
  const client = invocation.args.length
    ? path.resolve(fileURLToPath(new URL("../../../app/build/windows/", import.meta.url)), process.arch, "runner/Release/codeaw.exe")
    : path.join(path.dirname(invocation.executable), "client/codeaw.exe");
  const args = [controlAddress(file).replace(/^\\\\\.\\pipe\\/, ""), readyFile, iconPath, script, client];
  try {
    const pid = await launchWindowsProcess(tray, args, directory, logFile);
    for (let attempt = 0; attempt < 100; attempt++) {
      if (fs.existsSync(readyFile)) return;
      try { process.kill(pid, 0); }
      catch { throw new Error(`Windows system tray exited before it was ready. See ${logFile}`); }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Windows system tray startup timed out. See ${logFile}`);
  } finally { fs.rmSync(readyFile, { force: true }); }
}

async function launchUnixDesktop(file: string): Promise<void> {
  const linux = process.platform === "linux";
  const name = linux ? "codeaw-menu.py" : "codeaw-menu";
  const candidates = [path.join(path.dirname(process.execPath), name),
    fileURLToPath(new URL(`../assets/${name}`, import.meta.url)),
    fileURLToPath(new URL(`../../dist/assets/${name}`, import.meta.url))];
  const helper = candidates.find((candidate) => fs.existsSync(candidate));
  if (!helper) throw new Error(`Missing ${name}. Install a complete desktop release.`);
  const executable = linux ? "/usr/bin/python3" : helper;
  const args = linux ? ["-I", helper] : [];
  const client = path.join(path.dirname(helper), linux ? "client/codeaw" : "client/codeaw.app/Contents/MacOS/codeaw");
  if (fs.existsSync(client)) args.push("--client", client);
  const directory = path.join(path.dirname(file), "runtime");
  fs.mkdirSync(directory, { recursive: true });
  const readyFile = path.join(directory, `tray-ready-${crypto.randomUUID()}.json`);
  const logFile = path.join(path.dirname(file), "desktop.log");
  const log = fs.openSync(logFile, "a", 0o600);
  let exited = false;
  try {
    const child = spawn(executable, [...args, "--socket", controlAddress(file), "--ready", readyFile], {
      detached: true, stdio: ["ignore", log, log], env: desktopEnvironment(),
    });
    child.once("error", () => { exited = true; });
    child.once("exit", () => { exited = true; });
    child.unref();
    for (let attempt = 0; attempt < 100; attempt++) {
      if (fs.existsSync(readyFile)) return;
      if (exited) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const reason = linux ? "Linux menu requires Python 3, PyGObject, GTK 3 and a graphical session." : "Cannot start the macOS menu bar.";
    throw new Error(`${reason} See ${logFile}`);
  } finally { fs.closeSync(log); fs.rmSync(readyFile, { force: true }); }
}

/** Works for Node source/builds and Bun's standalone executable. */
export function bridgeInvocation(): { executable: string; args: string[] } {
  const bundled = !!(globalThis as typeof globalThis & { Bun?: { isStandaloneExecutable?: boolean } }).Bun?.isStandaloneExecutable;
  if (bundled) return { executable: process.execPath, args: [] };
  const entry = fileURLToPath(new URL("../index.js", import.meta.url));
  const source = !fs.existsSync(entry);
  // With termux-exec, /proc/self/exe (and process.execPath) can be linker64.
  const executable = termux ? path.join(termux, "bin/node") : process.execPath;
  return { executable, args: [...(source && !process.versions.bun ? ["--import", import.meta.resolve("tsx")] : []),
    source ? entry.replace(/\.js$/, ".ts") : entry] };
}

const BACKGROUND_START_TIMEOUT = 10_000;

export async function startBackground(file: string, options: { port?: number; tray?: boolean; debug?: boolean } = {}) {
  // The control pipe opens before synchronous startup work finishes. Give a
  // connected probe the remaining startup budget, not the short CLI status timeout.
  const existingDeadline = Date.now() + BACKGROUND_START_TIMEOUT;
  for (;;) {
    const remaining = existingDeadline - Date.now();
    if (remaining <= 0) throw new Error("Existing bridge did not finish starting or stopping");
    const existing = await runningStatus(file, remaining);
    if (!existing) break;
    if (existing.state === "running") return existing;
    if (existing.state === "error") throw new Error("Bridge is in an error state. Fix the config and run codeaw-bridge restart.");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const home = path.dirname(file);
  fs.mkdirSync(home, { recursive: true });
  const logFile = path.join(home, "bridge.log");
  // Rotate before opening the inherited descriptor; no log contents enter the CLI response.
  if (fs.existsSync(logFile) && fs.statSync(logFile).size > 5 * 1024 * 1024) {
    fs.rmSync(logFile + ".1", { force: true });
    fs.renameSync(logFile, logFile + ".1");
  }
  const invocation = bridgeInvocation();
  const args = [...invocation.args, "start", "--headless", "--config", file];
  if (options.port !== undefined) args.push("--port", String(options.port));
  if (options.tray) args.push("--tray");
  if (options.debug) args.push("--debug");
  let error: Error | undefined;
  let exited = false;
  let childPid: number | undefined;
  if (process.platform === "win32") {
    childPid = await launchWindowsProcess(invocation.executable, args, home, logFile);
  } else {
    const fd = fs.openSync(logFile, "a", 0o600);
    try {
      const child = spawn(invocation.executable, args, { cwd: home, detached: true, stdio: ["ignore", fd, fd] });
      child.once("error", (err) => { error = err; });
      child.once("exit", () => { exited = true; });
      child.unref();
    } finally { fs.closeSync(fd); }
  }
  const startupDeadline = Date.now() + BACKGROUND_START_TIMEOUT;
  for (;;) {
    if (error) throw error;
    const remaining = startupDeadline - Date.now();
    if (remaining <= 0) throw new Error(`Background bridge startup timed out. See ${logFile}`);
    const status = await runningStatus(file, remaining);
    if (status?.state === "running") return status;
    if (childPid) { try { process.kill(childPid, 0); } catch { exited = true; } }
    if (exited) throw new Error(`Background bridge could not start. See ${logFile}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
