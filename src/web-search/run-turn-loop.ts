import { currentTurnReplayState, turnReplayRefusal } from "../lib/turn-replay-gate";
import type { AdapterEvent, OcxMessage, OcxParsedRequest, OcxProviderConfig } from "../types";
import { isTruncatedStopReason } from "../responses/truncated-stop-reason";
import type { SidecarOutcomeRecorder } from "./executor";
import type { AuxiliaryModelSend } from "../lib/request-execution-budget";
import { UPSTREAM_RESET_REPLAY_REFUSED_CODE, replayRefusalEvent } from "../lib/upstream-retry";
import { isTranslatorBudgetExceededError, type TranslatorBudget } from "../lib/translator-budget";
import { restoreSidecarSearchResults } from "./sidecar-search-replay";
import type { SidecarPlan } from "./index";
import { buildWebSearchTool } from "./synthetic-tool";
import { hasVisibleAssistantText, scanEventsForWebSearch } from "./loop";
import { guardEmptyCompletionEventStream } from "../server/responses/empty-completion-guard";
import { jsonUtf8Bytes } from "../lib/json-byte-size";
import { iterationContent, liveTypes } from "../lib/sidecar-tool-loop";
import { createSearchCalls, forcedAnswerNudge, forcedAnswerRetryNudge, searchRoundMessages } from "../lib/sidecar-search";

export function runTurnWebSearchIterationLimit(maxSearches: number): number {
  return maxSearches + 3;
}

interface RunTurnWebSearchDeps {
  parsed: OcxParsedRequest;
  plan: SidecarPlan;
  /** Required for the openai backend (ChatGPT forward path). */
  forwardProvider?: OcxProviderConfig;
  forwardHeaders?: Headers;
  /** Operator key for the exa backend; read from config by the caller. */
  exaApiKey?: string;
  abortSignal?: AbortSignal;
  recordSidecarOutcome?: SidecarOutcomeRecorder;
  dispatchSidecarSend?: AuxiliaryModelSend;
  /** Preserve the request's opt-in empty-completion retry before the search cap. */
  emptyCompletionRetry?: boolean;
  /**
   * Optional request translator budget. When present the loop charges what it
   * retains — each iteration's buffered event batch and the replay history it
   * appends to messages — with its own local byte counters, and releases
   * exactly those totals when the retention ends. It deliberately does NOT use
   * the shared event-ownership WeakMap helpers: other owners (queue, bridge,
   * output collector) may hold independent leases on the same event objects.
   */
  translatorBudget?: TranslatorBudget;
  /**
   * Dispatch one more routed-model iteration. Iterations 2+ get a fresh event
   * stream from the runTurn transport with the grown message history.
   */
  dispatch: (iterParsed: OcxParsedRequest) => AsyncIterable<AdapterEvent>;
}

/**
 * Parsed request for the FIRST iteration when the runTurn web-search loop is
 * active: same request plus the synthetic tool so the model can ask to search.
 */
export function runTurnWebSearchInitialParsed(parsed: OcxParsedRequest): OcxParsedRequest {
  // Runs before the first dispatch: put recorded results back into replayed search pairs (#7269).
  restoreSidecarSearchResults(parsed);
  return {
    ...parsed,
    context: {
      ...parsed.context,
      tools: [...(parsed.context.tools ?? []), buildWebSearchTool()],
    },
  };
}

function replayBudget(deps: RunTurnWebSearchDeps, messages: OcxMessage[]) {
  let bufferedBytes = 0;
  let historyBytes = 0;
  const chargeBuffered = (event: AdapterEvent): void => {
    if (!deps.translatorBudget) return;
    const bytes = jsonUtf8Bytes(event) + (bufferedBytes === 0 ? 2 : 1);
    deps.translatorBudget.chargeRetained(bytes, { kind: "retained_collectors" });
    bufferedBytes += bytes;
  };
  const releaseBuffered = (): void => {
    if (!deps.translatorBudget || bufferedBytes === 0) return;
    deps.translatorBudget.releaseRetained(bufferedBytes, { kind: "retained_collectors" });
    bufferedBytes = 0;
  };
  const chargeHistory = (message: OcxMessage): void => {
    if (!deps.translatorBudget) return;
    const bytes = jsonUtf8Bytes(message) + 1;
    deps.translatorBudget.chargeRetained(bytes, { kind: "request_copies" });
    historyBytes += bytes;
  };
  const releaseHistory = (): void => {
    if (!deps.translatorBudget || historyBytes === 0) return;
    deps.translatorBudget.releaseRetained(historyBytes, { kind: "request_copies" });
    historyBytes = 0;
  };
  const budgetErrorEvent = (): AdapterEvent => ({
    type: "error",
    status: 502,
    errorType: "upstream_error",
    code: "translation_buffer_limit",
    message: "upstream translation buffer exceeded the safe limit",
  });
  const appendMessage = (message: OcxMessage): void => {
    chargeHistory(message);
    messages.push(message);
  };
  return { appendMessage, chargeBuffered, releaseBuffered, releaseHistory, budgetErrorEvent };
}

