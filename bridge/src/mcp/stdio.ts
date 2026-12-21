import readline from "node:readline";
import { parseArgs } from "node:util";

export const MCP_STDIO_COMMAND = "mcp-stdio";
export const MCP_EXTERNAL_COMMAND = "mcp";
export const MCP_URL_ENV = "CODEAW_MCP_URL";
export const MCP_TOKEN_ENV = "CODEAW_MCP_TOKEN";

export async function runExternalMcpStdio(
  args: string[],
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const { values } = parseArgs({ args, options: { url: { type: "string" }, token: { type: "string" } } });
  let url: URL;
  try { url = new URL(values.url ?? env[MCP_URL_ENV] ?? "http://127.0.0.1:7860/mcp"); }
  catch { throw new Error("Invalid Codeaw MCP URL"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Use an HTTP(S) Codeaw MCP endpoint without credentials, query or fragment");
  }
  const token = values.token ?? env[MCP_TOKEN_ENV];
  if (!token?.trim()) throw new Error(`Provide a paired-device token via --token or ${MCP_TOKEN_ENV}`);
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  const reply = (body: unknown) => output.write(JSON.stringify(body) + "\n");
  let protocolVersion: string | undefined;
  const relay = async (line: string) => {
    let message: unknown;
    try { message = JSON.parse(line); }
    catch { reply({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); return; }
    let failure = "Codeaw bridge is unreachable";
    try {
      const response = await fetchImpl(url, {
        method: "POST", redirect: "error",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}`,
          ...(protocolVersion ? { "MCP-Protocol-Version": protocolVersion } : {}) },
        body: line,
      });
      if (response.status === 202) return;
      failure = `Codeaw bridge returned HTTP ${response.status}`;
      if (response.headers.get("content-type")?.startsWith("application/json") && (response.ok || response.status === 400)) {
        const body: unknown = await response.json();
        if (response.ok || (body && typeof body === "object" && "jsonrpc" in body)) {
          if (message && typeof message === "object" && "method" in message && message.method === "initialize" &&
              body && typeof body === "object" && "result" in body && body.result && typeof body.result === "object" &&
              "protocolVersion" in body.result && typeof body.result.protocolVersion === "string") {
            protocolVersion = body.result.protocolVersion;
          }
          reply(body);
          return;
        }
      }
    } catch { /* Don't expose local tokens or client configuration in protocol errors. */ }
    const requests = Array.isArray(message) ? message : [message];
    const errors = requests.flatMap(request => request && typeof request === "object" && "id" in request
      ? [{ jsonrpc: "2.0", id: request.id, error: { code: -32603, message: failure } }] : []);
    if (errors.length) reply(Array.isArray(message) ? errors : errors[0]);
    else process.stderr.write(failure + "\n");
  };
  const pending = new Set<Promise<void>>();
  for await (const line of lines) {
    if (!line.trim()) continue;
    const task = relay(line).finally(() => pending.delete(task));
    pending.add(task);
  }
  await Promise.all(pending);
}

/**
 * `codeaw-bridge mcp-stdio`: relays MCP JSON-RPC between an agent's stdio and the
 * bridge's loopback MCP endpoint, for agents that only launch stdio MCP servers.
 * Stdout carries protocol messages only.
 */
export async function runMcpStdio(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const url = env[MCP_URL_ENV];
  const token = env[MCP_TOKEN_ENV];
  if (!url || !token) throw new Error(`${MCP_URL_ENV} and ${MCP_TOKEN_ENV} are set by the bridge; this command is not run by hand`);
  const pending = new Set<Promise<void>>();
  const relay = async (line: string) => {
    let id: unknown = null;
    let expectsReply = false;
    try {
      const message = JSON.parse(line);
      // Only requests are answered; a failed notification has nobody to tell.
      expectsReply = !Array.isArray(message) && message?.method !== undefined && message?.id !== undefined && message?.id !== null;
      if (expectsReply) id = message.id;
    } catch {
      output.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n");
      return;
    }
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${token}` },
        body: line,
      });
      const body = (await response.text()).trim();
      if (response.status === 202 || !body) return;
      if (!response.ok && expectsReply) throw new Error(`bridge answered HTTP ${response.status}`);
      output.write(body.replace(/\r?\n/g, " ") + "\n");
    } catch (error) {
      if (!expectsReply) return;
      output.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: `codeaw bridge is unreachable: ${(error as Error).message}` } }) + "\n");
    }
  };
  for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    const task = relay(line).finally(() => pending.delete(task));
    pending.add(task);
  }
  await Promise.all(pending);
}
