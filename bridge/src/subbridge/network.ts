import os from "node:os";
import { z } from "zod";
import type { Device, DeviceStore } from "../server/auth.js";
import { VERSION } from "../version.js";
import { ToolError } from "../mcp/tools.js";
import { MemoryError } from "../memory/store.js";
import { PeerRejected } from "../mcp/peers.js";
import type { TerminalTarget } from "../mcp/terminal.js";
import { termux } from "../util/termux.js";
import { Identity, type Link } from "./identity.js";
import { receive, send } from "./transport.js";

const deviceId = z.string().regex(/^d_[0-9a-f]{10}$/);
const health = z.object({
  versions: z.array(z.int()).max(16), version: z.string().max(64),
  agents: z.array(z.object({ id: z.string().max(128), name: z.string().max(256) })).max(512),
  activeSessions: z.int().nonnegative(), cpuPercent: z.number().min(0).max(100),
  ramTotalBytes: z.int().nonnegative(), ramUsedBytes: z.int().nonnegative(),
  capabilities: z.array(z.string().max(128)).max(32),
  terminalGrantId: z.uuid().optional(),
  // The issuer is authoritative for its local pairings only. No token hashes,
  // last-seen information or devices issued by other nodes in heartbeats.
  members: z.array(deviceId).max(4096).optional(),
  revoked: z.array(deviceId).max(4096).optional(),
});
type Status = Omit<z.infer<typeof health>, "members" | "revoked" | "terminalGrantId">;
const request = z.discriminatedUnion("op", [
  z.object({ op: z.literal("hello"), status: health }),
  z.object({ op: z.literal("grant"), version: z.literal(1), deviceId, name: z.string().min(1).max(60),
    tokenHash: z.string().regex(/^[0-9a-f]{64}$/) }),
  z.object({ op: z.literal("delegate"), version: z.literal(1), payload: z.unknown() }),
  z.strictObject({ op: z.literal("agentTerminal"), version: z.literal(1), grantId: z.uuid(), payload: z.unknown() }),
  z.object({ op: z.literal("memory"), version: z.literal(1), payload: z.unknown() }),
  z.object({ op: z.literal("unlink"), version: z.literal(1) }),
]);
const result = z.object({ error: z.string().optional(), rejected: z.boolean().optional(), value: z.unknown().optional() });

function cpu() {
  let idle = 0, total = 0;
  for (const { times } of os.cpus()) {
    idle += times.idle;
    total += times.user + times.sys + times.nice + times.irq + times.idle;
  }
  return { idle, total };
}

interface Runtime {
  describe(): { agents: { id: string; name: string }[]; activeSessions: number; delegate: boolean };
  delegate(id: string, payload: unknown): Promise<unknown>;
  terminal?(peerId: string, generation: string, grantId: string, payload: unknown): Promise<unknown>;
  endTerminals?(peerId: string): void;
  revoked?(id: string): void;
  memory?: {
    /** Whether the user lets this peer ask anything of the memories here. */
    serves(id: string): boolean;
    answer(id: string, payload: unknown): Promise<unknown>;
    unlinked(id: string): void;
  };
}

/** Every node owns its listener, pairing state, jobs and PTYs. No tunnel or
 * proxy: dialing a peer is necessary only for management and cross-node calls. */
export class Subbridges extends Identity {
  private timer?: NodeJS.Timeout;
  private readonly stopSignal = new AbortController();
  private readonly status = new Map<string, { online: boolean; last?: Status; generation?: string; terminalGrantId?: string }>();
  private readonly checking = new Map<string, Promise<void>>();
  private previousCpu?: ReturnType<typeof cpu>;
  private usage = 0;

  constructor(home: string, private readonly store: DeviceStore, private readonly runtime: Runtime) {
    super(home, store);
  }

  start() {
    const tick = () => { void this.refresh().catch(() => { /* retry after a concurrent CLI update */ }); };
    this.timer = setInterval(tick, 15_000);
    this.timer.unref();
    tick();
  }

  stop() {
    clearInterval(this.timer);
    this.stopSignal.abort();
  }

