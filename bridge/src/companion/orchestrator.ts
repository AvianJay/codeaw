import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "../util/paths.js";

const text = (max: number) => z.string().trim().min(1).max(max);
const prUrl = z.string().url().max(2048).refine(value => new URL(value).protocol === "https:");
const priority = z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)]);
const ticketFields = z.object({
  title: text(200), description: z.string().max(20_000),
  status: z.enum(["up_next", "working", "in_review", "complete", "canceled"]), priority,
  folder: text(4096).optional(), sessionId: text(300).optional(), prUrl: prUrl.optional(),
  statusUpdate: text(2000).optional(),
});
const inboxFields = z.object({
  title: text(200), summary: text(2000), details: text(20_000).optional(),
  urgency: z.enum(["blocking", "important", "low"]),
  kind: z.enum(["approval", "decision", "pr", "fyi", "freeform"]),
  options: z.array(text(500)).max(20).optional(), recommended: text(500).optional(),
  prUrl: prUrl.optional(), ticketId: text(40).optional(),
  status: z.enum(["active", "on_hold", "done"]), resolution: text(2000).optional(),
});
const runFields = z.object({
  runId: text(300), sessionId: text(300), agentId: text(100), sourceSessionId: text(300).optional(), model: text(200).optional(),
  effort: text(30).optional(), cwd: text(4096), ticketId: text(40).optional(), prompt: text(20_000),
  status: z.enum(["running", "completed", "failed", "cancelled"]),
  summary: text(20_000).optional(), prUrl: prUrl.optional(), startedAt: z.string(), endedAt: z.string().optional(),
});
const times = { createdAt: z.string(), updatedAt: z.string() };
const ticket = ticketFields.extend({ id: z.string(), ...times });
const inbox = inboxFields.extend({ id: z.string(), ...times });
const stateSchema = z.object({
  nextTicket: z.number().int().positive(), nextInbox: z.number().int().positive(),
  tickets: z.array(ticket), inbox: z.array(inbox), runs: z.array(runFields),
});
export const ticketCreate = ticketFields.partial({ status: true, priority: true }).strict();
export const ticketPatch = ticketFields.partial().strict();
export const inboxCreate = inboxFields.partial({ status: true }).strict();
export const inboxPatch = inboxFields.partial().strict();
const runCreate = runFields.omit({ status: true, summary: true, prUrl: true, startedAt: true, endedAt: true }).strict();
const runPatch = runFields.pick({ status: true, sessionId: true, summary: true, prUrl: true }).partial().strict();

export type OrchestratorTicket = z.infer<typeof ticket>;
export type InboxItem = z.infer<typeof inbox>;
export type SubAgentRun = z.infer<typeof runFields>;
type State = z.infer<typeof stateSchema>;

function existing<T>(row: T | undefined, label: string, id: string): T {
  if (!row) throw new Error(`${label} not found: ${id}`);
  return row;
}

export class OrchestratorStore {
  private readonly file: string;
  private state: State = { nextTicket: 1, nextInbox: 1, tickets: [], inbox: [], runs: [] };

