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
