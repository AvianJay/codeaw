import { z } from "zod";

// Width and height are part of the wire contract: clients can also identify
// old sheets without a manifest. Never reinterpret a v2 gaze row as an action.
const cellWidth = 192, cellHeight = 208, columns = 8;
const rowLengths = [6, 8, 8, 4, 5, 8, 6, 6, 6, 8, 8, 8] as const;
const rows = { 1: 9, 2: 11, 3: 12 } as const;
export interface AnimationPlayback { frameMs: number; playOnIdle: boolean }

const upload = z.strictObject({
  approved: z.literal(true),
  version: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  width: z.literal(columns * cellWidth),
  height: z.number().int(),
  rgba: z.string(),
  frameMs: z.number().int().min(80).max(300).optional(),
  playOnIdle: z.boolean().optional(),
});

/** Only paired settings can provide normalized pixels. Never accept a filename,
 * compressed image, provider URL, or arbitrary grid from the model. */
export function animationPixels(input: unknown) {
  const parsed = upload.safeParse(input);
  if (!parsed.success) throw new Error("Invalid or unapproved animation");
  const { width, height, version, rgba, frameMs, playOnIdle } = parsed.data;
  if (height !== rows[version] * cellHeight || (version !== 3 && (frameMs !== undefined || playOnIdle !== undefined)) ||
      rgba.length !== 4 * Math.ceil(width * height * 4 / 3)) throw new Error("Invalid animation layout");
  const pixels = Buffer.from(rgba, "base64");
  if (pixels.length !== width * height * 4 || pixels.toString("base64") !== rgba) throw new Error("Invalid animation pixels");

  // Check every required cel, not just the dimensions. Remove unused cells and
  // hidden RGB under zero alpha before hashing and serving the previewed art.
  for (let row = 0; row < rows[version]; row++) {
    const visible = new Uint8Array(rowLengths[row]);
    for (let y = row * cellHeight; y < (row + 1) * cellHeight; y++) {
      const start = y * width * 4;
      let i = start;
      for (let col = 0; col < visible.length; col++) {
        const end = i + cellWidth * 4;
        for (; i < end; i += 4) {
          if (pixels[i + 3]) visible[col] = 1;
          else pixels[i] = pixels[i + 1] = pixels[i + 2] = 0;
        }
      }
      pixels.fill(0, i, start + width * 4);
    }
    if (visible.includes(0)) throw new Error("Animation has an empty frame");
  }
  const playback: AnimationPlayback | null = version === 3 ? { frameMs: frameMs ?? 125, playOnIdle: playOnIdle === true } : null;
  return { width, height, pixels, playback };
}

export const action = z.enum(["working", "spin", "custom"]);
export type AnimationAction = z.infer<typeof action>;

export const animationRequest = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  model: z.string().min(1).max(200),
  prompt: z.string().min(1).max(1500),
  action,
  expectedBaseUrl: z.string().min(1).max(2048),
  expectedProvider: z.enum(["custom", "cpa"]),
  approved: z.literal(true),
});

export function framePrompt(subject: string, motion: AnimationAction): string {
  const poses = motion === "spin"
    ? "Turn clockwise in 45-degree increments: front, three-quarter, side, rear three-quarter, back, opposite rear three-quarter, opposite side, opposite three-quarter."
    : motion === "custom" ? "Animate the described action in eight evenly spaced poses of one seamless loop."
    : "Loop focused work: ready, reach, first tap, recoil, opposite reach, second tap, small nod, settle. Keep the workstation still.";
  return [
    "Draw ONE landscape PNG sprite sheet, exactly 4 equal columns by 2 equal rows, eight distinct frames in reading order.",
    "No dividers, captions, text, watermarks, shadows or scenery. Transparent background. Center the full character in every cell with 12% padding.",
    "Lock the camera, baseline, scale, palette and character design across all eight poses. The last pose should flow into the first, not copy it.",
    poses,
    "Subject and visual style: " + subject.trim(),
  ].join("\n");
}

/** The app decodes and checks individual cels before preview. Reject non-image
 * provider responses here too, before crossing the paired connection. */
export function checkFrameImage(bytes: Buffer, grid = true): void {
  if (bytes.length >= 33 && bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" &&
      bytes.toString("ascii", 12, 16) === "IHDR") {
    const w = bytes.readUInt32BE(16), h = bytes.readUInt32BE(20);
    // The app rounds the grid boundaries, so odd edges are legitimate.
    if (w < (grid ? 128 : 1) || h < (grid ? 64 : 1) ||
        w > 8192 || h > 8192 || w * h > 24_000_000) throw new RangeError("Image size");
    return;
  }
  if (bytes.length >= 24 && ((bytes.readUInt16BE(0) === 0xffd8 && bytes[2] === 0xff) ||
      (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP"))) return;
  throw new Error("Expected a static 4 by 2 frame sheet");
}
