import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { writeFileAtomic } from '../util/paths.js';
import { logger } from '../util/log.js';
import { nextRun, parseCron, SAFE_WAKEUP_TOOLS } from './scheduler.js';

const log = logger('companion-tasks');
export interface BridgeEvent {
  kind: "acp_turn_completed" | "acp_turn_failed" | "quota_recovered";
  sessionId: string;
  agentId: string;
  runId?: string;
  title?: string;
  error?: string;
}

const Trigger = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('manual') }).strict(),
  z.object({ kind: z.literal('daily'), time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/) }).strict(),
  z.object({ kind: z.literal('interval'), everyMinutes: z.number().int().min(5).max(10080) }).strict(),
  z.object({ kind: z.literal('cron'), cron: z.string().trim().refine(v => !!parseCron(v), 'Invalid cron expression') }).strict(),
  z.object({ kind: z.literal('after'), taskId: z.string().uuid() }).strict(),
  z.object({ kind: z.literal('event'), event: z.enum(['acp_turn_completed', 'acp_turn_failed', 'quota_recovered']), agentId: z.string().trim().min(1).max(64).optional() }).strict(),
]);
export const TaskTemplateSchema = z.object({
  id: z.string().uuid(), label: z.string().trim().min(1).max(80), prompt: z.string().trim().min(1).max(8000),
  trigger: Trigger, delivery: z.enum(['notify', 'silent']), memory: z.string().min(1).max(128).optional(),
  allowedTools: z.array(z.enum(SAFE_WAKEUP_TOOLS)).max(20).optional(),
  worker: z.object({ sessionId: z.string().min(1), fingerprint: z.string().length(64) }).strict().optional(),
}).strict();
export type TaskTemplate = z.infer<typeof TaskTemplateSchema>;
export interface Task extends TaskTemplate {
  state: 'active' | 'paused' | 'archived'; createdAt: number; next?: number; baseline?: string;
  history: Attempt[];
}
export interface Attempt {
  id: string; at: number; originRunId?: string; runId?: string; sessionId?: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'unchanged' | 'busy';
  silent?: boolean;
}
interface Host {
  ready(): boolean;
  snapshot(memory: string): string;
  verify(worker: NonNullable<Task['worker']>): void;
  dispatch(task: Task, attempt: Attempt, valid: () => boolean, promptOverride?: string): Promise<{
    runId: string; sessionId: string; done: Promise<'completed' | 'failed' | 'cancelled'>;
  } | undefined>;
}
function next(task: TaskTemplate, at: number) {
  const t = task.trigger;
  if (t.kind === 'manual' || t.kind === 'after' || t.kind === 'event') return;
  return nextRun({ ...t, id: task.id, prompt: task.prompt, label: task.label, enabled: true,
    silentAllowed: false, createdBy: 'user', createdAt: new Date(at).toISOString() }, new Date(at))!.getTime();
}

/** Only paired clients can create immutable templates. Occurrences are claimed
 * before any awaits. A crash never replays a possibly dispatched prompt. */
