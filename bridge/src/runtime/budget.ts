import type { Config } from "../config.js";
import type { SessionMeta } from "../session/types.js";
import type { Run } from "./runs.js";
import type { Database } from "./sqlite.js";

export type Policy = NonNullable<Config["runtime"]>;
export class RuntimeDenied extends Error {}

export interface BudgetLimits {
  workers?: number;
  highWorkers?: number;
  children?: number;
  models?: number;
  minutes?: number;
}

// Children inherit the root's profile. Interactive runs and local legacy ACP
// callers are uncapped (usage-only); background, scheduled and incoming peer
// delegations keep concurrency, call and time ceilings.
function uncappedRoot(run: Run) {
  return run.kind === "interactive" || (run.kind === "delegated" && !run.parentRunId);
}

function limits(run: Run, policy: Policy): BudgetLimits {
  if (uncappedRoot(run)) return {};
  const { kind } = run;
  const scheduled = kind === "scheduled", background = scheduled || kind === "background";
  return {
    workers: background ? 1 : policy.workers ?? 2,
    highWorkers: background ? 0 : policy.highWorkers ?? 1,
    children: background ? (policy.allowBackgroundDelegation ? 1 : 0) : policy.children ?? 3,
    models: policy.modelCalls ?? (scheduled ? 8 : background ? 15 : 30),
    minutes: policy.minutes ?? (scheduled ? 10 : 30),
  };
}

/** Unknown reasoning cost occupies a high slot. A caller cannot self-declare a cheap worker. */
export function highEffort(meta: SessionMeta): boolean {
  const option = meta.configOptions?.find(o => o.category === "thought_level" || /^(reasoning_effort|effort)$/.test(o.id));
  return !/^(none|off|minimal|low|medium|standard)$/i.test(String(option?.currentValue ?? ""));
}

function profile(row: Record<string, unknown>): BudgetLimits {
  const saved = JSON.parse(String(row.profile));
  // Old profiles survive upgrades and quota pauses. Tools are usage only.
  delete saved.tools;
  return saved;
}

// Zero is an unarmed deadline, including for the lifetime of an untimed run.
function expired(row: Record<string, unknown>) {
  return Number(row.deadline) > 0 && Number(row.deadline) <= Date.now();
}

