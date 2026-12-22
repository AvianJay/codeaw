import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { controlAddress } from "./control.js";
import { quoteWindowsArgument } from "./service.js";
import { launchWindowsProcess } from "./windows-launcher.js";
import { readJson, writeFileAtomic } from "../util/paths.js";

export const UPDATE_INSTALL_TIMEOUT = 180_000;
const AttemptSchema = z.object({
  id: z.uuid(), channel: z.enum(["release", "nightly"]), version: z.string().regex(/^\d+\.\d+\.\d+$/),
  buildNumber: z.number().int().positive(), target: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/),
  state: z.enum(["installing", "installed", "failed"]), startedAt: z.number().int().positive(),
  finishedAt: z.number().int().optional(), exitCode: z.number().int().optional(),
});
export type UpdateAttempt = z.infer<typeof AttemptSchema>;

export function updateAttemptFile(config: string): string {
  return path.join(path.dirname(config), "bridge-update-attempt.json");
}

export function readUpdateAttempt(config: string): UpdateAttempt | undefined {
  const file = updateAttemptFile(config);
  try { if (fs.statSync(file).size > 4096) return; } catch { return; }
  const parsed = AttemptSchema.safeParse(readJson(file, null));
  return parsed.success ? parsed.data : undefined;
}

export interface WindowsUpdateInstaller { file: string; directory: string; stopCustomProfile: boolean }

