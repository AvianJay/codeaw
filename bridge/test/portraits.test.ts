import fs from "node:fs";
import path from "node:path";
import { inflateSync } from "node:zlib";
import YAML from "yaml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CompanionSchema, loadConfig } from "../src/config.js";
import { portraitPng, PortraitJobs } from "../src/companion/portraits.js";
import { startTestBridge, TestClient, type TestBridge } from "./helpers.js";

const settings = {
  enabled: true, apiKey: "mock-key-never-in-result", baseUrl: "https://images.example.test",
  importClaudeMcp: false, briefing: { enabled: false }, checkins: { enabled: false },
};
const pixels = { width: 1, height: 2, rgba: "/wAA/wD/AIA=" };
const request = { id: "draft-1", model: "portrait-1", prompt: "mint scarf", expectedBaseUrl: settings.baseUrl };
const rpc = "_codeaw/companion/";
let tb: TestBridge | undefined;
let client: TestClient | undefined;

async function setup(fetchImpl: typeof fetch) {
  tb = await startTestBridge({ fetchImpl, companion: settings });
  fs.writeFileSync(tb.loaded.file, YAML.stringify(tb.loaded.config));
  client = await TestClient.connect(tb.url, tb.tokenFor("phone"));
  return { server: tb, c: client };
}

afterEach(async () => {
  client?.close();
  await tb?.stop();
  client = undefined;
  tb = undefined;
});

describe("companion portraits", () => {
  it("saves a private portrait with the persona, preserves it on error, and removes it on reset", async () => {
    const vendor = vi.fn<typeof fetch>();
    const { server, c } = await setup(vendor);
    const configure = (patch: unknown) => c.request(rpc + "configure", { settings: patch });
    const persona = { name: "阿碼", personality: "分清實測和推測", language: "繁體中文" };
    const result = await configure({ persona, portrait: pixels });
    const id = result.persona.petId;
    expect(id).toMatch(/^codeaw-portrait-[a-f0-9]{64}$/);
    expect(result.supportsPortraits).toBe(true);
    expect(JSON.stringify(result)).not.toContain(settings.apiKey);
    expect(JSON.stringify(result)).not.toContain(pixels.rgba);
    expect(fs.readFileSync(server.loaded.file, "utf8")).not.toContain(pixels.rgba);
    expect(loadConfig(server.loaded.file).config.companion?.persona).toEqual({ ...persona, petId: id });
    const url = server.http + "/api/companion/pet/" + id + "/sprite";
    const auth = { headers: { Authorization: "Bearer " + server.tokenFor("phone") } };
    expect((await fetch(url)).status).toBe(401);
    const rsp = await fetch(url, auth);
    expect(rsp.status).toBe(200);
    expect(rsp.headers.get("content-type")).toBe("image/png");
    const png = Buffer.from(await rsp.arrayBuffer());
    expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1, 2]);
    expect([...inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)))]).toEqual([0, 255, 0, 0, 255, 0, 0, 255, 0, 128]);
    const dir = path.join(server.loaded.dataDir, "companion", "portraits");
    await expect(configure({ persona: { name: "" }, portrait: { width: 1, height: 1, rgba: "/wAA/w==" } })).rejects.toThrow();
    expect(fs.readdirSync(dir)).toEqual([id + ".png"]);
    expect((await c.request(rpc + "get", {})).persona.petId).toBe(id);
    expect((await configure({ persona: { name: "Another" } })).persona.petId).toBe(id);
    expect((await configure({ persona: { petId: null } })).persona.petId).toBeUndefined();
    expect(fs.readdirSync(dir)).toEqual([]);
    expect((await fetch(url, auth)).status).toBe(404);
    await expect(configure({ persona: { petId: id } })).rejects.toThrow();
    expect(vendor).not.toHaveBeenCalled();
  });

  it("only sends the explicit generation request, returns a preview and leaves the avatar untouched", async () => {
    const image = portraitPng(pixels).toString("base64");
    const vendor = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: [{ b64_json: image }] }));
    const { c } = await setup(vendor);
    expect(await c.request(rpc + "portrait/generate", request)).toEqual({ image });
    expect(vendor).toHaveBeenCalledOnce();
    const [url, init] = vendor.mock.calls[0];
    expect(url).toBe(settings.baseUrl + "/v1/images/generations");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer " + settings.apiKey);
    expect(JSON.parse(String(init?.body))).toEqual({ model: request.model, prompt: request.prompt, n: 1 });
    expect((await c.request(rpc + "get", {})).persona.petId).toBeUndefined();
  });

  it("cancels exactly the active request, rejects duplicates and does not auto-retry", async () => {
    let signal: AbortSignal | undefined;
    const vendor = vi.fn<typeof fetch>().mockImplementation((_url, init) => new Promise<Response>((_, reject) => {
      signal = init!.signal!;
      signal.addEventListener("abort", () => reject(new Error("cancelled")));
    }));
    const { c } = await setup(vendor);
    const pending = expect(c.request(rpc + "portrait/generate", request)).rejects.toThrow(/cancelled/);
    await vi.waitFor(() => expect(signal).toBeDefined());
    await expect(c.request(rpc + "portrait/generate", { ...request, id: "other" })).rejects.toThrow(/already running/);
    expect(await c.request(rpc + "portrait/cancel", { id: "other" })).toEqual({ cancelled: false });
    expect(signal?.aborted).toBe(false);
    expect(await c.request(rpc + "portrait/cancel", { id: request.id })).toEqual({ cancelled: true });
    await pending;
    expect(signal?.aborted).toBe(true);
    expect(vendor).toHaveBeenCalledOnce();
  });

  it("rejects forged, oversize and non-canonical pixel data", () => {
    for (const patch of [{ width: 513 }, { height: 0 }, { height: 1.5 }, { rgba: "A".repeat(12) }, { rgba: pixels.rgba.replace("/", "_") }]) {
      expect(() => portraitPng({ ...pixels, ...patch })).toThrow(/Invalid portrait/);
    }
  });

  it("won't send to changed, disabled, insecure or Den chat endpoints", async () => {
    const jobs = new PortraitJobs();
    const config = CompanionSchema.parse(settings);
    const vendor = vi.fn<typeof fetch>();
    for (const patch of [{ provider: "den" as const }, { enabled: false }, { apiKey: "" }, { baseUrl: "http://unsafe.test" }, { baseUrl: "https://new.example.test" }]) {
      const r = patch.baseUrl?.startsWith("http:") ? { ...request, expectedBaseUrl: patch.baseUrl } : request;
      await expect(jobs.generate({ ...config, ...patch }, vendor, r, new AbortController().signal)).rejects.toThrow();
    }
    expect(vendor).not.toHaveBeenCalled();
  });

  it("rejects URL-only responses, oversized streams, bad base64 and provider errors without echoing data", async () => {
    const jobs = new PortraitJobs();
    for (const response of [
      Response.json({ data: [{ url: "http://127.0.0.1/private" }] }),
      Response.json({ data: [{ b64_json: "not an image" }] }),
      new Response(new Uint8Array(12 * 1024 * 1024 + 1)),
      new Response(settings.apiKey + " " + request.prompt, { status: 429 }),
    ]) {
      const vendor = vi.fn<typeof fetch>().mockResolvedValue(response);
      const result = jobs.generate(CompanionSchema.parse(settings), vendor, request, new AbortController().signal);
      await expect(result).rejects.toThrow("Image generation failed. Check the image model and base64 output support.");
      expect(vendor).toHaveBeenCalledOnce();
    }
  });
});
