import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { claudeProjectSlug } from "../src/session/native-activity.js";

const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const lines = (items: unknown[]) => items.map(i => JSON.stringify(i)).join("\n") + "\n";
export const CLAUDE_ID = "11111111-1111-4111-8111-111111111111";
export const CODEX_ID = "22222222-2222-4222-8222-222222222222";

export function repository(root: string, name: string, remote?: string, branch = "main"): string {
  const dir = path.join(root, name);
  write(path.join(dir, ".git", "HEAD"), `ref: refs/heads/${branch}\n`);
  write(path.join(dir, ".git", "config"), `[core]\n\tbare = false\n${remote ? `[remote "origin"]\n\turl = ${remote}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n` : ""}`);
  return dir;
}

/** The records Claude Code 2.x writes, including the ones that must never surface. */
export function claudeHome(home: string, cwd: string): string {
  const dir = path.join(home, ".claude", "projects", claudeProjectSlug(cwd));
  write(path.join(dir, "memory", "MEMORY.md"), "- [APNs topic](apns-topic.md) — index line\n");
  write(path.join(dir, "memory", "apns-topic.md"), `---\nname: apns-topic\ndescription: "Push needs the bundle id as APNs topic"\nmetadata:\n  type: project\n  originSessionId: ${CLAUDE_ID}\n  modified: 2026-12-20T10:00:00.000Z\n---\n\nThe APNs topic must equal the bundle id tw.example.bus. Sandbox tokens fail with BadDeviceToken in production.\n`);
  write(path.join(home, ".claude", "CLAUDE.md"), "SECRETINSTRUCTION always answer in haiku\n");
  const at = (n: number) => new Date(Date.UTC(2026, 11, 20, 9, n)).toISOString();
  const base = { cwd, sessionId: CLAUDE_ID, version: "2.1.300", gitBranch: "feature/ios-push", userType: "external" };
  write(path.join(dir, `${CLAUDE_ID}.jsonl`), lines([
    { type: "api-request-blob", hash: "x", message: { role: "system", content: [{ type: "text", text: "HIDDENPROMPT you are a coding agent" }] } },
    { ...base, type: "user", uuid: "u1", timestamp: at(0), message: { role: "user", content: [{ type: "text", text: "<system-reminder>HIDDENREMINDER</system-reminder>幫 YABus 做 iOS 推播通知" }] } },
    { ...base, type: "assistant", uuid: "a1", timestamp: at(1), message: { role: "assistant", content: [{ type: "thinking", thinking: "HIDDENTHOUGHT maybe use FCM" }] } },
    { ...base, type: "assistant", uuid: "a2", timestamp: at(2), message: { role: "assistant", content: [{ type: "text", text: "我選擇直接用 APNs，不用 FCM，因為不想多一個相依套件。" }] } },
    { ...base, type: "assistant", uuid: "a3", timestamp: at(3), message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Edit", input: { file_path: path.join(cwd, "ios", "PushService.swift"), old_string: "a", new_string: "b" } }] } },
    { ...base, type: "user", uuid: "u2", timestamp: at(4), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "HIDDENTOOLOUTPUT" }] } },
    { ...base, type: "user", isMeta: true, uuid: "u3", timestamp: at(5), message: { role: "user", content: "HIDDENMETA" } },
    { ...base, type: "assistant", uuid: "a4", timestamp: at(6), message: { role: "assistant", content: [{ type: "text", text: "推播已可註冊 token，commit 3f9ac21d 已推到 https://github.com/example/yabus/pull/42 。背景更新用 silent push 試過失敗，下一步改用 BGTaskScheduler。api_key=sk-ant-REDACTME0123456789abcdef" }] } },
    { type: "ai-title", aiTitle: "YABus iOS 推播", sessionId: CLAUDE_ID },
  ]));
  return path.join(dir, `${CLAUDE_ID}.jsonl`);
}

