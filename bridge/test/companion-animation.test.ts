import fs from "node:fs";
import path from "node:path";
import { inflateSync } from "node:zlib";
import YAML from "yaml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CompanionSchema, loadConfig } from "../src/config.js";
import { animationPixels } from "../src/companion/animation.js";
import { fitContext } from "../src/companion/context.js";
import { portraitPng, PortraitJobs } from "../src/companion/portraits.js";
import { ArtInbox, creativeTools } from "../src/companion/skills.js";
import { toolRegistry } from "../src/companion/registry.js";
import { promptText, startTestBridge, TestClient, type TestBridge } from "./helpers.js";
import { withoutHints } from "../src/companion/backend.js";

const baseUrl = "https://studio.example.test/tenant/v1";
const apiKey = "saved-private-key";
const studio = {
  apiKey, baseUrl, model: "test-chat", importClaudeMcp: false, enabled: true,
  briefing: { enabled: false }, checkins: { enabled: false },
};
const rpc = "_codeaw/companion/";
const request = {
  approved: true, id: "anim-1", expectedProvider: "custom", expectedBaseUrl: baseUrl,
  action: "spin", model: "image-test", prompt: "Mint robot with yellow scarf",
};

// A single visible pixel per cel is enough for a lossless round-trip fixture.
const cells = [6, 8, 8, 4, 5, 8, 6, 6, 6, 8, 8, 8];
function atlas(version: 1 | 2 | 3, missing = false) {
  const width = 1536, height = 208 * (version === 1 ? 9 : version === 2 ? 11 : 12);
  const pixels = Buffer.alloc(width * height * 4);
  for (let row = 0; row < height / 208; row++) {
    for (let col = 0; col < cells[row]; col++) {
      if (missing && row === 3 && col === 2) continue;
      pixels.set([row, col, 190, 255], 4 * (row * 208 * width + col * 192));
    }
  }
  pixels[4] = 200; // Hidden RGB, not part of any visible frame.
  pixels.set([1, 2, 3, 255], 4 * 7 * 192); // Outside idle's six cels.
  return { width, height, version, approved: true, rgba: pixels.toString("base64") };
}

function preview() {
  const pixels = Buffer.alloc(128 * 64 * 4);
  for (let i = 0; i < 8; i++) {
    pixels.set([15, i * 30, 190, 255], 4 * (32 * Math.floor(i / 4) * 128 + 32 * (i % 4)));
  }
  return portraitPng({ width: 128, height: 64, rgba: pixels.toString("base64") }).toString("base64");
}

let tb: TestBridge | undefined;
let client: TestClient | undefined;
async function setup(fetchImpl: typeof fetch, patch: Record<string, unknown> = {}) {
  tb = await startTestBridge({ fetchImpl, companion: { ...studio, ...patch } });
  fs.writeFileSync(tb.loaded.file, YAML.stringify(tb.loaded.config));
  const c = client = await TestClient.connect(tb.url, tb.tokenFor("paired"));
  const { sessionId } = await c.request(rpc + "home", {});
  await c.request("session/load", { sessionId, cwd: "", mcpServers: [] });
  return { server: tb, c, sessionId };
}
afterEach(async () => {
  client?.close();
  await tb?.stop();
  client = undefined;
  tb = undefined;
});

