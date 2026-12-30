import { isCyberPolicyCode } from "../lib/errors";
import { createTranslatorBudget, releaseTranslatedEvent, type TranslatorBudget } from "../lib/translator-budget";
import { releaseCompactionCiphertextLease } from "../responses/compaction";
import { isTruncatedStopReason, truncationReasonFor } from "../responses/truncated-stop-reason";
import type { AdapterEvent, OcxProviderContinuationState, OcxUsage } from "../types";
import { attemptDeliveryRecorder } from "../usage/attempt-delivery";
import { adapterFailureFromEvent, responsesUsage, uuid } from "./internal";
import { JsonOutput, type JsonOutputOptions } from "./json-output";
import { createMaxOutputCompletion } from "./max-output-completion";

type JsonOptions = JsonOutputOptions & {
  onProviderState?: (state: OcxProviderContinuationState) => void;
  /** Raw adapter-reported usage before wire normalization (see bridgeToResponsesSSE onUsage). */
  onUsage?: (usage: OcxUsage | undefined) => void;
  translatorBudget?: TranslatorBudget;
  /**
   * False when the body is not what the client receives: a direct client encoder counts its
   * own relayed frames and folds the same events here only for the completion effects.
   */
  recordBufferedDelivery?: boolean;
};

/** Build a buffered Responses result within a caller-owned or temporary translator budget. */
export function buildResponseJSON(
  events: AdapterEvent[],
  modelId: string,
  options?: JsonOptions,
): Record<string, unknown> {
  // Default-budget safety net: a caller that omits the budget gets a bounded
  // default (disposed with the call), never the unbounded append path.
  const ownsBudget = !options?.translatorBudget;
  const budget = options?.translatorBudget ?? createTranslatorBudget();
  try {
    const body = buildResponseJSONWithBudget(events, modelId, { ...options, translatorBudget: budget });
    // Buffered delivery has no per-frame recorder; retain its existing one-shot attribution.
    if (options?.translatorBudget && options.recordBufferedDelivery !== false) {
      attemptDeliveryRecorder(budget)?.noteBufferedDelivery(body);
    }
    if (body.status === "completed" && options?.compaction
      && !events.some(event => event.type === "done" && event.compactionEncryptedContent)) options.compactionRetention?.commit();
    return body;
  } finally {
    for (const event of events) {
      releaseTranslatedEvent(event, budget);
      releaseCompactionCiphertextLease(event, budget);
    }
    if (ownsBudget) budget.dispose();
  }
}

function buildResponseJSONWithBudget(
  events: AdapterEvent[],
  modelId: string,
  options: JsonOptions & { translatorBudget: TranslatorBudget },
): Record<string, unknown> {
  const responseId = `resp_${uuid()}`;
  const budget = options.translatorBudget;
  const items = new JsonOutput(options, budget);
  let usage: OcxUsage | undefined;
  let errorEvent: Extract<AdapterEvent, { type: "error" }> | undefined;
  let incompleteEvent: Extract<AdapterEvent, { type: "incomplete" }> | undefined;
  let endTurn: boolean | undefined;
  let stopReason: "max_output_tokens" | "content_filter" | undefined;
  let cleanDone = false;
  let sawTerminal = false;
  const maxOutputCompletion = createMaxOutputCompletion(options);
  let compactionEncryptedContent: string | undefined;

  for (const e of events) {
    maxOutputCompletion.observe(e);
    if (errorEvent) {
      if (e.type === "error" || e.type === "incomplete" || e.type === "done") usage = e.usage ?? usage;
      releaseTranslatedEvent(e, budget);
      continue;
    }
    errorEvent = items.handle(e);
    switch (e.type) {
      case "error":
        errorEvent = e;
        sawTerminal = true;
        usage = e.usage ?? usage;
        break;
      case "incomplete":
        incompleteEvent = e;
        usage = e.usage ?? usage;
        sawTerminal = true;
        endTurn = e.endTurn;
        if (e.providerState) options.onProviderState?.(e.providerState);
        break;
      case "done":
        usage = e.usage;
        compactionEncryptedContent = e.compactionEncryptedContent;
        sawTerminal = true;
        endTurn = e.endTurn;
        cleanDone = !isTruncatedStopReason(e.stopReason);
        if (e.providerState) options.onProviderState?.(e.providerState);
        {
          const truncation = truncationReasonFor(e.stopReason);
          if (truncation) stopReason = truncation;
        }
        break;
    }
    releaseTranslatedEvent(e, budget);
  }

  const { output, undeclaredToolMessage } = items.finish(cleanDone && !errorEvent && !incompleteEvent, compactionEncryptedContent);
  const failure = errorEvent ? adapterFailureFromEvent(errorEvent) : undefined;
  if (failure && undeclaredToolMessage !== undefined) failure.error.message = undeclaredToolMessage;
  const gracefulComplete = maxOutputCompletion.completed && !errorEvent;
  const status = errorEvent
    ? "failed"
    : !gracefulComplete && (incompleteEvent || stopReason)
      ? "incomplete"
      : sawTerminal
        ? "completed"
        : "incomplete";
  options.onUsage?.(incompleteEvent?.usage ?? usage);
  return {
    id: responseId, object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status,
    model: modelId, output,
    ...(endTurn !== undefined ? { end_turn: endTurn } : {}),
    ...(failure ? { error: failure.error, last_error: failure.error } : {}),
    ...(failure && isCyberPolicyCode(failure.error.code)
      ? { retryable: false }
      : errorEvent?.retryable !== undefined ? { retryable: errorEvent.retryable } : {}),
    ...incompleteDetails(incompleteEvent, stopReason, gracefulComplete, sawTerminal),
    usage: responsesUsage(incompleteEvent?.usage ?? usage),
  };
}

function incompleteDetails(
  event: Extract<AdapterEvent, { type: "incomplete" }> | undefined,
  stopReason: string | undefined,
  gracefulComplete: boolean,
  sawTerminal: boolean,
) {
  if (!gracefulComplete && event) {
    return {
      incomplete_details: {
        reason: truncationReasonFor(event.reason) ?? event.reason,
        ...(event.message ? { message: event.message } : {}),
        ...(event.retryable !== undefined ? { retryable: event.retryable } : {}),
      },
    };
  }
  if (!gracefulComplete && stopReason === "max_output_tokens") return { incomplete_details: { reason: "max_output_tokens" } };
  if (stopReason === "content_filter") return { incomplete_details: { reason: "content_filter" } };
  if (!sawTerminal) return { incomplete_details: { reason: "adapter_eof" } };
  return {};
}
