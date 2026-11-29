import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeSessionCwd, normalizeWindowsDrivePath, realPath, samePath } from "../src/util/paths.js";
import { mergeToolCall, emptyToolCall, normalizeToolCallPaths, normalizeWindowsToolTitle } from "../src/session/toolcall.js";
import { PathGuard, readFile } from "../src/server/ext.js";
import { SessionStore } from "../src/session/store.js";
import { startTestBridge, TestClient, type TestBridge } from "./helpers.js";

const isWindows = process.platform === "win32";
const dirs: string[] = [];
let bridge: TestBridge | undefined;
let client: TestClient | undefined;

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** Converts a real Windows path like `C:\Users\me\a.txt` to Antigravity ACP's `/c:/Users/me/a.txt` shape. */
function slashDrive(p: string, lowerDrive = false): string {
  const normalized = p.replace(/\\/g, "/");
  return "/" + (lowerDrive ? normalized[0].toLowerCase() + normalized.slice(1) : normalized);
}

afterEach(async () => {
  client?.close();
  client = undefined;
  await bridge?.stop();
  bridge = undefined;
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("Windows leading-slash drive path normalization", () => {
  it("strips URL-style leading slashes before Windows drive letters and leaves other paths alone", () => {
    expect(normalizeWindowsDrivePath("/D:/proj/codeaw", true)).toBe("D:\\proj\\codeaw");
    expect(normalizeWindowsDrivePath("/d:/useless-script", true)).toBe("D:\\useless-script");
    expect(normalizeWindowsDrivePath("/C:/Users/lolha/.gemini/steps/4/output.txt", true)).toBe(
      "C:\\Users\\lolha\\.gemini\\steps\\4\\output.txt",
    );
    expect(normalizeWindowsDrivePath("/D:/", true)).toBe("D:\\");
    expect(normalizeWindowsDrivePath("/D:/proj/codeaw/", true)).toBe("D:\\proj\\codeaw");
    expect(normalizeWindowsDrivePath("/D:/proj/space dir/file.ts", true)).toBe("D:\\proj\\space dir\\file.ts");

    // Non-Windows platforms and non-matching paths stay untouched.
    expect(normalizeWindowsDrivePath("/D:/proj/codeaw", false)).toBe("/D:/proj/codeaw");
    expect(normalizeWindowsDrivePath("/home/user/proj", true)).toBe("/home/user/proj");
    expect(normalizeWindowsDrivePath("D:\\proj\\codeaw", true)).toBe("D:\\proj\\codeaw");
    expect(normalizeWindowsDrivePath("\\\\server\\share\\file.txt", true)).toBe("\\\\server\\share\\file.txt");
    expect(normalizeSessionCwd("/d:/proj/codeaw", true)).toBe("D:\\proj\\codeaw");
    expect(normalizeSessionCwd("/d:/proj/codeaw", false)).toBe("/d:/proj/codeaw");
  });

  it("normalizes Antigravity ACP tool titles, locations, and diff paths without touching shell commands", () => {
    expect(normalizeWindowsToolTitle("File /D:/proj/codeaw/bridge/test/windows-update.test.ts", "read", true)).toBe(
      "File D:\\proj\\codeaw\\bridge\\test\\windows-update.test.ts",
    );
    expect(normalizeWindowsToolTitle("File /c:/Users/me/output.txt", undefined, true)).toBe("File C:\\Users\\me\\output.txt");
    expect(normalizeWindowsToolTitle("/D:/proj/codeaw/README.md", "read", true)).toBe("D:\\proj\\codeaw\\README.md");
    expect(normalizeWindowsToolTitle("File /D:/proj/codeaw/a.ts", "execute", true)).toBe("File /D:/proj/codeaw/a.ts");
    expect(normalizeWindowsToolTitle("git status /D:/proj/codeaw", "execute", true)).toBe("git status /D:/proj/codeaw");
    expect(normalizeWindowsToolTitle("File /D:/proj/codeaw/a.ts", "read", false)).toBe("File /D:/proj/codeaw/a.ts");

    const normalized = normalizeToolCallPaths(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_1",
        kind: "edit",
        title: "File /D:/proj/codeaw/bridge/src/session/steps.ts",
        locations: [{ path: "/D:/proj/codeaw/bridge/src/session/steps.ts", line: 12 }],
        content: [
          { type: "diff", path: "/d:/proj/codeaw/bridge/src/session/steps.ts", oldText: "a", newText: "b" },
          { type: "content", content: { type: "text", text: "ok" } },
        ],
      },
      true,
    );
    expect(normalized.title).toBe("File D:\\proj\\codeaw\\bridge\\src\\session\\steps.ts");
    expect(normalized.locations).toEqual([{ path: "D:\\proj\\codeaw\\bridge\\src\\session\\steps.ts", line: 12 }]);
    expect(normalized.content[0].path).toBe("D:\\proj\\codeaw\\bridge\\src\\session\\steps.ts");
  });

  it.skipIf(!isWindows)("resolves leading-slash drive paths in PathGuard and readFile instead of prepending current drive", () => {
    const workspace = realPath(tempDir("codeaw-win-path-"));
    const outside = realPath(tempDir("codeaw-win-outside-"));
    const insideFile = path.join(workspace, "hello.txt");
    const outsideFile = path.join(outside, "secret.txt");
    fs.writeFileSync(insideFile, "hello from windows", "utf8");
    fs.writeFileSync(outsideFile, "outside", "utf8");

    const guard = new PathGuard(() => [workspace], () => []);
    const mangledInside = slashDrive(insideFile, true);
    const mangledOutside = slashDrive(outsideFile, false);

    expect(samePath(mangledInside, insideFile)).toBe(true);
    const result = readFile(guard, mangledInside, undefined);
    expect(result.path).toBe(insideFile);
    expect(result.text).toBe("hello from windows");
    expect(() => readFile(guard, mangledOutside, undefined)).toThrow(/outside the allowed workspaces/);
  });

  it.skipIf(!isWindows)("normalizes Antigravity ACP session/list cwds, saved legacy metadata, and tool updates end-to-end", async () => {
    const home = tempDir("codeaw-win-bridge-");
    const project = realPath(tempDir("codeaw-win-proj-"));
    const targetFile = path.join(project, "windows-update.test.ts");
    fs.writeFileSync(targetFile, "export const ok = true;\n", "utf8");

    const mangledProject = slashDrive(project, true);
    const mangledFile = slashDrive(targetFile, false);

    // Seed native agent state with Antigravity ACP's leading-slash Windows cwd and tool updates.
    fs.writeFileSync(
      path.join(home, "fake-state.json"),
      JSON.stringify({
        "native-agy": {
          cwd: mangledProject,
          title: "AGY native chat",
          updatedAt: new Date().toISOString(),
          mode: "code",
          history: [
            {
              sessionUpdate: "tool_call",
              toolCallId: "t1",
              name: "read_file",
              kind: "read",
              status: "in_progress",
              title: `File ${targetFile.replace(/\\/g, "/")}`,
              locations: [{ path: targetFile }],
            },
            {
              sessionUpdate: "tool_call_update",
              toolCallId: "t1",
              name: "read_file",
              kind: "read",
              status: "completed",
              title: `File ${mangledFile}`,
              locations: [{ path: mangledFile }],
              content: [{ type: "diff", path: mangledFile, oldText: "a", newText: "b" }],
            },
          ],
        },
        "legacy-agy": {
          cwd: mangledProject,
          title: "Legacy AGY chat",
          updatedAt: new Date().toISOString(),
          mode: "code",
          history: [],
        },
      }),
    );

    // Also seed a legacy saved session on disk that already recorded mangled paths before the fix.
    const dataDir = path.join(home, "data");
    const store = new SessionStore(dataDir);
    store.writeMeta({
      id: "fake:legacy-agy",
      agentId: "fake",
      backendId: "legacy-agy",
      cwd: mangledProject,
      origin: "native",
      title: "Legacy AGY chat",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      epoch: "legacy1",
      lastSeq: 1,
    });
    store.append("fake:legacy-agy", {
      seq: 1,
      t: Date.now(),
      kind: "update",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "legacy-tool",
        kind: "read",
        status: "completed",
        title: `File ${mangledFile}`,
        locations: [{ path: mangledFile }],
      } as any,
    });
    store.closeAll();

    bridge = await startTestBridge({ home, keepHome: true });
    client = await TestClient.connect(bridge.url, bridge.tokenFor("phone"));

    const listed = await client.request("session/list", {});
    const nativeEntry = listed.sessions.find((s: any) => s.sessionId === "fake:native-agy");
    const legacyEntry = listed.sessions.find((s: any) => s.sessionId === "fake:legacy-agy");
    expect(nativeEntry?.cwd).toBe(project);
    expect(legacyEntry?.cwd).toBe(project);

    // Reading the file via either normalized or legacy leading-slash path succeeds.
    const readMangled = await client.request("_codeaw/fs/read", { path: mangledFile });
    expect(readMangled.path).toBe(targetFile);
    expect(readMangled.text).toBe("export const ok = true;\n");

    // Importing the native session normalizes replayed tool_call / tool_call_update paths and titles.
    await client.request("session/load", { sessionId: "fake:native-agy", cwd: project, mcpServers: [] });
    const tool = client.updates("fake:native-agy").map((p) => p.update).find((u) => u.toolCallId === "t1");
    expect(tool.title).toBe(`File ${targetFile}`);
    expect(tool.locations).toEqual([{ path: targetFile }]);
    expect(tool.content[0].path).toBe(targetFile);

    // Loading the legacy saved session also replays normalized paths without corrupting history.
    await client.request("session/load", { sessionId: "fake:legacy-agy", cwd: project, mcpServers: [] });
    const legacyTool = client.updates("fake:legacy-agy").map((p) => p.update).find((u) => u.toolCallId === "legacy-tool");
    expect(legacyTool.title).toBe(`File ${targetFile}`);
    expect(legacyTool.locations).toEqual([{ path: targetFile }]);

    // mergeToolCall also cleans legacy unnormalized updates during compaction.
    const merged = mergeToolCall(emptyToolCall("c1"), {
      kind: "read",
      title: `File ${mangledFile}`,
      locations: [{ path: mangledFile }],
    });
    expect(merged.title).toBe(`File ${targetFile}`);
    expect(merged.locations).toEqual([{ path: targetFile }]);
  });
});
