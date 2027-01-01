/**
 * How much an agent has to read to see another chat: the streaming chunks
 * `follow_conversation` used to return against whole messages.
 *
 *   npx tsx scripts/transcript-benchmark.ts [data/sessions directory] [logs per agent]
 *
 * Reads logs only, and prints totals per agent: no text, title, path or id of a chat.
 * Without a directory (or with "-") it measures a made-up conversation.
 */
import fs from "node:fs";
import path from "node:path";
import { transcriptPage } from "../src/mcp/conversations.js";
import { messageIndex, messagesPage, type MessageQuery } from "../src/session/messages.js";
import type { LogEntry } from "../src/session/types.js";

const MAX_LOG = 40 * 1024 * 1024, DEADLINE = Date.now() + 50_000;

interface Cost { calls: number; bytes: number; text: number; ms: number }
type Row = { chunks: Cost; latest: Cost; full: Cost; final: Cost };

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** Reads to the end of `next` the way a client would, one call per page. */
function drain(read: (cursor?: string) => any, next: (page: any) => string | undefined, text: (page: any) => number): Cost {
  const cost = { calls: 0, bytes: 0, text: 0, ms: 0 };
  for (let cursor: string | undefined, more = true; more;) {
    const started = performance.now(), page = read(cursor);
    cost.ms += performance.now() - started;
    cost.calls++;
    cost.bytes += size(page);
    cost.text += text(page);
    const following = next(page);
    more = following !== undefined && following !== cursor;
    cursor = following;
  }
  return cost;
}

const chunkText = (page: any) => page.chunks.reduce((n: number, c: any) => n + Buffer.byteLength(c.text ?? ""), 0);
const messageText = (page: any) => page.messages.reduce((n: number, m: any) => n + Buffer.byteLength(m.text ?? ""), 0);

function measure(entries: LogEntry[]): Row {
  const messages = (query: MessageQuery) => messagesPage(entries, "a", query) as any;
  messageIndex(entries); // The bridge keeps the index of an open chat.
  const once = (query: MessageQuery) => drain(() => messages(query), () => undefined, messageText);
  return {
    chunks: drain(cursor => transcriptPage(entries, "a", cursor), p => p.hasMore ? p.nextCursor : undefined, chunkText),
    latest: once({}),
    full: drain(cursor => messages({ order: "oldest", limit: 100, maxChars: 40_000, cursor }), p => p.hasMore ? p.nextCursor : undefined, messageText),
    final: once({ finalOnly: true, limit: 1 }),
  };
}

function madeUp(): LogEntry[] {
  const entries: LogEntry[] = [];
  const add = (entry: any) => entries.push({ seq: entries.length + 1, t: 0, ...entry });
  const say = (sessionUpdate: string, mid: string, text: string, codeaw = {}) =>
    add({ kind: "update", update: { sessionUpdate, content: { type: "text", text }, _meta: { codeaw: { mid, ...codeaw } } } });
  for (let turn = 0; turn < 40; turn++) {
    const turnPromptId = `p${turn}`;
    say("user_message_chunk", `u${turn}`, `Please fix issue ${turn} and run the tests.`, { promptId: turnPromptId });
    add({ kind: "event", event: { type: "state", state: "running", queued: 0, turnPromptId } });
    for (let step = 0; step < 4; step++) {
      for (let i = 0; i < 40; i++) say("agent_message_chunk", `m${turn}-${step}`, i % 9 ? "word " : "**A** ", { turnPromptId });
      if (step < 3) add({ kind: "update", update: { sessionUpdate: "tool_call", toolCallId: `t${turn}-${step}`, title: "Read src/a.ts", status: "completed" } });
    }
    add({ kind: "event", event: { type: "state", state: "idle", queued: 0, stopReason: "end_turn", completedTurn: { promptId: turnPromptId, startedAt: 0, endedAt: 0 } } });
  }
  return entries;
}

function load(dir: string): LogEntry[] | undefined {
  const files = fs.readdirSync(dir).filter(f => f.endsWith(".jsonl")).map(f => path.join(dir, f));
  const file = files.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size)[0];
  if (!file || fs.statSync(file).size > MAX_LOG) return undefined;
  return fs.readFileSync(file, "utf8").split("\n").flatMap(line => {
    try { return line ? [JSON.parse(line) as LogEntry] : []; } catch { return []; }
  });
}

const groups = new Map<string, Row[]>([["made up", [measure(madeUp())]]]);
const root = process.argv[2], perAgent = Number(process.argv[3] ?? 5);
if (root && root !== "-") {
  const sizes = fs.readdirSync(root).flatMap(name => {
    const dir = path.join(root, name);
    try {
      const bytes = Math.max(0, ...fs.readdirSync(dir).filter(f => f.endsWith(".jsonl")).map(f => fs.statSync(path.join(dir, f)).size));
      return bytes && bytes <= MAX_LOG ? [{ agent: name.split("_")[0], dir, bytes }] : [];
    } catch { return []; }
  }).sort((a, b) => b.bytes - a.bytes);
  const taken = new Map<string, number>();
  for (const { agent, dir } of sizes) {
    const n = taken.get(agent) ?? 0;
    if (n >= perAgent || Date.now() > DEADLINE) continue;
    const entries = load(dir);
    if (!entries?.length) continue;
    const row = measure(entries);
    if (row.chunks.text < 20_000) continue; // Only long conversations say anything.
    taken.set(agent, n + 1);
    groups.set(agent, [...groups.get(agent) ?? [], row]);
  }
}

const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`;
console.log("| agent | chats | way of reading | calls | output | text in it | density | slowest-chat avg per call |\n|---|---|---|---|---|---|---|---|");
for (const [agent, rows] of groups) {
  for (const [key, label] of [["chunks", "before: all chunks"], ["full", "after: all messages"], ["latest", "after: latest page"], ["final", "after: final answer"]] as const) {
    const sum = (f: keyof Cost) => rows.reduce((n, r) => n + r[key][f], 0);
    const perCall = Math.max(...rows.map(r => r[key].ms / r[key].calls));
    console.log(`| ${agent} | ${rows.length} | ${label} | ${sum("calls")} | ${kb(sum("bytes"))} | ${kb(sum("text"))} | ${(100 * sum("text") / sum("bytes")).toFixed(0)}% | ${perCall.toFixed(1)} ms |`);
  }
}