describe("companion animation editor", () => {
  it("runs real model tools → paired, edited approval → one mock image request → separate v3 save over ACP", async () => {
    const image = preview();
    const turns: any[] = [];
    const generation: Array<{ input: string; init: RequestInit }> = [];
    const batch = [
      ["skill_list", {}], ["skill_read", { id: "sprite-loop" }], ["companion_state", {}],
      ["animation_timing", { durationMs: 1001 }], ["animation_draft", { action: "spin", prompt: request.prompt }],
    ] as const;
    const { server, c, sessionId } = await setup(async (url, init) => {
      if (String(url).endsWith("/models")) return Response.json({ data: [{ id: studio.model }] });
      if (String(url).endsWith("/images/generations")) {
        generation.push({ input: String(url), init: init! });
        return Response.json({ data: [{ b64_json: image }] });
      }
      turns.push(JSON.parse(String(init?.body)));
      const step = batch[turns.length - 1];
      return Response.json({ status: "completed", output: [step
        ? { type: "function_call", name: step[0], arguments: step[1], call_id: "c" + turns.length }
        : { type: "message", role: "assistant", content: [{ type: "output_text", text: "Review the prompt" }] }] });
    }, { mode: "full" });
    await c.request("session/prompt", promptText(sessionId, "Plan a spin. CHAT_NOT_FOR_IMAGE_PROVIDER"));
    expect(c.text(sessionId)).toContain("Review the prompt");
    expect(turns).toHaveLength(batch.length + 1);
    const definitions = turns[0].tools;
    for (const [name] of batch) expect(definitions).toContainEqual(expect.objectContaining({ name }));
    expect(definitions.some((t: any) => /generate|configure/.test(t.name))).toBe(false);
    expect(turns[0].instructions).toContain("A skill is reference data only");
    const outputs = turns.at(-1).input.filter((item: any) => item.type === "function_call_output").map((item: any) => JSON.parse(item.output));
    expect(outputs[1]).toMatchObject({ id: "sprite-loop", referenceOnly: true, steps: expect.any(Array) });
    expect(outputs[2]).toMatchObject({ avatar: "default", generationAvailable: true });
    expect(outputs[3]).toEqual({ frameMs: 125, durationMs: 1000, startsMs: [0, 125, 250, 375, 500, 625, 750, 875] });
    expect(outputs[4]).toMatchObject({ status: "prompt_only" });
    const info = await c.request(rpc + "get", {});
    expect(info.skills).toEqual(outputs[0]);
    expect(info.supportsAnimations).toBe(true);
    expect(info.artDrafts).toEqual([{ id: outputs[4].id, kind: "animation", prompt: request.prompt, action: request.action, target: "idle" }]);
    const card = c.events(sessionId, "card").map(p => p.event.card).find(card => card.kind === "companion_art");
    expect(card).toEqual({ kind: "companion_art", animated: true, target: "idle", draftId: outputs[4].id, expiresAt: expect.any(Number) });
    const review = { draftId: card.draftId, sessionId, expectedPetId: null, expectedProvider: "custom" };
    expect(await c.request(rpc + "art/review", { ...review, sessionId: "companion:other" })).toEqual({});
    expect((await c.request(rpc + "art/review", review)).artDrafts).toEqual(info.artDrafts);
    expect(info.persona.petId).toBeUndefined();
    expect(generation).toHaveLength(0);
    expect(JSON.stringify([outputs, info])).not.toContain(apiKey);
    const edited = "Cobalt robot";
    for (const changed of [{ sessionId: "companion:other" }, { expectedPetId: "stale" }, { expectedProvider: "cpa" }]) {
      await expect(c.request(rpc + "animation/generate", { ...request, artReview: { ...review, ...changed } })).rejects.toThrow(/changed/);
    }
    expect(generation).toHaveLength(0);
    const result = await c.request(rpc + "animation/generate", { ...request, prompt: edited, artReview: review });
    expect(result).toEqual({ action: "spin", columns: 4, rows: 2, image });
    await expect(c.request(rpc + "animation/generate", request)).rejects.toThrow(/already requested/);
    expect(generation).toHaveLength(1);
    const [{ input, init }] = generation;
    expect(input).toBe(baseUrl + "/images/generations");
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer " + apiKey);
    const body = JSON.parse(String(init.body));
    expect(body).toEqual({ n: 1, model: request.model, prompt: expect.stringContaining(edited) });
    expect(body.prompt).toContain("4 equal columns by 2 equal rows");
    expect(body.prompt).toContain("45-degree");
    for (const secret of [apiKey, request.prompt, "CHAT_NOT_FOR_IMAGE_PROVIDER"]) expect(body.prompt).not.toContain(secret);
    expect((await c.request(rpc + "get", {})).persona.petId).toBeUndefined();

    const configure = (settings: unknown) => c.request(rpc + "configure", { settings });
    // This is intentionally the full >19 MiB WS payload from the editor, not a service shortcut.
    await expect(configure({ artReview: review, enabled: false })).rejects.toThrow();
    await expect(configure({ artReview: { ...review, expectedPetId: "stale" }, animation: {} })).rejects.toThrow(/changed/);
    const saved = await configure({ artReview: review, animation: { ...atlas(3), frameMs: 144, playOnIdle: true } });
    expect(saved.artDrafts).toEqual([]);
    expect(await c.request(rpc + "art/review", review)).toEqual({});
    await expect(c.request(rpc + "animation/generate", { ...request, id: "stale", artReview: review })).rejects.toThrow(/expired/);
    expect(generation).toHaveLength(1);
    const id = saved.persona.petId;
    expect(id).toMatch(/^codeaw-animation-[a-f0-9]{64}$/);
    expect(saved.animationFrameMs).toBe(144);
    expect(saved.animationPlayOnIdle).toBe(true);
    const file = fs.readFileSync(server.loaded.file, "utf8");
    expect(file.length).toBeLessThan(12000);
    expect(file).not.toContain(request.prompt);
    expect(loadConfig(server.loaded.file).config.companion).toMatchObject({ animationFrameMs: 144, animationPlayOnIdle: true });
    const url = server.http + "/api/companion/pet/" + id + "/sprite";
    const auth = { headers: { Authorization: "Bearer " + server.tokenFor("paired") } };
    expect((await fetch(url)).status).toBe(401);
    const png = Buffer.from(await (await fetch(url, auth)).arrayBuffer());
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1536, 2496]);
    const pixels = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
    for (const row of [0, 8, 9, 10, 11]) {
      const pos = (1536 * 4 + 1) * row * 208 + 1 + (cells[row] - 1) * 192 * 4;
      expect([...pixels.subarray(pos, pos + 4)]).toEqual([row, cells[row] - 1, 190, 255]);
    }
    expect(pixels.readUInt32BE(5)).toBe(0);
    expect(pixels.readUInt32BE(1 + 4 * 7 * 192)).toBe(0);

    // An old client can rename the companion without clobbering its timing or active atlas.
    expect(await configure({ persona: { name: "新名字", petId: id } })).toMatchObject({ animationFrameMs: 144, animationPlayOnIdle: true });
    await expect(configure({ animationPlayOnIdle: false })).rejects.toThrow(/Unknown/);
    await expect(configure({ persona: { petId: null } })).rejects.toThrow(/Confirm replacement/);
    await expect(configure({ persona: null })).rejects.toThrow(/Confirm replacement/);
    await expect(configure({ persona: { petId: null }, replaceAnimationId: id + "stale" })).rejects.toThrow(/Confirm replacement/);
    await expect(configure({ persona: { name: "" }, replaceAnimationId: id, animation: atlas(1) })).rejects.toThrow(/name/);
    const dir = path.join(server.loaded.dataDir, "companion", "portraits");
    expect(fs.readdirSync(dir)).toEqual([id + ".png"]);
    expect((await c.request(rpc + "get", {})).persona.petId).toBe(id);
    const portrait = await configure({ replaceAnimationId: id, portrait: { width: 1, height: 1, rgba: "AgME/w==" } });
    expect(portrait.persona.petId).toMatch(/^codeaw-portrait-/);
    expect(portrait.animationFrameMs).toBeUndefined();
    expect(portrait.animationPlayOnIdle).toBeUndefined();
    expect(loadConfig(server.loaded.file).config.companion?.animationPlayOnIdle).toBeUndefined();
    expect((await fetch(url, auth)).status).toBe(404);
    await expect(configure({ persona: { petId: id } })).rejects.toThrow();
    expect(generation).toHaveLength(1);
  });

  it("accepts v1 and v2 unchanged, requires explicit approval, layout, timing, complete cells and canonical straight RGBA", () => {
    const sheet = atlas(2);
    expect(animationPixels(sheet).playback).toBeNull();
    expect(animationPixels(atlas(1)).height).toBe(1872);
    expect(animationPixels(atlas(3)).playback).toEqual({ frameMs: 125, playOnIdle: false });
    expect(() => animationPixels(atlas(2, true))).toThrow(/empty frame/);
    for (const patch of [{ approved: false }, { approved: "true" }, { height: 2496 }, { version: 4 }, { width: 1 }, { frameMs: 100 }, { playOnIdle: true }, { version: 3, playOnIdle: 1 },
      { version: 3, frameMs: 79 }, { version: 3, frameMs: 301 }, { rgba: sheet.rgba.slice(1) }, { rgba: "_" + sheet.rgba.slice(1) },
      { file: "not-an-image" }]) {
      expect(() => animationPixels({ ...sheet, ...patch })).toThrow();
    }
  });

  it("rejects unapproved, changed, paused, oversized and mixed requests before contacting the provider", async () => {
    const jobs = new PortraitJobs(), config = CompanionSchema.parse(studio), provider = vi.fn<typeof fetch>();
    const send = (patch: object = {}, settings: object = {}) =>
      jobs.generateAnimation({ ...config, ...settings }, provider, { ...request, ...patch }, new AbortController().signal);
    for (const patch of [{ approved: undefined }, { approved: 1 }, { action: "other" }, { prompt: "a".repeat(1501) }, { prompt: "   " },
      { expectedProvider: "cpa" }, { expectedBaseUrl: baseUrl + "/other" }, { reference: "secret" }, { n: 8 }, { apiKey: "override" }, { prompt: apiKey }, { model: apiKey }]) {
      await expect(send(patch)).rejects.toThrow();
    }
    for (const settings of [{ paused: true }, { provider: "den" }, { enabled: false }, { apiKey: "" }, { apiKey: "codeaw_pairing" }, { apiKey: "tako_den" }]) {
      await expect(send({}, settings)).rejects.toThrow();
    }
    await expect(send({ expectedBaseUrl: "http://invalid.test" }, { baseUrl: "http://invalid.test" })).rejects.toThrow();
    expect(provider).not.toHaveBeenCalled();
  });

  it("shares cancellation with portraits, rejects duplicate calls, and does not retry malformed or URL-only responses", async () => {
    const provider = vi.fn<typeof fetch>().mockImplementationOnce(async (_url, init) => new Promise<Response>((_, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new Error(apiKey)));
    }));
    const { c } = await setup(async (url, init) => String(url).endsWith("/models")
      ? Response.json({ data: [] }) : provider(url, init));
    const pending = expect(c.request(rpc + "animation/generate", request)).rejects.toThrow(/cancelled/);
    await vi.waitFor(() => expect(provider).toHaveBeenCalledOnce());
    await expect(c.request(rpc + "portrait/generate", request)).rejects.toThrow(/already running/);
    expect(await c.request(rpc + "portrait/cancel", { id: "other" })).toEqual({ cancelled: false });
    expect(await c.request(rpc + "portrait/cancel", { id: request.id })).toEqual({ cancelled: true });
    await pending;
    const wrongSize = portraitPng({ width: 1, height: 1, rgba: "AgME/w==" });
    const cases = [{ url: "https://not-fetched.test" }, { b64_json: Buffer.from(apiKey).toString("base64") }, { b64_json: wrongSize.toString("base64") }];
    for (const [index, row] of cases.entries()) {
      provider.mockResolvedValueOnce(Response.json({ data: [row] }));
      await expect(c.request(rpc + "animation/generate", { ...request, id: "bad" + index })).rejects.toThrow(/Image generation failed/);
    }
    expect(provider).toHaveBeenCalledTimes(cases.length + 1);
  });
});

