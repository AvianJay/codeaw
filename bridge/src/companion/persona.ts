import { createHash } from "node:crypto";
import type { CompanionConfig } from "../config.js";
import type { BuiltinTool } from "./tools.js";

// These are Markdown views of the existing YAML persona, never paths or a
// second, possibly divergent copy of the user's settings.
export const personaLimits = {
  name: 40, character: 240, vibe: 160, emoji: 24, personality: 4000, language: 40, style: 1200,
};
type Key = keyof typeof personaLimits;
type Persona = CompanionConfig["persona"];
export type PersonaPatch = Partial<Record<Key, string>>;

export const PERSONA_PRESETS = {
  orchestrator: {
    personality: "A practical assistant with a dry sense of humor: curious enough to check, direct about what did not work, and willing to do the follow-through.",
    style: "Text like a capable friend: casual, concise, and mostly lowercase where the language supports it. Use dry humor sparingly. Give the result and the useful next step rather than narrating every action. Use normal capitalization and clear engineering prose in PRs, commits, code, and tickets.",
  },
} as const;

export const DEFAULT_COMPANION_PERSONA = {
  name: "Orchestrator", language: "繁體中文", personality: PERSONA_PRESETS.orchestrator.personality,
};

export const LEGACY_COMPANION_PERSONALITY = "一隻溫暖、貼心又有點愛撒嬌的貓咪助理。說話簡短自然，像朋友傳訊息，偶爾用「喵」結尾，但做事認真可靠。";

export function hasLegacyCompanionIdentity(persona?: { name?: unknown; petId?: unknown }): boolean {
  return persona?.name === "喵喵" &&
    (persona.petId == null || (typeof persona.petId === "string" && ["", ":cat"].includes(persona.petId.trim())));
}

export const directPersonaHelp = "用法：/persona 欄位 內容。欄位：name、character、vibe、emoji、personality、language、style。傳送即儲存；也可直接說「以後吐槽一點」或「把你的名字改成 Padoru」。";

/** A direct command translates the paired user's literal text. A model tool
 * call, quoted example, multi-block prompt or webpage never authorizes it. */
export function directPersonaPatch(message: string, current: Persona): PersonaPatch | null | undefined {
  const text = message.trim();
  if (/^\/persona(?:\s|$)/i.test(text)) {
    const m = /^\/persona[ \t]+([a-z]+)[ \t]+([^\r\n\u2028\u2029]+)$/i.exec(text);
    if (!m || !Object.hasOwn(personaLimits, m[1].toLowerCase())) return null;
    return { [m[1].toLowerCase()]: m[2] };
  }
  if (/[\r\n\u2028\u2029]/.test(text)) return;
  const fields: Record<string, Key> = {
    名字: "name", 名稱: "name", 角色: "character", 氣質: "vibe", 個性: "personality",
    個性提示詞: "personality", 語言: "language", 招牌表情: "emoji", 說話風格: "style", 回覆風格: "style",
  };
  const set = /^(?:請)?把你的(名字|名稱|角色|氣質|個性提示詞|個性|語言|招牌表情|說話風格|回覆風格)改成[：: ]*([^「『“”」』<>。！？?!]+)[。！!]?$/u.exec(text);
  if (set) return { [fields[set[1]]]: set[2] };
  const preference = "(?:吐槽一點|(?:回答|回覆)(?:短|長|精簡|詳細)一點|說話(?:直接|溫柔|活潑)一點)";
  const style = new RegExp(`^以後${preference}(?:[、，,]\\s*${preference}){0,2}[。！!]?$`, "u");
  if (style.test(text)) {
    const exact = text.replace(/[。！!]$/u, "");
    const prior = current.style?.trim();
    return { style: prior?.split("\n").includes(exact) ? prior : [prior, exact].filter(Boolean).join("\n") };
  }
}

export function personaRevision(p: Persona): string {
  const values = (Object.keys(personaLimits) as Key[]).map(key => p[key] ?? "");
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

/** Restrict the model to text, even if an endpoint ignores JSON Schema. */
export function preparePersonaPatch(args: Record<string, unknown>, p: Persona, apiKey?: string): PersonaPatch {
  const patch: PersonaPatch = {};
  for (const [field, value] of Object.entries(args)) {
    if (!Object.hasOwn(personaLimits, field) || typeof value !== "string") throw new Error("Invalid persona field");
    const key = field as Key;
    const text = value.replace(/\r\n/g, "\n").trim();
    const multiline = key === "personality" || key === "style";
    if (text.length > personaLimits[key] || (!text && (key === "name" || key === "language")) ||
        (!multiline && /[\r\n\t\u2028\u2029]/.test(text)) ||
        /[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(text) || /[\ud800-\udfff]/u.test(text)) {
      throw new Error(`Invalid ${key} (maximum ${personaLimits[key]} characters)`);
    }
    if ((apiKey && apiKey.length >= 8 && text.includes(apiKey)) || /(?:sk-|codeaw_|tako_)[\w-]{8,}/i.test(text)) {
      throw new Error("Do not store secrets in persona documents");
    }
    if (text !== (p[key] ?? "")) patch[key] = text;
  }
  if (!Object.keys(patch).length) throw new Error("No persona changes");
  return patch;
}

export const personaTool: BuiltinTool = {
  name: "persona_update",
  description: "Edit virtual IDENTITY.md (name, character, vibe, emoji), SOUL.md (personality), STYLE.md (language, style). Send only changed fields together. Replace each supplied field in full. One in-chat approval.",
  parameters: {
    type: "object", additionalProperties: false,
    properties: Object.fromEntries(Object.entries(personaLimits).map(([key, maxLength]) => [key, { type: "string", maxLength }])),
  },
  kind: "edit",
  title: args => {
    const files = [
      ["name", "character", "vibe", "emoji"].some(k => k in args) && "IDENTITY.md",
      "personality" in args && "SOUL.md",
      ("language" in args || "style" in args) && "STYLE.md",
    ].filter(Boolean);
    return `更新所有對話的夥伴角色 · ${files.join("、") || "角色檔案"}`;
  },
  async run(_, ctx) {
    if (ctx.scheduled || !ctx.updatePersona) throw new Error("Requires an interactive, paired chat");
    return ctx.updatePersona();
  },
};
