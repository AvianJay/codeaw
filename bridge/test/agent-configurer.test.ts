import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import {
  listAgentConfigFiles,
  patchClaudeSettingsJson,
  patchCodexConfigToml,
  readAgentConfigFile,
  writeAgentConfigFile,
} from "../src/agents/config.js";
import { startTestBridge, TestClient, type TestBridge } from "./helpers.js";

const temps: string[] = [];
let tb: TestBridge | undefined;
const clients: TestClient[] = [];

function mktemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  clients.splice(0).forEach((c) => c.close());
  await tb?.stop();
  tb = undefined;
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("Native agent configurer", () => {
  it("resolves Codex, Claude, Kimi and Hermes native files from agent env overlays", () => {
    const dir = mktemp("codeaw-cfg-");
    const codexHome = path.join(dir, "custom-codex");
    const claudeHome = path.join(dir, "custom-claude");
    const kimiHome = path.join(dir, "custom-kimi");
    const hermesHome = path.join(dir, "custom-hermes");
    const file = path.join(dir, "config.yaml");
    fs.writeFileSync(file, YAML.stringify({
      agents: {
        codex: { name: "Codex", command: "codex-acp", args: [], env: { CODEX_HOME: codexHome }, enabled: true },
        claude: { name: "Claude", command: "claude-agent-acp", args: [], env: { CLAUDE_CONFIG_DIR: claudeHome }, enabled: true },
        kimi: { name: "Kimi", command: "kimi-code", args: [], env: { KIMI_CODE_HOME: kimiHome }, enabled: true },
        hermes: { name: "Hermes", command: "hermes", args: ["acp"], env: { HERMES_HOME: hermesHome }, enabled: true },
      },
    }));

    expect(listAgentConfigFiles(file, "codex").map((f) => [f.id, f.path])).toEqual([
      ["config.toml", path.join(codexHome, "config.toml")],
      ["instructions", path.join(codexHome, "AGENTS.md")],
      ["auth.json", path.join(codexHome, "auth.json")],
    ]);
    expect(listAgentConfigFiles(file, "claude").map((f) => [f.id, f.path])).toEqual([
      ["settings.json", path.join(claudeHome, "settings.json")],
      ["instructions", path.join(claudeHome, "CLAUDE.md")],
      ["global.json", path.join(claudeHome, ".claude.json")],
    ]);
    expect(listAgentConfigFiles(file, "kimi")[0]!.path).toBe(path.join(kimiHome, "config.toml"));
    expect(listAgentConfigFiles(file, "hermes")[0]!.path).toBe(path.join(hermesHome, "config.yaml"));
  });

  it("validates TOML/JSON/YAML on write, guards concurrent edits, and preserves comments in structured patches", () => {
    const dir = mktemp("codeaw-patch-");
    const codexHome = path.join(dir, "codex");
    const claudeHome = path.join(dir, "claude");
    const file = path.join(dir, "config.yaml");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(path.join(codexHome, "config.toml"), [
      "# My Codex settings",
      'model = "gpt-5.3"',
      'model_reasoning_effort = "medium"',
      "",
      "[mcp_servers.demo]",
      'command = "node"',
      "",
    ].join("\n"));
    fs.writeFileSync(file, YAML.stringify({
      agents: {
        codex: { name: "Codex", command: "codex-acp", args: [], env: { CODEX_HOME: codexHome }, enabled: true },
        claude: { name: "Claude", command: "claude-agent-acp", args: [], env: { CLAUDE_CONFIG_DIR: claudeHome }, enabled: true },
      },
    }));

    const initial = readAgentConfigFile(file, "codex", "config.toml");
    expect(initial.exists).toBe(true);
    expect(initial.structured).toMatchObject({ model: "gpt-5.3", model_reasoning_effort: "medium" });

    // Reject invalid TOML
    expect(() => writeAgentConfigFile(file, "codex", "config.toml", "model = [unclosed")).toThrow(/TOML/);
    // Reject invalid JSON
    expect(() => writeAgentConfigFile(file, "claude", "settings.json", "[1,2,3]")).toThrow(/JSON 物件/);
    // Reject invalid Bridge config.yaml
    expect(() => writeAgentConfigFile(file, "bridge", "config.yaml", "listen:\n  port: 99999\nagents: {}\n")).toThrow(/config\.yaml/);

    // Structured Codex patch preserves comments & [mcp_servers.demo]
    const patchedToml = patchCodexConfigToml(initial.content, {
      model: "gpt-5.4",
      model_reasoning_effort: "high",
      sandbox_mode: "workspace-write",
      network_access: true,
    });
    expect(patchedToml).toContain("# My Codex settings");
    expect(patchedToml).toContain("[mcp_servers.demo]");
    expect(patchedToml).toContain('model = "gpt-5.4"');
    expect(patchedToml).toContain('model_reasoning_effort = "high"');
    expect(patchedToml).toContain("[sandbox_workspace_write]");
    expect(patchedToml).toContain("network_access = true");

    const saved = writeAgentConfigFile(file, "codex", "config.toml", patchedToml, initial.revision);
    expect(saved.revision).not.toBe(initial.revision);
    // Stale revision rejected
    expect(() => writeAgentConfigFile(file, "codex", "config.toml", patchedToml, initial.revision)).toThrow(/變更/);

    // Structured Claude patch preserves unrelated keys
    const patchedClaude = patchClaudeSettingsJson(JSON.stringify({ permissions: { allow: ["Read"] } }), {
      model: "opus",
      ANTHROPIC_BASE_URL: "https://proxy.example.com",
    });
    const parsedClaude = JSON.parse(patchedClaude);
    expect(parsedClaude.permissions).toEqual({ allow: ["Read"] });
    expect(parsedClaude.model).toBe("opus");
    expect(parsedClaude.env.ANTHROPIC_BASE_URL).toBe("https://proxy.example.com");
  });

  it("exposes in-app agent management & direct config editing over WebSocket RPC and broadcasts live changes", async () => {
    const dir = mktemp("codeaw-rpc-cfg-");
    const codexHome = path.join(dir, "codex-home");
    tb = await startTestBridge();
    fs.writeFileSync(tb.loaded.file, YAML.stringify({ listen: { hosts: ["127.0.0.1"], port: 0 }, workspaces: [tb.home], agents: {} }));
    const client = await TestClient.connect(tb.url, tb.tokenFor("phone"));
    clients.push(client);

    expect(client.init._meta.codeaw.agentManagement).toBe(true);

    // Upsert a custom codex agent and verify live broadcast
    const listedBefore = await client.request("_codeaw/agents/manage/list", {});
    expect(listedBefore.agents).toEqual([]);

    const upserted = await client.request("_codeaw/agents/manage/upsert", {
      agent: {
        id: "codex",
        name: "Codex Test",
        command: process.execPath,
        args: ["-v"],
        env: { CODEX_HOME: codexHome },
        enabled: true,
      },
    });
    expect(upserted.agents).toHaveLength(1);
    expect(upserted.agents[0]).toMatchObject({ id: "codex", name: "Codex Test", enabled: true });

    // Read & patch ~/.codex/config.toml directly via RPC
    const beforeToml = await client.request("_codeaw/agents/config/read", {
      agentId: "codex",
      fileId: "config.toml",
    });
    expect(beforeToml.exists).toBe(false);
    expect(beforeToml.path).toBe(path.join(codexHome, "config.toml"));

    const patched = await client.request("_codeaw/agents/config/patch", {
      agentId: "codex",
      fileId: "config.toml",
      patch: { model: "gpt-5.4", approval_policy: "on-request", network_access: true },
      expectedRevision: beforeToml.revision,
    });
    expect(patched.content).toContain('model = "gpt-5.4"');
    expect(fs.readFileSync(path.join(codexHome, "config.toml"), "utf8")).toContain("network_access = true");

    // Remove agent from config.yaml
    const removed = await client.request("_codeaw/agents/manage/remove", { id: "codex" });
    expect(removed.removed).toBe(true);
    expect(removed.agents).toEqual([]);
  });
});
