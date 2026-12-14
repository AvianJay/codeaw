import fs from "node:fs";
import path from "node:path";
import { desktopEnvironment } from "../util/environment.js";
import type { FunctionTool, Tool } from "./llm.js";
import { qualifiedToolName, type McpConnection } from "./mcp-client.js";
import type { BuiltinTool } from "./tools.js";

export interface ToolDescriptor {
  id: string;
  version: 1;
  name: string;
  source: "native" | "bridge" | "mcp" | "provider";
  server?: string;
  capability: string;
  effects: string[];
  risk: "low" | "medium" | "high";
  approval: "none" | "ask" | "always" | "unavailable";
  scheduled: boolean;
  available: boolean;
  reason?: string;
}

export type ToolEntry = { descriptor: ToolDescriptor; fn: FunctionTool } & (
  | { source: "builtin"; tool: BuiltinTool }
  | { source: "mcp"; server: string; tool: string; conn: McpConnection });

// Every native binding must declare its effects, risk, and approval floor.
const native = new Map<string, [string, string, ToolDescriptor["risk"], ToolDescriptor["approval"]]>([
  ["den_connectors", ["connected.connectors.list", "network read", "high", "always"]],
  ["den_connector_tools", ["connected.connectors.discover", "network read", "high", "always"]],
  ["den_connector_request", ["connected.connectors.request", "network send", "high", "always"]],
  ["den_connector_status", ["connected.connectors.status", "network read", "high", "always"]],
  ["tako_agent_discover", ["connected.agents.discover", "network read", "high", "always"]],
  ["tako_agent_delegate", ["connected.agents.delegate", "network send", "high", "always"]],
  ["tako_agent_status", ["connected.agents.status", "network read", "high", "always"]],
  ["tako_agent_cancel", ["connected.agents.cancel", "network send", "high", "always"]],
  ["tako_capabilities", ["connected.mobile.discover", "network read", "high", "always"]],
  ["tako_request", ["connected.mobile.request", "network send", "high", "always"]],
  ["tako_request_status", ["connected.mobile.status", "network read", "high", "always"]],
  ["shell", ["execution.command", "execute", "high", "ask"]],
  ["shell_status", ["execution.observe", "read", "low", "none"]],
  ["shell_kill", ["execution.stop", "execute", "high", "ask"]],
  ["read_file", ["files.read", "read", "low", "none"]],
  ["write_file", ["files.write", "write", "medium", "ask"]],
  ["edit_file", ["files.edit", "write", "medium", "ask"]],
  ["copy_file", ["files.copy", "read write", "medium", "ask"]],
  ["move_file", ["files.move", "write remove", "high", "always"]],
  ["data_script", ["execution.script", "read write", "medium", "ask"]],
  ["list_dir", ["files.list", "read", "low", "none"]],
  ["search_files", ["files.search", "read", "low", "none"]],
  ["image_create", ["images.create", "network write publish", "high", "always"]],
  ["fetch_url", ["research.fetch", "network read", "high", "always"]],
  ["memory_read", ["memory.read", "read", "low", "none"]],
  ["memory_search", ["memory.search", "read", "low", "none"]],
  ["memory_write", ["memory.propose", "persist", "medium", "none"]],
  ["memory_delete", ["memory.propose", "persist", "medium", "none"]],
  ["profile_update", ["profile.propose", "persist", "medium", "none"]],
  ["persona_update", ["companion.persona.update", "persist", "high", "always"]],
  ["schedule_create", ["schedules.propose", "persist", "medium", "none"]],
  ["schedule_list", ["schedules.list", "read", "low", "none"]],
  ["schedule_cancel", ["schedules.cancel", "remove", "high", "always"]],
  ["now", ["time.read", "read", "low", "none"]],
  ["skill_list", ["skills.list", "read", "low", "none"]],
  ["skill_read", ["skills.read", "read", "low", "none"]],
  ["companion_state", ["companion.art.state", "read", "low", "none"]],
  ["animation_timing", ["companion.art.timing", "read", "low", "none"]],
  ["animation_state", ["companion.art.pose", "display", "low", "none"]],
  ["animation_play", ["companion.art.play", "display", "low", "none"]],
  ["drawing_draft", ["companion.art.drawing", "draft", "low", "none"]],
  ["animation_draft", ["companion.art.animation", "draft", "low", "none"]],
]);
const scheduled = new Set(["now", "memory_read", "memory_search", "schedule_list"]);
export const unavailableScripts = new Set(["python", "node", "run_script"]);
const trusted = new Map([
  ["ask_user", "communication.ask"], ["suggest_replies", "communication.suggest"], ["notify", "communication.notify"],
  ["get_cpa_quota", "quota.read"], ["list_conversations", "agents.discover"], ["follow_conversation", "runs.observe"],
]);

