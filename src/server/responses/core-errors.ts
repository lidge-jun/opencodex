import { rethrowRequestContainerCapacity } from "../request-container-budget";
import type { ComboExclusion, ComboUnavailableDiagnostics } from "../../combos/resolve";
import { attachMessagesLimitHeaders, markProxyError, markProxyQuotaExhaustion } from "../../lib/client-error-body";
import { appendClientRetryIn, formatClientRetryAfter } from "../../lib/client-retry-after";
import { readBoundedResponseBody } from "../../lib/bounded-body";
import { redactSecretString } from "../../lib/redact";
import { isCyberPolicyMessage, isCyberPolicyCode } from "../../lib/errors";
import { isTranslatorBudgetExceededError } from "../../lib/translator-budget";
import { formatErrorResponse, formatUsageLimitReachedResponse } from "../../bridge";
import {
  UnsupportedContentEncodingError,
  DecompressedBodyTooLargeError,
  describeInboundBodyRefusal,
} from "../request-decompress";
import { comboCooldownRetryAfterSeconds, NoAvailableComboTargetsError } from "../../combos";
import type { AgentTaskRecoveryFailureReason } from "./agent-task-recovery";
import type { AnthropicLimitWindow } from "../../oauth/anthropic-routing-score";
import { AnthropicAccountCooldownError } from "../../oauth/anthropic-routing";
import {
  OAuthAccountPausedError,
  OAuthLoginRequiredError,
  publicOAuthAuthenticationErrorMessage,
  publicOAuthErrorPresentation,
} from "../../oauth";
import type { AdapterEvent } from "../../types";
import { anthropicUsageLimitHeaders } from "../anthropic-rate-limit-headers";

/**
 * Materialize an upstream error body only when the bounded reader observed a complete,
 * display-safe payload. Partial timeout and over-limit prefixes are attacker-controlled,
 * so callers keep their existing status-only fallback instead.
 */
export async function readDisplaySafeErrorText(
  response: Response,
  signal: AbortSignal,
  fallback: string,
): Promise<string> {
  try {
    const body = await readBoundedResponseBody(response, { signal });
    return body.displaySafe ? body.text : fallback;
  } catch {
    // Preserve the former Response.text().catch(fallback) contract. Request-abort
    // classification remains owned by the surrounding response pipeline.
    return fallback;
  }
}


export interface NormalizedUpstreamErrorText {
  safeText: string;
  message?: string;
  /**
   * The canonical message without the 500-char display cut: the structured `error.message`
   * when the body carries one, otherwise the whole plain-text body. Classification evidence
   * only; never a display string. Unrelated JSON fields never count as the message.
   */
  completeMessage?: string;
  type?: string;
  code?: string;
  cyberPolicy: boolean;
}


/**
 * Extract the structured provider error envelope without making `error.type` authoritative.
 * Policy identity comes from the dedicated code (or the legacy message fallback); a credible
 * upstream type is only carried through so callers do not erase provider diagnostics.
 */