  private snapshot(peer: Link): z.infer<typeof health> {
    const now = cpu();
    const prev = this.previousCpu;
    if (prev && now.total > prev.total) {
      this.usage = Math.max(0, Math.min(100, Math.round(100 * (1 - (now.idle - prev.idle) / (now.total - prev.total)))));
    }
    this.previousCpu = now;
    const { agents, activeSessions, delegate } = this.runtime.describe();
    const devices = peer.scopes.includes("devices");
    const terminalGrantId = delegate && this.runtime.terminal ? this.terminalGrant(peer) : undefined;
    return {
      versions: [1], version: VERSION, agents: agents.map(({ id, name }) => ({ id, name })), activeSessions,
      cpuPercent: this.usage, ramTotalBytes: os.totalmem(), ramUsedBytes: os.totalmem() - os.freemem(),
      capabilities: ["acp", ...(termux ? [] : ["terminal"]), "files", "git", ...(devices ? ["devices"] : []),
        ...(delegate && peer.scopes.includes("delegate") ? ["delegate", "delegatePolicy", "conversationQueue", "conversationMessages"] : []),
        ...(terminalGrantId ? ["agentTerminal"] : []), ...(this.runtime.memory?.serves(peer.bridgeId) ? ["memory"] : [])],
      terminalGrantId,
      members: devices ? this.store.list().filter(d => !d.issuer).map(d => d.id) : undefined,
      revoked: devices ? this.store.revokedPairings() : undefined,
    };
  }

  private accept(peer: Link, status: z.infer<typeof health>) {
    const { members, revoked, terminalGrantId, ...last } = status;
    if (!last.versions.includes(1)) throw new Error("Incompatible Bridge protocol");
    const current = this.find(peer.bridgeId);
    if (!current || current.publicKey !== peer.publicKey || current.generation !== peer.generation) throw new Error("Not linked");
    if (current.scopes.includes("devices")) this.store.withdraw(this.bridgeId, peer.bridgeId, revoked ?? []);
    this.status.set(peer.bridgeId, { online: true, last, generation: peer.generation, terminalGrantId });
    this.store.reconcile(peer.bridgeId, current.scopes.includes("devices") ? members ?? [] : []);
  }

  private async check(peer: Link) {
    try {
      const reply = await send(this, peer, { op: "hello", status: this.snapshot(peer) }, 5000, this.stopSignal.signal);
      this.accept(peer, health.parse(reply));
      return true;
    } catch {
      this.status.set(peer.bridgeId, { online: false, last: this.status.get(peer.bridgeId)?.last });
      return false;
    }
  }

  async probe(id: string) {
    const peer = this.find(id);
    return peer ? this.check(peer) : false;
  }

  async refresh() {
    const peers = this.links();
    const checks = peers.map(peer => {
      const id = peer.bridgeId;
      if (!this.checking.has(id)) this.checking.set(id, this.check(peer).then(() => { this.checking.delete(id); }));
      return this.checking.get(id);
    });
    await Promise.all([...checks, ...this.pending().map(peer => this.notifyUnlink(peer))]);
  }

  private summary(peer: Link) {
    const entry = this.status.get(peer.bridgeId);
    const last = entry?.last;
    const capabilities = last?.capabilities.filter(c => c !== "agentTerminal" ||
      (entry?.generation === peer.generation && !!peer.generation && !!entry?.terminalGrantId));
    return { bridgeId: peer.bridgeId, name: peer.name, generation: peer.generation ?? "legacy",
      online: entry?.online ?? false, ...last, capabilities };
  }

  /** Discovery for agents never includes SSH metadata, endpoints or pairing state. */
  list() {
    return this.links().filter(peer => peer.scopes.includes("delegate")).map(peer => this.summary(peer));
  }

