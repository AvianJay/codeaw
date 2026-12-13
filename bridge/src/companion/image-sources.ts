import { createHash } from "node:crypto";
import fs from "node:fs";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import { isInside, samePath } from "../util/paths.js";
import { validateReference } from "./image-source-format.js";
import { publicImage, referenceLimit } from "./image-source-web.js";
import type { CompanionService } from "./service.js";

export type ResolvedRef = { bytes: Buffer; mimeType: string };
interface Context { service: CompanionService; sessionId: string; runId: string; cwd: string; signal: AbortSignal }
interface Grant { directory: boolean; dev: bigint; ino: bigint; expires: number }
interface State { binding: string; grants: Map<string, Grant>; web: boolean }

// No disk persistence or implicit grant from general chat permissions. A
// grant permits selecting a file, NOT transferring it to an image provider.
const sessions = new WeakMap<CompanionService, Map<string, State>>();
const workspace = "workspace:";
const scopeError = "參考圖未授權或授權已過期。請用 /image-sources 查看或直接附圖。";
const unsafe = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\\?#<>|*"\x60]/u;
const sensitive = /(?:^|[./ _-])(?:credentials?|passwd|passwords?|secrets?|private(?:[ _-]?key)?|access[ _-]?keys?|api[ _-]?keys?|tokens?|id_rsa|id_ed25519|keychain|cookies?)(?:[./ _-]|$)|sk-[a-z0-9_-]{12}/i;
const types = new Map([[".png", "image/png"], [".jpeg", "image/jpeg"], [".jpg", "image/jpeg"], [".webp", "image/webp"]]);

function validPath(value: string): boolean {
  return !unsafe.test(value) && !sensitive.test(value) && !/[:%]/.test(value) &&
    value.split("/").every(part => part && part.trim() === part && !part.startsWith(".") && !part.endsWith(".") &&
      !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part));
}

function webUrl(ref: string): URL | undefined {
  if (!ref.startsWith("https://") || unsafe.test(ref) || /[\s@]/.test(ref)) return;
  try {
    const url = new URL(ref);
    // Require a canonical, fully-qualified DNS name; never normalize a numeric
    // address, URL userinfo or ambiguous authority on behalf of the model.
    const host = url.hostname;
    if (url.port || isIP(host) || host.length > 253 || !host.includes(".") ||
        !host.split(".").every(s => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s)) ||
        /\.(?:local|internal|localhost|home|lan|test|onion|arpa|invalid|example)$/.test(host) ||
        !ref.startsWith("https://" + host + "/") || /%2f|%5c/i.test(ref) ||
        !validPath(decodeURIComponent(ref.slice(9 + host.length)))) return;
    return url;
  } catch { return; }
}

/** Pure syntax check. Do not probe the filesystem, DNS or a URL until approval. */
export function isExternalReference(ref: string): boolean {
  if (typeof ref !== "string" || !ref || ref.length > 512) return false;
  if (!ref.startsWith(workspace)) return !!webUrl(ref);
  const name = ref.slice(workspace.length);
  return validPath(name) && types.has(path.extname(name).toLowerCase());
}

function current(ctx: Context): State {
  const { manager, config } = ctx.service;
  if (!manager || !("canUseImages" in manager) || typeof manager.canUseImages !== "function" ||
      !manager.canUseImages(ctx.sessionId, ctx.runId) || ctx.signal.aborted ||
      !ctx.service.enabled || config.paused || !config.apiKey) throw new Error(scopeError);
  const binding = createHash("sha256").update(JSON.stringify([
    ctx.cwd, config.provider, config.baseUrl, config.credentialRef, config.apiKey, "imageModel" in config && config.imageModel,
  ])).digest("hex");
  let chats = sessions.get(ctx.service);
  if (!chats) sessions.set(ctx.service, chats = new Map());
  let state = chats.get(ctx.sessionId);
  if (!state && chats.size >= 128) {
    // Don't forget an explicit web opt-out just because other chats were used.
    for (const [id, item] of chats) {
      if (item.web && !Array.from(item.grants.values()).some(g => g.expires > Date.now())) chats.delete(id);
    }
    if (chats.size >= 128) throw new Error(scopeError);
  }
  if (!state || state.binding !== binding) {
    state = { binding, grants: new Map(), web: state?.web ?? true };
    chats.set(ctx.sessionId, state);
  }
  for (const [name, grant] of state.grants) if (grant.expires <= Date.now()) state.grants.delete(name);
  return state;
}

