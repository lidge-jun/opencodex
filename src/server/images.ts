import { noteArrivedRejection } from "../codex/refresh-grant-state";
import { providerCapabilityRefusal } from "./provider-capability-refusal";
import { CodexInstallationIdUnavailableError } from "../codex/installation-id";
import { isolateCodexPoolClientMetadata, mergeCodexSelectedHeaders } from "../codex/forward-transport-headers";
import { resolveProviderHeaders } from "../providers/provider-header-resolve";
/**
 * /v1/images/{generations,edits} relay (issue #83).
 *
 * codex-rs's standalone image_gen extension executes CLIENT-SIDE: it POSTs
 * `{base_url}/images/generations` (edits when reference images are attached) with the same
 * ChatGPT bearer auth it uses for chat. Under Design B injection base_url IS this proxy, so
 * without a route the tool died on the /v1/* JSON-404 guard. Only an OpenAI-family upstream
 * can serve these endpoints — routed providers (Cursor, Kiro, Gemini, …) have no image
 * generation surface — so the handler relays the body verbatim to the ChatGPT forward
 * provider, an OpenAI API-key provider, or an explicitly selected compatible custom provider and
 * passes the response through untouched:
 * codex's images client parses `{created, data:[{b64_json}]}` strictly and Debug-prints
 * error bodies into the model-visible failure, so upstream errors must stay legible.
 */
import { formatErrorResponse } from "../bridge";
import {
  CodexAccountCooldownError,
  codexMainProfileDrainingResponse,
  cooldownErrorResponse,
  CodexAuthContextError,
  CodexMainProfileDrainingError,
  CodexModelAvailabilityError,
  CodexPoolAuthenticationError,
  CodexThreadAffinityExpiredError,
} from "../codex/auth-context";
import { formatCodexProviderForLog } from "../codex/routing";
import { signalWithTimeout } from "../lib/abort";
import { readBoundedResponseBytes, type BoundedBytesResult } from "../lib/bounded-body";
import { sidecarEnter } from "../lib/sidecar-tracker";
import { isNonReplayableResponse } from "../lib/upstream-retry";
import type { OcxConfig, OcxUsage } from "../types";
import { totalOnlyTokensFromResponsesPayload, usageFromResponsesPayload } from "./request-log-payload";
import { MAX_RESPONSE_LOG_INSPECTION_BYTES } from "./response-log-body";
import { resolveFirstUsableOpenAiSidecar, selectImagesProvider } from "../providers/openai-sidecar";
import { isProviderApiKeyPaused, ProviderApiKeyPausedError } from "../providers/api-key-pause";
import { resolveCurrentProviderApiKeyTransport } from "../providers/api-key-selection";
import { recordDistributedKeyFailure, selectProactiveApiKeyTransport } from "../providers/key-failover";
import { requestPacingOverloadResponse } from "./responses/pacing-overload";
import { getProviderRegistryEntry, providerCapabilityError, ProviderCapabilityError } from "../providers/registry";
import { readJsonRequestBody, resolveInboundBodyLimitBytes } from "./request-decompress";
import { ForwardAdmissionCredentialError, validateForwardAdmissionCredential } from "./auth-cors";
import type { DataPlaneAdmission } from "./auth-cors";
import { admissionScopeDenial } from "./admission-model-scope";
import type { RequestLogContext } from "./request-log";
import { codexLogAccountId, decodeRequestErrorResponse } from "./responses";
import { getValidAccessToken, getOAuthCredentialProjectId, OAuthAccountPausedError } from "../oauth/index";
import { safeAntigravityHttpErrorMessage } from "../adapters/google-errors";
import { sanitizeUpstreamErrorText } from "../adapters/upstream-http-error";
import { ANTIGRAVITY_REQUEST_UA } from "../adapters/google-antigravity-wire";
import {
  decodeValidatedImageBase64,
  fetchPublicHttpsImage,
  MAX_DECODED_BYTES_PER_IMAGE,
  MAX_ENCODED_BYTES_PER_IMAGE,
  sniffImageExtension,
  type PinnedDownloadFn,
} from "../images/artifacts";
import {
  findXaiProvider,
  resolveStandaloneXaiImageBridgeTarget,
  resolveXaiImageAuthToken,
  STRICT_IMAGE_MODEL_HEADER,
  STRICT_IMAGE_MODEL_RESPONSE_HEADER,
} from "../images/plan";
import { callXaiImages, XAI_DEFAULT_IMAGE_MODEL, XAI_MAX_EDIT_IMAGES } from "../images/xai-client";
import type { AdmissionLease } from "../lib/admission";
import { codexAccountSelectionForTurn } from "./lifecycle";
import { codexModelAvailabilityErrorResponse, codexSidecarPoolErrorResponse } from "./responses/codex-auth-error";

export type ImagesEndpoint = "generations" | "edits";

function assertImagesUpstreamAuthorization(headers: Headers, config: OcxConfig): void {
  const authorization = headers.get("authorization")?.trim() ?? "";
  if (!/^Bearer[\t ]+[^\s,]+$/i.test(authorization)) {
    throw new TypeError("invalid image upstream authorization");
  }
  validateForwardAdmissionCredential(headers, config);
}

/** Image generation is slow (tens of seconds); bound a hung upstream, not a working one. */
const IMAGES_UPSTREAM_TIMEOUT_MS = 300_000;

/**
 * Cap for the buffered upstream response body (100 MiB). Images responses are JSON documents
 * containing base64-encoded images — typically a few MB. This prevents an oversized or malicious
 * response from exhausting process memory. The xAI `/v1/images` relay also uses this as the
 * combined decoded-byte and base64-encoded output budget across the whole batch.
 */
export const IMAGES_RESPONSE_MAX_BYTES = 100 * 1024 * 1024;

/**
 * xAI edit requests are rebuilt as JSON after ingress parsing. Keep that second request-sized
 * allocation below the shared 256 MiB default even when an operator raises the general cap.
 */
export const XAI_EDIT_MAX_REQUEST_BYTES = 100 * 1024 * 1024;

interface ImageResponseBytesOptions {
  signal?: AbortSignal;
  /** Smaller values are used only by focused reader tests. */
  maxBytes?: number;
}

function cancelUnlockedResponseBody(response: Response | undefined, reason?: unknown): void {
  const body = response?.body;
  if (!body || body.locked) return;
  try {
    void body.cancel(reason).catch(() => undefined);
  } catch {
    // A broken stream can throw synchronously from cancel().
  }
}

/**
 * Read one image relay response as exact raw bytes under the same cap used by
 * the public handler. A trustworthy Content-Length can reject obvious excess
 * before attaching a reader; the streaming reader remains authoritative when
 * the header is absent or understated.
 */
