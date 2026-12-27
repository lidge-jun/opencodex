import { openCodeZenGeminiEndpoint } from "../types/opencode-zen";
import type {
  AdapterFetchContext,
  AdapterReasoningLog,
  AdapterRequest,
  IncomingMeta,
  ProviderAdapter,
} from "./base";
import {
  debugDroppedFrame,
  debugProviderDiagnosticLazy,
} from "../lib/debug";
import { openCodeGoGeminiEndpoint } from "../types/opencode-go";
import { resolveProviderHeaders } from "../providers/provider-header-resolve";
import { withProviderFailureFacts } from "../lib/failure-detail";
import {
  createImageBudget,
  materializeInlineImage,
  MAX_ENCODED_BYTES_PER_IMAGE,
  artifactHttpUrl,
} from "../images/artifacts";
import type {
  AdapterEvent,
  OcxParsedRequest,
  OcxProviderConfig,
  OcxProviderOpaqueToolCallMetadata,
  OcxUsage,
} from "../types";
import { contentPartsToText } from "./image";
import {
  bindVertexRequestAuthority,
  GCP_CREDENTIAL_MARKER_PREFIX,
  gcpCredentialMarkerAccount,
  getVertexAccessTokenWithAuthority,
} from "../lib/gcp-adc";
import { rateLimitRetryPolicyFor } from "../providers/key-failover";
import {
  isProviderApiKeyPaused,
  ProviderApiKeyPausedError,
} from "../providers/api-key-pause";
import {
  fetchAntigravityWithRetry,
  fetchVertexWithRetry,
  GOOGLE_HOSTED_ITERATION_SEND_LIMIT,
} from "./google-http";
import {
  safeAntigravityHttpErrorMessage,
  safeVertexHttpErrorMessage,
} from "./google-errors";
import { readDisplaySafeErrorPayloadText } from "./upstream-http-error";
import {
  googleModeLabel,
  googlePromptBlockedEvent,
  googleStopReason,
  isGoogleTruncatedTurn,
  vertexTruncationErrorEvent,
} from "./google-truncation";
import {
  antigravitySessionAnchor,
  antigravityUserAgentForWireModel,
  antigravitySessionId,
  ensureAntigravityClaudeToolCallIds,
  isLikelyRealThoughtSignature,
  sanitizeAntigravityClaudeSignatures,
} from "./google-antigravity-wire";
import { summarizeGoogleWireShape } from "./google-wire-shape";
import { usageFromGemini } from "./google-usage";
import { compileGoogleWireBody } from "./google-wire-compiler";
import type {
  GoogleToolSchemaLossReport,
  GoogleToolSchemaProfile,
} from "./google-tool-schema";
import {
  antigravityUsesReplayCache,
  applyAntigravityReplay,
  applyAntigravityThoughtSignatureFallback,
  clearAntigravityReplay,
  observeAntigravityReplay,
} from "./google-antigravity-replay";
import { resolveAntigravityEffortWireModel } from "../providers/antigravity-models";
import {
  selectVertexEndpoint,
  vertexInferenceUrl,
  vertexReplayModelKey,
} from "./google-vertex-endpoint";
import {
  captureVertexAmbientKey,
  vertexAmbientKeyIsCurrent,
} from "../providers/vertex-environment-authority";
import {
  resolveVertexApiKeyProject,
  VERTEX_PROJECT_AUTO,
} from "./google-vertex-key-project";
import {
  forgetThoughtSignatureForReplay,
  lookupReplayThoughtSignature,
} from "../responses/thought-signature-replay";
import {
  isTranslatorBudgetExceededError,
  retainTranslatedEventBatch,
  type TranslatorBudget,
} from "../lib/translator-budget";
import {
  configuredReasoningEfforts,
  isNewReasoningLevel,
  mapReasoningEffort,
} from "../reasoning-effort";

import {
  rejectsClaudeSdkParagraph,
  messagesToGeminiFormat,
  toolsToGeminiFormat,
  toolChoiceToGeminiToolConfig,
} from "./google-messages";

function compiledGoogleThinkingLevel(body: Record<string, unknown>): string | undefined {
  const gc = body.generationConfig;
  if (!gc || typeof gc !== "object" || Array.isArray(gc)) return undefined;
  const tc = (gc as Record<string, unknown>).thinkingConfig;
  if (!tc || typeof tc !== "object" || Array.isArray(tc)) return undefined;
  const level = (tc as Record<string, unknown>).thinkingLevel;
  return typeof level === "string" && level.length > 0 ? level : undefined;
}

function antigravityWireModelEffort(wireModelId: string): string | undefined {
  if (wireModelId === "gemini-pro-agent") return "high";
  return /-(low|medium|high|xhigh)$/.exec(wireModelId)?.[1];
}

function googleReasoningLog(
  requestedReasoning: string | undefined,
  compiledBody: Record<string, unknown>,
  ccaWireModelId?: string,
): AdapterReasoningLog | undefined {
  if (!isNewReasoningLevel(requestedReasoning)) return undefined;
  const sentLevel = compiledGoogleThinkingLevel(compiledBody);
  if (sentLevel) return { effectiveEffort: sentLevel, wireField: "thinkingLevel", wireValue: sentLevel };
  const wireEffort = ccaWireModelId ? antigravityWireModelEffort(ccaWireModelId) : undefined;
  if (ccaWireModelId && wireEffort) return { effectiveEffort: wireEffort, wireField: "model", wireValue: ccaWireModelId };
  return { effectiveEffort: "default" };
}

export function maxOutputTokensForGoogleModel(modelId: string): number | undefined {
  const lower = modelId.toLowerCase().trim();
  if (lower.startsWith("gemini")) {
    // Pro tops out one token below the flash/other Gemini ceiling; both are documented values.
    return /(^|[-.])pro([-.]|$)/.test(lower) ? 65535 : 65536;
  }
  if (lower.startsWith("claude")) return 64000;
  if (lower.startsWith("gpt-oss")) return 32768;
  return undefined;
}

export function clampGoogleMaxOutputTokens(
  modelId: string,
  requestedTokens?: number,
): number | undefined {
  if (requestedTokens === undefined || requestedTokens <= 0) return undefined;
  const modelMax = maxOutputTokensForGoogleModel(modelId);
  // Unknown model: honour the request as-is rather than inventing a ceiling for it.
  if (modelMax === undefined) return requestedTokens;
  return Math.min(requestedTokens, modelMax);
}

/**
 * Some Google direct deployments expose current Gemini Flash generations with a `-tiered`
 * wire suffix (`gemini-3.7-flash` -> `gemini-3.7-flash-tiered`). Keep the picker-visible id
 * stable and make the mapping configurable for deployments that still serve the bare id.
 */
const GEMINI_DIRECT_WIRE_RENAMES: Record<string, string> = {
  "gemini-3.7-flash": "gemini-3.7-flash-tiered",
  "gemini-3.6-flash": "gemini-3.6-flash-tiered",
};

function resolveDirectGeminiWireModelId(modelId: string, applyRenames: boolean): string {
  if (!applyRenames) return modelId;
  return Object.hasOwn(GEMINI_DIRECT_WIRE_RENAMES, modelId)
    ? GEMINI_DIRECT_WIRE_RENAMES[modelId]!
    : modelId;
}

/** Vertex API key: provider.apiKey if it looks real (not a sentinel), else GOOGLE_CLOUD_API_KEY env. */
function resolveVertexApiKey(optKey?: string): string | undefined {
  // A `gcp-sa:` marker is the keychain-backed credential reference (see gcp-adc): it is not
  // API-key material, so it must not be sent as x-goog-api-key — the ADC branch below handles it.
  // AND the marker means the operator named one credential explicitly: the GOOGLE_CLOUD_API_KEY
  // env fallback must NOT fire (it would silently route this provider's inference through the
  // ambient env key instead of the configured service account).
  if (optKey && optKey.startsWith(GCP_CREDENTIAL_MARKER_PREFIX)) return undefined;
  const realKey = optKey && !optKey.startsWith("<") && optKey !== "N/A"
    ? optKey
    : undefined;
  return realKey || process.env.GOOGLE_CLOUD_API_KEY;
}

/** Prefer Codex's stable opaque thread key; retain the existing deterministic fallback for clients
 * that omit it. The replay store hashes this value and never retains the raw session identifier. */
function vertexReplaySessionId(parsed: OcxParsedRequest): string {
  const threadId = parsed._clientThreadId?.trim();
  return threadId || antigravitySessionId(parsed);
}

