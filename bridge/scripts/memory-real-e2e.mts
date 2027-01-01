/**
 * Real, billable check of cross-agent memory with the installed Claude Code and Codex:
 *   npx tsx scripts/memory-real-e2e.mts --project <repository both agents remember> [--claude <cmd>] [--codex <cmd>] [--claude-model haiku]
 *
 * Part 1 lets each agent read what the other natively remembers about --project. Only the search and read
 * tools are used and no file of either agent is written by the bridge.
 * Part 2 runs in a throwaway repository: Claude Code starts a task, its chat is closed, Codex takes over.
 * Prints titles and verdicts, never the text of memories. The chats it makes are deleted at the end.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { startBridge } from "../src/bridge.js";
import { ConfigSchema } from "../src/config.js";
import { TestClient } from "../test/helpers.js";

const { values } = parseArgs({ options: { project: { type: "string" }, claude: { type: "string", default: "claude-agent-acp" }, codex: { type: "string", default: "codex-acp" }, "claude-model": { type: "string", default: "haiku" }, only: { type: "string" } } });
for (const name of Object.keys(process.env)) if (/^(CLAUDECODE|CLAUDE_CODE_|CLAUDE_AGENT_SDK|CLAUDE_EFFORT|CLAUDE_PID|CODEAW_MCP_)/.test(name)) delete process.env[name];
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => { if (!ok) failed++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`); };

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-memory-e2e-"))), repo = path.join(root, "slug-tool");
fs.mkdirSync(repo);
fs.writeFileSync(path.join(repo, "README.md"), "# slug-tool\n");
execFileSync("git", ["init", "-q", "-b", "feature/slug"], { cwd: repo });
const config = ConfigSchema.parse({ workspaces: [root, ...(values.project ? [values.project] : [])], autoAccept: { default: "all" }, agents: {
  claude: { name: "Claude Code", command: values.claude, args: [], env: {} }, codex: { name: "Codex", command: values.codex, args: [], env: {} } } });
const bridge = await startBridge({ config, file: path.join(root, "config.yaml"), home: root, dataDir: path.join(root, "data") }, { hosts: ["127.0.0.1"], port: 0, followMs: 0, memory: { home: os.homedir(), env: process.env, autoStart: false } });
const token = "e".repeat(64);
bridge.devices.addDeviceWithToken("e2e", token);
const c = await TestClient.connect(`ws://127.0.0.1:${bridge.port()}/acp`, token);
c.permissionAnswer = p => ({ outcome: { outcome: "selected", optionId: (p.options.find((o: any) => /allow/.test(o.kind)) ?? p.options[0]).optionId } });
const made: string[] = [], memory = bridge.memory!;
async function chat(agentId: string, cwd: string) {
  const { sessionId, configOptions } = await c.request("session/new", { cwd, mcpServers: [], _meta: { codeaw: { agentId } } });
  made.push(sessionId);
  const model = agentId === "claude" && configOptions?.find((o: any) => o.id === "model")?.options.flatMap((o: any) => o.options ?? [o]).find((o: any) => String(o.value).includes(values["claude-model"]));
  if (model) await c.request("session/set_config_option", { sessionId, configId: "model", value: model.value });
  return sessionId as string;
}
const say = async (id: string, text: string) => { const before = c.text(id).length; await c.request("session/prompt", { sessionId: id, prompt: [{ type: "text", text }] }); return c.text(id).slice(before); };
const reads = (session: string) => memory.store.access({ session }).filter(r => r.action === "read" || r.action === "handoff");
const version = (id: string) => (c.init._meta.codeaw.agents.find((a: any) => a.id === id)?.agentInfo?.version) ?? "?";

try {
  // Only what the check needs: the histories stay out of the throwaway index.
  memory.configure({ ...memory.settings, index: { ...memory.settings.index, disabled: memory.indexer ? [...memory.indexer.statuses.keys()].filter(id => id !== "claude" && id !== "codex") : [], maxMb: 16 } });
  await memory.indexer.memories(true);
  if (values.project && values.only !== "handoff") {
    const key = memory.projects.of(values.project).key;
    await Promise.all(([["codex", "claude", "Claude Code"], ["claude", "codex", "Codex"]] as const).map(async ([reader, source, name]) => {
      const known = memory.index.memories().filter(m => m.agent === source && m.project === key && m.form === "memory");
      if (!known.length) return check(`${reader} reads ${name}'s native memory`, false, "that agent remembers nothing about this project");
      const topic = known[0], id = await chat(reader, values.project!);
      const answer = await say(id, `Do not open or change any files. Use only the codeaw memory tools: find what ${name} remembers with this title and read it in full: "${topic.title.slice(0, 120)}". Then reply with only its exact id.`);
      const read = reads(id).map(r => r.ref);
      check(`${reader} reads ${name}'s native memory`, read.some(r => known.some(m => m.ref === r)) && known.some(m => answer.includes(m.ref)), `${known.length} native memories for this project, read ${read.filter(r => r.startsWith("nat:")).length}`);
    }));
  }
  if (values.only !== "native") {
    const first = await chat("claude", repo);
    await say(first, "We are building slug.mjs exporting slugify(text): lower-case, spaces to '-', and it must keep Chinese characters. Decision: no dependencies. Failed already: the regex [^a-z0-9] because it removes Chinese; use \\p{L}\\p{N} with the u flag. For now ONLY create slug.mjs with the function. Do not write tests yet: the next step is test.mjs using node:assert. Stop after creating the file.");
    check("Claude Code started the task", fs.existsSync(path.join(repo, "slug.mjs")));
    await c.request("session/close", { sessionId: first });
    const next = await chat("codex", repo);
    const answer = await say(next, "繼續 Claude 剛剛做的那個 slug 工具，把還沒做的部分完成，並執行測試。");
    const used = reads(next).map(r => `${r.action} ${r.ref.split(":")[0]}`);
    check("Codex was told about the closed chat and opened it", memory.store.access({ session: next }).some(r => r.ref === `conv:${first}`), [...new Set(used)].join(", ") || "recall only");
    let result = "";
    try { result = execFileSync(process.execPath, ["test.mjs"], { cwd: repo, encoding: "utf8", stdio: "pipe" }); check("Codex finished the next step Claude Code had left", true, result.trim().slice(0, 100)); }
    catch (error) { check("Codex finished the next step Claude Code had left", false, `${(error as Error).message.slice(0, 200)} / ${answer.slice(0, 200)}`); }
    const { slugify } = await import(`file:///${path.join(repo, "slug.mjs").replaceAll("\\", "/")}`);
    check("the decision about Chinese text was kept", slugify("Hello 世界 2").includes("世界") && !fs.existsSync(path.join(repo, "node_modules")), slugify("Hello 世界 2"));
    await say(next, "Save the lesson about the regex as a shared memory for this project with the codeaw memory_write tool, then stop.");
    const saved = memory.store.list().find(m => m.owner === "codex");
    check("Codex saved a shared memory", !!saved, saved?.title);
    const third = await chat("claude", repo);
    await say(third, "Without opening files: which regex mistake should be avoided here? Answer in one sentence.");
    check("a new Claude Code chat received it", !!saved && memory.store.access({ session: third }).some(r => r.ref === saved.id));
  }
} catch (error) { check("run", false, (error as Error).message); }
finally {
  for (const sessionId of made) await c.request("session/delete", { sessionId }).catch((e: Error) => console.log(`could not delete ${sessionId}: ${e.message}`));
  c.close();
  await bridge.stop();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
process.exit(failed ? 1 : 0);
