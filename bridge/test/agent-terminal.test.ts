import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentTerminalCommand } from "../src/mcp/terminal.js";
import { ToolError } from "../src/mcp/tools.js";
import { PathGuard } from "../src/server/ext.js";
import { AgentTerminals } from "../src/terminal/agent.js";
import { spawnShell } from "../src/terminal/pty.js";

vi.mock("../src/terminal/pty.js", () => ({
  spawnShell: vi.fn(() => ({
    pty: { write: vi.fn(), resize: vi.fn(), kill: vi.fn() },
    shell: "fixture", closed: Promise.resolve(),
  })),
}));

const spawn = vi.mocked(spawnShell);
const cwd = realpathSync.native(process.cwd());
const privateRoot = path.join(cwd, "src", "terminal");
let manager: AgentTerminals;
function setup(authorized: () => boolean = () => true) {
  const guard = new PathGuard(() => [cwd], () => [os.tmpdir()], () => false, undefined, undefined, [privateRoot]);
  manager = new AgentTerminals(guard, authorized);
}

afterEach(async () => {
  await manager.dispose();
  vi.useRealTimers();
  vi.clearAllMocks();
});

const call = (command: AgentTerminalCommand, chat = "chat", peer = "peer", grant = "grant", generation = "link") =>
  manager.execute(peer, generation, grant, chat, command);
async function create(chat?: string, peer?: string, grant?: string) {
  const result = await call({ name: "terminal_create", mutationId: randomUUID(), cwd }, chat, peer, grant);
  expect(result).not.toHaveProperty("events");
  return result.terminalId as string;
}
const read = (terminalId: string, afterSeq = 0, waitMs = 0) => call({ name: "terminal_read", terminalId, afterSeq, waitMs });
const shell = (index = 0) => spawn.mock.results[index].value.pty;
const emit = (text: string, index = 0) => spawn.mock.calls[index][3](text);

it("does not propagate unrelated Bridge variables to the agent shell", async () => {
  vi.stubEnv("CODEAW_TEST_UNRELATED", "fixture");
  try {
    setup();
    await create();
    const launch = spawn.mock.calls[0][5]!;
    expect(launch.env.CODEAW_TEST_UNRELATED).toBeUndefined();
    expect(launch.executable).toBe(process.platform === "win32" ?
      path.join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "/bin/sh");
  } finally { vi.unstubAllEnvs(); }
});

it("restricts starting directories to configured workspaces and uses the complete ownership tuple", async () => {
  setup();
  expect((await call({ name: "terminal_list" })).workspaces).toEqual([cwd]);
  for (const folder of [os.tmpdir(), privateRoot]) {
    await expect(call({ name: "terminal_create", cwd: folder, mutationId: randomUUID() })).rejects.toThrow(/workspace/);
  }
  expect(spawn).not.toHaveBeenCalled();
  const terminalId = await create();
  for (const [chat, peer, grant, generation] of [
    ["other"], ["chat", "other"], ["chat", "peer", "other"], ["chat", "peer", "grant", "other"],
  ]) {
    expect((await call({ name: "terminal_list" }, chat, peer, grant, generation)).terminals).toEqual([]);
    await expect(call({ name: "terminal_read", terminalId }, chat, peer, grant, generation)).rejects.toThrow(/not found/);
  }
  shell().write.mockImplementationOnce(() => { throw new Error("private native diagnostic"); });
  await expect(call({ name: "terminal_write", terminalId, data: "test", mutationId: randomUUID() }))
    .rejects.toThrow(/^Remote terminal operation failed$/);
});

it("limits the whole pool, including closing shells, and counts different grants of one chat together", async () => {
  setup();
  let release!: () => void;
  spawn.mockImplementationOnce(() => ({
    pty: { write: vi.fn(), resize: vi.fn(), kill: vi.fn() },
    shell: "fixture", closed: new Promise<void>(resolve => { release = resolve; }),
  }));
  const first = await create();
  await create("chat", "peer", "other-grant");
  await expect(create()).rejects.toThrow(/limit/);
  for (let i = 0; i < 6; i++) await create(`chat-${i}`);
  await expect(create("another", "remote")).rejects.toThrow(/limit/);
  const close = call({ name: "terminal_close", terminalId: first, mutationId: randomUUID() });
  try {
    await expect(create("another", "remote")).rejects.toThrow(/limit/);
    await expect(read(first)).rejects.toThrow(/not found/);
  } finally { release(); }
  await close;
  await create("another", "remote");
  manager.revoke("peer");
  expect(shell(7).kill).toHaveBeenCalledOnce();
  expect(shell(8).kill).not.toHaveBeenCalled();
  await manager.dispose();
  expect(shell(8).kill).toHaveBeenCalledOnce();
  await expect(create()).rejects.toThrow(ToolError);
});

