import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import YAML from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { imageChoices } from "../src/companion/image-tool.js";
import { portraitPng } from "../src/companion/portraits.js";
import { promptText, rawLog, startTestBridge, TestClient, type TestBridge } from "./helpers.js";

const apiKey = "test-image-private";
const baseUrl = "https://studio.example.test/api/v1";
const rpc = "_codeaw/companion/";
const preferred = "route/gpt-image-2.6";
const png = (v: number) => portraitPng({ width: 16, height: 16, rgba: Buffer.alloc(1024, v).toString("base64") });
const photo = (v: number) => ({ type: "image", mimeType: "image/png", data: png(v).toString("base64") });
const reply = () => Response.json({ data: [{ b64_json: png(27).toString("base64") }] });
const answer = (id: string) => ({ outcome: { outcome: "selected", optionId: id } });
const call = (args: any, id = "img-call") => ({ type: "function_call", name: "image_create", arguments: args, call_id: id });
const done = (output: any[] = []) => Response.json({ status: "completed", output: output.length ? output :
  [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] }] });

let tb: TestBridge | undefined;
let client: TestClient | undefined;
async function setup(options: {
  config?: Record<string, unknown>; models?: string[]; chat?: (req: any, index: number) => Response;
  image?: (url: string, init: RequestInit) => Response;
} = {}) {
  const images: { url: string; init: RequestInit }[] = [], chats: any[] = [], permissions: any[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/models")) return Response.json({ data: options.models ?? ["chat", "gpt-image-1", preferred] });
    if (String(url).includes("/images/")) {
      images.push({ url: String(url), init: init! });
      return options.image?.(String(url), init!) ?? reply();
    }
    chats.push(JSON.parse(String(init?.body)));
    return options.chat?.(chats.at(-1), chats.length) ?? done();
  };
  tb = await startTestBridge({ fetchImpl, companion: { apiKey, baseUrl, model: "chat", mode: "full", importClaudeMcp: false,
    enabled: true, briefing: { enabled: false }, checkins: { enabled: false }, ...options.config } });
  fs.writeFileSync(tb.loaded.file, YAML.stringify(tb.loaded.config));
  const token = tb.tokenFor("paired");
  const c = client = await TestClient.connect(tb.url, token);
  const { sessionId } = await c.request(rpc + "home", {});
  await c.request("session/load", { sessionId, cwd: "", mcpServers: [] });
  c.permissionAnswer = p => { permissions.push(p); return answer("allow_once"); };
  const prompt = (text: string, extra: any[] = [], meta: Record<string, unknown> = {}) =>
    c.request("session/prompt", { ...promptText(sessionId, text, meta), prompt: [{ type: "text", text }, ...extra] });
  const cards = () => c.events(sessionId, "card").map(p => p.event.card).filter(p => p.kind === "files");
  return { c, sessionId, prompt, cards, token, images, chats, permissions, server: tb };
}
afterEach(async () => {
  client?.close();
  await tb?.stop();
  client = undefined;
  tb = undefined;
});