function day() {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function capacity(db: Database, id: string, high: boolean, policy: Policy, budget: string, max: BudgetLimits) {
  if (max.workers === undefined && max.highWorkers === undefined) return;
  const active = db.prepare(`SELECT a.high,a.budget FROM allocations a JOIN runs r ON r.id=a.run
    JOIN budgets b ON a.budget=b.id WHERE a.worker=1 AND a.run<>? AND
    NOT (r.state='queued' AND a.run IN (SELECT run FROM deliveries)) AND
    (r.state IN ('queued','running','waiting','cancelling') OR (r.state='interrupted' AND b.deadline>?))`).all(id, Date.now());
  const own = active.filter(r => r.budget === budget);
  if (max.workers !== undefined && (active.length >= (policy.workers ?? 2) || own.length >= max.workers)) {
    throw new RuntimeDenied("Worker concurrency limit; not queued");
  }
  if (high && max.highWorkers !== undefined && (active.filter(r => r.high).length >= (policy.highWorkers ?? 1) || own.filter(r => r.high).length >= max.highWorkers)) {
    throw new RuntimeDenied("High reasoning worker limit; not queued");
  }
}

/** Every admitted child owns one model call until it uses it or stops. */
function reserved(db: Database, budget: string, except: string) {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM allocations a JOIN runs r ON r.id=a.run
    WHERE a.budget=? AND a.run<>? AND a.reserved=1 AND r.state IN ('queued','running','waiting')`).get(budget, except)?.n);
}

/** Called in the SAME transaction as run.created. No waiting list on denial. */
export function reserve(db: Database, run: Run, parent: Run | undefined, policy: Policy, high = true, source?: string, waits = false) {
  const child = run.kind === "delegated";
  if (run.parentRunId && !run.peerSourceSessionId && (!parent || !["running", "waiting"].includes(parent.state) || parent.kind === "delegated")) {
    throw new RuntimeDenied("Parent no longer active or delegation depth exceeded");
  }
  // A legacy ACP adapter can call conversation tools outside a reported turn.
  // Such calls share a per-source/day counter bucket without ceilings.
  const legacy = child && !parent && !run.peerSourceSessionId && source;
  const budget = legacy ? `legacy:${day()}:${source}` : run.rootRunId;
  if (!parent) db.prepare("INSERT OR IGNORE INTO budgets(id,profile) VALUES (?,?)").run(budget, JSON.stringify(limits(run, policy)));
  let row = db.prepare("SELECT * FROM budgets WHERE id=?").get(budget);
  if (!row || row.cancelled || (!legacy && expired(row))) throw new RuntimeDenied("Root budget unavailable or expired");
  if (legacy && (row.deadline || Object.keys(profile(row)).length > 0)) {
    db.prepare("UPDATE budgets SET deadline=0,profile='{}' WHERE id=?").run(budget);
    row = db.prepare("SELECT * FROM budgets WHERE id=?").get(budget)!;
  }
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
    if (max.models !== undefined && Number(row.models) + reserved(db, budget, run.runId) >= max.models) {
      throw new RuntimeDenied("Root model budget exhausted; not queued");
    }
    if (max.children !== undefined && (Number(row.children) >= max.children || (policy.children !== undefined && Number(row.children) >= policy.children))) {
      throw new RuntimeDenied("Root child budget exhausted; not queued");
    }
    // A message behind a running turn takes its worker slot when it starts.
    if (!waits) capacity(db, run.runId, high, policy, budget, max);
    else if (impossible(max, policy, high)) throw new RuntimeDenied("This bridge allows no such worker; not queued");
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
  // Waiting for a provider's quota is not work. A timed root renews its clock,
  // never its counters. A local root may still have a pre-upgrade profile.
  const renew = resumed && run.rootRunId === run.runId;
  const uncapped = uncappedRoot(run);
  if (row.cancelled || (!renew && !uncapped && expired(row))) throw new RuntimeDenied("Root budget expired or cancelled");
  if (row.worker && !uncapped) capacity(db, run.runId, !!row.high, policy, String(row.id), max);
  if (uncapped && (row.deadline || Object.keys(max).length > 0)) {
    db.prepare("UPDATE budgets SET deadline=0,profile='{}' WHERE id=?").run(String(row.id));
  } else if (max.minutes !== undefined && (renew || !row.deadline)) {
    db.prepare("UPDATE budgets SET deadline=? WHERE id=?").run(Date.now() + max.minutes * 60_000, String(row.id));
  }
}

/** No worker ending would ever make room. */
function impossible(max: BudgetLimits, policy: Policy, high: boolean) {
  return (max.workers !== undefined && Math.min(policy.workers ?? 2, max.workers) < 1) ||
    (high && max.highWorkers !== undefined && Math.min(policy.highWorkers ?? 1, max.highWorkers) < 1);
}

/** Called once a run is about to dispatch, with the effort the chat really has. */
export function changeEffort(db: Database, run: Run, policy: Policy, high: boolean) {
  const row = current(db, run.runId);
  if (!row.worker || !!row.high === high) return;
  if (high && !uncappedRoot(run)) capacity(db, run.runId, true, policy, String(row.id), profile(row));
  db.prepare("UPDATE allocations SET high=? WHERE run=?").run(Number(high), run.runId);
}

/** False while other workers occupy the slots a waiting message needs. Refusals that waiting cannot change surface when it starts. */
export function hasSlot(db: Database, run: Run, policy: Policy, high: boolean): boolean {
  const row = current(db, run.runId);
  if (!row.worker) return true;
  db.prepare("UPDATE allocations SET high=? WHERE run=?").run(Number(high), run.runId);
  if (uncappedRoot(run) || row.cancelled || expired(row) || impossible(profile(row), policy, high)) return true;
  try { capacity(db, run.runId, high, policy, String(row.id), profile(row)); return true; }
  catch (error) { if (error instanceof RuntimeDenied) return false; throw error; }
}

/** Called immediately before each observable model dispatch or native tool invocation. */
export function charge(db: Database, id: string, dimension: "models" | "tools", policy: Policy, count = 1) {
  const row = current(db, id);
  if (row.cancelled || !["running", "waiting"].includes(String(row.state)) || expired(row)) throw new RuntimeDenied("Run stopped or time budget expired");
  if (!Number.isSafeInteger(count) || count < 1) throw new RuntimeDenied("Invalid usage count");
  if (dimension === "tools") return recordTools(db, id, count);
  const max = profile(row);
  if (max.models !== undefined && Number(row.models) + reserved(db, String(row.id), id) + count > max.models) {
    throw new RuntimeDenied("Root models budget exhausted");
  }
  if (row.background) {
    const today = day();
    const used = db.prepare("SELECT calls FROM background_usage WHERE day=?").get(today);
    if (Number(used?.calls ?? 0) + count > (policy.dailyBackgroundCalls ?? 100)) throw new RuntimeDenied("Daily background budget exhausted");
    db.prepare("INSERT INTO background_usage VALUES (?,?) ON CONFLICT(day) DO UPDATE SET calls=calls+excluded.calls").run(today, count);
  }
  if (row.worker) db.prepare("UPDATE allocations SET reserved=0 WHERE run=?").run(id);
  db.prepare("UPDATE budgets SET models=models+? WHERE id=?").run(count, String(row.id));
}

export function recordTools(db: Database, id: string, count: number) {
  db.prepare("UPDATE budgets SET tools=tools+? WHERE id=(SELECT budget FROM allocations WHERE run=?)").run(count, id);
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
