import type { AdapterEvent } from "../types";
import { releaseTranslatedEvent, type TranslatorBudget } from "../lib/translator-budget";
import { isTruncatedStopReason } from "./truncated-stop-reason";

/** These adapters preserve the tool catalog for prefix reuse but must return only a summary. */
export function usesTextOnlyCompaction(adapterName: string): boolean {
  return adapterName === "anthropic" || adapterName === "openai-chat";
}

type SummaryFailure = { type: "upstream_error"; code: "compaction_invalid_summary"; message: string };
const summaryFailures = new WeakMap<object, SummaryFailure>();

/** Only the summary guard can originate this verdict. Provider error fields are never evidence. */
export function bufferedCompactionFailure(response: Response): SummaryFailure | undefined {
  return summaryFailures.get(response);
}

export function bindBufferedCompactionFailure(response: Response, event: AdapterEvent | undefined): Response {
  const failure = event && summaryFailures.get(event);
  if (failure) summaryFailures.set(response, failure);
  return response;
}

/** Keep only visible prose and terminal events in a routed summary. */
export async function* guardCompactionSummary(
  events: AsyncIterable<AdapterEvent>,
  budget: TranslatorBudget,
  policy: "text-only" | "vertex" = "text-only",
): AsyncGenerator<AdapterEvent> {
  let hasText = false;
  let attemptedTool = false;
  for await (const event of events) {
    if (event.type === "text_delta" && !event.anthropicThinkingSignature) {
      hasText ||= event.text.trim().length > 0;
      yield event;
      continue;
    }
    if (event.type === "error" || event.type === "incomplete") {
      yield event;
      return;
    }
    if (event.type === "done") {
      if (!isTruncatedStopReason(event.stopReason)
        // An absent stop reason is accepted, as on every other completion path: some
        // Anthropic-compatible endpoints omit it. An explicit non-terminal reason is not.
        && ((policy === "text-only" && attemptedTool) || !hasText
          || (event.stopReason !== undefined && event.stopReason !== "end_turn" && event.stopReason !== "stop_sequence"))) {
        releaseTranslatedEvent(event, budget);
        const failure: SummaryFailure = {
          type: "upstream_error", code: "compaction_invalid_summary",
          message: policy === "text-only"
            ? "Compaction requires a non-empty text summary without tool calls and a normal completion."
            : "Compaction requires a non-empty text summary and a normal completion.",
        };
        const error = { type: "error", status: 502, errorType: failure.type, code: failure.code,
          message: failure.message, retryable: false, usage: event.usage } as const;
        summaryFailures.set(error, failure);
        yield error;
      } else {
        yield event;
      }
      return;
    }
    if (event.type === "tool_call_start" || event.type === "tool_call_delta" || event.type === "tool_call_end"
      || event.type === "web_search_call_begin" || event.type === "web_search_call_end") attemptedTool = true;
    releaseTranslatedEvent(event, budget);
    yield { type: "heartbeat" };
  }
}
