import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { launchWindowsUpdate, readUpdateAttempt, updateAttemptFile, windowsUpdateScript, type UpdateAttempt } from "../src/desktop/windows-update.js";
import * as launcher from "../src/desktop/windows-launcher.js";

const execute = promisify(execFile);
const roots: string[] = [];
let fixtureExe: string;
let parentExe: string;

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-update-handoff-test-"));
  roots.push(root);
  const directory = path.join(root, "space's 中文 & directory");
  fs.mkdirSync(directory);
  const config = path.join(directory, "config with spaces.yaml");
  const attempt: UpdateAttempt = { id: crypto.randomUUID(), channel: "nightly", version: "0.2.0", buildNumber: 42,
    target: "windows-x64", sha256: "a".repeat(64), state: "installing", startedAt: Date.now() };
  const installer = { file: path.join(directory, "installer.exe"), directory, stopCustomProfile: false };
  fs.copyFileSync(fixtureExe, installer.file);
  fs.copyFileSync(fixtureExe, path.join(directory, "codeaw-bridge.exe"));
  fs.writeFileSync(path.join(directory, "behavior.txt"), "0,1200");
  return { root, directory, config, attempt, installer };
}

afterEach(() => vi.restoreAllMocks());
afterAll(() => {
  for (const root of roots) {
    if (path.dirname(path.resolve(root)) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith("codeaw-update-handoff-test-")) throw new Error("Unsafe test cleanup");
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe.skipIf(process.platform !== "win32")("Windows update handoff", () => {
  beforeAll(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-update-handoff-test-"));
    roots.push(root);
    fixtureExe = path.join(root, "fixture.exe");
    const source = path.join(root, "fixture.cs");
    fs.writeFileSync(source, `using System; using System.IO; using System.Threading;
public class Fixture {
  public static int Main(string[] args) {
    var exe = System.Reflection.Assembly.GetExecutingAssembly().Location;
    var root = Path.GetDirectoryName(exe);
    if (Path.GetFileName(exe) == "codeaw-bridge.exe") {
      File.WriteAllLines(Path.Combine(root, "restarted.args"), args); return 0;
    }
    File.WriteAllText(Path.Combine(root, "installer-command.txt"), Environment.CommandLine);
    File.AppendAllText(Path.Combine(root, "installer-starts.txt"), "started\\n");
    var behavior = File.ReadAllText(Path.Combine(root, "behavior.txt")).Split(',');
    Thread.Sleep(int.Parse(behavior[1]));
    File.WriteAllText(Path.Combine(root, "installer-finished.txt"), "finished");
    return int.Parse(behavior[0]);
  }
}`);
    const compiler = path.join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    await execute(compiler, ["/nologo", "/target:exe", `/out:${fixtureExe}`, source], { windowsHide: true, timeout: 20_000 });
    const entry = path.join(root, "parent.ts");
    const modulePath = fileURLToPath(new URL("../src/desktop/windows-update.ts", import.meta.url));
    const controlPath = fileURLToPath(new URL("../src/desktop/control.ts", import.meta.url));
    fs.writeFileSync(entry, `import fs from 'node:fs'; import { launchWindowsUpdate } from ${JSON.stringify(modulePath)};
import { serveControl } from ${JSON.stringify(controlPath)};
const input = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
if (input.installer.stopCustomProfile) await serveControl(input.config, async request => {
  if (request.command !== 'stop') throw Error('Unexpected fixture command');
  setTimeout(() => process.exit(0), 100); return { stopping: true };
});
await launchWindowsUpdate(input.config, input.installer, input.attempt);
if (!input.installer.stopCustomProfile) process.exit(0);`);
    parentExe = path.join(root, "parent.exe");
    await execute("bun", ["build", entry, "--compile", "--minify", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig", "--outfile", parentExe],
      { windowsHide: true, timeout: 30_000 });
    fs.copyFileSync(launcher.windowsLauncher(), path.join(root, "codeaw-launcher.exe"));
  }, 60_000);

  it("finishes the installer and restarts after its compiled Bun parent exits", async () => {
    const { directory, config, attempt, installer } = fixture();
    const input = path.join(directory, "handoff.json");
    fs.writeFileSync(input, JSON.stringify({ config, attempt, installer }));
    await execute(parentExe, [input], { windowsHide: true, timeout: 15_000 });
    await vi.waitFor(() => expect(fs.existsSync(path.join(directory, "restarted.args"))).toBe(true), { timeout: 10_000 });
    expect(readUpdateAttempt(config)).toMatchObject({ id: attempt.id, state: "installed", exitCode: 0 });
    expect(fs.readFileSync(path.join(directory, "installer-command.txt"), "utf8").endsWith(" /S /D=" + directory)).toBe(true);
    expect(fs.readFileSync(path.join(directory, "restarted.args"), "utf8").trim().split(/\r?\n/)).toEqual(["tray", "--config", config]);
    expect(fs.readFileSync(path.join(directory, "bridge-update.log"), "utf8")).toContain("installer exited (0)");
  });

  it("persists a nonzero installer exit and recovers the old bridge without an automatic retry", async () => {
    const { directory, config, attempt, installer } = fixture();
    fs.writeFileSync(path.join(directory, "behavior.txt"), "7,50");
    await launchWindowsUpdate(config, installer, attempt);
    await vi.waitFor(() => expect(fs.existsSync(path.join(directory, "restarted.args"))).toBe(true), { timeout: 10_000 });
    expect(readUpdateAttempt(config)).toMatchObject({ state: "failed", exitCode: 7, finishedAt: expect.any(Number) });
  });

  it("stops a custom profile from the independent watcher before installing", async () => {
    const { directory, config, attempt, installer } = fixture();
    installer.stopCustomProfile = true;
    const input = path.join(directory, "handoff.json");
    fs.writeFileSync(input, JSON.stringify({ config, attempt, installer }));
    await execute(parentExe, [input], { windowsHide: true, timeout: 15_000 });
    await vi.waitFor(() => expect(fs.existsSync(path.join(directory, "restarted.args"))).toBe(true), { timeout: 10_000 });
    expect(readUpdateAttempt(config)).toMatchObject({ state: "installed", exitCode: 0 });
    expect(fs.existsSync(path.join(directory, "installer-finished.txt"))).toBe(true);
  });

  it("serializes updates across different profiles sharing one installation", async () => {
    const { directory, config, attempt, installer } = fixture();
    fs.writeFileSync(path.join(directory, "behavior.txt"), "0,2500");
    await launchWindowsUpdate(config, installer, attempt);
    await expect(launchWindowsUpdate(path.join(directory, "other config.yaml"), installer, { ...attempt, id: crypto.randomUUID() }))
      .rejects.toThrow("Bridge update watcher could not start");
    await vi.waitFor(() => expect(fs.existsSync(path.join(directory, "restarted.args"))).toBe(true), { timeout: 10_000 });
    expect(fs.readFileSync(path.join(directory, "installer-starts.txt"), "utf8")).toBe("started\n");
  });

  it("terminates only its own timed-out installer and writes a failure receipt", async () => {
    const { directory, config, attempt, installer } = fixture();
    fs.writeFileSync(path.join(directory, "behavior.txt"), "0,30000");
    fs.writeFileSync(updateAttemptFile(config), JSON.stringify(attempt));
    const script = path.join(directory, "timeout.ps1");
    fs.writeFileSync(script, "\ufeff" + windowsUpdateScript(config, installer, attempt, path.join(directory, "ready"), 300));
    await execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], { windowsHide: true, timeout: 10_000 });
    expect(readUpdateAttempt(config)).toMatchObject({ state: "failed", exitCode: 1 });
    expect(fs.existsSync(path.join(directory, "installer-finished.txt"))).toBe(false);
    await vi.waitFor(() => expect(fs.existsSync(path.join(directory, "restarted.args"))).toBe(true));
  });

  it("records launch failure without exposing the failing command", async () => {
    const { directory, config, attempt, installer } = fixture();
    const launch = vi.spyOn(launcher, "launchWindowsProcess").mockRejectedValue(new Error("synthetic-private-command"));
    await expect(launchWindowsUpdate(config, installer, attempt)).rejects.toThrow("Bridge update watcher could not start");
    expect(readUpdateAttempt(config)).toMatchObject({ state: "failed", exitCode: 1 });
    expect(launch).toHaveBeenCalledWith(expect.stringMatching(/WindowsPowerShell.*powershell.exe$/), expect.any(Array), directory, path.join(directory, "bridge-update.log"));
  });

  it("never launches or stops the bridge if the attempt cannot be persisted on a full disk", async () => {
    const { config, attempt, installer } = fixture();
    const write = fs.writeFileSync;
    vi.spyOn(fs, "writeFileSync").mockImplementation((file, ...args) => {
      if (String(file).includes("bridge-update-attempt.json")) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      return (write as Function)(file, ...args);
    });
    const launch = vi.spyOn(launcher, "launchWindowsProcess");
    await expect(launchWindowsUpdate(config, installer, attempt)).rejects.toThrow("disk full");
    expect(launch).not.toHaveBeenCalled();
  });
});
