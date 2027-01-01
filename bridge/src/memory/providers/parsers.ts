import path from "node:path";
import type { LineParser, TranscriptDoc, TranscriptInfo } from "../types.js";
import { visibleText } from "../text.js";
import { plainText, time } from "./files.js";
import { codeawMeta } from "../../session/types.js";
import { parentToolCallId } from "../../session/subagent.js";

const TOOL_TEXT = 500;
const RESULT_TEXT = 6000;
/** Longer lines are images or tool dumps, never a message. */
const MAX_LINE = 12 * 1024 * 1024;

const parse = (raw: Buffer): any => {
  if (raw.length > MAX_LINE) return undefined;
  try { return JSON.parse(raw.toString("utf8")); } catch { return undefined; }
};
const head = (raw: Buffer, n = 400) => raw.toString("latin1", 0, Math.min(raw.length, n));

abstract class Parser implements LineParser {
  info: TranscriptInfo = {};
  files: string[] = [];
  protected last?: string;
  abstract line(raw: Buffer, n: number): TranscriptDoc[] | undefined;

  protected note(at?: number): void { if (at && !this.info.created) this.info.created = at; }

  protected doc(seq: number, role: TranscriptDoc["role"], t: number | undefined, text: string): TranscriptDoc[] | undefined {
    const clean = visibleText(text);
    if (!clean) return undefined;
    // Agents log one message in several shapes; the same text twice in a row is one message.
    const key = `${role}\n${clean}`;
    if (key === this.last) return undefined;
    this.last = key;
    this.note(t);
    return [{ seq, role, t: t ?? 0, text: clean }];
  }

  /** A message as far as it is written, without counting it as seen. */
  protected peek(seq: number, role: TranscriptDoc["role"], t: number | undefined, text: string): TranscriptDoc | undefined {
    const clean = visibleText(text);
    return clean ? { seq, role, t: t ?? 0, text: clean } : undefined;
  }

  protected tool(seq: number, t: number | undefined, name: string, input: any): TranscriptDoc[] | undefined {
    const args = input && typeof input === "object" ? input : {};
    const file = args.file_path ?? args.path ?? args.notebook_path ?? args.filePath;
    if (typeof file === "string" && /edit|write|patch|create|replace/i.test(name)) this.files.push(file);
    const command = Array.isArray(args.command) ? args.command.join(" ") : args.command ?? args.cmd ?? args.CommandLine;
    const detail = [args.description, command, file, args.pattern, args.query, args.url].filter(v => typeof v === "string").join(" · ")
      || (typeof input === "string" ? input : "");
    return this.doc(seq, "tool", t, `${name}: ${detail}`.slice(0, TOOL_TEXT));
  }
}

/** The bridge's own log. Message chunks of one run are joined; a run that may still grow is reported as open. */
export class CodeawParser extends Parser {
  private run?: { type: string; mid: string; seq: number; t: number; text: string };

  private close(): TranscriptDoc[] {
    const run = this.run;
    this.run = undefined;
    if (!run) return [];
    this.last = undefined;
    return this.doc(run.seq, run.type === "user_message_chunk" ? "user" : "assistant", run.t, run.text) ?? [];
  }