describe("instruction-only companion skills", () => {
  it("limits animation_state to the current run's foreground viewers without replay or spend", async () => {
    const modes = [{ mode: "completed" }, { mode: "coding", approved: true }, { mode: "coding" }, { mode: "auto" }];
    const calls: any[] = [];
    const { server, c, sessionId } = await setup(async (url, init) => {
      if (String(url).endsWith("/models")) return Response.json({ data: [] });
      if (String(url).includes("/images/")) throw new Error("Unexpected image generation");
      const input = JSON.parse(String(init?.body));
      const args = modes[calls.length];
      calls.push(input);
      return Response.json({ status: "completed", output: [args
        ? { type: "function_call", name: "animation_state", call_id: "m" + calls.length, arguments: args }
        : { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] }] });
    }, { mode: "ask" });
    const other = await TestClient.connect(server.url, server.tokenFor("paused-tablet"));
    const poses = (viewer: TestClient) => viewer.received.filter(r => r.method === rpc + "pose").map(r => r.params);
    try {
      await other.request("session/load", { sessionId, cwd: "", mcpServers: [] });
      await other.notify("_codeaw/client/state", { foreground: false, activeSessionId: sessionId });
      await other.request(rpc + "get", {}); // Flush notification on the second socket.
      await c.notify("_codeaw/client/state", { foreground: true, activeSessionId: sessionId });
      await c.request("session/prompt", promptText(sessionId, "Code then release your pose"));
      expect(calls).toHaveLength(modes.length + 1);
      const outputs = calls.at(-1).input.filter((i: any) => i.type === "function_call_output").map((i: any) => i.output);
      expect(outputs.slice(0, 2).every((s: string) => s.startsWith("Error:"))).toBe(true);
      expect(JSON.parse(outputs[2])).toEqual({ mode: "coding", status: "sent_to_chat" });
      const runId = c.events(sessionId, "state").find(p => p.event.state === "running")?.event.runId;
      expect(runId).toEqual(expect.any(String));
      expect(poses(c)).toEqual([{ sessionId, runId, mode: "coding" }, { sessionId, runId, mode: "auto" }]);
      expect(poses(other)).toEqual([]);
      expect(c.permissionSignals).toHaveLength(0);
      await c.request("session/load", { sessionId, cwd: "", mcpServers: [] });
      expect(poses(c)).toHaveLength(2);
    } finally { other.close(); }
  });

  it("sends ephemeral in-chat playback without spending, prompting or replaying it after reattach", async () => {
    const actions = ["waving", "spin", "jumping", "coding"];
    const inputs = [
      { actions: [] }, { actions: ["url"] }, { actions: Array(5).fill("spin") },
      { actions, approved: true }, { actions },
    ];
    const turns: any[] = [];
    const { c, sessionId } = await setup(async (url, init) => {
      if (String(url).endsWith("/models")) return Response.json({ data: [] });
      if (String(url).includes("/images/")) throw new Error("Unexpected provider request");
      turns.push(JSON.parse(String(init!.body)));
      const args = inputs[turns.length - 1];
      return Response.json({ status: "completed", output: [args
        ? { type: "function_call", name: "animation_play", call_id: "p" + turns.length, arguments: args }
        : { type: "message", role: "assistant", content: [{ type: "output_text", text: "Playing" }] }] });
    }, { mode: "ask" });
    await c.request("session/prompt", promptText(sessionId, "Wave, spin and jump!"));
    expect(turns).toHaveLength(inputs.length + 1);
    const outputs = turns.at(-1).input.filter((i: any) => i.type === "function_call_output").map((i: any) => i.output);
    expect(outputs.slice(0, 4).every((v: string) => v.startsWith("Error:"))).toBe(true);
    expect(JSON.parse(outputs.at(-1))).toEqual({ status: "sent_to_chat", actions });
    const cues = () => c.received.filter(r => r.method === rpc + "play").map(r => r.params);
    expect(cues()).toEqual([{ sessionId, actions }]);
    expect(c.permissionSignals).toHaveLength(0);
    expect((await c.request(rpc + "get", {})).artDrafts).toEqual([]);
    await c.request("session/load", { sessionId, cwd: "", mcpServers: [] });
    expect(cues()).toHaveLength(1);
  });
  it("works in Chat Completions, rejects unauthorized arguments and never exposes Den credentials to image APIs", async () => {
    const turns: any[] = [];
    const actions = [
      ["skill_read", { id: "../../other" }], ["skill_read", { id: "sprite-loop", command: "other" }],
      ["animation_draft", { action: "spin", prompt: "robot", approved: true }], ["drawing_draft", { prompt: "https://private.test" }],
      ["companion_state", {}], ["drawing_draft", { prompt: "Tiny red car" }], ["animation_state", { mode: "testing" }],
    ] as const;
    const { c, sessionId } = await setup(async (url, init) => {
      if (String(url).endsWith("/models")) return Response.json({ data: [] });
      if (!String(url).endsWith("/chat/completions")) throw new Error("Unexpected request");
      turns.push(JSON.parse(String(init?.body)));
      const step = actions[turns.length - 1];
      return Response.json({ choices: [step ? { finish_reason: "tool_calls", message: {
        tool_calls: [{ id: "c" + turns.length, type: "function", function: { name: step[0], arguments: JSON.stringify(step[1]) } }],
      } } : { message: { content: "Prompt drafted" }, finish_reason: "stop" }] });
    }, { provider: "den", protocol: "chat" });
    await c.request("session/prompt", promptText(sessionId, "Draw a car"));
    const messages = turns.at(-1).messages.filter((m: any) => m.role === "tool");
    expect(messages.slice(0, 4).every((m: any) => m.content.startsWith("Error:"))).toBe(true);
    expect(JSON.parse(messages[4].content)).toMatchObject({
      generationAvailable: false, poses: expect.arrayContaining(["thinking", "working", "coding"]),
    });
    expect(JSON.parse(messages[6].content)).toEqual({ mode: "testing", status: "no_viewer" });
    expect(JSON.parse(messages[5].content)).toMatchObject({ status: "prompt_only" });
    expect((await c.request(rpc + "get", {})).artDrafts).toEqual([{ id: expect.any(String), kind: "portrait", prompt: "Tiny red car" }]);
    await expect(c.request(rpc + "animation/generate", request)).rejects.toThrow();
    expect(JSON.stringify(turns)).not.toContain(apiKey);
  });

  it("keeps drafts short-lived, limited, private to the editor and absent from scheduled discovery/dispatch", () => {
    const inbox = new ArtInbox();
    for (let i = 0; i < 5; i++) inbox.propose({ kind: "animation", action: "custom", prompt: "Robot " + i });
    expect(inbox.list().map(d => d.prompt)).toEqual(["Robot 4", "Robot 3", "Robot 2", "Robot 1"]);
    expect(() => inbox.propose({ kind: "portrait", prompt: apiKey }, apiKey)).toThrow();
    expect(inbox.list(Date.now() + 31 * 60_000)).toEqual([]);
    const hidden = toolRegistry(creativeTools, [], "test-model", true);
    expect(hidden.entries.size).toBe(0);
    expect(hidden.list).toEqual([]);
  });
});