it("paginates large UTF-8 and escaped output without splitting characters or skipping the exit", async () => {
  setup();
  const id = await create();
  const text = "\0".repeat(2047) + "🦉".repeat(7000) + "\x1b[0m".repeat(1000);
  emit(text);
  spawn.mock.calls[0][4](7);
  let after = 0;
  let replayed = "";
  for (let i = 0; i < 20; i++) {
    const page = await read(id, after);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(16 * 1024);
    expect(page.full).toBe(after === 0);
    for (const event of page.events as { seq: number; data?: string }[]) {
      expect(event.seq).toBe(++after);
      expect(event).not.toHaveProperty("terminalId");
      expect(event.data ?? "").not.toMatch(/[\ud800-\udbff]$/);
      replayed += event.data ?? "";
    }
    expect(page.lastSeq).toBe(after);
    if (!page.hasMore) {
      expect(page).toMatchObject({ exited: true, exitCode: 7 });
      expect((page.events as object[]).at(-1)).toMatchObject({ type: "exit", exitCode: 7 });
      break;
    }
    expect(page.exited).toBe(false);
  }
  expect(replayed).toBe(text);
  expect((await read(id, after, 5000)).events).toEqual([]);
});

it("signals a full refresh for a cursor older than the bounded replay buffer", async () => {
  setup();
  const id = await create();
  emit("first");
  emit("x".repeat(600 * 1024));
  const page = await read(id, 1);
  expect(page).toMatchObject({ full: true, hasMore: true });
  const events = page.events as { seq: number }[];
  expect(events[0].seq).toBeGreaterThan(2);
  const after = page.lastSeq as number;
  const next = await read(id, after);
  expect(next.full).toBe(false);
  expect((next.events as { seq: number }[])[0].seq).toBe(after + 1);
});

it("bounds long polls, wakes on data and rejects an outstanding read on grant withdrawal", async () => {
  vi.useFakeTimers();
  let granted = true;
  setup(() => granted);
  const id = await create();
  const timeout = read(id, 0, 5000);
  await vi.advanceTimersByTimeAsync(5000);
  expect((await timeout).events).toEqual([]);
  const pending = read(id, 0, 5000);
  await expect(read(id, 0, 5000)).rejects.toThrow(/already waiting/);
  emit("ready");
  expect((await pending).events).toMatchObject([{ data: "ready" }]);
  const revoked = expect(read(id, 1, 5000)).rejects.toThrow(ToolError);
  granted = false;
  await vi.advanceTimersByTimeAsync(1000);
  await revoked;
  expect(shell().kill).toHaveBeenCalledOnce();
  granted = true;
  await expect(read(id)).rejects.toThrow(/not found/);
});

it("expires idle shells independently even when listing or receiving background output", async () => {
  vi.useFakeTimers();
  setup();
  await create();
  const active = await create();
  vi.setSystemTime(Date.now() + 15 * 60_000 - 1000);
  emit("background output");
  await call({ name: "terminal_list" });
  await read(active);
  expect(shell().kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1000);
  expect(shell().kill).toHaveBeenCalledOnce();
  expect(shell(1).kill).not.toHaveBeenCalled();
  const waiting = expect(read(active, 0, 5000)).rejects.toThrow(ToolError);
  manager.revoke("peer");
  await waiting;
  expect(shell(1).kill).toHaveBeenCalledOnce();
});

it.runIf(process.platform === "win32")("answers fragmented ConPTY cursor queries without a phone", async () => {
  setup();
  await create();
  emit("prompt\x1b[");
  emit("6n");
  expect(shell().write).toHaveBeenCalledWith("\x1b[1;1R");
});