  line(raw: Buffer): TranscriptDoc[] | undefined {
    const start = head(raw, 200);
    // Reasoning and bookkeeping never reach JSON.parse, let alone the index.
    if (start.includes('"agent_thought_chunk"') || start.includes('"usage_update"') || start.includes('"available_commands_update"') || start.includes('"config_option_update"')) {
      return start.includes('"agent_thought_chunk"') ? this.close() : undefined;
    }
    if (start.includes('"tool_call_update"') && raw.length > 256 * 1024) return this.close();
    const entry = parse(raw);
    if (!entry) return undefined;
    if (entry.kind !== "update") {
      if (entry.event?.type === "dequeued" || entry.event?.type === "prompt_receipt") return undefined;
      return this.close();
    }
    const u = entry.update;
    const type = u?.sessionUpdate;
    if (type === "user_message_chunk" || type === "agent_message_chunk") {
      if (parentToolCallId(u) || u.content?.type !== "text") return undefined;
      const mid = String(codeawMeta(u).mid ?? "");
      if (this.run && this.run.type === type && this.run.mid === mid) { this.run.text += u.content.text; return undefined; }
      const done = this.close();
      this.run = { type, mid, seq: entry.seq, t: entry.t, text: String(u.content.text ?? "") };
      return done;
    }
    if (type === "tool_call" || type === "tool_call_update") {
      const done = this.close();
      if (parentToolCallId(u)) return done;
      for (const l of Array.isArray(u.locations) ? u.locations : []) if (typeof l?.path === "string" && ["edit", "delete", "move"].includes(u.kind)) this.files.push(l.path);
      const name = u._meta?.claudeCode?.toolName;
      // What a subagent handed back is part of the visible conversation.
      if (u.status === "completed" && (name === "Task" || name === "Agent") && Array.isArray(u.content)) {
        const text = u.content.map((c: any) => c?.type === "content" && c.content?.type === "text" ? c.content.text : "").join("\n");
        return [...done, ...this.doc(entry.seq, "assistant", entry.t, text.slice(0, RESULT_TEXT)) ?? []];
      }
      if (type === "tool_call" && typeof u.title === "string") return [...done, ...this.doc(entry.seq, "tool", entry.t, u.title.slice(0, TOOL_TEXT)) ?? []];
      return done;
    }
    if (type === "plan" || type === "notice") return this.close();
    return undefined;
  }

  open(full = false) {
    const run = this.run;
    return run && { doc: full ? this.peek(run.seq, run.type === "user_message_chunk" ? "user" : "assistant", run.t, run.text) : undefined, since: run.seq };
  }
}

export class ClaudeParser extends Parser {
  private readonly tasks = new Set<string>();

  line(raw: Buffer, n: number): TranscriptDoc[] | undefined {
    const start = head(raw, 160);
    // API request copies hold the system prompt and hidden reasoning.
    if (start.includes('"type":"api-request') || start.includes('"type":"attachment"') || start.includes('"type":"file-history')) return undefined;
    const e = parse(raw);
    if (!e) return undefined;
    if (e.type === "ai-title" && typeof e.aiTitle === "string") { this.info.title ??= e.aiTitle; return undefined; }
    if (e.type === "custom-title" && typeof e.customTitle === "string") { this.info.title = e.customTitle; return undefined; }
    if (e.type === "summary" && typeof e.summary === "string") { this.info.title ??= e.summary; return undefined; }
    if (typeof e.cwd === "string") this.info.cwd ??= e.cwd;
    if (typeof e.gitBranch === "string" && e.gitBranch && e.gitBranch !== "HEAD") this.info.branch = e.gitBranch;
    if (e.isSidechain || e.isMeta || (e.type !== "user" && e.type !== "assistant")) return undefined;
    const t = time(e.timestamp);
    const content = e.message?.content;
    if (e.isCompactSummary) return this.doc(n, "summary", t, plainText(content));
    if (e.type === "user") {
      if (Array.isArray(content)) for (const c of content) {
        if (c?.type === "tool_result" && this.tasks.delete(c.tool_use_id)) return this.doc(n, "assistant", t, plainText(c.content).slice(0, RESULT_TEXT));
      }
      const text = plainText(content);
      return text.startsWith("[Request interrupted") || text.startsWith("<task-notification>") ? undefined : this.doc(n, "user", t, text);
    }
    const text = this.doc(n, "assistant", t, plainText(content));
    if (text) return text;
    for (const c of Array.isArray(content) ? content : []) if (c?.type === "tool_use") {
      if (c.name === "Task" || c.name === "Agent") this.tasks.add(c.id);
      return this.tool(n, t, String(c.name), c.input);
    }
    return undefined;
  }
}