describe("creative tools on small context windows", () => {
  it("drops hints on arguments, not the arguments", () => {
    expect(withoutHints({ type: "object", required: ["description"], properties: {
      description: { type: "string", maxLength: 9, description: "hint" }, list: { type: "array", items: { type: "object", description: "hint", properties: {} } },
    } })).toEqual({ type: "object", required: ["description"], properties: {
      description: { type: "string", maxLength: 9 }, list: { type: "array", items: { type: "object", properties: {} } },
    } });
  });
  it("can still run a recipe and make a proposal in the minimum-size home chat", async () => {
    const turns: any[] = [];
    const { c, sessionId } = await setup(async (url, init) => {
      if (String(url).endsWith("/models")) return Response.json({ data: [] });
      turns.push(JSON.parse(String(init?.body)));
      const output = [
        { type: "function_call", call_id: "read", name: "skill_read", arguments: { id: "sprite-loop" } },
        { type: "function_call", call_id: "draft", name: "animation_draft", arguments: { action: "working", prompt: "A small red robot" } },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Ready to review" }] },
      ];
      return Response.json({ status: "completed", output: [output[turns.length - 1]] });
    }, { contextWindowTokens: 16384 });
    await c.request("session/prompt", promptText(sessionId, "做一個工作動畫"));
    expect(c.text(sessionId)).toContain("Ready to review");
    expect(turns).toHaveLength(3);
    expect(turns.every(turn => turn.max_output_tokens >= 1024 && turn.max_output_tokens <= 4096)).toBe(true);
    expect(turns[2].input.map((item: any) => item.type)).toEqual([
      "message", "function_call", "function_call_output", "function_call", "function_call_output",
    ]);
    expect((await c.request(rpc + "get", {})).artDrafts[0]).toMatchObject({ kind: "animation", action: "working" });
  });

  it("never trims an in-flight batch, recovers extra history or relaxes the calibrated budget", () => {
    const items = [
      { type: "message", role: "user", content: "last turn" },
      { type: "message", role: "user", content: "new turn" },
      { type: "function_call", call_id: "s", name: "skill_list", arguments: "{}" },
      { type: "function_call_output", call_id: "s", output: "okay" },
    ] as const;
    const instructions = "x".repeat(24000);
    const fit = fitContext([...items], instructions, [], 16384, 1.1);
    expect(fit.input).toEqual(items.slice(1));
    expect(fit.reserve).toBeGreaterThanOrEqual(1024);
    expect(fit.reserve + Math.ceil(fit.estimated * 1.1) + 512).toBe(16384);
    expect(() => fitContext([...items], instructions, [], 16384, 1.4)).toThrow(/budget/);
    expect(fitContext([...items], "", [], 16384).reserve).toBe(4096);
    expect(fitContext([...items], instructions, [], 65536).reserve).toBe(8192);
    expect(() => fitContext([...items], "x".repeat(50000), [], 32768)).toThrow(/budget/);
  });
});
