import { type Connection, type ServiceGrant, type ServiceScope, denServer, serviceSchema } from "./connection.js";
import { DenError } from "./publisher.js";

/** Internal fixed-route client; caller supplies a locally checked credential. */
export async function serviceRequest(server: string, endpoint: string, token: string, method: "POST" | "GET" | "DELETE" | "PUT",
  payload?: unknown, fetchImpl = fetch, signal?: AbortSignal, maxBytes = 4096): Promise<unknown> {
  const timeout = AbortSignal.timeout(8000);
  try {
    const response = await fetchImpl(denServer(server) + "/v1/codeaw/self/" + endpoint, {
      method, redirect: "error", cache: "no-store", signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw new DenError([401,403].includes(response.status) ? "revoked" : response.status === 409 ? "conflict" :
        response.status >= 500 || response.status === 429 ? "unreachable" : "rejected");
    }
    const reader = response.body.getReader();
    let total = 0;
    const bytes: Uint8Array[] = [];
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        total += chunk.value.length;
        if (total > maxBytes) throw new DenError("rejected");
        bytes.push(chunk.value);
      }
    } finally { await reader.cancel(); }
    return JSON.parse(Buffer.concat(bytes).toString("utf8"));
  } catch (e) { throw e instanceof DenError ? e : new DenError("unreachable"); }
}

export async function authorizeService(c: Connection, scope: ServiceScope, code: string, fetchImpl = fetch): Promise<ServiceGrant> {
  code = code.trim().toUpperCase().replace(/[- ]/g, "");
  if (!/^[A-HJ-NP-Z2-9]{12}$/.test(code) || c.disconnecting || c.expiresAt <= Date.now() ||
    (scope === "artifacts:share" && c.scopes.length !== 2)) throw new DenError("rejected");
  const grant = serviceSchema.safeParse(await serviceRequest(c.server, "services/claim", c.token, "POST", { v: 1, scope, code }, fetchImpl));
  if (!grant.success || grant.data.scope !== scope || grant.data.deviceId !== c.deviceId ||
      grant.data.expiresAt <= Date.now() || grant.data.expiresAt > Math.min(c.expiresAt, Date.now() + 86_460_000)) {
    throw new DenError("rejected");
  }
  return grant.data;
}

export async function revokeService(c: Connection, grant: ServiceGrant, fetchImpl = fetch) {
  const data = await serviceRequest(c.server, "services/" + grant.grantId, grant.token, "DELETE", undefined, fetchImpl);
  if (!data || typeof data !== "object" || !("ok" in data) || data.ok !== true) throw new DenError("rejected");
}
