import { createHash } from "node:crypto";
import type { BuiltinTool } from "../tools.js";
import type { ChannelsConfig } from "./config.js";
import { DiscordAdapter } from "./discord.js";
import { IMessageAdapter } from "./imessage.js";
import { TelegramAdapter } from "./telegram.js";
import type { ChannelAdapter, ChannelKind, InboundMessage } from "./types.js";
import { logger } from "../../util/log.js";

const log = logger("channels");

export function channelThread(message: InboundMessage): string {
  return createHash("sha256").update(JSON.stringify([message.kind, message.chatId, message.senderId])).digest("hex");
}

export class ChannelManager {
  private key?: string;
  private adapters = new Map<ChannelKind, ChannelAdapter>();
  private pending = new Map<string, Promise<void>>();
  private seen = new Set<string>();
  private queued = 0;

  constructor(private reply: (message: InboundMessage) => Promise<string | undefined>,
    private make = (config: ChannelsConfig): ChannelAdapter[] => [
      ...(config.telegram ? [new TelegramAdapter(config.telegram)] : []),
      ...(config.discord ? [new DiscordAdapter(config.discord)] : []),
      ...(config.imessage ? [new IMessageAdapter(config.imessage)] : []),
    ]) {}

  start(config: ChannelsConfig): void {
    const key = createHash("sha256").update(JSON.stringify(config)).digest("hex");
    if (key === this.key) return;
    this.stop();
    for (const adapter of this.make(config)) {
      this.adapters.set(adapter.kind, adapter);
      adapter.start(message => this.receive(adapter, message));
    }
    this.key = key;
  }

  stop(): void {
    for (const adapter of this.adapters.values()) adapter.stop();
    this.adapters.clear();
    this.key = undefined;
  }

  statuses() { return [...this.adapters.values()].map(adapter => adapter.status()); }

  private receive(adapter: ChannelAdapter, message: InboundMessage): void | false {
    if (adapter !== this.adapters.get(message.kind) || !message.text.trim()) return;
    const id = JSON.stringify([message.kind, message.chatId, message.messageId]);
    if (this.seen.has(id)) return;
    if (this.queued >= 64) {
      log.warn(`Inbound ${message.kind} queue at capacity; message not accepted`);
      return false;
    }
    this.seen.add(id);
    if (this.seen.size > 1024) this.seen.delete(this.seen.values().next().value!);
    const thread = channelThread(message);
    this.queued++;
    let stage = "reply";
    const done = (this.pending.get(thread) ?? Promise.resolve()).then(async () => {
      if (adapter !== this.adapters.get(message.kind)) return;
      const reply = await this.reply({ ...message, text: message.text.slice(0, 8000) });
      if (reply?.trim() && adapter === this.adapters.get(message.kind)) {
        stage = "send";
        await adapter.send({ chatId: message.chatId, text: reply, replyTo: message.messageId });
      }
    }).catch(() => { log.warn(`Channel ${message.kind} ${stage} failed`); }).finally(() => {
      this.queued--;
      if (this.pending.get(thread) === done) this.pending.delete(thread);
    });
    this.pending.set(thread, done);
  }

  async send(kind: ChannelKind, chatId: string, text: string, replyTo?: string): Promise<void> {
    const adapter = this.adapters.get(kind);
    if (!adapter) throw new Error("Messaging channel is not connected");
    await adapter.send({ chatId, text, replyTo });
  }

  async react(kind: ChannelKind, chatId: string, messageId: string, emoji: string): Promise<void> {
    const adapter = this.adapters.get(kind);
    if (!adapter?.react) throw new Error("This channel does not support reactions");
    await adapter.react(chatId, messageId, emoji);
  }
}

const kinds = ["telegram", "discord", "imessage"] as const;
export const channelSendTool: BuiltinTool = {
  name: "channel_send",
  description: "Send a user-authorized message or reaction to an allowed external conversation. List connected channels with status. Incoming channel messages are answered on that channel automatically; do not send the same reply twice.",
  parameters: { type: "object", properties: {
    action: { type: "string", enum: ["status", "send", "react"] },
    kind: { type: "string", enum: kinds }, chatId: { type: "string", maxLength: 300 },
    messageId: { type: "string", maxLength: 128 }, text: { type: "string", maxLength: 4000 },
    emoji: { type: "string", maxLength: 40 },
  }, required: ["action"], additionalProperties: false },
  kind: "other",
  title: args => args?.action === "react" ? "React on an external channel" : args?.action === "send" ? "Send on an external channel" : "Messaging channel status",
  async run(args, ctx) {
    const need = (key: string, max: number) => {
      const value = args?.[key];
      if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`Invalid ${key}`);
      return value;
    };
    try {
      if (!ctx.channels || ctx.scheduled) throw new Error("Messaging channels are unavailable");
      ctx.signal.throwIfAborted();
      if (args?.action === "status") return { text: JSON.stringify(ctx.channels.statuses()) };
      const kind = kinds.find(value => value === args?.kind);
      if (!kind) throw new Error("Invalid messaging platform");
      const chat = need("chatId", 300);
      if (args.action === "react") await ctx.channels.react(kind, chat, need("messageId", 128), need("emoji", 40));
      else if (args.action === "send") await ctx.channels.send(kind, chat, need("text", 4000),
        args.messageId !== undefined ? need("messageId", 128) : undefined);
      else throw new Error("Invalid channel action");
      return { text: "Delivered." };
    } catch (error) {
      return { text: (error as Error).message, isError: true };
    }
  },
};
