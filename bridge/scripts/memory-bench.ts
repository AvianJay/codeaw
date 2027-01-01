/**
 * Measures the memory index on a synthetic history: npx tsx scripts/memory-bench.ts [messages]
 * Uses a temporary folder; never reads the histories of whoever runs it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { MemoryService } from "../src/memory/service.js";
import { SessionStore } from "../src/session/store.js";
import { safeName } from "../src/util/paths.js";
import type { SessionMeta } from "../src/session/types.js";

const total = Number(process.argv[2]) || 100_000, per = 100;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-memory-bench-"));
const WORDS = ("build test deploy cache token session bridge index memory agent query server client widget layout socket retry timeout branch commit release android gradle swift push notification database migration " +
  "schema parser lexer stream buffer thread worker queue lock crash restore backup policy grant scope project shared private search rank merge filter cursor budget").split(" ");
const ZH = "推播通知記憶搜尋索引專案對話橋接權限分享備份還原測試部署設定錯誤修正版本分支資料庫連線逾時重試快取".match(/../g)!;
let seed = 42;
const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >>> 9) % n; };
const sentence = () => Array.from({ length: 12 + rnd(40) }, () => rnd(4) ? WORDS[rnd(WORDS.length)] : ZH[rnd(ZH.length)]).join(" ");
const ms = (n: number) => `${n.toFixed(1)} ms`, mb = (n: number) => `${(n / 1048576).toFixed(0)} MB`;

const slug = (n: number) => `s${n.toString().padStart(6, "0")}`;
const chats = Math.ceil(total / per);
console.log(`${process.versions.bun ? `Bun ${process.versions.bun}` : `Node ${process.versions.node}`} on ${process.platform} ${process.arch}, ${total} messages in ${chats} chats`);
for (let i = 0; i < chats; i++) {
  const agentId = i % 2 ? "codex" : "claude", id = `${agentId}:${slug(i)}`, dir = path.join(root, "sessions", safeName(id)), at = 1_760_000_000_000 + i * 600_000;
  fs.mkdirSync(dir, { recursive: true });
  const meta: SessionMeta = { id, agentId, backendId: slug(i), cwd: path.join(root, `project${i % 20}`), title: `${WORDS[i % WORDS.length]} ${ZH[i % ZH.length]} ${i}`,
    createdAt: new Date(at).toISOString(), updatedAt: new Date(at).toISOString(), origin: "bridge", epoch: "e", lastSeq: per };
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta));
  fs.writeFileSync(path.join(dir, "events.jsonl"), Array.from({ length: per }, (_, n) => JSON.stringify({ seq: n + 1, t: at + n * 1000, kind: "update",
    update: { sessionUpdate: n % 2 ? "agent_message_chunk" : "user_message_chunk", content: { type: "text", text: i === 7 && n === 51 ? `unique needle xylophone ${sentence()}` : sentence() }, _meta: { codeaw: { mid: `m${n}` } } } })).join("\n") + "\n");
}

const names: Record<string, string> = { claude: "Claude Code", codex: "Codex" };
const memory = new MemoryService({ dataDir: root, hostName: "bench", sessions: new SessionStore(root), agents: {}, live: () => undefined, agentName: id => names[id], native: false, autoStart: false, env: {}, home: root });
const loop = monitorEventLoopDelay({ resolution: 5 });
const timed = async <T>(run: () => Promise<T>) => { const start = performance.now(); const value = await run(); return { value, time: performance.now() - start }; };
try {
  for (let i = 0; i < 2000; i++) memory.store.create({ scope: "shared", title: `Fact ${i}`, body: `${sentence()} ${i}` }, { agent: "codex" }, { allowSimilar: true });
  loop.enable();
  const cpu = process.cpuUsage();
  const pass = await timed(() => memory.indexer.pass());
  const used = process.cpuUsage(cpu);
  console.log(`first index    ${(pass.time / 1000).toFixed(1)} s, ${Math.round(total / pass.time * 1000)} messages/s, CPU ${Math.round((used.user + used.system) / 10 / pass.time)}%, event loop p99 ${ms(loop.percentile(99) / 1e6)} max ${ms(loop.max / 1e6)}`);
  console.log(`index size     ${mb(memory.index.sizeBytes())}, process ${mb(process.memoryUsage.rss())}`);
  console.log(`unchanged pass ${ms((await timed(() => memory.indexer.pass())).time)}`);
  const user = { kind: "user", id: "bench" } as const;
  const agent = memory.agentActor({ id: "codex:new", agentId: "codex", backendId: "new", cwd: path.join(root, "project7"), createdAt: "", updatedAt: "", origin: "bridge", epoch: "", lastSeq: 0 });
  await memory.search(user, { query: "warm up" });
  for (const [label, actor, query] of [["rare word", user, "xylophone needle"], ["common words", user, "build test deploy cache"], ["Chinese", user, "推播通知的權限設定"], ["agent, own project", agent, "database migration 逾時"], ["nothing", user, "zzzqqq"]] as const) {
    const times: number[] = [];
    let hits = 0;
    for (let i = 0; i < 15; i++) { const r = await timed(() => memory.search(actor, { query })); times.push(r.time); hits = r.value.results.length; }
    times.sort((a, b) => a - b);
    console.log(`search ${label.padEnd(19)} median ${ms(times[7])}, worst ${ms(times[14])}, ${hits} results`);
  }
  const found = await memory.search(user, { query: "xylophone needle" });
  if (found.results[0]?.sessionId !== `codex:${slug(7)}`) throw new Error("the needle was not found");
  console.log(`read around    ${ms((await timed(() => memory.read(user, { id: found.results[0].ref }))).time)}`);
  fs.appendFileSync(path.join(root, "sessions", safeName(`codex:${slug(3)}`), "events.jsonl"), JSON.stringify({ seq: per + 1, t: Date.now(), kind: "update", update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "brandnew marmalade" } } }) + "\n");
  memory.touch(`codex:${slug(3)}`);
  const fresh = await timed(() => memory.search(user, { query: "marmalade" }));
  if (!fresh.value.results.length) throw new Error("a new message was not found");
  console.log(`new message searchable after ${ms(fresh.time)}`);
} finally {
  loop.disable();
  await memory.stop();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
