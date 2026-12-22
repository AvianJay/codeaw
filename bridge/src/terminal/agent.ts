import path from "node:path";
import type { AgentTerminalCommand } from "../mcp/terminal.js";
import { ToolError } from "../mcp/tools.js";
import type { PathGuard } from "../server/ext.js";
import type { ClientHandle } from "../session/manager.js";
import { isInside } from "../util/paths.js";
import { TerminalManager } from "./manager.js";

const IDLE_MS = 15 * 60_000;
const PAGE_BYTES = 16 * 1024;
const MAX_EVENTS = 128;
const MAX_PER_CHAT = 2;
const MAX_TOTAL = 8;

// Do not hand off the Bridge's environment (provider tokens, MCP credentials,
// SSH agent socket, shell initialization hooks, etc.) to a remote chat. This
// limits accidental disclosure, not what a command can do as the OS account.
function launch() {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "HOME", "USER", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR",
    "SystemRoot", "windir", "USERPROFILE", "USERNAME", "TEMP", "TMP", "PATHEXT", "ComSpec"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  if (process.platform === "win32") {
    return { executable: path.join(env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      args: ["-NoLogo", "-NoProfile"], env };
  }
  return { executable: "/bin/sh", args: ["-i"], env: { ...env, SHELL: "/bin/sh", HISTFILE: "/dev/null" } };
}

interface Scope {
  peerId: string;
  generation: string;
  grantId: string;
  sourceSessionId: string;
  owner: string;
}

interface Tab extends Scope {
  terminalId: string;
  lastUsed: number;
  wake?: () => void;
  closing?: Promise<void>;
}

/** A separate short-lived PTY pool. No agent can enumerate or attach to a
 * phone's terminal, or inherit another grant's shell after re-enrollment. */
export class AgentTerminals {
  private readonly manager: TerminalManager;
  private readonly tabs = new Map<string, Tab>();
  private readonly timer: NodeJS.Timeout;
  private stopped = false;

  constructor(private readonly guard: PathGuard,
    private readonly authorized: (peerId: string, generation: string, grantId: string) => boolean) {
    // Even JSON-escaped control characters (6 bytes each) must fit one page.
    // Do not pass tmux options: these leases must die with the executor.
    this.manager = new TerminalManager(guard, undefined, { maxEventChars: 2048, launch: launch() });
    this.timer = setInterval(() => this.sweep(), 1000);
    this.timer.unref();
  }

  private allowed(scope: Scope) {
    try { return !this.stopped && this.authorized(scope.peerId, scope.generation, scope.grantId); }
    catch { return false; }
  }

  private close(tab: Tab) {
    if (!tab.closing) {
      // Reserve capacity until the native PTY has actually exited.
      tab.closing = this.manager.close(tab.owner, tab.terminalId)
        .then(() => { this.tabs.delete(tab.terminalId); });
      tab.wake?.();
    }
    return tab.closing;
  }

  private sweep() {
    for (const tab of this.tabs.values()) {
      if (!tab.closing && (Date.now() - tab.lastUsed >= IDLE_MS || !this.allowed(tab))) {
        void this.close(tab).catch(() => { /* fail closed */ });
      }
    }
  }

  revoke(peerId: string) {
    for (const tab of this.tabs.values()) {
      if (tab.peerId === peerId) void this.close(tab).catch(() => { /* fail closed */ });
    }
  }

  async dispose() {
    this.stopped = true;
    clearInterval(this.timer);
    await Promise.allSettled([...this.tabs.values()].map(tab => this.close(tab)));
    await this.manager.dispose();
  }

  private workspaces() {
    return this.guard.roots().filter(r => r.source === "config").map(r => r.path);
  }

  private viewer(scope: Scope): ClientHandle {
    let tail = "";
    return {
      id: scope.owner, deviceName: "remote agent", foreground: false,
      notify: async (_method, params) => {
        const { terminalId, data } = params as { terminalId: string; data?: string };
        const tab = this.tabs.get(terminalId);
        if (!tab || tab.owner !== scope.owner || tab.closing) return;
        tab.wake?.();
        if (process.platform === "win32" && data) {
          // Windows ConPTY may block until a cursor-position report arrives.
          // Detect the query even when it spans PTY events.
          const text = tail + data;
          tail = text.slice(-3);
          if (text.includes("\x1b[6n") && this.allowed(scope)) {
            try { this.manager.write(scope.owner, { terminalId, data: "\x1b[1;1R" }); }
            catch { /* shell already exited */ }
          }
        }
      },
      async request() { throw new Error("No interactive device"); },
      async flush() {},
    };
  }

  private async read(tab: Tab, afterSeq = 0, waitMs = 0) {
    const { owner, terminalId } = tab;
    let snapshot = this.manager.read(owner, terminalId, afterSeq);
    if (!snapshot.exited && !snapshot.events.length && waitMs > 0) {
      if (tab.wake) throw new ToolError("A terminal read is already waiting");
      await new Promise<void>(resolve => {
        const timer = setTimeout(done, Math.min(waitMs, 5000));
        function done() { clearTimeout(timer); tab.wake = undefined; resolve(); }
        tab.wake = done;
      });
      if (tab.closing || !this.allowed(tab)) throw new ToolError("Terminal access ended");
      snapshot = this.manager.read(owner, terminalId, afterSeq);
    }
    const events = [];
    let remaining = PAGE_BYTES - 512; // reserve result metadata
    for (const { seq, type, data, exitCode } of snapshot.events) {
      const event = { seq, type, data, exitCode };
      const size = Buffer.byteLength(JSON.stringify(event)) + 1;
      if (events.length >= MAX_EVENTS || size > remaining) break;
      remaining -= size;
      events.push(event);
    }
    const hasMore = events.length !== snapshot.events.length;
    // The cursor is for the last delivered event, NOT the end of the buffer.
    return {
      terminalId, events, lastSeq: events.at(-1)?.seq ?? snapshot.lastSeq, full: snapshot.full, hasMore,
      exited: !hasMore && snapshot.exited, exitCode: hasMore ? undefined : snapshot.exitCode,
    };
  }

  async execute(peerId: string, generation: string, grantId: string, sourceSessionId: string,
    command: AgentTerminalCommand): Promise<Record<string, unknown>> {
    const owner = JSON.stringify([peerId, generation, grantId, sourceSessionId]);
    const scope = { owner, peerId, generation, grantId, sourceSessionId };
    this.sweep();
    if (!this.allowed(scope)) throw new ToolError("Terminal access denied");
    try {
      if (command.name === "terminal_list") {
        const roots = this.workspaces();
        const workspaces: string[] = [];
        let remaining = PAGE_BYTES;
        for (const root of roots) {
          remaining -= Buffer.byteLength(JSON.stringify(root)) + 1;
          if (remaining < 0 || workspaces.length >= 128) break;
          workspaces.push(root);
        }
        const terminals = this.manager.list(owner).terminals.map(({ terminalId, cwd, shell, exited, exitCode }) =>
          ({ terminalId, cwd, shell, exited, exitCode }));
        return { terminals, workspaces, workspacesTruncated: roots.length > workspaces.length };
      }
      if (command.name === "terminal_create") {
        let cwd: string;
        try { cwd = this.guard.directory(command.cwd); }
        catch { throw new ToolError("Choose a directory in a configured workspace"); }
        // Session-only roots and filesystem.allowAllPaths are device features.
        if (!this.workspaces().some(root => isInside(root, cwd))) throw new ToolError("Choose a directory in a configured workspace");
        const count = [...this.tabs.values()].filter(t => t.peerId === peerId && t.sourceSessionId === sourceSessionId).length;
        if (count >= MAX_PER_CHAT || this.tabs.size >= MAX_TOTAL) throw new ToolError("Terminal limit reached; close a terminal first");
        const { terminalId, shell, exited, exitCode } = this.manager.open(owner, this.viewer(scope), {
          cwd, createNew: true, creationId: command.mutationId, cols: command.cols, rows: command.rows,
        });
        this.tabs.set(terminalId, { ...scope, terminalId, lastUsed: Date.now() });
        return { terminalId, cwd, shell, exited, exitCode };
      }
      const { terminalId } = command;
      const tab = this.tabs.get(terminalId);
      if (!tab || tab.owner !== owner || tab.closing) throw new ToolError("Terminal not found");
      tab.lastUsed = Date.now();
      switch (command.name) {
        case "terminal_write":
          this.manager.write(owner, { terminalId, data: command.data });
          return { terminalId };
        case "terminal_resize":
          this.manager.resize(owner, { terminalId, cols: command.cols, rows: command.rows });
          return { terminalId };
        case "terminal_read":
          return await this.read(tab, command.afterSeq, command.waitMs);
        case "terminal_close":
          await this.close(tab);
          return { terminalId, closed: true };
      }
    } catch (error) {
      // Native errors and validation details may contain paths or input.
      if (error instanceof ToolError) throw error;
      throw new ToolError("Remote terminal operation failed");
    }
  }
}