/**
 * Stable tool-call id for the Gemini wire `functionCall.id` / `functionResponse.id` fields.
 *
 * Gemini treats these ids as optional and pairs a call with its response by id when present, so
 * emitting them is harmless for Gemini models. They are REQUIRED, however, for Claude-on-Antigravity:
 * the backend converts the Gemini-shaped request into Anthropic `messages`, mapping
 * `functionCall.id -> tool_use.id` and `functionResponse.id -> tool_result.tool_use_id`. With no id
 * the conversion fails upstream with `messages.N.content.M.tool_use.id: Field required` (HTTP 400).
 *
 * Anthropic's `tool_use.id` only accepts `[a-zA-Z0-9_-]`, so non-conforming characters are mapped to
 * `_`. To keep the mapping injective (so two distinct raw ids like `call:a` and `call/a` cannot
 * collide into one `tool_use.id` within a request), a short hash of the original raw id is appended
 * whenever any character had to be rewritten. The transform is deterministic, so a call id and its
 * matching result id — equal at the source, since Codex pairs them — still normalize identically and
 * the call/response pairing is preserved. Returns `undefined` for an empty id so the caller omits the
 * field entirely rather than inventing a non-matching one.
 */
// Aliasing the stateless transform here would reintroduce the collision it cannot prevent:
// a rewritten id can equal a distinct raw id that already conforms. Use a request-scoped
// allocator, exactly as the Anthropic adapter does, so call/response pairing stays injective.

/**
 * Inline image parts (Gemini `inline_data`) extracted from tool-result content. Only base64 data URLs
 * can be inlined; a remote URL has no mime type we can supply, so it is skipped here (the textual
 * result already carries an "[image]" marker via contentPartsToText).
 */

/**
 * Cap on the buffered non-streaming response body (100 MiB), matching
 * IMAGES_RESPONSE_MAX_BYTES in src/server/images.ts. Enforced by streaming the
 * body with a hard byte cap before JSON.parse — Content-Length alone is not
 * trusted (missing/lying headers must still reject oversized payloads).
 * Streaming SSE responses also cap each data frame before JSON.parse.
 */
const MAX_RESPONSE_BYTES = 100 * 1024 * 1024;
const MAX_SSE_FRAME_BYTES = MAX_RESPONSE_BYTES;

// Note: imagen-* models use a different API surface (prediction/image-generation
// schema) and must NOT be treated as responseModalities-capable Gemini models.
// Explicit allowlist only — never `/gemini/ && /image/` (resurrects media-gen IDs).
const IMAGE_CAPABLE_MODELS = new Set([
  "gemini-3.1-flash-image",
  "gemini-2.0-flash-preview-image-generation",
  "gemini-3-pro-image-preview",
]);

function isImageCapableModel(modelId: string): boolean {
  return IMAGE_CAPABLE_MODELS.has(modelId);
}

/**
 * Model-visible markdown link for a materialized artifact. Uses the authenticated
 * opaque HTTP route so remote/container clients can fetch the image without host
 * filesystem paths leaking into the transcript.
 */
function artifactMarkdownUrl(filePath: string): string {
  return artifactHttpUrl(filePath).replace(/([()])/g, "\\$1");
}

interface GoogleResponsePart {
  text?: unknown;
  thought?: boolean;
  thoughtSignature?: string;
  thought_signature?: string;
  extra_content?: { google?: { thought_signature?: unknown } };
  functionCall?: unknown;
}

interface GoogleFunctionCall {
  name: string;
  args?: unknown;
}

/**
 * Read a Gemini/Antigravity thought signature from a response part. Antigravity can place it
 * either directly on the part (`thoughtSignature` / `thought_signature`) or inside the same
 * nested `extra_content.google.thought_signature` shape used on the Responses wire.
 */
function googlePartThoughtSignature(part: GoogleResponsePart): string | undefined {
  const direct = part.thoughtSignature ?? part.thought_signature;
  if (typeof direct === "string" && direct.length > 0) return direct;
  const nested = part.extra_content?.google?.thought_signature;
  return typeof nested === "string" && nested.length > 0 ? nested : undefined;
}

/**
 * Carry a Gemini thought signature with the exact function-call part that produced it. Google
 * validates the signature against that specific part, so it must ride the individual tool call
 * rather than be re-matched by name/arguments later (issue #1735).
 */
function googleToolCallMetadataFromPart(
  part: GoogleResponsePart,
  fallbackSignature?: string,
): { providerMetadata: OcxProviderOpaqueToolCallMetadata } | undefined {
  const signature = googlePartThoughtSignature(part) ?? fallbackSignature;
  if (!isLikelyRealThoughtSignature(signature)) return undefined;
  return { providerMetadata: { google: { thoughtSignature: signature } } };
}

/**
 * Google marks model-internal reasoning as a normal text-bearing part plus `thought: true`.
 * Keep that provider visibility bit authoritative here so the streaming and buffered parsers
 * cannot accidentally expose the same hidden reasoning through different event types.
 */
function googlePartTextEvent(part: GoogleResponsePart, thoughtSummary = false): AdapterEvent | undefined {
  // A malformed scalar/object is not text and must not cross the AdapterEvent boundary. Dropping
  // only this optional field preserves the rest of the part without inventing assistant output by
  // coercion; an empty string keeps its existing no-event behavior.
  if (typeof part.text !== "string" || part.text.length === 0) return undefined;
  return part.thought === true
    ? thoughtSummary
      ? { type: "thinking_delta", thinking: part.text }
      : { type: "reasoning_raw_delta", text: part.text }
    : { type: "text_delta", text: part.text };
}

interface InvalidGoogleFunctionCallDiagnostic {
  reason:
    | "function_call_not_object"
    | "function_call_name_invalid"
    | "function_call_name_blank";
  partIndex: number;
  valueType: string;
}

interface InvalidGoogleShapeDiagnostic {
  reason:
    | "candidates_not_array"
    | "candidate_not_object"
    | "content_not_object"
    | "parts_not_array"
    | "part_not_object";
  partIndex?: number;
  valueType: string;
}

function isGoogleRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function googleStructuralValueType(value: unknown): string {
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
}

/**
 * Gemini delivers one complete functionCall per part, so a missing name cannot be repaired by a
 * later delta. Validate the whole parts array before observing signatures or emitting content: a
 * malformed call must terminate the claimed response rather than enter replay state or reach the
 * bridge as a nameless dispatch. Null remains an absence encoding, matching other optional fields.
 */
function diagnoseGoogleFunctionCalls(
  parts: readonly GoogleResponsePart[],
): InvalidGoogleFunctionCallDiagnostic | undefined {
  for (let partIndex = 0; partIndex < parts.length; partIndex++) {
    const functionCall = parts[partIndex]?.functionCall;
    if (functionCall === undefined || functionCall === null) continue;
    if (!isGoogleRecord(functionCall)) {
      return {
        reason: "function_call_not_object",
        partIndex,
        valueType: googleStructuralValueType(functionCall),
      };
    }
    if (typeof functionCall.name !== "string") {
      return {
        reason: "function_call_name_invalid",
        partIndex,
        valueType: googleStructuralValueType(functionCall.name),
      };
    }
    if (functionCall.name.trim().length === 0) {
      return {
        reason: "function_call_name_blank",
        partIndex,
        valueType: "string",
      };
    }
  }
  return undefined;
}

function googleFunctionCall(part: GoogleResponsePart): GoogleFunctionCall | undefined {
  const functionCall = part.functionCall;
  if (!isGoogleRecord(functionCall) || typeof functionCall.name !== "string") return undefined;
  return { name: functionCall.name, args: functionCall.args };
}

function invalidGoogleFunctionCallEvent(
  diagnostic: InvalidGoogleFunctionCallDiagnostic,
): Extract<AdapterEvent, { type: "error" }> {
  const subject = diagnostic.reason === "function_call_not_object"
    ? "invalid function call"
    : diagnostic.reason === "function_call_name_blank"
      ? "blank function call name"
      : "invalid function call name";
  return {
    type: "error",
    message: `google response contained ${subject} (${diagnostic.reason}; partIndex=${diagnostic.partIndex}; valueType=${diagnostic.valueType}) — cannot dispatch`,
  };
}

/**
 * A candidate's `content` is claimed model output inside a well-formed frame, so it is governed by
 * the #1332 nested-shape rule (fail closed) rather than #1240's root-frame padding rule (skip).
 *
 * Absence stays legal, and so does one encoding of it: an empty array is how a JSON writer with no
 * distinct empty-object form spells an empty `content`, and it already behaves as "no parts". A
 * NON-empty array is the opposite case — `content?.parts` silently reads `undefined` from it, so a
 * candidate shaped `content: [{ parts: [...] }]` dropped its own text and completed as an empty
 * turn.
 */
