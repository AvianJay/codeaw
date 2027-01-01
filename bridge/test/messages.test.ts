import { expect, it } from "vitest";
import { messageIndex, messagesPage, type MessageQuery } from "../src/session/messages.js";
import { transcriptPage } from "../src/mcp/conversations.js";
import type { LogEntry } from "../src/session/types.js";

/** Writes a log the way the session manager does. */
class Log {
  entries: LogEntry[] = [];
  private n = 0;
  update(update: any) { this.entries.push({ seq: ++this.n, t: this.n, kind: "update", update }); return this; }
  event(event: any) { this.entries.push({ seq: ++this.n, t: this.n, kind: "event", event }); return this; }
  user(promptId: string, text: string, flags = {}) {
    return this.update({ sessionUpdate: "user_message_chunk", content: { type: "text", text }, _meta: { codeaw: { mid: `u-${promptId}`, promptId, ...flags } } });
  }
  begin(turnPromptId: string) { return this.event({ type: "state", state: "running", queued: 0, turnPromptId }); }
  end(promptId: string, stopReason = "end_turn") { return this.event({ type: "state", state: "idle", queued: 0, stopReason, completedTurn: { promptId, startedAt: 0, endedAt: 0 } }); }
  say(turnPromptId: string | undefined, mid: string, ...parts: string[]) {
    for (const text of parts) this.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text }, _meta: { codeaw: { mid, turnPromptId } } });
    return this;
  }
  think(text: string) { return this.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text }, _meta: { codeaw: { mid: "think" } } }); }
  tool(toolCallId: string, title: string, extra = {}) { return this.update({ sessionUpdate: "tool_call", toolCallId, title, status: "completed", ...extra }); }
  read(query: MessageQuery = {}): any { return messagesPage(this.entries, "abc", query); }
  text(query: MessageQuery = {}) { return this.read(query).messages.map((m: any) => `${m.role}: ${m.text ?? m.count}`); }
}

const turn = (log: Log, id: string, question: string, answer: string) =>
  log.user(id, question).begin(id).say(id, `p${id}`, "Looking").tool(`t${id}`, "Read a.ts").say(id, `a${id}`, ...answer).end(id);

it("joins chunks into whole messages, keeps their text exactly and leaves out everything private", () => {
  const answer = "## 結果\n\n```ts\nconst x = \"🎉\";\n```\n\n- a\n- b\n";
  const log = new Log().user("1", "修正登入").begin("1").think("SECRET REASONING").say("1", "p", "我找", "到了。")
    .tool("t", "Edit auth.ts", { rawInput: { token: "RAW" }, rawOutput: "OUT" })
    .update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "CHILD" }, _meta: { parentToolCallId: "t", codeaw: { mid: "c" } } })
    .say("1", "a", ...answer).end("1");
  expect(log.read().messages).toEqual([
    { id: 0, role: "user", promptId: "1", text: "修正登入" },
    { id: 1, role: "assistant", kind: "progress", text: "我找到了。" },
    { id: 3, role: "assistant", kind: "final", text: answer },
  ]);
  expect(JSON.stringify(log.read({ tools: "summary" }))).not.toMatch(/SECRET|RAW|OUT|CHILD/);
  expect(log.read({ tools: "summary" }).messages[2]).toEqual({ role: "tools", count: 1, tools: ["Tool"] });
});

it("reads the latest messages first, pages back without gaps and filters by role, turn and final answer", () => {
  const log = new Log();
  for (let i = 0; i < 30; i++) turn(log, `${i}`, `q${i}`, `answer ${i}`);
  const latest = log.read({ limit: 2 });
  expect(latest.messages.map((m: any) => m.text)).toEqual(["Looking", "answer 29"]);
  expect(latest.hasMore).toBe(false);
  const seen: string[] = [];
  let cursor: string | undefined;
  for (let page = log.read({ limit: 7 }); ; page = log.read({ limit: 7, cursor })) {
    seen.unshift(...page.messages.map((m: any) => m.text));
    if (!(cursor = page.olderCursor)) break;
    expect(page.messages).toHaveLength(7);
  }
  expect(seen).toEqual(Array.from({ length: 30 }, (_, i) => [`q${i}`, "Looking", `answer ${i}`]).flat());
  expect(log.text({ finalOnly: true, limit: 1 })).toEqual(["assistant: answer 29"]);
  expect(log.text({ role: "user", limit: 2 })).toEqual(["user: q28", "user: q29"]);
  expect(log.text({ promptId: "4" })).toEqual(["user: q4", "assistant: Looking", "assistant: answer 4"]);
  expect(log.text({ order: "oldest", limit: 2 })).toEqual(["user: q0", "assistant: Looking"]);
});

