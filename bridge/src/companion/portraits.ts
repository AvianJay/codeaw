import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import type { CompanionConfig } from "../config.js";
import { apiBase } from "./llm.js";
import { animationPixels, animationRequest, checkFrameImage, framePrompt, type AnimationAction, type AnimationPlayback } from "./animation.js";

// Reserved IDs are content-addressed so a client never mistakes a cached old portrait for its replacement.
const PORTRAIT_ID = /^codeaw-portrait-[0-9a-f]{64}$/;
const ANIMATION_ID = /^codeaw-animation-[0-9a-f]{64}$/;
const MAX_EDGE = 512;
const MAX_GENERATED_BYTES = 8 * 1024 * 1024;
const MAX_JSON_BYTES = 12 * 1024 * 1024;

function chunk(type: string, payload: Buffer): Buffer {
  const bytes = Buffer.alloc(payload.length + 12);
  bytes.writeUInt32BE(payload.length);
  bytes.write(type, 4, 4, "ascii");
  payload.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

/** Accept only small raw RGBA frames. Never persist original file metadata, animation or arbitrary uploads. */
export function portraitPng(input: unknown): Buffer {
  const { width, height, rgba } = (input ?? {}) as Record<string, unknown>;
  if (typeof width !== "number" || typeof height !== "number" ||
      !Number.isInteger(width) || !Number.isInteger(height) ||
      width < 1 || height < 1 || width > MAX_EDGE || height > MAX_EDGE ||
      typeof rgba !== "string" || rgba.length !== 4 * Math.ceil(width * height * 4 / 3)) {
    throw new Error("Invalid portrait dimensions or pixels");
  }
  const pixels = Buffer.from(rgba, "base64");
  if (pixels.length !== width * height * 4 || pixels.toString("base64") !== rgba) {
    throw new Error("Invalid portrait pixels");
  }
  return pngFromRgba(width, height, pixels);
}

function pngFromRgba(width: number, height: number, pixels: Buffer): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // 8-bit truecolour with alpha, non-interlaced
  header[9] = 6;
  const stride = width * 4;
  const scanlines = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    // Each row starts with filter byte 0.
    pixels.copy(scanlines, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("IDAT", deflateSync(scanlines, { level: 3 })), chunk("IEND", Buffer.alloc(0)),
  ]);
}

export function isAnimation(id: unknown): id is `codeaw-animation-${string}` {
  return typeof id === "string" && ANIMATION_ID.test(id);
}

export function isPortrait(id: unknown): id is `codeaw-portrait-${string}` {
  return typeof id === "string" && PORTRAIT_ID.test(id);
}

export function portraitFile(root: string, id: string): string | undefined {
  if (!isPortrait(id) && !isAnimation(id)) return;
  const dir = path.join(root, "portraits");
  const file = path.join(dir, id + ".png");
  try {
    if (fs.lstatSync(dir).isDirectory() && fs.lstatSync(file).isFile()) return file;
  } catch { /* no saved image */ }
}

/** Swap only after config validation and persistence. Keep the previous picture on any failed save. */
export function withPortrait<T extends { persona: { petId?: string } }>(
  root: string, previous: string | undefined, settings: Record<string, any>,
  apply: (patch: Record<string, any>, playback?: AnimationPlayback | null) => T,
): T {
  const { portrait, animation, replaceAnimationId, ...patch } = settings;
  const replacing = portrait !== undefined || animation !== undefined || patch.persona === null ||
    (patch.persona?.petId !== undefined && patch.persona.petId !== previous);
  // A second paired editor may have replaced the previewed sheet since this
  // form was opened. Do not let a stale save (or an older client) delete it.
  if ((isAnimation(previous) && replacing && replaceAnimationId !== previous) ||
      (replaceAnimationId !== undefined && (!isAnimation(previous) || replaceAnimationId !== previous || !replacing))) {
    throw new Error("Confirm replacement of the current animation. Reload settings first.");
  }
  if (portrait !== undefined && animation !== undefined) throw new Error("Choose one avatar");
  let created: string | undefined;
  const sheet = animation === undefined ? undefined : animationPixels(animation);
  if (portrait !== undefined || sheet) {
    const png = sheet ? pngFromRgba(sheet.width, sheet.height, sheet.pixels) : portraitPng(portrait);
    const id = (sheet ? "codeaw-animation-" : "codeaw-portrait-") + createHash("sha256").update(png).digest("hex");
    const dir = path.join(root, "portraits");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(dir).isDirectory()) throw new Error("Invalid portrait directory");
    const file = path.join(dir, id + ".png");
    if (portraitFile(root, id)) {
      if (!fs.readFileSync(file).equals(png)) throw new Error("Inconsistent portrait file");
    } else {
      fs.writeFileSync(file, png, { flag: "wx", mode: 0o600 });
      created = file;
    }
    patch.persona = { ...patch.persona, petId: id };
  } else if ((isPortrait(patch.persona?.petId) || isAnimation(patch.persona?.petId)) && patch.persona.petId !== previous) {
    throw new Error("The portrait has changed. Reload settings first.");
  }
  let result: T;
  try {
    result = apply(patch, sheet ? sheet.playback : replacing ? null : undefined);
  } catch (error) {
    if (created && previous !== patch.persona?.petId) {
      try { fs.unlinkSync(created); } catch { /* avoid masking a config error */ }
    }
    throw error;
  }
  if ((isPortrait(previous) || isAnimation(previous)) && previous !== result.persona.petId) {
    const old = portraitFile(root, previous);
    if (old) try { fs.unlinkSync(old); } catch { /* no longer served */ }
  }
  return result;
}