function matching(state: State, file: string): [string, Grant] | undefined {
  for (const [name, grant] of state.grants) {
    if (grant.directory ? name === "." || file.startsWith(name + "/") : name === file) return [name, grant];
  }
}

/** Called before displaying an approval, and again immediately before use. */
export function checkReferenceGrants(refs: string[], ctx: Context): void {
  const state = current(ctx);
  const key = ctx.service.config.apiKey;
  for (const ref of refs) {
    if (!isExternalReference(ref) || (key && key.length >= 8 && decodeURIComponent(ref).includes(key)) ||
        !(ref.startsWith(workspace) ? matching(state, ref.slice(workspace.length)) : state.web)) throw new Error(scopeError);
  }
}

function inspect(ctx: Context, name: string) {
  const root = path.resolve(ctx.cwd);
  const data = path.dirname(ctx.service.root);
  // A projectless chat gets its own UUID directory inside bridge data. It
  // must not expand to the uploads cache, settings, or other chats.
  const chat = samePath(path.dirname(root), path.join(data, "chats")) &&
    /^[0-9a-f-]{36}$/i.test(path.basename(root));
  const components = path.relative(path.parse(root).root, root).split(path.sep);
  if (process.platform === "darwin" && components[0] === "private") components.shift();
  if (!path.isAbsolute(ctx.cwd) || root.startsWith("\\\\") || root === path.parse(root).root ||
      (!chat && (isInside(data, root) || components.some(part => part.startsWith(".") || sensitive.test(part)))) ||
      samePath(root, os.homedir()) || !samePath(root, fs.realpathSync.native(root)) ||
      (name !== "." && !validPath(name))) throw new Error(scopeError);
  let file = root;
  for (const part of name.split("/")) {
    file = path.join(file, part);
    if (!isInside(root, file) || fs.lstatSync(file).isSymbolicLink() ||
        !samePath(file, fs.realpathSync.native(file))) throw new Error(scopeError);
  }
  if (!samePath(file, ctx.service.filePaths(root)(file))) throw new Error(scopeError);
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1n || stat.size < 1n ||
      stat.size > BigInt(referenceLimit) || !types.has(path.extname(file).toLowerCase()))) throw new Error(scopeError);
  return { file, stat };
}

function readLocal(ctx: Context, state: State, name: string): ResolvedRef {
  const matched = matching(state, name);
  if (!matched) throw new Error(scopeError);
  const [scope, grant] = matched;
  const { file, stat } = inspect(ctx, name);
  if (!stat.isFile()) throw new Error(scopeError);
  const verifyScope = () => {
    const now = inspect(ctx, scope).stat;
    if (now.dev !== grant.dev || now.ino !== grant.ino || now.isDirectory() !== grant.directory) throw new Error(scopeError);
  };
  verifyScope();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const verifyFile = (now: fs.BigIntStats) => {
      if (!now.isFile() || now.nlink !== 1n || now.dev !== stat.dev || now.ino !== stat.ino ||
          now.size !== stat.size || now.ctimeNs !== stat.ctimeNs) throw new Error(scopeError);
    };
    verifyFile(fs.fstatSync(fd, { bigint: true }));
    const bytes = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const n = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!n) throw new Error(scopeError);
      offset += n;
    }
    verifyFile(fs.fstatSync(fd, { bigint: true }));
    verifyFile(inspect(ctx, name).stat);
    verifyScope();
    return { bytes, mimeType: types.get(path.extname(file).toLowerCase())! };
  } finally { fs.closeSync(fd); }
}

/** Only invoked by the image tool after a separate, one-use approval showing
 * the selected references and destination. Never return paths or remote errors. */