it("follows a growing chat at any page size without losing, repeating or splitting text", () => {
  for (const maxChars of [2, 3, 7, 1000]) {
    for (const every of [1, 3, 50]) {
      const log = new Log(), got = new Map<number, string>();
      let cursor: string | undefined = "m:abc:0:0";
      const poll = () => {
        for (let more = true; more;) {
          const page = log.read({ cursor, maxChars });
          for (const m of page.messages) {
            const before = got.get(m.id) ?? "";
            expect(m.offset ?? 0).toBe(before.length);
            expect(m.text.isWellFormed()).toBe(true);
            got.set(m.id, before + m.text);
          }
          if (page.nextCursor === cursor) break;
          cursor = page.nextCursor; more = page.hasMore;
        }
      };
      const parts = [..."a🎉b標題\n\n"].flatMap(c => c.length > 1 ? [c[0], c[1]] : [c]);
      log.user("1", "go").begin("1");
      for (let i = 0; i < 60; i++) {
        log.say("1", "x", parts[i % parts.length]);
        // Something else is added while the message is being written.
        if (i === 20) log.user("s", "also", { queued: true, steered: false }).user("s", "", { queued: false, steered: true });
        if (i % every === 0) poll();
      }
      log.say("1", "y", "done").end("1");
      poll();
      const text = Array.from({ length: 60 }, (_, i) => parts[i % parts.length]).join("");
      expect([...got.values()]).toEqual(["go", text, "also", "done"]);
    }
  }
});

it("shows a queued message only once its turn starts, and never one that was withdrawn", () => {
  const log = new Log().user("1", "first").begin("1").say("1", "a", "work")
    .user("2", "second", { queued: true }).user("3", "third", { queued: true }).event({ type: "dequeued", promptId: "3", cancelled: true, removed: true });
  const before = log.read();
  expect(before.messages.map((m: any) => m.text)).toEqual(["first", "work"]);
  expect(before.messages[1]).toMatchObject({ streaming: true });
  expect(before.messages[1].kind).toBeUndefined();
  log.say("1", "a", "ing").end("1").event({ type: "dequeued", promptId: "2" }).begin("2").say("2", "b", "next");
  expect(log.read({ cursor: before.nextCursor }).messages).toMatchObject([
    { id: 1, text: "ing", continued: true, offset: 4, kind: "final" }, { role: "user", text: "second", promptId: "2" }, { text: "next", streaming: true },
  ]);
  expect(log.text()).toEqual(["user: first", "assistant: working", "user: second", "assistant: next"]);
});

it("does not guess a final answer", () => {
  expect(new Log().user("1", "q").begin("1").say("1", "a", "Let me run it").tool("t", "npm test").end("1").read().messages[1].kind).toBe("progress");
  expect(new Log().user("1", "q").begin("1").say("1", "a", "Done").tool("t", "mcp__codeaw__suggest_replies").end("1").read().messages[1].kind).toBe("final");
  expect(new Log().user("1", "q").begin("1").say("1", "a", "half").end("1", "cancelled").read().messages[1]).toMatchObject({ interrupted: "cancelled" });
  // Imported from an agent's own history: no turn boundaries were recorded.
  const imported = new Log().update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "<system-reminder>HIDDEN</system-reminder>hi" }, _meta: { codeaw: { mid: "m1" } } })
    .update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "<environment_context>HIDDEN</environment_context>" }, _meta: { codeaw: { mid: "m2" } } })
    .say(undefined, "m3", "hello");
  expect(imported.read().messages).toEqual([{ id: 0, role: "user", text: "hi" }, { id: 2, role: "assistant", text: "hello" }]);
});

it("does not turn progress into a final on empty chunks after a tool call", () => {
  const log = new Log().user("p", "go").begin("p").say("p", "a", "Working")
    .tool("t", "work").say("p", "a", "").end("p");
  expect(log.text({ finalOnly: true })).toEqual([]);
  expect(messageIndex(log.entries).lastFinal()).toBeUndefined();
  expect(log.read().messages.at(-1)).toMatchObject({ text: "Working", kind: "progress" });
});

