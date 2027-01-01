import { afterEach, expect, it } from "vitest";
import { newFakeSession, promptText, startTestBridge, TestClient, type TestBridge } from "./helpers.js";
import { repository } from "./memory-fixtures.js";

let tb: TestBridge | undefined, c: TestClient | undefined;
afterEach(async () => { c?.close(); await tb?.stop(); tb = undefined; });
const sse = (events: object[]) => new Response(events.map(e => `event: ${(e as { type: string }).type}\r\ndata: ${JSON.stringify(e)}\r\n\r\n`).join(""), { headers: { "content-type": "text/event-stream" } });
const done = (item: object) => [{ type: "response.output_item.done", output_index: 0, item }, { type: "response.completed", response: { status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }];
const say = (text: string) => sse(done({ type: "message", role: "assistant", content: [{ type: "output_text", text }] }));
const call = (name: string, args: object) => sse(done({ type: "function_call", call_id: `c${Math.random()}`, name, arguments: JSON.stringify(args) }));

async function start(steps: (() => Response)[], requests: any[]) {
  tb = await startTestBridge({ mcpHttp: true,
    fetchImpl: async (url, init) => {
      if (!String(url).endsWith("/responses")) return Response.json({ data: [{ id: "test-model" }] });
      requests.push(JSON.parse(String(init?.body)));
      return (steps.shift() ?? (() => say("ok")))();
    },
    companion: { apiKey: "sk-test", baseUrl: "http://gateway.test", model: "test-model", mode: "full", importClaudeMcp: false, briefing: { enabled: false }, checkins: { enabled: false } } });
  c = await TestClient.connect(tb.url, tb.tokenFor("phone"));
}

it("lets the Companion search, take over and add to what every agent knows", async () => {
  const requests: any[] = [], steps: (() => Response)[] = [];
  await start(steps, requests);
  const repo = repository(tb!.home, "yabus", "https://github.com/example/yabus.git");
  const { sessionId: work } = await newFakeSession(c!, repo);
  await c!.request("session/prompt", promptText(work, "echo The axolotl importer needs UTF-16"));
  tb!.bridge.memory!.setPolicy({ preset: "agents", agents: ["fake", "companion"] });

  const { sessionId } = await c!.request("_codeaw/companion/home", {});
  await c!.request("session/load", { sessionId, cwd: "", mcpServers: [] });
  const result = () => JSON.stringify(requests.at(-1).input.at(-1));
  steps.push(() => call("memory_search", { query: "axolotl importer", everyone: true }), () => say("found"));
  await c!.request("session/prompt", promptText(sessionId, "有誰處理過 axolotl importer？"));
  expect(result()).toContain(`conv:${work}`);
  steps.push(() => call("memory_read", { name: `conv:${work}` }), () => say("read"));
  await c!.request("session/prompt", promptText(sessionId, "read it"));
  expect(result()).toContain("needs UTF-16");
  steps.push(() => call("memory_handoff", { query: "axolotl", agent: "fake" }), () => say("handed"));
  await c!.request("session/prompt", promptText(sessionId, "handoff"));
  expect(result()).toContain("Reference data");
  await c!.waitFor(() => c!.events(sessionId, "card").some(e => e.event.card.kind === "memory_use"));

  steps.push(() => call("memory_share", { title: "Importer", content: "Axolotl exports are UTF-16", scope: "shared" }), () => say("shared"));
  await c!.request("session/prompt", promptText(sessionId, "share it"));
  // Sharing with every project is the user's decision.
  const memory = tb!.bridge.memory!;
  expect(memory.store.proposals()).toMatchObject([{ kind: "create", author: { agent: "companion" } }]);
  memory.store.review(memory.store.proposals()[0].id, true, { agent: "user" });
  await c!.request("session/prompt", promptText(work, 'mcp memory_search {"query":"axolotl exports","kind":"memory"}'));
  expect(c!.text(work)).toContain("UTF-16");
});

it("offers no cross-agent tools when memory is off", async () => {
  const requests: any[] = [];
  await start([], requests);
  tb!.bridge.memory!.configure({ ...tb!.bridge.memory!.settings, enabled: false });
  const { sessionId } = await c!.request("_codeaw/companion/home", {});
  await c!.request("session/load", { sessionId, cwd: "", mcpServers: [] });
  await c!.request("session/prompt", promptText(sessionId, "hello"));
  const names = requests[0].tools.map((t: { name: string }) => t.name);
  expect(names).toContain("memory_search");
  expect(names).not.toContain("memory_share");
  expect(names).not.toContain("memory_handoff");
});

it("serves external MCP clients as the user", async () => {
  await start([], []);
  const { sessionId } = await newFakeSession(c!, tb!.home);
  await c!.request("session/prompt", promptText(sessionId, "echo The quokka runner is on port 7000"));
  let n = 0;
  const rpc = async (method: string, params: object = {}) => (await fetch(`${tb!.http}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${tb!.tokenFor("phone")}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method, params }) })).json() as any;
  const tool = async (name: string, args: object) => (await rpc("tools/call", { name, arguments: args })).result;
  expect((await rpc("tools/list")).result.tools.map((t: { name: string }) => t.name)).toEqual(expect.arrayContaining(["memory_search", "memory_read", "memory_write", "memory_handoff", "memory_sources"]));
  expect((await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } })).result.instructions).toContain("memory_search");
  const found = JSON.parse((await tool("memory_search", { query: "quokka runner" })).content[0].text);
  expect(found.results[0].id).toContain(sessionId);
  expect((await tool("memory_write", { content: "Quokka runs on 7000", scope: "shared" })).content[0].text).toContain("Saved as mem_");
  expect((await tool("memory_read", { id: "mem_0000000000000000" })).isError).toBe(true);
});
