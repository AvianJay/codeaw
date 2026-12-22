// Install/update/uninstall in a temporary directory with an isolated CODEAW_HOME.
// Refuse to overwrite an existing user installation or its shortcuts.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

if (process.platform !== "win32") throw new Error("Installer smoke requires Windows");
const installer = path.resolve(process.argv[2] ?? `dist/installer/codeaw-bridge-windows-${process.arch}-setup.exe`);
const exec = promisify(execFile);
const powershell = async (script) => (await exec("powershell.exe", ["-NoProfile", "-Command", script], { windowsHide: true })).stdout.trim();
const appKey = "HKCU:\\Software\\codeaw\\bridge";
const uninstallKey = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\codeaw-bridge";
const registryPresent = async () => (await powershell(`if ((Test-Path '${appKey}') -or (Test-Path '${uninstallKey}')) { 'present' }`)) === "present";
if (await registryPresent()) throw new Error("Existing bridge installation detected; use an isolated Windows account for installer smoke");
const menu = await powershell("Join-Path ([Environment]::GetFolderPath('StartMenu')) 'Programs\\codeaw bridge'");
const desktop = await powershell("Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'codeaw bridge.lnk'");
if (fs.existsSync(menu) || fs.existsSync(desktop)) throw new Error("Existing bridge shortcuts detected; installer smoke will not overwrite them");

// On hosted Windows TEMP may use an 8.3 alias while Shell Link expands it.
const temp = fs.realpathSync.native(os.tmpdir());
const home = fs.mkdtempSync(path.join(temp, "codeaw-installer-smoke-"));
const destination = path.join(home, "install with spaces");
const state = path.join(home, "state");
fs.mkdirSync(state);
const config = "# preserve this config\nlisten:\n  hosts: [127.0.0.1]\n  port: 0\nagents: {}\n";
fs.writeFileSync(path.join(state, "config.yaml"), config);
fs.writeFileSync(path.join(state, "devices.json"), "[]");
const env = { ...process.env, CODEAW_HOME: state };
const cli = async (...args) => (await exec(path.join(destination, "codeaw-bridge.exe"), args, { env, windowsHide: true, timeout: 20_000 })).stdout;
const setup = async () => { await exec(installer, ["/S", `/D=${destination}`], { env, windowsHide: true, windowsVerbatimArguments: true, timeout: 60_000 }); };
let installed = false;

