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
/** Older messages in a page are cut sooner than the newest, which is usually the one wanted. */
const OLDER_SHARE = 4;
const MIN_PART = 400;
const MAX_TOOLS = 8;

interface Tool { title?: string; kind?: string; status?: string }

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
  /** Half a character that arrived at the end of a chunk; it is shown with its other half. */
  half?: string;
  from?: "agent" | "schedule" | "bridge";
  answerTo?: string;
  uncertain?: boolean;
}

/** Something added to the view by the log entry at `at`. `start` is its offset in the message. */
interface Unit { at: number; message: Message; start: number; text: string; tool?: Tool; attachment?: boolean }

interface Turn { last?: Message; toolAfter: boolean; ended?: string; final?: Message }

interface Waiting { parts: string[]; attachments: number; meta: Record<string, any> }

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
export function withoutHidden(text: string): { text: string; withheld: boolean } {
  const open = new RegExp(`<(${HIDDEN.join("|")})(?![\\w-])[^<>]{0,2000}>`, "g");
  let out = "", from = 0, withheld = false;
  for (let m = open.exec(text); m; m = open.exec(text)) {
    out += text.slice(from, m.index);
    const close = `</${m[1]}>`, end = text.indexOf(close, open.lastIndex);
    from = end < 0 ? text.length : end + close.length;
    if (end < 0) { withheld = true; break; }
    open.lastIndex = from;
  }
  let rest = text.slice(from);
  const start = rest.lastIndexOf("<"), tail = start < 0 ? "" : rest.slice(start);
  if (tail && !tail.includes(">") && tail.length < 2100 && HIDDEN.some(tag => `<${tag}`.startsWith(tail) || (tail.startsWith(`<${tag}`) && !/[\w-]/.test(tail[tag.length + 1])))) {
    rest = rest.slice(0, start);
    withheld = true;
  }
  out = (out + rest).replace(/^# AGENTS\.md instructions for [^\n]*\n/gm, "");
  const line = out.slice(out.lastIndexOf("\n") + 1);
  if (line && (AGENTS.startsWith(line) || line.startsWith(AGENTS))) {
    out = out.slice(0, out.length - line.length);
    withheld = true;
  }
  return { text: out, withheld };
}

/**
 * What a tool call was about. A title is the provider's own text and may hold a whole command line, a search
 * or an address, so only file paths and tool names are taken from it.
 */
function toolLabel({ title = "", kind }: Tool): string {
  switch (kind) {
    case "read": case "edit": case "delete": case "move": return title || kind;
    case "execute": {
      const program = /^(?:\[[^\]]*\] )?["'`]?(?:[^\s"'`=]*[\\/])?([\w.+-]{1,40})["'`]?(?=\s|$)/.exec(title)?.[1];
      return program ? `Run ${program}` : "Run a command";
    }
    case "search": return "Search";
    case "fetch": return "Fetch";
  }
  return /^[\w.:/-]{1,80}$/.test(title) && !title.includes("//") ? title : kind && kind !== "other" ? kind : "Tool";
}

/** Codeaw's own tools that only present something; a call after the answer does not make it a progress note. */
const PRESENTS = /codeaw[._]+(?:mcp[._]+)?(?:show_files|suggest_replies|notify|show_plan|ask_user)\b/;

const high = (text: string, end = text.length) => {
  const code = text.charCodeAt(end - 1);
  return code >= 0xd800 && code <= 0xdbff;
};

export class MessageIndex {
  readonly messages: Message[] = [];
  private readonly units: Unit[] = [];
  private readonly finals: Unit[] = [];
  private readonly byKey = new Map<string, Message>();
  private readonly waiting = new Map<string, Waiting>();
  private readonly toolsById = new Map<string, Tool>();
  private readonly turns = new Map<string, Turn>();
  private current?: string;
  /** The assistant message being written now, if the latest activity of the turn is its text. */
  private writing?: Message;
  private next = 0;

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
      text = shown.text.slice(message.length + (message.half?.length ?? 0));
    }
    if (message.half) { text = message.half + text; message.half = undefined; }
    if (high(text)) { message.half = text.slice(-1); text = text.slice(0, -1); }
    if (!text) return;
    this.units.push({ at, message, start: message.length, text });
    message.parts.push(text);
    message.length += text.length;
  }

  private turn(id: string): Turn {
    let turn = this.turns.get(id);
    if (!turn) this.turns.set(id, turn = { toolAfter: false });
    return turn;
  }

  private entry(e: LogEntry, at: number): void {
    if (e.kind === "event") {
      const event = e.event;
      if (event.type === "dequeued") {
        if (event.cancelled) this.waiting.delete(event.promptId);
        else this.start(event.promptId, event.promptId, at);
      } else if (event.type === "prompt_receipt" && event.status === "read") {
        this.start(event.promptId, this.current ?? event.promptId, at);
      } else if (event.type === "state") {
        if (event.state === "idle") this.end(event.stopReason, event.completedTurn?.promptId ?? this.current, at);
        else if (event.turnPromptId && event.turnPromptId !== this.current) {
          this.start(event.turnPromptId, event.turnPromptId, at);
          this.current = event.turnPromptId;
          this.writing = undefined;
          this.turn(this.current);
        }
      }
      return;
    }
    const u = e.update as any;
    if (parentToolCallId(u)) return;
    switch (u.sessionUpdate) {
      case "user_message_chunk": return this.user(u, at);
      case "agent_thought_chunk": this.writing = undefined; return;
      case "agent_message_chunk": {
        const meta = codeawMeta(u);
        const turnId = typeof meta.turnPromptId === "string" ? meta.turnPromptId : this.current;
        const key = `a:${turnId ?? ""}:${meta.mid ?? `seq${e.seq}`}`;
        const text = u.content?.type === "text" && typeof u.content.text === "string" ? u.content.text : undefined;
        let message = this.byKey.get(key);
        if (!message && (text === undefined || text)) this.byKey.set(key, message = this.push("assistant", turnId));
        if (!message) return;
        if (text === undefined) message.attachments++;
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
        const known = this.toolsById.get(u.toolCallId);
        const title = typeof u.title === "string" && u.title.trim() ? u.title.replace(/\s+/g, " ").trim().slice(0, 120) : undefined;
        if (known) {
          if (title) known.title = title;
          if (typeof u.kind === "string") known.kind = u.kind;
          if (u.status) known.status = u.status;
          return;
        }
        const tool: Tool = { title, kind: u.kind ?? undefined, status: u.status ?? undefined };
        this.toolsById.set(u.toolCallId, tool);
        this.writing = undefined;
        const input = u.rawInput;
        const name = [u._meta?.claudeCode?.toolName, u.title, input?.server === "codeaw" ? `codeaw.${input.tool}` : ""].join(" ");
        if (this.current && !PRESENTS.test(name)) this.turn(this.current).toolAfter = true;
        let group = this.messages.at(-1);
        if (group?.role !== "activity" || group.turn !== this.current) group = this.push("activity", this.current);
        group.tools.push(tool);
        this.units.push({ at, message: group, start: 0, text: "", tool });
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
      message.attachments += attachment;
      this.add(message, at, text);
      this.writing = undefined;
      return;
    }
    const shown = this.byKey.get(`u:${promptId}`);
    if (shown) {
      if (meta.replace === true && meta.partIndex === 0) {
        for (const unit of this.units) if (unit.message === shown) unit.text = "";
        shown.parts = []; shown.length = 0; shown.half = undefined;
        shown.raw = ""; // The agent's own copy of it.
      }
      if (meta.steered === true) shown.uncertain = undefined;
      shown.attachments += attachment;
      this.add(shown, at, text);
      return;
    }
    // A message waiting in the queue is not part of the conversation until its turn starts.
    const waiting = this.waiting.get(promptId) ?? { parts: [], attachments: 0, meta: {} };
    if (text) waiting.parts.push(text);
    waiting.attachments += attachment;
    waiting.meta = { ...waiting.meta, ...meta };
    this.waiting.set(promptId, waiting);
    if (meta.queued === true && meta.steered !== true) return;
    this.start(promptId, meta.steered === true ? this.current ?? promptId : promptId, at);
    // An insertion whose acknowledgement was lost ends with neither flag set.
    if (meta.queued === false && meta.steered !== true && waiting.parts.length && !text) this.byKey.get(`u:${promptId}`)!.uncertain = true;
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
    this.current = undefined;
    if (!stopReason || !id) return;
    const turn = this.turn(id);
    turn.ended = stopReason;
    if (stopReason !== "end_turn" || !turn.last || turn.toolAfter) return;
    turn.final = turn.last;
    this.finals.push({ at, message: turn.last, start: 0, text: turn.last.parts.join("") });
  }

  /** How the turn that ended last went, and which message is its answer where that is known. */
  lastFinal(): number | undefined {
    const unit = this.finals.at(-1);
    return unit && this.turns.get(unit.message.turn ?? "")?.final === unit.message ? unit.message.ordinal : undefined;
  }

  read(query: MessageQuery, epoch: string) {
    const limit = query.limit ?? MESSAGE_LIMIT.default, room = query.maxChars ?? MESSAGE_CHARS.default;
    const summary = query.tools === "summary" && !query.finalOnly;
    const wanted = (m: Message) => {
      if (query.promptId && m.turn !== query.promptId && this.byKey.get(`u:${query.promptId}`) !== m) return false;
      if (m.role === "activity") return summary;
      if (query.finalOnly) return m.role === "assistant" && this.turns.get(m.turn ?? "")?.final === m;
      return !query.role || query.role === "all" || query.role === m.role;
    };
    const cursor = parseCursor(query.cursor, epoch);
    if (cursor?.kind === "message") return this.rest(cursor.at, cursor.offset, cursor.end, room, epoch);
    if (cursor?.kind === "before" || (!cursor && query.order !== "oldest")) {
      return this.latest(wanted, limit, room, epoch, cursor?.at ?? this.messages.length, !cursor);
    }
    return this.forward(wanted, limit, room, epoch, cursor?.at ?? 0, cursor?.offset ?? 0, query.finalOnly ? this.finals : this.units);
  }

  /** What was added from a log position on, in the order it was added. */
  private forward(wanted: (m: Message) => boolean, limit: number, budget: number, epoch: string, at: number, offset: number, units: Unit[]) {
    if (at > this.next) throw new ToolError("Invalid transcript cursor");
    const found = new Map<Message, { start: number; text: string; tools: Tool[] }>();
    let texts = 0, room = budget, i = lowerBound(units, at), end: [number, number] = [this.next, 0];
    for (; i < units.length; i++) {
      const unit = units[i];
      const skip = unit.at === at ? offset : 0;
      if (skip > unit.text.length) throw new ToolError("Invalid transcript cursor");
      if (!wanted(unit.message)) continue;
      let part = found.get(unit.message);
      if (!part) {
        if (!unit.tool && !unit.attachment && !unit.text.slice(skip)) continue;
        if (room <= 0 || (!unit.tool && texts >= limit)) { end = [unit.at, skip]; break; }
        if (!unit.tool) texts++;
        found.set(unit.message, part = { start: unit.start + skip, text: "", tools: [] });
      }
      if (unit.tool) { part.tools.push(unit.tool); continue; }
      let stop = Math.min(unit.text.length, skip + Math.max(room, 0));
      if (stop < unit.text.length && stop > skip && high(unit.text, stop)) stop--;
      part.text += unit.text.slice(skip, stop);
      room -= stop - skip;
      if (stop < unit.text.length) { end = [unit.at, stop]; break; }
    }
    const items = [...found].filter(([m, p]) => p.text || p.tools.length || (!m.length && m.attachments)).map(([message, part]) => ({ message, ...part }));
    return {
      messages: this.render(items),
      hasMore: i < units.length, nextCursor: `m:${epoch}:${end[0]}:${end[1]}`,
    };
  }

  /** The newest messages before an ordinal, oldest first. The newest one gets the most room. */
  private latest(wanted: (m: Message) => boolean, limit: number, budget: number, epoch: string, before: number, tail: boolean) {
    if (before > this.messages.length) throw new ToolError("Invalid transcript cursor");
    const items: { message: Message; start: number; text: string; tools: Tool[]; cut?: boolean }[] = [];
    let room = budget, texts = 0, i = before - 1;
    for (; i >= 0; i--) {
      const message = this.messages[i];
      if (!wanted(message)) continue;
      if (message.role === "activity") {
        if (texts >= limit) continue;
        items.push({ message, start: 0, text: "", tools: message.tools });
        continue;
      }
      if (!message.length && !message.attachments) continue;
      if (texts >= limit) break;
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
    // Tool calls before the oldest message shown belong to the page before it.
    while (items.length && items[0].message.role === "activity" && i >= 0) items.shift();
    return {
      messages: this.render(items, epoch), hasMore: false,
      // Going back says nothing about what was added at the end since.
      ...(tail ? { nextCursor: `m:${epoch}:${this.next}:0` } : {}),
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
  private render(items: { message: Message; start: number; text: string; tools: Tool[]; cut?: boolean }[], epoch?: string) {
    let turn: string | undefined;
    return items.map(({ message: m, start, text, tools, cut }) => {
      const named = m.turn && m.turn !== turn ? { promptId: m.turn } : {};
      turn = m.turn;
      if (m.role === "activity") {
        const shown = tools.slice(-MAX_TOOLS).map(t => t.status && /^(pending|in_progress|failed)$/.test(t.status) ? `${toolLabel(t)} [${t.status}]` : toolLabel(t));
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

/** `m`: log position (also what `chunks` cursors hold); `b`: messages before; `t`: rest of one message. */
function parseCursor(cursor: string | undefined, epoch: string) {
  if (cursor === undefined) return undefined;
  const parts = /^(?:([mbt]):)?([a-f0-9]+):(\d{1,15}):(\d{1,15})(?::(\d{1,15}))?$/.exec(cursor);
  if (!parts || parts[2] !== epoch || (parts[1] === "t") !== (parts[5] !== undefined)) throw new ToolError("Invalid or expired cursor; follow again without a cursor");
  return { kind: parts[1] === "b" ? "before" as const : parts[1] === "t" ? "message" as const : "position" as const,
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
