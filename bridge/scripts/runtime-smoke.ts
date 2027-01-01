import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { RunLedger } from "../src/runtime/runs.js";
import { MemoryService } from "../src/memory/service.js";
import { SessionStore } from "../src/session/store.js";

// Use a disposable home even when run next to an installed bridge.
const dir = mkdtempSync(path.join(tmpdir(), "codeaw-runtime-"));
const session = { id: "test:opaque:id", agentId: "test", backendId: "opaque:id" };
let ledger = new RunLedger(dir);
try {
  const run = ledger.create(session, "one", "interactive");
  assert.ok(run);
  assert.equal(ledger.start(run, "one"), run);
  ledger.consume(run, "models");
  const op = ledger.controls.prepare(session.id, run, "one", "write_file", "digest")!;
  assert.ok(ledger.controls.dispatch(op, "digest"));
  const identity = ledger.find(session.id, "one")!.ownerRuntimeId;
  ledger.close(); // Simulate a lost execution without a terminal transition.
  ledger = new RunLedger(dir);
  assert.equal(ledger.find(session.id, "one")?.ownerRuntimeId, identity);
  assert.deepEqual(ledger.events(session.id, run)?.events.map(e => e.type), ["run.created", "run.started", "run.interrupted"]);
  assert.equal(ledger.list(session.id)?.runs.length, 1);
  assert.equal(ledger.budget(run)?.models, 1);
  assert.equal(ledger.controls.inbox()?.uncertain[0]?.operationId, op);
  assert.ok(ledger.controls.reconcile(session.id, op, 3));

  // The memory index needs FTS5 and its delete command, which every packaged SQLite must have.
  const sessions = new SessionStore(dir), id = "codex:one", now = new Date().toISOString();
  sessions.writeMeta({ id, agentId: "codex", backendId: "one", cwd: dir, title: "推播", createdAt: now, updatedAt: now, origin: "bridge", epoch: "e", lastSeq: 1 });
  sessions.append(id, { seq: 1, t: 1, kind: "update", update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "iOS 推播通知 needs APNs" } } });
  sessions.closeAll();
  const memory = new MemoryService({ dataDir: dir, hostName: "smoke", sessions, agents: {}, live: () => undefined, agentName: () => undefined, native: false, autoStart: false, env: {}, home: dir });
  try {
    const user = { kind: "user", id: "smoke" } as const;
    await memory.indexer.pass(true);
    assert.equal((await memory.search(user, { query: "推播通知" })).results[0]?.sessionId, id);
    const { saved } = await memory.write(user, { scope: "shared", title: "Push", body: "Topic is the bundle id" });
    assert.equal((await memory.search(user, { query: "bundle topic", kind: "memory" })).results[0]?.ref, saved!.id);
    await memory.write(user, { id: saved!.id, expectedRevision: 1, body: "Changed entirely" });
    assert.equal((await memory.search(user, { query: "bundle", kind: "memory" })).results.length, 0);
    sessions.delete(id);
    memory.forgetSession(id);
    assert.equal((await memory.search(user, { query: "推播通知" })).results.length, 0);
  } finally { await memory.stop(); }
  console.log("Memory search, revisions and deletion passed");
  console.log("Runtime SQLite migration, transactions and recovery passed", process.versions.bun ?? process.version);
} finally {
  ledger.shutdown();
  rmSync(dir, { recursive: true, force: true });
}
