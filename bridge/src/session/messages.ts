import { ToolError } from "../mcp/tools.js";
import { parentToolCallId } from "./subagent.js";
import { codeawMeta, type LogEntry } from "./types.js";

/**
 * A readable view of a chat's log: whole messages instead of streaming chunks.
 *
 * Everything is derived from the append-only log, so a position in the log (entry index and
 * offset inside that entry's text) is an exact cursor: reading on from it returns what was
 * added since, including text added to a message that was already partly read.
 */

export interface MessageQuery {
  cursor?: string;
  order?: "latest" | "oldest";
  limit?: number;
  maxChars?: number;
  role?: "all" | "user" | "assistant";
  /** Only the turn this prompt started (and what was inserted into it). */
  promptId?: string;
  finalOnly?: boolean;
  tools?: "none" | "summary";
}

export const MESSAGE_LIMIT = { default: 20, max: 100 };
export const MESSAGE_CHARS = { default: 16_000, min: 500, max: 40_000 };
export const isMessageCursor = (value?: string) => /^[bmft]:/.test(value ?? "");
/** Older messages in a page are cut sooner than the newest, which is usually the one wanted. */
const OLDER_SHARE = 4;
const MIN_PART = 400;
const MAX_TOOLS = 8;
const MAX_TOOL_CHARS = 400;

interface Tool { label: string; kind?: string; status?: string; changed?: boolean }

interface Message {
  ordinal: number;
  role: "user" | "assistant" | "activity";
  turn?: string;
  parts: string[];
  length: number;
  attachments: number;
  tools: Tool[];
  /** All of a user message read back from the agent's own history, including what the harness put in. */
  raw?: string;
  /** Text of it that is not shown, because it is, or may turn out to be, such an addition. */
  withheld?: boolean;
  /** The part of that which is harmless if nothing follows. */
  tail?: string;
  /** Half a character that arrived at the end of a chunk; it is shown with its other half. */
  half?: string;
  from?: "agent" | "schedule" | "bridge";
  answerTo?: string;
  uncertain?: boolean;
}

/** Something added to the view by the log entry at `at`. `start` is its offset in the message. */
interface Unit {
  at: number; message: Message; start: number; text: string; attachment?: boolean;
  /** Identity is stable across updates, but each log position has its own status. */
  tool?: { key: Tool; snapshot: Tool };
}

interface Turn { last?: Message; toolAfter: boolean; ended?: string; final?: Message; finalAt?: number }

interface Waiting { parts: string[]; attachments: number; meta: Record<string, any>; target?: string }

// What agents add to a user message in their own history. Matches the list in PR #23's text.ts.
const HIDDEN = ("codeaw-memory|system-reminder|environment_context|user_instructions|permissions instructions|collaboration_mode|" +
  "skills_instructions|apps_instructions|plugins_instructions|recommended_plugins|INSTRUCTIONS|local-command-caveat|" +
  "local-command-stdout|command-message|command-name|command-args|ide_opened_file|ide_selection|turn_aborted|" +
  "task-notification|ADDITIONAL_METADATA|EPHEMERAL_MESSAGE|user_information|codeaw-subagents").split("|");

const AGENTS = "# AGENTS.md instructions for ";

/**
 * Text without `<tag …>…</tag>` blocks. A block may still be arriving, so what follows an open tag, or
 * could be the beginning of one, is `withheld`; what is returned only ever grows as `text` does.
 */