it("continues synthetic final offsets without requiring finalOnly to be repeated and rejects a conflicting mode", () => {
  const answer = "a".repeat(499) + "🪶" + "b".repeat(699);
  const log = turn(new Log(), "t", "q", answer);
  let page = log.read({ order: "oldest", finalOnly: true, maxChars: 500 });
  expect(page.hasMore).toBe(true);
  expect(page.nextCursor).toMatch(/^f:/);
  expect(() => log.read({ cursor: page.nextCursor, finalOnly: false })).toThrow(/finalOnly/);
  let text = page.messages[0].text;
  while (page.hasMore) {
    page = log.read({ cursor: page.nextCursor, maxChars: 500 });
    expect(page.messages[0]).toMatchObject({ offset: text.length, kind: "final" });
    text += page.messages[0].text;
  }
  expect(text).toBe(answer);
  expect(page.finalMessageId).toBe(page.messages[0].id);
  const other = new Log().user("p", "go").begin("p").say("p", "a", answer).end("p");
  const cursor = other.read({ order: "oldest", maxChars: 500 }).nextCursor;
  expect(() => other.read({ cursor, finalOnly: true })).toThrow(/finalOnly/);
});

it.each(["latest", "oldest"] as const)("retains the final-only stream while waiting for completion: %s", order => {
  const log = new Log().user("A", "go").begin("A").say("A", "a", "already streamed");
  const before = log.read({ order, finalOnly: true });
  expect(before.messages).toHaveLength(0);
  expect(before.nextCursor).toMatch(/^f:/);
  const stillRunning = log.read({ cursor: before.nextCursor });
  expect(stillRunning.messages).toHaveLength(0);
  log.end("A");
  const done = log.read({ cursor: stillRunning.nextCursor });
  expect(done.messages).toMatchObject([{ kind: "final", text: "already streamed" }]);
  expect(done.finalMessageId).toBe(done.messages[0].id);
  expect(log.read({ cursor: done.nextCursor }).messages).toHaveLength(0);
});

it("tracks the actual last turn even when it produced no final, including completion without new text", () => {
  const log = turn(new Log(), "one", "q", "answer");
  const index = () => messageIndex(log.entries);
  const first = index().lastFinal();
  expect(first).toBe(log.read().messages.at(-1).id);
  for (const reason of ["cancelled", "error", "refusal", "end_turn"]) {
    log.user(reason, "next").begin(reason);
    expect(index().lastFinal()).toBeUndefined();
    if (reason !== "end_turn") log.say(reason, "same", "unfinished");
    log.end(reason, reason);
    expect(index().lastFinal()).toBeUndefined();
    expect(index().lastFinal(reason)).toBeUndefined();
    expect(index().lastFinal("one")).toBe(first);
  }
  log.user("two", "next").begin("two").say("two", "same", "done");
  const started = log.read();
  log.end("two");
  const ended = log.read({ cursor: started.nextCursor, promptId: "two" });
  expect(ended.messages).toEqual([]);
  expect(ended.finalMessageId).toBe(started.messages.at(-1).id);
  expect(log.read({ cursor: ended.nextCursor })).not.toHaveProperty("finalMessageId");
  expect(log.read({ cursor: started.nextCursor, promptId: "one" })).not.toHaveProperty("finalMessageId");
  expect(log.read({ cursor: "m:abc:0:0", limit: 1 })).not.toHaveProperty("finalMessageId");
  expect(log.read({ cursor: started.nextCursor, role: "user" })).not.toHaveProperty("finalMessageId");
});

it("indexes optimistic device steering only on acknowledgement, never after a refusal and withdrawal", () => {
  const log = new Log().user("p", "start").begin("p");
  const before = log.read().nextCursor;
  log.user("s", "not sent", { queued: true, steered: true });
  expect(log.text({ cursor: before })).toEqual([]);
  log.user("s", "", { queued: true, steered: false }).event({ type: "dequeued", promptId: "s", cancelled: true, removed: true });
  log.user("other", "sent", { queued: true, steered: true }).user("other", "", { queued: false, steered: true });
  expect(log.text({ cursor: before, promptId: "p" })).toEqual(["user: sent"]);
  expect(log.text({ promptId: "s" })).toEqual([]);
});

