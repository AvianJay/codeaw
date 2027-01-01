import crypto from "node:crypto";
import { ToolError } from "../mcp/tools.js";
import type { Deliveries, Question } from "../runtime/deliveries.js";
import type { BridgeSession, ClientHandle } from "./manager.js";
import { withCodeawMeta, type CodeawEvent } from "./types.js";

export interface AskOptions {
  choices?: string[];
  /** Also accept text that is none of the choices. */
  allowCustom?: boolean;
  /** Accept several of the choices. */
  multiple?: boolean;
}

export interface BackgroundAsk extends AskOptions {
  responseDelivery: "auto" | "after_turn";
  expiresInMinutes: number;
}

export const MAX_OPEN_QUESTIONS = 10;
export const QUESTION_MINUTES = { default: 7 * 24 * 60, min: 5, max: 30 * 24 * 60 };
const MAX_ANSWER = 2000;

/** The flat form every paired app already renders. */
export function questionForm(sessionId: string, question: string, o: AskOptions) {
  const title = "回答";
  const answer = !o.choices ? { type: "string", title, minLength: 1, maxLength: MAX_ANSWER }
    : o.multiple ? { type: "array", title, items: { type: "string", enum: o.choices } }
    : { type: "string", title, enum: o.choices, ...(o.allowCustom ? { maxLength: MAX_ANSWER, _meta: { codeaw: { allowCustom: true } } } : {}) };
  return { sessionId, mode: "form" as const, message: question,
    requestedSchema: { type: "object" as const, properties: { answer }, required: ["answer"] } };
}

/** The answer in a submitted form, or undefined when it is not one the question allows. */
export function readAnswer(form: Record<string, any>, content: unknown): string | string[] | undefined {
  const field = form.requestedSchema?.properties?.answer;
  const value = (content as Record<string, unknown> | undefined)?.answer;
  if (field?.type === "array") {
    return Array.isArray(value) && value.length > 0 && new Set(value).size === value.length && value.every(v => field.items.enum.includes(v))
      ? value as string[] : undefined;
  }
  if (typeof value !== "string" || !value.trim() || value.length > MAX_ANSWER) return undefined;
  return !field?.enum || field.enum.includes(value) || field._meta?.codeaw?.allowCustom ? value : undefined;
}

/** What the agent reads. It names the question, since the chat may have moved on to something else. */
export function answerText(q: Question): string {
  const head = q.state === "answered" ? "[User answered a previous question]"
    : q.state === "declined" ? "[User declined to answer a previous question]" : "[User dismissed a previous question]";
  const answer = q.state === "answered" ? (Array.isArray(q.answer) ? q.answer.join(", ") : q.answer)
    : "(none; this is not consent to any option)";
  return `${head}\nQuestion: ${q.question}\nAnswer: ${answer}\nQuestion ID: ${q.id}`;
}

/** Also used when a crash separated the SQLite decision from its transcript event. */
export function resolutionEvent(q: Question): CodeawEvent {
  const action = q.state === "answered" ? "accept" : q.state === "declined" ? "decline" : "cancel";
  return { type: "elicitation_resolved", requestId: q.id, action, by: q.by, ...(q.state === "answered" ? { answer: q.answer } : {}), ...(q.state === "expired" ? { expired: true } : {}) };
}

interface Hooks {
  session(id: string): BridgeSession | undefined;
  event(s: BridgeSession, event: CodeawEvent): void;
  changed(s: BridgeSession): void;
  push(s: BridgeSession, title: string, relevant: () => boolean): void;
  /** Hands a settled question to the agent. */
  deliver(s: BridgeSession, q: Question): void;
}

/**
 * Questions that do not hold up the turn that asked them. They are kept apart from a chat's
 * pending requests, so nothing that waits for those (turns, settings, other questions,
 * permissions, closing an idle chat) waits for these. Apps answer them like any other form.
 */
export class Questions {
  private readonly open = new Map<string, { q: Question; dispatched: Map<string, AbortController> }>();

  constructor(private readonly store: Deliveries, private readonly hooks: Hooks) {}

  /** Takes up the questions a previous run of the bridge left open. */
  restore(): void {
    for (const q of this.store.questions()) this.open.set(q.id, { q, dispatched: new Map() });
  }

  count(sessionId: string): number { return this.of(sessionId).length; }

  isOpen(id: string): boolean { return this.open.has(id); }

  of(sessionId: string): Question[] {
    return [...this.open.values()].filter(o => o.q.sessionId === sessionId).map(o => o.q);
  }

  all(): Question[] { return [...this.open.values()].map(o => o.q); }

  ask(s: BridgeSession, question: string, o: BackgroundAsk, asked: Pick<Question, "promptId" | "runId" | "delegation">): Question {
    const open = this.of(s.id);
    if (open.length >= MAX_OPEN_QUESTIONS) throw new ToolError(`This chat already has ${open.length} unanswered questions. Cancel the ones you no longer need with user_questions`);
    const same = open.find(q => q.question === question);
    if (same) throw new ToolError(`You already asked this; it is still unanswered (questionId ${same.id})`);
    const now = Date.now();
    const q: Question = {
      id: "q_" + crypto.randomUUID(), sessionId: s.id, state: "pending", createdAt: now, expiresAt: now + o.expiresInMinutes * 60_000,
      question, request: questionForm(s.id, question, o), responseDelivery: o.responseDelivery, ...asked,
    };
    if (!this.store.addQuestion(q)) throw new ToolError("The question could not be saved; nothing was asked");
    this.open.set(q.id, { q, dispatched: new Map() });
    this.announce(s, q);
    for (const c of s.subscribers) this.dispatch(q.id, c);
    this.hooks.changed(s);
    this.hooks.push(s, question, () => this.open.has(q.id));
    return q;
  }

