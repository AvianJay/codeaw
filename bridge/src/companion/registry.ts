import { detectNode, detectPython } from "./scripts.js";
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
  ["shell", ["execution.command", "execute", "high", "ask"]],
  ["shell_status", ["execution.observe", "read", "low", "none"]],
  ["shell_kill", ["execution.stop", "execute", "high", "ask"]],
  ["python", ["execution.script", "execute", "high", "ask"]],
  ["node", ["execution.script", "execute", "high", "ask"]],
  ["read_file", ["files.read", "read", "low", "none"]],
  ["write_file", ["files.write", "write", "medium", "ask"]],
  ["edit_file", ["files.edit", "write", "medium", "ask"]],
  ["copy_file", ["files.copy", "read write", "medium", "ask"]],
  ["move_file", ["files.move", "write remove", "high", "always"]],
  ["data_script", ["execution.script", "read write", "medium", "ask"]],
  ["list_dir", ["files.list", "read", "low", "none"]],
  ["search_files", ["files.search", "read", "low", "none"]],
  ["image_create", ["images.create", "network write publish", "high", "always"]],
  ["search_web", ["research.search", "network read", "medium", "ask"]],
  ["fetch_url", ["research.fetch", "network read", "high", "always"]],
  ["memory_read", ["memory.read", "read", "low", "none"]],
  ["memory_search", ["memory.search", "read", "low", "none"]],
  ["memory_write", ["memory.propose", "persist", "medium", "none"]],
  ["memory_delete", ["memory.propose", "persist", "medium", "none"]],
  ["memory_share", ["memory.share", "persist", "medium", "none"]],
  ["memory_handoff", ["memory.handoff", "read", "low", "none"]],
  ["profile_update", ["profile.propose", "persist", "medium", "none"]],
  ["persona_update", ["companion.persona.update", "persist", "high", "always"]],
  ["schedule_create", ["schedules.propose", "persist", "medium", "none"]],
  ["schedule_list", ["schedules.list", "read", "low", "none"]],
  ["schedule_cancel", ["schedules.cancel", "remove", "high", "always"]],
  ["now", ["time.read", "read", "low", "none"]],
  ["board_ticket", ["orchestrator.board", "read persist remove", "medium", "ask"]],
  ["inbox_manage", ["orchestrator.inbox", "read persist", "medium", "ask"]],
  ["subagent_orchestrate", ["orchestrator.workers", "read execute network", "high", "always"]],
  ["git_pr_workflow", ["orchestrator.git", "read network publish", "high", "always"]],
  ["channel_send", ["communication.channel", "network send", "high", "always"]],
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
export const unavailableScripts = new Set<string>();
const trusted = new Map([
  ["ask_user", "communication.ask"], ["suggest_replies", "communication.suggest"], ["notify", "communication.notify"],
  ["user_questions", "communication.questions"],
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
    ...((name === "persona_update" || capability.startsWith("orchestrator.")) && { strict: false }) }, descriptor: {
    id: `native:${name}`, version: 1, name, source: "native", capability, effects: effects.split(" "), risk,
    approval, scheduled: scheduled.has(name), available: true,
  } };
}

export function descriptorForAction(descriptor: ToolDescriptor, action: unknown): ToolDescriptor {
  if (descriptor.id === "native:channel_send" && action === "status") {
    return { ...descriptor, effects: ["read"], risk: "low", approval: "none" };
  }
  if (!descriptor.capability.startsWith("orchestrator.")) return descriptor;
  let effects: string[], approval: ToolDescriptor["approval"], risk: ToolDescriptor["risk"];
  switch (descriptor.name) {
    case "board_ticket":
      if (action === "list" || action === "get") [effects, approval, risk] = [["read"], "none", "low"];
      else if (action === "delete") [effects, approval, risk] = [["remove"], "always", "high"];
      else [effects, approval, risk] = [["persist"], "none", "medium"];
      break;
    case "inbox_manage":
      [effects, approval, risk] = action === "list" ? [["read"], "none", "low"] : [["persist"], "none", "medium"];
      break;
    case "subagent_orchestrate":
      if (action !== "list" && action !== "status") return descriptor;
      [effects, approval, risk] = [["read"], "none", "low"];
      break;
    case "git_pr_workflow":
      if (action === "create_pr") return descriptor;
      [effects, approval, risk] = action === "status" || action === "diff"
        ? [["read"], "none", "low"] : [["network", "read"], "ask", "medium"];
      break;
    default: return descriptor;
  }
  return { ...descriptor, effects, approval, risk };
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
export function toolRegistry(
  tools: BuiltinTool[],
  connections: McpConnection[],
  model: string,
  wakeup: boolean,
  providerSearch = true,
  wakeupAllowedTools?: string[],
) {
  const entries = new Map<string, ToolEntry>();
  const collisions = new Set<string>();
  const extraWakeup = new Set(wakeupAllowedTools ?? []);
  const useProviderWebSearch = !wakeup && providerSearch && supportsWebSearch(model);
  for (const tool of tools) {
    if (tool.name === "search_web" && useProviderWebSearch) continue;
    const entry = builtin(tool);
    if (!wakeup || entry.descriptor.scheduled || extraWakeup.has(tool.name)) entries.set(tool.name, entry);
  }
  for (const conn of connections) for (const tool of conn.tools) {
    const entry = mcp(conn, tool);
    const name = entry.fn.name;
    if (wakeup && !extraWakeup.has(name)) continue;
    if (entries.has(name)) { entries.delete(name); collisions.add(name); }
    else if (!collisions.has(name)) entries.set(name, entry);
  }
  const list: Tool[] = [...entries.values()].map(e => e.fn);
  if (useProviderWebSearch) list.push({ type: "web_search" });
  return { entries, list, collisions };
}

export function toolCatalog(tools: BuiltinTool[], model: string, ready: boolean, observed: ToolDescriptor[] = [], providerSearch = true) {
  const web = providerSearch && supportsWebSearch(model);
  const present = new Set(tools.map(t => t.name));
  const descriptors = [
    ...tools.filter(tool => !(tool.name === "search_web" && web)).map(tool => builtin(tool).descriptor),
    ...observed,
  ];
  descriptors.push({ id: "provider:web_search", name: "web_search", source: "provider", capability: "research.search", version: 1,
    effects: ["network"], risk: "medium", approval: "none", scheduled: false, available: web, ...(!web && { reason: "model" }) });
  for (const [name, found] of [["python", !!detectPython()], ["node", !!detectNode()]] as const) {
    if (!present.has(name)) {
      descriptors.push({ id: `native:${name}`, name, source: "native", capability: "execution.script", version: 1,
        effects: ["execute"], risk: "high", approval: "ask", scheduled: false, available: false, reason: found ? "disabled" : "not_found" });
    }
  }
  return descriptors.map(d => !ready && d.available ? { ...d, available: false, reason: "setup" } : d);
}
