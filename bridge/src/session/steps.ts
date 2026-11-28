import type * as acp from "@agentclientprotocol/sdk";

type ChecklistToolKind = "steps" | "plan" | "todos";

function checklistToolKind(update: any): ChecklistToolKind | undefined {
  const raw = update?._meta?.claudeCode?.toolName ?? update?.name ?? update?.title;
  if (typeof raw !== "string") return undefined;
  let candidate = raw.trim();
  if (!candidate) return undefined;
  // Antigravity ACP titles the call "Run update_steps" while setting name "update_steps".
  if (update?._meta?.claudeCode?.toolName == null && update?.name == null) {
    candidate = candidate.replace(/^run\s+/i, "");
  }
  const normalized = candidate.split(/[.:/]/).at(-1)!.replace(/[_-]/g, "").toLowerCase();
  if (normalized === "updatesteps") return "steps";
  if (normalized === "updateplan") return "plan";
  if (normalized === "todowrite") return "todos";
  return undefined;
}

function toPlanEntry(raw: any): acp.PlanEntry | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const text = [raw.title, raw.content, raw.step].find((v) => typeof v === "string" && v.trim().length > 0);
  if (typeof text !== "string") return undefined;
  const content = text.trim();
  const rawStatus = typeof raw.status === "string" ? raw.status.trim() : "pending";
  const status: acp.PlanEntryStatus =
    rawStatus === "done" || rawStatus === "completed" || rawStatus === "skipped"
      ? "completed"
      : rawStatus === "in_progress" || rawStatus === "inProgress"
        ? "in_progress"
        : "pending";
  const extraStatus = rawStatus === "skipped" || rawStatus === "failed" ? rawStatus : undefined;
  const priority: acp.PlanEntryPriority =
    raw.priority === "high" || raw.priority === "medium" || raw.priority === "low" ? raw.priority : "medium";
  return {
    content,
    priority,
    status,
    ...(extraStatus ? { _meta: { codeaw: { status: extraStatus } } } : {}),
  };
}

export function isChecklistToolUpdate(update: any): boolean {
  return checklistToolKind(update) !== undefined;
}

/**
 * Extracts ACP `PlanEntry` items from checklist tool calls (`update_steps`,
 * `update_plan`, `TodoWrite`) emitted as ordinary `tool_call` updates.
 */
export function planEntriesFromToolUpdate(update: any, assumedKind?: ChecklistToolKind): acp.PlanEntry[] | undefined {
  const kind = checklistToolKind(update) ?? assumedKind;
  if (!kind) return undefined;
  const input = update?.rawInput;
  if (!input || typeof input !== "object") return undefined;
  const list = input[kind] ?? input.steps ?? input.plan ?? input.todos;
  if (!Array.isArray(list)) return undefined;
  const entries: acp.PlanEntry[] = [];
  for (const item of list) {
    const entry = toPlanEntry(item);
    if (entry) entries.push(entry);
  }
  return entries.length > 0 ? entries : undefined;
}

export function checklistKindOfToolUpdate(update: any): ChecklistToolKind | undefined {
  return checklistToolKind(update);
}

/** Concise one-line label for live status notifications while a checklist tool runs. */
export function checklistToolSummary(update: any): string | undefined {
  const kind = checklistToolKind(update);
  if (!kind) return undefined;
  const entries = planEntriesFromToolUpdate(update, kind);
  if (!entries) return "更新步驟";
  const active = entries.find((e) => e.status === "in_progress");
  if (active) return active.content;
  const done = entries.filter((e) => e.status === "completed").length;
  return `步驟 ${done}/${entries.length}`;
}