async function readGeneratedImage(response: Response, grid: boolean): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Empty response");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_JSON_BYTES) throw new Error("Response too large");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const data = JSON.parse(Buffer.concat(chunks).toString("utf8"))?.data;
  const encoded = Array.isArray(data) ? data[0]?.b64_json : undefined;
  // Do not fetch arbitrary image URLs returned by a provider.
  if (typeof encoded !== "string" || !encoded.length || encoded.length > 4 * Math.ceil(MAX_GENERATED_BYTES / 3)) {
    throw new Error("Expected base64 image");
  }
  const decoded = Buffer.from(encoded, "base64");
  if (decoded.length > MAX_GENERATED_BYTES || decoded.toString("base64") !== encoded) throw new Error("Bad image");
  if (grid) checkFrameImage(decoded);
  return encoded;
}

/** Not a capability probe. Reuse only the saved model endpoint/key, never
 * a Den or pairing token, URL credentials, a query or an insecure remote host. */
export function imageEndpoint(config: CompanionConfig): URL | undefined {
  if (config.provider === "den" || !config.enabled || !config.apiKey?.trim() ||
      /^(?:codeaw_|tako_)/.test(config.apiKey) || /[?#]/.test(config.baseUrl)) return;
  let endpoint: URL;
  try { endpoint = new URL(apiBase(config.baseUrl)); } catch { return; }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  if ((endpoint.protocol !== "https:" && !(local && endpoint.protocol === "http:")) ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return;
  endpoint.pathname += "/images/generations";
  return endpoint;
}

/** One job per paired connection. Do not retry a request that may have been billed. */
export class PortraitJobs {
  private pending?: { id: string; controller: AbortController };
  private readonly submitted = new Set<string>();

  cancel(id?: string): boolean {
    if (!this.pending || (id !== undefined && this.pending.id !== id)) return false;
    this.pending.controller.abort();
    this.pending = undefined;
    return true;
  }

  generate(config: CompanionConfig, fetchImpl: typeof fetch, params: Record<string, unknown>, signal: AbortSignal) {
    return this.submit(config, fetchImpl, params, signal);
  }

  async generateAnimation(config: CompanionConfig, fetchImpl: typeof fetch, params: Record<string, unknown>, signal: AbortSignal) {
    const result = animationRequest.safeParse(params);
    if (!result.success || result.data.expectedProvider !== config.provider || config.paused) {
      throw new Error("Confirm the animation request and saved provider first");
    }
    const { action } = result.data;
    const preview = await this.submit(config, fetchImpl, result.data, signal, action);
    return { ...preview, action, columns: 4, rows: 2 };
  }

  private async submit(config: CompanionConfig, fetchImpl: typeof fetch, params: Record<string, unknown>,
    signal: AbortSignal, action?: AnimationAction): Promise<{ image: string }> {
    if (this.pending) throw new Error("An image request is already running");
    const { id, prompt, model, expectedBaseUrl } = params;
    if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(id) ||
        typeof prompt !== "string" || !prompt.trim() || prompt.length > 1500 ||
        typeof model !== "string" || !model.trim() || model.length > 200) throw new Error("Invalid portrait request");
    const endpoint = imageEndpoint(config);
    if (!endpoint || !config.apiKey || expectedBaseUrl !== config.baseUrl ||
        (config.apiKey.length >= 8 && (prompt.includes(config.apiKey) || model.includes(config.apiKey)))) {
      throw new Error("Confirm the saved image provider first");
    }
    if (signal.aborted) throw new Error("Image request cancelled");
    if (action) {
      // A cancellation or timeout does not mean the job was free. A fresh
      // confirmation uses a fresh id, never a retry of the previous submit.
      if (this.submitted.has(id)) throw new Error("Animation already requested");
      if (this.submitted.size >= 128) throw new Error("Reconnect before requesting more animations");
      this.submitted.add(id);
    }
    const controller = new AbortController();
    const combined = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(120_000)]);
    this.pending = { id, controller };
    try {
      const response = await fetchImpl(endpoint.toString(), {
        method: "POST", redirect: "error", signal: combined,
        headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ model: model.trim(), prompt: action ? framePrompt(prompt, action) : prompt.trim(), n: 1 }),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error("Generation failed");
      }
      const image = await readGeneratedImage(response, !!action);
      combined.throwIfAborted();
      return { image };
    } catch {
      // Do not relay a vendor's raw response, request URL, prompt or credentials.
      throw new Error(combined.aborted ? "Image request cancelled or timed out" : "Image generation failed. Check the image model and base64 output support.");
    } finally {
      if (this.pending?.controller === controller) this.pending = undefined;
    }
  }
}
