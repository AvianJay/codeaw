import { setTimeout as pause } from "node:timers/promises";

export type ChannelKind = "telegram" | "discord" | "imessage";

export interface InboundMessage {
  kind: ChannelKind;
  chatId: string;
  messageId: string;
  senderId: string;
  text: string;
}

export interface OutboundMessage {
  chatId: string;
  text: string;
  replyTo?: string;
}

export interface ChannelStatus {
  kind: ChannelKind;
  state: "stopped" | "connecting" | "ready" | "retrying" | "unavailable";
  inbound: boolean;
  reactions: boolean;
}

export interface ChannelAdapter {
  readonly kind: ChannelKind;
  start(onMessage: (message: InboundMessage) => void | false): void;
  stop(): void;
  send(message: OutboundMessage): Promise<void>;
  react?(chatId: string, messageId: string, emoji: string): Promise<void>;
  status(): ChannelStatus;
}

export function destination(value: string, allowed: readonly string[]): void {
  if (!allowed.includes(value)) throw new Error("That conversation is not allowed for this channel");
}

export function boundedText(value: string, limit: number): string {
  if (!value.trim()) throw new Error("Message text is required");
  if (value.length <= limit) return value;
  return value.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, "") + "…";
}

export async function apiJson(fetchImpl: typeof fetch, url: string, init: RequestInit, signal: AbortSignal, label: string): Promise<any> {
  const res = await fetchImpl(url, { ...init, redirect: "error", signal }).catch(() => { throw new Error(`${label} request failed`); });
  if (!res.ok) throw new Error(`${label} HTTP ${res.status}`);
  if (res.status === 204) return;
  try { return await res.json(); }
  catch { throw new Error(`${label} returned invalid JSON`); }
}

export class ChannelPoller {
  state: ChannelStatus["state"] = "stopped";
  private controller?: AbortController;
  get signal(): AbortSignal | undefined { return this.controller?.signal; }

  start(poll: (signal: AbortSignal) => Promise<void>, interval: number): void {
    if (this.controller) return;
    const controller = this.controller = new AbortController();
    const { signal } = controller;
    this.state = "connecting";
    void (async () => {
      let backoff = 1000;
      while (!signal.aborted) {
        try {
          await poll(signal);
          if (signal.aborted) return;
          this.state = "ready";
          backoff = 1000;
          await pause(interval, undefined, { signal, ref: false });
        } catch {
          if (signal.aborted) return;
          this.state = "retrying";
          await pause(backoff, undefined, { signal, ref: false }).catch(() => undefined);
          backoff = Math.min(backoff * 2, 30_000);
        }
      }
    })();
  }

  stop(): void {
    this.controller?.abort();
    this.controller = undefined;
    this.state = "stopped";
  }
}
