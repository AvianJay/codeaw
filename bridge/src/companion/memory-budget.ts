import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../util/paths.js";

interface Usage { day: string; calls: number; tokens: number; reports: number }

/** One local bridge writer. Charge before dispatch, even on failure or restart.
 * Unlike a foreground Run, extraction can finish after its originating Run closes. */
export class MemoryBudget {
  private readonly file: string;
  constructor(root: string) { this.file = path.join(root, "memory-usage.json"); }

  status(day: string, limit: number) {
    const row: Usage = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, "utf8")) :
      { day, calls: 0, tokens: 0, reports: 0 };
    if (typeof row.day !== "string" || [row.calls, row.tokens, row.reports].some(v => !Number.isSafeInteger(v) || v < 0)) {
      throw new Error("Invalid memory usage ledger");
    }
    return { ...(row.day === day ? row : { day, calls: 0, tokens: 0, reports: 0 }), limit };
  }

  reserve(day: string, limit: number) {
    const status = this.status(day, limit);
    if (status.calls >= limit) return;
    writeFileAtomic(this.file, JSON.stringify({ ...status, calls: status.calls + 1 }));
    return (tokens?: number) => {
      if (!tokens || tokens < 0 || !Number.isSafeInteger(tokens)) return;
      const row = this.status(day, limit);
      if (!row.calls) return; // a newer day has already opened
      writeFileAtomic(this.file, JSON.stringify({ ...row, reports: row.reports + 1, tokens: row.tokens + tokens }));
    };
  }
}