function abortEvent(): AdapterEvent {
  return { type: "error", message: "client closed request during web-search" };
}

async function* collectIteration(source: AsyncIterable<AdapterEvent>, deps: RunTurnWebSearchDeps,
  chargeBuffered: (event: AdapterEvent) => void): AsyncGenerator<AdapterEvent, {
    terminal: AdapterEvent;
    split: ReturnType<typeof scanEventsForWebSearch>;
    replayEvents: AdapterEvent[];
    streamedCount: number;
  } | undefined> {
  const { abortSignal, plan } = deps;
  const events: AdapterEvent[] = [];
  let liveWindowOpen = plan.streamRoutedModelOutput;
  let streamedCount = 0;
  try {
    for await (const e of source) {
      if (abortSignal?.aborted) {
        yield abortEvent();
        return;
      }
      if (e.type === "error") {
        yield e;
        return;
      }
      if (e.type === "heartbeat") {
        yield e;
        continue;
      }
      chargeBuffered(e);
      events.push(e);
      if (liveWindowOpen && liveTypes.has(e.type)) {
        streamedCount++;
        yield e;
        continue;
      }
      liveWindowOpen = false;
      if (e.type !== "done" && e.type !== "incomplete") yield { type: "heartbeat" };
    }
  } catch (e) {
    if (isTranslatorBudgetExceededError(e)) throw e;
    yield { type: "error", message: e instanceof Error ? e.message : String(e) };
    return;
  }
  const terminals = events.filter(e => e.type === "done" || e.type === "incomplete");
  if (terminals.length !== 1 || terminals[0] !== events.at(-1)) {
    yield { type: "error", status: 502, errorType: "upstream_error",
      message: "web-search runTurn stream must end with exactly one terminal event" };
    return;
  }
  const split = scanEventsForWebSearch(events);
  const terminal = terminals[0];
  const replayEvents = split.passthrough.slice(streamedCount);
  return { split, terminal, replayEvents, streamedCount };
}

function needsForcedRecovery(split: ReturnType<typeof scanEventsForWebSearch>, parsed: OcxParsedRequest, retries: number) {
  const terminal = split.passthrough.find(event => event.type === "done");
  if (!terminal) return false;
  if (!split.hasMalformedToolCall && (isTruncatedStopReason(terminal.stopReason)
    || split.hasRealToolCall || hasVisibleAssistantText(split.passthrough))) return false;
  console.warn("[web-search-runturn] unusable forced answer", JSON.stringify({
    model: parsed.modelId, recoveryAttempt: retries, searchCalls: split.calls.length,
    malformed: split.hasMalformedToolCall, stopReason: terminal.stopReason,
    eventTypes: [...new Set(split.passthrough.map(event => event.type))],
  }));
  return true;
}

