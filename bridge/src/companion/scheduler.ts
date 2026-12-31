import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readJson, writeFileAtomic } from "../util/paths.js";
import { logger } from "../util/log.js";

const log = logger("companion-schedule");

export type ScheduleKind = "once" | "daily" | "weekly" | "interval" | "cron";
export type RunStatus = "ok" | "silent" | "skipped" | "failed" | "queued" | "missed";

/** Read-only tools a user may explicitly whitelist on a scheduled wake-up or task. */
export const SAFE_WAKEUP_TOOLS = [
  "read_file",
  "list_dir",
  "search_files",
  "search_web",
  "fetch_url",
  "git_pr_workflow",
  "board_ticket",
  "inbox_manage",
  "mcp__codeaw__get_cpa_quota",
  "mcp__codeaw__list_conversations",
  "mcp__codeaw__follow_conversation",
] as const;

export function sanitizeAllowedTools(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const set = new Set<string>(SAFE_WAKEUP_TOOLS);
  const out = [...new Set(raw.filter((v): v is string => typeof v === "string" && set.has(v)))];
  return out.length ? out : undefined;
}

export interface Schedule {
  id: string;
  /** Shown in the chat when it fires, e.g. "喝水提醒". */
  label: string;
  /** What the companion is asked to do when it fires. */
  prompt: string;
  kind: ScheduleKind;
  /** once: ISO date-time. */
  at?: string;
  /** daily / weekly: local "HH:MM". */
  time?: string;
  /** weekly: 0 = Sunday … 6 = Saturday. */
  days?: number[];
  /** interval: minutes between runs, optionally only between `from` and `to` (local "HH:MM"). */
  everyMinutes?: number;
  from?: string;
  to?: string;
  /** cron: five fields, local time. */
  cron?: string;
  enabled: boolean;
  /** The companion may decide there is nothing worth saying (check-ins). Such runs also respect quiet hours. */
  silentAllowed: boolean;
  builtin?: "briefing" | "checkin";
  createdBy: "user" | "companion" | "system";
  createdAt: string;
  /** Chat the turn runs in; the companion's home chat when unset. */
  sessionId?: string;
  /** Optional user-approved read-only tools permitted during this wake-up. */
  allowedTools?: string[];
  nextRun?: string;
  lastRun?: string;
  lastStatus?: RunStatus;
  /** A paired client must approve the exact draft before it can run. */
  reviewId?: string;
  approvedAt?: string;
  /** Dispatch was attempted. After a crash its outcome is unknown. */
  pending?: { firedAt: string; promptId?: string };
}

export interface ActivityEntry {
  at: string;
  scheduleId: string;
  label: string;
  status: RunStatus;
  sessionId?: string;
  promptId?: string;
  note?: string;
}

export interface FireResult {
  /** `started` or `queued`: a turn now exists; `busy`: skipped because the chat was busy. */
  outcome: "started" | "queued" | "busy" | "failed";
  sessionId?: string;
  promptId?: string;
  /** Settles when the turn ends: `silent` when the companion chose to say nothing. */
  done?: Promise<"ok" | "silent" | "cancelled" | "failed">;
  error?: string;
}

export type FireFn = (schedule: Schedule) => Promise<FireResult>;

/** Missed runs older than this are skipped rather than run late. */
const LATE_LIMIT_MS = 12 * 60 * 60_000;
/** Check-ins are only worth running close to their time. */
const SILENT_LATE_LIMIT_MS = 30 * 60_000;
const MAX_SCHEDULES = 200;

function clock(value: string | undefined): [number, number] | undefined {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value ?? "");
  return m ? [Number(m[1]), Number(m[2])] : undefined;
}

function minutesOf(d: Date): number { return d.getHours() * 60 + d.getMinutes(); }

/** Whether local time `d` lies in [from, to), a window that may wrap past midnight. */
export function inWindow(d: Date, from: string, to: string): boolean {
  const f = clock(from), t = clock(to);
  if (!f || !t) return true;
  const m = minutesOf(d), a = f[0] * 60 + f[1], b = t[0] * 60 + t[1];
  if (a === b) return true;
  return a < b ? m >= a && m < b : m >= a || m < b;
}

function atClock(base: Date, hm: [number, number], dayOffset = 0): Date {
  const d = new Date(base);
  d.setDate(d.getDate() + dayOffset);
  d.setHours(hm[0], hm[1], 0, 0);
  return d;
}