export async function readImageResponseBytes(
  response: Response,
  options: ImageResponseBytesOptions = {},
): Promise<BoundedBytesResult> {
  const signal = options.signal;
  if (signal?.aborted) {
    cancelUnlockedResponseBody(response, signal.reason);
    throw signal.reason;
  }
  if (response.body === null) {
    return { bytes: new Uint8Array(0), oversized: false };
  }

  const maxBytes = options.maxBytes ?? IMAGES_RESPONSE_MAX_BYTES;
  const contentLength = response.headers.get("content-length");
  const declaredBytes = contentLength === null ? Number.NaN : Number(contentLength);
  if (Number.isSafeInteger(declaredBytes) && declaredBytes > maxBytes) {
    cancelUnlockedResponseBody(
      response,
      new DOMException("Response body size limit reached", "QuotaExceededError"),
    );
    return { bytes: new Uint8Array(0), oversized: true };
  }

  return readBoundedResponseBytes(response, { maxBytes, signal });
}

/**
 * Usage extraction from a successful image response shares the response-log metadata
 * inspection bound. Larger bodies (typically multi-megabyte base64 images) are left
 * undecoded; their request stays unreported instead of risking a second full-body parse.
 */
export const IMAGES_USAGE_MAX_JSON_BYTES = MAX_RESPONSE_LOG_INSPECTION_BYTES;

export type ImageResponseUsageObservation =
  | { usage: OcxUsage }
  | { totalTokens: number };

/** Best-effort usage from complete JSON bytes; malformed or unsupported bodies yield undefined. */
export function imageResponseUsageObservationFromBytes(
  bytes: Uint8Array,
  maxBytes = IMAGES_USAGE_MAX_JSON_BYTES,
): ImageResponseUsageObservation | undefined {
  if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) return undefined;
  try {
    const text = new TextDecoder().decode(bytes);
    const payload: unknown = JSON.parse(text);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
    const usageField = (payload as { usage?: unknown }).usage;
    const usage = usageFromResponsesPayload(usageField);
    if (usage) return { usage };
    const totalTokens = totalOnlyTokensFromResponsesPayload(usageField);
    return totalTokens !== undefined ? { totalTokens } : undefined;
  } catch {
    return undefined;
  }
}

/** Detailed pair usage only; total-only observations stay on the observation seam. */
export function imageResponseUsageFromBytes(
  bytes: Uint8Array,
  maxBytes = IMAGES_USAGE_MAX_JSON_BYTES,
): OcxUsage | undefined {
  const observation = imageResponseUsageObservationFromBytes(bytes, maxBytes);
  return observation && "usage" in observation ? observation.usage : undefined;
}

export const CCA_IMAGE_MODEL = "gemini-3.1-flash-image";

function strictImageModelMismatchError(requested: string | undefined, effective: string): Response {
  return formatErrorResponse(
    400,
    "invalid_request_error",
    `Strict image model enforcement refused substitution: requested "${requested ?? ""}" but route uses "${effective}".`,
  );
}
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** An edit source xAI can fetch: an https URL without credentials, or a canonical image data URL. */
function isXaiEditSourceUrl(value: string, start: number): boolean {
  if (start > 0) {
    if (value.length === start || (value.length - start) % 4 !== 0) return false;
    const nonAlphabet = /[^A-Za-z0-9+/]/g;
    nonAlphabet.lastIndex = start;
    const firstNonAlphabet = nonAlphabet.exec(value)?.index;
    if (firstNonAlphabet === undefined) return true;
    const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
    if (firstNonAlphabet !== value.length - padding) return false;
    // Canonical padding leaves four unused bits before "==" or two before "=".
    const lastSextet = BASE64_ALPHABET.indexOf(value[firstNonAlphabet - 1]!);
    return (lastSextet & (padding === 2 ? 0x0f : 0x03)) === 0;
  }
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname !== "" && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** Collect every caller-supplied source before authentication or outbound serialization. */
export function collectXaiEditSources(
  obj: Record<string, unknown>,
  limits: { maxDecodedBytesPerImage: number; maxAggregateEncodedBytes: number } = {
    maxDecodedBytesPerImage: MAX_DECODED_BYTES_PER_IMAGE,
    maxAggregateEncodedBytes: XAI_EDIT_MAX_REQUEST_BYTES,
  },
): { sources: string[]; unusable: boolean; oversized: boolean } {
  const sources = new Set<string>();
  let unusable = false;
  let oversized = false;
  let aggregateEncodedBytes = 0;
  const add = (value: unknown) => {
    const url = typeof value === "string" ? value.trim() : "";
    const headerLength = /^data:image\/(?:png|jpeg|jpg|webp);base64,/i.exec(url)?.[0].length ?? 0;
    const encodedBytes = headerLength ? url.length - headerLength : 0;
    if (encodedBytes > 4 * Math.ceil(limits.maxDecodedBytesPerImage / 3)) { oversized = true; return; }
    if (sources.has(url)) return;
    if (!isXaiEditSourceUrl(url, headerLength)) { unusable = true; return; }
    if (headerLength) {
      const padding = url.endsWith("==") ? 2 : url.endsWith("=") ? 1 : 0;
      if (encodedBytes / 4 * 3 - padding > limits.maxDecodedBytesPerImage) { oversized = true; return; }
    }
    if (encodedBytes > limits.maxAggregateEncodedBytes - aggregateEncodedBytes) {
      oversized = true;
      return;
    }
    // One extra source records overflow. Later entries are still inspected so none are dropped.
    if (sources.size <= XAI_MAX_EDIT_IMAGES) {
      sources.add(url);
      aggregateEncodedBytes += encodedBytes;
    }
  };
  if (obj.image !== undefined) add(obj.image);
  if (obj.image_url !== undefined) add(obj.image_url);
  if (obj.images !== undefined) {
    if (!Array.isArray(obj.images)) unusable = true;
    else for (const entry of obj.images) {
      if (typeof entry === "string") { add(entry); continue; }
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) { unusable = true; continue; }
      const rec = entry as Record<string, unknown>;
      if (rec.image_url === undefined && rec.url === undefined) { unusable = true; continue; }
      if (rec.image_url !== undefined) {
        const nested = rec.image_url;
        if (nested && typeof nested === "object" && !Array.isArray(nested)) add((nested as Record<string, unknown>).url);
        else add(nested);
      }
      if (rec.url !== undefined) add(rec.url);
    }
  }
  return { sources: [...sources], unusable, oversized };
}

/**
 * The model this request names, or undefined when it names none.
 *
 * An absent `model` is relayed as an absent `model`: the upstream picks, so
 * there is no destination to echo and none a model list can allow.
 */
function requestedImageSelector(body: unknown): string | undefined {
  const model = (body as { model?: unknown } | null)?.model;
  return typeof model === "string" && model.trim() ? model : undefined;
}

