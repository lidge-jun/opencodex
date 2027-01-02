import { hasNoRetryDirective, replayRefusalProviderErrorVerdict, UPSTREAM_RESPONSE_REFUSED_CODE } from "../lib/upstream-retry";
import { isTranslatorBudgetExceededError } from "../lib/translator-budget";
import type { AdapterEvent, OcxUsage } from "../types";
import { anthropicContentFilterIncomplete, isAnthropicContentFilterStopReason } from "./anthropic-wire";

type ErrorEvent = Extract<AdapterEvent, { type: "error" }>;

/** Reported as done, an error stop reason would install replacement history on a compaction turn. */
export function anthropicFailedStop(reason: string | undefined, usage: OcxUsage | undefined): AdapterEvent | undefined {
  if (reason === "error") {
    return {
      type: "error",
      message: "upstream ended the turn with stop_reason \"error\"",
      status: 502,
      errorType: "upstream_error",
      usage,
    };
  }
  return isAnthropicContentFilterStopReason(reason) ? anthropicContentFilterIncomplete(reason, usage) : undefined;
}

export function anthropicErrorEvent(response: Response, source: Record<string, unknown>, final: boolean, usage: () => OcxUsage | undefined): ErrorEvent {
  const err = (source.error ?? source.last_error) as { message?: unknown; type?: unknown; code?: unknown; status?: unknown } | undefined;
  const { refusalCode, explicitVeto } = replayRefusalProviderErrorVerdict(source);
  const veto = final || explicitVeto || hasNoRetryDirective(response) || refusalCode === UPSTREAM_RESPONSE_REFUSED_CODE;
  return {
    type: "error",
    message: typeof err?.message === "string" ? err.message : "Anthropic error",
    ...(typeof err?.type === "string" ? { errorType: err.type } : {}),
    ...(typeof err?.code === "string" ? { code: err.code } : {}),
    ...(typeof err?.status === "number" && Number.isInteger(err.status) && err.status >= 400 && err.status <= 599
      ? { status: err.status } : {}),
    ...(refusalCode === undefined ? {} : { code: refusalCode }),
    ...(veto ? { retryable: false } : {}),
    ...(veto || refusalCode !== undefined ? { usage: usage() } : {}),
  };
}

export function anthropicStreamOverflow(error: unknown): ErrorEvent {
  if (!isTranslatorBudgetExceededError(error)) throw error;
  return {
    type: "error",
    status: 502,
    errorType: "upstream_error",
    code: "translation_buffer_limit",
    message: "upstream translation buffer exceeded the safe limit",
  };
}
