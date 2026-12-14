import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { open, seal } from "../src/den/commands.js";
import type { ServiceGrant } from "../src/den/connection.js";
import { RuntimeDenied } from "../src/runtime/budget.js";
import { RunLedger } from "../src/runtime/runs.js";

const grant: ServiceGrant = {
  v: 1, scope: "commands:execute", token: "codsvc_" + "s".repeat(43), grantId: "g".repeat(21),
  deviceId: "c".repeat(21), commandKey: randomBytes(32).toString("base64url"), expiresAt: Date.now() + 86_400_000,
};

describe("Connected task boundaries", () => {
  let dir: string;
  let ledger: RunLedger;
  const start = (policy = {}) => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "codeaw-command-"));
    ledger = new RunLedger(dir, policy);
  };
  afterEach(() => {
    ledger?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });
  const identity = () => ({
    device: grant.deviceId, grantId: grant.grantId, request: randomUUID(),
    fingerprint: randomBytes(32).toString("hex"), expiresAt: grant.expiresAt,
  });

  it("authenticates the exact grant, PC, intent, request, execution target, revision, deadline and ciphertext", () => {
    const fields = ["command", randomUUID(), "approve", randomUUID(), 3, Date.now()+10000];
    const box = seal(grant, fields, { answer: "sensitive" });
    expect(open(grant, fields, box)).toEqual({ answer: "sensitive" });
    expect(() => open({ ...grant, deviceId: "d".repeat(21) }, fields, box)).toThrow();
    expect(() => open({ ...grant, grantId: "f".repeat(21) }, fields, box)).toThrow();
    fields.forEach((_, n) => expect(() => open(grant, fields.with(n, "changed"), box)).toThrow());
    const corrupted = Buffer.from(box, "base64");
    corrupted[16] ^= 1;
    expect(() => open(grant, fields, corrupted.toString("base64"))).toThrow();
  });

  it("does not re-dispatch admitted commands or approvals after abrupt Bridge termination", () => {
    start();
    const input = identity(), deadline = Date.now() + 10000;
    const {work} = ledger.admitRemote(input, deadline)!;
    expect(work.run).not.toEqual(work.alias);
    expect(ledger.start(work.run, input.request)).toBe(work.run);
    ledger.consume(work.run, "models");
    const key = randomUUID();
    expect(ledger.remoteDecision(grant.grantId,key,"one",work.alias)).toBe(work.alias);
    ledger.close();
    ledger = new RunLedger(dir);
    expect(ledger.admitRemote(input, deadline)).toMatchObject({created:false,work:{run:work.run}});
    expect(ledger.get(work.run)).toMatchObject({state:"interrupted"});
    expect(ledger.remoteWorks(grant.grantId)).toHaveLength(1);
    expect(ledger.start(work.run,input.request)).toBeUndefined();
    expect(ledger.remoteDecision(grant.grantId,key,"one")).toBe(work.alias);
    expect(() => ledger.remoteDecision(grant.grantId,key,"two")).toThrow(RuntimeDenied);
    expect(() => ledger.admitRemote({...input,fingerprint:"conflict"},deadline)).toThrow(RuntimeDenied);
    expect(ledger.available).toBe(true);
  });

  it("rejects expired commands, unrelated origins and simultaneous work before allocating another Run", () => {
    start({modelCalls:1,toolCalls:1,minutes:1,allowBackgroundDelegation:true});
    const input = identity(), deadline = Date.now() + 10000;
    expect(() => ledger.admitRemote(input, Date.now())).toThrow(RuntimeDenied);
    expect(() => ledger.admitRemote(input,deadline,{alias:randomUUID(),revision:1})).toThrow(RuntimeDenied);
    expect(ledger.remoteWorks(grant.grantId)).toHaveLength(0);
    const {work} = ledger.admitRemote(input, deadline)!;
    expect(() => ledger.admitRemote(identity(),deadline)).toThrow(RuntimeDenied);
    expect(ledger.remoteWorks(grant.grantId)).toHaveLength(1);
    ledger.start(work.run, input.request);
    expect(ledger.budget(work.run)).toMatchObject({limits:{children:0,models:1,tools:1,minutes:1}});
    ledger.consume(work.run,"models");
    expect(() => ledger.consume(work.run,"models")).toThrow(RuntimeDenied);
    const view=ledger.remoteView(work.run, () => "once", "completed")!;
    expect(ledger.remoteView(work.run,() => "another")).toEqual(view);
    expect(() => ledger.admitRemote(identity(),deadline,{alias:work.alias,revision:view.run.revision-1})).toThrow(RuntimeDenied);
    const linked=ledger.admitRemote(identity(),deadline,{alias:work.alias,revision:view.run.revision})!;
    expect(ledger.get(linked.work.run)).toMatchObject({originRunId:work.run,sessionId:view.run.sessionId});
  });

  it("cannot bypass the PC's daily background quota via interactive mode", () => {
    start({dailyBackgroundCalls:0});
    const input=identity();
    const {work}=ledger.admitRemote(input, Date.now()+10000)!;
    ledger.start(work.run,input.request);
    expect(() => ledger.consume(work.run,"models")).toThrow(/Daily background/);
    expect(ledger.budget(work.run)?.models).toBe(0);
  });
});
