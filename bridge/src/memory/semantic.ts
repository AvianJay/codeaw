import { isIP } from "node:net";
import type { SearchIndex } from "./index-db.js";
import type { Settings } from "./store.js";
import { hash } from "./text.js";

const BATCH = 16;
const INPUT = 2000;

function isLoopback(url: string): boolean {
  const { hostname } = new URL(url);
  const host = hostname.replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || (isIP(host) === 4 && host.startsWith("127."));
}

/**
 * Optional search by meaning through an OpenAI-compatible embeddings endpoint, by default a
 * local Ollama. Word search never depends on it: any failure here only means fewer hits.
 */
export class Semantic {
  error?: string;
  private vectors?: { model: string; count: number; items: { ref: string; values: Float32Array }[] };

  constructor(private readonly index: () => SearchIndex, private readonly settings: () => Settings["semantic"], private readonly fetchImpl: typeof fetch = fetch) {}

  get enabled(): boolean { return this.settings().enabled; }

  async embed(input: string[], timeoutMs = 20_000, signal?: AbortSignal): Promise<Float32Array[]> {
    const s = this.settings();
    if (!s.allowRemote && !isLoopback(s.baseUrl)) throw new Error("The embeddings endpoint is not on this computer; allow it first");
    const res = await this.fetchImpl(`${s.baseUrl.replace(/\/+$/, "")}/embeddings`, {
      method: "POST", redirect: "error", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      headers: { "Content-Type": "application/json", ...(s.apiKey ? { Authorization: `Bearer ${s.apiKey}` } : {}) },
      body: JSON.stringify({ model: s.model, input: input.map(t => t.slice(0, INPUT)) }),
    });
    if (!res.ok) throw new Error(`The embeddings endpoint answered ${res.status}`);
    const body = await res.json() as { data?: { index?: number; embedding?: number[] }[] };
    const data = [...body.data ?? []].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    if (data.length !== input.length || data.some(d => !Array.isArray(d.embedding) || !d.embedding.length)) throw new Error("The embeddings endpoint returned an unexpected answer");
    return data.map(({ embedding }) => {
      const v = Float32Array.from(embedding!);
      const norm = Math.hypot(...v) || 1;
      return v.map(x => x / norm);
    });
  }

  /** Embeds memories and conversation openings that changed. Whole histories would cost far more than they add. */
  async refresh(signal: AbortSignal, limit = 400): Promise<number> {
    if (!this.enabled || signal.aborted) return 0;
    const index = this.index(), { model } = this.settings();
    const due: { ref: string; text: string; digest: string }[] = [];
    const consider = (ref: string, text: string) => {
      const digest = hash(text), known = index.vector(ref);
      if (due.length < limit && (known?.model !== model || known.hash !== digest)) due.push({ ref, text, digest });
    };
    for (const m of index.memories()) consider(m.ref, `${m.title}\n${m.body}`.slice(0, INPUT));
    for (const c of [...index.all().values()].sort((a, b) => b.updated - a.updated)) {
      if (due.length >= limit) break;
      if (!c.docs || index.vector(`conv:${c.key}`)?.model === model) continue;
      const opening = index.docs(c, { limit: 3, roles: ["user"] }).map(d => d.text).join("\n");
      if (opening) consider(`conv:${c.key}`, `${c.title}\n${opening}`.slice(0, INPUT));
    }
    try {
      for (let i = 0; i < due.length && !signal.aborted; i += BATCH) {
        const batch = due.slice(i, i + BATCH);
        const values = await this.embed(batch.map(b => b.text), 60_000, signal);
        if (signal.aborted) break;
        index.tx(() => batch.forEach((b, n) => index.putVector(b.ref, model, b.digest, values[n])));
      }
      this.error = undefined;
    } catch (error) { if (!signal.aborted) this.error = (error as Error).message; }
    if (due.length) this.vectors = undefined;
    return due.length;
  }

  /** Nearest refs with their cosine similarity; empty when unavailable. */
  async nearest(query: string, limit: number): Promise<Map<string, number>> {
    if (!this.enabled) return new Map();
    try {
      const [q] = await this.embed([query], 4000);
      const index = this.index(), { model } = this.settings(), count = index.vectorCount();
      if (this.vectors?.model !== model || this.vectors.count !== count) this.vectors = { model, count, items: index.vectors(model) };
      const scored = this.vectors.items.filter(v => v.values.length === q.length).map(({ ref, values }) => {
        let dot = 0;
        for (let i = 0; i < q.length; i++) dot += q[i] * values[i];
        return [ref, dot] as [string, number];
      });
      this.error = undefined;
      return new Map(scored.sort((a, b) => b[1] - a[1]).slice(0, limit).filter(([, s]) => s > 0.35));
    } catch (error) { this.error = (error as Error).message; return new Map(); }
  }
}