export class TaskStore {
  private readonly file: string;
  private tasks: Task[] = [];
  private timer?: ReturnType<typeof setInterval>;
  private generation = 0;
  private readonly revisions = new Map<string, number>();
  private readonly lastEventAt = new Map<string, number>();
  private healthy = true;
  constructor(dir: string, private host: Host) {
    this.file = path.join(dir, 'tasks.json');
    if (fs.existsSync(this.file)) {
      try {
        const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        if (data.version !== 1 || !Array.isArray(data.tasks)) throw new Error();
        let recovered = false;
        for (const t of data.tasks) {
          TaskTemplateSchema.strip().parse(t);
          if (!['active', 'paused', 'archived'].includes(t.state) || !Array.isArray(t.history) ||
              (t.next !== undefined && (!['daily','interval','cron'].includes(t.trigger.kind) || !Number.isSafeInteger(t.next)))) throw new Error();
          for (const a of t.history) if (a.status === 'running') { a.status = 'interrupted'; recovered = true; }
        }
        this.tasks = data.tasks;
        if (recovered) this.save();
      } catch { this.healthy = false; log.warn('Task store unavailable, execution disabled'); }
    }
  }
  private check() { if (!this.healthy) throw new Error('Task store unavailable'); }
  private save() {
    this.check();
    try { writeFileAtomic(this.file, JSON.stringify({ version: 1, tasks: this.tasks })); }
    catch (e) { this.healthy = false; throw e; }
  }
  list() { this.check(); return structuredClone(this.tasks); }
  private get(id: string) {
    this.check();
    const t = this.tasks.find(t => t.id === id);
    if (!t) throw new Error('Unknown task');
    return t;
  }
  create(input: unknown) {
    this.check();
    const spec = TaskTemplateSchema.parse(input);
    const existing = this.tasks.find(t => t.id === spec.id);
    if (existing) {
      if (JSON.stringify(TaskTemplateSchema.strip().parse(existing)) !== JSON.stringify(spec)) throw new Error('Task ID already used');
      return existing.id;
    }
    if (this.tasks.filter(t => t.state !== 'archived').length >= 100) throw new Error('Task limit reached');
    if (spec.worker) this.host.verify(spec.worker);
    // Dependencies only point backwards to immutable tasks. No cycles.
    if (spec.trigger.kind === 'after' && this.get(spec.trigger.taskId).state === 'archived') throw new Error('Archived dependency');
    const createdAt = Date.now();
    const baseline = spec.memory ? this.host.snapshot(spec.memory) : undefined;
    this.tasks.push({ ...spec, state: 'active', createdAt, baseline, next: next(spec, createdAt), history: [] });
    this.save();
    return spec.id;
  }
  update(id: string, input: unknown) {
    const task = this.get(id);
    if (task.state === 'archived') throw new Error('Archived task cannot be edited');
    if (task.history[0]?.status === 'running') throw new Error('Wait for the running attempt to finish before editing');
    const raw = input && typeof input === 'object' ? { ...(input as Record<string, unknown>), id } : input;
    const spec = TaskTemplateSchema.parse(raw);
    if (spec.worker) this.host.verify(spec.worker);
    if (spec.trigger.kind === 'after') {
      if (spec.trigger.taskId === id) throw new Error('Task cannot depend on itself');
      if (this.get(spec.trigger.taskId).state === 'archived') throw new Error('Archived dependency');
      // Prevent cycles when changing an existing task's dependency.
      let cur: string | undefined = spec.trigger.taskId;
      const seen = new Set<string>([id]);
      while (cur) {
        if (seen.has(cur)) throw new Error('Dependency cycle detected');
        seen.add(cur);
        const parent = this.tasks.find(t => t.id === cur);
        cur = parent?.trigger.kind === 'after' ? parent.trigger.taskId : undefined;
      }
    }
    const baseline = spec.memory
      ? (spec.memory === task.memory ? task.baseline : this.host.snapshot(spec.memory))
      : undefined;
    this.revisions.set(id, (this.revisions.get(id) ?? 0) + 1);
    task.label = spec.label;
    task.prompt = spec.prompt;
    task.trigger = spec.trigger;
    task.delivery = spec.delivery;
    task.memory = spec.memory;
    task.allowedTools = spec.allowedTools;
    task.worker = spec.worker;
    task.baseline = baseline;
    task.next = task.state === 'active' ? next(spec, Date.now()) : undefined;
    this.save();
    return task.id;
  }
  setState(id: string, state: unknown) {
    const task = this.get(id);
    if (task.state === 'archived') throw new Error('Archived task');
    if (state !== 'paused' && state !== 'active' && state !== 'archived') throw new Error('Invalid task state');
    if (task.state === state) return;
    if (state === 'active' && task.worker) this.host.verify(task.worker);
    this.revisions.set(id, (this.revisions.get(id) ?? 0) + 1);
    task.state = state;
    task.next = state === 'active' ? next(task, Date.now()) : undefined;
    this.save();
  }
  start() {
    if (this.timer || !this.healthy) return;
    this.timer = setInterval(() => void this.tick().catch(() => log.warn('Task trigger failed')), 15000);
    this.timer.unref();
  }
  stop() { clearInterval(this.timer); this.timer = undefined; this.generation++; }
  async tick(now = Date.now()) {
    if (!this.host.ready() || !this.healthy) return;
    for (const t of this.tasks) {
      if (t.state !== 'active' || !t.next || t.next > now || t.history[0]?.status === 'running') continue;
      const id = `${t.id}:${t.next}`;
      t.next = next(t, now); // coalesce missed intervals
      await this.execute(t, id);
    }
  }
  async run(id: string, requestId: unknown) {
    return this.execute(this.get(id), z.string().uuid().parse(requestId));
  }
  triggerEvent(ev: BridgeEvent): void {
    if (!this.host.ready() || !this.healthy) return;
    const now = Date.now();
    for (const t of this.tasks) {
      if (t.state !== 'active' || t.trigger.kind !== 'event' || t.trigger.event !== ev.kind) continue;
      if (t.trigger.agentId && t.trigger.agentId !== ev.agentId) continue;
      if (t.history[0]?.status === 'running') continue;
      const last = this.lastEventAt.get(t.id) ?? 0;
      if (now - last < 10_000) continue;
      this.lastEventAt.set(t.id, now);
      const header = `[Bridge event: ${ev.kind} · agent=${ev.agentId}${ev.sessionId ? ` · session=${ev.sessionId}` : ""}${ev.title ? ` · title=${ev.title.slice(0, 120)}` : ""}${ev.error ? ` · error=${ev.error.slice(0, 240)}` : ""}]`;
      const promptOverride = `${header}\n\n${t.prompt}`;
      const occId = `event:${ev.kind}:${ev.runId ?? randomUUID()}`;
      void this.execute(t, occId, ev.runId, promptOverride).catch(() => log.warn('Event-triggered task not dispatched'));
    }
  }
  private async execute(t: Task, id: string, originRunId?: string, promptOverride?: string): Promise<Attempt> {
    this.check();
    const previous = t.history.find(a => a.id === id);
    if (previous) return previous;
    const generation = this.generation;
    const revision = this.revisions.get(t.id);
    const valid = () => this.healthy && generation === this.generation && revision === this.revisions.get(t.id) &&
      this.host.ready() && t.state === 'active';
    if (!valid()) throw new Error('Task or agent paused');
    if (t.history[0]?.status === 'running') throw new Error('Task already running');
    const a: Attempt = { id, at: Date.now(), status: 'running', originRunId };
    t.history.unshift(a);
    t.history.length = Math.min(50, t.history.length);
    try {
      const snapshot = t.memory ? this.host.snapshot(t.memory) : undefined;
      if (t.memory && snapshot === t.baseline) { a.status = 'unchanged'; this.save(); return a; }
      if (t.worker) this.host.verify(t.worker);
      this.save();
      const run = await this.host.dispatch(t, a, valid, promptOverride);
      if (!run) { a.status = 'busy'; this.save(); return a; }
      a.sessionId = run.sessionId;
      a.runId = run.runId;
      this.save();
      void run.done.catch(() => 'failed' as const).then(status => {
        a.status = status;
        if (status === 'completed') {
          t.baseline = snapshot;
          a.silent ??= t.delivery === 'silent';
        }
        this.save();
        if (status !== 'completed' || !valid()) return;
        for (const child of this.tasks) {
          if (child.state !== 'active' || child.trigger.kind !== 'after' || child.trigger.taskId !== t.id || child.createdAt > a.at) continue;
          void this.execute(child, `after:${run.runId}`, run.runId).catch(() => log.warn('Dependent task not dispatched'));
        }
      }).catch(() => log.warn('Task completion could not be saved'));
    } catch (error) {
      a.status = a.runId ? 'interrupted' : 'failed';
      this.save();
      if (!originRunId && !id.includes(':')) throw error;
    }
    return a;
  }
}
