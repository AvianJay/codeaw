// Exercise the packaged Windows CLI, including the tray's lifetime after the CLI exits.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";

if (process.platform !== "win32") throw new Error("Tray smoke requires Windows");
const executable = path.resolve(process.argv[2] ?? "dist/bin/codeaw-bridge.exe");
const launcher = path.join(path.dirname(executable), "codeaw-launcher.exe");
const temp = fs.realpathSync.native(os.tmpdir());
const home = fs.mkdtempSync(path.join(temp, "codeaw-tray-smoke-"));
const state = path.join(home, "state with space's");
fs.mkdirSync(state);
const file = path.join(state, "config.yaml");
fs.writeFileSync(file, "listen:\n  hosts: [127.0.0.1]\n  port: 0\nagents: {}\n");
// A synthetic device prevents this lifecycle test from opening a pairing window.
fs.writeFileSync(path.join(state, "devices.json"), JSON.stringify([{ id: "d_smoke", name: "Smoke phone", tokenHash: "0".repeat(64), createdAt: new Date().toISOString() }]));
const exec = promisify(execFile);
const env = { ...process.env, CODEAW_HOME: state };
const cli = async (...args) => (await exec(executable, [...args, "--config", file], { env, windowsHide: true, timeout: 20_000 })).stdout;
const showTray = async () => exec(launcher, ["--open", "tray"], { env, windowsHide: true, timeout: 25_000 });
const ps = async (script) => (await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
  { windowsHide: true, env, timeout: 10_000 })).stdout.trim();
const quote = (value) => "'" + value.replace(/'/g, "''") + "'";
async function trays() {
  const script = `$pattern = [Regex]::Escape(${quote(path.join(state, "runtime", "dialogs.ps1"))})
$items = @(Get-CimInstance Win32_Process -Filter "Name = 'codeaw-tray.exe'" | Where-Object { $_.CommandLine -match $pattern } | ForEach-Object { [int]$_.ProcessId })
ConvertTo-Json -InputObject $items -Compress`;
  return JSON.parse(await ps(script));
}
const pause = () => new Promise((resolve) => setTimeout(resolve, 3000));
// The real Flutter client uses Windows secure storage. Only run this on the
// disposable hosted test account, never against a developer's app library.
async function checkClient(pid) {
  const name = "codeaw-" + createHash("sha256").update(file.toLowerCase()).digest("hex").slice(0, 24);
  const activate = () => ps(`Add-Type @'
using System;
using System.Runtime.InteropServices;
public class DesktopTest {
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string c,string n);
 [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr w,int msg,int wp,int lp);
}
'@
$w=[DesktopTest]::FindWindow('CodeawTray','${name}')
if (!$w -or ![DesktopTest]::PostMessage($w,0x8001,1,0x203)) { throw 'Cannot activate fixture tray' }`);
  const children = () => ps(`@(Get-CimInstance Win32_Process -Filter "ParentProcessId = ${pid} AND Name = 'codeaw.exe'" |
    ForEach-Object { [int]$_.ProcessId }) -join ','`);
  try {
    await activate();
    for (let i = 0; i < 40 && !(await cli("status")).includes("2 paired"); i++) {
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    const first = await children();
    if (!/^\d+$/.test(first) || !(await cli("status")).includes("2 paired")) throw new Error("Flutter client did not pair");
    await activate();
    await pause();
    if (await children() !== first || !(await cli("status")).includes("2 paired")) throw new Error("Duplicate Flutter client");
    console.log("Windows Flutter client paired locally and reactivated the same process.");
  } finally {
    await ps(`Get-CimInstance Win32_Process -Filter "ParentProcessId = ${pid} AND Name = 'codeaw.exe'" |
      ForEach-Object { (Get-Process -Id $_.ProcessId).CloseMainWindow() | Out-Null }`);
  }
}
let started = false;
try {
  started = true;
  await cli("tray");
  const generatedScript = fs.readFileSync(path.join(state, "runtime", "dialogs.ps1"), "utf8");
  if (/\\u[0-9a-f]{4}/i.test(generatedScript) || !generatedScript.includes("配對手機") || !generatedScript.includes("Bridge 設定")) {
    throw new Error("Packaged dialog script corrupted its Chinese labels");
  }
  const snapshots = path.resolve("dist", "desktop-smoke");
  fs.mkdirSync(snapshots, { recursive: true });
  fs.writeFileSync(path.join(snapshots, "packaged-dialogs.ps1"), generatedScript);
  if (generatedScript.includes("NotifyIcon") || generatedScript.includes("msedge.exe")) throw new Error("Legacy tray or browser launcher was bundled");
  await pause();
  const first = await trays();
  if (first.length !== 1) throw new Error("Packaged CLI exited without a surviving tray process");
  await showTray();
  await pause();
  const second = await trays();
  if (second.length !== 1 || first[0] !== second[0]) throw new Error("Repeated tray launch did not preserve the existing desktop process");
  if (!(await cli("status")).includes("running")) throw new Error("Tray launch interrupted the bridge");
  if (process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted") await checkClient(first[0]);
  process.stdout.write("Packaged tray stays alive after CLI exit; repeat launch keeps one tray.\n");
} finally {
  if (started) await cli("stop");
  // The tray notices the closed bridge pipe after three timer ticks.
  for (let attempt = 0; attempt < 10; attempt++) {
    if (!(await trays()).length) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if ((await trays()).length) throw new Error("Tray did not close after its bridge stopped");
  const absoluteHome = path.resolve(home);
  if (path.dirname(absoluteHome) !== temp || !path.basename(absoluteHome).startsWith("codeaw-tray-smoke-")) throw new Error("Unsafe tray smoke cleanup path");
  fs.rmSync(absoluteHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