export function normalizeUpstreamErrorText(text: string, fallback: string): NormalizedUpstreamErrorText {
  const safeText = redactSecretString(text).slice(0, 500).trim() || fallback;
  let message: string | undefined;
  let completeMessage: string | undefined;
  let type: string | undefined;
  let code: string | undefined;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const response = parsed.response && typeof parsed.response === "object" && !Array.isArray(parsed.response)
      ? parsed.response as Record<string, unknown>
      : undefined;
    const candidates = [parsed.error, response?.error, response?.last_error, parsed.last_error, parsed];
    const source = candidates.find((candidate): candidate is Record<string, unknown> => {
      if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) return false;
      const record = candidate as Record<string, unknown>;
      if ([record.message, record.type, record.code].some(value => typeof value === "string")) return true;
      const metadata = record.metadata;
      if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return false;
      const reason = (metadata as Record<string, unknown>).reason;
      return typeof reason === "string"
        && reason.trim().toLowerCase().replaceAll("-", "_") === "weight_exceeds_budget";
    });
    if (!source) return { safeText, cyberPolicy: isCyberPolicyMessage(safeText) };
    // A record chosen only for its budget metadata carries no identity of its own, so the root's
    // message, type and code speak for it; otherwise the budget exception would hide a spent account.
    const metadataOnly = source !== parsed && ![source.message, source.type, source.code].some(value => typeof value === "string");
    const identity = metadataOnly ? parsed : source;
    if (typeof identity.message === "string" && identity.message.trim()) {
      message = redactSecretString(identity.message.trim()).slice(0, 500);
      completeMessage = redactSecretString(identity.message.trim());
    }
    if (typeof identity.type === "string" && identity.type.trim()) type = identity.type.trim();
    // A status-like root code ("402") is not a verdict and must not hide the nested budget reason.
    if (typeof identity.code === "string" && identity.code.trim() && !(metadataOnly && /^\d{3}$/.test(identity.code.trim()))) {
      code = identity.code.trim();
    }
    if (!code) {
      // OpenRouter carries its classification in metadata.reason beside a numeric code;
      // without this the combo classifiers see no structured code at all.
      const metadata = source.metadata;
      if (metadata !== null && typeof metadata === "object" && !Array.isArray(metadata)) {
        const reason = (metadata as Record<string, unknown>).reason;
        // Only the OpenRouter budget reason is promoted. A descriptive reason must not become
        // the structured code, where replay and policy classifiers would treat it as a verdict.
        if (typeof reason === "string"
          && reason.trim().toLowerCase().replaceAll("-", "_") === "weight_exceeds_budget") code = reason.trim();
      }
    }
  } catch {
    /* non-JSON upstream body — retain the bounded display-safe text; the whole body is the message */
    completeMessage = redactSecretString(text).trim() || undefined;
  }
  const cyberPolicy = isCyberPolicyCode(code) || isCyberPolicyMessage(message ?? safeText);
  return { safeText, message, ...(completeMessage !== undefined ? { completeMessage } : {}), type, code, cyberPolicy };
}




