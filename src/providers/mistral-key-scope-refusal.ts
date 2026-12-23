import { isCanonicalMistralChat } from "./mistral-transport";
import { markProxyError } from "../lib/client-error-body";
import { carryReplayRefusal, carryReplayRefusalToClient } from "../lib/upstream-retry";
import type { OcxProviderConfig } from "../types";
import type { RequestFailureCause } from "../usage/telemetry-contract";

/**
 * Narrow refusal parser for Mistral's HTTP 403 `APIKeyScope.*` model-scope denial.
 *
 * A Vibe-scoped Mistral API key is valid for Vibe-scoped models, while `GET /v1/models` can still
 * list models (such as `zai-glm-5-4`) that `POST https://api.mistral.ai/v1/chat/completions`
 * refuses with HTTP 403:
 * `Model <id> is not available for API key with scope APIKeyScope.<scope>`.
 *
 * That refusal is a per-model scope policy on a working credential — never a revoked/expired key
 * and never a reason to auto-pause or globally cool the key. Only canonical key-auth Mistral Chat
 * (`https://api.mistral.ai/v1`) responses carrying that exact bounded sentence match.
 */

const MAX_REFUSAL_CHARS = 8 * 1024;
const MODEL_SCOPE_REFUSAL = /^Model\s+([A-Za-z0-9._:/-]{1,128})\s+is not available for API key with scope\s+(APIKeyScope\.[A-Za-z0-9_-]{1,64})\.?$/i;
const AUTH_ERROR_TYPES = new Set(["authentication_error", "invalid_api_key"]);
const AUTH_ERROR_CODES = new Set(["invalid_api_key", "authentication_error", "expired_token", "unauthorized"]);

export interface MistralKeyScopeRefusal {
  readonly model: string;
  readonly scope: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasAuthRejectionEnvelope(record: Record<string, unknown>): boolean {
  const type = typeof record.type === "string" ? record.type.trim().toLowerCase() : undefined;
  const code = typeof record.code === "string" ? record.code.trim().toLowerCase() : undefined;
  return (type !== undefined && AUTH_ERROR_TYPES.has(type))
    || (code !== undefined && AUTH_ERROR_CODES.has(code));
}

function extractMessageFromEnvelope(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  if (hasAuthRejectionEnvelope(payload)) return undefined;
  if (isRecord(payload.error)) {
    if (hasAuthRejectionEnvelope(payload.error)) return undefined;
    if (typeof payload.error.message === "string") return payload.error.message;
  }
  if (typeof payload.error === "string") return payload.error;
  if (typeof payload.message === "string") return payload.message;
  if (typeof payload.detail === "string") return payload.detail;
  return undefined;
}

function matchSentence(raw: string): MistralKeyScopeRefusal | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_REFUSAL_CHARS) return null;
  const match = MODEL_SCOPE_REFUSAL.exec(trimmed);
  if (!match) return null;
  return {
    model: match[1]!,
    scope: `APIKeyScope.${match[2]!.slice("APIKeyScope.".length)}`,
  };
}

/**
 * Parse a bounded HTTP 403 body for Mistral's exact `APIKeyScope.*` model-scope sentence.
 * Rejects non-403 statuses, oversized payloads, authentication envelopes, and unrelated 403 text.
 */
export function parseMistralKeyScopeRefusal(status: number, bodyText: string): MistralKeyScopeRefusal | null {
  if (status !== 403 || typeof bodyText !== "string" || bodyText.length === 0 || bodyText.length > MAX_REFUSAL_CHARS) {
    return null;
  }
  let text = bodyText.trim();
  const prefix = "Provider error 403: ";
  if (text.startsWith(prefix)) text = text.slice(prefix.length).trim();
  if (text.startsWith("{")) {
    try {
      const extracted = extractMessageFromEnvelope(JSON.parse(text));
      return extracted ? matchSentence(extracted) : null;
    } catch {
      return null;
    }
  }
  return matchSentence(text);
}

/** Strict canonical Mistral Chat guard plus exact HTTP 403 `APIKeyScope.*` body match. */
export function isMistralKeyScopeRefusal(
  provider: Pick<OcxProviderConfig, "adapter" | "authMode" | "baseUrl">,
  status: number,
  bodyText: string,
): boolean {
  return isCanonicalMistralChat(provider) && parseMistralKeyScopeRefusal(status, bodyText) !== null;
}

/** Secret-free, proxy-authored client guidance using only the validated model and scope tokens. */
export function formatMistralKeyScopeRefusalMessage(refusal: MistralKeyScopeRefusal): string {
  return `Mistral rejected model ${refusal.model} for this API key because its scope (${refusal.scope}) does not include this model. The key itself is still valid for models within ${refusal.scope}; configure a standard Mistral API key (or add one to Mistral's apiKeyPool) to use ${refusal.model}.`;
}

/**
 * Build the terminal HTTP 403 client response when no eligible Mistral key remains, stamping
 * `policy-refusal` so the request log does not misclassify the scoped key as rejected/revoked.
 */
export function mistralKeyScopeRefusalResponse(
  provider: Pick<OcxProviderConfig, "adapter" | "authMode" | "baseUrl">,
  status: number,
  bodyText: string,
  logCtx?: { causeHint?: RequestFailureCause },
): { response: Response; message: string; status: 403 } | undefined {
  if (!isCanonicalMistralChat(provider)) return undefined;
  const refusal = parseMistralKeyScopeRefusal(status, bodyText);
  if (!refusal) return undefined;
  const message = formatMistralKeyScopeRefusalMessage(refusal);
  if (logCtx) logCtx.causeHint = "policy-refusal";
  const response = markProxyError(Response.json({
    error: { message, type: "permission_error", param: null, code: "permission_denied" },
  }, { status: 403 }));
  return { response, message, status: 403 };
}

/**
 * Apply the same `policy-refusal` cause and proxy-authored 403 guidance to a Responses combo
 * child's consumed failure without re-reading the upstream body or blocking combo failover.
 */
export function applyMistralKeyScopeComboFailure(
  provider: Pick<OcxProviderConfig, "adapter" | "authMode" | "baseUrl">,
  failure: {
    response: Response;
    nonReplayable?: boolean;
    classificationText: string;
    upstreamMessage?: string;
    upstreamType?: string;
    upstreamCode?: string;
  },
  logCtx?: { causeHint?: RequestFailureCause },
): Response | undefined {
  if (!isCanonicalMistralChat(provider) || failure.response.status !== 403 || failure.nonReplayable) return undefined;
  const type = failure.upstreamType?.trim().toLowerCase();
  const code = failure.upstreamCode?.trim().toLowerCase();
  if ((type && AUTH_ERROR_TYPES.has(type)) || (code && AUTH_ERROR_CODES.has(code))) return undefined;
  const body = failure.upstreamMessage ?? failure.classificationText;
  const built = mistralKeyScopeRefusalResponse(provider, 403, body, logCtx);
  if (!built) return undefined;
  const replacement = carryReplayRefusalToClient(failure.response, carryReplayRefusal(failure.response, built.response));
  failure.classificationText = built.message;
  failure.upstreamMessage = built.message;
  failure.upstreamType = "permission_error";
  failure.upstreamCode = "permission_denied";
  failure.response = replacement;
  return replacement;
}
