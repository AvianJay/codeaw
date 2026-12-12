import * as acp from "@agentclientprotocol/sdk";

/** Only the first colon is a separator. The backend ID is opaque. */
export function extId(agentId: string, backendId: string): string {
  return `${agentId}:${backendId}`;
}

export function parseExtId(id: string): { agentId: string; backendId: string } {
  const i = id.indexOf(":");
  if (i <= 0) throw acp.RequestError.invalidParams(undefined, `Malformed session id "${id}"`);
  return { agentId: id.slice(0, i), backendId: id.slice(i + 1) };
}
