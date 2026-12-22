import type { Config } from "../config.js";
import type { SessionMeta } from "../session/types.js";
import type { Run } from "./runs.js";
import type { Database } from "./sqlite.js";

export type Policy = NonNullable<Config["runtime"]>;
export class RuntimeDenied extends Error {}

function limits(kind: Run["kind"], policy: Policy) {
  const scheduled = kind === "scheduled", background = scheduled || kind === "background";
  return {
    workers: background ? 1 : policy.workers ?? 2,
    highWorkers: background ? 0 : policy.highWorkers ?? 1,
    children: background ? (policy.allowBackgroundDelegation ? 1 : 0) : policy.children ?? 3,
    models: policy.modelCalls ?? (scheduled ? 8 : background ? 15 : 30),
    tools: policy.toolCalls ?? (scheduled ? 12 : background ? 25 : 50),
    minutes: policy.minutes ?? (scheduled ? 10 : 30),
  };
}

/** Unknown reasoning cost occupies a high slot. A caller cannot self-declare a cheap worker. */
export function highEffort(meta: SessionMeta): boolean {
  const option = meta.configOptions?.find(o => o.category === "thought_level" || /^(reasoning_effort|effort)$/.test(o.id));
  return !/^(none|off|minimal|low|medium|standard)$/i.test(String(option?.currentValue ?? ""));
}

function profile(row: Record<string, unknown>): ReturnType<typeof limits> {
  return JSON.parse(String(row.profile));
}

