import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { checkPrivate, protect } from "../../util/private-file.js";
import { credentialDirectory } from "../providers.js";
import { ChannelsSchema, type ChannelsConfig } from "./config.js";

export interface ChannelPublicSummary {
  telegram: { configured: boolean; allowedChatIds: string[]; accessMode: "chat" | "assistant" };
  discord: { configured: boolean; allowedChannelIds: string[]; allowedUserIds: string[]; accessMode: "chat" | "assistant" };
  imessage: { configured: boolean; mode?: "bluebubbles" | "macos"; baseUrl?: string; allowedChatIds: string[]; accessMode: "chat" | "assistant" };
}

/**
 * Encrypted local store for Telegram / Discord / iMessage credentials configured from the App.
 * Tokens never get written to YAML and never return to the App.
 */
export class ChannelCredentialStore {
  private readonly dir: string;
  private readonly file: string;

  constructor(home: string) {
    this.dir = credentialDirectory(home);
    this.file = path.join(this.dir, "channels.enc");
  }

  read(): ChannelsConfig {
    if (!fs.existsSync(this.file)) return {};
    try {
      checkPrivate(this.dir, true, "Companion");
      checkPrivate(this.file, false, "Companion");
      const raw = protect(fs.readFileSync(this.file, "utf8"), true);
      return ChannelsSchema.parse(JSON.parse(raw));
    } catch {
      return {};
    }
  }

  /** Effective channels: App-configured encrypted channels override YAML defaults per platform. */
  effective(yamlChannels: ChannelsConfig): ChannelsConfig {
    const stored = this.read();
    return {
      ...(yamlChannels.telegram || stored.telegram ? { telegram: stored.telegram ?? yamlChannels.telegram } : {}),
      ...(yamlChannels.discord || stored.discord ? { discord: stored.discord ?? yamlChannels.discord } : {}),
      ...(yamlChannels.imessage || stored.imessage ? { imessage: stored.imessage ?? yamlChannels.imessage } : {}),
    };
  }

  summary(yamlChannels: ChannelsConfig): ChannelPublicSummary {
    const eff = this.effective(yamlChannels);
    return {
      telegram: {
        configured: !!eff.telegram,
        allowedChatIds: eff.telegram?.allowedChatIds ?? [],
        accessMode: eff.telegram?.accessMode ?? "chat",
      },
      discord: {
        configured: !!eff.discord,
        allowedChannelIds: eff.discord?.allowedChannelIds ?? [],
        allowedUserIds: eff.discord?.allowedUserIds ?? [],
        accessMode: eff.discord?.accessMode ?? "chat",
      },
      imessage: {
        configured: !!eff.imessage,
        mode: eff.imessage?.mode,
        baseUrl: eff.imessage?.mode === "bluebubbles" ? eff.imessage.baseUrl : undefined,
        allowedChatIds: eff.imessage?.allowedChatIds ?? [],
        accessMode: eff.imessage?.accessMode ?? "chat",
      },
    };
  }

  update(yamlChannels: ChannelsConfig, kind: "telegram" | "discord" | "imessage", patch: Record<string, unknown> | null): ChannelsConfig {
    const stored = this.read();
    const current = this.effective(yamlChannels);
    const next: Record<string, unknown> = { ...stored };

    if (patch === null) {
      delete next[kind];
    } else if (kind === "telegram") {
      const token = typeof patch.token === "string" && patch.token.trim() ? patch.token.trim() : current.telegram?.token;
      if (!token) throw new Error("請輸入 Telegram Bot Token");
      next.telegram = {
        token,
        allowedChatIds: Array.isArray(patch.allowedChatIds) ? patch.allowedChatIds : current.telegram?.allowedChatIds ?? [],
        accessMode: patch.accessMode ?? current.telegram?.accessMode ?? "chat",
      };
    } else if (kind === "discord") {
      const token = typeof patch.token === "string" && patch.token.trim() ? patch.token.trim() : current.discord?.token;
      if (!token) throw new Error("請輸入 Discord Bot Token");
      next.discord = {
        token,
        allowedChannelIds: Array.isArray(patch.allowedChannelIds) ? patch.allowedChannelIds : current.discord?.allowedChannelIds ?? [],
        allowedUserIds: Array.isArray(patch.allowedUserIds) ? patch.allowedUserIds : current.discord?.allowedUserIds ?? [],
        accessMode: patch.accessMode ?? current.discord?.accessMode ?? "chat",
      };
    } else if (kind === "imessage") {
      const mode = patch.mode === "macos" ? "macos" : "bluebubbles";
      const allowedChatIds = Array.isArray(patch.allowedChatIds) ? patch.allowedChatIds : current.imessage?.allowedChatIds ?? [];
      const accessMode = patch.accessMode ?? current.imessage?.accessMode ?? "chat";
      if (mode === "macos") {
        next.imessage = { mode: "macos", allowedChatIds, accessMode };
      } else {
        const prevBb = current.imessage?.mode === "bluebubbles" ? current.imessage : undefined;
        const baseUrl = typeof patch.baseUrl === "string" && patch.baseUrl.trim() ? patch.baseUrl.trim() : prevBb?.baseUrl;
        const password = typeof patch.password === "string" && patch.password.trim() ? patch.password.trim() : prevBb?.password;
        if (!baseUrl || !password) throw new Error("BlueBubbles 需要填寫伺服器網址與密碼");
        next.imessage = { mode: "bluebubbles", baseUrl, password, allowedChatIds, accessMode };
      }
    }

    const validated = ChannelsSchema.parse(next);
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    checkPrivate(this.dir, true, "Companion");
    const tmp = path.join(this.dir, randomUUID());
    fs.writeFileSync(tmp, protect(JSON.stringify(validated), false), { flag: "wx", mode: 0o600, flush: true });
    try { fs.renameSync(tmp, this.file); }
    finally { fs.rmSync(tmp, { force: true }); }
    return this.effective(yamlChannels);
  }
}