function diagnoseGoogleContent(content: unknown): InvalidGoogleShapeDiagnostic | undefined {
  if (content === undefined || content === null || isGoogleRecord(content)) return undefined;
  if (Array.isArray(content) && content.length === 0) return undefined;
  return { reason: "content_not_object", valueType: googleStructuralValueType(content) };
}

/**
 * `content.parts` sits one rung below the candidate guard added in #1332, and both parsers
 * consumed it unchecked: `for (const part of {})` throws `{} is not iterable`, and a `[null]`
 * element throws on `part.thoughtSignature`. A `parts` that is absent or `null` keeps its existing
 * skip — only a present, non-null container is validated.
 */
function diagnoseGoogleParts(parts: unknown): InvalidGoogleShapeDiagnostic | undefined {
  if (!Array.isArray(parts)) {
    return { reason: "parts_not_array", valueType: googleStructuralValueType(parts) };
  }
  for (let partIndex = 0; partIndex < parts.length; partIndex++) {
    const part: unknown = parts[partIndex];
    if (!isGoogleRecord(part)) {
      return { reason: "part_not_object", partIndex, valueType: googleStructuralValueType(part) };
    }
  }
  return undefined;
}

function invalidGoogleShapeEvent(
  diagnostic: InvalidGoogleShapeDiagnostic,
): Extract<AdapterEvent, { type: "error" }> {
  const at = diagnostic.partIndex !== undefined ? `; partIndex=${diagnostic.partIndex}` : "";
  // The subject names the rung that failed, so an operator reading a log can tell a broken
  // candidate list from a well-formed candidate whose parts are broken. The candidate subject keeps
  // the exact wording #1332 introduced as its prefix, so an existing grep still matches.
  const subject = diagnostic.reason === "candidates_not_array" || diagnostic.reason === "candidate_not_object"
    ? "candidates"
    : diagnostic.reason === "content_not_object"
      ? "content"
      : "content parts";
  return {
    type: "error",
    message: `google response contained invalid ${subject} (${diagnostic.reason}${at}; valueType=${diagnostic.valueType})`,
  };
}

