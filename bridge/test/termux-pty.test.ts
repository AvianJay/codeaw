// Exercise the same C relay and Node transport on Linux. Bionic/Android and
// authenticated device ownership are checked by scripts/termux-smoke.mjs.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnTermuxPty } from "../src/terminal/termux.js";

describe.runIf(process.platform === "linux")("Termux PTY relay (host build)", () => {
  const helper = { file: "", shell: "/bin/bash" };
  let home: string;
  const children: ReturnType<typeof spawnTermuxPty>[] = [];

  beforeAll(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-pty-"));
    helper.file = path.join(home, "codeaw-pty");
    const src = fileURLToPath(new URL("../native/termux/pty.c", import.meta.url));
    execFileSync("cc", ["-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", src, "-lutil", "-o", helper.file]);
  });
  beforeEach(() => {
    vi.stubEnv("HOME", home);
    vi.stubEnv("HISTFILE", "/dev/null");
    vi.stubEnv("LANG", "C.UTF-8");
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(children.splice(0).map(child => {
      child.pty.kill();
      return child.closed;
    }));
  });
  afterAll(() => { if (home) fs.rmSync(home, { recursive: true, force: true }); });

  async function tab() {
    let output = "";
    const exits: number[] = [];
    const child = spawnTermuxPty(helper, home, 87, 26, data => output += data, code => exits.push(code));
    children.push(child);
    const wait = (match: string) => vi.waitFor(() => expect(output).toContain(match), { timeout: 5000 });
    child.pty.write('stty -echo; test -t 0 && test -t 1 && printf "ready:%s\\n" "$(stty size)"\r');
    await wait("ready:26 87");
    return { ...child, exits, wait, text: () => output };
  }

  it("probes the controlling tty and rejects an incomplete control frame", async () => {
    expect(execFileSync(helper.file, ["--probe"], { encoding: "utf8" }).trim()).toBe("codeaw-pty-v1");
    const child = spawn(helper.file, [helper.shell, "80", "24"], { cwd: home, stdio: ["pipe", "pipe", "ignore", "pipe"] });
    const closed = once(child, "close");
    const control = child.stdio[3] as import("node:stream").Writable;
    control.end(Buffer.from([0, 100, 0]));
    await closed;
    expect(child.signalCode).toBeNull();
  });

  it("delivers split UTF-8, resize and Ctrl-C, then drains the last output before exit", async () => {
    const t = await tab();
    t.pty.resize(121, 39);
    await new Promise(resolve => setTimeout(resolve, 100));
    t.pty.write("stty size; printf '\\344'; sleep 0.1; printf '\\270\\255\\n'; bash -c 'echo $$ > job; echo waiting; exec sleep 30'\r");
    await t.wait("39 121");
    await t.wait("中");
    await t.wait("waiting");
    const pid = Number(fs.readFileSync(path.join(home, "job"), "utf8"));
    expect(pid).toBeGreaterThan(1);
    t.pty.write("\x03");
    // stty -echo suppresses the literal ^C; check the job, not its echo.
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/));
    t.pty.write("printf 'last-bytes'; exit 17\r");
    await t.closed;
    expect(t.exits).toEqual([17]);
    expect(t.text()).toContain("last-bytes");
    expect(t.text()).not.toContain("�");
  });

  it("reaps background jobs on normal exit without affecting a sibling tab", async () => {
    const a = await tab(), b = await tab();
    a.pty.write("sleep 30 & echo $! > background; exit 0\r");
    await a.closed;
    expect(a.exits).toEqual([0]);
    const pid = Number(fs.readFileSync(path.join(home, "background"), "utf8"));
    expect(pid).toBeGreaterThan(1);
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    b.pty.write("echo unaffected\r");
    await b.wait("unaffected");
  });

  it("closes a blocked tab whose shell and foreground job ignore hangup", async () => {
    const t = await tab();
    t.pty.write("trap '' HUP; bash -c 'echo $$ > foreground; echo blocked; exec sleep 30'\r");
    await t.wait("blocked");
    const pid = Number(fs.readFileSync(path.join(home, "foreground"), "utf8"));
    expect(pid).toBeGreaterThan(1);
    t.pty.write("x".repeat(65536));
    t.pty.kill();
    t.pty.kill();
    await t.closed;
    expect(t.exits).toHaveLength(1);
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
  });
});
