import { RuntimeDenied } from "./budget.js";
import type { Database } from "./sqlite.js";

export interface AgentRequest {
  key: string; parent: string; root: string; child: string;
  direction: "toTako" | "toCodeaw"; depth: 1; budget: 1;
  expiresAt: number; box: string;
}
export type AgentState = "pending" | "running" | "completed" | "declined" | "unknown" | "cancelled" | "expired" | "cancelling";
export interface AgentStatus { state: AgentState; revision: number; result: string | null }
export interface AgentLink {
  grantId: string; device: string; run: string; localParent: string | null; envelope: AgentRequest;
  // Revision 0 means unconfirmed dispatch. It must never be retried.
  state: AgentState | "unconfirmed"; revision: number; result: string | null; cancel: number;
}

export const activeLink = (state: string) => ["unconfirmed", "pending", "running", "cancelling"].includes(state);

export function linkRow(row: Record<string, unknown>) {
  return { ...row, envelope: JSON.parse(String(row.envelope)) } as unknown as AgentLink;
}

// Runtime-side limits are independent of the relay, including ID reuse
// across roles. Call inside the same transaction as reservation and run.created.
export function storeLink(db: Database, grantId: string, device: string, e: AgentRequest, run: string, localParent?: string) {
  const now = Date.now();
  const ids = [e.key,e.parent,e.child];
  if (e.expiresAt <= now || e.expiresAt > now + 120_000 || e.budget !== 1 || e.depth !== 1 ||
      e.parent !== e.root || new Set(ids).size !== 3 || (e.direction === "toTako") !== !!localParent ||
      Number(db.prepare("SELECT count(*) AS n FROM agent_links WHERE grantId=?").get(grantId)?.n) >= 8 ||
      db.prepare(`SELECT 1 FROM agent_links WHERE
        key IN (?,?,?) OR parent IN (?,?,?) OR child IN (?,?,?) OR localParent=? OR
        (run!='' AND expiresAt>? AND state IN ('unconfirmed','pending','running','cancelling'))`)
        .get(...ids,...ids,...ids,localParent ?? "",now)) throw new RuntimeDenied("Agent link unavailable");
  db.prepare(`INSERT INTO agent_links(device,grantId,key,parent,child,localParent,run,envelope,expiresAt,state,revision)
    VALUES (?,?,?,?,?,NULLIF(?,''),?,?,?,?,?)`).run(device,grantId,e.key,e.parent,e.child,localParent ?? "",run,
      JSON.stringify(e),e.expiresAt,localParent ? "unconfirmed":"pending",localParent ? 0 : 1);
}
