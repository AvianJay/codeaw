import type { HttpDeps } from "../server/http.js";
import { concise, projectName } from "../session/work-status.js";

type Conversation = {
  sessionId: string; title: string; agentId: string; state: string; updatedAt: number;
  runId?: string; kind?: string;
};

/** A local snapshot for one authenticated device. No fan-out on the server,
 * provider startup, transcript reads or implicit PTY attachment. Responses
 * intentionally omit prompts, tool arguments, approval options and output. */
export function bridgeInbox(deps: HttpDeps, deviceId: string, bridgeId: string) {
  const { manager, store, companion, terminals } = deps;
  const conversations = new Map<string, Conversation>();
  const unavailable: string[] = [];
  const pending: { sessionId: string; requestId: string; kind: string; expiresAt: number }[] = [];
  const tasks: { id: string; title: string; state: string; updatedAt: number; last?: string }[] = [];
  try {
    const inbox = manager.inbox();
    for (const item of inbox.pending) {
      const { sessionId, requestId, kind, expiresAt } = item;
      if (typeof sessionId === "string" && typeof requestId === "string" &&
          typeof kind === "string" && typeof expiresAt === "number" && !store.isDeleted(sessionId)) {
        pending.push({ sessionId, requestId, kind, expiresAt });
      }
    }
    // One bounded ledger page for recently completed work, without scanning
    // every transcript or starting native ACP agents via session/list.
    for (const run of manager.listRuns({ all: true }).runs) {
      const { sessionId, agentId, state, updatedAt, runId, kind } = run;
      if (conversations.has(sessionId)) continue;
      const meta = store.readMeta(sessionId);
      if (!meta || !deps.registry.has(agentId)) continue;
      const title = concise(meta.title) || (meta.projectless ? agentId : projectName(meta.cwd));
      conversations.set(sessionId, { sessionId, title, agentId, state, updatedAt, runId, kind });
    }
  } catch {
    unavailable.push("runtime");
  }
  // Running sessions are not limited to the recent page. Live state wins.
  for (const activity of manager.activitySnapshots()) {
    const { sessionId, agentId, state, turnStartedAt, completedTurn, work } = activity;
    if (store.isDeleted(sessionId) || (state === "idle" && !completedTurn)) continue;
    const previous = conversations.get(sessionId);
    if (state === "idle" && previous) continue;
    conversations.set(sessionId, {
      ...previous, sessionId, agentId, title: concise(activity.title) || work.project,
      state: state === "idle" ? work.phase : state,
      updatedAt: turnStartedAt ?? completedTurn?.endedAt ?? previous?.updatedAt ?? 0,
    });
  }
  try {
    for (const task of companion?.tasks.list() ?? []) {
      if (task.state === "archived") continue;
      const last = task.history[0];
      tasks.push({
        id: task.id, title: concise(task.label), updatedAt: last?.at ?? task.createdAt,
        state: last?.status === "running" ? "running" : companion?.config.paused ? "paused" : task.state,
        last: last?.status,
      });
    }
  } catch {
    unavailable.push("tasks");
  }
  const tabs: { terminalId: string; shell: string; project: string; backend: string }[] = [];
  try {
    for (const { terminalId, shell, cwd, backend, exited } of terminals.list(deviceId).terminals) {
      if (!exited) tabs.push({ terminalId, shell, project: projectName(cwd), backend });
    }
  } catch {
    unavailable.push("terminals");
  }
  return {
    bridgeId, unavailable, pending, tasks,
    conversations: [...conversations.values()].sort((a, b) => b.updatedAt - a.updatedAt),
    terminals: tabs,
  };
}
