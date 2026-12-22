import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { PathGuard } from "../src/server/ext.js";
import { TerminalManager } from "../src/terminal/manager.js";
import { tmuxSmoke } from "./tmux-fixture.js";

const available = process.platform === "linux" && spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;
it.runIf(available)("recovers the same tmux shells, selection and ownership after a full Bridge restart", tmuxSmoke, 30_000);

it("uses ordinary PTYs by default and falls back when tmux is unavailable", async () => {
  expect(ConfigSchema.parse({ agents: {} }).terminal.tmux).toBe(false);
  const guard = new PathGuard(() => [process.cwd()], () => []);
  expect(new TerminalManager(guard).list("test").tmuxAvailable).toBe(false);
  const before = process.env.PATH;
  try {
    process.env.PATH = "/no-codeaw-test-binaries";
    const manager = new TerminalManager(guard, { home: process.cwd(), bridgeId: "fixture", authorized: () => true });
    expect(manager.list("test").tmuxAvailable).toBe(false);
    await manager.dispose();
  } finally { process.env.PATH = before; }
});
