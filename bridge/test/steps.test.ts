import { afterEach, describe, expect, it } from "vitest";
import { compactGroups } from "../src/session/compact.js";
import { lazyToolEntry, tailPage } from "../src/session/history.js";
import { checklistToolSummary, planEntriesFromToolUpdate } from "../src/session/steps.js";
import type { LogEntry } from "../src/session/types.js";
import { WorkTracker } from "../src/session/work-status.js";
import { newFakeSession, startTestBridge, TestClient, type TestBridge } from "./helpers.js";

let bridge: TestBridge | undefined;
const clients: TestClient[] = [];
afterEach(async () => {
  clients.splice(0).forEach((c) => c.close());
  await bridge?.stop();
  bridge = undefined;
});

describe("update_steps checklist projection", () => {
  it("extracts ACP plan entries from update_steps, update_plan and TodoWrite while ignoring unrelated tools", () => {
    const entries = planEntriesFromToolUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "c1",
      title: "Run update_steps",
      name: "update_steps",
      kind: "other",
      status: "completed",
      rawInput: {
        steps: [
          { title: "Verify baseline", status: "done" },
          { title: "Fix issue", status: "in_progress" },
          { title: "Optional docs", status: "skipped" },
          { title: "Flaky check", status: "failed" },
          { title: "Final report", status: "pending" },
        ],
      },
    });
    expect(entries).toEqual([
      { content: "Verify baseline", priority: "medium", status: "completed" },
      { content: "Fix issue", priority: "medium", status: "in_progress" },
      { content: "Optional docs", priority: "medium", status: "completed", _meta: { codeaw: { status: "skipped" } } },
      { content: "Flaky check", priority: "medium", status: "pending", _meta: { codeaw: { status: "failed" } } },
      { content: "Final report", priority: "medium", status: "pending" },
    ]);

    expect(
      planEntriesFromToolUpdate({
        title: "update_steps",
        rawInput: { steps: [{ title: "Headless step", status: "in_progress" }] },
      }),
    ).toEqual([{ content: "Headless step", priority: "medium", status: "in_progress" }]);

    expect(
      planEntriesFromToolUpdate({
        title: "Run update_steps",
        rawInput: { steps: [{ title: "Title-only match", status: "done" }] },
      }),
    ).toEqual([{ content: "Title-only match", priority: "medium", status: "completed" }]);

    expect(
      planEntriesFromToolUpdate({
        name: "default_api:update_steps",
        rawInput: { steps: [{ title: "Namespaced", status: "pending" }] },
      }),
    ).toEqual([{ content: "Namespaced", priority: "medium", status: "pending" }]);

    expect(
      planEntriesFromToolUpdate({
        name: "update_plan",
        rawInput: { plan: [{ step: "Run tests", status: "completed" }] },
      }),
    ).toEqual([{ content: "Run tests", priority: "medium", status: "completed" }]);

    expect(
      planEntriesFromToolUpdate({
        _meta: { claudeCode: { toolName: "TodoWrite" } },
        rawInput: { todos: [{ content: "Ship it", status: "in_progress", priority: "high" }] },
      }),
    ).toEqual([{ content: "Ship it", priority: "high", status: "in_progress" }]);

    expect(
      planEntriesFromToolUpdate({
        name: "run_command",
        title: "echo update_steps",
        rawInput: { steps: [{ title: "Not a checklist", status: "done" }] },
      }),
    ).toBeUndefined();

    expect(planEntriesFromToolUpdate({ name: "update_steps", rawInput: { steps: [] } })).toBeUndefined();
  });

  it("summarizes checklist tools in WorkTracker instead of showing raw Run update_steps", () => {
    const update = {
      sessionUpdate: "tool_call",
      toolCallId: "c1",
      title: "Run update_steps",
      name: "update_steps",
      kind: "other",
      status: "in_progress",
      rawInput: {
        steps: [
          { title: "Inspect repo", status: "done" },
          { title: "Deploy diagnostic build", status: "in_progress" },
        ],
      },
    };
    expect(checklistToolSummary(update)).toBe("Deploy diagnostic build");
    const tracker = new WorkTracker();
    tracker.ingest(update);
    expect(tracker.view("/repo", "running").summary).toBe("Deploy diagnostic build");
  });

  it("emits deduplicated plan updates for top-level update_steps, ignoring subagents and failed calls", async () => {
    bridge = await startTestBridge();
    const client = await TestClient.connect(bridge.url, bridge.tokenFor("A"));
    clients.push(client);
    const session = await newFakeSession(client, bridge.home);
    const id = session.sessionId;
    const backend = id.slice(id.indexOf(":") + 1);
    const emit = (update: any) => bridge!.bridge.manager.onUpdate("fake", { sessionId: backend, update });

    const steps1 = [
      { title: "Step 1", status: "in_progress" },
      { title: "Step 2", status: "pending" },
    ];
    emit({ sessionUpdate: "tool_call", toolCallId: "u1", title: "Run update_steps", name: "update_steps", kind: "other", status: "in_progress", rawInput: { steps: steps1 } });
    // Identical completion update must not emit a duplicate plan entry.
    emit({ sessionUpdate: "tool_call_update", toolCallId: "u1", title: "Run update_steps", name: "update_steps", kind: "other", status: "completed", rawInput: { steps: steps1 } });

    // Subagent update_steps must never replace the root session's plan.
    emit({
      sessionUpdate: "tool_call",
      toolCallId: "sub-u1",
      title: "Run update_steps",
      name: "update_steps",
      kind: "other",
      status: "completed",
      rawInput: { steps: [{ title: "Child step", status: "in_progress" }] },
      _meta: { parentToolCallId: "parent-agent" },
    });

    // Failed call must not overwrite the plan.
    emit({
      sessionUpdate: "tool_call",
      toolCallId: "u-fail",
      title: "Run update_steps",
      name: "update_steps",
      kind: "other",
      status: "failed",
      rawInput: { steps: [{ title: "Rejected", status: "pending" }] },
    });

    // Streaming tool_call without rawInput followed by tool_call_update omitting name/title.
    emit({ sessionUpdate: "tool_call", toolCallId: "u2", title: "Run update_steps", name: "update_steps", kind: "other", status: "in_progress", rawInput: {} });
    emit({
      sessionUpdate: "tool_call_update",
      toolCallId: "u2",
      status: "completed",
      rawInput: {
        steps: [
          { title: "Step 1", status: "done" },
          { title: "Step 2", status: "in_progress" },
        ],
      },
    });

    await client.waitFor(() => client.updates(id).filter((u) => u.update.sessionUpdate === "plan").length === 2);
    const plans = client.updates(id).filter((u) => u.update.sessionUpdate === "plan").map((u) => u.update.entries);
    expect(plans).toHaveLength(2);
    expect(plans[0]).toEqual([
      { content: "Step 1", priority: "medium", status: "in_progress" },
      { content: "Step 2", priority: "medium", status: "pending" },
    ]);
    expect(plans[1]).toEqual([
      { content: "Step 1", priority: "medium", status: "completed" },
      { content: "Step 2", priority: "medium", status: "in_progress" },
    ]);
  });

  it("keeps checklist rawInput inline under lazy history and projects plan in tailPage for pre-existing logs", () => {
    const steps = Array.from({ length: 12 }, (_, i) => ({
      title: `Step ${i + 1}: ${"verify implementation details ".repeat(3)}`,
      status: i < 4 ? "done" : i === 4 ? "in_progress" : "pending",
    }));
    const entry: LogEntry = {
      seq: 1,
      t: 1,
      kind: "update",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "u1",
        title: "Run update_steps",
        name: "update_steps",
        kind: "other",
        status: "completed",
        rawInput: { steps },
        rawOutput: "x".repeat(5000),
      } as any,
    };
    const projected: any = lazyToolEntry(entry, 2048);
    expect(projected.update.rawInput).toEqual({ steps });
    expect(projected.update.rawOutput).toBeUndefined();

    // Pre-existing log with update_steps on an earlier page and no explicit `plan` snapshot.
    const log: LogEntry[] = [
      entry,
      ...Array.from({ length: 40 }, (_, i): LogEntry => ({
        seq: i + 2,
        t: i + 2,
        kind: "update",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `訊息 ${i} ${"內容".repeat(200)}` },
          _meta: { codeaw: { mid: `m${i}` } },
        } as any,
      })),
    ];
    const tail = tailPage(compactGroups(log), { pageBytes: 8 * 1024 });
    expect(tail.before).toBeGreaterThan(1);
    const plan = tail.entries.find((e) => e.kind === "update" && e.update.sessionUpdate === "plan");
    expect(plan).toBeDefined();
    expect((plan as any).update.entries).toHaveLength(12);
    expect((plan as any).update.entries[4]).toMatchObject({ status: "in_progress" });
  });
});