async function uninstall() {
  const executable = path.join(destination, "uninstall.exe");
  if (!fs.existsSync(executable)) return;
  await exec(executable, ["/S"], { env, windowsHide: true, timeout: 30_000 });
  // NSIS copies the uninstaller to TEMP; wait for that child to finish its cleanup,
  // including its own five-second retry for shortcuts held open by another process.
  for (let attempt = 0; attempt < 60; attempt++) {
    if (!await registryPresent() && !fs.existsSync(path.join(destination, "codeaw-bridge.exe"))) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Installer smoke uninstall did not finish");
}

try {
  installed = true;
  await setup();
  for (const file of ["codeaw-bridge.exe", "codeaw-launcher.exe", "codeaw-tray.exe", "client/codeaw.exe", "client/flutter_local_notifications_windows.dll", "uninstall.exe", "LICENSE", "README.md"]) {
    if (!fs.existsSync(path.join(destination, file))) throw new Error(`Installer did not copy ${file}`);
  }
  const hasWeb = fs.existsSync(path.resolve("dist/bin/web/index.html"));
  if (hasWeb && !fs.existsSync(path.join(destination, "web/index.html"))) throw new Error("Installer did not copy the web app");
  for (const file of ["codeaw bridge.lnk", "Pair phone.lnk", "Settings.lnk", "Uninstall.lnk"]) {
    if (!fs.existsSync(path.join(menu, file))) throw new Error(`Installer did not create ${file}`);
  }
  if (fs.existsSync(path.join(destination, "launch.ps1"))) throw new Error("Legacy launcher installed");
  for (const [shortcut, page] of [["codeaw bridge", "tray"], ["Pair phone", "pair"], ["Settings", "settings"]]) {
    const link = path.join(menu, shortcut + ".lnk").replaceAll("'", "''");
    const raw = await powershell(`$s = (New-Object -ComObject WScript.Shell).CreateShortcut('${link}'); [PSCustomObject]@{target=$s.TargetPath;arguments=$s.Arguments} | ConvertTo-Json -Compress`);
    const { target, arguments: args } = JSON.parse(raw);
    const canonical = file => fs.realpathSync.native(file).toLowerCase();
    if (!target || canonical(target) !== canonical(path.join(destination, "codeaw-launcher.exe"))) {
      throw new Error(`Wrong shortcut executable for ${shortcut}: ${path.basename(target || "(empty)")}`);
    }
    if (args !== `--open ${page}`) throw new Error(`Wrong shortcut arguments for ${shortcut}`);
  }
  if (!await registryPresent()) throw new Error("Installer did not register the app");
  if (!(await cli("status")).includes("stopped")) throw new Error("Silent install unexpectedly launched the bridge");
  fs.writeFileSync(path.join(state, "devices.json"), JSON.stringify([{ id: "d_installer", name: "Test", tokenHash: "0".repeat(64), createdAt: new Date().toISOString() }]));
  await exec(path.join(destination, "codeaw-launcher.exe"), ["--open", "tray"], { env, windowsHide: true, timeout: 25_000 });
  if (!(await cli("status")).includes("running")) throw new Error("Installed bridge did not start");
  if (hasWeb) {
    const port = (await cli("status")).match(/127\.0\.0\.1:(\d+)/)?.[1];
    const page = await fetch(`http://127.0.0.1:${port}/`);
    if (page.status !== 200 || !(await page.text()).includes("<title>codeaw</title>")) throw new Error("Installed bridge did not serve its web app");
  }
  await setup();
  if (!(await cli("status")).includes("stopped")) throw new Error("Update did not stop the running bridge");
  if (fs.readFileSync(path.join(state, "config.yaml"), "utf8") !== config) throw new Error("Update changed user config");
  fs.writeFileSync(path.join(destination, "keep-me.txt"), "user file");
  await cli("autostart", "install");
  if (!(await cli("autostart", "status")).includes("enabled")) throw new Error("Installed login startup did not work");
  await cli("start", "--background");
  await uninstall();
  installed = false;
  if (fs.existsSync(path.join(destination, "client"))) throw new Error("Uninstall left desktop app assets");
  if (hasWeb && fs.existsSync(path.join(destination, "web"))) throw new Error("Uninstall left web app assets");
  if (!fs.existsSync(path.join(destination, "keep-me.txt"))) throw new Error("Uninstall removed a user file");
  if (fs.existsSync(menu)) throw new Error(`Uninstall left Start Menu shortcuts: ${fs.readdirSync(menu).join(", ") || "(empty folder)"}`);
  if (fs.readFileSync(path.join(state, "config.yaml"), "utf8") !== config || !fs.existsSync(path.join(state, "devices.json"))) throw new Error("Uninstall changed user state");
  // Use the known packaged binary outside the deleted install to check this isolated Run entry.
  const original = path.resolve("dist/bin/codeaw-bridge.exe");
  if ((await exec(original, ["autostart", "status"], { env, windowsHide: true })).stdout.includes("enabled")) throw new Error("Uninstall left login startup");
  process.stdout.write("NSIS silent install, running upgrade, shortcuts, startup cleanup and user-state preservation passed.\n");
} finally {
  if (installed) await uninstall();
  const absoluteHome = path.resolve(home);
  if (path.dirname(absoluteHome) !== temp || !path.basename(absoluteHome).startsWith("codeaw-installer-smoke-")) throw new Error("Unsafe smoke cleanup path");
  fs.rmSync(absoluteHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
