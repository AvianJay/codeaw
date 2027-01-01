import crypto from "node:crypto";

/** Changing how text becomes tokens needs a rebuilt index: its rows are deleted by their tokens. */
export const TOKENIZER_VERSION = 1;

const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/;
const RUNS = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]+|(?:(?![\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff])[\p{L}\p{N}\p{M}])+/gu;

/**
 * Splits text for FTS5. Chinese, Japanese and Korean have no spaces, so a run becomes its
 * overlapping pairs; identifiers also yield their camelCase parts. Tokens hold letters and
 * digits only, so FTS5's own tokenizer never splits them again.
 */
export function tokens(text: string, limit = 20_000): string[] {
  const out: string[] = [];
  for (const [run] of text.normalize("NFKC").matchAll(RUNS)) {
    if (out.length >= limit) break;
    if (CJK.test(run[0])) {
      const chars = [...run];
      if (chars.length === 1) out.push(run);
      else for (let i = 0; i < chars.length - 1; i++) out.push(chars[i] + chars[i + 1]);
      continue;
    }
    if (run.length > 64) continue;
    out.push(run.toLowerCase());
    const parts = run.match(/\p{Lu}+(?!\p{Ll})|\p{Lu}?\p{Ll}+|\p{N}+/gu);
    if (parts && parts.length > 1 && parts.length <= 8) for (const part of parts) if (part.length > 1) out.push(part.toLowerCase());
  }
  return out;
}

const STOP = new Set(("a an the is are was were be been do does did have has had i you he she it we they me my your our their this that these those " +
  "of in on at to for from with by and or not but if as so what which who how when where why can could will would should please " +
  "about into than then there here just any some all").split(" "));
const STOP_CJK = new Set("的 了 嗎 呢 吧 啊 是 在 我 你 他 她 它 們 這 那 個 有 和 與 及 或 就 都 也 還 要 會 能 可 以 請 幫 把 被 給 對 什 麼 怎 樣 哪 誰 吗 们 这 个 与 还 会 请 帮 给 对 么 样 谁".split(" "));
const STOP_PAIRS = new Set("我們 你們 他們 這個 那個 這些 那些 什麼 怎麼 怎樣 可以 是否 有沒 沒有 有没 没有 以及 或者 還是 就是 一個 幫我 請你 我们 你们 这个 那个 什么 怎么 帮我 请你 剛剛 刚刚 之前 上次 遇過 那次".split(" "));

/** The words of a question worth looking for. Keeps everything when nothing would be left. */
export function queryTerms(query: string, limit = 32): string[] {
  const all = [...new Set(tokens(query.slice(0, 2000)))];
  const useful = all.filter(t => CJK.test(t[0])
    ? !STOP_PAIRS.has(t) && !(t.length > 1 && [...t].every(c => STOP_CJK.has(c))) && !(t.length === 1 && STOP_CJK.has(t))
    : !STOP.has(t) && t.length > 1);
  return (useful.length ? useful : all).slice(0, limit);
}

/** An FTS5 expression for one term; a single CJK character matches the pairs it starts. */
export function matchTerm(term: string): string {
  const quoted = `"${term.replace(/"/g, "")}"`;
  return term.length === 1 && CJK.test(term) ? `${quoted}*` : quoted;
}

/** Rough and deliberately high: CJK characters cost about one token, other text one per four characters. */
export function estimateTokens(text: string): number {
  let cjk = 0;
  for (const ch of text) if (CJK.test(ch)) cjk++;
  return Math.ceil(cjk + (text.length - cjk) / 3.6);
}

/** Cuts text to a token budget without splitting a surrogate pair. */
export function clip(text: string, budget: number): { text: string; truncated: boolean } {
  if (text.length <= budget) return { text, truncated: false }; // One token covers at least one character.
  let used = 0, end = 0;
  for (const ch of text) {
    used += CJK.test(ch) ? 1 : 1 / 3.6;
    if (used > budget) break;
    end += ch.length;
  }
  return end >= text.length ? { text, truncated: false } : { text: text.slice(0, end).trimEnd() + "…", truncated: true };
}

