import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startTestBridge, TestClient, type TestBridge } from "./helpers.js";

function sseResponse(events: any[]): Response {
  const text = events.map((e) => `event: ${e.type}\r\ndata: ${JSON.stringify(e)}\r\n\r\n`).join("");
  return new Response(text, { headers: { "content-type": "text/event-stream" } });
}

function say(text: string): Response {
  const item = { type: "message", role: "assistant", content: [{ type: "output_text", text }] };
  return sseResponse([
    { type: "response.output_text.delta", delta: text },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { status: "completed", output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
  ]);
}

function call(name: string, args: unknown, callId: string): Response {
  const item = { type: "function_call", call_id: callId, name, arguments: JSON.stringify(args) };
  return sseResponse([
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { status: "completed", output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
  ]);
}

let tb: TestBridge | undefined;
const clients: TestClient[] = [];
const temps: string[] = [];

afterEach(async () => {
  clients.splice(0).forEach((c) => c.close());
  await tb?.stop();
  tb = undefined;
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("Dedicated and spawnable Orchestrator sessions", () => {
  it("opens a dedicated Orchestrator session separate from companion home chat and links it to a ticket", async () => {
    const requests: any[] = [];
    tb = await startTestBridge({
      fetchImpl: async (url, init) => {
        if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "test-model" }] });
        if (String(url).endsWith("/responses")) {
          requests.push(JSON.parse(String(init?.body ?? "{}")));
          return say("Ready on TASK-1.");
        }
        return new Response("not found", { status: 404 });
      },
      companion: {
        apiKey: "sk-orch-test",
        baseUrl: "http://gateway.test",
        model: "test-model",
        orchestratorMode: true,
        mode: "full",
        importClaudeMcp: false,
        briefing: { enabled: false },
        checkins: { enabled: false },
      },
    });
    const client = await TestClient.connect(tb.url, tb.tokenFor("phone"));
    clients.push(client);

    expect(client.init._meta.codeaw.companion.orchestratorSession).toBe(true);

    const home = await client.request("_codeaw/companion/home", {});
    const { ticket } = await client.request("_codeaw/companion/orchestrator/ticket/upsert", {
      ticket: { title: "Ship Termux service", description: "Wire runit service", priority: 1 },
    });
    expect(ticket.id).toBe("TASK-1");

    const created = await client.request("_codeaw/companion/orchestrator/session/new", {
      projectless: true,
      ticketId: ticket.id,
    });
    expect(created.sessionId).toMatch(/^companion:/);
    expect(created.sessionId).not.toBe(home.sessionId);

    // Ticket automatically links to the new dedicated Orchestrator session
    const snap = await client.request("_codeaw/companion/orchestrator/get", {});
    expect(snap.tickets[0].sessionId).toBe(created.sessionId);

    // Dedicated session gets Orchestrator Session prompt context
    await client.request("session/load", { sessionId: created.sessionId, cwd: "", mcpServers: [] });
    await client.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "Check ticket status" }],
    });
    expect(requests[0].instructions).toContain("dedicated Orchestrator session linked to ticket TASK-1");
  });

  it("allows Orchestrator to spawn a real, openable child Orchestrator session via subagent_orchestrate", async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-orch-project-"));
    temps.push(projectDir);
    let step = 0;
    let spawnedRunId = "";
    const toolOutputs: string[] = [];

    tb = await startTestBridge({
      autoAccept: { default: "all", agents: {} },
      fetchImpl: async (url, init) => {
        if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "test-model" }] });
        if (String(url).endsWith("/responses")) {
          const body = JSON.parse(String(init?.body ?? "{}"));
          // Child orchestrator turn responds cleanly
          if (typeof body.instructions === "string" && body.instructions.includes("dedicated Orchestrator session")) {
            return say("Child orchestrator completed analysis in workspace.");
          }
          step++;
          if (step === 1) {
            return call("subagent_orchestrate", {
              action: "spawn",
              agentId: "orchestrator",
              cwd: projectDir,
              prompt: "Audit the project folder",
            }, "call_spawn_orch");
          }
          if (step === 2) {
            const outputItem = body.input.find((i: any) => i.type === "function_call_output" && i.call_id === "call_spawn_orch");
            toolOutputs.push(String(outputItem?.output ?? ""));
            if (!outputItem || String(outputItem.output).startsWith("Error:")) {
              return say(`Spawn failed: ${outputItem?.output}`);
            }
            spawnedRunId = JSON.parse(outputItem.output).runId;
            return call("subagent_orchestrate", {
              action: "status",
              id: spawnedRunId,
              waitMs: 5000,
            }, "call_wait_orch");
          }
          return say("Parent received child orchestrator result.");
        }
        return new Response("not found", { status: 404 });
      },
      companion: {
        apiKey: "sk-orch-child",
        baseUrl: "http://gateway.test",
        model: "test-model",
        orchestratorMode: true,
        mode: "full",
        importClaudeMcp: false,
        briefing: { enabled: false },
        checkins: { enabled: false },
      },
    });
    tb.loaded.config.workspaces.push(projectDir);
    const client = await TestClient.connect(tb.url, tb.tokenFor("phone"));
    clients.push(client);

    const home = await client.request("_codeaw/companion/home", {});
    await client.request("session/load", { sessionId: home.sessionId, cwd: "", mcpServers: [] });
    await client.request("session/prompt", {
      sessionId: home.sessionId,
      prompt: [{ type: "text", text: "Spawn a child orchestrator to audit the workspace" }],
    });

    expect(toolOutputs).toEqual([expect.not.stringMatching(/^Error:/)]);
    const board = await client.request("_codeaw/companion/orchestrator/get", {});
    expect(board.runs).toHaveLength(1);
    const run = board.runs[0];
    expect(run.agentId).toBe("orchestrator");
    expect(run.sessionId).toMatch(/^companion:/);
    expect(run.sessionId).not.toBe(home.sessionId);
    expect(run.status).toBe("completed");
    expect(run.summary).toContain("Child orchestrator completed analysis");
  });
});
