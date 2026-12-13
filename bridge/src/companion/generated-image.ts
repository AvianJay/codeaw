import { checkFrameImage } from "./animation.js";

// Keep the entire transfer bounded, even without Content-Length and with
// compressed or streamed bodies. Larger sheets are downscaled by the app.
const MiB = 1024 * 1024;
type Failure = "NETWORK" | "TIMEOUT" | "LIMIT" | "EMPTY" | "ENVELOPE" | "URL" | "BASE64" | "FORMAT" |
  "DIMENSIONS" | "PROVIDER" | `HTTP_${number}`;

/** Only these sanitized codes cross the paired connection. An upstream
 * exception string may include the key, a signed URL or the entire image. */
export class ImageFailure extends Error {
  constructor(reason: Failure) {
    super("Image generation failed [IMAGE_" + reason + "]");
  }
}

function inlineValue(row: any): string {
  if (typeof row?.b64_json === "string" && row.b64_json.trim()) return row.b64_json;
  if (typeof row?.url === "string") {
    // CPA may put an inline data URI in the url field. Never fetch a URL.
    if (!/^data:/i.test(row.url.trimStart())) throw new ImageFailure("URL");
    return row.url;
  }
  throw new ImageFailure("ENVELOPE");
}

function finalImage(body: any): string {
  if (body?.error || body?.status === "failed" || body?.status === "incomplete") throw new ImageFailure("PROVIDER");
  if (Array.isArray(body?.data)) return inlineValue(body.data[0]);
  if (body?.type === "image_generation.completed") return inlineValue(body);
  if (Array.isArray(body?.output)) {
    const call = body.output.find((item: any) =>
      item?.type === "image_generation_call" && (!item.status || item.status === "completed") && typeof item.result === "string");
    if (call) return call.result;
  }
  throw new ImageFailure("ENVELOPE");
}

function readEnvelope(text: string): string {
  try {
    if (text.startsWith("{")) return finalImage(JSON.parse(text));
    // Some intermediaries return Images-API SSE even for n:1. The partial
    // frames are previews, not the final image. Ignore them and keepalives.
    if (/^(?:event:|data:|:)/.test(text)) {
      for (const match of text.matchAll(/^data:[ \t]*(\{[^\r\n]*\})[ \t]*\r?$/gm)) {
        const event = JSON.parse(match[1]);
        if (event?.type === "image_generation.completed" || event?.error) return finalImage(event);
      }
    }
  } catch (error) {
    if (error instanceof ImageFailure) throw error;
  }
  throw new ImageFailure("ENVELOPE");
}

function decodeInline(value: string, limit: number): Buffer {
  let encoded = value.trim();
  if (/^data:/i.test(encoded)) {
    const prefix = /^data:image\/(?:png|jpeg|jpg|webp);base64,/i.exec(encoded);
    if (!prefix) throw new ImageFailure("FORMAT");
    encoded = encoded.slice(prefix[0].length);
  }
  // Accept MIME line breaks, URL-safe or unpadded data; still reject junk,
  // misplaced padding and non-zero trailing bits rather than Buffer's lossy
  // decoding. Always send canonical padded base64 to Flutter.
  encoded = encoded.replace(/[ \t\r\n]+/g, "").replaceAll("-", "+").replaceAll("_", "/");
  if (encoded.length > 4 * Math.ceil(limit / 3)) throw new ImageFailure("LIMIT");
  if (!encoded.length || encoded.length % 4 === 1) throw new ImageFailure("BASE64");
  if (!encoded.includes("=")) encoded = encoded.padEnd(Math.ceil(encoded.length / 4) * 4, "=");
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.toString("base64") !== encoded) throw new ImageFailure("BASE64");
  return bytes;
}

export async function readGeneratedImage(response: Response, grid: boolean): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new ImageFailure("EMPTY");
  const limit = (grid ? 16 : 8) * MiB;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit * 1.5) throw new ImageFailure("LIMIT");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (!size) throw new ImageFailure("EMPTY");
  const body = Buffer.concat(chunks, size);
  const binary = /^image\/(?:png|jpeg|webp)(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "");
  const bytes = binary ? body : decodeInline(readEnvelope(body.toString("utf8").trim()), limit);
  if (bytes.length > limit) throw new ImageFailure("LIMIT");
  if (grid || binary) {
    try { checkFrameImage(bytes, grid); }
    catch (error) {
      throw new ImageFailure(error instanceof RangeError ? "DIMENSIONS" : "FORMAT");
    }
  }
  return bytes.toString("base64");
}
