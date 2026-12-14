import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import { loadConfig } from "../src/config.js";
import { CompanionService } from "../src/companion/service.js";
import { ConnectionStore } from "../src/den/connection.js";
import { credentialDirectory } from "../src/companion/providers.js";
import { CpaUsageService } from "../src/server/cpa.js";
import { startTestBridge, TestClient, type TestBridge } from "./helpers.js";

const models = "_codeaw/companion/models";
const configure = "_codeaw/companion/configure";
const provision = "_codeaw/companion/provisionCpa";
const model = "personal/claude-sonnet-test";
const denKey = "tako_test-model-only";
const admin = "fake-management-only";
const endpoint = "https://cpa.example.org/proxy/v8/management";
const cpaBase = "https://cpa.example.org/proxy/v1";
const quiet = { briefing: { enabled: false }, checkins: { enabled: false }, importClaudeMcp: false };

let tb: TestBridge;
let client: TestClient;
async function setup(fetchImpl: typeof fetch, companion?: Record<string, unknown>) {
  tb = await startTestBridge({ fetchImpl, companion });
  fs.writeFileSync(tb.loaded.file, YAML.stringify(tb.loaded.config));
  client = await TestClient.connect(tb.url, tb.tokenFor("paired-app"));
}
afterEach(async () => {
  client?.close();
  await tb?.stop();
});