export class CodexParser extends Parser {
  /** Newer rollouts carry finished items, older ones `user_message` and `agent_message`; the raw model items come last. */
  line(raw: Buffer, n: number): TranscriptDoc[] | undefined {
    const start = head(raw, 420);
    const meta = start.includes('"type":"session_meta"');
    if (!meta && !start.includes('"type":"event_msg"') && !start.includes('"function_call"') && !start.includes('"custom_tool_call"')) return undefined;
    if (/"type":"(?:Reasoning|agent_reasoning|token_count|CommandExecution|function_call_output)"/.test(start)) return undefined;
    const e = parse(raw);
    const p = e?.payload;
    if (!p) return undefined;
    const t = time(e.timestamp);
    if (meta) {
      if (this.info.cwd) return undefined; // A forked rollout repeats the metadata of its source.
      if (typeof p.cwd === "string") this.info.cwd = p.cwd.replace(/^\\\\\?\\/, "");
      if (typeof p.git?.branch === "string") this.info.branch = p.git.branch;
      if (typeof p.git?.repository_url === "string") this.info.remote = p.git.repository_url;
      const spawn = p.source?.subagent?.thread_spawn?.parent_thread_id;
      if (typeof spawn === "string") this.info.parent = spawn;
      this.note(time(p.timestamp) ?? t);
      return undefined;
    }
    if (p.type === "user_message") return this.doc(n, "user", t, String(p.message ?? ""));
    if (p.type === "agent_message") return this.doc(n, "assistant", t, String(p.message ?? ""));
    if (p.type === "item_completed") {
      const item = p.item ?? {};
      if (item.type === "UserMessage") return this.doc(n, "user", t, plainText(item.content, ["text", "Text"]));
      if (item.type === "AgentMessage") return this.doc(n, "assistant", t, plainText(item.content, ["text", "Text"]));
      if (item.type === "FileChange") {
        const files = Object.keys(item.changes ?? {});
        this.files.push(...files);
        return this.doc(n, "tool", t, `Edit: ${files.map(f => path.win32.basename(f)).join(", ")}`.slice(0, TOOL_TEXT));
      }
      return undefined;
    }
    if (p.type === "patch_apply_end") { this.files.push(...Object.keys(p.changes ?? {})); return undefined; }
    if (p.type === "function_call") {
      let args: any = p.arguments;
      try { args = JSON.parse(p.arguments); } catch { /* keep the text */ }
      return this.tool(n, t, String(p.name), args);
    }
    return undefined;
  }
}

export class OmpParser extends Parser {
  line(raw: Buffer, n: number): TranscriptDoc[] | undefined {
    const e = parse(raw);
    if (!e) return undefined;
    if (e.type === "title" && typeof e.title === "string") { this.info.title = e.title; return undefined; }
    if (e.type === "session") {
      if (typeof e.cwd === "string") this.info.cwd = e.cwd;
      this.note(time(e.timestamp));
      return undefined;
    }
    if (e.type === "compaction" && typeof e.summary === "string") return this.doc(n, "summary", time(e.timestamp), e.summary);
    const m = e.type === "message" ? e.message : undefined;
    if (!m || (m.role !== "user" && m.role !== "assistant") || (m.role === "user" && m.attribution === "agent")) return undefined;
    const t = time(e.timestamp);
    const text = this.doc(n, m.role, t, plainText(m.content));
    if (text || m.role === "user") return text;
    const call = (Array.isArray(m.content) ? m.content : []).find((c: any) => c?.type === "toolCall");
    return call && this.tool(n, t, String(call.name), call.arguments);
  }
}

export class KimiParser extends Parser {
  private part?: { seq: number; t?: number; text: string };

  private close(): TranscriptDoc[] {
    const part = this.part;
    this.part = undefined;
    return part ? this.doc(part.seq, "assistant", part.t, part.text) ?? [] : [];
  }