it("keeps late insertion acknowledgements with the original target even if a new turn has started", () => {
  const log = new Log().user("A", "first").begin("A")
    .user("i", "late", { queued: true, steered: false }).say("A", "a", "first final").end("A")
    .user("B", "second").begin("B");
  const before = log.read().nextCursor;
  log.user("i", "", { queued: false, steered: true }).say("B", "b", "second final").end("B");
  expect(log.text({ promptId: "A", cursor: before })).toEqual(["user: late"]);
  expect(log.text({ promptId: "B" })).toEqual(["user: second", "assistant: second final"]);
  expect(log.text({ promptId: "A", finalOnly: true })).toEqual(["assistant: first final"]);
});

it("reports a final once on the page crossing completion, even when later insertions still need paging", () => {
  const log = new Log().user("A", "go").begin("A").user("i", "one", { queued: true }).user("j", "two", { queued: true })
    .say("A", "a", "already streamed");
  const before = log.read();
  log.end("A").user("i", "", { queued: false, steered: true }).user("j", "", { queued: false, steered: true });
  const first = log.read({ cursor: before.nextCursor, limit: 1 });
  expect(first.hasMore).toBe(true);
  expect(first.messages.map((m: any) => m.text)).toEqual(["one"]);
  expect(first.finalMessageId).toBe(before.messages.at(-1).id);
  const last = log.read({ cursor: first.nextCursor, limit: 1 });
  expect(last.messages.map((m: any) => m.text)).toEqual(["two"]);
  expect(last.finalMessageId).toBeUndefined();
});

it("returns attachment-only answers through forward and final-only cursors, without bytes", () => {
  const log = new Log().user("p", "picture").begin("p");
  const cursor = log.read().nextCursor;
  log.update({ sessionUpdate: "agent_message_chunk", content: { type: "image", mimeType: "image/png", data: "NEVER_SHOW" },
    _meta: { codeaw: { mid: "image", turnPromptId: "p" } } }).end("p");
  for (const finalOnly of [false, true]) {
    const page = log.read({ cursor, finalOnly });
    expect(page.messages).toEqual([{ id: 1, role: "assistant", promptId: "p", kind: "final", text: "", attachments: 1 }]);
    expect(page.finalMessageId).toBe(1);
    expect(log.read({ cursor: page.nextCursor, finalOnly }).messages).toHaveLength(0);
  }
});

it("reports tool status changes once to a follower without counting updates as additional calls", () => {
  const log = new Log().user("t", "task").begin("t").tool("first", "hidden args", { status: "pending" })
    .tool("second", "hidden args", { status: "in_progress", kind: "read" });
  const summary = { tools: "summary" as const };
  const before = log.read(summary);
  log.update({ sessionUpdate: "tool_call_update", toolCallId: "first", status: "failed", rawOutput: "HIDDEN" })
    .update({ sessionUpdate: "tool_call_update", toolCallId: "second", status: "completed" });
  const page = log.read({ ...summary, cursor: before.nextCursor });
  expect(page.messages).toMatchObject([{ role: "tools", count: 2, tools: ["Tool [failed]", "Read [completed]"] }]);
  expect(JSON.stringify(page)).not.toContain("HIDDEN");
  expect(log.read({ ...summary, order: "oldest" }).messages.at(-1).count).toBe(2);
  log.update({ sessionUpdate: "tool_call_update", toolCallId: "first", status: "failed" });
  expect(log.read({ ...summary, cursor: page.nextCursor }).messages).toEqual([]);
});

it("does not expose a future tool status on earlier forward pages", () => {
  const log = new Log().user("p", "go").begin("p");
  const cursor = log.read().nextCursor;
  log.tool("t", "hidden", { kind: "read", status: "pending" }).say("p", "a", "between")
    .update({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed" }).end("p");
  const next = (cursor: string) => log.read({ cursor, limit: 1, tools: "summary" });
  const one = next(cursor), two = next(one.nextCursor), three = next(two.nextCursor);
  expect(one.messages).toMatchObject([{ role: "tools", tools: ["Read [pending]"] }]);
  expect(two.messages).toMatchObject([{ text: "between" }]);
  expect(three.messages).toMatchObject([{ role: "tools", tools: ["Read [completed]"] }]);
  expect(three.hasMore).toBe(false);
  expect(log.read({ cursor, tools: "summary" }).messages[0]).toMatchObject({ count: 1, tools: ["Read [completed]"] });
});

it("scopes reused tool IDs to their turn and ignores sparse child-tool updates after the answer", () => {
  const log = new Log().user("A", "one").begin("A").tool("t1", "read", { kind: "read" }).say("A", "m", "one").end("A");
  const cursor = log.read().nextCursor;
  log.user("B", "two").begin("B").tool("t1", "edit", { kind: "edit", status: "pending" })
    .update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "failed" })
    .tool("child-read", "child", { kind: "read", _meta: { parentToolCallId: "t1" } })
    .say("B", "m", "answer")
    .update({ sessionUpdate: "tool_call_update", toolCallId: "child-read", status: "completed" }).end("B");
  expect(log.read({ promptId: "A", tools: "summary" }).messages[1].tools).toEqual(["Read"]);
  expect(log.read({ cursor, promptId: "B", tools: "summary" }).messages).toMatchObject([
    { role: "user" }, { role: "tools", count: 1, tools: ["Edit [failed]"] }, { kind: "final", text: "answer" },
  ]);
  expect(log.text({ promptId: "B", finalOnly: true })).toEqual(["assistant: answer"]);
});

