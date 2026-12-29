import fs from "node:fs";
import path from "node:path";
import { expandHome, isInside } from "./paths.js";

/** Do not infer Android from ARM64, Linux, or a PREFIX inherited inside PRoot. */
export function termuxPrefix(platform: string = process.platform, env = process.env): string | undefined {
  if (platform !== "android") return;
  const prefix = env.TERMUX__PREFIX || env.PREFIX;
  if (!prefix || !/^\/data\/(?:data|user\/\d+)\/com\.termux\/files\/usr$/.test(prefix)) {
    throw new Error("Start the Android Bridge from a native Termux shell with its original PREFIX");
  }
  return prefix;
}

export const termux = termuxPrefix();

// Resolve even the parent of a not-yet-created config. ~/storage contains links
// to shared storage, which cannot protect the database, tokens or executables.
export function requirePrivatePath(file: string, root: string): void {
  let parent = path.resolve(expandHome(file));
  while (!fs.lstatSync(parent, { throwIfNoEntry: false })) parent = path.dirname(parent);
  if (!isInside(fs.realpathSync.native(root), fs.realpathSync.native(parent))) {
    throw new Error("Keep Termux Bridge data and projects in private $HOME, outside ~/storage");
  }
}

export function checkTermuxPath(file: string): void {
  if (termux) requirePrivatePath(file, path.resolve(termux, "../home"));
}
