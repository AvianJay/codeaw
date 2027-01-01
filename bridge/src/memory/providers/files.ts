import fs from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { hash } from "../text.js";

const MAX_FILE = 1024 * 1024;

export interface FileStat { file: string; size: number; mtime: number }

/** Files below `dir`, at most `depth` directories down. Unreadable folders are simply not there. */
export async function walk(dir: string, depth: number, want: (name: string, dir: string) => boolean, enter: (name: string, left: number) => boolean = () => true): Promise<FileStat[]> {
  const out: FileStat[] = [];
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (depth > 0 && enter(entry.name, depth)) out.push(...await walk(file, depth - 1, want, enter)); }
    else if (entry.isFile() && want(entry.name, dir)) {
      try { const s = await fs.stat(file); out.push({ file, size: s.size, mtime: s.mtimeMs }); } catch { /* just removed */ }
    }
  }
  return out;
}

export function signatureOf(files: FileStat[]): string {
  return hash(files.map(f => `${f.file}|${f.size}|${f.mtime}`).sort().join("\n"));
}

export async function readText(file: string): Promise<string | undefined> {
  try {
    if ((await fs.stat(file)).size > MAX_FILE) return undefined;
    return (await fs.readFile(file, "utf8")).replace(/^\ufeff/, "").replace(/\r\n/g, "\n");
  } catch { return undefined; }
}

export function frontMatter(text: string): { data: Record<string, any>; body: string } {
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!match) return { data: {}, body: text.trim() };
  try {
    const data = YAML.parse(match[1]);
    return { data: data && typeof data === "object" ? data : {}, body: match[2].trim() };
  } catch { return { data: {}, body: match[2].trim() }; }
}

export function firstHeading(body: string): string | undefined {
  return /^#{1,3}\s+(.+?)\s*$/m.exec(body)?.[1];
}

export const time = (value: unknown): number | undefined => {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number" && Number.isFinite(value)) return value < 1e11 ? value * 1000 : value;
  if (typeof value !== "string") return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
};

/** Text of an MCP or model content array, leaving out every block that is not plain visible text. */
export function plainText(content: unknown, types: readonly string[] = ["text", "input_text", "output_text"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter(c => c && typeof c === "object" && types.includes(c.type) && typeof c.text === "string").map(c => c.text).join("\n");
}