  management(device: Device) {
    const canManage = !device.issuer;
    return {
      bridgeId: this.bridgeId, canManage,
      peers: this.links().filter(p => canManage || p.bridgeId === device.issuer?.bridgeId).map(p => ({
        ...this.summary(p), urls: p.urls, scopes: p.scopes,
        ...(canManage && { ssh: p.ssh, allowAgentTerminal: this.runtime.terminal ? !!this.terminalGrant(p) : undefined }),
      })),
      devices: canManage ? this.store.list().map(({ id, name, issuer }) => ({ id, name, issuer })) : undefined,
    };
  }

  private async authorized(id: string, scope: "devices" | "delegate") {
    if (!this.status.get(id)?.online) await this.refresh();
    const peer = this.find(id);
    if (!peer?.scopes.includes(scope)) throw new Error("Peer scope not granted");
    const state = this.status.get(id);
    if (!state?.online) throw new Error("Peer offline or incompatible");
    if (!state.last?.capabilities.includes(scope)) throw new Error("Capability unavailable on peer");
    return peer;
  }

  async preflight(id: string): Promise<void> {
    try { await this.authorized(id, "delegate"); }
    catch { throw new ToolError("Peer offline, incompatible, or delegation not authorized"); }
  }

  /** B grants A access to B's agent-only PTYs. This does not grant B access to A. */
  setTerminalAccess(id: string, generation: string, enabled: boolean): boolean {
    const peer = this.find(id);
    if (!peer || peer.generation !== generation || !peer.scopes.includes("delegate")) return false;
    if (enabled && (!this.runtime.terminal || !this.runtime.describe().delegate)) return false;
    this.setTerminalGrant(peer, enabled);
    if (!enabled) this.runtime.endTerminals?.(id);
    // Advertise promptly. A failed notification never delays local enforcement.
    void this.check(peer);
    return true;
  }

  permitsTerminal(id: string, generation: string, grantId: string): boolean {
    const peer = this.find(id);
    return !!this.runtime.terminal && !this.stopSignal.signal.aborted && !!peer && peer.generation === generation &&
      this.terminalGrant(peer) === grantId && this.runtime.describe().delegate;
  }

  terminalTarget(id: string): TerminalTarget | undefined {
    const peer = this.find(id);
    const entry = this.status.get(id);
    if (!peer?.generation || !peer.scopes.includes("delegate") || !entry?.online ||
        entry.generation !== peer.generation || !entry.terminalGrantId ||
        !entry.last?.capabilities.includes("agentTerminal")) return;
    return { bridgeId: id, name: peer.name, generation: peer.generation, grantId: entry.terminalGrantId };
  }

  async terminalCall(target: TerminalTarget, payload: unknown) {
    const current = this.terminalTarget(target.bridgeId);
    const peer = this.find(target.bridgeId);
    if (!peer || !current || current.grantId !== target.grantId || current.generation !== target.generation ||
        peer.generation !== target.generation || !peer.scopes.includes("delegate")) {
      throw new ToolError("Remote terminal grant changed or peer disconnected");
    }
    let reply;
    try {
      reply = result.parse(await send(this, peer, { op: "agentTerminal", version: 1, grantId: target.grantId, payload },
        15_000, this.stopSignal.signal));
    } catch {
      throw new ToolError("Remote terminal outcome unknown. Inspect the tab or retry with the same mutationId.");
    }
    if (reply.error) throw new ToolError(reply.error);
    return reply.value;
  }

  /** Memory sharing is its own grant, made in the Memory Center of the bridge that answers. It needs no delegation scope. */
  memoryPeers() {
    return this.links().map(peer => {
      const entry = this.status.get(peer.bridgeId);
      return { bridgeId: peer.bridgeId, name: peer.name, generation: peer.generation ?? "legacy", online: entry?.online ?? false,
        memory: entry?.last?.capabilities.includes("memory") ?? false };
    });
  }

  announceMemory() { void this.refresh().catch(() => { /* the next heartbeat tells them */ }); }

  async memoryCall(id: string, payload: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    const peer = this.find(id);
    if (!peer || !this.status.get(id)?.last?.capabilities.includes("memory")) throw new MemoryError("not shared with this bridge");
    const stop = signal ? AbortSignal.any([this.stopSignal.signal, signal]) : this.stopSignal.signal;
    const reply = result.parse(await send(this, peer, { op: "memory", version: 1, payload }, timeoutMs, stop));
    if (reply.error) throw new MemoryError(reply.error);
    return reply.value;
  }

