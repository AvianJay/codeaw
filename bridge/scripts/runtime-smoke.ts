import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { RunLedger } from "../src/runtime/runs.js";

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
  console.log("Runtime SQLite migration, transactions and recovery passed", process.versions.bun ?? process.version);
} finally {
  ledger.shutdown();
  rmSync(dir, { recursive: true, force: true });
}
