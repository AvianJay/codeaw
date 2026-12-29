import type * as acp from "@agentclientprotocol/sdk";
import { adapterSince } from "../backend/agent-process.js";

/** What `_session/goal` takes besides the session. */
export type GoalChange = { action: "pause" | "clear" | "resume" } | { action: "set"; objective: string };

export interface AgentCommand {
  name: string;
  /** Set for a `/goal …` that changes the goal, which works during a turn too. */
  goal?: GoalChange;
}

/** Releases with every action of `_session/goal`. codex-acp answers it, but announces it only to JetBrains AIR. */
const COMMAND_ADAPTERS = { "@agentclientprotocol/codex-acp": [1, 1, 14] };

/** The command at the start of a prompt, read like codex-acp does. A skill (`$name`) is ordinary text to it. */
export function parseCommand(blocks: acp.ContentBlock[]): AgentCommand | undefined {
  const first = blocks[0];
  const [, name, rest] = (first?.type === "text" && /^\/\s*([^\s$]\S*)\s*([\s\S]*)$/.exec(first.text.trim())) || [];
  if (!name) return undefined;
  const command: AgentCommand = { name: name.toLowerCase() };
  if (command.name === "goal" && rest) {
    const action = rest.toLowerCase();
    command.goal = action === "pause" || action === "clear" || action === "resume" ? { action } : { action: "set", objective: rest };
  }
  return command;
}

/**
 * The command the agent would run for this prompt between two turns. Only codex-acp is known to hand the
 * model its text instead when the prompt is steered into a turn.
 */
export function agentCommand(blocks: acp.ContentBlock[], agentInfo: unknown, advertised?: ReadonlySet<string>): AgentCommand | undefined {
  const command = parseCommand(blocks);
  return command && advertised?.has(command.name) && adapterSince(agentInfo, COMMAND_ADAPTERS) ? command : undefined;
}
