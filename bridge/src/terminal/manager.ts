import crypto from "node:crypto";
import fs from "node:fs";
import * as acp from "@agentclientprotocol/sdk";
import type { PathGuard } from "../server/ext.js";
import type { ClientHandle } from "../session/manager.js";
import { spawnShell, type AttachCommand, type ShellProcess } from "./pty.js";
import { Tmux, type ManagedTab, type TmuxOptions } from "./tmux.js";
import { termux } from "../util/termux.js";
import { termuxPty } from "./termux.js";

const MAX_HISTORY = 512 * 1024;
const MAX_TERMINALS = 8;

interface TerminalEvent {
  terminalId: string;
  seq: number;
  type: "data" | "exit";
  data?: string;
  exitCode?: number;
}

interface TerminalSession {
  id: string;
  owner: string;
  creationId?: string;
  cwd: string;
  shell: string;
  pty?: ShellProcess;
  closed?: Promise<void>;
  managed?: ManagedTab;
  disposing?: boolean;
  exited: boolean;
  exitCode?: number;
  seq: number;
  history: TerminalEvent[];
  historySize: number;
  clients: Map<string, ClientHandle>;
}

function dimension(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 2 || value > 500) {
    throw acp.RequestError.invalidParams(undefined, "Terminal dimensions must be integers between 2 and 500");
  }
  return value;
}

/** Device-owned shells. Managed Linux sessions outlive the Bridge process. */
export class TerminalManager {
  private readonly sessions = new Map<string, TerminalSession>();
  private readonly active = new Map<string, string>();
  private readonly discovered = new Set<string>();
  private readonly tmux?: Tmux;
  private readonly available: boolean;

  constructor(private readonly guard: PathGuard, options?: TmuxOptions,
    private readonly agent?: { maxEventChars: number; launch: AttachCommand }) {
    if (agent && (!Number.isSafeInteger(agent.maxEventChars) || agent.maxEventChars < 2)) {
      throw new RangeError("Invalid terminal event size");
    }
    this.available = !termux || (!agent && !!termuxPty());
    if (!agent && !termux) this.tmux = Tmux.available(options);
  }

  private discover(owner: string) {
    if (!this.tmux) return;
    if (!this.tmux.authorized(owner)) throw acp.RequestError.invalidParams(undefined, "Terminal not found");
    if (this.discovered.has(owner)) return;
    let selected = -1;
    for (const tab of this.tmux.discover(owner)) {
      if (this.sessions.has(tab.id)) continue;
      // A removed workspace or a replaced symlink cannot reopen an old shell.
      try { if (this.guard.directory(tab.cwd) !== tab.cwd) continue; } catch { continue; }
      const { id, creationId, cwd, shell } = tab;
      this.sessions.set(id, {
        id, creationId, owner, cwd, shell, managed: tab, clients: new Map(),
        exited: false, seq: 0, history: [], historySize: 0,
      });
      if (tab.selected > selected) {
        selected = tab.selected;
        this.active.set(owner, id);
      }
    }
    this.discovered.add(owner);
  }

  private attach(s: TerminalSession, cols = 80, rows = 24) {
    if (s.exited || s.pty) return;
    if (s.managed) {
      // A new tmux client has a new screen. Never apply an old Bridge cursor
      // to this stream, including if a different client attached first.
      s.seq = Date.now() * 1000;
      s.history = [];
      s.historySize = 0;
      const screen = this.tmux!.capture(s.managed).slice(-MAX_HISTORY);
      if (screen) this.append(s, { type: "data", data: screen });
    }
    const child = spawnShell(s.cwd, cols, rows,
      (data) => { if (data && !s.disposing) this.append(s, { type: "data", data }); },
      (code) => {
        if (s.disposing) return;
        s.pty = undefined;
        if (s.managed) {
          // An out-of-band tmux detach closes the client, not the shell.
          try { if (this.tmux!.alive(s.managed)) return; }
          catch { return; } // Unknown: preserve the registration for reattach.
        }
        s.exited = true;
        // A tmux client exit code isn't the shell's exit status.
        s.exitCode = s.managed ? undefined : code;
        this.append(s, { type: "exit", exitCode: s.exitCode });
      }, s.managed ? this.tmux!.attach(s.managed) : this.agent?.launch);
    s.pty = child.pty;
    s.closed = child.closed;
    s.shell = s.managed?.shell ?? child.shell;
  }