describe("Companion image tool", () => {
  it("ranks published exact route IDs, prefers 2.6, and preserves an explicit saved override", async () => {
    expect(imageChoices(["flux", "text", "gpt-image-1-mini", "gpt-image-2", preferred, "gpt-image-1.5"]))
      .toEqual([preferred, "gpt-image-2", "gpt-image-1.5", "gpt-image-1-mini", "flux"]);
    const { c, prompt, images, chats, permissions } = await setup({ models: ["text", "gpt-image-2", "gpt-image-1.5"] });
    const models = await c.request(rpc + "models", { baseUrl, provider: "custom" });
    expect(models.imageModels[0]).toBe("gpt-image-2");
    await prompt("/image garden");
    await expect(c.request(rpc + "configure", { settings: { imageModel: apiKey } })).rejects.toThrow("金鑰");
    const info = await c.request(rpc + "configure", { settings: { imageModel: "tenant/studio-v4" } });
    expect(info).toMatchObject({ supportsImageTool: true, imageModel: "tenant/studio-v4" });
    await prompt("/畫圖 一朵花");
    expect(images.map(x => JSON.parse(String(x.init.body)))).toEqual([
      { model: "gpt-image-2", prompt: "garden", n: 1 }, { model: "tenant/studio-v4", prompt: "一朵花", n: 1 },
    ]);
    expect(images.every(x => x.url === baseUrl + "/images/generations")).toBe(true);
    expect(permissions).toHaveLength(0);
    expect(chats).toHaveLength(0);
  });

  it("serves a paired /image with photos without vision, edits once, and returns a downloadable file rather than an avatar", async () => {
    const { c, sessionId, prompt, token, images, cards, chats, permissions, server } = await setup({
      config: { protocol: "chat" },
      chat: () => Response.json({ choices: [{ message: { content: "Hello" }, finish_reason: "stop" }] }),
    });
    const meta = { clientPromptId: randomUUID() };
    await prompt("/image white background", [photo(1), photo(2)], meta);
    await prompt("/image white background", [photo(1), photo(2)], meta);
    expect(images).toHaveLength(1);
    expect(chats).toHaveLength(0);
    expect(permissions).toHaveLength(0);
    const { url, init } = images[0];
    expect(url).toBe(baseUrl + "/images/edits");
    expect(init.redirect).toBe("error");
    const body = init.body as FormData;
    expect([...body.keys()]).toEqual(["model", "prompt", "n", "image[]", "image[]"]);
    expect(body.get("model")).toBe(preferred);
    expect(body.get("prompt")).toBe("white background");
    expect(body.get("n")).toBe("1");
    for (const [i, file] of body.getAll("image[]").entries()) {
      expect((file as File).type).toBe("image/png");
      expect(Buffer.from(await (file as File).arrayBuffer())).toEqual(png(i + 1));
    }
    expect(cards()).toHaveLength(1);
    const file = cards()[0].files[0];
    expect(path.relative(server.loaded.dataDir, file.path).split(path.sep)[0]).toBe("uploads");
    expect(fs.readFileSync(file.path)).toEqual(png(27));
    const result = await fetch(server.http + "/api/fs/raw?path=" + encodeURIComponent(file.path), { headers: { Authorization: "Bearer " + token } });
    expect(result.status).toBe(200);
    expect(Buffer.from(await result.arrayBuffer())).toEqual(png(27));
    expect((await c.request(rpc + "get", {})).persona.petId).toBeUndefined();
    expect(JSON.stringify(rawLog(server, sessionId))).not.toContain(apiKey);
    expect(c.text(sessionId)).toContain("30 天");
    expect(rawLog(server, sessionId).some(p => p.params.update?.availableCommands?.some((cmd: any) => cmd.name === "image"))).toBe(true);
    await prompt("hello");
    expect(JSON.stringify(chats[0].input ?? chats[0].messages)).not.toContain("white background");
    expect(JSON.stringify(chats[0])).not.toContain(photo(1).data);
  });

  it("gives the vision model this turn's handles, asks once even in full mode, and sends only the selected reference to /edits", async () => {
    let ref = "";
    const { prompt, permissions, images, cards, chats } = await setup({
      chat: (req, step) => {
        if (step === 1) {
          ref = JSON.stringify(req.input).match(/attachment:\/\/[a-f0-9]{16}\/2/)![0];
          return done([call({ prompt: "red scarf", references: [ref] }), call({ prompt: "second" }, "another")]);
        }
        if (step === 3) return done([call({ prompt: "old", references: [ref] }, "old")]);
        return done();
      },
    });
    await prompt("Change the second photo. PRIVATE_HISTORY", [photo(3), photo(4)]);
    await prompt("again");
    expect(chats[0].tools).toContainEqual(expect.objectContaining({ name: "image_create" }));
    expect(JSON.stringify(chats[0])).toContain("input_image");
    expect(permissions).toHaveLength(1);
    expect(permissions[0].options.map((o: any) => o.optionId)).toEqual(["allow_once", "reject_once"]);
    expect(permissions[0].toolCall.title).toContain("studio.example.test");
    expect(permissions[0].toolCall.title).toContain("#2");
    expect(permissions[0].toolCall.rawInput).toEqual({ prompt: "red scarf", references: [ref] });
    expect(images).toHaveLength(1);
    const form = images[0].init.body as FormData;
    expect(Buffer.from(await (form.get("image") as File).arrayBuffer())).toEqual(png(4));
    expect(form.get("prompt")).toEqual("red scarf");
    expect(cards()).toHaveLength(1);
    expect(JSON.stringify(chats)).not.toContain(png(27).toString("base64"));
  });

  it("never pays on rejection and does not trust an allow flag from the model or a forged background command", async () => {
    const { prompt, c, sessionId, server, images, cards } = await setup({ chat: (_, step) => {
      if (step === 1) return done([call({ prompt: "garden", approved: true })]);
      if (step === 3) return done([call({ prompt: "garden" }, "second")]);
      return done();
    } });
    let asked = 0;
    c.permissionAnswer = () => { asked++; return answer("reject_once"); };
    await prompt("draw");
    await prompt("draw again");
    expect(asked).toBe(1);
    const task = await server.bridge.manager.startBridgeTurn(sessionId, "/image surprise", { pairedPrompt: true }, { queueIfBusy: false });
    await task.done;
    expect(task.outcome).toBe("started");
    expect(images).toHaveLength(0);
    expect(cards()).toHaveLength(0);
  });

  it("does not fall back to unreferenced generation on unsafe or missing attachments, or guess a model", async () => {
    const { prompt, images, chats, c, sessionId } = await setup({ models: ["chat", "image-embedding"] });
    await prompt("/image garden");
    await prompt("/image invalid", [{ ...photo(1), mimeType: "image/jpeg" }]);
    await prompt("/image too many", Array.from({ length: 5 }, () => photo(2)));
    await prompt("/image local", [{ type: "resource_link", name: "file", uri: "file:///tmp/sample.png" }]);
    await prompt("/image do not forward " + apiKey);
    expect(images).toHaveLength(0);
    expect(chats).toHaveLength(0);
    expect(c.text(sessionId)).toContain("找不到");
    expect(c.text(sessionId)).not.toContain(apiKey);
  });

  it("does not re-route a pending approval after provider or image model settings change", async () => {
    const { c, prompt, images, permissions } = await setup({ chat: (_, step) => step === 1 ? done([call({ prompt: "flower" })]) : done() });
    c.permissionAnswer = async p => {
      permissions.push(p);
      await c.request(rpc + "configure", { settings: { imageModel: "changed" } });
      return answer("allow_once");
    };
    await prompt("draw");
    expect(permissions).toHaveLength(1);
    expect(images).toHaveLength(0);
  });

  it("checks a scoped grant first, shows the selected workspace path and sends only approved bytes", async () => {
    const ref = "workspace:assets/reference.png";
    const { c, sessionId, server, prompt, images, permissions, chats } = await setup({
      chat: (_, step) => step % 2 ? done([call({ prompt: "draw a blue scarf", references: [ref] }, "call-" + step)]) : done(),
    });
    const cwd = server.bridge.manager.mcpSession(sessionId)!.cwd;
    fs.mkdirSync(path.join(cwd, "assets"));
    fs.writeFileSync(path.join(cwd, "assets/reference.png"), png(52));
    await prompt("draw using the reference");
    expect(images).toHaveLength(0);
    expect(permissions).toHaveLength(0);
    await prompt("/image-sources allow workspace:assets");
    expect(c.text(sessionId)).toContain("已授權");
    await prompt("now use the reference");
    expect(permissions).toHaveLength(1);
    expect(permissions[0].toolCall.title).toContain(ref);
    expect(permissions[0].toolCall.title).toContain("studio.example.test");
    expect(images).toHaveLength(1);
    const body = images[0].init.body as FormData;
    const file = body.get("image") as File;
    expect(file.name).toBe("reference-1.png");
    expect(Buffer.from(await file.arrayBuffer())).toEqual(png(52));
    expect(body.get("prompt")).toBe("draw a blue scarf");
    await prompt("/image-sources clear");
    await prompt("one more");
    expect(images).toHaveLength(1);
    expect(permissions).toHaveLength(1);
    expect(chats).toHaveLength(6);
  });

  it("never connects to a public source before approval or after a web opt-out", async () => {
    const ref = "https://static.example.org/cat.png";
    const { c, prompt, images } = await setup({
      chat: (_, step) => step % 2 ? done([call({ prompt: "red scarf", references: [ref] }, "web-" + step)]) : done(),
    });
    const titles: string[] = [];
    c.permissionAnswer = p => { titles.push(p.toolCall.title); return answer("reject_once"); };
    await prompt("draw");
    expect(titles[0]).toContain(ref);
    await prompt("/image-sources remove web");
    await prompt("draw");
    expect(titles).toHaveLength(1);
    expect(images).toHaveLength(0);
  });

  it("reports a disabled edit endpoint without leaking errors, requesting a generation or retrying", async () => {
    const { c, sessionId, prompt, images, cards } = await setup({ image: () =>
      new Response(apiKey + " secret server details", { status: 404 }) });
    await prompt("/image red scarf", [photo(1)]);
    expect(images).toHaveLength(1);
    expect(images[0].url).toBe(baseUrl + "/images/edits");
    expect(c.text(sessionId)).toContain("IMAGE_HTTP_404");
    expect(c.text(sessionId)).not.toContain(apiKey);
    expect(cards()).toHaveLength(0);
  });

  it("does not offer a chargeable command or expose the tool for Den", async () => {
    const { prompt, images, chats, c, sessionId } = await setup({ config: { provider: "den" } });
    await prompt("/image lighthouse");
    expect(c.text(sessionId)).toContain("Images API");
    await prompt("draw a lighthouse");
    expect(chats[0].tools.some((t: any) => t.name === "image_create")).toBe(false);
    expect(images).toHaveLength(0);
  });

  it("never follows a returned image URL and refuses invalid image payloads", async () => {
    let index = 0;
    const { c, sessionId, prompt, images, cards } = await setup({ image: () => Response.json({ data: [
      index++ === 0 ? { url: "https://private.example.test/image.png?secret" } : { b64_json: Buffer.from("fake image").toString("base64") },
    ] }) });
    await prompt("/image red scarf");
    await prompt("/image green scarf");
    expect(images).toHaveLength(2);
    expect(c.text(sessionId)).toContain("IMAGE_URL");
    expect(c.text(sessionId)).toContain("IMAGE_FORMAT");
    expect(c.text(sessionId)).not.toContain("private.example.test");
    expect(cards()).toHaveLength(0);
  });
});