export async function* runTurnWebSearchLoop(
  first: AsyncIterable<AdapterEvent>,
  deps: RunTurnWebSearchDeps,
): AsyncGenerator<AdapterEvent> {
  const { parsed, plan, abortSignal } = deps;
  const turnReplay = currentTurnReplayState();
  const dispatch = (iterParsed: OcxParsedRequest): AsyncIterable<AdapterEvent> => turnReplayRefusal(turnReplay) === undefined
    ? deps.dispatch(iterParsed)
    : (async function* () { yield replayRefusalEvent(UPSTREAM_RESET_REPLAY_REFUSED_CODE, true); })();
  const messages: OcxMessage[] = [...parsed.context.messages];
  const allTools = [...(parsed.context.tools ?? []), buildWebSearchTool()];
  const HARD_CAP = runTurnWebSearchIterationLimit(plan.maxSearches);
  let source = first;
  const { appendMessage, chargeBuffered, releaseBuffered, releaseHistory, budgetErrorEvent } = replayBudget(deps, messages);
  const search = createSearchCalls(parsed, {
    ...plan, exaApiKey: deps.exaApiKey, dispatchSidecarSend: deps.dispatchSidecarSend,
    forwardProvider: deps.forwardProvider, forwardHeaders: deps.forwardHeaders,
    recordSidecarOutcome: deps.recordSidecarOutcome, beforeSidecarDispatch: plan.forwardSidecar?.beforeDispatch,
  }, abortSignal, appendMessage, true);
  let emptyAnswerRetries = 0;
  let ordinaryEmptyRetries = 0;
  let currentParsed = runTurnWebSearchInitialParsed(parsed);
  try {
    for (let i = 0; i < HARD_CAP; i++) {
      releaseBuffered();
      if (abortSignal?.aborted) {
        yield abortEvent();
        return;
      }
      if (deps.emptyCompletionRetry && search.spent < plan.maxSearches
        && ordinaryEmptyRetries === 0) {
        source = guardEmptyCompletionEventStream({
          firstEvents: source,
          continuation: () => {
            ordinaryEmptyRetries++;
            return dispatch(currentParsed);
          },
        });
      }
      const collected = yield* collectIteration(source, deps, chargeBuffered);
      if (!collected) return;
      const { terminal, replayEvents, split } = collected;
      if (terminal.type === "incomplete") {
        for (const e of replayEvents) yield e;
        return;
      }
      const forceAnswer = search.spent >= plan.maxSearches;
      const shouldLoop = split.calls.length > 0 && !split.hasRealToolCall;
      if (!shouldLoop) {
        if (forceAnswer && needsForcedRecovery(split, parsed, emptyAnswerRetries)) {
          if (!split.hasMalformedToolCall && !split.hasRealToolCall && emptyAnswerRetries === 0) {
            if (i + 1 === HARD_CAP) break;
            emptyAnswerRetries++;
            console.warn("[web-search-runturn] empty forced answer — retrying once without tools");
            yield { type: "heartbeat" };
            if (abortSignal?.aborted) { yield abortEvent(); return; }
            source = dispatch({
              ...parsed,
              options: { ...parsed.options, toolChoice: "none" as const },
              context: {
                ...parsed.context,
                messages: [
                  ...messages,
                  ...(search.count > 0 ? [forcedAnswerNudge()] : []),
                  forcedAnswerRetryNudge(),
                ],
                tools: [],
              },
            });
            continue;
          }
          yield {
            type: "error",
            status: 502,
            errorType: "upstream_error",
            message: "forced-answer pass produced no usable assistant output",
          };
          return;
        }
        search.logDone(i);
        for (const e of replayEvents) yield e;
        return;
      }
      for (const event of replayEvents) {
        if (event.type === "text_delta" && event.anthropicThinkingSignature) yield event;
      }
      const content = iterationContent(split.passthrough, "runTurn", collected.streamedCount);
      for (const message of searchRoundMessages(content, split.calls)) appendMessage(message);
      for (const call of split.calls) {
        if (abortSignal?.aborted) { yield abortEvent(); return; }
        yield* search.runSearchCall(call);
      }
      if (abortSignal?.aborted) {
        yield abortEvent();
        return;
      }
      if (i + 1 === HARD_CAP) break;
      const nextForceAnswer = search.spent >= plan.maxSearches;
      const iterParsed: OcxParsedRequest = {
        ...parsed,
        context: {
          ...parsed.context,
          messages: nextForceAnswer && search.count > 0
            ? [...messages, forcedAnswerNudge()]
            : messages,
          tools: allTools,
        },
      };
      currentParsed = iterParsed;
      source = dispatch(iterParsed);
    }
    yield { type: "error", message: "web-search runTurn loop exceeded its iteration cap" };
  } catch (error) {
    if (!isTranslatorBudgetExceededError(error)) throw error;
    yield budgetErrorEvent();
  } finally {
    releaseBuffered();
    releaseHistory();
  }
}