/**
 * Google Gemini finishReasons that indicate a permanent content/safety block.
 * When any of these is present, the same prompt will always fail — retrying
 * wastes paid quota. The response is surfaced as 400 (non-retryable) instead
 * of 502 (which codex retries up to 5 times).
 */
const CCA_BLOCKING_FINISH_REASONS: ReadonlySet<string> = new Set([
  "SAFETY",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "RECITATION",
]);

function decodedBytesFromBase64(encoded: string): number {
  const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((encoded.length * 3) / 4) - padding);
}

/** Largest decoded payload whose base64 form still fits in `remainingEncoded`. */
function remainingRelayDecodedBytes(spentDecoded: number, spentEncoded: number): number {
  const remainingDecoded = IMAGES_RESPONSE_MAX_BYTES - spentDecoded;
  const remainingEncoded = IMAGES_RESPONSE_MAX_BYTES - spentEncoded;
  if (remainingDecoded <= 0 || remainingEncoded < 4) return 0;
  return Math.max(0, Math.min(remainingDecoded, 3 * Math.floor(remainingEncoded / 4)));
}

function wouldExceedRelayBudget(
  spentDecoded: number,
  spentEncoded: number,
  decodedBytes: number,
  encodedBytes: number,
): boolean {
  return spentDecoded + decodedBytes > IMAGES_RESPONSE_MAX_BYTES
    || spentEncoded + encodedBytes > IMAGES_RESPONSE_MAX_BYTES;
}

function xaiImageOutputTooLarge(): Response {
  return formatErrorResponse(
    502,
    "upstream_error",
    `xAI image generation output too large (exceeded ${IMAGES_RESPONSE_MAX_BYTES} bytes)`,
  );
}

function xaiImageDownloadFailed(): Response {
  return formatErrorResponse(502, "upstream_error", "xAI image download failed");
}

function xaiImageAuthMissing(): Response {
  return formatErrorResponse(
    400,
    "invalid_request_error",
    "xAI Imagine relay is enabled but no usable Grok CLI OAuth token or xAI API key was found. "
    + "Run `ocx login xai` or set an xAI API key. The request was not forwarded to ChatGPT.",
  );
}

/** Test seam: inject a pinned HTTPS GET so relay tests never open a real socket. */
let xaiResultPinnedDownload: PinnedDownloadFn | undefined;

export function setXaiResultPinnedDownloadForTests(fn: PinnedDownloadFn | undefined): void {
  xaiResultPinnedDownload = fn;
}

/**
 * Race a promise against an abort signal. If the signal aborts first, reject
 * immediately — our code stops awaiting the underlying operation even though
 * the HTTP request behind it may still complete. Used to make the non-cancellable
 * OAuth refresh chain responsive to client cancellation and deadline expiry.
 */
function abortableRace<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => { signal.removeEventListener("abort", onAbort); resolve(val); },
      (err) => { signal.removeEventListener("abort", onAbort); reject(err); },
    );
  });
}