export function supportsWebSearch(model: string): boolean { return /(^|\/)gpt-|(^|\/)o\d/i.test(model); }

function builtin(tool: BuiltinTool): ToolEntry {
  const { name, description, parameters } = tool;
  const metadata = native.get(name);
  if (!metadata) throw new Error(`Unregistered companion tool: ${name}`);
  const [capability, effects, risk, approval] = metadata;
  // Preserve omitted fields in a persona patch on schema-normalizing endpoints.
  return { source: "builtin", tool, fn: { type: "function", name, description, parameters,
    ...((name === "persona_update" || name === "den_connector_request") && { strict: false }) }, descriptor: {
    id: `native:${name}`, version: 1, name, source: "native", capability, effects: effects.split(" "), risk,
    approval, scheduled: scheduled.has(name), available: true,
  } };
}

function mcp(conn: McpConnection, t: McpConnection["tools"][number]): ToolEntry {
  const { name: server, source } = conn.def;
  const name = qualifiedToolName(server, t.name);
  // Hints, descriptions and server names are not authority. Only the chat's
  // injected Codeaw endpoint can use the bridge's known capabilities.
  const bridge = source === "chat" && server === "codeaw";
  const safe = bridge && trusted.get(t.name);
  const publish = bridge && t.name === "show_files";
  const parameters = { ...t.inputSchema, type: "object", properties: t.inputSchema?.properties ?? {} };
  return { source: "mcp", conn, server, tool: t.name,
    fn: { type: "function", name, description: (t.description ?? t.annotations?.title ?? t.name).slice(0, 1024), parameters },
    descriptor: {
      id: bridge ? `bridge:${t.name}` : `mcp:${source}:${encodeURIComponent(server)}:${encodeURIComponent(t.name)}`,
      version: 1, name, server, source: bridge ? "bridge" : "mcp", capability: safe || (publish ? "files.publish" : bridge ? `bridge.${t.name}` : "external.call"),
      effects: publish ? ["read", "publish"] : safe ? [safe.startsWith("communication.") ? "send" : "read"] : ["execute"],
      risk: safe ? "low" : "high", approval: publish ? "always" : safe ? "none" : "ask", scheduled: false, available: true,
    },
  };
}

/** Model discovery and dispatch share the exact same bindings. Ambiguous
 * normalized MCP aliases fail closed rather than routing by registration order. */
export function toolRegistry(tools: BuiltinTool[], connections: McpConnection[], model: string, wakeup: boolean, providerSearch = true) {
  const entries = new Map<string, ToolEntry>();
  const collisions = new Set<string>();
  for (const tool of tools) {
    const entry = builtin(tool);
    if (!wakeup || entry.descriptor.scheduled) entries.set(tool.name, entry);
  }
  if (!wakeup) for (const conn of connections) for (const tool of conn.tools) {
    const entry = mcp(conn, tool);
    const name = entry.fn.name;
    if (entries.has(name)) { entries.delete(name); collisions.add(name); }
    else if (!collisions.has(name)) entries.set(name, entry);
  }
  const list: Tool[] = [...entries.values()].map(e => e.fn);
  if (!wakeup && providerSearch && supportsWebSearch(model)) list.push({ type: "web_search" });
  return { entries, list, collisions };
}

/** Only check executable candidates; discovery must never launch PATH programs. */
function detected(commands: string[]) {
  const env = desktopEnvironment();
  return (env.PATH ?? env.Path ?? "").split(path.delimiter).some(dir => path.isAbsolute(dir) && !dir.startsWith("\\\\") && commands.some(cmd => {
    const file = path.join(dir, process.platform === "win32" ? `${cmd}.exe` : cmd);
    try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; }
  }));
}

export function toolCatalog(tools: BuiltinTool[], model: string, ready: boolean, observed: ToolDescriptor[] = [], providerSearch = true) {
  const descriptors = [...tools.map(tool => builtin(tool).descriptor), ...observed];
  const web = providerSearch && supportsWebSearch(model);
  descriptors.push({ id: "provider:web_search", name: "web_search", source: "provider", capability: "research.search", version: 1,
    effects: ["network"], risk: "medium", approval: "none", scheduled: false, available: web, ...(!web && { reason: "model" }) });
  for (const [name, found] of [["python", detected(["python3", "python"])], ["node", detected(["node"])]] as const) {
    descriptors.push({ id: `native:${name}`, name, source: "native", capability: "execution.script", version: 1,
      effects: ["execute"], risk: "high", approval: "unavailable", scheduled: false, available: false, reason: found ? "no_isolation" : "not_found" });
  }
  return descriptors.map(d => !ready && d.available ? { ...d, available: false, reason: "setup" } : d);
}