  list(owner: string) {
    this.discover(owner);
    return {
      terminals: [...this.sessions.values()].filter((s) => s.owner === owner).map((s) => ({
        terminalId: s.id, creationId: s.creationId, cwd: s.cwd, shell: s.shell, exited: s.exited, exitCode: s.exitCode,
        backend: s.managed ? "tmux" : "pty",
      })),
      activeTerminalId: this.active.get(owner),
      maxTerminals: this.available ? MAX_TERMINALS : 0,
      tmuxAvailable: !!this.tmux,
    };
  }

  open(owner: string, client: ClientHandle, params: Record<string, unknown>) {
    if (!this.available) throw acp.RequestError.invalidParams(undefined, "Termux PTY helper is unavailable");
    this.discover(owner);
    const cols = dimension(params.cols, 80);
    const rows = dimension(params.rows, 24);
    const creationId = params.creationId;
    if (creationId !== undefined && (typeof creationId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(creationId))) {
      throw acp.RequestError.invalidParams(undefined, "Invalid terminal creationId");
    }
    let session: TerminalSession | undefined;
    if (params.terminalId !== undefined) session = this.get(owner, params.terminalId);
    else {
      const cwd = this.guard.resolve(params.cwd);
      if (!fs.statSync(cwd).isDirectory()) throw acp.RequestError.invalidParams(undefined, "cwd must be a directory");
      // Retrying an open whose response was lost must not spawn another shell.
      if (creationId) session = [...this.sessions.values()].find((s) => s.owner === owner && s.creationId === creationId);
      if (session && session.cwd !== cwd) throw acp.RequestError.invalidParams(undefined, "Terminal creationId belongs to another directory");
      // Older clients reuse a directory; new clients explicitly create independent tabs.
      if (!session && params.createNew !== true) session = [...this.sessions.values()].find((s) => s.owner === owner && s.cwd === cwd);
      if (!session) {
        if ([...this.sessions.values()].filter((s) => s.owner === owner).length >= MAX_TERMINALS) {
          throw acp.RequestError.invalidParams(undefined, "Close an existing terminal before opening another");
        }
        session = {
          id: "term_" + crypto.randomBytes(12).toString("hex"), owner, creationId, cwd, shell: "",
          exited: false, seq: 0, history: [], historySize: 0, clients: new Map(),
        };
        try {
          session.managed = this.tmux?.create(session, cols, rows);
          this.attach(session, cols, rows);
          // The initial resize also starts output on Windows ConPTY. Do it
          // before handing an agent a tab so a native error leaves no orphan.
          if (this.agent && !session.exited) session.pty!.resize(cols, rows);
        } catch {
          this.discovered.delete(owner);
          if (this.agent) {
            try { session.pty?.kill(); } catch { /* already gone */ }
          }
          if (session.managed) this.tmux!.terminate(session.managed);
          throw acp.RequestError.invalidParams(undefined, "Cannot start the terminal shell on this bridge");
        }
        this.sessions.set(session.id, session);
      }
    }
    this.attach(session, cols, rows);
    if (session.managed) this.tmux!.select(session.managed);
    this.active.set(owner, session.id);
    session.clients.set(client.id, client);
    if (!this.agent && !session.exited) session.pty!.resize(cols, rows);
    return this.snapshot(session, params.afterSeq);
  }

  read(owner: string, id: unknown, afterSeq?: number) {
    const s = this.get(owner, id);
    this.attach(s);
    return this.snapshot(s, afterSeq);
  }

  private snapshot(session: TerminalSession, afterSeq: unknown) {
    const after = typeof afterSeq === "number" && Number.isSafeInteger(afterSeq) && afterSeq >= 0 ? afterSeq : 0;
    const full = after === 0 || after > session.seq || after < (session.history[0]?.seq ?? session.seq + 1) - 1;
    return {
      terminalId: session.id, cwd: session.cwd, shell: session.shell,
      backend: session.managed ? "tmux" : "pty",
      exited: session.exited, exitCode: session.exitCode, lastSeq: session.seq, full,
      events: session.history.filter((e) => full || e.seq > after),
    };
  }

