import type { ChannelsConfig } from "./config.js";
import { apiJson, boundedText, ChannelPoller, destination, type ChannelAdapter, type ChannelStatus, type InboundMessage, type OutboundMessage } from "./types.js";

export class TelegramAdapter implements ChannelAdapter {
  readonly kind = "telegram";
  private offset = 0;
  private poller = new ChannelPoller();

  constructor(private config: NonNullable<ChannelsConfig["telegram"]>, private fetchImpl = fetch) {}

  private async call(method: string, body: object, signal = this.poller.signal, timeout = 15_000) {
    const clock = AbortSignal.timeout(timeout);
    const result = await apiJson(this.fetchImpl, `https://api.telegram.org/bot${this.config.token}/${method}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }, signal ? AbortSignal.any([signal, clock]) : clock, "Telegram");
    if (result?.ok !== true) throw new Error("Telegram rejected the request");
    return result.result;
  }

  start(onMessage: (message: InboundMessage) => void | false): void {
    if (!this.config.allowedChatIds.length) return;
    this.poller.start(async signal => {
      const rows = await this.call("getUpdates", { offset: this.offset, timeout: 25, allowed_updates: ["message"] }, signal, 32_000);
      if (signal.aborted || !Array.isArray(rows)) return;
      for (const row of rows) {
        if (!Number.isSafeInteger(row?.update_id) || row.update_id < this.offset) continue;
        const m = row.message;
        if (m?.chat?.type === "private" && !m.from?.is_bot && Number.isSafeInteger(m.from?.id) &&
            this.config.allowedChatIds.includes(String(m.chat.id)) && typeof m.text === "string" && m.text.trim() &&
            Number.isSafeInteger(m.message_id)) {
          const accepted = onMessage({ kind: this.kind, chatId: String(m.chat.id), senderId: String(m.from.id), messageId: String(m.message_id), text: m.text });
          if (accepted === false) throw new Error("Telegram inbound queue is full");
        }
        this.offset = row.update_id + 1;
      }
    }, 100);
  }

  stop(): void { this.poller.stop(); }

  status(): ChannelStatus { return { kind: this.kind, state: this.poller.state, inbound: true, reactions: true }; }

  async send(msg: OutboundMessage): Promise<void> {
    destination(msg.chatId, this.config.allowedChatIds);
    if (msg.replyTo && !/^\d{1,15}$/.test(msg.replyTo)) throw new Error("Invalid Telegram message ID");
    await this.call("sendMessage", { chat_id: msg.chatId, text: boundedText(msg.text, 4096),
      ...(msg.replyTo && { reply_parameters: { message_id: Number(msg.replyTo) } }) });
  }

  async react(chatId: string, messageId: string, emoji: string): Promise<void> {
    destination(chatId, this.config.allowedChatIds);
    if (!/^\d{1,15}$/.test(messageId)) throw new Error("Invalid Telegram message ID");
    await this.call("setMessageReaction", { chat_id: chatId, message_id: Number(messageId), reaction: [{ type: "emoji", emoji }] });
  }
}
