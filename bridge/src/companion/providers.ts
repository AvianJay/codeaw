import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ConnectionStore, serviceGrant } from "../den/connection.js";
import type { CompanionConfig } from "../config.js";
import { checkPrivate, protect } from "../util/private-file.js";
import { apiBase, LlmError, ResponsesClient } from "./llm.js";

type Provider = CompanionConfig["provider"];
type Endpoint = { provider: Provider; baseUrl: string };
const connectedKey = "connected:gateway";
type Credential = Endpoint & { grantId?: string; apiKey: string; state: "pending" | "registered" | "ready" };
type Draft = { provider?: unknown; baseUrl?: unknown; apiKey?: unknown };
type Provisioner = { baseUrl: string; add(key: string): Promise<boolean> };

export const credentialDirectory = (home: string) => path.join(home, "companion-credentials");
const cpaRef = (url: string) => createHash("sha256").update(url).digest("hex");

function endpoint(provider: unknown, raw: unknown): Endpoint {
  if (provider !== "custom" && provider !== "den" && provider !== "cpa") throw new Error("請選擇服務來源");
  const value = typeof raw === "string" ? raw.trim() : "";
  const url = URL.parse(value);
  if (!url || value.length > 2048 || /[?#\\\x00-\x20]/.test(value) || url.username || url.password ||
      !["https:", "http:"].includes(url.protocol)) throw new Error("請輸入不含帳密、查詢參數或片段的 API 位址");
  if (provider !== "custom" && url.protocol !== "https:" && !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) {
    throw new Error("Den 與 CPA 只允許 HTTPS 或本機回環位址");
  }
  let baseUrl = apiBase(url.href);
  if (provider !== "custom" && !baseUrl.endsWith("/v1")) baseUrl += "/v1";
  return { provider, baseUrl };
}

function suppliedKey(input: unknown, provider: Provider): string | undefined {
  if (input == null || input === "") return;
  if (provider === "cpa") throw new Error("CPA 金鑰必須在電腦上產生");
  if (typeof input !== "string" || !input.trim() || input.length > 4096 || /[\x00-\x1f\x7f]/.test(input)) throw new Error("無效的 API key");
  const key = input.trim();
  if (key === connectedKey && provider === "den") return key;
  if (key === connectedKey || key.startsWith("codeaw_") || key.startsWith("codsvc_") || (provider === "den" && !key.startsWith("tako_"))) {
    throw new Error("請使用 Den 網頁建立的 API key，不能使用裝置配對憑證");
  }
  return key;
}

function sameEndpoint(a: Endpoint, b: Endpoint): boolean {
  return a.provider === b.provider && a.baseUrl === b.baseUrl;
}

async function list(target: Endpoint, apiKey: string, fetchImpl: typeof fetch): Promise<string[]> {
  try {
    return await new ResponsesClient({ ...target, apiKey, fetchImpl }).models(AbortSignal.timeout(12_000));
  } catch (e) {
    if (e instanceof LlmError && e.status) throw new Error(`無法取得模型清單（HTTP ${e.status}），請檢查位址和權限。`);
    throw new Error("無法取得模型清單，請檢查連線或手動輸入模型 ID。");
  }
}

/** Only the opaque reference goes into YAML. The model key stays on the bridge,
 * scoped to one provider and exact canonical API base, including the path prefix. */
export class ProviderCredentials {
  private readonly dir: string;
  private cached?: { encoded: string; value: Credential };
  constructor(private readonly home: string, private readonly fetchImpl: typeof fetch) {
    this.dir = credentialDirectory(home);
  }

  private read(ref: string, target: Endpoint): Credential | undefined {
    const file = path.join(this.dir, ref);
    if (!fs.existsSync(file)) return;
    checkPrivate(this.dir, true, "Companion");
    checkPrivate(file, false, "Companion");
    const encoded = fs.readFileSync(file, "utf8");
    let value: Credential;
    try {
      value = this.cached?.encoded === encoded ? this.cached.value : JSON.parse(protect(encoded, true));
      if (!sameEndpoint(value, target) || !["pending", "registered", "ready"].includes(value.state) ||
          typeof value.apiKey !== "string" || !value.apiKey) throw new Error();
    } catch { throw new Error("無法讀取此端點的夥伴憑證"); }
    this.cached = { encoded, value };
    return value;
  }

  private save(ref: string, value: Credential, initial = false): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    checkPrivate(this.dir, true, "Companion");
    const file = path.join(this.dir, ref);
    const tmp = initial ? file : path.join(this.dir, randomUUID());
    // Reserve new slots exclusively *before* any network mutation. A concurrent
    // bridge cannot replace that reservation with a second generated key.
    fs.writeFileSync(tmp, protect(JSON.stringify(value), false), { flag: "wx", mode: 0o600, flush: true });
    if (!initial) {
      try { fs.renameSync(tmp, file); }
      finally { fs.rmSync(tmp, { force: true }); }
    }
  }

  // A scoped authorization is not copied to the credential file, nor
  // silently replaced if the user later pairs a different Den account.
  private gateway(target: Endpoint, grantId?: string) {
    const c = new ConnectionStore(this.home).read();
    const g = serviceGrant(c, "gateway:models");
    if (!c || !g || target.provider !== "den" || c.server + "/v1" !== target.baseUrl ||
        (grantId && grantId !== g.grantId)) throw new Error("請在同一台 Den 重新授權模型閘道，並選擇這個連線。");
    return g;
  }

  resolve(cfg: CompanionConfig): CompanionConfig {
    if (!cfg.credentialRef) return cfg;
    try {
      const saved = this.read(cfg.credentialRef, endpoint(cfg.provider, cfg.baseUrl));
      if (saved?.state === "ready") {
        if (saved.apiKey !== connectedKey) return { ...cfg, apiKey: saved.apiKey };
        if (saved.grantId) return { ...cfg, apiKey: this.gateway(saved, saved.grantId).token };
      }
    } catch { /* missing/insecure storage must not break startup or fall back to a different key */ }
    return { ...cfg, apiKey: undefined };
  }

  private selection(current: CompanionConfig, draft: Draft) {
    const target = endpoint(draft.provider === undefined ? current.provider : draft.provider,
      draft.baseUrl === undefined ? current.baseUrl : draft.baseUrl);
    const supplied = suppliedKey(draft.apiKey, target.provider);
    if (target.provider === "cpa") {
      const ref = cpaRef(target.baseUrl);
      const saved = this.read(ref, target);
      if (saved?.state !== "ready") throw new Error("請先確認 CPA 並建立夥伴專用金鑰");
      return { target, apiKey: saved.apiKey, ref };
    }
    if (supplied === connectedKey) {
      const gateway = this.gateway(target);
      return { target, apiKey: gateway.token, grantId: gateway.grantId };
    }
    if (supplied) return { target, apiKey: supplied };
    if (!sameEndpoint(target, endpoint(current.provider, current.baseUrl))) {
      throw new Error("變更服務或 API 位址時，請重新輸入 API key");
    }
    return { target, apiKey: current.apiKey, ref: current.credentialRef };
  }

  /** Called only after validating the whole settings form. No client-chosen reference. */
  prepare(current: CompanionConfig, draft: Draft) {
    const { target, apiKey, ref, grantId } = this.selection(current, draft);
    if (ref) return { ...target, credentialRef: ref };
    if (apiKey && draft.apiKey) {
      const credentialRef = randomBytes(32).toString("hex");
      this.save(credentialRef, { ...target, apiKey: grantId ? connectedKey : apiKey, grantId, state: "ready" }, true);
      return { ...target, credentialRef };
    }
    return target; // unchanged legacy key in YAML
  }

  async discover(current: CompanionConfig, draft: Draft) {
    const { target, apiKey } = this.selection(current, draft);
    if (!apiKey) throw new Error("請輸入 API key");
    return { ...target, models: await list(target, apiKey, this.fetchImpl) };
  }

  async provision(cpa: Provisioner) {
    const target = endpoint("cpa", cpa.baseUrl);
    const ref = cpaRef(target.baseUrl);
    let saved = this.read(ref, target);
    if (!saved) {
      saved = { ...target, apiKey: `sk-codeaw-${randomBytes(32).toString("base64url")}`, state: "pending" };
      this.save(ref, saved, true);
    }
    if (saved.state === "pending") {
      if (!await cpa.add(saved.apiKey)) {
        // A gateway with authentication disabled may accept any key. A successful
        // GET alone does not prove persistence. Require the management receipt.
        const readable = await list(target, saved.apiKey, this.fetchImpl).then(() => true, () => false);
        throw new Error(`CPA 寫入結果不明，伺服器可能已有金鑰（模型清單${readable ? "可用" : "尚無法驗證"}）。已保留同一把金鑰供重試，請勿另外建立。`);
      }
      saved = { ...saved, state: "registered" };
      this.save(ref, saved);
    }
    // Never resurrect a revoked key by silently registering it again.
    let models: string[];
    try { models = await list(target, saved.apiKey, this.fetchImpl); }
    catch { throw new Error("CPA 已有專用金鑰，但模型驗證失敗。請檢查服務或權限後重試，不會另建金鑰。"); }
    if (saved.state === "registered") this.save(ref, { ...saved, state: "ready" });
    return { ...target, models };
  }
}
