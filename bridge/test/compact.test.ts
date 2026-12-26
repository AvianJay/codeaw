import { describe, expect, it } from "vitest";
import { compactLog } from "../src/session/compact.js";
import type { LogEntry } from "../src/session/types.js";
import { desktopRecordChanges, projectDesktopConversation } from "../src/backend/codex-desktop-state.js";

describe("streaming speed replay", () => {
  function state(seq: number, t: number, value: "running" | "requires_action" | "idle"): LogEntry {
    return { seq, t, kind: "event", event: {
      type: "state", state: value, queued: 0,
      ...(value === "idle"
        ? { completedTurn: { promptId: "p", startedAt: 0, endedAt: t } }
        : { turnPromptId: "p", turnStartedAt: 0 }),
    } };
  }

  function text(seq: number, t: number, text: string, mid = "answer", parent?: string): LogEntry {
    return { seq, t, kind: "update", update: {
      sessionUpdate: mid === "thought" ? "agent_thought_chunk" : "agent_message_chunk",
      content: { type: "text", text },
      _meta: { codeaw: { mid }, parentToolCallId: parent },
    } };
  }

  it("retains the measured tokens and time before folding messages or dropping waits", () => {
    const entries: LogEntry[] = [
      state(1, 0, "running"),
      text(2, 20000, "先想想", "thought"),
      text(3, 20500, "分析", "thought"),
      { seq: 4, t: 20700, kind: "update", update: { sessionUpdate: "tool_call", title: "Read", toolCallId: "tool", status: "in_progress" } },
      { seq: 5, t: 20800, kind: "update", update: { sessionUpdate: "tool_call_update", toolCallId: "tool", status: "completed" } },
      text(6, 20900, "a buffered first chunk"),
      text(7, 21000, "不列入速度", "child", "tool"),
      text(8, 21400, "abcd"),
      state(9, 22000, "requires_action"),
      state(10, 23000, "running"),
      text(11, 23100, "恢復"),
      text(12, 45000, ""),
      text(13, 45200, "又恢復"),
      text(14, 46200, "這是測試"),
      state(15, 180000, "idle"),
    ];
    const replay = compactLog(entries);
    expect(replay.filter(e => e.kind === "event")).toHaveLength(2);
    expect(replay.at(-1)).toMatchObject({
      event: { generation: { throughSeq: 15, durationMs: 2000, tokenQuarters: 28 } },
    });
    expect(entries.at(-1)).not.toHaveProperty("event.generation");
    expect(compactLog(replay).at(-1)).toEqual(replay.at(-1));
  });

  it("carries the last measured batch through an active compact replay, including reordered tools", () => {
    const entries: LogEntry[] = [
      state(1, 0, "running"),
      { seq: 2, t: 10, kind: "update", update: { sessionUpdate: "tool_call", title: "Read", toolCallId: "tool", status: "completed" } },
      text(3, 1000, "prefix"),
      text(4, 1000, "同時"),
      text(5, 900, "晚到"),
      text(6, 1500, "ab"),
      text(7, 1500, "cd"),
      { seq: 8, t: 1550, kind: "update", update: { sessionUpdate: "tool_call_update", toolCallId: "tool", status: "completed", title: "Read file" } },
    ];
    const replay = compactLog(entries);
    expect(replay).toHaveLength(3);
    expect(replay[0]).toMatchObject({
      event: { generation: { throughSeq: 8, durationMs: 500, tokenQuarters: 4, lastTextAt: 1500, timedBatch: true } },
    });
    expect(entries[0]).not.toHaveProperty("event.generation");
    expect(compactLog(replay)[0]).toEqual(replay[0]);
  });
});

function part(seq: number, content: unknown, codeaw: Record<string, unknown>): LogEntry {
  return { seq, t: seq, kind: "update", update: {
    sessionUpdate: "user_message_chunk", content,
    _meta: { codeaw: { mid: "u-prompt", promptId: "prompt", ...codeaw } },
  } } as LogEntry;
}

describe("user prompt replay", () => {
  it("rebuilds an edited native user input instead of treating it as a text suffix", () => {
    const project = (text: string) => projectDesktopConversation({ turns: [{
      turnId: "t", params: { clientUserMessageId: "p", input: [{ type: "text", text }] },
    }] }).records;
    const changes = desktopRecordChanges(project("original"), project("original edited"));
    expect(changes.reset).toBe(true);
    expect((changes.updates[0] as any).content.text).toBe("original edited");
  });
  it("retains text and image with distinct replacement part indexes", () => {
    const text = { type: "text", text: "Read this picture" };
    const image = { type: "image", data: "", uri: `codeaw-blob:${"a".repeat(64)}`, mimeType: "image/png" };
    const replay = compactLog([
      part(1, text, { replace: true, partIndex: 0, receipt: "read" }),
      part(2, image, { replace: true, partIndex: 1, receipt: "read" }),
    ]) as any[];
    expect(replay.map((e) => e.update.content)).toEqual([text, image]);
    expect(replay.map((e) => e.update._meta.codeaw.partIndex)).toEqual([0, 1]);
  });

  it("replaces earlier parts and retains the latest queued and steering flags", () => {
    const replay = compactLog([
      part(1, { type: "text", text: "old" }, { queued: true }),
      part(2, { type: "text", text: "replacement" }, { replace: true, partIndex: 0, receipt: "read", queued: false }),
      part(3, { type: "text", text: "" }, { steered: true }),
    ]) as any[];
    expect(replay).toHaveLength(1);
    expect(replay[0].update.content.text).toBe("replacement");
    expect(replay[0].update._meta.codeaw).toMatchObject({ queued: false, steered: true, receipt: "read", partIndex: 0 });
  });
});
