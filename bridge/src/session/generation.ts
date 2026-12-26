const MAX_GAP_MS = 2000;

/** A compact replay folds many text arrivals into one. Preserve the intervals
 * measured before folding, using the same units as app/lib/data/timeline.dart. */
export interface GenerationCheckpoint {
  throughSeq: number;
  durationMs: number;
  tokenQuarters: number;
  lastTextAt?: number;
  timedBatch?: boolean;
}

export function pauseGeneration(sample: GenerationCheckpoint): void {
  delete sample.lastTextAt;
  delete sample.timedBatch;
}

export function recordGeneration(sample: GenerationCheckpoint, text: string, at: number): void {
  const previous = sample.lastTextAt;
  if (previous !== undefined && at < previous) return;
  sample.lastTextAt = at;
  // A burst's first batch has no known generation duration. Same-ms chunks
  // belong to one batch, whether that is the first batch or a measured one.
  if (previous === undefined || at - previous > MAX_GAP_MS) {
    delete sample.timedBatch;
    return;
  }
  if (at > previous) sample.timedBatch = true;
  if (!sample.timedBatch) return;
  sample.durationMs += at - previous;
  for (const char of text) {
    const rune = char.codePointAt(0)!;
    const wide = (rune >= 0x2e80 && rune <= 0xa4cf) ||
      (rune >= 0xac00 && rune <= 0xd7af) ||
      (rune >= 0xf900 && rune <= 0xfaff) ||
      (rune >= 0xfe10 && rune <= 0xffef) ||
      rune >= 0x1f000;
    sample.tokenQuarters += wide ? 4 : 1;
  }
}