it("bounds and pages tool-only history in both directions without dropping groups", () => {
  const log = new Log();
  for (let i = 0; i < 100; i++) {
    log.begin(String(i));
    for (let j = 0; j < 8; j++) log.tool(`${i}-${j}`, "private command", { kind: "read", locations: [{ path: "x".repeat(115) + j }] });
    log.end(String(i));
  }
  for (const order of ["latest", "oldest"] as const) {
    for (const limit of [1, 50]) {
      let cursor: string | undefined;
      const seen: string[] = [];
      do {
        const page = log.read({ cursor, order, tools: "summary", maxChars: 500, limit });
        expect(page.messages.length).toBeLessThanOrEqual(limit);
        expect(page.messages.flatMap((m: any) => m.tools).join("").length).toBeLessThanOrEqual(500);
        expect(page.messages.every((m: any) => m.count === 8 && m.tools.length > 0)).toBe(true);
        const ids = page.messages.map((m: any) => m.promptId);
        if (order === "latest") seen.unshift(...ids); else seen.push(...ids);
        cursor = order === "latest" ? page.olderCursor : page.hasMore ? page.nextCursor : undefined;
        expect(seen.length).toBeLessThanOrEqual(100);
      } while (cursor);
      expect(seen).toEqual(Array.from({ length: 100 }, (_, i) => String(i)));
    }
  }
});

it("cuts long messages and lets the rest be read", () => {
  const long = "字🎉".repeat(9000);
  const log = new Log().user("1", "x".repeat(20000)).begin("1").say("1", "a", ...(long.match(/[\s\S]{1,3}/g)!)).end("1");
  const page = log.read({ maxChars: 5000 });
  const last = page.messages.at(-1);
  expect(last).toMatchObject({ truncated: true, totalChars: long.length });
  let text = last.text, cursor = last.moreCursor;
  while (cursor) { const next = log.read({ cursor, maxChars: 5000 }); text += next.messages[0].text; cursor = next.hasMore ? next.nextCursor : undefined; }
  expect(text).toBe(long);
  for (const cursor of ["m:dead:0:0", "m:abc:999999:0", "t:abc:99:0:0", "t:abc:0:0", "b:abc:99:0", "junk"]) expect(() => log.read({ cursor })).toThrow(/cursor/);
});

it("turns thousands of chunks into one call", () => {
  const text = "一段很長的回答，含 `code`。\n".repeat(450);
  const log = new Log().user("1", "q").begin("1").say("1", "a", ...text.match(/[\s\S]{1,2}/g)!).end("1");
  let pages = 0, cursor: string | undefined, bytes = 0;
  for (let more = true; more; pages++) { const page = transcriptPage(log.entries, "abc", cursor); bytes += JSON.stringify(page).length; cursor = page.nextCursor; more = page.hasMore; }
  const one = log.read({ finalOnly: true, limit: 1 });
  expect(one.messages[0].text).toBe(text);
  expect(log.entries.length).toBeGreaterThan(3500);
  expect(pages).toBeGreaterThan(50);
  expect(bytes / JSON.stringify(one).length).toBeGreaterThan(20);
});