describe("companion provider setup from a paired app", () => {
  it("discovers without saving, preserves namespaced IDs, then sends the home prompt to Den Chat Completions", async () => {
    const calls: Array<{ url: string; token: string | null; model?: string; redirect?: string }> = [];
    await setup(async (url, init) => {
      calls.push({ url: String(url), token: new Headers(init?.headers).get("Authorization"),
        model: init?.body && JSON.parse(String(init.body)).model, redirect: init?.redirect });
      if (String(url).endsWith("/models")) return Response.json({
        data: [{ id: model }, { id: model }, { id: "other/gpt-image-1" }, { id: "some-embedding" },
          { id: "" }, { id: denKey }, { id: "bad\nid" }, null],
      });
      return Response.json({ choices: [{ message: { content: "Den replied" }, finish_reason: "stop" }] });
    });
    const draft = { provider: "den", baseUrl: "https://den.example.org/group/", apiKey: denKey };
    const expected = "https://den.example.org/group/v1";
    const found = await client.request(models, draft);
    expect(found).toEqual({ provider: "den", baseUrl: expected, models: [model], imageModels: ["other/gpt-image-1"] });
    expect(tb.bridge.companion.info().configured).toBe(false);
    const info = await client.request(configure, { settings: { ...draft, ...quiet, protocol: "responses", model } });
    expect(info).toMatchObject({ configured: true, provider: "den", baseUrl: expected, protocol: "chat" });
    expect(JSON.stringify(info)).not.toContain(denKey);
    expect(fs.readFileSync(tb.loaded.file, "utf8")).not.toContain(denKey);
    expect(fs.existsSync(path.join(tb.home, "den-readonly", "connection"))).toBe(false);
    const { sessionId } = await client.request("_codeaw/companion/home", {});
    await client.request("session/load", { sessionId, cwd: "", mcpServers: [] });
    await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hello" }] });
    expect(calls.some(call => call.url === `${expected}/chat/completions` && call.model === model)).toBe(true);
    expect(calls.every(call => call.redirect === "error" && call.token === `Bearer ${denKey}`)).toBe(true);
    expect(new CompanionService(loadConfig(tb.loaded.file)).config.apiKey).toBe(denKey);
  });

  it("selects the paired gateway explicitly and never inherits another grant or exports the bearer", async () => {
    const calls: string[] = [];
    const secret = "codsvc_" + "s".repeat(43);
    await setup(async (url, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + secret);
      calls.push(String(url));
      return Response.json({ data: [{ id: model }] });
    });
    const server = "https://den.example.org/group";
    const draft = { provider: "den", baseUrl: server, apiKey: "connected:gateway" };
    const paired = new ConnectionStore(tb.home);
    const deviceId = "d".repeat(21);
    const expiresAt = Date.now() + 60000;
    const authorize = async (id: string) => paired.edit(async (_, save) => save({
      server, v:1, deviceId, token: "codeaw_" + "a".repeat(43), expiresAt,
      scopes:["presence:publish"], selection:0, shares:[], disconnecting:false,
      services:[{ v:1, deviceId, expiresAt, scope:"gateway:models", grantId:id.repeat(21), token:secret }],
    }));
    await expect(client.request(models, draft)).rejects.toThrow();
    await authorize("b");
    for (const other of [{baseUrl:server + "/else"}, {provider:"custom"}, {apiKey:secret}]) {
      await expect(client.request(models, {...draft,...other})).rejects.toThrow();
    }
    expect((await client.request(models,draft)).models).toEqual([model]);
    expect(calls).toEqual([server+"/v1/models"]);
    await client.request(configure, { settings: {...draft,...quiet,model} });
    expect(tb.bridge.companion.config.apiKey).toBe(secret);
    expect(fs.readFileSync(tb.loaded.file,"utf8")).not.toContain(secret);
    for (const name of fs.readdirSync(credentialDirectory(tb.home))) {
      expect(fs.readFileSync(path.join(credentialDirectory(tb.home), name),"utf8")).not.toContain(secret);
    }
    await authorize("c");
    expect(tb.bridge.companion.config.apiKey).toBeUndefined();
    expect(tb.bridge.companion.info().configured).toBe(false);
  });

  it("does not reuse a model key across endpoints, leak upstream errors, or confuse Den pairing and API tokens", async () => {
    const urls: string[] = [];
    let offline = false;
    const custom = { provider: "custom", baseUrl: "https://original.example/v1" };
    await setup(async url => {
      urls.push(String(url));
      if (offline) throw new Error(denKey);
      return Response.json({ data: ["llama", "llama", { id: "llama:small" }] });
    }, { ...custom, apiKey: "old-legacy-secret", ...quiet });
    for (const draft of [
      { ...custom, baseUrl: "https://original.example/new" },
      { ...custom, provider: "den" },
      { provider: "den", baseUrl: "https://den.example.org", apiKey: `codeaw_${"a".repeat(43)}` },
      { ...custom, apiKey: "codsvc_" + "b".repeat(43) },
      { ...custom, baseUrl: "https://example.org?a=1", apiKey: "val" },
      { provider: "den", baseUrl: "http://den.example.org", apiKey: denKey },
      { provider: "cpa", baseUrl: cpaBase, apiKey: admin },
    ]) {
      await expect(client.request(models, draft)).rejects.toThrow();
      await expect(client.request(configure, { settings: draft })).rejects.toThrow();
    }
    expect(urls).toEqual([]);
    expect(await client.request(models, custom)).toMatchObject({ models: ["llama", "llama:small"] });
    offline = true;
    expect(await client.request(models, custom)).toMatchObject({ cached: true });
    expect(await client.request(models, { ...custom, refresh: true })).toMatchObject({ offline: true, models: ["llama", "llama:small"] });
    await expect(client.request(models, { ...custom, apiKey: denKey })).rejects.not.toThrow(denKey);
    expect(urls).toHaveLength(3);
  });

  it("reuses the exact saved CPA admin connection; only a generated model key reaches inference and private storage", async () => {
    const calls: Array<{ method?: string; url: string; auth: string | null; body?: any; redirect?: string }> = [];
    await setup(async (url, init) => {
      const address = String(url);
      if (address.endsWith("/credentials")) return Response.json({ files: [] });
      calls.push({ url: address, method: init?.method, auth: new Headers(init?.headers).get("Authorization"),
        body: init?.body ? JSON.parse(String(init.body)) : undefined, redirect: init?.redirect });
      if (init?.method === "PATCH") return Response.json({ status: "ok" });
      if (address.endsWith("/models")) return Response.json({ data: [{ id: model }] });
      return Response.json({ status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }] });
    });
    await client.request("_codeaw/cpa/configure", { endpoint, managementKey: admin });
    const info = await client.request("_codeaw/companion/get", {});
    expect(info.cpaEndpoint).toBe(endpoint);
    await expect(client.request(provision, { endpoint })).rejects.toThrow();
    await expect(client.request(provision, { endpoint: "https://changed.example", confirm: true })).rejects.toThrow();
    await expect(client.request("_codeaw/cpa/configure", { endpoint: "https://changed.example" })).rejects.toThrow();
    expect(calls).toHaveLength(0);
    const result = await client.request(provision, { endpoint, confirm: true });
    expect(result).toMatchObject({ models: [model], baseUrl: cpaBase });
    const generated = calls[0].body.new;
    expect(generated).toMatch(/^sk-codeaw-[\w-]{43}$/);
    expect(calls[0]).toEqual({ method: "PATCH", url: "https://cpa.example.org/proxy/v0/management/api-keys",
      auth: `Bearer ${admin}`, body: { old: generated, new: generated }, redirect: "error" });
    expect(calls[1].url).toBe(`${cpaBase}/models`);
    expect(tb.bridge.companion.info().configured).toBe(false);
    await client.request(provision, { endpoint, confirm: true });
    const settings = { provider: "cpa", baseUrl: result.baseUrl, ...quiet, model };
    const active = await client.request(configure, { settings });
    await client.request("_codeaw/cpa/forget", {});
    const { sessionId } = await client.request("_codeaw/companion/home", {});
    await client.request("session/load", { sessionId, cwd: "", mcpServers: [] });
    await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] });
    expect(calls.some(call => call.url === `${cpaBase}/responses` && call.body.model === model)).toBe(true);
    expect(calls.slice(1).every(call => call.auth === `Bearer ${generated}` && call.redirect === "error")).toBe(true);
    const publicData = JSON.stringify([active, info, result, fs.readFileSync(tb.loaded.file, "utf8")]);
    expect(publicData).not.toContain(admin);
    expect(publicData).not.toContain(generated);
    const loaded = loadConfig(tb.loaded.file);
    expect(new CompanionService(loaded).config.apiKey).toBe(generated);
    const file = path.join(credentialDirectory(tb.home), loaded.config.companion!.credentialRef!);
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o077).toBe(0);
    await expect(client.request("_codeaw/fs/read", { path: file })).rejects.toThrow();
    await expect(client.request(configure, { settings: { baseUrl: "https://elsewhere.example" } })).rejects.toThrow();
    expect(tb.bridge.companion.config.apiKey).toBe(generated);
  });

  it("retains a pending key after an uncertain receipt, retries the same key after restart, never rotates on failed verification", async () => {
    const writes: string[] = [];
    let allow = false;
    const fetchImpl: typeof fetch = async (url, init) => {
      if (init?.method === "PATCH") {
        writes.push(JSON.parse(String(init.body)).new);
        if (writes.length === 1) throw new Error(admin);
        return Response.json({ status: "ok" });
      }
      return allow ? Response.json({ data: [{ id: model }] }) : new Response(admin, { status: 401 });
    };
    await setup(fetchImpl);
    const params = { endpoint, managementKey: admin, confirm: true };
    await expect(client.request(provision, params)).rejects.toThrow(/同一把/);
    await expect(client.request(configure, { settings: { provider: "cpa", baseUrl: cpaBase } })).rejects.toThrow();
    expect((await client.request("_codeaw/cpa/status", {})).configured).toBe(false);
    expect(fs.existsSync(path.join(tb.loaded.dataDir, "cpa.json"))).toBe(false);
    const service = new CompanionService(loadConfig(tb.loaded.file), "test", fetchImpl);
    const cpa = new CpaUsageService(fetchImpl);
    const again = () => service.provisionCpa(cpa.companionProvisioner(params));
    await expect(again()).rejects.toThrow(/不會另建/);
    expect(writes).toEqual([writes[0], writes[0]]);
    allow = true;
    await expect(again()).resolves.toMatchObject({ models: [model] });
    allow = false;
    await expect(again()).rejects.toThrow(/不會另建/);
    expect(writes).toHaveLength(2);
  });

  it("refuses insecure, malformed or unsupported CPA configuration without replacement fallbacks", async () => {
    const hits: string[] = [];
    await setup(async (url, init) => {
      hits.push(`${init?.method} ${url}`);
      return new Response(admin, { status: 404 });
    });
    for (const address of ["http://remote.example", "https://secret@host", "https://host/?test", "bad"]) {
      await expect(client.request(provision, { endpoint: address, managementKey: admin, confirm: true })).rejects.toThrow();
    }
    expect(hits).toEqual([]);
    await expect(client.request(provision, { endpoint, managementKey: admin, confirm: true })).rejects.toThrow(/v0 PATCH/);
    expect(hits).toEqual(["PATCH https://cpa.example.org/proxy/v0/management/api-keys"]);
  });
});
