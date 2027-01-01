import { z } from "zod";
import type { Actor } from "./policy.js";
import { SearchArgs, ReadArgs, HandoffArgs, type MemoryService } from "./service.js";
import { DuplicateMemory, MemoryError, RevisionConflict, type Memory } from "./store.js";
import { SCOPES } from "./types.js";

const id = z.string().min(1).max(800);
const Write = z.looseObject({
  id: z.string().max(64).optional(), expectedRevision: z.int().optional(), title: z.string().max(200).optional(), body: z.string().max(20_000).optional(), type: z.string().max(40).optional(),
  scope: z.enum(SCOPES as [string, ...string[]]).optional(), tags: z.array(z.string()).max(12).optional(), audience: z.array(z.string()).max(32).optional(), project: z.string().max(1024).optional(),
  projectName: z.string().max(255).optional(), session: z.string().max(512).optional(), confidence: z.string().max(10).nullish(), expires: z.number().nullish(), pinned: z.boolean().optional(),
  sources: z.array(z.string()).max(20).optional(), allowSimilar: z.boolean().optional(),
});
const page = { limit: z.int().min(1).max(200).default(50), offset: z.int().min(0).default(0) };
const List = z.object({
  view: z.enum(["shared", "native", "archived", "deleted", "conversations"]).default("shared"), agent: z.string().max(128).optional(), project: z.string().max(1024).optional(), scope: z.string().max(20).optional(),
  source: z.string().max(128).optional(), since: z.number().optional(), ...page,
});