function day() {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function capacity(db: Database, id: string, high: boolean, policy: Policy, budget: string, max: ReturnType<typeof limits>) {
  const active = db.prepare(`SELECT a.high,a.budget FROM allocations a JOIN runs r ON r.id=a.run
    JOIN budgets b ON a.budget=b.id WHERE a.worker=1 AND a.run<>? AND
    (r.state IN ('queued','running','waiting','cancelling') OR (r.state='interrupted' AND b.deadline>?))`).all(id, Date.now());
  const own = active.filter(r => r.budget === budget);
  if (active.length >= (policy.workers ?? 2) || own.length >= max.workers) throw new RuntimeDenied("Worker concurrency limit; not queued");
  if (high && (active.filter(r => r.high).length >= (policy.highWorkers ?? 1) || own.filter(r => r.high).length >= max.highWorkers)) {
    throw new RuntimeDenied("High reasoning worker limit; not queued");
  }
}

/** Every admitted child owns one model call until it uses it or stops. */
function reserved(db: Database, budget: string, except: string) {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM allocations a JOIN runs r ON r.id=a.run
    WHERE a.budget=? AND a.run<>? AND a.reserved=1 AND r.state IN ('queued','running','waiting')`).get(budget, except)?.n);
}

/** Called in the SAME transaction as run.created. No waiting list on denial. */
export function reserve(db: Database, run: Run, parent: Run | undefined, policy: Policy, high = true, source?: string) {
  const child = run.kind === "delegated";
  if (run.parentRunId && !run.peerSourceSessionId && (!parent || !["running", "waiting"].includes(parent.state) || parent.kind === "delegated")) {
    throw new RuntimeDenied("Parent no longer active or delegation depth exceeded");
  }
  // A legacy ACP adapter can call conversation tools outside a reported turn.
  // Such calls share a bounded bucket per source/day, not a fresh budget per call.
  const legacy = child && !parent && !run.peerSourceSessionId && source;
  const budget = legacy ? `legacy:${day()}:${source}` : run.rootRunId;
  if (legacy) {
    // The daily counters survive idle gaps. The wall clock applies to a burst,
    // not to every subsequent request for the rest of the day.
    db.prepare(`UPDATE budgets SET deadline=0 WHERE id=? AND deadline<=? AND NOT EXISTS
      (SELECT 1 FROM allocations a JOIN runs r ON r.id=a.run WHERE a.budget=? AND r.state IN ('queued','running','waiting','cancelling'))`)
      .run(budget, Date.now(), budget);
  }
  if (!parent) db.prepare("INSERT OR IGNORE INTO budgets(id,profile) VALUES (?,?)").run(budget, JSON.stringify(limits(run.kind, policy)));
  const row = db.prepare("SELECT * FROM budgets WHERE id=?").get(budget);
  if (!row || row.cancelled || (row.deadline && Number(row.deadline) <= Date.now())) throw new RuntimeDenied("Root budget unavailable or expired");
  const direct = run.kind === "scheduled" && !!run.taskId && run.agentId !== "companion";
  if (direct) {
    if (!policy.allowBackgroundDelegation) throw new RuntimeDenied("Background workers disabled");
    capacity(db, run.runId, high, policy, budget, profile(row));
  }
  if (child) {
    const max = profile(row);
    if ((parent?.kind === "background" || parent?.kind === "scheduled") && !policy.allowBackgroundDelegation) {
      throw new RuntimeDenied("Background delegation disabled");
    }
    if (Number(row.models) + reserved(db, budget, run.runId) >= max.models) throw new RuntimeDenied("Root model budget exhausted; not queued");
    if (Number(row.children) >= max.children || Number(row.children) >= (policy.children ?? 3)) throw new RuntimeDenied("Root child budget exhausted; not queued");
    capacity(db, run.runId, high, policy, budget, max);
    db.prepare("UPDATE budgets SET children=children+1 WHERE id=?").run(budget);
  }
  const kind = parent?.kind ?? run.kind;
  db.prepare("INSERT INTO allocations(run,budget,parent,high,worker,background,reserved) VALUES (?,?,?,?,?,?,?)")
    .run(run.runId, budget, parent?.runId ?? "", Number(child && high), Number(child || direct), Number(kind === "scheduled" || kind === "background"), Number(child));
}

function current(db: Database, id: string) {
  const row = db.prepare(`SELECT b.*,a.background,a.worker,a.high,r.state FROM allocations a
    JOIN budgets b ON b.id=a.budget JOIN runs r ON r.id=a.run WHERE a.run=?`).get(id);
  if (!row) throw new RuntimeDenied("Missing runtime allocation");
  return row;
}

export function budgetView(db: Database, id: string) {
  // Schema 1 recorded no counters. Don't invent a budget for historical work.
  if (!db.prepare("SELECT 1 FROM allocations WHERE run=?").get(id)) return undefined;
  const row = current(db, id);
  const { children, models, tools, tokens, deadline, reports, unknown } = row;
  return { children, models, tools, tokens, deadline, limits: profile(row),
    usage: !reports ? "unknown" : unknown || Number(reports) < Number(models) ? "partial" : "reported" };
}

export function startAttempt(db: Database, run: Run, policy: Policy, resumed = false) {
  const row = current(db, run.runId), max = profile(row);
  // Waiting for a provider's quota is not work. A paused root comes back with the calls
  // it already spent and a new time limit: under the old one, no wait longer than the
  // limit itself could ever resume.
  const renew = resumed && run.rootRunId === run.runId;
  if (row.cancelled || (!renew && row.deadline && Number(row.deadline) <= Date.now())) throw new RuntimeDenied("Root budget expired or cancelled");
  if (row.worker) capacity(db, run.runId, !!row.high, policy, String(row.id), max);
  if (renew || !row.deadline) db.prepare("UPDATE budgets SET deadline=? WHERE id=?").run(Date.now() + max.minutes * 60_000, String(row.id));
}

/** Called immediately before each observable model dispatch or native tool invocation. */
export function charge(db: Database, id: string, dimension: "models" | "tools", policy: Policy, count = 1) {
  const row = current(db, id);
  if (row.cancelled || !["running", "waiting"].includes(String(row.state)) || Number(row.deadline) <= Date.now()) throw new RuntimeDenied("Run stopped or time budget expired");
  const held = dimension === "models" ? reserved(db, String(row.id), id) : 0;
  if (!Number.isSafeInteger(count) || count < 1 || Number(row[dimension]) + held + count > profile(row)[dimension]) throw new RuntimeDenied(`Root ${dimension} budget exhausted`);
  if (row.background && dimension === "models") {
    const today = day();
    const used = db.prepare("SELECT calls FROM background_usage WHERE day=?").get(today);
    if (Number(used?.calls ?? 0) + count > (policy.dailyBackgroundCalls ?? 100)) throw new RuntimeDenied("Daily background budget exhausted");
    db.prepare("INSERT INTO background_usage VALUES (?,?) ON CONFLICT(day) DO UPDATE SET calls=calls+excluded.calls").run(today, count);
  }
  if (dimension === "models" && row.worker) db.prepare("UPDATE allocations SET reserved=0 WHERE run=?").run(id);
  db.prepare(`UPDATE budgets SET ${dimension}=${dimension}+? WHERE id=?`).run(count, String(row.id));
}

export function report(db: Database, id: string, tokens?: number) {
  const known = typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens > 0;
  db.prepare(`UPDATE budgets SET tokens=tokens+?,reports=reports+?,unknown=unknown+?
    WHERE id=(SELECT budget FROM allocations WHERE run=?)`).run(known ? tokens : 0, Number(known), Number(!known), id);
}

export function providerFailure(message: string) {
  if (/unauthori[sz]ed|authentication|invalid api key|\b40[13]\b/i.test(message)) return "auth";
  if (/context (length|window)|too many tokens|context_length_exceeded/i.test(message)) return "context";
  if (/overloaded|capacity|temporarily unavailable|\b50[23]\b/i.test(message)) return "overload";
  if (/quota|insufficient (?:credit|balance)|usage limit|resource[_ ]exhausted|\u914d\u984d|\u984d\u5ea6|\u7528\u91cf|\u8d85\u904e\u4e0a\u9650/i.test(message)) return "quota";
  if (/rate[ _-]?limit|\b429\b|too many requests|\u9650\u6d41/i.test(message)) return "rate_limit";
  return "provider";
}