it("hides injected context however it was cut into chunks, and says when text is withheld", () => {
  const whole = "before <system-reminder>PRIVATE</system-reminder>question\n# AGENTS.md instructions for D:/x\n<INSTRUCTIONS>RULES</INSTRUCTIONS>end <b>";
  const chunk = (log: Log, text: string, codeaw: object) => log.update({ sessionUpdate: "user_message_chunk", content: { type: "text", text }, _meta: { codeaw } });
  for (const size of [1, 3, 7, 20, 500]) {
    for (const codeaw of [{ mid: "m" }, { mid: "m", promptId: "p", replace: true }]) {
      const log = new Log();
      let cursor = log.read().nextCursor, live = "";
      for (let i = 0; i < whole.length; i += size) {
        chunk(log, whole.slice(i, i + size), { ...codeaw, partIndex: i });
        const page = log.read({ cursor });
        for (const m of page.messages) live += m.text;
        cursor = page.nextCursor;
      }
      expect([size, live]).toEqual([size, "before question\nend <b>"]);
      expect(log.text()).toEqual(["user: before question\nend <b>"]);
    }
  }
  expect(chunk(new Log(), "hi <system-reminder>PRIVATE", { mid: "m" }).read().messages).toEqual([{ id: 0, role: "user", text: "hi ", withheld: true }]);
  const text = (...parts: string[]) => { const log = new Log(); for (const part of parts) chunk(log, part, { mid: "m" }); return log.say(undefined, "a", "ok").text()[0]; };
  expect(text("<system-reminder>a <system-reminder>b</system-reminder> PRIVATE</system-reminder>", "hi")).toBe("user: hi");
  expect(text("is 1 ", "<")).toBe("user: is 1 <");
  expect(text("visible\r# AGENTS.md instructions for D:/x", "\nactual question")).toContain("actual question");
  const noticed = chunk(new Log(), "<system-rem", { mid: "m" }).update({ sessionUpdate: "usage_update" });
  expect(chunk(noticed, "inder>PRIVATE</system-reminder>OK", { mid: "m" }).text()).toEqual(["user: OK"]);
  // Two messages that begin to show at the same log entry, page by page.
  for (const query of [{ limit: 1 }, { maxChars: 3 }]) {
    const log = chunk(new Log(), "is 1 <", { mid: "m" }).say(undefined, "a", "answer");
    let all = "", cursor: string | undefined, pages = 0;
    for (let page = log.read({ order: "oldest", ...query }); ; page = log.read({ ...query, cursor })) {
      for (const m of page.messages) all += m.text;
      if (!page.hasMore || ++pages > 20) break;
      cursor = page.nextCursor;
    }
    expect([all, pages < 20]).toEqual(["is 1 <answer", true]);
  }
  // What someone typed in Codeaw is theirs.
  expect(new Log().user("1", "why <system-reminder>x</system-reminder>?").begin("1").text()).toEqual(["user: why <system-reminder>x</system-reminder>?"]);
});

it("names tools without their arguments", () => {
  const log = new Log().user("1", "q").begin("1");
  const command = (command: string) => ({ kind: "execute", rawInput: { command } });
  const titles: [string, object, string][] = [
    ["curl SECRET", command("curl -H 'Authorization: SECRET' x"), "Run curl"], ["deploy", command("TOKEN=SECRET deploy"), "Run a command"],
    ["SECRET", { kind: "execute", rawInput: { Input: "SECRET" } }, "Run a command"], ["Search SECRET", { kind: "search" }, "Search"],
    ["Edit SECRET", { kind: "edit", locations: [{ path: "src/a.ts" }] }, "Edit src/a.ts"], ["Remember SECRET", { kind: "edit" }, "Edit"],
    ["mcp.codeaw.notify", { kind: "other" }, "mcp.codeaw.notify"], ["SECRET", { kind: "other" }, "Tool"],
  ];
  for (const part of [titles.slice(0, 8)]) {
    part.forEach(([title, extra], i) => log.tool(`t${i}`, title, extra));
    log.update({ sessionUpdate: "tool_call_update", toolCallId: "t4", kind: "edit", status: "completed" });
    expect(log.read({ tools: "summary" }).messages.at(-1).tools).toEqual(part.map(t => t[2]));
  }
});

it("neither repeats nor skips what arrives while the rest of a message is read", () => {
  const log = new Log().user("1", "q").begin("1").say("1", "a", "x".repeat(600));
  const page = log.read({ maxChars: 500 }), cut = page.messages.at(-1);
  log.say("1", "a", "y".repeat(100));
  const rest = log.read({ cursor: cut.moreCursor }), live = log.read({ cursor: page.nextCursor });
  expect(rest.hasMore).toBe(false);
  expect(cut.text + rest.messages[0].text + live.messages[0].text).toBe("x".repeat(600) + "y".repeat(100));
});