function parseField(field: string, min: number, max: number): Set<number> | undefined {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part.trim());
    if (!m) return undefined;
    const step = m[4] ? Number(m[4]) : 1;
    let lo = min, hi = max;
    if (m[1] !== "*") { lo = Number(m[2]); hi = m[3] !== undefined ? Number(m[3]) : (m[4] ? max : lo); }
    if (step < 1 || lo < min || hi > max || lo > hi) return undefined;
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export interface Cron { minute: Set<number>; hour: Set<number>; dom: Set<number>; month: Set<number>; dow: Set<number>; domAny: boolean; dowAny: boolean }

export function parseCron(expr: string): Cron | undefined {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) return undefined;
  const minute = parseField(f[0], 0, 59), hour = parseField(f[1], 0, 23), dom = parseField(f[2], 1, 31), month = parseField(f[3], 1, 12);
  const dowRaw = parseField(f[4].replace(/\b7\b/g, "0"), 0, 6);
  if (!minute || !hour || !dom || !month || !dowRaw) return undefined;
  return { minute, hour, dom, month, dow: dowRaw, domAny: f[2] === "*", dowAny: f[4] === "*" };
}

function cronMatchesDay(c: Cron, d: Date): boolean {
  if (!c.month.has(d.getMonth() + 1)) return false;
  const dom = c.dom.has(d.getDate()), dow = c.dow.has(d.getDay());
  if (c.domAny && c.dowAny) return true;
  if (c.domAny) return dow;
  if (c.dowAny) return dom;
  return dom || dow;
}

export function nextCron(c: Cron, after: Date): Date | undefined {
  const d = new Date(after);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  const limit = after.getTime() + 400 * 86_400_000;
  while (d.getTime() < limit) {
    if (!cronMatchesDay(c, d)) { d.setDate(d.getDate() + 1); d.setHours(0, 0, 0, 0); continue; }
    if (!c.hour.has(d.getHours())) { d.setHours(d.getHours() + 1, 0, 0, 0); continue; }
    if (!c.minute.has(d.getMinutes())) { d.setMinutes(d.getMinutes() + 1); continue; }
    return d;
  }
  return undefined;
}

/** The first run strictly after `after`; undefined when the schedule will not run again. */
export function nextRun(s: Schedule, after: Date): Date | undefined {
  switch (s.kind) {
    case "once": {
      const at = s.at ? new Date(s.at) : undefined;
      return at && !Number.isNaN(at.getTime()) && at.getTime() > after.getTime() ? at : undefined;
    }
    case "daily": {
      const hm = clock(s.time);
      if (!hm) return undefined;
      const today = atClock(after, hm);
      return today.getTime() > after.getTime() ? today : atClock(after, hm, 1);
    }
    case "weekly": {
      const hm = clock(s.time);
      const days = (s.days ?? []).filter((d) => d >= 0 && d <= 6);
      if (!hm || !days.length) return undefined;
      for (let offset = 0; offset <= 7; offset++) {
        const d = atClock(after, hm, offset);
        if (days.includes(d.getDay()) && d.getTime() > after.getTime()) return d;
      }
      return undefined;
    }
    case "interval": {
      const every = Math.max(5, Math.round(s.everyMinutes ?? 0));
      if (!s.everyMinutes) return undefined;
      let d = new Date(after.getTime() + every * 60_000);
      d.setSeconds(0, 0);
      if (s.from && s.to && !inWindow(d, s.from, s.to)) {
        const start = clock(s.from)!;
        const candidate = atClock(d, start);
        d = candidate.getTime() > after.getTime() ? candidate : atClock(d, start, 1);
      }
      return d;
    }
    case "cron": {
      const c = s.cron ? parseCron(s.cron) : undefined;
      return c ? nextCron(c, after) : undefined;
    }
  }
}

export interface ScheduleInput {
  id?: string;
  label: string;
  prompt: string;
  kind: ScheduleKind;
  at?: string;
  inMinutes?: number;
  time?: string;
  days?: number[];
  everyMinutes?: number;
  from?: string;
  to?: string;
  cron?: string;
  enabled?: boolean;
  silentAllowed?: boolean;
  sessionId?: string;
  allowedTools?: string[];
}

