import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TermuxCapabilities,
  termuxBootScript,
  termuxRunitScripts,
} from "../src/termux/capabilities.js";
import { startTestBridge, TestClient, type TestBridge } from "./helpers.js";

const temps: string[] = [];
let tb: TestBridge | undefined;
const clients: TestClient[] = [];

function mktemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  clients.splice(0).forEach((c) => c.close());
  await tb?.stop();
  tb = undefined;
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("Termux capabilities, runit services, Termux:Boot and pkg installer", () => {
  it("generates runit and Termux:Boot scripts with hardened paths and umask", () => {
    const dir = mktemp("codeaw-termux-scripts-");
    const prefix = "/data/data/com.termux/files/usr";
    const home = "/data/data/com.termux/files/home";
    const configFile = path.join(dir, "config.yaml");
    const { run, logRun } = termuxRunitScripts(configFile, prefix, home, {
      executable: `${prefix}/bin/node`,
      args: ["/data/data/com.termux/files/home/.local/share/codeaw-bridge-termux/versions/abc/dist/index.js"],
    });
    expect(run).toContain(`#!${prefix}/bin/sh`);
    expect(run).toContain("umask 077");
    expect(run).toContain("'start' '--headless' '--config'");
    expect(logRun).toContain("svlogd' -tt");

    const boot = termuxBootScript(configFile, prefix, home, {
      executable: `${prefix}/bin/node`,
      args: ["/opt/index.js"],
    });
    expect(boot).toContain("termux-wake-lock");
    expect(boot).toContain("sv up");
  });

  it("installs/starts/stops/uninstalls runit services, manages wake-lock, autostart, tmux & allowlisted pkg installs over RPC", async () => {
    const root = mktemp("codeaw-termux-cap-");
    const prefix = path.join(root, "usr");
    const home = path.join(root, "home");
    fs.mkdirSync(path.join(prefix, "bin"), { recursive: true });
    fs.mkdirSync(path.join(prefix, "var", "service"), { recursive: true });
    fs.mkdirSync(home, { recursive: true });

    const calls: Array<{ cmd: string; args: string[] }> = [];
    let svRunning = false;
    const installedTools = new Set(["node", "npm", "git", "sv", "termux-wake-lock", "termux-wake-unlock", "tmux"]);

    const runner = vi.fn(async (cmd: string, args: string[]) => {
      calls.push({ cmd: path.basename(cmd), args });
      const base = path.basename(cmd);
      if (base === "sv") {
        if (args[0] === "up") { svRunning = true; return { stdout: "ok: run", stderr: "", status: 0 }; }
        if (args[0] === "down") { svRunning = false; return { stdout: "ok: down", stderr: "", status: 0 }; }
        if (args[0] === "status") {
          return { stdout: svRunning ? "run: codeaw-bridge: (pid 4242) 10s" : "down: codeaw-bridge: 1s", stderr: "", status: 0 };
        }
      }
      if (base === "pkg" && args[0] === "install") {
        installedTools.add(args[2]!);
        return { stdout: `Installed ${args[2]}`, stderr: "", status: 0 };
      }
      return { stdout: "ok", stderr: "", status: 0 };
    });

    const file = path.join(home, ".codeaw", "config.yaml");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, YAML.stringify({ listen: { hosts: ["127.0.0.1"], port: 0 }, workspaces: [home], agents: {} }));

    const caps = new TermuxCapabilities({
      file,
      prefix,
      home,
      run: runner,
      probeTool: (name) => installedTools.has(name),
      invocation: () => ({ executable: `${prefix}/bin/node`, args: ["dist/index.js"] }),
    });

    tb = await startTestBridge({ termuxCapabilities: caps });
    const client = await TestClient.connect(tb.url, tb.tokenFor("phone"));
    clients.push(client);

    expect(client.init._meta.codeaw.termux).toBe(true);

    const st0 = await client.request("_codeaw/termux/status", {});
    expect(st0.service.installed).toBe(false);
    expect(st0.service.svAvailable).toBe(true);
    expect(st0.tools.npm).toBe(true);

    const inst = await client.request("_codeaw/termux/service", { action: "install" });
    expect(inst.ok).toBe(true);
    expect(inst.status.service.installed).toBe(true);
    expect(fs.existsSync(path.join(inst.status.service.dir, "run"))).toBe(true);

    const started = await client.request("_codeaw/termux/service", { action: "start" });
    expect(started.status.service.running).toBe(true);

    const wake = await client.request("_codeaw/termux/wakelock", { enabled: true });
    expect(wake.held).toBe(true);

    const boot = await client.request("_codeaw/termux/autostart", { enabled: true });
    expect(boot.installed).toBe(true);
    expect(fs.existsSync(boot.path)).toBe(true);

    const tmux = await client.request("_codeaw/termux/tmux", { enabled: true });
    expect(tmux.enabled).toBe(true);
    expect(YAML.parse(fs.readFileSync(file, "utf8")).terminal.tmux).toBe(true);

    // Allowlisted package install succeeds; arbitrary package rejected
    const pkgOk = await client.request("_codeaw/termux/pkg_install", { package: "python" });
    expect(pkgOk.ok).toBe(true);
    await expect(client.request("_codeaw/termux/pkg_install", { package: "evil-pkg; rm -rf /" })).rejects.toThrow(/不允許/);

    const uninstalled = await client.request("_codeaw/termux/service", { action: "uninstall" });
    expect(uninstalled.status.service.installed).toBe(false);
  });
});
