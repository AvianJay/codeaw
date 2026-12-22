import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { checkPrivate } from "../util/private-file.js";
import type { AttachCommand } from "./pty.js";

export interface TmuxOptions {
  home: string;
  bridgeId: string;
  authorized(owner: string): boolean;
}

export function terminalDirectory(home: string) {
  return path.join(home, "managed-terminals");
}

const record = z.object({
  id: z.string().regex(/^term_[0-9a-f]{24}$/),
  owner: z.string().min(1).max(128),
  bridgeId: z.string().min(1).max(128),
  cwd: z.string().max(4096),
  shell: z.string().max(4096),
  creationId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/).optional(),
  created: z.int().nonnegative(),
  selected: z.int().nonnegative(),
});
export type ManagedTab = z.infer<typeof record>;

/** Only our own mode-0600, Bridge- and device-bound records can select a
 * server. One private socket per tab prevents tmux's switch-client, choose-tree
 * and similar commands from traversing anyone else's tabs. */
export class Tmux {
  static available(options?: TmuxOptions) {
    if (!options || process.platform !== "linux" ||
        spawnSync("tmux", ["-V"], { timeout: 1000, stdio: "ignore" }).status !== 0) return undefined;
    return new Tmux(options);
  }

  private readonly directory: string;
  private readonly env: NodeJS.ProcessEnv = { ...process.env };
  private clock = 0;

  private constructor(private readonly options: TmuxOptions) {
    this.directory = terminalDirectory(options.home);
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    checkPrivate(this.directory, true, "Terminal");
    // Never use the shell's/default tmux server or a custom socket directory.
    delete this.env.TMUX;
    delete this.env.TMUX_PANE;
    delete this.env.TMUX_TMPDIR;
  }

  private args(tab: ManagedTab) {
    const key = crypto.createHash("sha256").update(JSON.stringify([tab.bridgeId, tab.owner, tab.id])).digest("hex");
    return ["-L", `codeaw-${key.slice(0, 40)}`, "-f", "/dev/null"];
  }

  private file(tab: ManagedTab) { return path.join(this.directory, `${tab.id}.json`); }

  private save(tab: ManagedTab) {
    const dest = this.file(tab);
    const tmp = `${dest}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(tab), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, dest);
  }

  private next() { return this.clock = Math.max(this.clock + 1, Date.now()); }

  select(tab: ManagedTab) {
    tab.selected = this.next();
    this.save(tab);
  }

  private run(tab: ManagedTab, args: string[]) {
    const result = spawnSync("tmux", [...this.args(tab), ...args], {
      timeout: 2000, env: this.env, encoding: "utf8", maxBuffer: 2 * 1024 * 1024,
    });
    if (result.error || result.signal || result.status === null) throw new Error("tmux is unavailable");
    return result;
  }

  alive(tab: ManagedTab) {
    return this.run(tab, ["has-session", "-t", `=${tab.id}`]).status === 0;
  }

  discover(owner: string) {
    const tabs: ManagedTab[] = [];
    for (const name of fs.readdirSync(this.directory)) {
      if (!/^term_[0-9a-f]{24}\.json$/.test(name)) continue;
      const file = path.join(this.directory, name);
      let tab: ManagedTab;
      try {
        checkPrivate(file, false, "Terminal");
        tab = record.parse(JSON.parse(fs.readFileSync(file, "utf8")));
      } catch { continue; } // Never attach an untrusted or corrupt record.
      if (tab.owner !== owner || tab.bridgeId !== this.options.bridgeId || file !== this.file(tab)) continue;
      if (!this.alive(tab)) {
        fs.rmSync(file, { force: true });
        continue;
      }
      this.clock = Math.max(this.clock, tab.selected);
      tabs.push(tab);
    }
    return tabs.sort((a, b) => a.created - b.created);
  }

  authorized(owner: string) { return this.options.authorized(owner); }

  create(session: Pick<ManagedTab, "id" | "owner" | "creationId" | "cwd">, cols: number, rows: number) {
    const shell = process.env.SHELL || "/bin/sh";
    const tab = record.parse({ ...session, bridgeId: this.options.bridgeId, shell, created: this.next(), selected: 0 });
    // Persist ownership first, even if the Bridge crashes during startup.
    this.save(tab);
    // The configured systemd service stops its entire cgroup. A separate user
    // scope keeps the tmux server alive without changing the unit's KillMode.
    const scoped = !!process.env.INVOCATION_ID;
    const args = scoped ? ["--user", "--scope", "--quiet", "--collect", "--", "tmux"] : [];
    // No user paths interpolated into shell/tmux commands: inherit the verified
    // cwd and pass the shell and its argument as distinct argv elements.
    const result = spawnSync(scoped ? "systemd-run" : "tmux", [
      ...args, ...this.args(tab), "new-session", "-d", "-s", tab.id, "-x", String(cols), "-y", String(rows),
      shell, "-i", ";", "set-option", "-g", "status", "off",
    ], { cwd: tab.cwd, timeout: 3000, env: this.env, stdio: "ignore" });
    if (result.status !== 0) {
      // For example the systemd user manager may be unavailable. Never
      // create a second shell if startup had an ambiguous outcome.
      const error = (result.error as NodeJS.ErrnoException | undefined)?.code;
      if (result.signal || error === "ETIMEDOUT") throw new Error("Check managed terminal state");
      if (error === "ENOENT") fs.rmSync(this.file(tab), { force: true });
      else this.terminate(tab);
      return undefined;
    }
    return tab;
  }

  attach(tab: ManagedTab): AttachCommand {
    return { executable: "tmux", args: [...this.args(tab), "attach-session", "-E", "-t", `=${tab.id}`], env: this.env };
  }

  capture(tab: ManagedTab) {
    // Restore bounded scrollback plus the current pane. The tmux client then
    // supplies live screen redraws, including alternate-screen applications.
    const result = this.run(tab, ["capture-pane", "-p", "-e", "-S", "-256", "-t", `=${tab.id}:`]);
    return result.status === 0 ? result.stdout.replace(/\n/g, "\r\n") : "";
  }

  terminate(tab: ManagedTab) {
    if (this.run(tab, ["kill-session", "-t", `=${tab.id}`]).status !== 0 && this.alive(tab)) {
      throw new Error("Could not terminate managed terminal");
    }
    fs.rmSync(this.file(tab), { force: true });
  }
}
