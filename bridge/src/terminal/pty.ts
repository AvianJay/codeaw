import { createRequire } from "node:module";
import { StringDecoder } from "node:string_decoder";
import { termux } from "../util/termux.js";
import { spawnTermuxPty, termuxPty } from "./termux.js";

export interface ShellProcess {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

interface BunTerminal {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  close(): void;
}

interface BunRuntime {
  spawn(cmd: string[], options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    windowsHide: boolean;
    terminal: { cols: number; rows: number; data(terminal: BunTerminal, data: Uint8Array): void };
  }): { terminal: BunTerminal; exited: Promise<number>; kill(signal?: NodeJS.Signals): void };
}

export interface AttachCommand {
  executable: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

/** Native Termux, standalone Bun, and desktop Node have separate PTY backends. */
export function spawnShell(cwd: string, cols: number, rows: number, onData: (data: string) => void,
  onExit: (code: number) => void, attach?: AttachCommand) {
  if (termux) {
    const helper = termuxPty();
    if (!helper || attach) throw new Error("Unsupported Termux PTY");
    return spawnTermuxPty(helper, cwd, cols, rows, onData, onExit);
  }
  const shell = attach?.executable ?? (process.platform === "win32" ? "powershell.exe" : process.env.SHELL || "/bin/sh");
  const args = attach?.args ?? (process.platform === "win32" ? ["-NoLogo", "-NoProfile"] : ["-i"]);
  const env = { ...(attach?.env ?? process.env), TERM: "xterm-256color", COLORTERM: "truecolor" };
  const bun = (globalThis as typeof globalThis & { Bun?: BunRuntime }).Bun;
  let finish!: () => void;
  const closed = new Promise<void>((resolve) => { finish = resolve; });
  let pty: ShellProcess;
  if (bun) {
    const decoder = new StringDecoder("utf8");
    const proc = bun.spawn([shell, ...args], {
      cwd, env, windowsHide: true,
      terminal: { cols, rows, data: (_, bytes) => onData(decoder.write(Buffer.from(bytes))) },
    });
    void proc.exited.then((code) => {
      const tail = decoder.end();
      if (tail) onData(tail);
      proc.terminal.close();
      onExit(code);
      finish();
    });
    pty = {
      write: (data) => { proc.terminal.write(data); },
      resize: (c, r) => proc.terminal.resize(c, r),
      kill: () => {
        if (process.platform === "win32") return proc.kill();
        // Interactive POSIX shells can ignore SIGTERM, leaving explicit close
        // or service shutdown waiting forever. Detach never calls kill().
        proc.kill("SIGHUP");
        const fallback = setTimeout(() => proc.kill("SIGKILL"), 1500);
        fallback.unref();
        void closed.then(() => clearTimeout(fallback));
      },
    };
  } else {
    const native = createRequire(import.meta.url)("@lydell/node-pty");
    const proc = native.spawn(shell, args, { cwd, env, cols, rows, name: "xterm-256color" });
    proc.onData(onData);
    proc.onExit((e: { exitCode: number }) => { onExit(e.exitCode); finish(); });
    pty = proc;
  }
  return { pty, shell, closed };
}
