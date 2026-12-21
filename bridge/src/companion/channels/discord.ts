import WebSocket from "ws";
import type { ChannelsConfig } from "./config.js";
import { apiJson, boundedText, destination, type ChannelAdapter, type ChannelStatus, type InboundMessage, type OutboundMessage } from "./types.js";

const gateway = "wss://gateway.discord.gg/?v=10&encoding=json";
const snowflake = /^\d{1,20}$/;

export class DiscordAdapter implements ChannelAdapter {
  readonly kind = "discord";
  private socket?: WebSocket;
  private connection?: AbortController;
  private retry?: NodeJS.Timeout;
  private heartbeat?: NodeJS.Timeout;
  private sequence?: number;
  private sessionId?: string;
  private backoff = 1000;
  private state: ChannelStatus["state"] = "stopped";

  constructor(private config: NonNullable<ChannelsConfig["discord"]>, private fetchImpl = fetch,
    private connect = (url: string) => new WebSocket(url, { handshakeTimeout: 10_000, maxPayload: 1024 * 1024 })) {}

  start(onMessage: (message: InboundMessage) => void): void {
    if (this.connection || !this.config.allowedChannelIds.length) return;
    const connection = this.connection = new AbortController();
    if (!this.config.allowedUserIds.length) { this.state = "ready"; return; }
    const open = () => {
      if (connection.signal.aborted) return;
      this.state = "connecting";
      const socket = this.socket = this.connect(gateway);
      let acknowledged = true;
      let hello = false;
      const startup = setTimeout(() => { if (!hello) socket.terminate(); }, 15_000).unref();
      const send = (op: number, d: unknown) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ op, d }));
      };
      const pulse = () => {
        if (!acknowledged) return socket.terminate();
        acknowledged = false;
        send(1, this.sequence ?? null);
      };
      socket.on("error", () => { /* close controls reconnect */ });
      socket.on("close", code => {
        clearTimeout(startup);
        if (this.socket !== socket) return;
        clearInterval(this.heartbeat);
        this.socket = undefined;
        if (connection.signal.aborted) return;
        if ([4004, 4010, 4011, 4012, 4013, 4014].includes(code)) { this.state = "unavailable"; return; }
        if (code === 4007 || code === 4009) { this.sequence = undefined; this.sessionId = undefined; }
        this.state = "retrying";
        this.retry = setTimeout(open, this.backoff).unref();
        this.backoff = Math.min(this.backoff * 2, 30_000);
      });
      socket.on("message", raw => {
        if (connection.signal.aborted || this.socket !== socket) return;
        let event: any;
        try { event = JSON.parse(raw.toString()); } catch { return; }
        if (Number.isSafeInteger(event?.s)) this.sequence = event.s;
        switch (event?.op) {
          case 10: {
            const interval = event.d?.heartbeat_interval;
            if (hello || !Number.isFinite(interval) || interval < 1000 || interval > 120_000) return;
            hello = true;
            clearTimeout(startup);
            this.heartbeat = setInterval(pulse, interval).unref();
            if (this.sessionId && this.sequence !== undefined) send(6, { token: this.config.token, session_id: this.sessionId, seq: this.sequence });
            else send(2, { token: this.config.token, intents: 512 | 4096 | 32768,
              properties: { os: process.platform, browser: "codeaw", device: "codeaw" } });
            break;
          }
          case 11: acknowledged = true; break;
          case 1: send(1, this.sequence ?? null); break;
          case 7: socket.terminate(); break;
          case 9:
            if (event.d !== true) { this.sequence = undefined; this.sessionId = undefined; }
            socket.terminate();
            break;
          case 0:
            if (event.t === "READY" || event.t === "RESUMED") {
              if (typeof event.d?.session_id === "string") this.sessionId = event.d.session_id;
              this.state = "ready";
              this.backoff = 1000;
            } else if (event.t === "MESSAGE_CREATE" && this.state === "ready") this.receive(event.d, onMessage);
        }
      });
    };
    open();
  }

  private receive(data: any, onMessage: (message: InboundMessage) => void): void {
    if (!data || data.webhook_id || !data.author || data.author.bot || typeof data.id !== "string" || !snowflake.test(data.id) ||
      !this.config.allowedChannelIds.includes(data.channel_id) || !this.config.allowedUserIds.includes(data.author.id) ||
      typeof data.content !== "string" || !data.content.trim()) return;
    onMessage({ kind: this.kind, chatId: data.channel_id, senderId: data.author.id, messageId: data.id, text: data.content });
  }

  stop(): void {
    this.connection?.abort();
    this.connection = undefined;
    clearTimeout(this.retry);
    clearInterval(this.heartbeat);
    this.socket?.terminate();
    this.socket = undefined;
    this.sequence = undefined;
    this.sessionId = undefined;
    this.state = "stopped";
  }

  status(): ChannelStatus { return { kind: this.kind, state: this.state, inbound: !!this.config.allowedUserIds.length, reactions: true }; }

  private async rest(route: string, method: string, body?: unknown): Promise<void> {
    const clock = AbortSignal.timeout(15_000);
    await apiJson(this.fetchImpl, `https://discord.com/api/v10${route}`, {
      method, headers: { authorization: `Bot ${this.config.token}`, "content-type": "application/json" },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    }, this.connection ? AbortSignal.any([this.connection.signal, clock]) : clock, "Discord");
  }

  async send(msg: OutboundMessage): Promise<void> {
    destination(msg.chatId, this.config.allowedChannelIds);
    if (msg.replyTo && !snowflake.test(msg.replyTo)) throw new Error("Invalid Discord message ID");
    await this.rest(`/channels/${msg.chatId}/messages`, "POST", { content: boundedText(msg.text, 2000),
      allowed_mentions: { parse: [], replied_user: false },
      ...(msg.replyTo && { message_reference: { message_id: msg.replyTo, fail_if_not_exists: false } }) });
  }

  async react(chatId: string, messageId: string, emoji: string): Promise<void> {
    destination(chatId, this.config.allowedChannelIds);
    if (!snowflake.test(messageId)) throw new Error("Invalid Discord message ID");
    await this.rest(`/channels/${chatId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`, "PUT");
  }
}
