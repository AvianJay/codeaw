import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { BuiltinTool, ToolContext } from "./tools.js";

const location = z.string().trim().min(1).max(4096);
const transfer = z.strictObject({ source: location, destination: location });
const field = z.string().min(1).max(128);
const program = z.strictObject({
  source: location.describe("UTF-8 JSON file: array of flat objects, at most 1 MiB"),
  destination: location.describe("New .csv, .md or .json file; never overwrites"),
  columns: z.array(field).min(1).max(32).describe("Output keys in order; missing values become null"),
  steps: z.array(z.discriminatedUnion("op", [
    z.strictObject({ op: z.literal("filter"), field, equals: z.union([z.string().max(4096), z.number(), z.boolean(), z.null()]) }),
    z.strictObject({ op: z.literal("sort"), field, descending: z.boolean().optional() }),
    z.strictObject({ op: z.literal("limit"), rows: z.int().min(0).max(5000) }),
    z.strictObject({ op: z.literal("count_by"), field: field.refine(s => s !== "count") }),
  ])).max(12).describe("Ordered operations. count_by emits the group field and count. Use [] for projection only."),
});

// Strict validation runs before asking for approval and again at execution.
function filePair(args: unknown, filePath: ToolContext["filePath"], action: string) {
  const { source, destination } = action === "data_script" ? program.parse(args) : transfer.parse(args);
  const from = filePath(source, action === "move_file");
  const to = filePath(destination, true);
  const stat = fs.statSync(from);
  if (!stat.isFile()) throw new Error("Source must be a regular file");
  if (fs.lstatSync(to, { throwIfNoEntry: false })) throw new Error("Destination already exists");
  if (action === "data_script") {
    if (!/\.(csv|md|json)$/i.test(to)) throw new Error("Unsupported output format");
    if (stat.size > 1024 * 1024) throw new Error("Input exceeds 1 MiB");
  } else if (action === "copy_file" && stat.size > 64 * 1024 * 1024) throw new Error("Copy exceeds 64 MiB");
  return [from, to];
}

function transferTool(move: boolean): BuiltinTool {
  const name = move ? "move_file" : "copy_file";
  const verb = move ? "Move" : "Copy";
  return {
    name, kind: move ? "move" : "edit",
    resources: (args, resolve) => filePair(args, resolve, name),
    description: `${verb} one regular file ${move ? "on the same filesystem" : "up to 64 MiB"}. Creates parent folders. Never overwrites.`,
    parameters: z.toJSONSchema(transfer, { target: "draft-7" }),
    title: a => `${verb} ${a?.source} → ${a?.destination}`,
    async run(args, ctx) {
      const [from, to] = filePair(args, ctx.filePath, name);
      ctx.signal.throwIfAborted();
      fs.mkdirSync(path.dirname(to), { recursive: true });
      if (move) {
        // rename() can silently replace a racing destination. A same-volume
        // link is exclusive; on unlink failure retain both names for review.
        fs.linkSync(from, to);
        try { fs.unlinkSync(from); } catch { throw new Error("Destination linked but source could not be removed. Review both paths before retrying."); }
      } else fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
      return { text: `${move ? "Moved" : "Copied"} ${from} → ${to}` };
    },
  };
}

type Value = string | number | boolean | null;
type Row = Record<string, Value>;
const cell = (row: Row, key: string) => Object.hasOwn(row, key) ? row[key] : null;
function csv(value: Value) {
  let text = String(value ?? "");
  if (typeof value === "string" && /^(?:\s*[=+@-]|[\t\r\n])/.test(text)) text = "'" + text;
  return `"${text.replaceAll('"', '""')}"`;
}
function markdown(value: Value) {
  return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replace(/([\\|`*_\[\]~])/g, "\\$1").replace(/\r\n?|\n/g, "<br>");
}

// This is a finite data language, NOT JavaScript, a VM, or an OS subprocess.
// No expressions, user functions, imports, loops, environment or network access.
function transform(input: string, spec: z.infer<typeof program>, extension: string): string {
  const { columns, steps } = spec;
  if (new Set(columns).size !== columns.length) throw new Error("Duplicate columns");
  let rows: Row[] = JSON.parse(input);
  if (!Array.isArray(rows) || rows.length > 5000) throw new Error("Expected at most 5000 rows");
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row) || Object.keys(row).length > 64 ||
      Object.values(row).some(v => v !== null && typeof v !== "boolean" && !Number.isFinite(v) && !(typeof v === "string" && v.length <= 4096))) {
      throw new Error("Expected flat rows of up to 64 scalar fields, strings at most 4096 characters");
    }
  }
  for (const step of steps) {
    switch (step.op) {
      case "filter": rows = rows.filter(row => cell(row, step.field) === step.equals); break;
      case "limit": rows = rows.slice(0, step.rows); break;
      case "count_by": {
        const counts = new Map<Value, number>();
        for (const row of rows) {
          const group = cell(row, step.field);
          counts.set(group, (counts.get(group) ?? 0) + 1);
        }
        rows = [...counts].map(([key, count]) => ({ [step.field]: key, count }));
        break;
      }
      case "sort": rows.sort((a, b) => {
        const x = cell(a, step.field), y = cell(b, step.field);
        const cmp = typeof x !== typeof y ? (typeof x).localeCompare(typeof y)
          : typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
        return step.descending ? -cmp : cmp;
      }); break;
    }
  }
  let output = "", bytes = 0;
  function append(line: string) {
    bytes += Buffer.byteLength(line);
    if (bytes > 2 * 1024 * 1024) throw new Error("Output exceeds 2 MiB");
    output += line;
  }
  const table = (values: Value[]) => extension === ".csv" ? values.map(csv).join(",") + "\r\n" : `| ${values.map(markdown).join(" | ")} |\n`;
  if (extension === ".json") append("[\n");
  else {
    append(table(columns));
    if (extension === ".md") append(table(columns.map(() => "---")));
  }
  rows.forEach((row, i) => {
    if (extension === ".json") append((i ? ",\n" : "") + JSON.stringify(Object.fromEntries(columns.map(k => [k, cell(row, k)]))));
    else append(table(columns.map(k => cell(row, k))));
  });
  if (extension === ".json") append("\n]\n");
  return output;
}

const dataScript: BuiltinTool = {
  name: "data_script", kind: "edit",
  resources: (args, resolve) => filePair(args, resolve, "data_script"),
  description: "Run a restricted JSON row pipeline (filter, sort, count_by, limit, project) to a NEW CSV, Markdown table or JSON file. No arbitrary code. 5000 rows, 12 steps, 2 MiB output.",
  parameters: z.toJSONSchema(program, { target: "draft-7" }),
  title: a => `Data script ${a?.source} → ${a?.destination}`,
  async run(args, ctx) {
    const [from, to] = filePair(args, ctx.filePath, "data_script");
    ctx.signal.throwIfAborted();
    const input = fs.readFileSync(from);
    let result: string;
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(input);
      result = transform(text, program.parse(args), path.extname(to).toLowerCase());
    } catch (error) {
      // No writes have started. Do not put invalid data into the reconciliation Inbox.
      const text = error instanceof SyntaxError ? "Expected a valid JSON array" : (error as Error).message;
      return { isError: true, text };
    }
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, result, { flag: "wx", mode: 0o600 });
    return { text: `Created ${to} (${Buffer.byteLength(result)} bytes, data_script v1)` };
  },
};

export const nativeFiles = [transferTool(false), transferTool(true), dataScript];