export function validateSchedule(input: ScheduleInput, now = new Date()): Omit<Schedule, "id" | "createdBy" | "createdAt" | "enabled" | "silentAllowed"> & { enabled?: boolean; silentAllowed?: boolean } {
  const label = String(input.label ?? "").trim().slice(0, 80);
  const prompt = String(input.prompt ?? "").trim().slice(0, 4000);
  if (!label) throw new Error("label is required");
  if (!prompt) throw new Error("prompt is required");
  const allowedTools = sanitizeAllowedTools(input.allowedTools);
  const base = {
    label, prompt, kind: input.kind, enabled: input.enabled, silentAllowed: input.silentAllowed,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(allowedTools ? { allowedTools } : {}),
  };
  switch (input.kind) {
    case "once": {
      let at: Date | undefined;
      if (typeof input.inMinutes === "number" && input.inMinutes > 0) at = new Date(now.getTime() + input.inMinutes * 60_000);
      else if (input.at) at = new Date(input.at);
      if (!at || Number.isNaN(at.getTime())) throw new Error("once needs `at` (ISO date-time) or `inMinutes`");
      if (at.getTime() < now.getTime() - 60_000) throw new Error("That time has already passed");
      return { ...base, at: at.toISOString() };
    }
    case "daily":
      if (!clock(input.time)) throw new Error("daily needs time as HH:MM");
      return { ...base, time: input.time };
    case "weekly": {
      const days = [...new Set((input.days ?? []).map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6);
      if (!clock(input.time) || !days.length) throw new Error("weekly needs time (HH:MM) and days (0 = Sunday … 6)");
      return { ...base, time: input.time, days };
    }
    case "interval": {
      const every = Number(input.everyMinutes);
      if (!Number.isFinite(every) || every < 5 || every > 7 * 24 * 60) throw new Error("interval needs everyMinutes between 5 and 10080");
      if ((input.from || input.to) && (!clock(input.from) || !clock(input.to))) throw new Error("from and to must both be HH:MM");
      return { ...base, everyMinutes: Math.round(every), ...(input.from ? { from: input.from, to: input.to } : {}) };
    }
    case "cron":
      if (!input.cron || !parseCron(input.cron)) throw new Error("cron needs five fields: minute hour day month weekday");
      return { ...base, cron: input.cron.trim() };
    default:
      throw new Error("kind must be once, daily, weekly, interval or cron");
  }
}

export interface SchedulerOptions {
  dir: string;
  fire: FireFn;
  quietHours?: () => { from: string; to: string } | undefined;
  now?: () => Date;
  tickMs?: number;
}

/**
 * Durable wake-ups for the companion. Runs in the bridge independently of the agent
 * backend, which the idle sweep may stop at any time.
 */
export class Scheduler {
  private schedules: Schedule[];
  private readonly file: string;
  private readonly activityFile: string;
  private timer?: NodeJS.Timeout;
  private ticking = false;
  private readonly now: () => Date;
  /** Runs started by this process, so a restart can tell them from ones it lost. */
  private readonly live = new Set<string>();
  onChange?: () => void;

  constructor(private readonly opts: SchedulerOptions) {
    this.file = path.join(opts.dir, "schedules.json");
    this.activityFile = path.join(opts.dir, "activity.jsonl");
    this.now = opts.now ?? (() => new Date());
    const saved = readJson<{ schedules?: Schedule[] }>(this.file, {});
    this.schedules = Array.isArray(saved.schedules) ? saved.schedules.filter((s) => s && typeof s.id === "string") : [];
    let changed = false;
    for (const s of this.schedules) {
      if (s.pending) {
        this.record({ at: this.now().toISOString(), scheduleId: s.id, label: s.label, status: "missed",
          promptId: s.pending.promptId, note: "Interrupted dispatch. Outcome unknown, no automatic retry." });
        delete s.pending;
        s.lastStatus = "missed";
        if (s.kind === "once") s.enabled = false;
        else s.nextRun = nextRun(s, this.now())?.toISOString();
        changed = true;
      }
      // Legacy assistant-created schedules predate review. Never grandfather them in.
      if (s.createdBy === "companion" && !s.approvedAt && (!s.reviewId || s.enabled || s.nextRun)) {
        s.reviewId ||= crypto.randomUUID();
        s.enabled = false;
        delete s.nextRun;
        changed = true;
      }
    }
    if (changed) this.save();
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.opts.tickMs ?? 30_000);
    this.timer.unref();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  list(): Schedule[] {
    return this.schedules.map((s) => ({ ...s }));
  }

  get(id: string): Schedule | undefined {
    const s = this.schedules.find((x) => x.id === id);
    return s && { ...s };
  }

  private save(): void {
    fs.mkdirSync(this.opts.dir, { recursive: true });
    writeFileAtomic(this.file, JSON.stringify({ schedules: this.schedules }, null, 2));
    this.onChange?.();
  }

  private record(entry: ActivityEntry): void {
    try {
      fs.mkdirSync(this.opts.dir, { recursive: true });
      fs.appendFileSync(this.activityFile, JSON.stringify(entry) + "\n");
    } catch (error) {
      log.warn(`cannot record activity: ${(error as Error).message}`);
    }
  }

  activity(limit = 100): ActivityEntry[] {
    let text = "";
    try { text = fs.readFileSync(this.activityFile, "utf8"); } catch { return []; }
    return text.trim().split("\n").filter(Boolean).slice(-limit).flatMap((line) => {
      try { return [JSON.parse(line) as ActivityEntry]; } catch { return []; }
    }).reverse();
  }

  upsert(input: ScheduleInput, createdBy: Schedule["createdBy"] = "user", builtin?: Schedule["builtin"]): Schedule {
    const now = this.now();
    if (createdBy === "companion" && input.id) throw new Error("The companion can only propose new schedules");
    const valid = validateSchedule(input, now);
    const existing = input.id ? this.schedules.find((s) => s.id === input.id) : undefined;
    if (input.id && !existing) throw new Error(`Unknown schedule ${input.id}`);
    if (existing && !builtin && this.live.has(existing.id)) throw new Error("This schedule is already running");
    if (!existing && this.schedules.length >= MAX_SCHEDULES) throw new Error("Too many schedules; cancel some first");
    const s: Schedule = {
      ...(existing ?? {}),
      id: existing?.id ?? "s_" + crypto.randomBytes(5).toString("hex"),
      createdBy: existing?.createdBy ?? createdBy,
      createdAt: existing?.createdAt ?? now.toISOString(),
      ...valid,
      enabled: valid.enabled ?? existing?.enabled ?? true,
      silentAllowed: valid.silentAllowed ?? existing?.silentAllowed ?? false,
      ...(builtin ?? existing?.builtin ? { builtin: builtin ?? existing?.builtin } : {}),
    } as Schedule;
    // Keys a kind does not use must not linger from an earlier kind.
    for (const key of ["at", "time", "days", "everyMinutes", "from", "to", "cron"] as const) if (!(key in valid)) delete s[key];
    if (!("allowedTools" in valid) && "allowedTools" in input) delete s.allowedTools;
    s.nextRun = nextRun(s, new Date(now.getTime() - 1000))?.toISOString();
    if (s.createdBy === "companion") {
      s.enabled = false;
      delete s.nextRun;
      delete s.approvedAt;
      if (createdBy === "companion") delete s.allowedTools;
      s.reviewId = crypto.randomUUID();
    }
    if (existing) this.schedules[this.schedules.indexOf(existing)] = s;
    else this.schedules.push(s);
    this.save();
    return { ...s };
  }

  approve(id: string, reviewId: string): Schedule {
    const s = this.schedules.find((x) => x.id === id);
    if (!s || s.createdBy !== "companion" || !reviewId || s.reviewId !== reviewId) {
      throw new Error("This draft has changed or was already reviewed. Refresh schedules.");
    }
    const now = this.now();
    const next = nextRun(s, now);
    if (!next) throw new Error("No future run. Edit the schedule first.");
    const approved = { ...s, nextRun: next.toISOString(), enabled: true, approvedAt: now.toISOString() };
    delete approved.reviewId;
    const index = this.schedules.indexOf(s);
    this.schedules[index] = approved;
    try {
      this.save();
    } catch (error) {
      this.schedules[index] = s;
      throw error;
    }
    return { ...approved };
  }

  setEnabled(id: string, enabled: boolean): Schedule {
    const s = this.schedules.find((x) => x.id === id);
    if (!s) throw new Error(`Unknown schedule ${id}`);
    if (enabled && s.reviewId) throw new Error("Schedule needs approval");
    s.enabled = enabled;
    s.nextRun = enabled ? nextRun(s, this.now())?.toISOString() : s.nextRun;
    this.save();
    return { ...s };
  }

  remove(id: string): boolean {
    const before = this.schedules.length;
    this.schedules = this.schedules.filter((s) => s.id !== id);
    if (this.schedules.length === before) return false;
    this.save();
    return true;
  }

  /** Keeps the built-in briefing and check-in schedules in line with the config. */
  syncBuiltin(kind: "briefing" | "checkin", spec: ScheduleInput | undefined): void {
    const current = this.schedules.find((s) => s.builtin === kind);
    if (!spec) {
      if (current && current.enabled) { current.enabled = false; this.save(); }
      return;
    }
    const same = current && current.enabled && current.kind === spec.kind && current.time === spec.time && current.everyMinutes === spec.everyMinutes &&
      current.from === spec.from && current.to === spec.to && current.prompt === spec.prompt && current.label === spec.label &&
      JSON.stringify(current.allowedTools ?? []) === JSON.stringify(sanitizeAllowedTools(spec.allowedTools) ?? []);
    if (same) return;
    this.upsert({ ...spec, id: current?.id, enabled: true }, "system", kind);
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = this.now();
      for (const s of [...this.schedules]) {
        if (!this.schedules.includes(s) || !s.enabled || s.reviewId || this.live.has(s.id)) continue;
        if (!s.nextRun) {
          s.nextRun = nextRun(s, new Date(now.getTime() - 1000))?.toISOString();
          if (!s.nextRun) continue;
          this.save();
        }
        const due = new Date(s.nextRun);
        if (due.getTime() > now.getTime()) continue;
        const late = now.getTime() - due.getTime();
        if (late > (s.silentAllowed ? SILENT_LATE_LIMIT_MS : LATE_LIMIT_MS)) {
          this.record({ at: now.toISOString(), scheduleId: s.id, label: s.label, status: "missed", note: "The PC was off or the bridge was not running" });
          this.advance(s, now, "missed");
          continue;
        }
        const quiet = this.opts.quietHours?.();
        if (s.silentAllowed && quiet && inWindow(now, quiet.from, quiet.to)) {
          this.record({ at: now.toISOString(), scheduleId: s.id, label: s.label, status: "skipped", note: "quiet hours" });
          this.advance(s, now, "skipped");
          continue;
        }
        await this.fire(s, now);
      }
    } finally {
      this.ticking = false;
    }
  }

  /** Runs a schedule now, outside its timetable (the app's "run now"). */
  async runNow(id: string): Promise<FireResult> {
    const s = this.schedules.find((x) => x.id === id);
    if (!s) throw new Error(`Unknown schedule ${id}`);
    if (s.reviewId) throw new Error("Schedule needs approval");
    if (this.live.has(s.id)) throw new Error("This schedule is already running");
    return this.fire(s, this.now(), false);
  }

  private advance(s: Schedule, now: Date, status: RunStatus): void {
    s.lastRun = now.toISOString();
    s.lastStatus = status;
    s.pending = undefined;
    s.nextRun = nextRun(s, now)?.toISOString();
    if (s.kind === "once" && !s.nextRun) s.enabled = false;
    this.save();
  }

  private finish(s: Schedule, status: RunStatus, result?: FireResult, note?: string): void {
    const now = this.now();
    this.record({ at: now.toISOString(), scheduleId: s.id, label: s.label, status, sessionId: result?.sessionId, promptId: result?.promptId, ...(note ? { note } : {}) });
    s.pending = undefined;
    s.lastRun = now.toISOString();
    s.lastStatus = status;
    if (s.kind === "once") s.enabled = false;
    this.save();
  }

  private async fire(s: Schedule, now: Date, timetable = true): Promise<FireResult> {
    this.live.add(s.id);
    if (timetable) {
      // Move on first, so a slow or failing run cannot fire twice.
      s.pending = { firedAt: s.pending?.firedAt ?? now.toISOString() };
      s.nextRun = nextRun(s, now)?.toISOString();
      this.save();
    }
    let result: FireResult;
    try {
      result = await this.opts.fire({ ...s });
    } catch (error) {
      result = { outcome: "failed", error: (error as Error).message };
    }
    if (result.outcome === "busy") {
      this.live.delete(s.id);
      this.finish(s, "skipped", result, "The chat was busy");
      return result;
    }
    if (result.outcome === "failed" || !result.done) {
      this.live.delete(s.id);
      this.finish(s, "failed", result, result.error?.slice(0, 300));
      return result;
    }
    if (timetable) { s.pending = { firedAt: s.pending?.firedAt ?? now.toISOString(), promptId: result.promptId }; this.save(); }
    if (result.outcome === "queued") this.record({ at: now.toISOString(), scheduleId: s.id, label: s.label, status: "queued", sessionId: result.sessionId, promptId: result.promptId });
    void result.done.then((end) => {
      this.live.delete(s.id);
      const current = this.schedules.find((x) => x.id === s.id);
      if (current !== s) return;
      if (end === "cancelled" && !timetable) return;
      this.finish(current, end === "silent" ? "silent" : end === "ok" ? "ok" : end === "cancelled" ? "skipped" : "failed", result);
    }, () => {
      this.live.delete(s.id);
      const current = this.schedules.find((x) => x.id === s.id);
      if (current === s) this.finish(current, "failed", result);
    });
    return result;
  }
}