  constructor(root: string) {
    this.file = path.join(root, "orchestrator.json");
    try { this.state = stateSchema.parse(JSON.parse(fs.readFileSync(this.file, "utf8"))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }

  private mutate<T>(change: (draft: State) => T): T {
    const next = structuredClone(this.state);
    const result = change(next);
    writeFileAtomic(this.file, JSON.stringify(next, null, 2));
    this.state = next;
    return structuredClone(result);
  }

  createTicket(input: z.input<typeof ticketCreate>): OrchestratorTicket {
    const fields = ticketCreate.parse(input);
    return this.mutate(state => {
      const now = new Date().toISOString();
      const row = { ...fields, status: fields.status ?? "up_next", priority: fields.priority ?? 2,
        id: `TASK-${state.nextTicket++}`, createdAt: now, updatedAt: now } satisfies OrchestratorTicket;
      state.tickets.push(row);
      return row;
    });
  }

  getTicket(id: string): OrchestratorTicket | undefined {
    return structuredClone(this.state.tickets.find(row => row.id === id));
  }

  listTickets(status?: OrchestratorTicket["status"]): OrchestratorTicket[] {
    return structuredClone(this.state.tickets.filter(row => !status || row.status === status));
  }

  updateTicket(id: string, input: z.input<typeof ticketPatch>): OrchestratorTicket {
    const patch = ticketPatch.parse(input);
    return this.mutate(state => Object.assign(existing(state.tickets.find(row => row.id === id), "Ticket", id),
      patch, { updatedAt: new Date().toISOString() }));
  }

  deleteTicket(id: string): OrchestratorTicket {
    return this.mutate(state => {
      const index = state.tickets.findIndex(row => row.id === id);
      existing(state.tickets[index], "Ticket", id);
      return state.tickets.splice(index, 1)[0]!;
    });
  }

  createInboxItem(input: z.input<typeof inboxCreate>): InboxItem {
    const fields = inboxCreate.parse(input);
    if (fields.ticketId) existing(this.getTicket(fields.ticketId), "Ticket", fields.ticketId);
    return this.mutate(state => {
      const now = new Date().toISOString();
      const row = { ...fields, status: fields.status ?? "active", id: `INBOX-${state.nextInbox++}`,
        createdAt: now, updatedAt: now } satisfies InboxItem;
      state.inbox.push(row);
      return row;
    });
  }

  listInboxItems(status?: InboxItem["status"]): InboxItem[] {
    return structuredClone(this.state.inbox.filter(row => !status || row.status === status));
  }

  updateInboxItem(id: string, input: z.input<typeof inboxPatch>): InboxItem {
    const patch = inboxPatch.parse(input);
    if (patch.ticketId) existing(this.getTicket(patch.ticketId), "Ticket", patch.ticketId);
    return this.mutate(state => Object.assign(existing(state.inbox.find(row => row.id === id), "Inbox item", id),
      patch, { updatedAt: new Date().toISOString() }));
  }

  resolveInboxItem(id: string, resolution: string): InboxItem {
    return this.updateInboxItem(id, { status: "done", resolution });
  }

  registerSubAgent(input: z.input<typeof runCreate>): SubAgentRun {
    const fields = runCreate.parse(input);
    if (fields.ticketId) existing(this.getTicket(fields.ticketId), "Ticket", fields.ticketId);
    if (this.getSubAgent(fields.runId)) throw new Error(`Sub-agent run already exists: ${fields.runId}`);
    return this.mutate(state => {
      const row = { ...fields, status: "running", startedAt: new Date().toISOString() } satisfies SubAgentRun;
      state.runs.push(row);
      return row;
    });
  }

  getSubAgent(runId: string): SubAgentRun | undefined {
    return structuredClone(this.state.runs.find(row => row.runId === runId));
  }

  listSubAgents(status?: SubAgentRun["status"]): SubAgentRun[] {
    return structuredClone(this.state.runs.filter(row => !status || row.status === status));
  }

  updateSubAgent(runId: string, input: z.input<typeof runPatch>): SubAgentRun {
    const patch = runPatch.parse(input);
    return this.mutate(state => {
      const row = existing(state.runs.find(row => row.runId === runId), "Sub-agent run", runId);
      const ends = row.status === "running" && patch.status && patch.status !== "running";
      if (row.status !== "running" && patch.status && patch.status !== row.status) {
        throw new Error("Sub-agent run already ended");
      }
      return Object.assign(row, patch, ends ? { endedAt: new Date().toISOString() } : {});
    });
  }

  contextSummary(): string {
    const inline = (value: string) => value.replace(/\s+/g, " ").slice(0, 120);
    const section = <T>(title: string, rows: T[], line: (row: T) => string) => [
      title + (rows.length > 8 ? ` (showing 8 of ${rows.length})` : ""),
      ...rows.slice(0, 8).map(line), ...(rows.length ? [] : ["- (none)"]),
    ];
    const active = this.state.tickets.filter(row => row.status !== "complete" && row.status !== "canceled")
      .sort((a, b) => a.priority - b.priority || b.updatedAt.localeCompare(a.updatedAt));
    const open = this.state.inbox.filter(row => row.status !== "done");
    return [
      ...section("Active tickets", active, row => `- ${row.id} [${row.status}] ${inline(row.title)}${row.prUrl ? " " + inline(row.prUrl) : ""}`),
      ...section("Open inbox items", open, row => `- ${row.id} [${row.urgency}/${row.status}] ${inline(row.title)}`),
      ...section("Running sub-agents", this.state.runs.filter(row => row.status === "running"),
        row => `- ${row.runId} (${row.agentId}, session ${row.sessionId})${row.ticketId ? " " + row.ticketId : ""}`),
    ].join("\n");
  }
}
