import fs from "node:fs";
import path from "node:path";
import { isInside, normalizeWindowsDrivePath, pathKey, realPath } from "../util/paths.js";

/** What a working directory belongs to, the same for every worktree and clone of a repository. */
export interface Project {
  /** `git:host/owner/repo` when the repository has a remote, otherwise `path:<root>`; `` for no project. */
  key: string;
  name: string;
  root?: string;
}

export const NO_PROJECT: Project = { key: "", name: "" };
const TTL_MS = 5 * 60_000;

/** `git@github.com:Owner/Repo.git` and `https://user:x@github.com/owner/repo` name the same repository. */
export function normalizeRemote(url: string): string | undefined {
  const trimmed = url.trim();
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(trimmed);
  let host: string, name: string;
  if (scp && !/^[a-z]$/i.test(scp[1])) [, host, name] = scp;
  else {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "file:") return undefined;
      host = parsed.hostname; name = parsed.pathname;
    } catch { return undefined; }
  }
  name = name.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  return host && name ? `git:${host}/${name}`.toLowerCase() : undefined;
}

/** Follows `.git` files of worktrees and submodules to the repository they share. */
function gitDirectory(dotGit: string): { common: string; root: string } | undefined {
  try {
    const parent = path.dirname(dotGit);
    if (fs.statSync(dotGit).isDirectory()) return { common: dotGit, root: parent };
    const target = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, "utf8"))?.[1];
    if (!target) return undefined;
    const dir = path.resolve(parent, target);
    let common = dir;
    try { common = path.resolve(dir, fs.readFileSync(path.join(dir, "commondir"), "utf8").trim()); } catch { /* a submodule */ }
    return { common, root: path.basename(common) === ".git" ? path.dirname(common) : parent };
  } catch { return undefined; }
}

function originOf(common: string): { key: string; name: string } | undefined {
  try {
    const config = fs.readFileSync(path.join(common, "config"), "utf8");
    const remotes = [...config.matchAll(/^\s*\[remote "([^"]+)"\]([\s\S]*?)(?=^\s*\[|$(?![\s\S]))/gm)]
      .map(m => ({ name: m[1], url: /^\s*url\s*=\s*(.+?)\s*$/m.exec(m[2])?.[1] }));
    const url = (remotes.find(r => r.name === "origin") ?? remotes[0])?.url;
    const key = url && normalizeRemote(url);
    // Clones and worktrees live in differently named folders; the repository's own name fits all of them.
    return key ? { key, name: /([^/:\\]+?)(?:\.git)?[/\\]*$/i.exec(url)?.[1] ?? key.split("/").pop()! } : undefined;
  } catch { return undefined; }
}

export function currentBranch(root: string): string | undefined {
  try {
    let dir = path.join(root, ".git");
    if (fs.statSync(dir).isFile()) dir = path.resolve(root, /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dir, "utf8"))![1]);
    return /^ref: refs\/heads\/(.+?)\s*$/.exec(fs.readFileSync(path.join(dir, "HEAD"), "utf8"))?.[1];
  } catch { return undefined; }
}

export class Projects {
  private readonly cache = new Map<string, { at: number; project: Project }>();

  /** `projectless` lists folders that hold throwaway chats: every chat there is on its own. */
  constructor(private readonly projectless: string[] = []) {}

  /** `remote` helps when the folder is gone but the agent recorded its origin. */
  of(cwd: string | undefined, remote?: string): Project {
    if (!cwd) return NO_PROJECT;
    const clean = normalizeWindowsDrivePath(cwd.replace(/^\\\\\?\\(?!UNC)/, ""));
    if (!path.isAbsolute(clean)) return remote && normalizeRemote(remote) ? this.named(normalizeRemote(remote)!) : NO_PROJECT;
    const id = `${pathKey(clean)}|${remote ?? ""}`;
    const known = this.cache.get(id);
    if (known && Date.now() - known.at < TTL_MS) return known.project;
    const project = this.resolve(clean, remote);
    if (this.cache.size > 5000) this.cache.clear();
    this.cache.set(id, { at: Date.now(), project });
    return project;
  }

  private named(key: string, root?: string): Project {
    return { key, name: key.split("/").pop()!, ...(root ? { root } : {}) };
  }

  private resolve(cwd: string, remote?: string): Project {
    if (this.projectless.some(root => isInside(root, cwd))) return NO_PROJECT;
    const real = realPath(cwd);
    for (let dir = real; ; dir = path.dirname(dir)) {
      const git = gitDirectory(path.join(dir, ".git"));
      if (git) {
        const origin = originOf(git.common);
        return origin ? { ...origin, root: git.root }
          : { key: `path:${pathKey(git.root)}`, name: path.basename(git.root) || git.root, root: git.root };
      }
      if (path.dirname(dir) === dir) break;
    }
    const recorded = remote && normalizeRemote(remote);
    if (recorded) return this.named(recorded);
    return { key: `path:${pathKey(real)}`, name: path.basename(real) || real, root: real };
  }
}
