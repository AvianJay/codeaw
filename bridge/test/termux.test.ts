import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { termuxPrefix, requirePrivatePath } from "../src/util/termux.js";
import { loadConfig, writeDefaultConfig } from "../src/config.js";
import { wsUrls } from "../src/desktop/pairing.js";
import { startTestBridge, TestClient } from "./helpers.js";

// Exercise the platform branch without changing process.platform or launching
// an Android executable. Real CLI, shell and SQLite checks live in termux-smoke.
vi.mock("../src/util/termux.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/util/termux.js")>(),
  termux: "/data/data/com.termux/files/usr",
}));

afterEach(() => { vi.restoreAllMocks(); });

it("distinguishes native Termux from a Linux guest with inherited variables", () => {
  const prefix = "/data/data/com.termux/files/usr";
  expect(termuxPrefix("linux", { PREFIX: prefix })).toBeUndefined();
  expect(termuxPrefix("android", { PREFIX: prefix })).toBe(prefix);
  expect(termuxPrefix("android", { TERMUX__PREFIX: "/data/user/10/com.termux/files/usr" }))
    .toBe("/data/user/10/com.termux/files/usr");
  expect(() => termuxPrefix("android", { PREFIX: "/sdcard/usr" })).toThrow(/Termux/);
  expect(() => termuxPrefix("android", {})).toThrow(/Termux/);
});

it("rejects shared-storage links even before their target files exist", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "termux-paths-"));
  try {
    const home = path.join(dir, "home");
    fs.mkdirSync(home);
    fs.symlinkSync(dir, path.join(home, "storage"), "junction");
    expect(() => requirePrivatePath(path.join(home, "new", "config.yaml"), home)).not.toThrow();
    expect(() => requirePrivatePath(path.join(home, "storage", "new", "config.yaml"), home)).toThrow(/private/);
    expect(() => requirePrivatePath(path.join(dir, "home2"), home)).toThrow(/private/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it("creates a local-only starter workspace, never rewrites config or enables desktop defaults", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "termux-home-"));
  try {
    vi.spyOn(os, "homedir").mockReturnValue(dir);
    const file = path.join(dir, ".codeaw", "config.yaml");
    expect(writeDefaultConfig(file)).toBe(true);
    const { config } = loadConfig(file);
    expect(config.listen).toEqual({ hosts: ["127.0.0.1"], port: 7860 });
    expect(config.workspaces).toEqual([path.join(dir, "projects")]);
    expect(fs.statSync(config.workspaces[0]).isDirectory()).toBe(true);
    expect(config.companion).toMatchObject({ enabled: true, mode: "ask", briefing: { enabled: false }, checkins: { enabled: false } });
    expect(config.agents).toEqual({});
    expect(config.autoUpdateAgents).toBe(false);
    expect(config.notifications.ntfy).toBeUndefined();
    fs.writeFileSync(file, JSON.stringify({ agents: {}, listen: { hosts: ["0.0.0.0"] } }));
    expect(writeDefaultConfig(file)).toBe(false);
    expect(() => loadConfig(file)).toThrow(/127\.0\.0\.1/);
    fs.writeFileSync(file, JSON.stringify({ agents: {}, filesystem: { allowAllPaths: true } }));
    expect(() => loadConfig(file)).toThrow(/workspaces/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it("does not probe the VPN, bind wildcard hosts, or expose unusable terminals", async () => {
  const interfaces = vi.spyOn(os, "networkInterfaces").mockImplementation(() => { throw new Error("denied"); });
  const tb = await startTestBridge({ hosts: ["0.0.0.0"] });
  let client: TestClient | undefined;
  try {
    await tb.bridge.activateDesktopGateway();
    expect(tb.bridge.addresses()).toEqual([`127.0.0.1:${tb.bridge.port()}`]);
    expect(await wsUrls(tb.bridge.port(), tb.bridge.addresses())).toEqual([tb.url]);
    expect(await wsUrls(tb.bridge.port())).toEqual([tb.url]);
    expect(interfaces).not.toHaveBeenCalled();
    client = await TestClient.connect(tb.url, tb.tokenFor("local"));
    expect(client.init._meta.codeaw).toMatchObject({ terminal: false, remoteDesktop: false, runActivity: true });
    expect(await client.request("_codeaw/terminal/list", {})).toMatchObject({ maxTerminals: 0, terminals: [] });
    await expect(client.request("_codeaw/terminal/open", { cwd: tb.home })).rejects.toThrow(/Termux/);
  } finally {
    client?.close();
    await tb.stop();
  }
});
