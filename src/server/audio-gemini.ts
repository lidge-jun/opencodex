/** Gemini Transcribe over `generateContent`, for the standalone transcription route. */
import { formatErrorResponse } from "../bridge";
import { geminiAudioType } from "../lib/audio-format";
import { markEgressTransparentExecutor, providerEgressSendInit } from "../lib/provider-egress";
import { configuredOutboundFetch } from "../lib/proxy-env";
import { GEMINI_TRANSCRIPTION_MODEL } from "../lib/transcription-models";
import { isProviderApiKeyPaused, ProviderApiKeyPausedError } from "../providers/api-key-pause-state";
import { resolveProviderApiKey } from "../providers/key-store";
import { resolveProviderHeaders } from "../providers/provider-header-resolve";
import { providerCapabilityError } from "../providers/registry";
import type { OcxConfig, OcxProviderConfig } from "../types";
import { admissionScopeDenial } from "./admission-model-scope";
import type { AudioUpstream } from "./audio-upstream";
import type { DataPlaneAdmission } from "./auth-cors";
import { providerCapabilityRefusal } from "./provider-capability-refusal";
import type { RequestLogContext } from "./request-log";

const GEMINI_API = "https://generativelanguage.googleapis.com";
const outboundFetch = markEgressTransparentExecutor(((input, init) => configuredOutboundFetch(input, init)) as typeof fetch);

/** The built-in row wins; a custom row counts only when its key already goes to Google's own API. */
function geminiKeyProvider(config: OcxConfig): [string, OcxProviderConfig] | undefined {
  const rows = Object.entries(config.providers).filter(([, provider]) => provider.disabled !== true
    && provider.adapter === "google" && (provider.googleMode ?? "ai-studio") === "ai-studio"
    && (provider.authMode ?? "key") === "key" && provider.baseUrl.replace(/\/+$/, "") === GEMINI_API);
  return rows.find(([name]) => name === "google") ?? rows[0];
}

export function resolveGeminiAudioUpstream(
  config: OcxConfig,
  log: RequestLogContext,
  admission: DataPlaneAdmission,
): AudioUpstream | Response {
  log.model = GEMINI_TRANSCRIPTION_MODEL;
  const row = geminiKeyProvider(config);
  const unsupported = row && providerCapabilityError(...row);
  if (unsupported) return providerCapabilityRefusal(unsupported);
  if (row && isProviderApiKeyPaused(row[1])) {
    return formatErrorResponse(400, "invalid_request_error", new ProviderApiKeyPausedError().message);
  }
  const apiKey = row && resolveProviderApiKey(row[1].apiKey)?.trim();
  if (!row || !apiKey) {
    return formatErrorResponse(400, "invalid_request_error", `${GEMINI_TRANSCRIPTION_MODEL} requires an enabled Google Gemini API-key provider`);
  }
  const [providerName, provider] = row;
  const denial = admissionScopeDenial(config, admission, GEMINI_TRANSCRIPTION_MODEL, { providerName, modelId: GEMINI_TRANSCRIPTION_MODEL });
  if (denial) return denial;
  let egress: ReturnType<typeof providerEgressSendInit>;
  try {
    egress = providerEgressSendInit({ providerName, provider }, outboundFetch, GEMINI_API);
  } catch {
    return formatErrorResponse(400, "invalid_request_error", "The Google provider's proxy cannot be used. Check its proxy and noProxy settings, and NO_PROXY in the environment.");
  }
  const headers = new Headers(resolveProviderHeaders(provider.headers));
  headers.set("x-goog-api-key", apiKey);
  headers.set("content-type", "application/json");
  log.provider = providerName;
  return {
    providerName, providerBaseUrl: GEMINI_API, headers: Object.fromEntries(headers), keyed: true, release: () => {},
    send: (url, init) => outboundFetch(url, { ...init, ...egress }),
  };
}

export async function geminiTranscriptionRequest(
  relay: AudioUpstream,
  input: { file: File; language?: string; languages: string[]; keywords: string[] },
): Promise<{ url: string; headers: Headers; body: string } | Response> {
  const mimeType = await geminiAudioType(input.file);
  if (!mimeType) {
    return formatErrorResponse(400, "invalid_request_error", `${GEMINI_TRANSCRIPTION_MODEL} takes WAV, MP3, M4A, FLAC, Ogg, WebM, AAC or AIFF audio`);
  }
  const bytes = Buffer.from(await input.file.arrayBuffer());
  const languageCodes = input.language === undefined ? input.languages : [input.language];
  return {
    url: `${relay.providerBaseUrl}/v1beta/models/${GEMINI_TRANSCRIPTION_MODEL}:generateContent`,
    headers: new Headers(relay.headers),
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ inlineData: { mimeType, data: bytes.toString("base64") } }] }],
      generationConfig: {
        audioTranscriptionConfig: {
          ...(languageCodes.length > 0 ? { languageCodes } : {}),
          ...(input.keywords.length > 0 ? { customVocabulary: input.keywords } : {}),
        },
      },
    }),
  };
}

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** The transcript in the shape the OpenAI path returns, or the reason it is missing or cut short. */
export function geminiTranscript(payload: unknown): { text: string; languages?: Array<{ code: string }> } | { error: string } {
  const root = record(payload);
  const candidate = record(Array.isArray(root.candidates) ? root.candidates[0] : undefined);
  const reason = record(root.promptFeedback).blockReason ?? candidate.finishReason;
  // A cut transcript looks like a whole one to the caller, so it is an error and not a result.
  if (reason !== undefined && reason !== "STOP") {
    const code = typeof reason === "string" && /^[A-Z_]{1,64}$/.test(reason) ? ` (${reason})` : "";
    return { error: `Gemini stopped before the transcript was complete${code}` };
  }
  // Google leaves the reason out while the model is still generating.
  if (reason === undefined) {
    return { error: candidate.content === undefined ? "Audio upstream response is missing text" : "Gemini did not confirm that the transcript is complete" };
  }
  const content = record(candidate.content);
  const segments: string[] = [];
  const codes = new Set<string>();
  let plain = "";
  for (const part of (Array.isArray(content.parts) ? content.parts : []).map(record)) {
    const segment = record(part.audioTranscription);
    if (typeof segment.text === "string" && segment.text.trim()) segments.push(segment.text.trim());
    if (typeof segment.languageCode === "string") codes.add(segment.languageCode);
    if (typeof part.text === "string" && part.thought !== true) plain += part.text;
  }
  return {
    text: segments.length > 0 ? segments.join(" ") : plain,
    ...(codes.size > 0 ? { languages: [...codes].map(code => ({ code })) } : {}),
  };
}