  line(raw: Buffer, n: number): TranscriptDoc[] | undefined {
    const e = parse(raw);
    if (!e) return undefined;
    const t = time(e.time);
    if (e.type === "turn.prompt") return [...this.close(), ...this.doc(n, "user", t, plainText(e.input ?? e.prompt ?? e.content)) ?? []];
    const event = e.type === "context.append_loop_event" ? e.event : undefined;
    if (!event) return undefined;
    if (event.type === "content.part") {
      if (event.part?.type !== "text" || typeof event.part.text !== "string") return undefined;
      if (this.part) this.part.text += event.part.text;
      else this.part = { seq: n, t, text: event.part.text };
      return undefined;
    }
    const done = this.close();
    if (event.type !== "tool.call") return done;
    const call = event.call ?? event;
    let args = call.args ?? call.arguments ?? call.input;
    if (typeof args === "string") try { args = JSON.parse(args); } catch { /* keep the text */ }
    return [...done, ...this.tool(n, t, String(call.name ?? "tool"), args) ?? []];
  }

  open(full = false) {
    const part = this.part;
    return part && { doc: full ? this.peek(part.seq, "assistant", part.t, part.text) : undefined, since: part.seq };
  }
}

export class DshParser extends Parser {
  line(raw: Buffer, n: number): TranscriptDoc[] | undefined {
    const e = parse(raw);
    if (!e) return undefined;
    const t = time(e.time);
    switch (e.type) {
      case "session":
        if (typeof e.cwd === "string") this.info.cwd = e.cwd;
        this.note(time(e.createdAt));
        return undefined;
      case "session/title":
        if (typeof e.data?.title === "string") this.info.title = e.data.title;
        return undefined;
      case "user/message":
        return e.data?.source?.kind && e.data.source.kind !== "user" ? undefined : this.doc(n, "user", t, plainText(e.data?.content));
      case "assistant/message":
        return this.doc(n, "assistant", t, plainText(e.data?.message?.content));
      case "tool/call": {
        let args = e.data?.arguments;
        try { args = JSON.parse(args); } catch { /* keep the text */ }
        return this.tool(n, t, String(e.data?.name), args);
      }
    }
    return undefined;
  }
}

export class AgyParser extends Parser {
  line(raw: Buffer, n: number): TranscriptDoc[] | undefined {
    const e = parse(raw);
    if (!e) return undefined;
    const t = time(e.created_at);
    if (e.type === "USER_INPUT" && e.source === "USER_EXPLICIT") return this.doc(n, "user", t, String(e.content ?? ""));
    if (e.type !== "PLANNER_RESPONSE") return undefined;
    const text = typeof e.content === "string" ? this.doc(n, "assistant", t, e.content) : undefined;
    const call = Array.isArray(e.tool_calls) ? e.tool_calls[0] : undefined;
    const args = call?.args ?? {};
    if (!this.info.cwd && typeof args.Cwd === "string") this.info.cwd = args.Cwd.replace(/^"|"$/g, "");
    return text ?? (call && this.tool(n, t, String(call.name), { ...args, path: args.Path ?? args.AbsolutePath ?? args.TargetFile }));
  }
}

export class GeminiParser extends Parser {
  line(raw: Buffer, n: number): TranscriptDoc[] | undefined {
    const e = parse(raw);
    if (!e) return undefined;
    const t = time(e.timestamp ?? e.startTime);
    if (e.type === "user") return this.doc(n, "user", t, typeof e.content === "string" ? e.content : (Array.isArray(e.content) ? e.content : []).map((c: any) => c?.text ?? "").join("\n"));
    if (e.type === "gemini") return this.doc(n, "assistant", t, typeof e.content === "string" ? e.content : (Array.isArray(e.content) ? e.content : []).filter((c: any) => !c?.thought).map((c: any) => c?.text ?? "").join("\n"));
    return undefined;
  }
}
