import type { CompanionConfig } from "../config.js";
import { apiBase } from "./llm.js";

export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

const ALLOWED_MIME: Record<string, string> = {
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/flac": "flac",
  "audio/aac": "aac",
};

const EXT_TO_MIME: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".mp4": "audio/mp4",
  ".wav": "audio/wav",
  ".webm": "audio/webm",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
};

function inferAudio(filename: string, rawMime?: string): { name: string; mime: string } {
  const cleanMime = (rawMime ?? "").split(";")[0].trim().toLowerCase();
  if (ALLOWED_MIME[cleanMime]) {
    const ext = ALLOWED_MIME[cleanMime];
    const safeBase = (filename.replace(/[^A-Za-z0-9._-]/g, "_") || `audio.${ext}`).slice(0, 120);
    return { name: safeBase.includes(".") ? safeBase : `${safeBase}.${ext}`, mime: cleanMime };
  }
  const match = /\.[a-z0-9]{2,5}$/i.exec(filename);
  const ext = match?.[0].toLowerCase() ?? "";
  if (EXT_TO_MIME[ext]) {
    return { name: (filename.replace(/[^A-Za-z0-9._-]/g, "_") || `voice${ext}`).slice(0, 120), mime: EXT_TO_MIME[ext] };
  }
  throw new Error("不支援的音訊格式，請使用 m4a、mp3、wav、ogg、webm 或 flac。");
}

function chooseAudioModel(cfg: CompanionConfig, models: string[]): string {
  if (cfg.audioModel?.trim()) return cfg.audioModel.trim();
  const found = models.find(id => /(?:^|\/)(?:gpt-4o(?:-mini)?-transcribe|whisper-1|whisper-large)/i.test(id));
  return found ?? "whisper-1";
}

/**
 * Transcribes user voice audio via an OpenAI-compatible `/audio/transcriptions` endpoint.
 */
export async function transcribeAudio(
  cfg: CompanionConfig,
  fetchImpl: typeof fetch,
  bytes: Buffer,
  filename: string,
  mimeType?: string,
  language?: string,
  models: string[] = [],
  signal?: AbortSignal,
): Promise<{ text: string; model: string }> {
  if (!cfg.apiKey) throw new Error("請先在夥伴設定填寫 API key。");
  if (!bytes.length) throw new Error("音訊檔案是空的。");
  if (bytes.length > MAX_AUDIO_BYTES) throw new Error("音訊檔案超過 25 MiB 上限。");

  const { name, mime } = inferAudio(filename, mimeType);
  const model = chooseAudioModel(cfg, models);
  const endpoint = `${apiBase(cfg.baseUrl)}/audio/transcriptions`;

  const form = new FormData();
  form.set("model", model);
  form.set("file", new Blob([new Uint8Array(bytes)], { type: mime }), name);
  if (language?.trim()) form.set("language", language.trim().slice(0, 16));

  const timeout = AbortSignal.timeout(120_000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let res: Response;
  try {
    res = await fetchImpl(endpoint, {
      method: "POST",
      redirect: "error",
      headers: { Authorization: `Bearer ${cfg.apiKey}`, Accept: "application/json" },
      body: form,
      signal: combined,
    });
  } catch (error) {
    throw new Error(`無法連線至語音轉錄端點：${(error as Error).message}`);
  }

  if (!res.ok) {
    const raw = (await res.text().catch(() => "")).slice(0, 400).replaceAll(cfg.apiKey, "[REDACTED]");
    let msg = raw;
    try { msg = JSON.parse(raw)?.error?.message ?? raw; } catch { /* plain text */ }
    throw new Error(`語音轉錄失敗（HTTP ${res.status}）：${msg || "請確認此服務商支援 /audio/transcriptions"}`);
  }

  const ct = res.headers.get("content-type") ?? "";
  let text = "";
  if (ct.includes("application/json")) {
    const json: any = await res.json();
    text = typeof json?.text === "string" ? json.text : "";
  } else {
    text = await res.text();
  }
  return { text: text.trim(), model };
}
