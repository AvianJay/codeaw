import { randomUUID } from "node:crypto";
import spawn from "cross-spawn";
import type { ChannelsConfig } from "./config.js";
import { apiJson, boundedText, ChannelPoller, destination, type ChannelAdapter, type ChannelStatus, type InboundMessage, type OutboundMessage } from "./types.js";

const sendScript = `on run argv
  set recipient to item 1 of argv
  set messageText to item 2 of argv
  tell application "Messages"
    set messageAccount to first account whose service type = iMessage
    send messageText to participant recipient of messageAccount
  end tell
end run`;

type IMessageConfig = NonNullable<ChannelsConfig["imessage"]>;
const tapbacks = new Map([["❤️", "love"], ["👍", "like"], ["👎", "dislike"], ["😂", "laugh"], ["‼️", "emphasize"], ["❓", "question"]]);

export class IMessageAdapter implements ChannelAdapter {
  readonly kind = "imessage";
  private poller = new ChannelPoller();
  private control?: AbortController;
  private after = 0;
  private seen = new Set<string>();
  readonly react?: ChannelAdapter["react"];

  constructor(private config: IMessageConfig, private fetchImpl = fetch, private platform = process.platform, private execute = spawn.sync) {
    if (config.mode === "bluebubbles") this.react = async (chatId, messageId, emoji) => {
      destination(chatId, this.config.allowedChatIds);
      const reaction = tapbacks.get(emoji) ?? ([...tapbacks.values()].includes(emoji) ? emoji : undefined);
      if (!reaction || !/^[A-Za-z0-9:_-]{1,128}$/.test(messageId)) throw new Error("Unsupported iMessage reaction or message ID");
      await this.blue("message/react", { chatGuid: chatId, selectedMessageGuid: messageId, reaction });
    };
  }

  private async blue(route: string, body: object, signal = this.control?.signal) {
    if (this.config.mode !== "bluebubbles") throw new Error("BlueBubbles not configured");
    const url = new URL(this.config.baseUrl);
    url.pathname = url.pathname.replace(/\/$/, "") + "/api/v1/" + route;
    url.searchParams.set("password", this.config.password);
    const clock = AbortSignal.timeout(15_000);
    const result = await apiJson(this.fetchImpl, url.toString(), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }, signal ? AbortSignal.any([signal, clock]) : clock, "BlueBubbles");
    if (result?.status !== undefined && result.status !== 200) throw new Error("BlueBubbles rejected the request");
    return result?.data;
  }

  start(onMessage: (message: InboundMessage) => void | false): void {
    if (this.control || !this.config.allowedChatIds.length) return;
    this.control = new AbortController();
    if (this.config.mode !== "bluebubbles") return;
    this.after = Date.now() - 1000;
    this.poller.start(async signal => {
      const rows = await this.blue("message/query", { after: this.after - 1, limit: 100, sort: "ASC", with: ["chat", "handle"] }, signal);
      if (signal.aborted || !Array.isArray(rows)) return;
      let next = this.after;
      for (const row of rows) {
        if (!Number.isSafeInteger(row?.dateCreated) || row.dateCreated < this.after) continue;
        const chatId = row.chats?.find((chat: { guid?: string }) => typeof chat?.guid === "string" &&
          chat.guid.startsWith("iMessage;-;") && this.config.allowedChatIds.includes(chat.guid))?.guid;
        if (chatId && row.isFromMe === false && typeof row.guid === "string" && !this.seen.has(row.guid) &&
            typeof row.text === "string" && row.text.trim() && typeof row.handle?.address === "string") {
          if (onMessage({ kind: this.kind, chatId, senderId: row.handle.address, messageId: row.guid, text: row.text }) === false) break;
          this.seen.add(row.guid);
          if (this.seen.size > 512) this.seen.delete(this.seen.values().next().value!);
        }
        next = Math.max(next, row.dateCreated);
      }
      this.after = next;
    }, 2000);
  }

  stop(): void {
    this.control?.abort();
    this.control = undefined;
    this.poller.stop();
  }

  status(): ChannelStatus {
    const inbound = this.config.mode === "bluebubbles";
    return { kind: this.kind, state: inbound ? this.poller.state :
      this.platform !== "darwin" ? "unavailable" : this.control ? "ready" : "stopped",
    inbound, reactions: inbound };
  }

  async send(message: OutboundMessage): Promise<void> {
    destination(message.chatId, this.config.allowedChatIds);
    const text = boundedText(message.text, 4000);
    if (this.config.mode === "bluebubbles") {
      await this.blue("message/text", { chatGuid: message.chatId, message: text, tempGuid: randomUUID(), method: "apple-script" });
      return;
    }
    if (this.platform !== "darwin") throw new Error("Native Messages is only available on macOS; use BlueBubbles");
    if (text.includes("\0")) throw new Error("Message contains an unsupported control character");
    const result = this.execute("/usr/bin/osascript", ["-e", sendScript, "--", message.chatId, text], {
      shell: false, windowsHide: true, timeout: 10_000, stdio: "ignore",
    });
    if (result.error || result.status !== 0) throw new Error("Messages could not send; check macOS Automation permissions");
  }
}
