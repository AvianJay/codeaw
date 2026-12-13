import { crc32 } from "node:zlib";
import { checkFrameImage } from "./animation.js";
import { referenceLimit } from "./image-source-web.js";

/** Inspect the container before sending a reference to the configured image
 * endpoint. Never send a renamed document, animation, or unbounded canvas.
 * This is not a decoder; the image service still has to decode the pixels. */
export function validateReference(bytes: Buffer, mimeType: string): void {
  const invalid = () => { throw new Error("Expected a bounded static image"); };
  if (!bytes.length || bytes.length > referenceLimit) invalid();
  checkFrameImage(bytes, false);
  const dimensions = (w: number, h: number) => {
    if (w < 1 || h < 1 || w > 8192 || h > 8192 || w * h > 24_000_000) invalid();
  };
  if (mimeType === "image/png" && bytes[0] === 0x89 && bytes.readUInt32BE(8) === 13) {
    let pixels = false;
    for (let offset = 8; offset + 12 <= bytes.length;) {
      const size = bytes.readUInt32BE(offset);
      const tag = bytes.toString("latin1", offset + 4, offset + 8);
      if ((offset === 8) !== (tag === "IHDR")) invalid();
      const data = offset + 4;
      offset += size + 12;
      if (offset > bytes.length || ["acTL", "fcTL", "fdAT"].includes(tag) ||
          crc32(bytes.subarray(data, offset - 4)) !== bytes.readUInt32BE(offset - 4)) invalid();
      if (tag === "IDAT" && size > 0) pixels = true;
      if (tag === "IEND") {
        if (pixels && !size && offset === bytes.length && bytes.readUInt32BE(offset - 4) === 0xae426082) return;
        invalid();
      }
    }
  } else if (mimeType === "image/jpeg" && bytes[0] === 0xff && bytes.readUInt16BE(bytes.length - 2) === 0xffd9) {
    let frame = false, scan = false;
    for (let offset = 2; offset + 2 <= bytes.length;) {
      if (bytes[offset] !== 0xff) invalid();
      while (bytes[offset] === 0xff) offset++;
      const tag = bytes[offset++];
      if (tag === 0xd9 && scan && offset === bytes.length) return;
      if (tag === 0xd8 || tag === 0xd9 || offset + 2 > bytes.length) invalid();
      const size = bytes.readUInt16BE(offset);
      if (size < 2 || offset + size > bytes.length - 2) invalid();
      if (tag === 0xc0 || tag === 0xc1 || tag === 0xc2) {
        if (size < 8 || frame) invalid();
        dimensions(bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3));
        frame = true;
      }
      offset += size;
      // Follow every scan (including progressive), skipping escaped FF bytes
      // and restart markers. Do not accept a second file after the EOI.
      if (tag === 0xda) {
        if (!frame || size < 6 || offset >= bytes.length - 2) invalid();
        scan = true;
        for (;;) {
          offset = bytes.indexOf(0xff, offset);
          if (offset < 0 || offset + 1 === bytes.length) invalid();
          const marker = bytes[offset + 1];
          if (marker !== 0 && !(marker >= 0xd0 && marker <= 0xd7)) break;
          offset += 2;
        }
      }
    }
  } else if (mimeType === "image/webp" && bytes.toString("latin1", 0, 4) === "RIFF" &&
      bytes.toString("latin1", 8, 12) === "WEBP" && bytes.readUInt32LE(4) === bytes.length - 8) {
    let frame = false;
    for (let offset = 12; offset + 8 <= bytes.length;) {
      const tag = bytes.toString("latin1", offset, offset + 4);
      const size = bytes.readUInt32LE(offset + 4);
      const start = offset + 8;
      offset = start + size + (size & 1);
      if (offset > bytes.length || tag === "ANIM" || tag === "ANMF") invalid();
      if (tag === "VP8X") {
        if (size !== 10 || bytes[start] & 2) invalid();
        dimensions(bytes.readUIntLE(start + 4, 3) + 1, bytes.readUIntLE(start + 7, 3) + 1);
      }
      if (tag === "VP8 " || tag === "VP8L") {
        if (frame) invalid();
        frame = true;
        if (tag === "VP8 ") {
          if (size < 10 || bytes.readUIntBE(start + 3, 3) !== 0x9d012a) invalid();
          dimensions(bytes.readUInt16LE(start + 6) & 0x3fff, bytes.readUInt16LE(start + 8) & 0x3fff);
        } else {
          if (size < 5 || bytes[start] !== 0x2f) invalid();
          const dims = bytes.readUInt32LE(start + 1);
          dimensions((dims & 0x3fff) + 1, ((dims >>> 14) & 0x3fff) + 1);
        }
      }
      if (frame && offset === bytes.length) return;
    }
  }
  invalid();
}