export function decodeRequestErrorResponse(err: unknown, label: string, limitSource?: "xai-edit"): Response {
  rethrowRequestContainerCapacity(err);
  if (isTranslatorBudgetExceededError(err)) {
    return markProxyError(formatErrorResponse(413, "request_too_large", "request translation buffer exceeded the safe limit", {
      code: "translation_buffer_limit",
    }));
  }
  if (err instanceof UnsupportedContentEncodingError) {
    return markProxyError(formatErrorResponse(415, "invalid_request_error", err.message));
  }
  if (err instanceof DecompressedBodyTooLargeError) {
    return markProxyError(formatErrorResponse(413, "inbound_body_too_large", describeInboundBodyRefusal(err, limitSource)), "inbound");
  }
  console.warn(`[${label}] request body decode/parse failed: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
  return markProxyError(formatErrorResponse(400, "invalid_request_error", "Invalid JSON body"));
}




export function comboUnavailableResponse(
  message: string,
  options?: { retryAfter?: string | null; presentation?: "combo"; diagnostics?: ComboUnavailableDiagnostics },
): Response {
  const headers = new Headers({ "Content-Type": "application/json" });
  // Advice leaves in this proxy's format, whatever form the earliest cooldown was recorded in.
  const advice = formatClientRetryAfter(options?.retryAfter);
  if (advice !== undefined) headers.set("Retry-After", advice);
  // Name the earliest recovery in the body too: a client that drops the header still
  // shows the user how long the combo stays cooled.
  return markProxyError(new Response(
    JSON.stringify({
      // Built from the header value itself, so an HTTP-date cannot make the body and header disagree.
      // `combo` carries the machine-readable cause class and target counts (#7965).
      error: { message: appendClientRetryIn(message, advice), type: "server_error", code: "combo_unavailable",
        ...(options?.diagnostics ? { combo: options.diagnostics } : {}) },
    }),
    { status: 503, headers },
  ), options?.presentation);
}


export function comboMeteredConsentRefused(): Response {
  return markProxyError(formatErrorResponse(403, "permission_error",
    "This Combo stopped at a paid API target. The current caller has not authorized paid Combo calls.",
    { code: "combo_metered_consent_required", classified: true }));
}

export function toolLoopQuotaExhaustedResponse(): Response {
  return markProxyError(formatErrorResponse(429, "rate_limit_error",
    "This Combo's tool turn is waiting for its serving target's quota to recover.",
    { code: "combo_tool_target_quota_exhausted", classified: true }));
}

export function toolLoopTargetUnavailableResponse(): Response {
  return markProxyError(Response.json({ error: {
    type: "invalid_request_error",
    code: "combo_tool_target_unavailable",
    message: "This Combo cannot identify or use the target that issued the tool call. Restart the turn to select a new target.",
  } }, { status: 409 }));
}

/** A Combo refusal raised while a route resolves. Route resolvers rethrow it, and the request answers with its response. */
export abstract class ComboRouteRefusal extends Error {
  abstract response(): Response;
}

/** A Combo with the model lock on would serve the request with a different resolved model. */
export class ComboModelChangeRefusedError extends ComboRouteRefusal {
  constructor() {
    super("This Combo keeps the original model. Its next target resolves to a different model.");
    this.name = "ComboModelChangeRefusedError";
  }

  response(): Response {
    return comboModelChangeRefused();
  }
}

/** A quota-only Combo stopped at a target that needs paid-call consent the caller does not have. */
export class ComboMeteredConsentRequiredError extends ComboRouteRefusal {
  constructor() {
    super("This Combo stopped at a paid API target. The current caller has not authorized paid Combo calls.");
    this.name = "ComboMeteredConsentRequiredError";
  }

  response(): Response {
    return comboMeteredConsentRefused();
  }
}

/** A quota-only tool continuation cannot establish or use the target that issued its calls. */
export class ComboToolTargetUnavailableError extends ComboRouteRefusal {
  constructor() {
    super("This Combo cannot identify or use the target that issued the tool call.");
    this.name = "ComboToolTargetUnavailableError";
  }

  response(): Response {
    return toolLoopTargetUnavailableResponse();
  }
}

/** A quota-only tool continuation's serving target has spent its quota. */
export class ComboToolTargetQuotaExhaustedError extends ComboRouteRefusal {
  constructor() {
    super("This Combo's tool turn is waiting for its serving target's quota to recover.");
    this.name = "ComboToolTargetQuotaExhaustedError";
  }

  response(): Response {
    return toolLoopQuotaExhaustedResponse();
  }
}

export function comboModelChangeRefused(): Response {
  return markProxyError(Response.json({ error: {
    type: "invalid_request_error",
    code: "combo_model_change_refused",
    message: new ComboModelChangeRefusedError().message,
  } }, { status: 409 }));
}

export function comboUnavailable(comboId: string, now = Date.now(), exclusion?: ComboExclusion): Response {
  return comboUnavailableResponse(new NoAvailableComboTargetsError(comboId, exclusion).message, {
    retryAfter: comboCooldownRetryAfterSeconds(comboId, now),
    presentation: exclusion === undefined ? undefined : "combo",
    ...(exclusion ? { diagnostics: exclusion.diagnostics } : {}),
  });
}




/**
 * Build the 499 JSON error the proxy returns when the client disconnects before the
 * response completes (`client_cancelled`).
 */
export function clientCancelledResponse(): Response {
  return markProxyError(formatErrorResponse(499, "client_cancelled", "Client cancelled request"));
}

/**
 * The Responses answer to a local Anthropic pool refusal (`AnthropicAccountCooldownError`).
 *
 * When every held account is out on spent quota the refusal is a usage limit (#6991), which the
 * Codex client stops on and renders with its reset time; anything else stays the retryable
 * `rate_limit_error` it always was. A combo child keeps the retryable form and wording: the combo
 * hops on any 429 and rebuilds the body anyway, and `isAnthropicPoolLocalRefusal` in
 * `core-combo.ts` deliberately cools the target for the short local fallback, which a usage-limit
 * code or usage-limit prose would stretch to the ten-minute exhaustion fallback in
 * `combos/failover.ts`.
 */
export function anthropicPoolCooldownResponse(
  refusal: {
    message: string;
    retryableMessage: string;
    retryAfterSeconds: number | null;
    usageLimit: { readonly resetsAt: number | null; readonly window?: AnthropicLimitWindow } | null;
  },
  options: { comboAttempt?: boolean; logCtx?: { errorCode?: string } } = {},
): Response {
  if (refusal.usageLimit !== null && !options.comboAttempt) {
    if (options.logCtx) options.logCtx.errorCode = "usage_limit_reached";
    const response = formatUsageLimitReachedResponse(refusal.message, refusal.usageLimit.resetsAt, refusal.retryAfterSeconds);
    attachMessagesLimitHeaders(response, anthropicUsageLimitHeaders(refusal.usageLimit));
    return markProxyError(response, refusal.usageLimit.resetsAt === null ? undefined : "usage");
  }
  const response = formatErrorResponse(429, "rate_limit_error", refusal.retryableMessage,
    refusal.retryAfterSeconds === null ? undefined : { retryAfter: String(refusal.retryAfterSeconds) });
  return refusal.usageLimit === null ? markProxyError(response) : markProxyQuotaExhaustion(response);
}

export type LocalOAuthPoolRefusal =
  | OAuthAccountPausedError
  | OAuthLoginRequiredError
  | AnthropicAccountCooldownError;

export function isLocalOAuthPoolRefusal(error: unknown): error is LocalOAuthPoolRefusal {
  return error instanceof OAuthAccountPausedError
    || error instanceof OAuthLoginRequiredError
    || error instanceof AnthropicAccountCooldownError;
}

/**
 * Shared local OAuth / Anthropic pool refusal response builder.
 * Preserves typed 403 pause, 401 sign-in, and 429 cooldown/usage-limit refusals
 * across adapter dispatch and hosted sidecar loops without misreporting them as 502.
 */
export function localOAuthPoolRefusalResponse(
  error: unknown,
  options: { comboAttempt?: boolean; logCtx?: { errorCode?: string } } = {},
): Response | undefined {
  if (error instanceof OAuthAccountPausedError) {
    return markProxyError(
      formatErrorResponse(403, "permission_error", publicOAuthAuthenticationErrorMessage(error)),
      publicOAuthErrorPresentation(error),
    );
  }
  if (error instanceof OAuthLoginRequiredError) {
    return markProxyError(
      formatErrorResponse(401, "authentication_error", publicOAuthAuthenticationErrorMessage(error)),
      publicOAuthErrorPresentation(error),
    );
  }
  if (error instanceof AnthropicAccountCooldownError) {
    return anthropicPoolCooldownResponse(error, options);
  }
  return undefined;
}

/** In-stream error event equivalent of {@link localOAuthPoolRefusalResponse} after SSE headers commit. */
export function localOAuthPoolRefusalEvent(
  error: unknown,
  options: { comboAttempt?: boolean; logCtx?: { errorCode?: string } } = {},
): Extract<AdapterEvent, { type: "error" }> | undefined {
  if (error instanceof OAuthAccountPausedError) {
    return {
      type: "error",
      status: 403,
      errorType: "permission_error",
      message: publicOAuthAuthenticationErrorMessage(error),
      retryable: false,
    };
  }
  if (error instanceof OAuthLoginRequiredError) {
    return {
      type: "error",
      status: 401,
      errorType: "authentication_error",
      message: publicOAuthAuthenticationErrorMessage(error),
      retryable: false,
    };
  }
  if (error instanceof AnthropicAccountCooldownError) {
    if (error.usageLimit !== null && !options.comboAttempt) {
      if (options.logCtx) options.logCtx.errorCode = "usage_limit_reached";
      return {
        type: "error",
        status: 429,
        errorType: "usage_limit_reached",
        code: "usage_limit_reached",
        message: error.message,
        retryable: false,
      };
    }
    return {
      type: "error",
      status: 429,
      errorType: "rate_limit_error",
      code: "rate_limit_exceeded",
      message: error.retryableMessage,
      retryable: false,
    };
  }
  return undefined;
}


export const UNREADABLE_ENCRYPTED_AGENT_TASK_MESSAGE =
  "Routed V2 worker task is encrypted for the native ChatGPT backend and cannot be read by the selected provider. Use plaintext V2 agent-message delivery, select a native ChatGPT model, or run 'ocx v2 model-mode <model> v1' for the parent model that spawned this task, then start a new thread (if the old surface persists, run 'ocx sync' and restart the Codex App).";


export function unreadableEncryptedAgentTaskResponse(reason?: AgentTaskRecoveryFailureReason): Response {
  return markProxyError(new Response(
    JSON.stringify({
      error: {
        message: UNREADABLE_ENCRYPTED_AGENT_TASK_MESSAGE,
        type: "invalid_request_error",
        code: "unreadable_encrypted_agent_task",
        ...(reason === undefined ? {} : { recovery_reason: reason }),
      },
    }),
    { status: 400, headers: { "Content-Type": "application/json" } },
  ));
}


export const TARGET_INCOMPATIBLE_MESSAGE =
  "No remaining combo target can continue this tool-bearing history because the reasoning required for replay is unavailable after the serving route changed. Start a new conversation or configure a combo target that can consume the available reasoning.";


export function targetIncompatibleResponse(): Response {
  return markProxyError(new Response(
    JSON.stringify({
      error: {
        message: TARGET_INCOMPATIBLE_MESSAGE,
        type: "invalid_request_error",
        code: "target_incompatible",
      },
    }),
    { status: 400, headers: { "Content-Type": "application/json" } },
  ));
}
