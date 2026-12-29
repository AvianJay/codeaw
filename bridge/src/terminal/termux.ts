import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { termux } from "../util/termux.js";
import type { ShellProcess } from "./pty.js";

interface Helper { file: string; shell: string }
let cached: Helper | null | undefined;

// Never resolve a helper via PATH or the caller's project. Source-only builds
// and devices that deny forkpty keep chat and approved shell tools available.
export function termuxPty(): Helper | undefined {
  if (!termux) return;
  if (cached !== undefined) return cached ?? undefined;
  cached = null;
  const file = fileURLToPath(new URL("./codeaw-pty", import.meta.url));
  const shell = path.join(termux, "bin/bash");
  try {
    if (!fs.lstatSync(file).isFile()) return;
    fs.accessSync(shell, fs.constants.X_OK);
    const probe = spawnSync(file, ["--probe"], {
      encoding: "utf8", timeout: 3000, killSignal: "SIGKILL", maxBuffer: 1024,
    });
    if (probe.status === 0 && probe.stdout.trim() === "codeaw-pty-v1") {
      cached = { file, shell };
      return cached;
    }
  } catch { /* unsupported installation */ }
}

export function spawnTermuxPty(helper: Helper, cwd: string, cols: number, rows: number,
  onData: (data: string) => void, onExit: (code: number) => void) {
  const { file, shell } = helper;
  const child = spawn(file, [shell, String(cols), String(rows)], {
    cwd, detached: true, stdio: ["pipe", "pipe", "ignore", "pipe"],
    env: { ...process.env, SHELL: shell, TERM: "xterm-256color", COLORTERM: "truecolor" },
  });
  const control = child.stdio[3] as Writable;
  let closing = false;
  let fallback: NodeJS.Timeout | undefined;
  const closed = new Promise<void>(resolve => {
    // setEncoding uses a streaming decoder; a multi-byte character may straddle reads.
    child.stdout!.setEncoding("utf8").on("data", onData);
    child.on("error", () => { /* close also fires after a spawn failure */ });
    child.stdin!.on("error", () => { /* shell exited while typing */ });
    control.on("error", () => { /* shell exited while resizing */ });
    child.once("close", code => {
      clearTimeout(fallback);
      closing = true;
      onExit(code ?? 125);
      resolve();
    });
  });
  function write(stream: Writable, data: Buffer | string) {
    if (closing || !stream.writable) throw new Error("Termux terminal closed");
    if (stream.writableLength > 1024 * 1024) throw new Error("Termux terminal input queue full");
    stream.write(data);
  }
  const pty: ShellProcess = {
    write(data) { write(child.stdin!, data); },
    resize(width, height) {
      const frame = Buffer.alloc(4);
      frame.writeUInt16BE(width);
      frame.writeUInt16BE(height, 2);
      write(control, frame);
    },
    kill() {
      if (closing) return;
      closing = true;
      // EOF is also delivered if Node dies, even when the PTY input is blocked.
      control.destroy();
      child.stdin!.destroy();
      fallback = setTimeout(() => child.kill("SIGKILL"), 2000);
      fallback.unref();
    },
  };
  return { pty, shell, closed };
}