/** The part of a text around the words that matched. */
export function snippet(text: string, terms: string[], width = 240): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= width) return flat;
  const lower = flat.toLowerCase();
  const at: number[] = [];
  for (const term of terms) {
    let i = lower.indexOf(term);
    for (let n = 0; i >= 0 && n < 5; n++) { at.push(i); i = lower.indexOf(term, i + term.length); }
  }
  at.sort((a, b) => a - b);
  // The window that covers the most hits, not merely the first one.
  let start = 0, best = 0;
  for (let i = 0; i < at.length; i++) {
    let n = 0;
    while (i + n < at.length && at[i + n] < at[i] + width - 60) n++;
    if (n > best) { best = n; start = Math.max(0, at[i] - 40); }
  }
  if (start > 0 && /[\udc00-\udfff]/.test(flat[start])) start--;
  let end = Math.min(flat.length, start + width);
  if (/[\ud800-\udbff]/.test(flat[end - 1])) end--;
  return (start > 0 ? "…" : "") + flat.slice(start, end).trim() + (end < flat.length ? "…" : "");
}

export function hash(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

/** Same text up to case, punctuation and spacing. */
export function contentHash(text: string): string {
  return hash(text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim());
}

export function similarity(a: string, b: string): number {
  const left = new Set(tokens(a, 2000)), right = new Set(tokens(b, 2000));
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const t of left) if (right.has(t)) shared++;
  return shared / (left.size + right.size - shared);
}

// These run over whole messages of any length and origin, so every repetition that can fail has a bound.
const SECRETS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted private key]"],
  [/\b(?:sk|pk|rk)-(?:[A-Za-z]+-)*[A-Za-z0-9_-]{20,}/g, "[redacted key]"],
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g, "[redacted key]"],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|glpat-[A-Za-z0-9_-]{18,})/g, "[redacted token]"],
  [/\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g, "[redacted token]"],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[redacted key]"],
  [/\bAIza[A-Za-z0-9_-]{35}/g, "[redacted key]"],
  [/\bnpm_[A-Za-z0-9]{36}\b/g, "[redacted token]"],
  [/\bhf_[A-Za-z0-9]{30,}\b/g, "[redacted token]"],
  [/\b[MNO][A-Za-z0-9_-]{23,27}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}/g, "[redacted token]"],
  [/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[redacted token]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{20,}/gi, "$1 [redacted]"],
  [/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/@]{0,256}:)[^\s@/]{3,512}@/gi, "$1[redacted]@"],
  // name = value, where the name says it is a secret and the value looks like one
  [/((?:api[_-]?key|secret|token|passw(?:or)?d|passwd|pwd|credential|private[_-]?key|密碼|密码)["']?\s*(?:[:=：]|=>)\s*["']?)(?!\[redacted|\$|<|\{|process\.|os\.|env\.|null|undefined|true|false|string)([^\s"',;`)}\]]{8,})/gi, "$1[redacted]"],
];

/** Removes credentials before text reaches the index, a memory or another agent. */
export function redact(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRETS) out = out.replace(pattern, replacement);
  return out;
}

/** Redacts every string inside a value. Text that is already JSON would lose quotes or backslashes and stop being JSON. */
export function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map(redactDeep) as T;
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)])) as T;
}

export const RECALL_TAG = "codeaw-memory";
/** Harness text that agents store inside user messages: system reminders, environment notes, hook output. */
const HARNESS = "system-reminder|environment_context|user_instructions|permissions instructions|collaboration_mode|skills_instructions|apps_instructions|plugins_instructions|recommended_plugins|INSTRUCTIONS|local-command-caveat|local-command-stdout|command-message|command-name|command-args|ide_opened_file|ide_selection|turn_aborted|ADDITIONAL_METADATA|EPHEMERAL_MESSAGE|user_information|codeaw-subagents".split("|");

/** Removes `<tag …>…</tag>` in one walk through the text; an unclosed tag stays, and is not searched for again. */
function without(text: string, tags: string[]): string {
  const open = new RegExp(`<(${tags.join("|")})(?![\\w-])[^<>]{0,2000}>`, "g"), unclosed = new Set<string>();
  let out = "", from = 0;
  for (let m = open.exec(text); m; m = open.exec(text)) {
    if (unclosed.has(m[1])) continue;
    const close = `</${m[1]}>`, end = text.indexOf(close, open.lastIndex);
    if (end < 0) { unclosed.add(m[1]); continue; }
    out += text.slice(from, m.index);
    from = open.lastIndex = end + close.length;
  }
  return from ? out + text.slice(from) : text;
}

export function stripInjected(text: string): string { return without(text, [RECALL_TAG]); }

/** What a person or an agent said, without injected context and credentials. */
export function visibleText(text: string): string {
  return redact(without(stripInjected(text), HARNESS).replace(/<\/?USER_REQUEST>/g, "")).trim();
}

/** Quoted memory must not be able to close its container or pose as harness markup. */
export function quoteUntrusted(text: string): string {
  return text.replace(/<(\/?)(codeaw-memory|system-reminder|system|developer|user_instructions|environment_context)\b/gi, "‹$1$2")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "");
}