  private params(q: Question): Record<string, any> {
    return withCodeawMeta(q.request as any, { requestId: q.id, questionId: q.id, revision: 1, expiresAt: q.expiresAt, runId: q.runId, async: true, background: true });
  }

  /** Writes the card of an open question; also after a chat's log was rebuilt. */
  announce(s: BridgeSession, q: Question): void {
    this.hooks.event(s, { type: "elicitation_request", requestId: q.id, request: this.params(q) as any });
  }

  attach(s: BridgeSession, c: ClientHandle): void {
    for (const q of this.of(s.id)) this.dispatch(q.id, c);
  }

  detach(sessionId: string, clientId: string): void {
    for (const { q, dispatched } of this.open.values()) {
      if (q.sessionId !== sessionId) continue;
      dispatched.get(clientId)?.abort();
      dispatched.delete(clientId);
    }
  }

  private dispatch(id: string, c: ClientHandle, validationError?: string): void {
    const entry = this.open.get(id);
    if (!entry || entry.dispatched.has(c.id)) return;
    const abort = new AbortController();
    entry.dispatched.set(c.id, abort);
    const params = this.params(entry.q);
    if (validationError) {
      params.message = `${entry.q.question}\n\n${validationError}`;
      params._meta.codeaw.validationError = validationError;
    }
    c.request<any>("elicitation/create", params, abort.signal).then(answer => {
      if (abort.signal.aborted) return;
      entry.dispatched.delete(c.id);
      // A screen that closes answers with nothing; the question stays open.
      if (!["accept", "decline", "cancel"].includes(answer?.action)) return;
      try { this.answer(id, answer.action, answer.content, c); }
      catch {
        if (this.open.get(id) !== entry || !this.hooks.session(entry.q.sessionId)?.subscribers.has(c)) return;
        const message = typeof answer.content?.answer === "string" && answer.content.answer.length > MAX_ANSWER
          ? `回答最多 ${MAX_ANSWER} 個字元，請縮短後再送出。` : "回答未送出，請確認選項後重試。";
        // Do not log rejected input or broadcast it to other devices. Avoid an infinite
        // exchange with an old client that automatically submits the same invalid form.
        if (!validationError) this.dispatch(id, c, message);
        else void c.notify("_codeaw/event", { sessionId: entry.q.sessionId, event: { type: "error", message: `${message}請重新開啟對話填答。` } });
      }
    }, () => { if (entry.dispatched.get(c.id) === abort) entry.dispatched.delete(c.id); });
  }

  answer(id: string, action: "accept" | "decline" | "cancel", content: unknown, by?: { id: string; deviceName: string }): Question {
    const entry = this.open.get(id);
    if (!entry) throw new ToolError("This question is no longer open");
    const session = this.hooks.session(entry.q.sessionId);
    if (!session) throw new ToolError("The chat is unavailable or being deleted; the answer was not accepted");
    if (entry.q.expiresAt <= Date.now()) {
      this.close(id, "expired");
      throw new ToolError("This question has expired");
    }
    const answer = action === "accept" ? readAnswer(entry.q.request, content) : undefined;
    if (action === "accept" && answer === undefined) throw new ToolError("Choose one of the offered answers");
    const q = this.store.settleQuestion(id, {
      state: action === "accept" ? "answered" : action === "decline" ? "declined" : "cancelled",
      answer, by: by?.deviceName, answerPromptId: crypto.randomUUID(), ...(action === "cancel" ? { reason: "user" } : { delivery: "waiting" }),
      // Recovery can see this settlement before deliverAnswer creates a queued run.
      ...(action !== "cancel" && session.turn?.limitedStop ? { answerHold: "failed" } : {}),
    });
    if (!q) throw new ToolError("This question was already answered or withdrawn");
    const s = this.finish(entry, q, by?.id);
    if (s) this.hooks.deliver(s, q);
    return q;
  }

  /** Ends a question without an answer. */
  close(id: string, state: "cancelled" | "expired", reason?: string): Question | undefined {
    const entry = this.open.get(id);
    const q = entry && this.store.settleQuestion(id, { state, reason });
    if (entry && q) this.finish(entry, q);
    return q;
  }

  /** Only publish the rows already settled by the stop transaction. */
  withdrawn(questions: Question[]): void {
    for (const q of questions) {
      const entry = this.open.get(q.id);
      if (entry) this.finish(entry, q);
    }
  }

  /** The chat is being deleted; its rows go with its runs. */
  forget(sessionId: string): void {
    for (const { q, dispatched } of [...this.open.values()]) {
      if (q.sessionId !== sessionId) continue;
      for (const abort of dispatched.values()) abort.abort();
      this.open.delete(q.id);
    }
  }

  sweep(now = Date.now()): void {
    for (const { q } of [...this.open.values()]) if (q.expiresAt <= now) this.close(q.id, "expired");
  }

  private finish(entry: { q: Question; dispatched: Map<string, AbortController> }, q: Question, by?: string): BridgeSession | undefined {
    this.open.delete(q.id);
    for (const [client, abort] of entry.dispatched) if (client !== by) abort.abort();
    entry.dispatched.clear();
    const s = this.hooks.session(q.sessionId);
    if (!s) return undefined;
    this.hooks.event(s, resolutionEvent(q));
    this.hooks.changed(s);
    return s;
  }
}
