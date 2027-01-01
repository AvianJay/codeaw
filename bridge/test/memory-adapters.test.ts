import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createProviders } from "../src/memory/providers/adapters.js";
import type { MemoryProvider, TranscriptDoc } from "../src/memory/types.js";
import { claudeHome, codexHome, repository } from "./memory-fixtures.js";

const ID = "33333333-3333-4333-8333-333333333333";
let home: string;
const put = (file: string, body: string | object[]) => {
  const full = path.join(home, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, typeof body === "string" ? body : body.map(x => JSON.stringify(x)).join("\n") + "\n");
};
const providers = (agents: object = {}, env: Record<string, string> = {}, cwds: string[] = []) => createProviders(agents as never, { env, home, custom: [], cwds: () => cwds });
const get = (all: MemoryProvider[], id: string) => all.find(p => p.id === id)!;
/** Everything a provider would put into the index. */
async function docs(p: MemoryProvider) {
  const out: { title?: string; cwd?: string; docs: Pick<TranscriptDoc, "role" | "text">[] }[] = [];
  for (const c of await p.conversations!()) {
    const parser = p.parser!(c), found: TranscriptDoc[] = [];
    fs.readFileSync(c.file, "utf8").split("\n").filter(Boolean).forEach((l, n) => found.push(...parser.line(Buffer.from(l), n) ?? []));
    const open = parser.open?.(true)?.doc;
    if (open) found.push(open);
    out.push({ title: c.title ?? parser.info.title, cwd: c.cwd ?? parser.info.cwd, docs: found.map(({ role, text }) => ({ role, text })) });
  }
  return out;
}
beforeEach(() => { home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-adapt-"))); });
afterEach(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

it("reads the histories of agents without a memory of their own", async () => {
  put(".kimi-code/sessions/wd_x/session_1/state.json", JSON.stringify({ title: "Kimi title", workDir: "/work" }));
  put(".kimi-code/sessions/wd_x/session_1/agents/main/wire.jsonl", [
    { type: "turn.prompt", time: 1, input: [{ type: "text", text: "kimi question" }] },
    { type: "context.append_loop_event", time: 2, event: { type: "content.part", part: { type: "think", think: "HIDDEN" } } },
    { type: "context.append_loop_event", time: 3, event: { type: "content.part", part: { type: "text", text: "kimi " } } },
    { type: "context.append_loop_event", time: 4, event: { type: "content.part", part: { type: "text", text: "answer" } } }]);
  put(".dsh/sessions/w/abc/session.v1.jsonl", [{ type: "session", cwd: "/old" }]);
  put(".dsh/sessions/w/abc/session.v3.jsonl", [
    { type: "session", cwd: "/deep", createdAt: "2026-12-01T00:00:00Z" }, { type: "session/title", data: { title: "Deep title" } },
    { type: "user/message", data: { content: "deep question" } }, { type: "assistant/message", data: { message: { reasoning_content: "HIDDEN", content: "deep answer" } } },
    { type: "tool/call", data: { name: "bash", arguments: "{\"command\":\"ls\"}" } }, { type: "tool/result", data: { content: "HIDDEN" } }]);
  put(`.omp/agent/sessions/--work--/2026-12-01T00-00-00-000Z_${ID}.jsonl`, [
    { type: "session", cwd: "/work", timestamp: "2026-12-01T00:00:00Z" }, { type: "title", title: "Pi title" },
    { type: "message", message: { role: "user", content: "pi question" } }, { type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "HIDDEN" }, { type: "text", text: "pi answer" }] } },
    { type: "message", message: { role: "user", attribution: "agent", content: "HIDDEN" } }]);
  put(`.gemini/antigravity-cli/brain/${ID}/.system_generated/logs/transcript_full.jsonl`, [
    { type: "SYSTEM", content: "HIDDEN" }, { type: "USER_INPUT", source: "USER_EXPLICIT", content: "agy question" },
    { type: "PLANNER_RESPONSE", thinking: "HIDDEN", content: "agy answer" }, { type: "TOOL_RESULT", content: "HIDDEN" }]);
  put(".gemini/projects.json", JSON.stringify({ projects: { "/work": "work" } }));
  put(".gemini/tmp/work/chats/session-1.jsonl", [{ type: "user", content: [{ text: "gemini question" }] }, { type: "gemini", thoughts: ["HIDDEN"], content: "gemini answer" }]);
  put(".gemini/tmp/work/memory/build.md", "# Build\nUse ninja");
  put(".gemini/GEMINI.md", "HIDDEN instructions");

  const all = providers();
  const expected: [string, string, string?][] = [["kimi", "kimi", "Kimi title"], ["deepseek", "deep", "Deep title"], ["omp", "pi", "Pi title"], ["antigravity", "agy"], ["gemini", "gemini"]];
  for (const [id, word, title] of expected) {
    const found = await docs(get(all, id));
    expect(found, id).toHaveLength(1);
    expect(found[0].docs.slice(0, 2), id).toEqual([{ role: "user", text: `${word} question` }, { role: "assistant", text: `${word} answer` }]);
    expect(JSON.stringify(found), id).not.toContain("HIDDEN");
    if (title) expect(found[0].title).toBe(title);
  }
  expect((await docs(get(all, "deepseek")))[0].cwd).toBe("/deep");
  expect(await get(all, "gemini").memories!()).toMatchObject([{ title: "Build", cwd: "/work", scope: "project" }]);
  expect(get(all, "kimi").capabilities.memory).toBe(false);
});

it("finds nothing, quietly, where nothing is installed or a file is damaged", async () => {
  for (const p of providers()) {
    expect(p.installed(), p.id).toBe(false);
    expect(await p.memories?.() ?? [], p.id).toEqual([]);
    expect(await p.conversations?.() ?? [], p.id).toEqual([]);
  }
  put(".claude/projects/x/memory/broken.md", "---\nname: [unclosed\n---\nstill readable\n");
  put(`.claude/projects/x/${ID}.jsonl`, "not json\n{\"type\":\"user\",\"message\":null}\n{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"fine\"}}\n");
  expect((await get(providers(), "claude").memories!())[0].body).toContain("still readable");
  expect((await docs(get(providers(), "claude")))[0].docs).toEqual([{ role: "user", text: "fine" }]);
});

it("follows the locations an agent is configured with and never changes a file", async () => {
  const cwd = repository(home, "yabus"), away = path.join(home, "elsewhere");
  claudeHome(away, cwd); codexHome(away, cwd);
  const p = providers({ claude: { command: "x", args: [], env: {} } }, { CLAUDE_CONFIG_DIR: path.join(away, ".claude"), CODEX_HOME: path.join(away, ".codex") });
  const snapshot = () => fs.readdirSync(away, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => { const f = path.join(e.parentPath, e.name), s = fs.statSync(f); return [f, s.size, s.mtimeMs]; });
  const before = snapshot();
  const claude = await get(p, "claude").memories!();
  expect(claude).toMatchObject([{ cwd, scope: "project", type: "project", title: "Push needs the bundle id as APNs topic" }]);
  const codex = await get(p, "codex").memories!();
  expect(codex.map(m => [m.form, m.scope])).toEqual([["memory", "project"], ["memory", "global"], ["summary", "project"]]);
  expect(codex[2]).toMatchObject({ cwd, session: "22222222-2222-4222-8222-222222222222" });
  await docs(get(p, "claude")); await docs(get(p, "codex"));
  expect(snapshot()).toEqual(before);
});