export async function resolveExternalReference(ref: string, ctx: Context): Promise<ResolvedRef> {
  const state = current(ctx);
  const authorize = () => {
    if (current(ctx) !== state) throw new Error(scopeError);
    checkReferenceGrants([ref], ctx);
  };
  authorize();
  try {
    const result = ref.startsWith(workspace) ? readLocal(ctx, state, ref.slice(workspace.length))
      : await publicImage(webUrl(ref)!, ctx.signal, authorize);
    validateReference(result.bytes, result.mimeType);
    authorize();
    return result;
  } catch {
    throw new Error("無法讀取參考圖。請檢查權限、路徑或公開 HTTPS 直連，並使用 8 MiB 內的靜態 PNG、JPEG 或 WebP。");
  }
}

const help = [
  "/image-sources list：查看本聊天的參考圖權限",
  "/image-sources allow workspace:assets/cat.png：授權單檔；改成 workspace:assets 可授權該資料夾及子目錄",
  "/image-sources allow workspace:.：完整開放目前工作區的圖片，排除隱藏、敏感路徑及連結；不含其他工作區或整台電腦",
  "/image-sources remove workspace:assets：撤銷該授權；/image-sources clear 清空本機授權",
  "/image-sources remove web 或 /image-sources allow web：停用或恢復公開 HTTPS 圖片直連（不含參數、登入或轉址）",
  "本機讀取授權限本聊天 30 分鐘，變更工作區或供應商後失效。重啟後重設為無本機授權、網圖可用。",
  "無專案聊天只可存取本聊天的獨立目錄。要用專案檔案，請在該專案開啟聊天，或直接附圖。",
  "使用上述來源時，每次仍需確認來源及生圖端點；原圖可能含定位等資訊，生圖可能收費。",
].join("\n");

/** Direct user messages only. This is deliberately not a model-callable tool. */
export function handleImageSourcesCommand(text: string, ctx: Context): string | undefined {
  if (!/^\/image-sources(?:\s|$)/.test(text)) return;
  try {
    const state = current(ctx);
    const op = text.slice("/image-sources".length).trim();
    if (!op || op === "list" || op === "help") {
      const scopes = Array.from(state.grants, ([name, g]) =>
        workspace + name + (g.directory ? "（含子目錄）" : "") + " · 剩 " + Math.ceil((g.expires - Date.now()) / 60_000) + " 分鐘");
      return ["網圖：" + (state.web ? "可逐次確認" : "已停用"), ...(scopes.length ? scopes : ["尚未授權本機圖片"]), "", help].join("\n");
    }
    if (op === "clear") {
      state.grants.clear();
      return "已清空本聊天的本機圖片授權。網圖設定不變。";
    }
    if (op === "remove web" || op === "allow web") {
      state.web = op === "allow web";
      return state.web ? "可逐次確認使用公開 HTTPS 圖片。" : "已停用本聊天的公開網圖，直到重新授權或重啟。";
    }
    const match = /^(allow|remove) workspace:(.+)$/.exec(op);
    if (!match || match[2].length > 512 - workspace.length || (match[2] !== "." && !validPath(match[2]))) return help;
    const name = match[2];
    if (match[1] === "remove") return state.grants.delete(name)
      ? "已撤銷這筆授權。其他範圍重疊的授權仍有效，輸入 /image-sources 可查看。"
      : "找不到這筆授權。輸入 /image-sources 查看目前範圍。";
    if (state.grants.size >= 16 && !state.grants.has(name)) return "已達 16 筆授權上限，請先撤銷不用的授權。";
    const { stat } = inspect(ctx, name);
    state.grants.set(name, { directory: stat.isDirectory(), dev: stat.dev, ino: stat.ino, expires: Date.now() + 30 * 60_000 });
    return "已授權本聊天讀取 " + (name === "." ? "目前工作區內的圖片" : workspace + name + (stat.isDirectory() ? " 及子目錄" : "")) +
      "，30 分鐘後失效。傳送原圖至生圖端點前仍會逐次確認，生圖可能收費。可用 /image-sources clear 撤銷全部本機授權。";
  } catch {
    return "無法設定圖片權限。請從已配對裝置直接傳送指令，並確認路徑位於目前工作區、不是連結或敏感檔案。無專案時，請開啟對應專案或直接附圖。";
  }
}