  async grant(id: string, device: Device, tokenHash: string) {
    const peer = await this.authorized(id, "devices");
    if (device.issuer || !this.store.list().some(d => d.id === device.id)) return undefined;
    const reply = await send(this, peer, { op: "grant", version: 1, deviceId: device.id, name: device.name, tokenHash },
      5000, this.stopSignal.signal);
    return z.object({ deviceId: z.string().regex(/^dg_[0-9a-f]{32}$/).optional() }).parse(reply).deviceId;
  }

  async call(id: string, payload: unknown, expectedGeneration?: string): Promise<unknown> {
    const peer = await this.authorized(id, "delegate");
    if (expectedGeneration !== undefined && (peer.generation ?? "legacy") !== expectedGeneration) {
      throw new ToolError("Peer trust changed before dispatch");
    }
    let response;
    try {
      response = result.parse(await send(this, peer, { op: "delegate", version: 1, payload }, 60_000, this.stopSignal.signal));
    } catch {
      throw new Error("Remote outcome unknown. Check the conversation or retry with the same mutationId.");
    }
    if (response.error && response.rejected) throw new PeerRejected(response.error);
    if (response.error) throw new ToolError(response.error);
    return response.value;
  }

  async forget(id: string) {
    this.retire(id);
    this.runtime.endTerminals?.(id);
    this.runtime.revoked?.(id);
    this.runtime.memory?.unlinked(id);
    this.status.delete(id);
    const peer = this.pending().find(p => p.bridgeId === id);
    return peer ? this.notifyUnlink(peer) : false;
  }

  override unlink(id: string) {
    super.unlink(id);
    this.runtime.endTerminals?.(id);
    this.runtime.revoked?.(id);
    this.runtime.memory?.unlinked(id);
    this.status.delete(id);
  }

  private async notifyUnlink(peer: Link) {
    try {
      await send(this, peer, { op: "unlink", version: 1 }, 5000, this.stopSignal.signal);
      this.confirm(peer);
      return true;
    } catch { return false; }
  }

  receive(input: unknown) {
    return receive(this, input, async (peer, body) => {
      const action = request.parse(body);
      switch (action.op) {
        case "hello":
          this.accept(peer, action.status);
          return this.snapshot(peer);
        case "unlink":
          this.unlink(peer.bridgeId);
          return {};
        case "grant":
          if (!peer.scopes.includes("devices")) throw new Error("Unauthorized");
          return { deviceId: this.store.grant(this.bridgeId, { bridgeId: peer.bridgeId, deviceId: action.deviceId },
            action.name, action.tokenHash) };
        case "agentTerminal":
          if (!peer.generation || !this.runtime.terminal ||
              !this.permitsTerminal(peer.bridgeId, peer.generation, action.grantId)) {
            return { error: "Remote terminal access denied" };
          }
          try { return { value: await this.runtime.terminal(peer.bridgeId, peer.generation, action.grantId, action.payload) }; }
          catch (err) { return { error: err instanceof ToolError ? err.message.slice(0, 256) : "Remote terminal operation failed" }; }
        case "memory":
          if (!this.runtime.memory?.serves(peer.bridgeId)) return { error: "not shared with this bridge" };
          try { return { value: await this.runtime.memory.answer(peer.bridgeId, action.payload) }; }
          catch (err) { return { error: err instanceof MemoryError ? err.message.slice(0, 512) : "the memory request failed there" }; }
        case "delegate":
          if (!peer.scopes.includes("delegate") || !this.runtime.describe().delegate) throw new Error("Unauthorized");
          try { return { value: await this.runtime.delegate(peer.bridgeId, action.payload) }; }
          catch (err) { return { error: err instanceof ToolError ? err.message.slice(0, 512) : "Remote operation failed",
            rejected: err instanceof PeerRejected }; }
      }
    });
  }
}
