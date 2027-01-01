/**
 * Records what a real bridge answers the Memory Center, from invented data only:
 *   npx tsx scripts/make-memory-fixture.mts  →  app/test/fixtures/memory_center.json
 * The app's tests and screenshots replay it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { claudeHome, codexHome, hermesHome, repository, CLAUDE_ID } from "../test/memory-fixtures.js";
import { newFakeSession, promptText, startTestBridge, TestClient } from "../test/helpers.js";
import { claudeProjectSlug } from "../src/session/native-activity.js";
import { link } from "../test/subbridge-fixture.js";

const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../app/test/fixtures/memory_center.json");
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-fixture-")));
const main = await startTestBridge({ home, mcpHttp: true, agentId: "claude", otherAgents: ["codex", "hermes"], memoryHome: home });
const office = await startTestBridge();
office.loaded.config.agents.fake.name = "Codex";
const clients: TestClient[] = [];
try {
  for (const [id, name] of [["claude", "Claude Code"], ["codex", "Codex"], ["hermes", "Hermes"]]) main.loaded.config.agents[id].name = name;
  const REMOTE = "https://github.com/example/YABus.git";
  const repo = repository(home, "yabus", REMOTE, "feature/ios-push"), shop = repository(home, "shop-api", "https://github.com/example/shop-api.git");
  claudeHome(home, repo); codexHome(home, repo);
  hermesHome(process.platform === "win32" ? path.join(home, "AppData", "Local", "hermes") : path.join(home, ".hermes"), repo);
  const c = await TestClient.connect(main.url, main.tokenFor("phone"));
  clients.push(c);
  const call = (method: string, params: object = {}) => c.request<any>(`_codeaw/memory/${method}`, params);
  const memory = main.bridge.memory!;
  memory.setPolicy({ preset: "full" });

  // A linked computer with the same project.
  await link(main, office);
  const remote = await TestClient.connect(office.url, office.tokenFor("phone"));
  clients.push(remote);
  const theirs = await newFakeSession(remote, repository(office.home, "yabus", REMOTE));
  await remote.request("session/prompt", promptText(theirs.sessionId, "echo 推播伺服器改用 HTTP/2 連線池，憑證三月到期"));
  await remote.request("session/prompt", promptText(theirs.sessionId, "title 推播伺服器連線池"));
  office.bridge.memory!.setPolicy({ preset: "trusted", bridges: { [main.bridge.subbridges.bridgeId]: { generation: "-", memory: true, conversations: "full", projects: "*", incoming: "review", sync: true } } });
  await main.bridge.subbridges.refresh(); await office.bridge.subbridges.refresh(); await main.bridge.subbridges.refresh();
  memory.setPolicy({ ...memory.store.policy, preset: "trusted", bridges: { [office.bridge.subbridges.bridgeId]: { generation: "-", memory: true, conversations: "summary", projects: "same", incoming: "review", sync: false } } });

  const project = memory.projects.of(repo);
  const place = { scope: "project" as const, project: project.key, projectName: project.name };
  const topic = memory.store.create({ ...place, title: "推播直接用 APNs，不經過 FCM", body: "決定直接串 APNs。原因：App 只有 iOS 版，FCM 會多一個相依套件和一層延遲。\n\nTopic 要用 bundle id `tw.example.bus`，VoIP 另外加 `.voip`。", type: "decision", tags: ["ios", "push"], sources: [`conv:claude:${CLAUDE_ID}`], pinned: true }, { agent: "claude", session: `claude:${CLAUDE_ID}` });
  memory.store.update(topic.id, { body: `${topic.body}\n\nSandbox 的 token 不能用在 production，會回 BadDeviceToken。` }, { agent: "codex" }, 1);
  memory.store.create({ ...place, title: "背景更新不要用 silent push", body: "試過 silent push，系統會節流，實測一小時只收到兩次。改用 BGTaskScheduler。", type: "failure" }, { agent: "claude" });
  memory.store.create({ ...place, title: "Android 要關掉 Kotlin 增量編譯", body: "pub cache 和專案在不同磁碟時，Gradle daemon 會編譯失敗。設定 `kotlin.incremental=false`。", type: "solution" }, { agent: "codex" });
  memory.store.create({ scope: "personal", title: "回覆使用繁體中文，先講結論", body: "使用者希望用繁體中文，先給結論再補細節。", type: "preference" }, { agent: "user" });
  memory.store.create({ scope: "shared", title: "測試機的 DNS 設定", body: "開啟 Tailscale exit node 後要加 `--accept-dns=false`，否則內網名稱解析會失敗。", type: "environment" }, { agent: "hermes" });
  await memory.indexer.pass(true);

  const { sessionId } = await newFakeSession(c, repo, { agentId: "codex", initialConfig: {} }).catch(() => newFakeSession(c, shop, { agentId: "hermes" }));
  await c.request("session/prompt", promptText(sessionId, `mcp memory_read ${JSON.stringify({ id: topic.id })}`));
  await c.request("session/prompt", promptText(sessionId, 'mcp memory_write {"content":"使用者習慣在晚上十點後合併 PR","title":"合併 PR 的時間","scope":"personal","reason":"連續三天都這樣要求"}'));
  await c.request("session/prompt", promptText(sessionId, "title 訂單 API 的通知"));
  memory.store.propose({ kind: "delete", memory: memory.store.list().find(m => m.type === "environment")!.id, baseRevision: 1, author: { agent: "claude" }, reason: "exit node 已經停用" });
  memory.store.propose({ kind: "update", memory: topic.id, baseRevision: 2, input: { body: `${topic.body}\n\n憑證改用 .p8 token，不必每年更新。` }, author: { agent: "codex" } });

  const conversation = `conv:claude:${CLAUDE_ID}`, native = memory.index.memories().find(m => m.provider === "claude")!.ref;
  const replies: Record<string, unknown> = {
    status: await call("status"), proposals: await call("proposals"), access: await call("access"), duplicates: await call("duplicates"),
    "list:shared": await call("list", { view: "shared" }), "list:native": await call("list", { view: "native" }), "list:conversations": await call("list", { view: "conversations" }),
    "list:archived": await call("list", { view: "archived" }), "list:deleted": await call("list", { view: "deleted" }),
    search: await call("search", { query: "推播" }),
    "read:memory": await call("read", { id: topic.id }), "read:history": await call("read", { id: topic.id, view: "history" }),
    "read:native": await call("read", { id: native }), "read:conversation": await call("read", { id: conversation }),
  };
  let text = JSON.stringify({ capturedAt: Date.now(), ids: { memory: topic.id, native, conversation }, replies }, null, 1);
  // Nothing of the computer it was made on: names, folders, ports.
  const swap = (from: string, to: string) => { for (const f of new Set([from, JSON.stringify(from).slice(1, -1)])) text = text.split(f).join(to); };
  for (const [dir, to] of [[home, "C:/work"], [office.home, "C:/office"]]) { swap(dir, to); swap(dir.toLowerCase(), to.toLowerCase()); swap(dir.replaceAll("\\", "/"), to); swap(dir.replaceAll("\\", "/").toLowerCase(), to.toLowerCase()); }
  swap(claudeProjectSlug(home), "C--work");
  text = text.replace(new RegExp(`"(bridge|name|title)": "${os.hostname().replace(/[^\w-]/g, ".")}"`, "g"), '"$1": "office-pc"').split(os.hostname()).join("office-pc");
  if (text.includes(os.userInfo().username) || text.includes("sk-ant")) throw new Error("the fixture would contain personal data");
  fs.writeFileSync(out, text + "\n");
  console.log(`${out}: ${Math.round(text.length / 1024)} KB, ${(replies.search as { results: unknown[] }).results.length} results`);
} finally {
  clients.forEach(x => x.close());
  await main.stop(); await office.stop();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.exit(0);
