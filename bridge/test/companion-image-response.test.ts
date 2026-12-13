import { describe, expect, it, vi } from "vitest";
import { CompanionSchema } from "../src/config.js";
import { PortraitJobs, portraitPng } from "../src/companion/portraits.js";

const config = CompanionSchema.parse({
  provider: "cpa", enabled: true, apiKey: "fake-cpa-secret", baseUrl: "https://mock.example.test/v1",
});
const params = {
  approved: true, id: "first", model: "gpt-image-2.6", prompt: "貓咪轉一圈", action: "spin",
  expectedProvider: "cpa", expectedBaseUrl: config.baseUrl,
};
const image = portraitPng({ width: 193, height: 105, rgba: Buffer.alloc(193 * 105 * 4, 255).toString("base64") });
const b64 = image.toString("base64");
const uri = "data:image/png;base64," + b64;
const sample = (response: Response) => {
  const vendor = vi.fn<typeof fetch>().mockResolvedValue(response);
  const jobs = new PortraitJobs();
  const generate = () => jobs.generateAnimation(config, vendor, params, new AbortController().signal);
  return { vendor, generate };
};

describe("CPA image generation compatibility", () => {
  it("normalizes inline images, odd dimensions, folded/unpadded base64 and terminal events on a single request", async () => {
    const unpadded = image.toString("base64url");
    for (const response of [
      Response.json({ data: [{ b64_json: b64 }] }),
      Response.json({ data: [{ url: uri }] }),
      Response.json({ data: [{ b64_json: uri }] }),
      Response.json({ data: [{ b64_json: unpadded.slice(0, 20) + "\r\n" + unpadded.slice(20) }] }),
      Response.json({ output: [{ type: "reasoning" }, { type: "image_generation_call", status: "completed", result: b64 }] }),
      new Response(image, { headers: { "Content-Type": "image/png" } }),
      new Response("event: image_generation.partial_image\ndata: {\"type\":\"image_generation.partial_image\",\"b64_json\":\"bad\"}\n\n" +
        "event: image_generation.completed\r\ndata: " + JSON.stringify({ type: "image_generation.completed", b64_json: b64 }) + "\r\n\r\n"),
    ]) {
      const { vendor, generate } = sample(response);
      await expect(generate()).resolves.toMatchObject({ image: b64, action: "spin", columns: 4, rows: 2 });
      expect(vendor).toHaveBeenCalledExactlyOnceWith(config.baseUrl + "/images/generations",
        expect.objectContaining({ method: "POST", redirect: "error" }));
      expect(JSON.parse(String(vendor.mock.calls[0][1]?.body))).toMatchObject({
        n: 1, model: params.model, prompt: expect.stringContaining(params.prompt),
      });
    }
  });

  it("allows generated grids over 8 MiB while bounding both the envelope and decoded bytes", async () => {
    const large = Buffer.concat([image, Buffer.alloc(8 * 1024 * 1024)]).toString("base64");
    await expect(sample(Response.json({ data: [{ b64_json: large }] })).generate()).resolves.toMatchObject({ image: large });
    await expect(sample(new Response(new Uint8Array(24 * 1024 * 1024 + 1))).generate()).rejects.toThrow("[IMAGE_LIMIT]");
    await expect(sample(new Response(new Uint8Array(16 * 1024 * 1024 + 1),
      { headers: { "content-type": "image/png" } })).generate()).rejects.toThrow("[IMAGE_LIMIT]");
  });

  it("distinguishes failures without echoing the vendor, following a URL, accepting a partial image or repeating a billed job", async () => {
    const invalidSize = portraitPng({ width: 1, height: 1, rgba: "AAAA/w==" }).toString("base64");
    for (const [response, code] of [
      [Response.json({ data: [{ url: "https://example.org/?s=" + config.apiKey }] }), "URL"],
      [Response.json({ data: [{ url: "data:image/svg+xml;base64," + b64 }] }), "FORMAT"],
      [Response.json({ data: [{ b64_json: b64 + "!" }] }), "BASE64"],
      [Response.json({ data: [{ b64_json: invalidSize }] }), "DIMENSIONS"],
      [Response.json({ data: [{ b64_json: Buffer.from("not an image").toString("base64") }] }), "FORMAT"],
      [Response.json({ error: { message: config.apiKey } }), "PROVIDER"],
      [new Response(config.apiKey, { status: 429 }), "HTTP_429"],
      [new Response("data: " + JSON.stringify({ type: "image_generation.partial_image", b64_json: b64 })), "ENVELOPE"],
      [new Response(config.apiKey), "ENVELOPE"],
      [new Response(null), "EMPTY"],
    ] as const) {
      const { vendor, generate } = sample(response);
      await expect(generate()).rejects.toEqual(new Error("Image generation failed [IMAGE_" + code + "]"));
      await expect(generate()).rejects.toThrow(/already requested/);
      expect(vendor).toHaveBeenCalledOnce();
    }
  });

  it("allows slow generation but explicitly reports a deadline and does not silently reissue it", async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    try {
      const vendor = vi.fn<typeof fetch>().mockImplementation(async () => {
        deadline.abort();
        throw new Error(config.apiKey);
      });
      const pending = new PortraitJobs().generateAnimation(config, vendor, params, new AbortController().signal);
      await expect(pending).rejects.toThrow("[IMAGE_TIMEOUT]");
      expect(timeout).toHaveBeenCalledWith(300_000);
      expect(vendor).toHaveBeenCalledOnce();
    } finally {
      timeout.mockRestore();
    }
  });
});
