import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../util/paths.js";

export interface Provenance {
  origin: "legacy" | "external" | "app" | "tool" | "extraction" | "restore" | "delete";
  source?: string;
  runId?: string;
  proposalId?: string;
}

interface Revision extends Provenance {
  revision: number;
  at: string;
  hash: string;
  body: string;
  description?: string;
  type?: string;
  when?: string;
  sessionId?: string;
}
interface History { memoryId: string; revisions: Revision[] }

/** Keys are validated Markdown slugs, never IDs or paths from front matter.
 * Keep the journal separate so observing a legacy file doesn't invalidate a pending approval. */
export class MemoryHistory {
  constructor(private readonly dir: string) {}

  private file(name: string) { return path.join(this.dir, ".history", `${name}.json`); }

  load(name: string): History | undefined {
    const file = this.file(name);
    if (!fs.existsSync(file)) return;
    const history = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof history?.memoryId !== "string" || !Array.isArray(history.revisions) || !history.revisions.length) {
      throw new Error("Invalid memory history");
    }
    return history;
  }

  observe(name: string, raw: string, body: string, fields: Pick<Revision, "description" | "type" | "when" | "sessionId" | "source">,
    provenance?: Provenance, memoryId?: string) {
    const history = this.load(name) ?? { memoryId: memoryId ?? crypto.randomUUID(), revisions: [] };
    const previous = history.revisions.at(-1);
    const hash = crypto.createHash("sha256").update(raw).digest("hex");
    if (!previous || previous.hash !== hash || provenance) {
      const record: Revision = {
        revision: (previous?.revision ?? 0) + 1, at: new Date().toISOString(), hash, body,
        description: fields.description, type: fields.type, when: fields.when,
        sessionId: previous?.sessionId ?? fields.sessionId,
        ...(provenance ?? (previous ? { origin: "external" } : { origin: "legacy", source: fields.source })),
      };
      history.revisions.push(record);
      history.revisions = history.revisions.slice(-20);
      writeFileAtomic(this.file(name), JSON.stringify(history));
    }
    const { revision, origin, sessionId } = history.revisions.at(-1)!;
    return { memoryId: history.memoryId, revision, origin, sessionId, scope: sessionId ? "session" as const : "local_private" as const };
  }

  // Move the sidecar along with the Markdown so reusing a slug starts a new identity.
  transfer(name: string, trashFile: string, restore: boolean) {
    const active = this.file(name), archived = trashFile + ".json";
    const [from, to] = restore ? [archived, active] : [active, archived];
    if (!fs.existsSync(from)) return;
    if (fs.existsSync(to)) throw new Error("Memory history already exists");
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
  }
}
