import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { newFakeSession, promptText, startTestBridge, TestClient } from "./helpers.js";
import { api } from "./subbridge-fixture.js";
import type { bridgeInbox } from "../src/subbridge/inbox.js";

it("reports live and completed work, approvals, task labels and only this device's PTYs", async () => {
  const node = await startTestBridge();
  const token = node.tokenFor("owner");
  const c = await TestClient.connect(node.url, token);
  const snapshot = async (credential = token) => {
    const response = await api(node, credential, "/inbox");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    return await response.json() as ReturnType<typeof bridgeInbox>;
  };
  try {
    expect((await fetch(node.http + "/api/subbridges/inbox")).status).toBe(401);
    const id = randomUUID();
    node.bridge.companion.tasks.create({
      id, label: "Weekly build", prompt: "Hidden task payload",
      trigger: { kind: "manual" }, delivery: "notify",
    });
    const { sessionId } = await newFakeSession(c, node.home);
    const { terminalId } = await c.request("_codeaw/terminal/open", { cwd: node.home, createNew: true });
    let answer!: () => void;
    const waiting = new Promise<void>(resolve => { answer = resolve; });
    c.permissionAnswer = async () => {
      await waiting;
      return { outcome: { outcome: "selected", optionId: "reject" } };
    };
    const prompt = c.request("session/prompt", promptText(sessionId, "perm"));
    await c.waitFor(() => c.permissionSignals.length === 1);
    const pending = await snapshot();
    expect(pending.bridgeId).toBe(node.bridge.subbridges.bridgeId);
    expect(pending.unavailable).toEqual([]);
    expect(pending.pending).toMatchObject([{ sessionId, kind: "permission" }]);
    expect(pending.conversations).toMatchObject([{ sessionId, state: "requires_action" }]);
    expect(pending.tasks).toMatchObject([{ id, title: "Weekly build" }]);
    expect(pending.terminals).toMatchObject([{ terminalId }]);
    expect(JSON.stringify(pending)).not.toMatch(/Hidden task payload|toolCall|options|events|creationId/);
    expect((await snapshot(node.tokenFor("other"))).terminals).toEqual([]);
    answer();
    await prompt;
    const slow = c.request("session/prompt", promptText(sessionId, "slow 25"));
    await c.waitFor(() => c.text(sessionId).includes("3 "));
    expect((await snapshot()).conversations[0].state).toBe("running");
    await slow;
    const done = await snapshot();
    expect(done.pending).toEqual([]);
    expect(done.conversations).toMatchObject([{ sessionId, state: "completed" }]);
    await c.request("_codeaw/terminal/close", { terminalId });
    expect((await snapshot()).terminals).toEqual([]);
  } finally {
    c.close();
    await node.stop();
  }
}, 45_000);