/** The Memory Center's requests. A paired device is the user, so the agents' sharing policy does not apply to it. */
export function memoryRpc(memory: () => MemoryService | undefined) {
  const service = () => {
    const found = memory();
    if (!found) throw new MemoryError("Memory is not available on this bridge");
    return found;
  };
  type Params = Record<string, unknown>;
  type Device = { id: string; name: string; local: boolean };
  type Handler = (m: MemoryService, p: Params, user: Extract<Actor, { kind: "user" }>, device: Device) => unknown;
  /** Rules for everyone need a device paired with this bridge, not one vouched for by another. */
  const owner = (run: Handler): Handler => (m, p, user, device) => {
    if (!device.local) throw new MemoryError("Only a device paired directly with this computer can change this");
    return run(m, p, user, device);
  };
  const shown = (m: MemoryService, x: Memory) => ({ ...x, ref: x.id, agentName: m.agentLabel(x.owner), authorName: m.agentLabel(x.author.agent) });
  const paged = <T>(items: T[], p: { limit: number; offset: number }) => ({ items: items.slice(p.offset, p.offset + p.limit), total: items.length, ...(p.offset + p.limit < items.length ? { next: p.offset + p.limit } : {}) });

  const handlers: Record<string, Handler> = {
    status: (m, _p, _u, device) => {
      const { semantic, ...rest } = m.settings;
      const { apiKey, ...safe } = semantic;
      return { ...m.status(), policy: m.store.policy, settings: { ...rest, semantic: safe }, hasSemanticKey: !!apiKey, canManage: device.local };
    },
    search: async (m, p, user) => {
      const found = await m.search(user, SearchArgs.parse(p));
      return { ...found, results: found.results.map(h => ({ ...h, agentName: m.agentLabel(h.agent) })) };
    },
    read: (m, p, user) => m.read(user, ReadArgs.parse({ maxTokens: 20_000, ...p })),
    list: async (m, raw) => {
      const p = List.parse(raw);
      const since = p.since ?? 0;
      if (p.view === "conversations") {
const found = paged([...m.index.all().values()].filter(c => c.docs && (!p.agent || c.agent === p.agent) && (!p.project || c.project === p.project) && c.updated >= since).sort((a, b) => b.updated - a.updated), p);
        return { ...found, items: found.items.map(c => ({ ref: `conv:${c.key}`, kind: "conversation", sessionId: c.key, title: c.title || "(untitled)", agent: c.agent, agentName: m.agentLabel(c.agent), project: c.projectName, projectKey: c.project,
          cwd: c.cwd, branch: c.branch, updated: c.updated, archived: c.archived, source: c.source, messages: c.docs })) };
      }
      if (p.view === "native") {
        await m.indexer.memories();
        const found = paged(m.index.memories().filter(x => x.provider !== "codeaw" && (!p.agent || x.agent === p.agent) && (!p.project || x.project === p.project) && (!p.source || x.provider === p.source) && x.updated >= since), p);
        return { ...found, items: found.items.map(({ body, ...x }) => ({ ...x, excerpt: body.replace(/\s+/g, " ").slice(0, 240), agentName: m.agentLabel(x.agent) })) };
      }
      const status = p.view === "shared" ? "active" : p.view;
      const found = paged(m.store.list({ status }).filter(x => (!p.agent || x.owner === p.agent) && (!p.project || x.project === p.project) && (!p.scope || x.scope === p.scope) && x.updated >= since), p);
      return { ...found, items: found.items.map(x => shown(m, x)) };
    },
    write: async (m, raw, user) => {
      const { confidence, expires, scope, ...p } = Write.parse(raw);
      const r = await m.write(user, { ...p, scope: scope as Memory["scope"] | undefined, confidence: confidence ?? undefined, ...(expires !== undefined ? { expires } : {}) } as Parameters<MemoryService["write"]>[1]);
      return { memory: r.saved && shown(m, r.saved), shared: r.shared };
    },
    status_change: (m, p, user) => {
      const { id: ref, status } = z.object({ id, status: z.enum(["active", "archived", "deleted"]) }).parse(p);
      return { memory: shown(m, m.store.setStatus(ref, status, { agent: "user", name: user.name })) };
    },
    purge: owner((m, p) => ({ purged: m.store.purge(id.parse(p.id)) })),
    revert: (m, p, user) => ({ memory: shown(m, m.store.revert(id.parse(p.id), z.int().parse(p.revision), { agent: "user", name: user.name })) }),
    merge: (m, p, user) => ({ memory: shown(m, m.store.merge(id.parse(p.keep), id.parse(p.drop), typeof p.body === "string" ? p.body : undefined, { agent: "user", name: user.name })) }),
    duplicates: m => ({ pairs: m.store.duplicates().map(d => ({ a: shown(m, d.a), b: shown(m, d.b), score: d.score })) }),
    proposals: m => ({ proposals: m.store.proposals().map(p => ({ ...p, authorName: m.agentLabel(p.author.agent), current: p.memory ? m.store.get(p.memory) : undefined })) }),
    review: (m, p, user) => {
      const r = z.object({ id, accept: z.boolean(), edit: Write.partial().optional() }).parse(p);
      const saved = m.store.review(r.id, r.accept, { agent: "user", name: user.name }, r.edit as Partial<Memory> | undefined);
      m.onChanged?.("proposals");
      return { memory: saved && shown(m, saved) };
    },
    access: (m, p) => {
      const f = z.object({ ref: z.string().max(800).optional(), session: z.string().max(512).optional(), prompt: z.string().max(64).optional(), before: z.int().optional(), limit: z.int().min(1).max(200).optional() }).parse(p);
      return { records: m.store.access(f).map(r => ({ ...r, agentName: m.agentLabel(r.agent) })) };
    },
    handoff: (m, p, user) => m.handoff(user, HandoffArgs.parse(p)),
    share: owner(async (m, p) => ({ shared: await m.shareWithBridge(id.parse(p.id), id.parse(p.bridgeId)) })),
    policy: owner((m, p) => ({ policy: m.setPolicy(p.policy) })),
    settings: owner((m, p) => { m.configure(p.settings); return handlers.status(m, {}, { kind: "user", id: "" }, { id: "", name: "", local: true }); }),
    rebuild: owner(async m => { await m.indexer.rebuild(); return {}; }),
    refresh: async m => { void m.indexer.pass(); return {}; },
    sync: owner(async m => ({ bridges: await m.syncAll() })),
    export: owner(m => m.store.export()),
    import: owner((m, p, user) => m.store.import(p.data, { agent: "user", name: user.name })),
    restore: owner((m, p, user) => m.store.restoreBackup(id.parse(p.name), { agent: "user", name: user.name })),
    backup: owner(m => ({ file: m.store.backup(true) })),
  };

  const call = async (method: string, params: Params, device: Device): Promise<unknown> => {
    const handler = Object.hasOwn(handlers, method) ? handlers[method] : undefined;
    if (!handler) throw new MemoryError("Unknown memory request");
    try { return await handler(service(), params, { kind: "user", id: device.id, name: device.name }, device); }
    catch (error) {
      if (error instanceof z.ZodError) throw new MemoryError(`Invalid request: ${error.issues.map(i => `${i.path.join(".")} ${i.message}`).join("; ").slice(0, 400)}`);
      throw error;
    }
  };
  return { methods: Object.keys(handlers), call };
}

/** What went wrong, in a form the app can act on without parsing text. */
export function memoryErrorData(error: unknown): Record<string, unknown> | undefined {
  if (error instanceof RevisionConflict) return { memory: "conflict", current: error.current };
  if (error instanceof DuplicateMemory) return { memory: "duplicate", existing: error.existing };
  return undefined;
}
