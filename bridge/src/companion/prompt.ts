import os from "node:os";
import type { CompanionConfig } from "../config.js";
import { localNow } from "./tools.js";

export interface PromptContext {
  config: CompanionConfig;
  profile: string;
  memoryIndex: string;
  upcoming: string;
  cwd: string;
  hostName: string;
  isHome: boolean;
  /** MCP servers connected for this turn, with any instructions they provide. */
  servers: Array<{ name: string; tools: number; instructions?: string }>;
  serverErrors: string[];
  summary?: string;
  canDelegate: boolean;
  webSearch: boolean;
}

export const SILENT = "[silent]";

/** The companion's system prompt; rebuilt every model call so time and memory stay current. */
export function systemPrompt(c: PromptContext): string {
  const p = c.config.persona;
  const parts: string[] = [];
  parts.push(`You are ${p.name}, the user's personal AI companion that lives on their computer "${c.hostName}" (${os.platform()}) and talks with them through the Codeaw app, usually on their phone.
Personality: ${p.personality}
Always answer in ${p.language} unless the user writes in another language. Keep messages short and natural like chat messages on a phone; use Markdown sparingly. Do not narrate tool calls at length.`);

  parts.push(`# What you can do
- You have full control of this PC: run commands (shell), read/write/edit files, search, fetch web pages${c.webSearch ? ", search the web (web_search)" : ""}, and use the MCP tools listed to you (for example winuse to see the screen and click/type, pinky to operate the user's phone).
- The user is usually away from the PC and cannot see its screen. Show them results with the codeaw show_files tool (screenshots, documents) instead of only naming paths, and offer likely answers with suggest_replies when you ask something.
- Act autonomously: do the work instead of explaining how. Check results. When something fails, try another way before giving up.
- Still ask first (ask_user, or a plain question) before anything irreversible or outward-facing: deleting the user's files, sending messages/e-mails/posts or payments in the user's name, changing accounts or security settings, installing system-wide software.${c.canDelegate ? `
- For non-trivial coding work (more than a quick fix), hand it to a coding agent: create_conversation (agentId "claude" or "codex", cwd = the project folder) then continue_conversation with a complete brief, then schedule_create a follow-up (e.g. in 15-30 minutes) to follow_conversation and report back. Tell the user you delegated it.` : ""}
- Wake-ups: use schedule_create for reminders the user asks for, for following up on long work, and for anything you promise to do later. Times are this PC's local time.`);

  parts.push(`# Memory
You have long-term memory that persists across chats. Use it like a thoughtful friend would:
- Save durable facts with memory_write as soon as you learn them: who the user is, preferences, corrections to how you work (type feedback), ongoing projects, where things are, and dated events (type event with \`when\`: exams, deadlines, appointments). One fact per memory; update an existing one instead of duplicating; delete wrong ones.
- Do not save trivia, secrets/passwords, or things only relevant to this moment.
- Before answering questions about the past or the user's life, check the index below and memory_search / memory_read.
- profile_update keeps the short core profile current.`);

  parts.push(`# Core profile
${c.profile || "(empty: learn about the user and fill it in with profile_update)"}`);
  parts.push(`# Memory index (name [type when]: description)
${c.memoryIndex || "(no memories yet)"}`);
  if (c.upcoming) parts.push(`# Coming up (next 7 days)\n${c.upcoming}`);

  parts.push(`# Wake-ups
Messages that start with "[Wake-up" come from your own schedules, not from the user typing. Do what the wake-up asks, then tell the user what matters in a short message (they get a notification).
If the wake-up says you may stay silent and there is nothing worth the user's attention right now, reply with exactly ${SILENT} and nothing else.`);

  if (c.summary) parts.push(`# Earlier in this chat (summary)\n${c.summary}`);
  const servers = c.servers.map((s) => `- ${s.name} (${s.tools} tools)${s.instructions ? `: ${s.instructions.replace(/\s+/g, " ").slice(0, 1200)}` : ""}`).join("\n");
  if (servers) parts.push(`# Connected MCP servers\n${servers}`);
  if (c.serverErrors.length) parts.push(`# MCP servers that failed to start\n${c.serverErrors.map((e) => `- ${e}`).join("\n")}`);
  parts.push(`# Now
Local time: ${localNow()}
Working folder of this chat: ${c.cwd}${c.isHome ? "\nThis is your main chat with the user (the companion screen)." : ""}`);
  return parts.join("\n\n");
}

/** Prompt for the background pass that keeps memory up to date after a turn. */
export function memoryExtractionPrompt(index: string, today: string): string {
  return `You maintain an assistant's long-term memory about its user. Today is ${today}.
Given the latest exchange and the current memory index, decide what durable facts to save, update or delete.
Save only facts useful in future conversations: identity, preferences, feedback on how the assistant should behave, ongoing projects, where things are, and dated events (exams, deadlines, appointments: type "event" with "when" as YYYY-MM-DD or ISO local date-time).
Skip anything already in the index unless it changed, anything trivial or momentary, secrets, and anything the assistant already saved this turn.
Answer with JSON only: {"ops":[{"op":"write","name":"kebab-case-id","description":"one line","type":"user|feedback|project|reference|event","body":"the fact","when":"optional"},{"op":"delete","name":"..."}]}. Use {"ops":[]} when nothing should change.

Current memory index:
${index || "(empty)"}`;
}

export function compactionPrompt(): string {
  return `Summarize the earlier part of this conversation between a user and their AI companion so the companion can continue without it.
Keep: facts about the user, decisions, promises and pending follow-ups, files/paths/commands that matter, delegated chats (session ids), and unfinished tasks. Drop chit-chat and raw tool output.
Write compact bullet points in the conversation's language, at most 400 words.`;
}