/** Codex memories and a rollout with both event generations. */
export function codexHome(home: string, cwd: string): string {
  const root = path.join(home, ".codex");
  write(path.join(root, "memories", "MEMORY.md"), `# Task Group: ${cwd} gradle build repair\n\nscope: Android build\napplies_to: cwd=${cwd}; reuse_rule=same checkout\n\n## Reusable knowledge\n\n- Gradle fails with "Daemon compilation failed" when the pub cache is on another drive; set kotlin.incremental=false.\n\n# Task Group: general shell habits\n\nscope: any\n\n- Prefer rg over grep.\n`);
  write(path.join(root, "memories", "raw_memories.md"), "HIDDENRAW draft\n");
  write(path.join(root, "memories", "rollout_summaries", "2026-12-21T01-02-03-abcd-gradle.md"), `thread_id: ${CODEX_ID}\nupdated_at: 2026-12-21T02:00:00+00:00\nrollout_path: x\ncwd: \\\\?\\${cwd}\n\n# Repaired the Gradle build\n\nDisabled incremental Kotlin.\n`);
  write(path.join(root, "AGENTS.md"), "SECRETINSTRUCTION for codex\n");
  write(path.join(root, "session_index.jsonl"), lines([{ id: CODEX_ID, thread_name: "Gradle build repair", updated_at: "2026-12-21T02:00:00Z" }]));
  const t = (n: number) => new Date(Date.UTC(2026, 11, 21, 1, n)).toISOString();
  const file = path.join(root, "sessions", "2026", "12", "21", `rollout-2026-12-21T01-02-03-${CODEX_ID}.jsonl`);
  write(file, lines([
    { timestamp: t(0), type: "session_meta", payload: { id: CODEX_ID, timestamp: t(0), cwd, base_instructions: { text: "HIDDENPROMPT" }, git: { branch: "fix/gradle", repository_url: "https://github.com/example/yabus.git" } } },
    { timestamp: t(0), type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "HIDDENDEVELOPER" }] } },
    { timestamp: t(1), type: "event_msg", payload: { type: "user_message", message: "Gradle daemon compilation failed, please fix the build" } },
    { timestamp: t(1), type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "text", text: "Gradle daemon compilation failed, please fix the build" }] } } },
    { timestamp: t(2), type: "event_msg", payload: { type: "agent_reasoning", text: "HIDDENTHOUGHT" } },
    { timestamp: t(2), type: "response_item", payload: { type: "reasoning", summary: [{ text: "HIDDENTHOUGHT" }] } },
    { timestamp: t(3), type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: "gradlew assembleDebug" }), call_id: "c1" } },
    { timestamp: t(3), type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "HIDDENTOOLOUTPUT" } },
    { timestamp: t(4), type: "event_msg", payload: { type: "item_completed", item: { type: "FileChange", changes: { [path.join(cwd, "android", "gradle.properties")]: { type: "update" } } } } },
    { timestamp: t(5), type: "event_msg", payload: { type: "item_completed", item: { type: "AgentMessage", content: [{ type: "Text", text: "Fixed: kotlin.incremental=false in gradle.properties lets the daemon compile across drives." }] } } },
  ]));
  return file;
}

export function hermesHome(dir: string, cwd: string): void {
  write(path.join(dir, "memories", "MEMORY.md"), "Tailscale exit nodes break DNS on this host; set accept-dns=false.\n§\nProject uses tabs, not spaces\n");
  write(path.join(dir, "memories", "USER.md"), "Prefers short answers in Traditional Chinese\n");
  write(path.join(dir, "SOUL.md"), "SECRETINSTRUCTION persona\n");
  const db = new DatabaseSync(path.join(dir, "state.db"));
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, parent_session_id TEXT, started_at REAL, ended_at REAL, end_reason TEXT, cwd TEXT, git_branch TEXT, title TEXT, model_config TEXT, archived INT DEFAULT 0, hidden INT DEFAULT 0);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, tool_calls TEXT, timestamp REAL, reasoning TEXT, reasoning_content TEXT, active INT DEFAULT 1, compacted INT DEFAULT 0, _compressed_summary INT DEFAULT 0)`);
  db.prepare("INSERT INTO sessions(id,source,started_at,cwd,git_branch,title) VALUES(?,?,?,?,?,?)").run("herm-1", "cli", 1797800000, cwd, "main", "DNS outage after exit node");
  const add = db.prepare("INSERT INTO messages(session_id,role,content,tool_calls,timestamp,reasoning,active,compacted) VALUES('herm-1',?,?,?,?,?,?,?)");
  add.run("system", "HIDDENPROMPT", null, 1797800000, null, 1, 0);
  add.run("user", "DNS stops resolving when I enable the Tailscale exit node", null, 1797800010, null, 1, 0);
  add.run("assistant", "\u0000json:" + JSON.stringify([{ type: "text", text: "Fixed by tailscale up --accept-dns=false and restarting systemd-resolved." }]), null, 1797800020, "HIDDENTHOUGHT", 0, 1);
  add.run("assistant", "REWOUND answer the user took back", null, 1797800030, null, 0, 0);
  add.run("tool", "HIDDENTOOLOUTPUT", null, 1797800040, null, 1, 0);
  db.close();
}