export function withoutHidden(text: string): { text: string; withheld: boolean; tail?: string } {
  const open = new RegExp(`<(${HIDDEN.join("|")})(?![\\w-])[^<>]{0,2000}>`, "g");
  let out = "", from = 0, withheld = false, harmless: string | undefined;
  for (let m = open.exec(text); m; m = open.exec(text)) {
    out += text.slice(from, m.index);
    // The block ends where as many of its kind were closed as opened.
    const edge = new RegExp(`<(/?)${m[1]}(?![\\w-])[^<>]{0,2000}>`, "g");
    edge.lastIndex = open.lastIndex;
    let depth = 1;
    for (let e = edge.exec(text); e; e = edge.exec(text)) if ((depth += e[1] ? -1 : 1) === 0) break;
    if (depth) { from = text.length; withheld = true; break; }
    from = open.lastIndex = edge.lastIndex;
  }
  let rest = text.slice(from);
  const start = rest.lastIndexOf("<"), tail = start < 0 ? "" : rest.slice(start);
  if (tail && !tail.includes(">") && tail.length < 2100 && HIDDEN.some(tag => `<${tag}`.startsWith(tail) || (tail.startsWith(`<${tag}`) && !/[\w-]/.test(tail[tag.length + 1])))) {
    rest = rest.slice(0, start);
    withheld = true;
    harmless = tail;
  }
  out = (out + rest).replace(/(?<=^|\n)# AGENTS\.md instructions for [^\n]*\n/g, "");
  const line = out.slice(out.lastIndexOf("\n") + 1);
  if (line && (AGENTS.startsWith(line) || line.startsWith(AGENTS))) {
    out = out.slice(0, out.length - line.length);
    withheld = true;
    harmless = line.startsWith(AGENTS) ? undefined : line + (harmless ?? "");
  }
  return { text: out, withheld, tail: harmless };
}

const VERBS: Record<string, string> = { read: "Read", edit: "Edit", delete: "Delete", move: "Move", search: "Search", fetch: "Fetch", think: "Think" };

/**
 * What a tool call was about. A title is free text that may hold a whole command line, a search or a
 * password being typed, so this uses only what is known to be a file, a program or the name of a tool.
 */
function toolLabel(u: any): string | undefined {
  const input = u.rawInput, kind = u.kind;
  if (kind === "execute") {
    const command = Array.isArray(input?.command) ? input.command[0] : input?.command;
    const program = typeof command === "string" ? /^["']?(?:[^\s"'=]*[\\/])?([\w.+-]{1,40})["']?(?=\s|$)/.exec(command)?.[1] : undefined;
    return program ? `Run ${program}` : "Run a command";
  }
  if (["read", "edit", "delete", "move"].includes(kind)) {
    const files = (Array.isArray(u.locations) ? u.locations : []).map((l: any) => l?.path).filter((p: unknown): p is string => typeof p === "string");
    return [VERBS[kind], files[0]?.slice(-120), files.length > 1 ? `+${files.length - 1}` : ""].filter(Boolean).join(" ");
  }
  const name = [u._meta?.claudeCode?.toolName, input?.server && input?.tool ? `${input.server}.${input.tool}` : undefined, /^mcp(?:__|\.)/.test(u.title ?? "") ? u.title : undefined]
    .find(n => typeof n === "string" && /^[\w.:-]{1,80}$/.test(n));
  return name ?? VERBS[kind];
}

/** Codeaw's own tools that only present something; a call after the answer does not make it a progress note. */
const PRESENTS = /codeaw[._]+(?:mcp[._]+)?(?:show_files|suggest_replies|notify|show_plan|ask_user)\b/;

const high = (text: string, end = text.length) => {
  const code = text.charCodeAt(end - 1);
  return code >= 0xd800 && code <= 0xdbff;
};

/** The newest labels that fit. Nothing from a command's arguments or the tool's raw output. */
function toolSummary(tools: Tool[], room: number): string[] {
  const shown: string[] = [];
  for (let i = tools.length - 1; i >= 0 && shown.length < MAX_TOOLS && room > 0; i--) {
    const t = tools[i];
    const status = t.status && (/^(pending|in_progress|failed)$/.test(t.status) || (t.changed && t.status === "completed"));
    const label = status ? `${t.label} [${t.status}]` : t.label;
    if (label.length > room && shown.length) break;
    const end = label.length > room && high(label, room) ? room - 1 : room;
    shown.unshift(label.slice(0, end));
    room -= label.length;
  }
  return shown;
}

export class MessageIndex {
  readonly messages: Message[] = [];
  private readonly units: Unit[] = [];
  private readonly finals: Unit[] = [];
  private readonly byKey = new Map<string, Message>();
  private readonly waiting = new Map<string, Waiting>();
  private readonly toolsById = new Map<string, { tool: Tool; group: Message }>();
  /** Sparse updates may omit the parent of a previously attributed child tool. */
  private readonly childTools = new Set<string>();
  private readonly turns = new Map<string, Turn>();
  private current?: string;
  private currentRun?: string;
  private lastEnded?: string;
  /** The assistant message being written now, if the latest activity of the turn is its text. */
  private writing?: Message;
  private next = 0;
  /** The message last read back from an agent's history; more of it may follow. */
  private importing?: Message;

  /** Takes in what was appended since the last call. */
  feed(entries: LogEntry[]): this {
    for (; this.next < entries.length; this.next++) this.entry(entries[this.next], this.next);
    return this;
  }

  private push(role: Message["role"], turn: string | undefined): Message {
    const message: Message = { ordinal: this.messages.length, role, turn, parts: [], length: 0, attachments: 0, tools: [] };
    this.messages.push(message);
    return message;
  }

  private add(message: Message, at: number, text: string): void {
    if (message.raw !== undefined) {
      message.raw += text;
      const shown = withoutHidden(message.raw);
      message.withheld = shown.withheld || undefined;
      message.tail = shown.tail;
      this.importing = message;
      text = shown.text.slice(message.length + (message.half?.length ?? 0));
    }
    if (message.half) { text = message.half + text; message.half = undefined; }
    if (high(text)) { message.half = text.slice(-1); text = text.slice(0, -1); }
    if (!text) return;
    this.units.push({ at, message, start: message.length, text });
    message.parts.push(text);
    message.length += text.length;
  }

  private attachment(message: Message, at: number): void {
    message.attachments++;
    this.units.push({ at, message, start: message.length, text: "", attachment: true });
  }

  /** Nothing more of a message comes, so the beginning of a tag in it was none. */
  private finish(at: number, next?: Message): void {
    const message = this.importing;
    if (!message || message === next) return;
    this.importing = undefined;
    const { tail } = message;
    if (!tail) return;
    const { raw } = message;
    message.raw = message.tail = message.withheld = undefined;
    this.add(message, at, tail);
    message.raw = raw;
  }

  private turn(id: string): Turn {
    let turn = this.turns.get(id);
    if (!turn) this.turns.set(id, turn = { toolAfter: false });
    return turn;
  }

  private entry(e: LogEntry, at: number): void {
    // Notices such as usage can come in the middle of a message; these cannot.
    if (this.importing && (e.kind === "event" ? e.event.type === "state" : /^(agent_(message|thought)_chunk|tool_call(_update)?)$/.test(e.update.sessionUpdate))) this.finish(at);
    if (e.kind === "event") {
      const event = e.event;
      if (event.type === "dequeued") {
        if (event.cancelled) this.waiting.delete(event.promptId);
        else this.start(event.promptId, event.promptId, at);
      } else if (event.type === "prompt_receipt" && event.status === "read") {
        this.start(event.promptId, this.waiting.get(event.promptId)?.target ?? this.current ?? event.promptId, at);
      } else if (event.type === "state") {
        // A managed desktop turn starts under the Bridge prompt ID. The owner
        // subsequently publishes its native ID for the same run, including a
        // native completion just before the managed prompt itself completes.
        const sameDesktopRun = event.connection === "desktop" && event.runId && event.runId === this.currentRun;
        const turnId = sameDesktopRun ? this.current : event.turnPromptId;
        // Native async forms can outlive the turn, leaving the chat at requires_action.
        if (event.state === "idle" || (event.completedTurn && !sameDesktopRun)) this.end(event.stopReason, event.completedTurn?.promptId ?? this.current, at);
        if (event.state !== "idle" && turnId && turnId !== event.completedTurn?.promptId && turnId !== this.current) {
          this.start(turnId, turnId, at);
          this.current = turnId;
          this.currentRun = event.runId;
          this.writing = undefined;
          this.turn(this.current);
        }
      }
      return;
    }
    const u = e.update as any;
    if (parentToolCallId(u)) {
      if (u.toolCallId) this.childTools.add(u.toolCallId);
      return;
    }
    switch (u.sessionUpdate) {
      case "user_message_chunk": return this.user(u, at);
      case "agent_thought_chunk": this.writing = undefined; return;
      case "agent_message_chunk": {
        const meta = codeawMeta(u);
        const turnId = typeof meta.turnPromptId === "string" ? meta.turnPromptId : this.current;
        const key = `a:${turnId ?? ""}:${meta.mid ?? `seq${e.seq}`}`;
        const text = u.content?.type === "text" && typeof u.content.text === "string" ? u.content.text : undefined;
        if (text === "") return; // A trailing empty chunk is not an answer after a tool.
        let message = this.byKey.get(key);
        if (!message) this.byKey.set(key, message = this.push("assistant", turnId));
        if (text === undefined) this.attachment(message, at);
        else this.add(message, at, text);
        this.writing = this.current ? message : undefined;
        if (turnId) {
          const turn = this.turn(turnId);
          turn.last = message;
          turn.toolAfter = false;
        }
        return;
      }
      case "tool_call":
      case "tool_call_update": {
        if (u.sessionUpdate === "tool_call") this.childTools.delete(u.toolCallId);
        else if (this.childTools.has(u.toolCallId)) return;
        const prior = this.toolsById.get(u.toolCallId);
        // Some adapters restart their call IDs at t1 each turn. Keep the prior
        // group's object intact; only an update can refer back to the old call.
        const known = u.sessionUpdate === "tool_call" && prior?.group.turn !== this.current ? undefined : prior;
        const label = toolLabel(known ? { kind: known.tool.kind, ...u } : u);
        if (known) {
          const { tool, group } = known;
          // An update may hold less than the call itself did.
          if (label && !tool.label.startsWith(label) && (u.rawInput || u.locations?.length || u.kind)) tool.label = label;
          if (typeof u.kind === "string") tool.kind = u.kind;
          if (u.status && u.status !== tool.status) {
            tool.status = u.status;
            tool.changed = true;
            this.units.push({ at, message: group, start: 0, text: "", tool: { key: tool, snapshot: { ...tool } } });
          }
          return;
        }
        const tool: Tool = { label: label ?? "Tool", kind: u.kind ?? undefined, status: u.status ?? undefined };
        this.writing = undefined;
        const input = u.rawInput;
        const name = [u._meta?.claudeCode?.toolName, u.title, input?.server === "codeaw" ? `codeaw.${input.tool}` : ""].join(" ");
        if (this.current && !PRESENTS.test(name)) this.turn(this.current).toolAfter = true;
        let group = this.messages.at(-1);
        if (group?.role !== "activity" || group.turn !== this.current) group = this.push("activity", this.current);
        group.tools.push(tool);
        this.toolsById.set(u.toolCallId, { tool, group });
        this.units.push({ at, message: group, start: 0, text: "", tool: { key: tool, snapshot: { ...tool } } });
      }
    }
  }

  private user(u: any, at: number): void {
    const meta = codeawMeta(u), content = u.content ?? {};
    const promptId = typeof meta.promptId === "string" ? meta.promptId : undefined;
    const text = content.type === "text" ? String(content.text ?? "") : content.type === "resource_link" ? `@${content.name ?? content.uri ?? "file"}` : "";
    const attachment = content.type !== "text" && content.type !== "resource_link" ? 1 : 0;
    if (!promptId) {
      // Imported from the agent's own history, which also holds what the harness injected.
      if (!text && !attachment) return;
      const key = `u:${meta.mid ?? `at${at}`}`;
      let message = this.byKey.get(key);
      if (!message) {
        this.byKey.set(key, message = this.push("user", undefined));
        message.raw = "";
      }
      this.finish(at, message);
      if (attachment) this.attachment(message, at);
      this.add(message, at, text);
      this.writing = undefined;
      return;
    }
    const shown = this.byKey.get(`u:${promptId}`);
    this.finish(at, shown);
    if (shown) {
      if (meta.replace === true && meta.partIndex === 0) {
        for (const unit of this.units) if (unit.message === shown) unit.text = "";
        shown.parts = []; shown.length = 0; shown.half = undefined;
        shown.tail = undefined; shown.raw = ""; // The agent's own copy of it.
      }
      if (meta.steered === true) shown.uncertain = undefined;
      if (attachment) this.attachment(shown, at);
      this.add(shown, at, text);
      return;
    }
    // A message waiting in the queue is not part of the conversation until its turn starts.
    const waiting = this.waiting.get(promptId) ?? { parts: [], attachments: 0, meta: {}, target: this.current };
    if (text) waiting.parts.push(text);
    waiting.attachments += attachment;
    waiting.meta = { ...waiting.meta, ...meta };
    if (typeof meta.insertingInto === "string") waiting.target = meta.insertingInto;
    this.waiting.set(promptId, waiting);
    // Some device clients optimistically say steered while the agent can still refuse.
    if (meta.queued === true) return;
    // An insertion whose acknowledgement was lost ends with neither flag set.
    const uncertain = meta.queued === false && meta.steered !== true && waiting.parts.length > 0 && !text;
    // Acknowledgements can arrive after a different turn has started. An actual dequeue,
    // in contrast, always begins the queued prompt's own turn.
    this.start(promptId, meta.steered === true || uncertain ? waiting.target ?? promptId : promptId, at);
    if (uncertain) this.byKey.get(`u:${promptId}`)!.uncertain = true;
  }

  private start(promptId: string, turn: string, at: number): void {
    const waiting = this.waiting.get(promptId);
    if (!waiting) return;
    this.waiting.delete(promptId);
    const message = this.push("user", turn), { meta } = waiting;
    if (meta.replace === true) message.raw = "";
    this.byKey.set(`u:${promptId}`, message);
    message.attachments = waiting.attachments;
    if (meta.wakeup) message.from = "schedule";
    else if (meta.autoContinue) message.from = "bridge";
    else if (meta.sourceSessionId) message.from = "agent";
    if (typeof meta.answer?.questionId === "string") message.answerTo = meta.answer.questionId;
    const text = waiting.parts.join("");
    if (text) this.add(message, at, text);
    else if (message.attachments) this.units.push({ at, message, start: 0, text, attachment: true });
  }

  private end(stopReason: string | undefined, id: string | undefined, at: number): void {
    this.writing = undefined;
    this.current = this.currentRun = undefined;
    if (!id) return;
    this.lastEnded = id;
    const turn = this.turn(id);
    turn.ended = stopReason;
    turn.final = turn.finalAt = undefined;
    if (stopReason !== "end_turn" || !turn.last || turn.toolAfter) return;
    turn.final = turn.last;
    turn.finalAt = at;
    this.finals.push({ at, message: turn.last, start: 0, text: turn.last.parts.join(""), attachment: !turn.last.length && !!turn.last.attachments });
  }

  /** The requested turn (otherwise the latest turn), not the latest turn that happened to have an answer. */
  lastFinal(promptId = this.current ?? this.lastEnded, since = 0, before = this.next): number | undefined {
    if (!promptId || promptId === this.current) return;
    const turn = this.turns.get(promptId);
    return turn?.finalAt !== undefined && turn.finalAt >= since && turn.finalAt < before ? turn.final?.ordinal : undefined;
  }

  read(query: MessageQuery, epoch: string) {
    const limit = query.limit ?? MESSAGE_LIMIT.default, room = query.maxChars ?? MESSAGE_CHARS.default;
    const cursor = parseCursor(query.cursor, epoch);
    if ((cursor?.kind === "final" && query.finalOnly === false) ||
        (cursor?.kind === "position" && cursor.offset && query.finalOnly)) {
      throw new ToolError("Transcript cursor does not match finalOnly; continue with the original filters");
    }
    const finalOnly = query.finalOnly ?? cursor?.kind === "final";
    const summary = query.tools === "summary" && !finalOnly;
    const wanted = (m: Message) => {
      if (query.promptId && m.turn !== query.promptId && this.byKey.get(`u:${query.promptId}`) !== m) return false;
      if (m.role === "activity") return summary;
      if (query.role && query.role !== "all" && query.role !== m.role) return false;
      return !finalOnly || (m.role === "assistant" && this.turns.get(m.turn ?? "")?.final === m);
    };
    if (cursor?.kind === "message") {
      if (this.messages[cursor.at] && !wanted(this.messages[cursor.at])) throw new ToolError("Message cursor does not match these filters");
      return this.rest(cursor.at, cursor.offset, cursor.end, room, epoch);
    }
    if (cursor?.kind === "before" || (!cursor && query.order !== "oldest")) {
      return this.latest(wanted, limit, room, epoch, cursor?.at ?? this.messages.length, !cursor, finalOnly);
    }
    const { before, ...page } = this.forward(wanted, limit, room, epoch, cursor?.at ?? 0, cursor?.offset ?? 0, finalOnly ? this.finals : this.units);
    // A follower may have already received every character while it was streaming.
    // Report the final only on reaching the end event, even if no new text came with it.
    const final = cursor && query.role !== "user" ? this.lastFinal(query.promptId, cursor.at, before) : undefined;
    return { ...page, ...(final === undefined ? {} : { finalMessageId: final }) };
  }

  /** What was added from a log position on, in the order it was added. */
  private forward(wanted: (m: Message) => boolean, limit: number, budget: number, epoch: string, at: number, offset: number, units: Unit[]) {
    if (at > this.next) throw new ToolError("Invalid transcript cursor");
    const found = new Map<Message, { start: number; text: string; tools: Map<Tool, Tool>; toolRoom?: number; attachment?: boolean }>();
    let room = budget, i = lowerBound(units, at), end: [number, number] = [this.next, 0];
    if (offset && units[i]?.at !== at) throw new ToolError("Invalid transcript cursor offset");
    // One log entry can add several units. An offset counts through the text of all of them.
    for (let base = 0; i < units.length; i++) {
      const unit = units[i];
      base = units[i - 1]?.at === unit.at ? base + units[i - 1].text.length : 0;
      const skip = unit.at === at ? Math.min(Math.max(offset - base, 0), unit.text.length) : 0;
      if (unit.at === at && units[i + 1]?.at !== at && offset > base + unit.text.length) throw new ToolError("Invalid transcript cursor");
      if (!wanted(unit.message)) continue;
      let part = found.get(unit.message);
      if (!part) {
        if (!unit.tool && !unit.attachment && !unit.text.slice(skip)) continue;
        if (room <= 0 || found.size >= limit) { end = [unit.at, base + skip]; break; }
        // Reserve a bounded summary for this group; late updates may add to it.
        const toolRoom = unit.tool ? Math.min(room, MAX_TOOL_CHARS) : 0;
        room -= toolRoom;
        found.set(unit.message, part = { start: unit.start + skip, text: "", tools: new Map(), toolRoom });
      }
      if (unit.tool) { part.tools.set(unit.tool.key, unit.tool.snapshot); continue; }
      if (unit.attachment) part.attachment = true;
      let stop = Math.min(unit.text.length, skip + Math.max(room, 0));
      if (stop < unit.text.length && stop > skip && high(unit.text, stop)) stop--;
      part.text += unit.text.slice(skip, stop);
      room -= stop - skip;
      if (stop < unit.text.length) { end = [unit.at, base + stop]; break; }
    }
    const items = [...found].filter(([, p]) => p.text || p.tools.size || p.attachment)
      .map(([message, part]) => ({ message, ...part, tools: [...part.tools.values()] }));
    return {
      messages: this.render(items), before: end[0],
      hasMore: i < units.length, nextCursor: `${units === this.finals ? "f" : "m"}:${epoch}:${end[0]}:${end[1]}`,
    };
  }

  /** The newest messages before an ordinal, oldest first. The newest one gets the most room. */
  private latest(wanted: (m: Message) => boolean, limit: number, budget: number, epoch: string, before: number, tail: boolean, finalOnly: boolean) {
    if (before > this.messages.length) throw new ToolError("Invalid transcript cursor");
    const items: { message: Message; start: number; text: string; tools: Tool[]; toolRoom?: number; cut?: boolean }[] = [];
    let room = budget, texts = 0, i = before - 1;
    for (; i >= 0; i--) {
      const message = this.messages[i];
      if (!wanted(message)) continue;
      if (message.role !== "activity" && !message.length && !message.attachments) continue;
      if (items.length >= limit || room <= 0) break;
      if (message.role === "activity") {
        const toolRoom = Math.min(room, MAX_TOOL_CHARS);
        items.push({ message, start: 0, text: "", tools: message.tools, toolRoom });
        room -= toolRoom;
        continue;
      }
      const most = Math.min(room, texts ? Math.max(MIN_PART, Math.floor(budget / OLDER_SHARE)) : room);
      if (message.length > most && most < MIN_PART && texts) break;
      let text = message.parts.join("");
      let stop = Math.min(text.length, most);
      if (stop > 0 && stop < text.length && high(text, stop)) stop--;
      const cut = stop < text.length;
      text = text.slice(0, stop);
      room -= text.length;
      texts++;
      items.push({ message, start: 0, text, tools: [], ...(cut ? { cut } : {}) });
    }
    items.reverse();
    return {
      messages: this.render(items, epoch), hasMore: false,
      // Going back says nothing about what was added at the end since.
      ...(tail ? { nextCursor: `${finalOnly ? "f" : "m"}:${epoch}:${this.next}:0` } : {}),
      ...(i >= 0 && items.length ? { olderCursor: `b:${epoch}:${items[0].message.ordinal}:0` } : {}),
    };
  }

  /** The rest of a message as long as it was when it was cut; what it grew by since comes with the log position given then. */
  private rest(ordinal: number, offset: number, end: number, room: number, epoch: string) {
    const message = this.messages[ordinal];
    if (!message || offset > end || end > message.length) throw new ToolError("Invalid transcript cursor");
    const text = message.parts.join("").slice(0, end);
    let stop = Math.min(text.length, offset + room);
    if (stop < text.length && high(text, stop)) stop--;
    const hasMore = stop < text.length;
    return {
      messages: this.render([{ message, start: offset, text: text.slice(offset, stop), tools: [] }]),
      hasMore, ...(hasMore ? { nextCursor: `t:${epoch}:${ordinal}:${stop}:${end}` } : {}),
    };
  }

  /** Metadata only where it says something: the turn is named when it changes. */
  private render(items: { message: Message; start: number; text: string; tools: Tool[]; toolRoom?: number; cut?: boolean }[], epoch?: string) {
    let turn: string | undefined;
    return items.map(({ message: m, start, text, tools, toolRoom, cut }) => {
      const named = m.turn && m.turn !== turn ? { promptId: m.turn } : {};
      turn = m.turn;
      if (m.role === "activity") {
        const shown = toolSummary(tools, toolRoom ?? MAX_TOOL_CHARS);
        return { role: "tools" as const, ...named, count: tools.length, tools: shown };
      }
      const info = m.role === "assistant" && m.turn ? this.turns.get(m.turn) : undefined;
      // Only what the log proves: a turn that ended normally has an answer, and text followed by more work is not it.
      const kind = !info ? undefined : info.final === m ? "final" : info.last !== m || info.toolAfter ? "progress" : undefined;
      return {
        id: m.ordinal, role: m.role, ...named, ...(kind ? { kind } : {}),
        ...(m === this.writing ? { streaming: true } : {}),
        ...(info?.ended && info.ended !== "end_turn" && info.last === m ? { interrupted: info.ended } : {}),
        ...(m.from ? { from: m.from } : {}), ...(m.answerTo ? { answerTo: m.answerTo } : {}),
        ...(m.withheld ? { withheld: true } : {}),
        ...(m.uncertain ? { uncertain: true } : {}), ...(m.attachments ? { attachments: m.attachments } : {}),
        ...(start ? { continued: true, offset: start } : {}),
        text,
        ...(cut ? { truncated: true, totalChars: m.length, moreCursor: `t:${epoch}:${m.ordinal}:${text.length}:${m.length}` } : {}),
      };
    });
  }
}

function lowerBound(units: Unit[], at: number): number {
  let low = 0, highest = units.length;
  while (low < highest) {
    const middle = (low + highest) >> 1;
    if (units[middle].at < at) low = middle + 1;
    else highest = middle;
  }
  return low;
}

/** `m`: log position; `f`: unfinished final-only page; `b`: messages before; `t`: rest of one message. */
function parseCursor(cursor: string | undefined, epoch: string) {
  if (cursor === undefined) return undefined;
  const parts = /^(?:([mbft]):)?([a-f0-9]+):(\d{1,15}):(\d{1,15})(?::(\d{1,15}))?$/.exec(cursor);
  if (!parts || parts[2] !== epoch || (parts[1] === "t") !== (parts[5] !== undefined)) throw new ToolError("Invalid or expired cursor; follow again without a cursor");
  return { kind: parts[1] === "b" ? "before" as const : parts[1] === "t" ? "message" as const : parts[1] === "f" ? "final" as const : "position" as const,
    at: Number(parts[3]), offset: Number(parts[4]), end: Number(parts[5]) };
}

/** Kept as long as the log it was built from, so that following a chat costs only what was added. */
const indexes = new WeakMap<LogEntry[], MessageIndex>();

export function messageIndex(entries: LogEntry[]): MessageIndex {
  let index = indexes.get(entries);
  if (!index) indexes.set(entries, index = new MessageIndex());
  return index.feed(entries);
}

export function messagesPage(entries: LogEntry[], epoch: string, query: MessageQuery = {}) {
  return messageIndex(entries).read(query, epoch);
}