/** No shell interpolation: paths are PowerShell literals or quoted Windows argv. */
export function windowsUpdateScript(config: string, installer: WindowsUpdateInstaller, attempt: UpdateAttempt,
  readyFile: string, timeout = UPDATE_INSTALL_TIMEOUT): string {
  const literal = (value: string) => "'" + value.replace(/'/g, "''") + "'";
  const restartArgs = ["tray", "--config", path.resolve(config)].map(quoteWindowsArgument).join(" ");
  return `$installerFile = ${literal(installer.file)}
$installDirectory = ${literal(installer.directory)}
$restartArguments = ${literal(restartArgs)}
$receiptFile = ${literal(updateAttemptFile(config))}
$readyFile = ${literal(readyFile)}
$pipeName = ${literal(controlAddress(config).replace(/^\\\\\.\\pipe\\/, ""))}
$mutexName = ${literal("Local\\codeaw-update-" + crypto.createHash("sha256").update(path.resolve(installer.directory).toLowerCase()).digest("hex").slice(0, 24))}
$stopCustomProfile = $${installer.stopCustomProfile}
$parentId = ${process.pid}
$installTimeout = ${timeout}
$attempt = ${literal(JSON.stringify(attempt))} | ConvertFrom-Json
` + String.raw`
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false)
$installerProcess = $null
$restart = $true
$exitCode = 1
function Save-Attempt([string]$State, [int]$Code) {
    # A late watcher must never overwrite the receipt of a newer attempt.
    $current = [IO.File]::ReadAllText($receiptFile) | ConvertFrom-Json
    if ($current.id -ne $attempt.id) { return }
    $attempt.state = $State
    $attempt | Add-Member -Force -NotePropertyName finishedAt -NotePropertyValue ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
    $attempt | Add-Member -Force -NotePropertyName exitCode -NotePropertyValue $Code
    $temporary = $receiptFile + '.' + $PID + '.tmp'
    [IO.File]::WriteAllText($temporary, ($attempt | ConvertTo-Json -Compress), $utf8)
    [IO.File]::Replace($temporary, $receiptFile, [NullString]::Value)
}
function Start-Tray {
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = Join-Path $installDirectory 'codeaw-bridge.exe'
    $start.Arguments = $restartArguments
    $start.WorkingDirectory = $installDirectory
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    # The short-lived tray CLI waits for the native ready file. If it fails
    # after starting the bridge, retry only that CLI to attach to the same profile.
    $watch = [Diagnostics.Stopwatch]::StartNew()
    foreach ($delay in 0, 1000, 3000) {
        if ($delay) { Start-Sleep -Milliseconds $delay }
        $remaining = 60000 - $watch.ElapsedMilliseconds
        if ($remaining -le 0) { break }
        try { $process = [Diagnostics.Process]::Start($start) } catch { continue }
        try {
            # Never race a still-running CLI or kill its background bridge.
            if (-not $process.WaitForExit([int]$remaining)) { break }
            if ($process.ExitCode -eq 0) { return }
            [Console]::Error.WriteLine('[updater] tray command exited (' + $process.ExitCode + ').')
        } finally { $process.Dispose() }
    }
    throw 'Tray startup failed'
}
try {
    $mutex = [Threading.Mutex]::new($false, $mutexName)
    try { $owned = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $owned = $true }
    if (-not $owned) { $restart = $false; throw 'Update already running' }
    [IO.File]::WriteAllText($readyFile, '{}', $utf8)
    if ($stopCustomProfile) {
        $pipe = [IO.Pipes.NamedPipeClientStream]::new('.', $pipeName, [IO.Pipes.PipeDirection]::InOut)
        try {
            $pipe.Connect(2000)
            $writer = [IO.StreamWriter]::new($pipe, $utf8, 1024, $true)
            $reader = [IO.StreamReader]::new($pipe, $utf8, $false, 1024, $true)
            try {
                $writer.WriteLine('{"command":"stop"}'); $writer.Flush()
                $response = $reader.ReadLineAsync()
                if (-not $response.Wait(15000) -or -not ($response.Result | ConvertFrom-Json).ok) { throw 'Stop failed' }
            } finally { $writer.Dispose(); $reader.Dispose() }
        } finally { $pipe.Dispose() }
        try { $parent = [Diagnostics.Process]::GetProcessById($parentId) } catch { $parent = $null }
        if ($parent) {
            try { if (-not $parent.WaitForExit(15000)) { throw 'Stop timed out' } } finally { $parent.Dispose() }
        }
    }
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $installerFile
    # NSIS requires /D last and unquoted, including directories with spaces.
    $start.Arguments = '/S /D=' + $installDirectory
    $start.WorkingDirectory = $installDirectory
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $installerProcess = [Diagnostics.Process]::Start($start)
    if (-not $installerProcess.WaitForExit($installTimeout)) { throw 'Install timed out' }
    $exitCode = $installerProcess.ExitCode
    [Console]::WriteLine('[updater] installer exited (' + $exitCode + ').')
} catch {
    # Fixed diagnostics only: process errors can otherwise reproduce command lines.
    if ($installerProcess -and -not $installerProcess.HasExited) {
        try { $installerProcess.Kill(); $restart = $installerProcess.WaitForExit(5000) } catch { $restart = $false }
    }
    [Console]::Error.WriteLine('[updater] installation failed; automatic retry paused.')
} finally {
    if ($installerProcess) { $installerProcess.Dispose() }
    if ($restart) {
        try {
            Start-Tray
            [Console]::WriteLine('[updater] tray ready.')
        } catch {
            [Console]::Error.WriteLine('[updater] bridge restart failed; launch the installed shortcut.')
            if ($exitCode -eq 0) { $exitCode = 1 }
        }
    }
    try {
        if ($exitCode -eq 0) { Save-Attempt 'installed' 0 }
        else { Save-Attempt 'failed' $exitCode }
    } catch { [Console]::Error.WriteLine('[updater] could not save update result.') }
    if ($owned) { $mutex.ReleaseMutex() }
    if ($mutex) { $mutex.Dispose() }
}
`;
}

/** Native job breakaway, not nested Start-Process: the updater must outlive Bun. */
export async function launchWindowsUpdate(config: string, installer: WindowsUpdateInstaller, attempt: UpdateAttempt): Promise<void> {
  const runtime = path.join(path.dirname(config), "runtime");
  fs.mkdirSync(runtime, { recursive: true });
  const script = path.join(runtime, `update-${attempt.id}.ps1`);
  const ready = path.join(runtime, `update-${attempt.id}.ready`);
  writeFileAtomic(updateAttemptFile(config), JSON.stringify(attempt));
  fs.writeFileSync(script, "\ufeff" + windowsUpdateScript(config, installer, attempt, ready), "utf8");
  const powershell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try {
    const pid = await launchWindowsProcess(powershell, ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", script],
      installer.directory, path.join(path.dirname(config), "bridge-update.log"));
    for (let attempt = 0; attempt < 100; attempt++) {
      if (fs.existsSync(ready)) return;
      process.kill(pid, 0);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error("Bridge update watcher did not become ready");
  } catch {
    writeFileAtomic(updateAttemptFile(config), JSON.stringify({ ...attempt, state: "failed", finishedAt: Date.now(), exitCode: 1 }));
    throw new Error("Bridge update watcher could not start. Automatic retry paused; see bridge-update.log.");
  } finally { fs.rmSync(ready, { force: true }); }
}