  write(owner: string, params: Record<string, unknown>) {
    const s = this.get(owner, params.terminalId);
    if (s.exited) throw acp.RequestError.invalidParams(undefined, "Terminal has exited");
    if (typeof params.data !== "string" || params.data.length > 64 * 1024) {
      throw acp.RequestError.invalidParams(undefined, "data must be a string of at most 64 KiB");
    }
    this.attach(s);
    // iOS soft keyboards and xterm paste emit LF; PSReadLine treats LF as Shift+Enter.
    s.pty!.write(process.platform === "win32" ? params.data.replace(/\r?\n/g, "\r") : params.data);
    return {};
  }

  resize(owner: string, params: Record<string, unknown>) {
    const s = this.get(owner, params.terminalId);
    const cols = dimension(params.cols, 80);
    const rows = dimension(params.rows, 24);
    this.attach(s, cols, rows);
    if (!s.exited) s.pty!.resize(cols, rows);
    return {};
  }

  async close(owner: string, id: unknown) {
    await this.destroy(this.get(owner, id));
    return {};
  }

  detach(owner: string, client: ClientHandle, id: unknown) {
    const s = this.get(owner, id);
    s.clients.delete(client.id);
    return {};
  }

  removeClient(client: ClientHandle) {
    for (const s of this.sessions.values()) {
      s.clients.delete(client.id);
    }
  }

  // A disconnected device can resume a tab; a revoked one must not keep a
  // shell running in the Termux account, even if its last socket has gone.
  get hasTermuxTabs() { return !!termux && this.sessions.size > 0; }

  closeRevoked(allowed: ReadonlySet<string>) {
    for (const s of this.sessions.values()) {
      if (!allowed.has(s.owner)) void this.destroy(s);
    }
  }

  async dispose() {
    await Promise.all([...this.sessions.values()].map((s) => this.destroy(s, false)));
  }

  private get(owner: string, id: unknown): TerminalSession {
    this.discover(owner);
    const s = typeof id === "string" ? this.sessions.get(id) : undefined;
    if (!s || s.owner !== owner) throw acp.RequestError.invalidParams(undefined, "Terminal not found");
    return s;
  }

  private append(s: TerminalSession, event: Omit<TerminalEvent, "terminalId" | "seq">) {
    // Paged consumers need an atomic event to fit in one response. Split
    // oversized PTY writes *before* assigning sequence numbers, not on read.
    if (this.agent && event.data && event.data.length > this.agent.maxEventChars) {
      for (let start = 0; start < event.data.length;) {
        let end = Math.min(start + this.agent.maxEventChars, event.data.length);
        const last = event.data.charCodeAt(end - 1);
        if (end < event.data.length && last >= 0xd800 && last <= 0xdbff) end--;
        this.append(s, { type: "data", data: event.data.slice(start, end) });
        start = end;
      }
      return;
    }
    const entry = { ...event, terminalId: s.id, seq: ++s.seq };
    s.history.push(entry);
    s.historySize += entry.data?.length ?? 0;
    while ((s.historySize > MAX_HISTORY || s.history.length > 4096) && s.history.length > 1) {
      s.historySize -= s.history.shift()!.data?.length ?? 0;
    }
    for (const client of s.clients.values()) void client.notify("_codeaw/terminal/event", entry);
  }

  private async destroy(s: TerminalSession, terminate = true) {
    if (terminate && s.managed) this.tmux!.terminate(s.managed);
    s.disposing = true;
    this.sessions.delete(s.id);
    if (this.active.get(s.owner) === s.id) {
      this.active.delete(s.owner);
      const remaining = [...this.sessions.values()].filter((other) => other.owner === s.owner);
      if (remaining.length) this.active.set(s.owner, remaining[remaining.length - 1].id);
    }
    if (!s.exited) {
      try { s.pty?.kill(); } catch { /* Already exited. */ }
    }
    s.clients.clear();
    await s.closed;
  }
}