/** Build Gemini transport and response parsing for AI Studio, Vertex, Cloud Code Assist or Go. */
export function createGoogleAdapter(provider: OcxProviderConfig): ProviderAdapter {
  const toolSchemaPolicy = provider.googleToolSchemaPolicy ?? "compatible";
  const toolSchemaProfile = {
    endpointClass: provider.googleMode ?? "ai-studio",
  } satisfies GoogleToolSchemaProfile;
  const reportToolSchemaLoss = (report: GoogleToolSchemaLossReport): void => {
    if (!report.lossy && report.uncertainComparisons === 0) return;
    debugProviderDiagnosticLazy("google", "google-tool-schema-loss", () => ({ ...report }));
  };
  // Per-request closure: resolveAdapter builds a fresh adapter per request (server.ts), so buildRequest
  // can stash the CCA model/session for parseStream's reasoning-replay observation.
  let antigravityModel: string | undefined;
  let returnsThoughtSummaries = false;
  let antigravitySession: string | undefined;
  // Vertex returns the same opaque Gemini thought signatures as CCA, but its replay namespace
  // must stay transport-scoped: a signature minted by one Google backend must never be sent to
  // another merely because the public model id and first prompt happen to match.
  let vertexReplayModel: string | undefined;
  let vertexReplaySession: string | undefined;
  let restoreGoogleToolName = (name: string): string => name;
  let lastInjectedCallIds: string[] = [];
  let lastReasoningReplayScope: OcxParsedRequest["_reasoningReplayScope"];

  // Conservative batch invalidation: upstream Gemini/Antigravity errors (e.g.
  // "Function call is missing a thought_signature in functionCall parts") do not specify which
  // specific call_id was rejected. When a request containing replayed signatures is rejected,
  // we evict all callIds injected in that turn (lastInjectedCallIds) from the durable store
  // and clear the session replay cache, preventing poisoned-signature loops while allowing
  // subsequent turns to re-accumulate valid signatures. Unrelated calls from other turns remain intact.
  //
  // Memory-cache clearing stays broad (any invalid-argument/signature error can poison the
  // session replay cache), but durable-store eviction is intentionally narrower: it only runs
  // when the error text explicitly mentions a signature, so a generic tool-schema
  // INVALID_ARGUMENT does not destroy valid durable signatures.
  //
  // `httpStatus` is the real upstream status when the rejection arrived as an HTTP error. The
  // normalized Vertex/Antigravity error text keeps only Google's message, not its status enum,
  // so a 400 such as "bad model" would otherwise leave the poisoned session entry in place (#8054).
  function handleSignatureRejection(errorMessage?: string, httpStatus?: number) {
    const replayModel = provider.googleMode === "cloud-code-assist" ? antigravityModel : vertexReplayModel;
    const replaySession = provider.googleMode === "cloud-code-assist" ? antigravitySession : vertexReplaySession;
    const text = errorMessage ?? "";
    const isInvalidArgument = httpStatus === 400 || /invalid_argument|invalid argument/i.test(text);
    const isSignatureError = /signature|thought_signature|thoughtSignature/i.test(text);
    // The in-memory Antigravity replay cache only exists for CCA/Vertex, so clearing it stays
    // scoped to those modes (replayModel/replaySession are undefined elsewhere anyway).
    if (
      (provider.googleMode === "cloud-code-assist" || provider.googleMode === "vertex")
      && replayModel && replaySession && (isInvalidArgument || isSignatureError)
    ) {
      clearAntigravityReplay(replayModel, replaySession);
    }
    // The DURABLE store is not mode-scoped: signatures are remembered through
    // rememberAndSerializeExtraContent and read back by lookupReplayThoughtSignature on every
    // Google mode, including AI Studio. Gating eviction on CCA/Vertex therefore left AI Studio
    // with rejected signatures cached forever, replaying them into every subsequent turn — the
    // store poisons itself and the request keeps failing. Eviction follows the same scope the
    // write does.
    if (isSignatureError) {
      for (const callId of lastInjectedCallIds) {
        forgetThoughtSignatureForReplay(callId, lastReasoningReplayScope);
      }
    }
  }

  const vertexRateLimitPolicy = provider.googleMode === "vertex" ? rateLimitRetryPolicyFor(provider) : null;
  const rateLimitRetryMaxWaitMs = vertexRateLimitPolicy?.respectRetryAfter ? vertexRateLimitPolicy.maxIntervalMs : undefined;
  return {
    name: "google",

    // Vertex + Antigravity get Kiro-style retry/timeout + classified, redacted errors.
    // Direct AI-Studio uses the canonical server transport (fetchWithTransientRetry), which
    // retries transient 5xx responses through providerFetch while preserving multi-key pool
    // 429 rotation and raw error formatting.
    ...(provider.googleMode === "vertex" || provider.googleMode === "cloud-code-assist"
      ? {
          hostedIterationSendLimit: GOOGLE_HOSTED_ITERATION_SEND_LIMIT,
          fetchResponse: async (request: AdapterRequest, ctx?: AdapterFetchContext): Promise<Response> => {
            const res = await (provider.googleMode === "cloud-code-assist" ? fetchAntigravityWithRetry : fetchVertexWithRetry)(
              request,
              ctx,
              { toolSchemaProfile, toolSchemaPolicy, rateLimitRetryMaxWaitMs },
            );
            // A rejected replay usually arrives as a real HTTP 400, and the dispatcher reports a
            // non-ok response without ever calling parseStream/parseResponse — the only other
            // callers of clear-on-invalid. Without this, the bad signature stays cached and is
            // replayed on every turn until the TTL expires (#8054). Read a clone so the body the
            // dispatcher formats is untouched, and await it so the next turn cannot race ahead of
            // the eviction. No resend here: payload rejection stays resend-is-futile.
            if (res.status === 400) {
              handleSignatureRejection(await readDisplaySafeErrorPayloadText(res.clone(), ctx?.abortSignal), res.status);
            }
            return res;
          },
          formatErrorBody: (status: number, _headers: Headers, payloadText: string): string =>
            (provider.googleMode === "cloud-code-assist" ? safeAntigravityHttpErrorMessage : safeVertexHttpErrorMessage)(status, payloadText),
        }
      : {}),

    /** Compile an admitted request into the selected Gemini endpoint, body and authentication. */
    async buildRequest(parsed: OcxParsedRequest, incoming?: IncomingMeta) {
      // Structured-output admission runs FIRST, before messagesToGeminiFormat writes
      // lastInjectedCallIds/lastReasoningReplayScope: a refused request must not leave
      // adapter-scoped replay state pointing at call ids that never went out. These
      // refusals are local and precede any fetch, and carry no request content, schema
      // body, URL or credential.
      const requestedTextFormat = parsed.options.textFormat;
      if (requestedTextFormat) {
        if (provider.googleMode === "cloud-code-assist" && !parsed.modelId.startsWith("gemini-")) {
          // Not implemented by opencodex for non-Gemini models (including Claude)
          // served through the Cloud Code Assist envelope. This is not a claim that
          // the upstream cannot do it — silence would return unconstrained prose as success,
          // which is the failure this refusal exists to prevent.
          throw new Error(
            "google cloud-code-assist structured output is not implemented by opencodex for non-Gemini models — "
            + "remove response_format or route this model through a direct provider",
          );
        }
        if (isImageCapableModel(parsed.modelId)) {
          // An image-output model is configured with responseModalities; constraining the
          // same turn to JSON text is contradictory. Say so rather than dropping the schema.
          throw new Error(
            "google image-capable models cannot combine image output with structured output — "
            + "remove response_format or select a text model",
          );
        }
        if (requestedTextFormat.type === "json_schema" && !requestedTextFormat.schema) {
          // Downgrading a malformed json_schema to bare JSON mode would silently drop the
          // constraint the caller asked for.
          throw new Error("google structured output requires text.format.schema for type json_schema");
        }
      }
      const routedModelId = provider.googleMode === "cloud-code-assist"
        ? resolveAntigravityEffortWireModel(
            parsed.modelId,
            mapReasoningEffort(provider, parsed.modelId, parsed.options.reasoning),
            provider.baseUrl,
          ).wireModelId
        : provider.googleMode === "vertex" || openCodeZenGeminiEndpoint(provider, parsed.modelId) !== undefined
          ? parsed.modelId
          : resolveDirectGeminiWireModelId(parsed.modelId, provider.directGeminiWireRenames !== false);
      const configuredEfforts = configuredReasoningEfforts(provider, parsed.modelId);
      const thinkingEligible = provider.googleMode !== "cloud-code-assist"
        && !isImageCapableModel(parsed.modelId)
        && (configuredEfforts !== undefined
          ? configuredEfforts.length > 0
          : (provider.googleMode !== "vertex"
            && (parsed.modelId === "gemini-3.5-flash" || parsed.modelId === "gemini-3.6-flash")));
      returnsThoughtSummaries = (provider.googleMode === "cloud-code-assist" || (thinkingEligible && provider.showThinkingSummary === true))
        && /^gemini-/.test(routedModelId) && !isImageCapableModel(parsed.modelId);
      // AI Studio's `-tiered` spelling is wire-only; CCA aliases may migrate to another generation.
      const identityModelId = provider.googleMode === "cloud-code-assist" ? routedModelId : parsed.modelId;
      const isCloudCodeAssist = provider.googleMode === "cloud-code-assist";
      const stripRejectedClaudeSdkParagraph = isCloudCodeAssist
        && rejectsClaudeSdkParagraph(parsed.modelId, routedModelId);
      const { systemInstruction, contents, replayedCallIds } = messagesToGeminiFormat(
        parsed,
        identityModelId,
        stripRejectedClaudeSdkParagraph,
        isCloudCodeAssist,
        provider.googleMode === "vertex" && /^gemini-(?:[3-9]|\d{2,})(?:[.-]|$)/i.test(parsed.modelId),
        isCloudCodeAssist && /^claude-/i.test(routedModelId),
      );
      lastInjectedCallIds = [...replayedCallIds];
      lastReasoningReplayScope = parsed._reasoningReplayScope;
      const tools = toolsToGeminiFormat(parsed);

      const body: Record<string, unknown> = { contents };
      if (systemInstruction) body.systemInstruction = systemInstruction;
      if (tools) body.tools = tools;
      // Only meaningful with declarations on the wire: mode ANY with an empty
      // catalog is a guaranteed upstream 400.
      const toolConfig = tools ? toolChoiceToGeminiToolConfig(parsed) : undefined;
      if (toolConfig) body.toolConfig = toolConfig;

      const generationConfig: Record<string, unknown> = {};
      const clampedMaxOutputTokens = clampGoogleMaxOutputTokens(identityModelId, parsed.options.maxOutputTokens);
      if (clampedMaxOutputTokens !== undefined) generationConfig.maxOutputTokens = clampedMaxOutputTokens;
      if (parsed.options.temperature !== undefined) generationConfig.temperature = parsed.options.temperature;
      if (parsed.options.topP !== undefined) generationConfig.topP = parsed.options.topP;
      if (parsed.options.stopSequences) generationConfig.stopSequences = parsed.options.stopSequences;
      // Effort → thinkingLevel follows the configured ladder: any model advertising reasoning
      // efforts (registry preset or user config) sends the mapped level, so a picker-selected
      // effort actually reaches the wire (gemini-3.1-pro-preview ships a ladder). The original
      // gemini-3.5/3.6-flash direct-mode slice stays hardcoded so unladdered configs keep their
      // current behavior; Vertex participates only through an explicitly configured ladder (the
      // seed google-vertex entry ships none). Image models are excluded — thinkingConfig would
      // suppress the responseModalities fallback below. CCA maps effort on its envelope path.
      const rawThinkingLevel = thinkingEligible
        ? mapReasoningEffort(provider, parsed.modelId, parsed.options.reasoning)
        : undefined;
      const thinkingLevel = rawThinkingLevel === "xhigh" && configuredEfforts === undefined
        ? "high"
        : rawThinkingLevel;
      const includeThoughts = thinkingEligible
        && provider.showThinkingSummary === true
        && parsed.options.hideThinkingSummary !== true
        && /^gemini-/.test(routedModelId);
      if (thinkingLevel || includeThoughts) {
        generationConfig.thinkingConfig = {
          ...(thinkingLevel ? { thinkingLevel } : {}),
          ...(includeThoughts ? { includeThoughts: true } : {}),
        };
      }
      if (!generationConfig.thinkingConfig && isImageCapableModel(parsed.modelId)) {
        generationConfig.responseModalities = ["TEXT", "IMAGE"];
      }
      // Structured output travels in generationConfig on generateContent itself.
      // responseJsonSchema takes ordinary JSON Schema (lowercase types), which is what
      // options.textFormat.schema already holds; responseSchema would require Gemini's
      // uppercase typed Schema form, and the docs require omitting it when
      // responseJsonSchema is used. The response type does not change — the model
      // returns text containing the conforming JSON — so response parsing is untouched.
      // The tool-parameter sanitizer is deliberately NOT applied: it narrows a schema
      // to the function-declaration subset and would corrupt a valid output schema.
      const textFormat = parsed.options.textFormat;
      if (textFormat) {
        generationConfig.responseMimeType = "application/json";
        if (textFormat.type === "json_schema" && textFormat.schema) {
          generationConfig.responseJsonSchema = textFormat.schema;
        }
      }
      if (Object.keys(generationConfig).length > 0) body.generationConfig = generationConfig;

      const method = parsed.stream ? "streamGenerateContent" : "generateContent";
      const streamParam = parsed.stream ? "?alt=sse" : "";
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      const providerHeaders = resolveProviderHeaders(provider.headers);
      for (const name of Object.keys(providerHeaders)) {
        for (const existing of Object.keys(headers)) {
          if (existing.toLowerCase() === name.toLowerCase() && existing !== name) delete headers[existing];
        }
      }
      Object.assign(headers, providerHeaders);

      if (provider.googleMode === "cloud-code-assist") {
        // Google Antigravity (Cloud Code Assist): wrap the flat Gemini body in the CCA envelope.
        const token = provider.apiKey?.trim();
        if (!token) throw new Error("google-antigravity oauth token missing — run ocx login google-antigravity");
        const base = provider.baseUrl?.trim();
        if (!base) throw new Error("google-antigravity requires a non-empty baseUrl");
        const url = `${base}/v1internal:${method}${streamParam}`;
        const project = provider.project;
        if (!project) throw new Error("Antigravity requires a discovered Cloud Code Assist project id (re-run `ocx login google-antigravity`).");
        const sessionId = antigravitySessionId(parsed);
        const mappedEffort = mapReasoningEffort(provider, parsed.modelId, parsed.options.reasoning);
        // CCA Gemini exposes provider-authored summaries only when explicitly requested.
        const includeThoughts = provider.showThinkingSummary === true
          && parsed.options.hideThinkingSummary !== true
          && /^gemini-/.test(routedModelId)
          && !isImageCapableModel(parsed.modelId);
        const { wireModelId, thinkingLevel } = resolveAntigravityEffortWireModel(
          parsed.modelId,
          mappedEffort,
          provider.baseUrl,
          { includeThoughts },
        );
        antigravityModel = wireModelId;
        antigravitySession = sessionId;
        // Effort → thinkingConfig for CCA (CLIProxyAPI proven: request.generationConfig.thinkingConfig).
        // Argon summaries repeat the suffix tier; other suffix IDs keep their existing shape.
        if (thinkingLevel || includeThoughts) {
          const gc = (body.generationConfig ?? {}) as Record<string, unknown>;
          gc.thinkingConfig = {
            ...(thinkingLevel ? { thinkingLevel } : {}),
            ...(includeThoughts ? { includeThoughts: true } : {}),
          };
          body.generationConfig = gc;
        }
        // Reasoning continuity: Gemini models re-inject cached thoughtSignatures; Claude-on-Antigravity
        // sanitizes signatures inline (no cache). Both guard against the upstream 400 on bad signatures.
        // The real Antigravity client puts the session id ONLY at `request.sessionId` (camelCase,
        // nested) — matching CLIProxyAPI `generateStableSessionID`. An extra top-level/snake_case
        // spelling is a non-first-party key, so we send the single canonical location.
        const draftRequest: Record<string, unknown> = { ...body, sessionId };
        // Claude-on-Antigravity forces VALIDATED function calling (the real client always sets it).
        if (/claude/i.test(wireModelId)) {
          // VALIDATED would defeat a client's tool_choice "none": honor it by dropping the
          // declarations instead, the wire shape of a tool-less Claude turn.
          if (parsed.options.toolChoice === "none") {
            delete draftRequest.tools;
            delete draftRequest.toolConfig;
          }
          const existing = (draftRequest.toolConfig ?? {}) as Record<string, unknown>;
          const fcc = (existing.functionCallingConfig ?? {}) as Record<string, unknown>;
          draftRequest.toolConfig = { ...existing, functionCallingConfig: { ...fcc, mode: "VALIDATED" } };
        }
        const compiled = compileGoogleWireBody(draftRequest, toolSchemaProfile, toolSchemaPolicy);
        reportToolSchemaLoss(compiled.toolSchemaLossReport);
        const request = compiled.body;
        restoreGoogleToolName = compiled.restoreToolName;
        // Compile names before replay: signatures are keyed by the exact provider-visible name.
        if (Array.isArray((request as { contents?: unknown[] }).contents)) {
          const contents = (request as { contents: unknown[] }).contents;
          if (antigravityUsesReplayCache(wireModelId)) {
            applyAntigravityReplay(wireModelId, sessionId, contents);
          } else {
            sanitizeAntigravityClaudeSignatures(contents);
            ensureAntigravityClaudeToolCallIds(wireModelId, contents);
          }
          // After replay, not instead of it: a real signature always wins, and the sentinel only
          // fills a first functionCall that replay could not sign. Outside the cache branch too,
          // because the turn still needs a signature when no session was ever recorded.
          applyAntigravityThoughtSignatureFallback(wireModelId, contents);
          // The model-tail "(continue)" guard runs once, in messagesToGeminiFormat, so CCA,
          // Vertex and AI Studio share one decision. A second check here would append a
          // duplicate nudge whenever signature sanitization reshapes the tail afterwards.
        }
        // Opt-in structural description of the request that is about to leave (#5008).
        //
        // Passed as a BUILDER, not a value: the lazy form gates before invoking it, so a session
        // with provider debug off never pays the walk, and it evaluates the projection inside its
        // own try/catch, so a throw in here cannot turn a built request into a rejected one. The
        // projection only reads `request`, so the bytes below are the same either way.
        debugProviderDiagnosticLazy("google", "antigravity-wire-shape", () => summarizeGoogleWireShape(request, {
          sessionAnchor: antigravitySessionAnchor(parsed),
          // Signed at translation time, from client history or the durable store. The
          // Antigravity session cache signs afterwards, inside applyAntigravityReplay, and the
          // projection attributes that remainder to the cache rather than to this count.
          historySignedCalls: replayedCallIds.length,
          replayScopeBound: parsed._reasoningReplayScope !== undefined,
        }));
        const envelope = {
          model: wireModelId,
          // The envelope's `userAgent` field is a protocol constant ("antigravity"), distinct from
          // the HTTP `User-Agent` header (the real IDE UA). CLIProxyAPI `geminiToAntigravity` hardcodes
          // the body field; only the header carries the versioned client string.
          userAgent: "antigravity",
          requestType: "agent",
          project,
          requestId: `agent-${crypto.randomUUID()}`,
          request,
        };
        headers["User-Agent"] = antigravityUserAgentForWireModel(wireModelId);
        headers["Authorization"] = `Bearer ${token}`;
        const reasoningLog = googleReasoningLog(parsed.options.reasoning, request, wireModelId);
        return { url, method: "POST", headers, body: JSON.stringify(envelope), ...(reasoningLog ? { reasoningLog } : {}) };
      }

      if (isProviderApiKeyPaused(provider)) throw new ProviderApiKeyPausedError();

      if (provider.googleMode === "vertex") {
        if (provider.authMode === "forward") throw new Error("Vertex does not support forward authentication");
        const compiled = compileGoogleWireBody(body, toolSchemaProfile, toolSchemaPolicy);
        reportToolSchemaLoss(compiled.toolSchemaLossReport);
        restoreGoogleToolName = compiled.restoreToolName;
        const apiKey = resolveVertexApiKey(provider.apiKey);
        const ambientAuthority = apiKey && (!provider.apiKey || provider.apiKey.startsWith("<") || provider.apiKey === "N/A")
          ? captureVertexAmbientKey(apiKey) : undefined;
        const beforeCredentialSend = () => {
          incoming?.beforePhysicalSend?.();
          if (ambientAuthority && !vertexAmbientKeyIsCurrent(ambientAuthority)) throw new Error("Vertex credential authority changed before auxiliary send");
        };
        let vertexEndpoint = selectVertexEndpoint(provider, Boolean(apiKey));
        if (apiKey && vertexEndpoint.kind === "project" && vertexEndpoint.project === VERTEX_PROJECT_AUTO) {
          // Unresolved keys use express for this request so Google's status drives key failover.
          const project = await resolveVertexApiKeyProject(apiKey, {
            signal: incoming?.abortSignal,
            provider,
            providerName: incoming?.providerName,
            beforeSend: beforeCredentialSend,
          });
          vertexEndpoint = project ? { ...vertexEndpoint, project } : { kind: "express" };
        }
        const url = vertexInferenceUrl(vertexEndpoint, parsed.modelId, method, streamParam);
        vertexReplayModel = vertexReplayModelKey(vertexEndpoint, parsed.modelId);
        vertexReplaySession = vertexReplaySessionId(parsed);
        // Compile names before replay so the cache matches the exact provider-visible
        // functionCall identity. This is the same bounded TTL/LRU store used by CCA, with the
        // transport prefix above preventing cross-backend signature reuse (#1254).
        if (Array.isArray((compiled.body as { contents?: unknown[] }).contents)) {
          applyAntigravityReplay(
            vertexReplayModel,
            vertexReplaySession,
            (compiled.body as { contents: unknown[] }).contents,
          );
          applyAntigravityThoughtSignatureFallback(
            vertexReplayModel,
            (compiled.body as { contents: unknown[] }).contents,
          );
        }
        // Endpoint, location and model path were validated above, before any credential is attached.
        let adcAuthority: Awaited<ReturnType<typeof getVertexAccessTokenWithAuthority>> | undefined;
        if (apiKey) headers["x-goog-api-key"] = apiKey;
        else {
          // Resolve each marker per request; never share a process-global active account.
          const markerAccount = gcpCredentialMarkerAccount(provider.apiKey);
          adcAuthority = await getVertexAccessTokenWithAuthority({ markerAccount, signal: incoming?.abortSignal, beforeSend: beforeCredentialSend });
          headers["Authorization"] = `Bearer ${adcAuthority.token}`;
        }
        const reasoningLog = googleReasoningLog(parsed.options.reasoning, compiled.body);
        const request: AdapterRequest = { url, method: "POST", headers, body: JSON.stringify(compiled.body), ...(reasoningLog ? { reasoningLog } : {}) };
        if (adcAuthority) bindVertexRequestAuthority(request, url, headers["Authorization"]!, { source: adcAuthority.source, generation: adcAuthority.generation, markerAccount: adcAuthority.markerAccount });
        else if (apiKey && ambientAuthority) {
          bindVertexRequestAuthority(request, url, apiKey, { ambientKey: ambientAuthority });
        }
        return request;
      }

      // Go and Zen use separate guarded Gemini endpoints; AI Studio retains /v1beta.
      const goEndpoint = openCodeGoGeminiEndpoint(provider, routedModelId);
      const zenEndpoint = openCodeZenGeminiEndpoint(provider, routedModelId);
      const endpoint = goEndpoint ?? zenEndpoint ?? `${provider.baseUrl}/v1beta/models/${routedModelId}`;
      const url = `${endpoint}:${method}${streamParam}`;
      const apiKey = provider.apiKey?.trim();
      if (!apiKey) throw new Error(`${goEndpoint ? "OpenCode Go" : zenEndpoint ? "OpenCode Zen" : "google (AI Studio)"} requires a non-empty API key`);
      if (goEndpoint) {
        // Console inference documents Bearer auth. Send only the selected Go key.
        for (const name of Object.keys(headers)) {
          if (["authorization", "x-goog-api-key", "x-api-key"].includes(name.toLowerCase())) delete headers[name];
        }
        headers["Authorization"] = `Bearer ${apiKey}`;
      } else {
        headers["x-goog-api-key"] = apiKey;
      }

      const compiled = compileGoogleWireBody(body, toolSchemaProfile, toolSchemaPolicy);
      reportToolSchemaLoss(compiled.toolSchemaLossReport);
      restoreGoogleToolName = compiled.restoreToolName;
      // A functionCall issued by another model (a combo hop, #7298) has no Gemini signature, and
      // Gemini 3 refuses the turn without one. The same Gemini-only sentinel CCA and Vertex
      // apply; a real signature carried by history always wins.
      if (Array.isArray((compiled.body as { contents?: unknown[] }).contents)) {
        applyAntigravityThoughtSignatureFallback(routedModelId, (compiled.body as { contents: unknown[] }).contents);
      }
      const reasoningLog = googleReasoningLog(parsed.options.reasoning, compiled.body);
      return { url, method: "POST", headers, body: JSON.stringify(compiled.body), ...(reasoningLog ? { reasoningLog } : {}) };
    },

    async *parseStream(response: Response, budget: TranslatorBudget): AsyncGenerator<AdapterEvent> {
      if (!response.body) {
        yield { type: "error", message: "No response body" };
        return;
      }
      // Streaming responses are processed incrementally (SSE chunks), so the full body
      // is never buffered — no Content-Length pre-check is needed here. Per-image size
      // protection is enforced on each chunk via MAX_ENCODED_BYTES_PER_IMAGE before
      // materializeInlineImage is called (see the inline.data check below).

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let bufferBytes = 0;
      const appendDecoded = (fragment: string): void => {
        if (!fragment) return;
        // TextDecoder emits complete code points, so only new text needs UTF-8 measurement.
        const nextBytes = bufferBytes + Buffer.byteLength(fragment);
        const reservation = budget.reserveTransient(nextBytes, { kind: "live_transient" });
        try {
          buffer += fragment;
          reservation.commitRetained();
        } catch (error) {
          reservation.release();
          throw error;
        }
        budget.releaseRetained(bufferBytes, { kind: "live_transient" });
        bufferBytes = nextBytes;
      };
      let pendingUsage: OcxUsage | undefined;
      let toolCallsStarted = 0;
      let sawVisibleOutput = false;
      let lastFinishReason: string | undefined;
      let sawAnyFrame = false;
      let sawTerminalSignal = false;
      let pendingStreamThoughtSig: string | undefined;

      const handleDataLine = async function* (line: string): AsyncGenerator<AdapterEvent, "continue" | "content" | "terminate"> {
        const payload = line.slice(5).trim();
        if (!payload) return "continue";
        if (payload.length > MAX_SSE_FRAME_BYTES) {
          yield { type: "error", message: `upstream SSE data frame exceeds ${MAX_SSE_FRAME_BYTES} bytes` };
          return "terminate";
        }
        let emittedContentEvent = false;

        let parsed: unknown;
        try {
          parsed = JSON.parse(payload);
        } catch {
          yield { type: "error", message: "malformed upstream SSE data frame" };
          return "terminate";
        }
        // `JSON.parse("null")` returns null rather than throwing, so the catch above cannot cover
        // it and the `chunk.error` read below crashed the stream (see openai-chat.ts). Skip such a
        // frame rather than terminating, for the reason given there: it is padding between real
        // frames, not a broken stream. Deliberately returns BEFORE `sawAnyFrame`, so a stream made
        // only of non-record frames still fails the terminal-signal check below instead of
        // completing empty. An unparseable frame stays terminal.
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          return "continue";
        }
        const chunk = parsed as Record<string, unknown>;
        sawAnyFrame = true;

        // Inline provider error inside a 200 stream → terminal error (see openai-chat.ts).
        if (chunk.error) {
          const err = chunk.error as { message?: string; status?: unknown } | undefined;
          // Clear-on-invalid: a signature rejection means our replayed thoughtSignatures are stale.
          // Drop the cache entry and durable store entry for rejected calls so the next turn
          // starts clean instead of re-injecting a bad sig.
          handleSignatureRejection(err?.message);
          // Only the closed RPC status class and finish reason ride along for the request log (#8446).
          yield withProviderFailureFacts({ type: "error", message: err?.message ?? "upstream error" } as AdapterEvent,
            { type: err?.status, finishReason: lastFinishReason });
          return "terminate";
        }

        // Antigravity (CCA) nests the standard Gemini payload under `response`.
        let root = chunk;
        if (provider.googleMode === "cloud-code-assist") {
          const wrapped = chunk.response;
          if (!wrapped || typeof wrapped !== "object" || Array.isArray(wrapped)) {
            yield { type: "error", message: "google-antigravity response missing response wrapper" };
            return "terminate";
          }
          root = wrapped as Record<string, unknown>;
        }
        // usageMetadata is a top-level field independent of candidates; read it BEFORE the
        // candidates guard so a usage-only final chunk is not dropped.
        if (root.usageMetadata) {
          // Accumulate usage; emit a single terminal `done` post-loop so usage is never
          // dropped on EOF and the stream never yields two `done` events.
          pendingUsage = usageFromGemini(root.usageMetadata) ?? pendingUsage;
          sawTerminalSignal = true;
        }
        const rawCandidates = root.candidates;
        // `null` is an absence encoding, not corruption, and terminating on it is the #1219
        // failure mode one rung in: a `{"candidates":null}` frame arriving between a content
        // delta and the finish chunk killed a turn whose answer had already fully arrived. An
        // absent key and an empty array are already skipped here; `null` joins them. A non-null
        // non-array container is still claimed structure the parser cannot read, and stays
        // terminal.
        // A prompt Google refused before generating arrives as promptFeedback with no candidates.
        const feedback = root.promptFeedback;
        if ((rawCandidates === undefined || rawCandidates === null || (Array.isArray(rawCandidates) && rawCandidates.length === 0))
          && isGoogleRecord(feedback) && typeof feedback.blockReason === "string" && feedback.blockReason) {
          yield googlePromptBlockedEvent(googleModeLabel(provider.googleMode), feedback.blockReason, pendingUsage);
          return "terminate";
        }
        if (rawCandidates === undefined || rawCandidates === null) return "continue";
        if (!Array.isArray(rawCandidates)) {
          yield invalidGoogleShapeEvent({
            reason: "candidates_not_array",
            valueType: googleStructuralValueType(rawCandidates),
          });
          return "terminate";
        }
        if (rawCandidates.length === 0) return "continue";
        const rawCandidate = rawCandidates[0];
        if (!isGoogleRecord(rawCandidate)) {
          // Unlike a root `data: null` keepalive, this is a claimed response candidate. Treat it
          // as terminal protocol corruption so the turn cannot complete after silently losing
          // a candidate or tool call (#1325).
          yield invalidGoogleShapeEvent({
            reason: "candidate_not_object",
            valueType: googleStructuralValueType(rawCandidate),
          });
          return "terminate";
        }
        const candidate = rawCandidate as {
          content?: unknown;
          finishReason?: string;
        };

        if (typeof candidate.finishReason === "string" && candidate.finishReason) {
          lastFinishReason = candidate.finishReason;
          sawTerminalSignal = true;
        }

        // One rung below the candidate guard above, same rule: this is claimed content, not
        // padding, so it fails closed rather than being iterated or silently dropped (#1325).
        const rawContent: unknown = candidate.content;
        const invalidContent = diagnoseGoogleContent(rawContent);
        if (invalidContent) {
          yield invalidGoogleShapeEvent(invalidContent);
          return "terminate";
        }
        const rawParts: unknown = isGoogleRecord(rawContent) ? rawContent.parts : undefined;
        let parts: GoogleResponsePart[] | undefined;
        if (rawParts !== undefined && rawParts !== null) {
          const invalidParts = diagnoseGoogleParts(rawParts);
          if (invalidParts) {
            yield invalidGoogleShapeEvent(invalidParts);
            return "terminate";
          }
          parts = rawParts as GoogleResponsePart[];
          const invalidFunctionCall = diagnoseGoogleFunctionCalls(parts);
          if (invalidFunctionCall) {
            yield invalidGoogleFunctionCallEvent(invalidFunctionCall);
            return "terminate";
          }
        }
        // Record Gemini thought signatures for the next stateless tool-result turn. Vertex and
        // Antigravity use separate model namespaces so opaque provider state cannot cross routes.
        const replayModel = provider.googleMode === "cloud-code-assist" ? antigravityModel : vertexReplayModel;
        const replaySession = provider.googleMode === "cloud-code-assist" ? antigravitySession : vertexReplaySession;
        if ((provider.googleMode === "cloud-code-assist" || provider.googleMode === "vertex")
          && parts && replayModel && replaySession) {
          // Observation may scan the whole frame, so use it only for replay-cache side effects.
          // The source-order loop below exclusively owns stream carry and cannot pair backwards.
          observeAntigravityReplay(
            replayModel,
            replaySession,
            parts as unknown[],
            pendingStreamThoughtSig,
          );
        }
        if (parts) {
          for (const part of parts) {
            const sig = googlePartThoughtSignature(part);
            if (part.thought === true && sig && isLikelyRealThoughtSignature(sig)) {
              pendingStreamThoughtSig = sig;
            }
            const textEvent = googlePartTextEvent(part, returnsThoughtSummaries);
            if (textEvent) {
              emittedContentEvent = true;
              // Thought text is not visible output: a thoughts-only turn that drops its answer fails closed.
              if (textEvent.type === "text_delta") sawVisibleOutput = true;
              yield textEvent;
            }
            const inline = (part as { inlineData?: { mimeType?: string; data?: string } }).inlineData;
            if (inline && typeof inline.data === "string") {
              if (inline.data.length > MAX_ENCODED_BYTES_PER_IMAGE) {
                yield { type: "error", message: "inline image exceeds per-image size cap" };
              } else {
                try {
                  const filePath = await materializeInlineImage(inline.data, imageBudget);
                  const escapedPath = artifactMarkdownUrl(filePath);
                  emittedContentEvent = true;
                  sawVisibleOutput = true;
                  yield { type: "text_delta", text: `\n![image](${escapedPath})\n` };
                } catch {
                  yield { type: "error", message: "failed to materialize inline image" };
                }
              }
            }
            const functionCall = googleFunctionCall(part);
            if (functionCall) {
              const id = `call_${crypto.randomUUID().slice(0, 8)}`;
              toolCallsStarted++;
              emittedContentEvent = true;
              sawVisibleOutput = true;
              const restoredName = restoreGoogleToolName(functionCall.name);
              yield {
                type: "tool_call_start",
                id,
                name: restoredName,
                ...googleToolCallMetadataFromPart(part, pendingStreamThoughtSig),
              };
              yield { type: "tool_call_delta", arguments: JSON.stringify(functionCall.args ?? {}) };
              yield { type: "tool_call_end" };
            }
          }
        }
        return emittedContentEvent ? "content" : "continue";
      };
      const imageBudget = createImageBudget();

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const decoded = decoder.decode(value, { stream: true });
          appendDecoded(decoded);
          // Cap incomplete frames before waiting for a newline — otherwise a single
          // unterminated data: payload can grow without bound.
          if (buffer.length > MAX_SSE_FRAME_BYTES) {
            yield { type: "error", message: `upstream SSE data frame exceeds ${MAX_SSE_FRAME_BYTES} bytes` };
            try { await reader.cancel(); } catch { /* ignore */ }
            return;
          }

          // The retained suffix contains no newline; an unfinished line needs no rescan.
          if (!decoded.includes("\n")) continue;
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          const residualBytes = Buffer.byteLength(buffer);
          const residualReservation = budget.reserveTransient(residualBytes, { kind: "live_transient" });
          residualReservation.commitRetained();
          budget.releaseRetained(bufferBytes, { kind: "live_transient" });
          bufferBytes = residualBytes;

          let sawLiveness = false;
          let sawContentEvent = false;
          for (const line of lines) {
            if (line.startsWith("data:")) {
              const result = yield* handleDataLine(line);
              if (result === "terminate") return;
              if (result === "content") sawContentEvent = true;
              continue;
            }
            sawLiveness = true;
            if (line.startsWith(":") || !line.trim()) continue;
            debugDroppedFrame("google", line);
          }
          if (sawLiveness && !sawContentEvent) yield { type: "heartbeat" };
        }
        appendDecoded(decoder.decode());
        if (buffer.trim().length > 0) {
          const residual = buffer.trim();
          if (residual.startsWith(":")) {
            yield { type: "heartbeat" };
          } else if (!residual.startsWith("data:")) {
            yield { type: "error", message: "upstream stream ended with an incomplete SSE frame — possible truncation" };
            return;
          } else if ((yield* handleDataLine(residual)) === "terminate") return;
        }
        // Fail-closed on every Google mode: a turn cut off mid tool call (MAX_TOKENS /
        // MALFORMED_FUNCTION_CALL), or one whose output Google dropped before anything visible
        // arrived (UNEXPECTED_TOOL_CALL / MALFORMED_RESPONSE), surfaces an error instead of a
        // silently incomplete done. Mirrors kiro-truncation.
        if (isGoogleTruncatedTurn(lastFinishReason, toolCallsStarted, sawVisibleOutput)) {
          yield vertexTruncationErrorEvent(lastFinishReason, toolCallsStarted, pendingUsage, googleModeLabel(provider.googleMode));
          return;
        }
        if (!sawAnyFrame || !sawTerminalSignal) {
          yield { type: "error", message: "upstream stream ended without a terminal signal — possible truncation" };
          return;
        }
        const stopReason = googleStopReason(lastFinishReason);
        yield {
          type: "done",
          usage: pendingUsage,
          ...(stopReason ? { stopReason } : {}),
        };
      } catch (error) {
        if (!isTranslatorBudgetExceededError(error)) throw error;
        try { await reader.cancel(error); } catch { /* already closed */ }
        yield {
          type: "error",
          status: 502,
          errorType: "upstream_error",
          code: "translation_buffer_limit",
          message: "upstream translation buffer exceeded the safe limit",
        };
      } finally {
        budget.releaseRetained(bufferBytes, { kind: "live_transient" });
        reader.releaseLock();
      }
    },

    async parseResponse(response: Response, budget: TranslatorBudget): Promise<AdapterEvent[]> {
      // Reject oversized responses before JSON parse. Prefer Content-Length when
      // present and truthful; always stream-read with a hard byte cap so a missing
      // or lying Content-Length cannot force a full in-memory buffer + parse.
      const contentLength = Number(response.headers.get("content-length"));
      if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
        try { await response.body?.cancel(); } catch { /* ignore */ }
        return [{ type: "error", message: `google response too large (content-length ${contentLength} exceeds ${MAX_RESPONSE_BYTES} bytes)` }];
      }
      let rawText: string;
      let rawTextBytes = 0;
      try {
        const reader = response.body?.getReader();
        if (!reader) return [{ type: "error", message: "google response had no body" }];
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > MAX_RESPONSE_BYTES) {
              await reader.cancel().catch(() => {});
              return [{ type: "error", message: `google response too large (exceeded ${MAX_RESPONSE_BYTES} bytes)` }];
            }
            budget.chargeRetained(value.byteLength, { kind: "retained_collectors" });
            chunks.push(value);
          }
        } finally {
          try { await reader.cancel(); } catch { /* ignore */ }
          reader.releaseLock();
        }
        const bytesReservation = budget.reserveTransient(total, { kind: "retained_collectors" });
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        bytesReservation.commitRetained();
        budget.releaseRetained(total, { kind: "retained_collectors" });
        rawText = new TextDecoder().decode(bytes);
        rawTextBytes = Buffer.byteLength(rawText, "utf8");
        const textReservation = budget.reserveTransient(rawTextBytes, { kind: "retained_collectors" });
        textReservation.commitRetained();
        budget.releaseRetained(total, { kind: "retained_collectors" });
      } catch (err) {
        return [{ type: "error", message: err instanceof Error ? err.message : "failed to read google response body" }];
      }
      let raw: Record<string, unknown>;
      let rawBytes = 0;
      try {
        const parsedRaw: unknown = JSON.parse(rawText);
        // `JSON.parse("null")` returns null instead of throwing, so the catch below cannot see it
        // and the `raw.error` read crashed the turn — #1219 at the buffered body root, which #1240
        // never reached because that audit swept SSE frame parsers only. There is no next frame to
        // recover into here, so unlike a stream frame this fails closed, matching the
        // unparseable-body branch just below and the buffered candidate guards added in #2232.
        if (!isGoogleRecord(parsedRaw)) {
          budget.releaseRetained(rawTextBytes, { kind: "retained_collectors" });
          const valueType = googleStructuralValueType(parsedRaw);
          return [{ type: "error", message: `google response was not a JSON object (${valueType})` }];
        }
        raw = parsedRaw;
        rawBytes = Buffer.byteLength(JSON.stringify(raw), "utf8");
        const rawReservation = budget.reserveTransient(rawBytes, { kind: "retained_collectors" });
        rawReservation.commitRetained();
        budget.releaseRetained(rawTextBytes, { kind: "retained_collectors" });
      } catch {
        budget.releaseRetained(rawTextBytes, { kind: "retained_collectors" });
        return [{ type: "error", message: "google response was not valid JSON" }];
      }
      const finish = (events: AdapterEvent[]): AdapterEvent[] => {
        retainTranslatedEventBatch(events, budget);
        budget.releaseRetained(rawBytes, { kind: "retained_collectors" });
        rawBytes = 0;
        return events;
      };
      if (raw.error) {
        const err = raw.error as { message?: string };
        handleSignatureRejection(err.message);
        return finish([{ type: "error", message: err.message ?? "upstream error" }]);
      }
      // Antigravity (CCA) nests the standard Gemini payload under `response`; unwrap it.
      let json = raw;
      if (provider.googleMode === "cloud-code-assist") {
        const wrapped = raw.response;
        if (!wrapped || typeof wrapped !== "object" || Array.isArray(wrapped)) {
          return finish([{ type: "error", message: "google-antigravity response missing response wrapper" }]);
        }
        json = wrapped as Record<string, unknown>;
      }
      const events: AdapterEvent[] = [];

      const rawCandidates: unknown = json.candidates;
      // Parity with the streaming path, which has rejected a non-array `candidates` since #1332.
      // Buffered accepted `"abc"` outright (`"abc".length` is 3, so the emptiness check below
      // passed and `candidates[0]` was the character `"a"`), and reported `{}`/`5` as an absent
      // candidate list rather than a malformed one.
      if (rawCandidates !== undefined && rawCandidates !== null && !Array.isArray(rawCandidates)) {
        return finish([invalidGoogleShapeEvent({
          reason: "candidates_not_array",
          valueType: googleStructuralValueType(rawCandidates),
        })]);
      }
      const candidates = rawCandidates as { finishReason?: string }[] | undefined;
      if (!candidates?.length) {
        const feedback = (json as { promptFeedback?: unknown }).promptFeedback;
        if (isGoogleRecord(feedback) && typeof feedback.blockReason === "string" && feedback.blockReason) {
          return finish([googlePromptBlockedEvent(googleModeLabel(provider.googleMode), feedback.blockReason,
            usageFromGemini(json.usageMetadata))]);
        }
        return finish([{ type: "error", message: "google response contained no candidates" }]);
      }
      const rawCandidate: unknown = candidates[0];
      if (!isGoogleRecord(rawCandidate)) {
        // The streaming parser already treats this as terminal protocol corruption (#1325/#1332).
        // Buffered returned a bare `done`, so a claimed-but-malformed candidate was reported to
        // the caller as a successful empty turn.
        return finish([invalidGoogleShapeEvent({
          reason: "candidate_not_object",
          valueType: googleStructuralValueType(rawCandidate),
        })]);
      }
      const candidate = rawCandidate as { content?: unknown; finishReason?: string };
      let toolCallsStarted = 0;
      let sawVisibleOutput = false;
      const imageBudget = createImageBudget();
      const rawContent: unknown = candidate.content;
      const invalidContent = diagnoseGoogleContent(rawContent);
      if (invalidContent) return finish([invalidGoogleShapeEvent(invalidContent)]);
      const rawParts: unknown = isGoogleRecord(rawContent) ? rawContent.parts : undefined;
      if (rawParts !== undefined && rawParts !== null) {
        const invalidParts = diagnoseGoogleParts(rawParts);
        if (invalidParts) return finish([invalidGoogleShapeEvent(invalidParts)]);
        const parts = rawParts as GoogleResponsePart[];
        const invalidFunctionCall = diagnoseGoogleFunctionCalls(parts);
        if (invalidFunctionCall) return finish([invalidGoogleFunctionCallEvent(invalidFunctionCall)]);
        // Non-streaming Google-family response: observe thought signatures for the next turn,
        // using the same transport-scoped namespace as the streaming path.
        const replayModel = provider.googleMode === "cloud-code-assist" ? antigravityModel : vertexReplayModel;
        const replaySession = provider.googleMode === "cloud-code-assist" ? antigravitySession : vertexReplaySession;
        if ((provider.googleMode === "cloud-code-assist" || provider.googleMode === "vertex")
          && replayModel && replaySession) {
          observeAntigravityReplay(replayModel, replaySession, parts as unknown[]);
        }
        let pendingThoughtSig: string | undefined;
        for (const part of parts) {
          const sig = googlePartThoughtSignature(part);
          if (part.thought === true && sig && isLikelyRealThoughtSignature(sig)) {
            pendingThoughtSig = sig;
          }
          const textEvent = googlePartTextEvent(part, returnsThoughtSummaries);
          if (textEvent) {
            if (textEvent.type === "text_delta") sawVisibleOutput = true;
            events.push(textEvent);
          }
          const inline = (part as { inlineData?: { mimeType?: string; data?: string } }).inlineData;
          if (inline && typeof inline.data === "string") {
            if (inline.data.length > MAX_ENCODED_BYTES_PER_IMAGE) {
              events.push({ type: "error", message: "inline image exceeds per-image size cap" });
            } else {
              try {
                const filePath = await materializeInlineImage(inline.data, imageBudget);
                const escapedPath = artifactMarkdownUrl(filePath);
                sawVisibleOutput = true;
                events.push({ type: "text_delta", text: `\n![image](${escapedPath})\n` });
              } catch {
                events.push({ type: "error", message: "failed to materialize inline image" });
              }
            }
          }
          const functionCall = googleFunctionCall(part);
          if (functionCall) {
            const id = `call_${crypto.randomUUID().slice(0, 8)}`;
            toolCallsStarted++;
            sawVisibleOutput = true;
            events.push({
              type: "tool_call_start",
              id,
              name: restoreGoogleToolName(functionCall.name),
              ...googleToolCallMetadataFromPart(part, pendingThoughtSig),
            });
            events.push({ type: "tool_call_delta", arguments: JSON.stringify(functionCall.args ?? {}) });
            events.push({ type: "tool_call_end" });
          }
        }
      }

      // Fail-closed, same rule as the stream path, on every Google mode.
      if (isGoogleTruncatedTurn(candidate.finishReason, toolCallsStarted, sawVisibleOutput)) {
        return finish([vertexTruncationErrorEvent(
          candidate.finishReason,
          toolCallsStarted,
          usageFromGemini(json.usageMetadata),
          googleModeLabel(provider.googleMode),
        )]);
      }

      const usage = usageFromGemini(json.usageMetadata);
      // Mirror the streaming path: a buffered turn cut off by the token limit or a content filter
      // must carry its stop reason, or the bridge sees a clean `done` and reports the truncated
      // turn as completed — and, on a compaction turn, installs the half-written summary as
      // replacement history (#422).
      const finishReason = candidate.finishReason as string | undefined;
      const stopReason = googleStopReason(finishReason);
      events.push({
        type: "done",
        usage,
        ...(stopReason ? { stopReason } : {}),
      });
      return finish(events);
    },
  };
}
