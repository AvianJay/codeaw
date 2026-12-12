import fs from "node:fs";
import { digest } from "./controls.js";
import type { RunLedger } from "./runs.js";
import { RuntimeDenied } from "./budget.js";

/** Opaque, bridge-issued capability. Never serialized to the LLM or an ACP adapter. */
export class RunContext {
  constructor(private readonly ledger: RunLedger, private readonly session: string, readonly runId: string) {}

  beforeModel() { this.ledger.consume(this.runId, "models"); }
  afterModel(tokens?: number) { this.ledger.report(this.runId, tokens); }
  beforeTools(count: number) { this.ledger.consume(this.runId, "tools", count); }

  prepare(call: string, capability: string, args: unknown, target?: () => string | string[]) {
    const fingerprint = () => {
      const paths = target?.();
      const resources = paths === undefined ? [] : Array.isArray(paths) ? paths : [paths];
      const revisions = resources.map(file => {
        const stat = fs.statSync(file, { throwIfNoEntry: false, bigint: true });
        const revision = stat && [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String);
        return [file, revision];
      });
      return digest([capability, args, revisions]);
    };
    const store = this.ledger.controls;
    const id = store.prepare(this.session, this.runId, call, capability, fingerprint());
    if (!id) throw new RuntimeDenied("Cannot record operation; not dispatched");
    let dispatched = false;
    return {
      id,
      dispatch: () => {
        if (!store.dispatch(id, fingerprint())) throw new RuntimeDenied("Operation or file changed; review again");
        dispatched = true;
      },
      finish: (success: boolean, uncertain = false) => {
        const status = !dispatched ? "failed" : uncertain ? "unknown" : success ? "confirmed" : "failed";
        if (!store.finish(id, status)) throw new RuntimeDenied("Operation outcome could not be recorded");
      },
    };
  }
}
