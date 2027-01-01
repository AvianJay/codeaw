import type { ClientHandle, BridgeSession } from "./manager.js";
import type { HistoryOptions } from "./history.js";

/** A device leaving a chat only withdraws that device's live request. */
export class ClientRegistry {
  constructor(private readonly onDetach?: (s: BridgeSession, c: ClientHandle) => void) {}

  readonly attachedTo = new Map<ClientHandle, Set<BridgeSession>>();
  readonly history = new Map<ClientHandle, Map<string, HistoryOptions>>();
  get size() { return this.attachedTo.size; }
  [Symbol.iterator]() { return this.attachedTo.keys(); }

  add(c: ClientHandle) { this.attachedTo.set(c, new Set()); }

  remove(c: ClientHandle) {
    for (const s of this.attachedTo.get(c) ?? []) this.detach(c, s);
    this.attachedTo.delete(c);
    this.history.delete(c);
  }

  detach(c: ClientHandle, s: BridgeSession) {
    this.onDetach?.(s, c);
    s.subscribers.delete(c);
    this.attachedTo.get(c)?.delete(s);
    this.history.get(c)?.delete(s.id);
    for (const pr of s.pending.values()) {
      pr.dispatched.get(c.id)?.abort();
      pr.dispatched.delete(c.id);
    }
    s.lastActivity = Date.now();
  }

  setClientState(c: ClientHandle, params: { foreground?: unknown; activeSessionId?: unknown; notices?: unknown; inbox?: unknown; memory?: unknown }): void {
    if (typeof params.foreground === "boolean") c.foreground = params.foreground;
    c.activeSessionId = typeof params.activeSessionId === "string" ? params.activeSessionId : undefined;
    c.notices = params.notices === true;
    c.inbox = params.inbox === true;
    c.memory = params.memory === true;
  }
}