async function tryCcaImageGeneration(
  body: unknown,
  config: OcxConfig,
  logCtx: RequestLogContext,
  signal: AbortSignal,
  endpoint: ImagesEndpoint,
  admission: DataPlaneAdmission | undefined,
  strictModel: boolean,
): Promise<Response | undefined> {
  if (endpoint !== "generations") return undefined;
  const provider = config.providers?.["google-antigravity"];
  if (!provider || provider.disabled) return undefined;
  const unsupported = providerCapabilityError("google-antigravity", provider);
  if (unsupported) return providerCapabilityRefusal(unsupported);

  if (strictModel) {
    const requested = requestedImageSelector(body);
    if (!requested || requested !== CCA_IMAGE_MODEL) {
      return strictImageModelMismatchError(requested, CCA_IMAGE_MODEL);
    }
  }

  // The destination is decided here, not by the caller: this branch always
  // bills Antigravity for CCA_IMAGE_MODEL whatever the body named. That is the
  // pair a scoped key is held to.
  const denial = admissionScopeDenial(config, admission, requestedImageSelector(body), {
    providerName: "google-antigravity",
    modelId: CCA_IMAGE_MODEL,
  });
  if (denial) return denial;

  const prompt = (body as { prompt?: unknown })?.prompt;
  if (typeof prompt !== "string" || !prompt.trim()) {
    return formatErrorResponse(400, "invalid_request_error", "prompt is required and must not be empty");
  }

  const nRaw = (body as { n?: unknown })?.n;
  if (nRaw !== undefined && nRaw !== null) {
    const n = typeof nRaw === "number" ? nRaw : Number(nRaw);
    if (!Number.isInteger(n) || n !== 1) {
      return formatErrorResponse(400, "invalid_request_error", "CCA image generation supports n=1 only");
    }
  }

  // Create the deadline before credential resolution so the timeout covers
  // OAuth token refresh and project discovery, not just the upstream fetch.
  const timeoutMs = config.images?.timeoutMs ?? IMAGES_UPSTREAM_TIMEOUT_MS;
  const linkedSignal = signalWithTimeout(timeoutMs, signal);
  let token: string;
  try {
    // Race the OAuth refresh against the deadline signal. getValidAccessToken
    // chains through 4 layers (resolveAccessSnapshotForAccount →
    // refreshAndPersistAccessToken → refreshGenericAccountWithLock →
    // def.refresh()) that do HTTP calls without accepting a signal. Rather than
    // threading signal through the entire chain, race the whole call against
    // linkedSignal: when the signal aborts we stop awaiting and surface the
    // cancellation immediately instead of hanging on the refresh HTTP call.
    token = await abortableRace(getValidAccessToken("google-antigravity"), linkedSignal.signal);
  } catch (err) {
    linkedSignal.cleanup();
    // abortableRace rejects immediately when the signal fires, so client
    // cancellation and deadline expiry surface here. Parent abort propagates
    // into the linked signal, so check parent first (499) before the linked
    // signal (504).
    if (signal.aborted) {
      return formatErrorResponse(499, "client_closed_request", "CCA image request canceled by client");
    }
    if (linkedSignal.signal.aborted) {
      return formatErrorResponse(504, "upstream_error", "CCA image generation timed out during authentication");
    }
    if (err instanceof OAuthAccountPausedError) {
      return formatErrorResponse(403, "permission_error", err.message);
    }
    // Missing/revoked credential → 401 (re-login required); transient refresh/network → 502.
    const errName = err instanceof Error ? err.name : "";
    if (errName === "OAuthLoginRequiredError") {
      return formatErrorResponse(401, "invalid_request_error", "Google Antigravity login required: run 'ocx login google-antigravity'");
    }
    return formatErrorResponse(502, "upstream_error", "CCA image generation failed: OAuth token refresh failed");
  }
  const project = getOAuthCredentialProjectId("google-antigravity");
  if (!project) {
    linkedSignal.cleanup();
    return formatErrorResponse(
      400,
      "invalid_request_error",
      "Antigravity requires a discovered Cloud Code Assist project id (re-run `ocx login google-antigravity`).",
    );
  }

  logCtx.provider = "google-antigravity";
  logCtx.model = CCA_IMAGE_MODEL;

  // Pin to the registry endpoint — never use a config-level baseUrl override for OAuth token transmission.
  const registryEntry = getProviderRegistryEntry("google-antigravity");
  const baseUrl = registryEntry?.baseUrl ?? "https://daily-cloudcode-pa.googleapis.com";
  const envelope = {
    model: CCA_IMAGE_MODEL,
    userAgent: "antigravity",
    requestType: "agent",
    project,
    requestId: `agent-${crypto.randomUUID()}`,
    request: {
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { responseModalities: ["TEXT", "IMAGE"] },
      sessionId: `ocx-img-${crypto.randomUUID().slice(0, 8)}`,
    },
  };
  let upstream: Response;
  try {
    try {
      upstream = await fetch(`${baseUrl}/v1internal:generateContent`, {
        method: "POST",
        redirect: "manual",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${token}`,
          "User-Agent": ANTIGRAVITY_REQUEST_UA,
        },
        body: JSON.stringify(envelope),
        signal: linkedSignal.signal,
      });
    } catch (err) {
      if (signal.aborted) return formatErrorResponse(499, "client_closed_request", "CCA image request canceled by client");
      if (err instanceof Error && err.name === "TimeoutError") {
        return formatErrorResponse(504, "upstream_error", "CCA image generation timed out");
      }
      // Network/DNS/runtime errors may embed the request URL or headers verbatim
      // (e.g. "fetch failed: https://…/v1internal:generateContent"). The token
      // lives in an Authorization header, not in the URL, but sanitize defensively
      // so no upstream-rejected credential or query param can reach the client,
      // and strip the internal base URL host from the surfaced message.
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg = sanitizeUpstreamErrorText(rawMsg).replace(
        /https?:\/\/[^\s"'<>]+/gi,
        "[upstream-url]",
      );
      return formatErrorResponse(502, "upstream_error", `CCA image generation failed: ${safeMsg}`);
    }

    // Stream the upstream body with a bounded reader so an oversized or malicious
    // response is rejected mid-stream rather than after a full arrayBuffer() allocation.
    let payload: Uint8Array;
    try {
      const reader = upstream.body?.getReader();
      if (!reader) {
        return formatErrorResponse(502, "upstream_error", "CCA image response had no body");
      }
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > IMAGES_RESPONSE_MAX_BYTES) {
            await reader.cancel().catch(() => {});
            return formatErrorResponse(502, "upstream_error", `CCA image response too large (exceeded ${IMAGES_RESPONSE_MAX_BYTES} bytes)`);
          }
          chunks.push(value);
        }
      } finally {
        try { await reader.cancel(); } catch { /* ignore */ }
        reader.releaseLock();
      }
      payload = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        payload.set(chunk, offset);
        offset += chunk.byteLength;
      }
    } catch (err) {
      // Body-read timeout/abort: when CCA returns headers then stalls, the linked
      // signal's timeout aborts reader.read(), which rejects here. The rejection
      // often surfaces as AbortError (not TimeoutError), so distinguish by signal
      // state, not error name. Parent abort propagates into the linked signal, so
      // check the parent first: parent abort → 499 (client cancelled); linked-only
      // abort → 504 (upstream stall); anything else → 502 body-read failure.
      if (signal.aborted) {
        return formatErrorResponse(499, "client_closed_request", "CCA image request canceled by client");
      }
      if (linkedSignal.signal.aborted) {
        return formatErrorResponse(504, "upstream_error", "CCA image response timed out during body read");
      }
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg = sanitizeUpstreamErrorText(rawMsg).replace(/https?:\/\/[^\s"'<>]+/gi, "[upstream-url]");
      return formatErrorResponse(502, "upstream_error", `CCA image body read failed: ${safeMsg}`);
    }

    if (!upstream.ok) {
      // Preserve auth/rate-limit and other permanent 4xx signals so callers can
      // distinguish retryable from permanent failures. Remaining 5xx collapse to 502.
      const text = new TextDecoder().decode(payload);
      const safeMsg = safeAntigravityHttpErrorMessage(upstream.status, text);
      if (upstream.status >= 400 && upstream.status < 500) {
        return formatErrorResponse(upstream.status, "upstream_error", safeMsg);
      }
      return formatErrorResponse(502, "upstream_error", safeMsg);
    }

    let json: Record<string, unknown>;
    try {
      json = JSON.parse(new TextDecoder().decode(payload)) as Record<string, unknown>;
    } catch {
      return formatErrorResponse(502, "upstream_error", "CCA image response was not valid JSON");
    }
    const resp = (json.response ?? json) as {
      candidates?: { content?: { parts?: { inlineData?: { mimeType?: string; data?: string }; text?: string }[] }; finishReason?: string }[];
      promptFeedback?: { blockReason?: string };
    };
    // Safety blocks are permanent for the same prompt — return 400 (non-retryable)
    // instead of 502 (which codex retries up to 5 times, wasting paid quota on a
    // prompt that will never succeed). Two blocking signals exist in the Gemini
    // API: promptFeedback.blockReason (prompt rejected before generation) and
    // candidate.finishReason (generation cut off by a content filter).
    const blockReason = resp.promptFeedback?.blockReason;
    if (typeof blockReason === "string" && blockReason.trim()) {
      return formatErrorResponse(400, "invalid_request_error", `CCA image generation blocked by safety filter (promptFeedback.blockReason: ${blockReason})`);
    }
    const candidate = resp.candidates?.[0];
    const finishReason = candidate?.finishReason;
    if (typeof finishReason === "string" && CCA_BLOCKING_FINISH_REASONS.has(finishReason)) {
      return formatErrorResponse(400, "invalid_request_error", `CCA image generation blocked by safety filter (finishReason: ${finishReason})`);
    }
    const parts = candidate?.content?.parts;
    if (!Array.isArray(parts)) {
      return formatErrorResponse(502, "upstream_error", "CCA image response had no valid parts array");
    }
    const images: { b64_json: string }[] = [];
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      const data = part.inlineData?.data;
      if (typeof data !== "string" || data.length === 0) continue;
      if (data.length > MAX_ENCODED_BYTES_PER_IMAGE) {
        return formatErrorResponse(502, "upstream_error", "CCA image payload exceeds per-image size cap");
      }
      try {
        decodeValidatedImageBase64(data);
      } catch {
        return formatErrorResponse(502, "upstream_error", "CCA image payload failed base64/magic validation");
      }
      images.push({ b64_json: data });
    }
    if (images.length === 0) {
      return formatErrorResponse(502, "upstream_error", "CCA image model returned no image data");
    }
    // Only `{created, data:[{b64_json}]}` is returned — no token, projectId, or
    // upstream metadata leak through. The Authorization header is consumed by the
    // fetch above and never copied onto this Response.
    return new Response(JSON.stringify({ created: Math.floor(Date.now() / 1000), data: images }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        ...(strictModel ? { [STRICT_IMAGE_MODEL_RESPONSE_HEADER]: CCA_IMAGE_MODEL } : {}),
      },
    });
  } finally {
    linkedSignal.cleanup();
  }
}

/**
 * Codex's client-side image_gen POSTs here. When the Grok Imagine bridge is
 * opted in, send that request to api.x.ai instead of ChatGPT.
 */
async function handleXaiImageRelay(
  body: unknown,
  config: OcxConfig,
  found: NonNullable<ReturnType<typeof findXaiProvider>>,
  logCtx: RequestLogContext,
  signal: AbortSignal | undefined,
  endpoint: ImagesEndpoint,
  admission: DataPlaneAdmission | undefined,
  strictModel: boolean,
): Promise<Response> {
  const bridgeModel = config.images?.bridgeModel ?? XAI_DEFAULT_IMAGE_MODEL;
  if (strictModel) {
    const requested = requestedImageSelector(body);
    if (!requested || requested !== bridgeModel) {
      return strictImageModelMismatchError(requested, bridgeModel);
    }
  }
  // The bridge sends this request to the configured xAI provider and the bridge
  // model regardless of the selector in the body, so that is what the key is
  // checked against.
  const denial = admissionScopeDenial(config, admission, requestedImageSelector(body), {
    providerName: found.name,
    modelId: bridgeModel,
  });
  if (denial) return denial;
  const obj = body && typeof body === "object" && !Array.isArray(body)
    ? body as Record<string, unknown>
    : {};
  const prompt = typeof obj.prompt === "string" ? obj.prompt
    : typeof obj.input === "string" ? obj.input
    : "";
  if (!prompt.trim()) {
    return formatErrorResponse(400, "invalid_request_error", "image generation requires a prompt");
  }
  const n = typeof obj.n === "number" && Number.isFinite(obj.n) ? Math.max(1, Math.min(4, Math.floor(obj.n))) : 1;
  const size = typeof obj.size === "string" ? obj.size : undefined;
  const quality = typeof obj.quality === "string" ? obj.quality : undefined;
  const aspectRatio = typeof obj.aspect_ratio === "string" ? obj.aspect_ratio : undefined;
  let imageUrl: string | undefined;
  let imageUrls: string[] | undefined;
  if (endpoint === "edits") {
    // Every supplied source must be a usable URL: silently dropping one would buy an edit
    // missing an image the caller sent. xAI takes a public https URL or a base64 image data URL;
    // an explicit null counts as supplied.
    const collected = collectXaiEditSources(obj);
    if (collected.unusable) return formatErrorResponse(400, "invalid_request_error", "xAI image edits need every image as a URL");
    if (collected.oversized) return formatErrorResponse(400, "invalid_request_error", "xAI image edit inline data exceeds the size limit");
    // Same rule as callXaiImages: duplicates collapse first, then the five-source limit applies.
    if (collected.sources.length > XAI_MAX_EDIT_IMAGES) return formatErrorResponse(400, "invalid_request_error", "xAI image edits accept at most 5 images");
    [imageUrl, ...imageUrls] = collected.sources;
    if (!imageUrl) return formatErrorResponse(400, "invalid_request_error", "image edits require an image URL");
  }
  const timeoutMs = config.images?.timeoutMs ?? IMAGES_UPSTREAM_TIMEOUT_MS;
  const linkedSignal = signalWithTimeout(timeoutMs, signal);
  try {
    let token: string | undefined;
    try {
      token = await abortableRace(resolveXaiImageAuthToken(found.provider), linkedSignal.signal);
    } catch {
      if (signal?.aborted) {
        return formatErrorResponse(499, "client_closed_request", `image ${endpoint} request canceled by client`);
      }
      if (linkedSignal.signal.aborted) {
        return formatErrorResponse(504, "upstream_error", `xAI image ${endpoint} timed out during authentication`);
      }
      return xaiImageAuthMissing();
    }
    if (!token) return xaiImageAuthMissing();
    logCtx.provider = "xai";
    logCtx.model = bridgeModel;
    const result = await callXaiImages(
      {
        prompt,
        model: bridgeModel,
        n,
        size,
        quality,
        aspectRatio,
        imageUrl,
        imageUrls,
      },
      { baseUrl: "https://api.x.ai/v1", token },
      linkedSignal.signal,
      timeoutMs,
    );
    const data: Array<{ b64_json: string }> = [];
    let spentDecoded = 0;
    let spentEncoded = 0;
    for (const img of result.images) {
      if (typeof img.b64_json === "string" && img.b64_json) {
        const encodedBytes = img.b64_json.length;
        if (encodedBytes > MAX_ENCODED_BYTES_PER_IMAGE) {
          return formatErrorResponse(502, "upstream_error", "xAI image payload exceeds per-image size cap");
        }
        try {
          decodeValidatedImageBase64(img.b64_json);
        } catch {
          return formatErrorResponse(502, "upstream_error", "xAI image payload failed base64/magic validation");
        }
        const decodedBytes = decodedBytesFromBase64(img.b64_json);
        if (wouldExceedRelayBudget(spentDecoded, spentEncoded, decodedBytes, encodedBytes)) {
          return xaiImageOutputTooLarge();
        }
        data.push({ b64_json: img.b64_json });
        spentDecoded += decodedBytes;
        spentEncoded += encodedBytes;
        continue;
      }
      if (typeof img.url !== "string" || !img.url) continue;
      const remaining = remainingRelayDecodedBytes(spentDecoded, spentEncoded);
      if (remaining <= 0) return xaiImageOutputTooLarge();
      let fetched: Response;
      try {
        fetched = await fetchPublicHttpsImage(img.url, {
          signal: linkedSignal.signal,
          pinnedDownload: xaiResultPinnedDownload,
          maxBytes: remaining,
        });
      } catch (err) {
        if (signal?.aborted || linkedSignal.signal.aborted) throw err;
        return xaiImageDownloadFailed();
      }
      const observed = await readImageResponseBytes(fetched, {
        maxBytes: remaining,
        signal: linkedSignal.signal,
      });
      if (observed.oversized) return xaiImageOutputTooLarge();
      if (observed.bytes.byteLength === 0) continue;
      if (!sniffImageExtension(observed.bytes)) return xaiImageDownloadFailed();
      const decodedBytes = observed.bytes.byteLength;
      const b64 = Buffer.from(observed.bytes).toString("base64");
      if (wouldExceedRelayBudget(spentDecoded, spentEncoded, decodedBytes, b64.length)) {
        return xaiImageOutputTooLarge();
      }
      data.push({ b64_json: b64 });
      spentDecoded += decodedBytes;
      spentEncoded += b64.length;
    }
    if (data.length === 0) {
      return formatErrorResponse(502, "upstream_error", "xAI image generation returned no usable images");
    }
    return new Response(JSON.stringify({ created: Math.floor(Date.now() / 1000), data }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        ...(strictModel ? { [STRICT_IMAGE_MODEL_RESPONSE_HEADER]: bridgeModel } : {}),
      },
    });
  } catch (err) {
    if (signal?.aborted) {
      return formatErrorResponse(499, "client_closed_request", `image ${endpoint} request canceled by client`);
    }
    if (linkedSignal.signal.aborted || (err instanceof Error && err.name === "TimeoutError")) {
      return formatErrorResponse(504, "upstream_error", `xAI image ${endpoint} timed out`);
    }
    const status = typeof err === "object" && err && "status" in err && typeof (err as { status: unknown }).status === "number"
      ? (err as { status: number }).status
      : 502;
    const message = err instanceof Error ? err.message : String(err);
    const safeMessage = sanitizeUpstreamErrorText(message).replace(
      /https?:\/\/[^\s"'<>]+/gi,
      "[upstream-url]",
    );
    return formatErrorResponse(
      status >= 400 && status < 600 ? status : 502,
      "upstream_error",
      `xAI image ${endpoint} failed: ${safeMessage}`,
    );
  } finally {
    linkedSignal.cleanup();
  }
}

export async function handleImages(
  req: Request,
  config: OcxConfig,
  endpoint: ImagesEndpoint,
  logCtx: RequestLogContext,
  turnAdmissionLease?: AdmissionLease,
  admission?: DataPlaneAdmission,
): Promise<Response> {
  const rawStrictHeader = req.headers.get(STRICT_IMAGE_MODEL_HEADER);
  if (rawStrictHeader !== null && rawStrictHeader.trim() !== "1") {
    return formatErrorResponse(400, "invalid_request_error", `Invalid ${STRICT_IMAGE_MODEL_HEADER} header.`);
  }
  const strictModel = rawStrictHeader !== null;
  // The standalone bridge destination is selected by configuration before reading the body.
  // An explicit provider owns its route, including its own validation errors.
  let xai;
  try { xai = resolveStandaloneXaiImageBridgeTarget(config)?.provider; }
  catch (error) {
    if (error instanceof ProviderCapabilityError) return providerCapabilityRefusal(error);
    throw error;
  }
  const configuredLimit = resolveInboundBodyLimitBytes(config.maxInboundBodyBytes);
  const fixedEditLimit = !!xai && endpoint === "edits" && configuredLimit >= XAI_EDIT_MAX_REQUEST_BYTES;
  const bodyLimit = fixedEditLimit ? XAI_EDIT_MAX_REQUEST_BYTES : configuredLimit;
  let body: unknown;
  try {
    body = await readJsonRequestBody(req, undefined, bodyLimit);
  } catch (err) {
    return decodeRequestErrorResponse(err, "images", fixedEditLimit ? "xai-edit" : undefined);
  }
  const model = (body as { model?: unknown } | null)?.model;
  if (typeof model === "string" && model) logCtx.model = model;
  const relaySelector = requestedImageSelector(body);
  if (strictModel && !relaySelector) {
    return formatErrorResponse(
      400,
      "invalid_request_error",
      "Strict image model enforcement requires an explicit model ID.",
    );
  }

  if (xai) return handleXaiImageRelay(body, config, xai, logCtx, req.signal, endpoint, admission, strictModel);
  const candidates = selectImagesProvider(config);
  if (candidates.unsupported && !candidates.forwardCandidates.length) return providerCapabilityRefusal(candidates.unsupported);
  if (candidates.error && (config.images?.provider !== undefined || !candidates.paused)) {
    return formatErrorResponse(candidates.paused ? 403 : 400, candidates.paused ? "permission_error" : "invalid_request_error", candidates.error);
  }
  const explicitKeyedProvider = config.images?.provider !== undefined && candidates.keyed !== undefined;
  // Admission bearer is valid proxy auth (requireApiAuth already passed) but must never be
  // forwarded as OpenAI ChatGPT credentials. Pool replaces it with a stored credential;
  // Direct would consume the caller bearer, so only Direct becomes ineligible.
  let callerBearerMayBeForwarded = true;
  if (!explicitKeyedProvider) {
    try { validateForwardAdmissionCredential(req.headers, config); }
    catch (err) {
      if (err instanceof ForwardAdmissionCredentialError) {
        callerBearerMayBeForwarded = false;
      } else {
        throw err;
      }
    }
  }

  // Both relay branches copy the body upstream, so the destination is the
  // provider chosen in that branch and the model the caller named. A scoped key
  // is checked against each forward destination BEFORE any stored credential is
  // resolved, refreshed or leased, so a forbidden destination spends nothing.
  let forwardScopeDenial: Response | undefined;
  const eligibleForwardCandidates = candidates.forwardCandidates.filter(candidate => {
    if (!callerBearerMayBeForwarded && candidate.accountMode === "direct") return false;
    const denial = admissionScopeDenial(config, admission, relaySelector, {
      providerName: candidate.providerName,
      modelId: relaySelector,
    });
    if (denial) forwardScopeDenial ??= denial;
    return denial === undefined;
  });
  const canUseOpenAiForward = eligibleForwardCandidates.length > 0;

  if (!canUseOpenAiForward && !candidates.keyed) {
    if (candidates.unsupported) return providerCapabilityRefusal(candidates.unsupported);
    const ccaResponse = await tryCcaImageGeneration(body, config, logCtx, req.signal, endpoint, admission, strictModel);
    if (ccaResponse) return ccaResponse;
    if (forwardScopeDenial) return forwardScopeDenial;
    if (candidates.paused) {
      return formatErrorResponse(403, "permission_error", candidates.error ?? new ProviderApiKeyPausedError().message);
    }
    // 400, not 5xx: codex retries every 5xx up to 5 total attempts, and this is a permanent
    // configuration state that must surface on the first attempt.
    return formatErrorResponse(
      400,
      "invalid_request_error",
      "Built-in image generation needs an OpenAI upstream (ChatGPT login or an OpenAI API-key provider) "
      + "or a logged-in Google Antigravity (Cloud Code Assist) provider, "
      + "but none is configured in opencodex. Add a provider or disable the tool with `codex features disable image_generation`.",
    );
  }

  // Resolve forward auth first; failures are captured, not returned, so a configured keyed
  // provider can still serve the request (e.g. every pool account cooling down must not
  // 429 image_gen while api.openai.com sits idle).
  let forward: Awaited<ReturnType<typeof resolveFirstUsableOpenAiSidecar>>;
  let forwardAuthError: Response | undefined;
  if (canUseOpenAiForward) {
    try {
      forward = await resolveFirstUsableOpenAiSidecar(eligibleForwardCandidates, req.headers, config, {
        beginCodexAccountSelection: codexAccountSelectionForTurn(turnAdmissionLease),
      });
      if (forward) logCtx.provider = formatCodexProviderForLog(forward.providerName, codexLogAccountId(forward.authContext), config);
    } catch (err) {
      if (err instanceof CodexInstallationIdUnavailableError) {
        forwardAuthError = formatErrorResponse(503, "server_busy", err.message);
      } else if (err instanceof CodexAccountCooldownError) {
        forwardAuthError = cooldownErrorResponse(err);
      } else if (err instanceof CodexMainProfileDrainingError) {
        forwardAuthError = codexMainProfileDrainingResponse();
      } else if (err instanceof CodexThreadAffinityExpiredError) {
        forwardAuthError = formatErrorResponse(409, "invalid_request_error", "Codex thread account affinity expired; start a new session");
      } else if (err instanceof CodexAuthContextError) {
        console.error("[images] Pool credential failed; reauthentication required");
        forwardAuthError = formatErrorResponse(401, "authentication_error", "Selected Codex account needs reauthentication");
      } else if (err instanceof CodexModelAvailabilityError) {
        forwardAuthError = codexModelAvailabilityErrorResponse(err);
      } else if (err instanceof CodexPoolAuthenticationError) {
        forwardAuthError = codexSidecarPoolErrorResponse(err);
      } else if (err instanceof TypeError) {
        // The sidecar releases any acquired probe lease if credential materialization fails.
        return formatErrorResponse(500, "internal_error", "image generation request failed forward credential validation");
      } else {
        throw err;
      }
    }
  }

  let headers = new Headers({ "content-type": "application/json" });
  const releaseForwardProbe = (): void => {
    try { forward?.releaseProbeLease?.(); }
    catch { console.error("[images] Failed to release probe lease"); }
  };
  let url: string;
  let recordKeyFailure = (_status: 401 | 429, _retryAfter: string | null) => {};
  // Each branch is re-checked as it is entered: the forward check is defence in
  // depth for the pre-filter above, and the keyed check runs before a key
  // rotation is committed.
  if (forward) {
    const denial = admissionScopeDenial(config, admission, relaySelector, {
      providerName: forward.providerName,
      modelId: relaySelector,
    });
    if (denial) {
      releaseForwardProbe();
      return denial;
    }
    const { provider } = forward;
    try {
      headers = mergeCodexSelectedHeaders({ "content-type": "application/json", ...resolveProviderHeaders(provider.headers) }, forward.headers);
      const routing = req.headers.get("x-openai-account-routing-override");
      const callerAuth = req.headers.get("authorization");
      if (forward.authContext.kind === "main" && callerAuth && headers.get("authorization") === callerAuth && routing) {
        headers.set("x-openai-account-routing-override", routing);
      }
      assertImagesUpstreamAuthorization(headers, config);
    } catch {
      releaseForwardProbe();
      return formatErrorResponse(500, "internal_error", "image generation request failed forward credential validation");
    }
    // The ChatGPT codex backend takes bare paths (matches the adapter's `${baseUrl}/responses`).
    url = `${provider.baseUrl}/images/${endpoint}`;
  } else if (forwardAuthError) {
    if (candidates.unsupported) return providerCapabilityRefusal(candidates.unsupported);
    // Before surfacing the OpenAI auth failure, try CCA — the user may have a
    // valid Google Antigravity login even though their OpenAI pool is broken.
    const ccaResponse = await tryCcaImageGeneration(body, config, logCtx, req.signal, endpoint, admission, strictModel);
    if (ccaResponse) return ccaResponse;
    // No CCA either: a configured OpenAI pool mode owns its authentication failure.
    // Do not hide a broken/expired pool behind separately billed API-key image generation.
    return forwardAuthError;
  } else if (candidates.keyed) {
    const { providerName } = candidates.keyed;
    const denial = admissionScopeDenial(config, admission, relaySelector, {
      providerName,
      modelId: relaySelector,
    });
    if (denial) return denial;
    // The keyed image path builds its own URL and Authorization header and never enters
    // handleResponses, so the pre-dispatch key pick happens here.
    //
    // Two things about the placement. It stays INSIDE this branch because higher up it would
    // also run for requests ChatGPT forward goes on to serve, spending a rotation on a path
    // that never used the key. And the header is rebuilt from the returned route rather than
    // from candidates.keyed.apiKey, which is a snapshot resolved earlier: reusing it would
    // send the OLD key while the picker had already persisted the new one.
    //
    // Transport variant: this branch reads `provider.baseUrl` and `provider.headers` to build
    // the URL and the request, and it comes back with the credential already resolved.
    let warmKeyProvider;
    let currentKeyProvider;
    try {
      warmKeyProvider = selectProactiveApiKeyTransport(config, providerName, candidates.keyed.provider);
      currentKeyProvider = warmKeyProvider ?? resolveCurrentProviderApiKeyTransport(
        config,
        providerName,
        { ...candidates.keyed.provider, _apiKeyAttempt: undefined },
      );
      if (isProviderApiKeyPaused(currentKeyProvider ?? config.providers[providerName])) {
        throw new ProviderApiKeyPausedError();
      }
    } catch (error) {
      if (error instanceof ProviderApiKeyPausedError) {
        if (config.images?.provider === undefined) {
          const ccaResponse = await tryCcaImageGeneration(body, config, logCtx, req.signal, endpoint, admission, strictModel);
          if (ccaResponse) return ccaResponse;
        }
        return formatErrorResponse(403, "permission_error", error.message);
      }
      if (error instanceof OAuthAccountPausedError) {
        return formatErrorResponse(403, "permission_error", error.message);
      }
      const refusal = requestPacingOverloadResponse(error);
      if (refusal) return refusal;
      throw error;
    }
    const provider = currentKeyProvider;
    if (!provider || !provider.apiKey?.trim()) {
      return formatErrorResponse(
        500,
        "configuration_error",
        `image generation selected an API key for "${providerName}" that cannot be resolved`,
      );
    }
    recordKeyFailure = (status, retryAfter) => { recordDistributedKeyFailure(config, providerName, provider._apiKeyAttempt, status, Date.now(), retryAfter); };
    // No fall back to the earlier snapshot once a pick has happened. The picker COMMITS its
    // choice before returning, so if the chosen reference will not resolve -- revoked keychain
    // entry, unset env var -- sending the previous key would authenticate a non-idempotent
    // POST with a credential the config no longer considers active, and the previous key is
    // the one that was cooling. Fail loudly instead.
    const apiKey = provider.apiKey;
    try {
      for (const [name, value] of Object.entries(resolveProviderHeaders(provider.headers))) headers.set(name, value);
      headers.set("authorization", `Bearer ${apiKey}`);
      assertImagesUpstreamAuthorization(headers, config);
    } catch {
      return formatErrorResponse(500, "internal_error", "image generation request failed forward credential validation");
    }
    logCtx.provider = providerName;
    // Keyed providers tolerate baseUrl with or without /v1 (mirrors openai-responses.ts).
    url = `${provider.baseUrl.replace(/\/v1\/?$/, "")}/v1/images/${endpoint}`;
  } else {
    if (candidates.unsupported) return providerCapabilityRefusal(candidates.unsupported);
    // No usable OpenAI credential — try CCA before giving up.
    const ccaResponse = await tryCcaImageGeneration(body, config, logCtx, req.signal, endpoint, admission, strictModel);
    if (ccaResponse) return ccaResponse;
    if (candidates.paused) {
      return formatErrorResponse(403, "permission_error", candidates.error ?? new ProviderApiKeyPausedError().message);
    }
    return formatErrorResponse(
      401,
      "authentication_error",
      "image generation relay needs ChatGPT auth (Authorization header) or an OpenAI API-key provider",
    );
  }

  if (req.signal.aborted) {
    releaseForwardProbe();
    return formatErrorResponse(499, "client_closed_request", `image ${endpoint} request canceled by client`);
  }

  const timeoutMs = config.images?.timeoutMs ?? IMAGES_UPSTREAM_TIMEOUT_MS;
  const linkedSignal = signalWithTimeout(timeoutMs, req.signal);
  const sidecarExit = sidecarEnter("images");
  let upstreamResponse: Response | undefined;
  try {
    // Images POSTs create paid, non-idempotent work. One fetch only: no reset retry without a
    // source-proven idempotency contract.
    upstreamResponse = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(isolateCodexPoolClientMetadata(
        body, forward?.authContext.kind === "pool" ? forward.authContext.chatgptAccountId : undefined,
      )),
      signal: linkedSignal.signal,
      // Do not follow a cross-origin 3xx while carrying Codex credentials. Bun strips
      // `Authorization` across origins but forwards nonstandard headers, so
      // `chatgpt-account-id`, `session_id`, and `x-codex-turn-metadata` would reach the
      // redirect target. Verified with a two-server probe. The Responses path and native
      // compact already set this; the credential-bearing sidecars did not.
      redirect: "manual",
    });
    if ((upstreamResponse.status === 401 || upstreamResponse.status === 429) && !isNonReplayableResponse(upstreamResponse)) {
      recordKeyFailure(upstreamResponse.status, upstreamResponse.headers.get("retry-after"));
    }
    noteArrivedRejection(forward?.authContext, upstreamResponse.status);
    const observed = await readImageResponseBytes(upstreamResponse, {
      maxBytes: IMAGES_RESPONSE_MAX_BYTES,
      signal: linkedSignal.signal,
    });
    if (observed.oversized) {
      forward?.recordOutcome?.(upstreamResponse.status);
      return formatErrorResponse(
        502,
        "upstream_error",
        `image ${endpoint} response too large (exceeded ${IMAGES_RESPONSE_MAX_BYTES} bytes)`,
      );
    }
    const relayHeaders: Record<string, string> = {};
    const contentType = upstreamResponse.headers.get("content-type");
    if (contentType) relayHeaders["content-type"] = contentType;
    const imageRequestId = upstreamResponse.headers.get("x-codex-imagegen-request-id");
    if (imageRequestId && /^[A-Za-z0-9._~:+/=-]{1,256}$/.test(imageRequestId)) relayHeaders["x-codex-imagegen-request-id"] = imageRequestId;
    if (strictModel && relaySelector && upstreamResponse.ok) {
      relayHeaders[STRICT_IMAGE_MODEL_RESPONSE_HEADER] = relaySelector;
    }
    // Usage is captured from the already bounded bytes only for complete successful JSON.
    // The response below still relays those bytes untouched; extraction is best-effort and
    // must never turn a successful generation into an error.
    if (/^(?:application\/json|[^/\s]+\/[^/\s]+\+json)$/i.test(contentType?.split(";")[0]?.trim() ?? "")
      && upstreamResponse.status >= 200 && upstreamResponse.status < 300
      && upstreamResponse.body !== null && !req.signal.aborted && !linkedSignal.signal.aborted) {
      const observation = imageResponseUsageObservationFromBytes(observed.bytes);
      if (observation) {
        if ("usage" in observation) {
          logCtx.usage = observation.usage;
          logCtx.usageWireParsed = true;
        } else {
          logCtx.usageTotalOnlyTokens = observation.totalTokens;
        }
      }
    }
    // Fetch represents 204/205/304 responses with a null body. Preserve that
    // invariant: constructing those statuses with even an empty Uint8Array throws.
    const relayBody = upstreamResponse.body === null ? null : observed.bytes;
    const relayResponse = new Response(relayBody, {
      status: upstreamResponse.status,
      headers: relayHeaders,
    });
    forward?.recordOutcome?.(upstreamResponse.status);
    return relayResponse;
  } catch (err) {
    // Client cancel first: it aborts the linked signal too, and must not be logged as an
    // upstream failure (499 maps to client_closed_request in the request log).
    if (req.signal.aborted) {
      // No upstream outcome is recorded for a client cancel, so a recovery probe
      // lease taken by the selected Pool account must be returned explicitly.
      releaseForwardProbe();
      return formatErrorResponse(499, "client_closed_request", `image ${endpoint} request canceled by client`);
    }
    if (err instanceof CodexInstallationIdUnavailableError) {
      releaseForwardProbe();
      return formatErrorResponse(503, "server_busy", err.message);
    }
    if (linkedSignal.signal.aborted || (err instanceof Error && err.name === "TimeoutError")) {
      forward?.recordOutcome?.("timeout");
      // codex retries 5xx up to 4 more times; a retried 504 is acceptable for a transient hang.
      return formatErrorResponse(504, "upstream_error", `image ${endpoint} upstream timed out`);
    }
    forward?.recordOutcome?.("connect_error");
    return formatErrorResponse(
      502,
      "upstream_error",
      `image ${endpoint} relay failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    sidecarExit();
    linkedSignal.cleanup();
    // If cancellation won before readImageResponseBytes attached its reader, the
    // response still owns an upstream body/socket. Consumed or locked bodies are
    // already owned by the reader and need no second cancellation.
    cancelUnlockedResponseBody(upstreamResponse);
  }
}
