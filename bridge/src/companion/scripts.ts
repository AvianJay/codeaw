import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, type ChildProcess } from "node:child_process";
import spawn from "cross-spawn";
import { desktopEnvironment, resolveCommand } from "../util/environment.js";
import { clip, resolvePath, type BuiltinTool, type ToolContext, type ToolOutput } from "./tools.js";

const MAX_CODE_CHARS = 200_000;
const MAX_ARGS = 64;

function killTree(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
  else {
    try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
  }
}

export function detectPython(): string | undefined {
  return resolveCommand("python3") ?? resolveCommand("python");
}

export function detectNode(): string | undefined {
  if (!process.versions.bun && process.execPath && fs.existsSync(process.execPath)) {
    const base = path.basename(process.execPath).toLowerCase();
    if (base === "node" || base === "node.exe") return process.execPath;
  }
  return resolveCommand("node");
}

function parseArgs(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_ARGS || raw.some(a => typeof a !== "string")) {
    throw new Error("args must be an array of strings (max 64)");
  }
  return raw;
}

function runScript(
  runtime: "python" | "node",
  executable: string,
  args: any,
  ctx: ToolContext,
): Promise<ToolOutput> {
  const code = typeof args?.code === "string" ? args.code : undefined;
  const fileArg = typeof args?.file === "string" && args.file.trim() ? args.file.trim() : undefined;
  if (!code && !fileArg) return Promise.resolve({ text: "Provide either `code` or `file`.", isError: true });
  if (code && fileArg) return Promise.resolve({ text: "Provide either `code` or `file`, not both.", isError: true });
  if (code && code.length > MAX_CODE_CHARS) return Promise.resolve({ text: `Script exceeds ${MAX_CODE_CHARS} characters.`, isError: true });

  let cliArgs: string[];
  try { cliArgs = parseArgs(args?.args); }
  catch (err) { return Promise.resolve({ text: (err as Error).message, isError: true }); }

  const cwd = args?.cwd ? resolvePath(String(args.cwd), ctx.cwd) : ctx.cwd;
  const timeoutMs = Math.min(1800, Math.max(1, Number(args?.timeoutSeconds) || 120)) * 1000;
  if (ctx.signal.aborted) return Promise.resolve({ text: "Cancelled", isError: true });

  let scriptFile: string;
  let tempFile: string | undefined;
  try {
    if (fileArg) {
      scriptFile = ctx.filePath(fileArg);
      if (!fs.statSync(scriptFile).isFile()) return Promise.resolve({ text: `${scriptFile} is not a file`, isError: true });
    } else {
      const ext = runtime === "python" ? ".py" : (args?.module === true ? ".mjs" : ".cjs");
      tempFile = path.join(os.tmpdir(), `codeaw-${runtime}-${crypto.randomUUID()}${ext}`);
      fs.writeFileSync(tempFile, code!, { mode: 0o600 });
      scriptFile = tempFile;
    }
  } catch (err) {
    return Promise.resolve({ text: (err as Error).message, isError: true });
  }

  const env: NodeJS.ProcessEnv = {
    ...desktopEnvironment(),
    ...(runtime === "python" ? { PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1", PYTHONUNBUFFERED: "1" } : {}),
  };

  return new Promise<ToolOutput>((resolve) => {
    const child = spawn(executable, [scriptFile, ...cliArgs], {
      cwd: fs.existsSync(cwd) ? cwd : os.homedir(),
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    let output = "";
    const append = (chunk: Buffer) => {
      output += chunk.toString("utf8").replace(/\r\n/g, "\n");
      if (output.length > 400_000) output = output.slice(0, 50_000) + "\n… [output trimmed] …\n" + output.slice(-300_000);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);

    let done = false;
    let timer: NodeJS.Timeout | undefined;
    let progress: NodeJS.Timeout | undefined;

    const cleanup = () => {
      clearTimeout(timer);
      clearInterval(progress);
      ctx.signal.removeEventListener("abort", onAbort);
      if (tempFile) fs.rmSync(tempFile, { force: true });
    };

    const finish = (out: ToolOutput) => {
      if (done) return;
      done = true;
      cleanup();
      resolve(out);
    };

    const onAbort = () => {
      killTree(child);
      finish({ text: "Cancelled", terminal: output, isError: true });
    };

    timer = setTimeout(() => {
      killTree(child);
      finish({ text: `Timeout after ${timeoutMs / 1000} s. Stop requested.`, terminal: output, isError: true });
    }, timeoutMs);
    timer.unref();

    progress = setInterval(() => {
      if (output) ctx.progress?.(output);
    }, 2000);
    progress.unref();

    ctx.signal.addEventListener("abort", onAbort, { once: true });
    child.once("error", (err) => finish({ text: `Failed to start ${runtime}: ${err.message}`, terminal: output, isError: true }));
    child.once("close", (code) => {
      const clipped = clip(output.trim());
      finish({
        text: `${clipped || "(no output)"}\n[exit code ${code}]`,
        terminal: output,
        isError: code !== 0,
      });
    });
  });
}

function makeScriptTool(runtime: "python" | "node", executable: string): BuiltinTool {
  const label = runtime === "python" ? "Python" : "Node.js";
  return {
    name: runtime,
    description: `Run a local ${label} script (inline \`code\` or an existing workspace \`file\`) directly without shell escaping. Full local access; governed by chat permissions and Bridge auto-accept.`,
    parameters: {
      type: "object",
      properties: {
        code: { type: "string", description: `Inline ${label} source code to execute` },
        file: { type: "string", description: `Path to an existing ${label} script file to execute` },
        args: { type: "array", items: { type: "string" }, description: "Optional command-line arguments" },
        cwd: { type: "string", description: "Working directory (default: the chat's folder)" },
        timeoutSeconds: { type: "number", description: "Default 120, max 1800" },
        ...(runtime === "node" ? { module: { type: "boolean", description: "Run inline code as ESM (.mjs)" } } : {}),
      },
    },
    kind: "execute",
    title: (a) => {
      if (typeof a?.file === "string" && a.file.trim()) return `${label} ${a.file.trim().slice(0, 160)}`;
      const firstLine = typeof a?.code === "string" ? a.code.trim().split(/\r?\n/, 1)[0].slice(0, 120) : "";
      return firstLine ? `${label}: ${firstLine}` : `Run ${label}`;
    },
    run: (args, ctx) => runScript(runtime, executable, args, ctx),
  };
}

export function scriptTools(): BuiltinTool[] {
  const tools: BuiltinTool[] = [];
  const py = detectPython();
  if (py) tools.push(makeScriptTool("python", py));
  const node = detectNode();
  if (node) tools.push(makeScriptTool("node", node));
  return tools;
}
