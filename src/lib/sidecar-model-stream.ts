import { enableAnthropicReplayCapture, takeAnthropicReplay, type AnthropicReplaySnapshot } from "../adapters/anthropic-replay";
import type { ProviderAdapter } from "../adapters/base";
import type { AdapterEvent, OcxParsedRequest } from "../types";
import {
  isAutomaticReplayBlocked,
  isReplayRefusalCode,
  hasExplicitClientReplayVeto,
  replayRefusalEvent,
  SendBudgetExhaustedError,
} from "./upstream-retry";
import { unwrapUpstreamRetryEvidenceError } from "../codex/auth-context";
import { isLocalOAuthPoolRefusal } from "../server/responses/core-errors";
import {
  isTranslatorBudgetExceededError,
  TRANSLATOR_MAX_TURN_BYTES,
  TranslatorBudgetExceededError,
  createTranslatorBudget,
  TRANSLATOR_MAX_CALL_ARGUMENT_BYTES,
} from "./translator-budget";
import {
  parseStreamWithProgress,
  RoutedModelInactivityError,
  WebSearchConsumerInactivityError,
  WebSearchStreamProtocolError,
  WebSearchAdapterEventError,
} from "../web-search/progress-stream";
import { createStaleAdvisorFilter, type createAdvisorCallResolver, type AdvisorSidecarStep } from "../server/responses/advisor-slot";
import { createAdapterEventQueue } from "../adapters/run-turn-queue";
import { idleDeadline } from "./abort";
import { releaseProviderRequestSlot } from "../providers/request-pacing";
import type { SidecarDeps, ModelTurn, IterationResponse } from "./sidecar-model";
import { LoopError } from "../server/responses/sidecar-loop-error";
import { liveTypes } from "./sidecar-tool-loop";

function createIterationEventBudget() {
  const budget = createTranslatorBudget();
  let firstEvent = true;
  let argumentBytes: number | undefined;
  let trailingHighSurrogate = false;
  return {
    retain(event: AdapterEvent, coalescedIntoTail = false): void {
      if (event.type === "heartbeat") return;
      if (event.type === "tool_call_start") {
        argumentBytes = 0;
        trailingHighSurrogate = false;
      } else if (event.type === "tool_call_delta" && argumentBytes !== undefined) {
        const chunk = event.arguments;
        argumentBytes += Buffer.byteLength(chunk);
        if (trailingHighSurrogate && /^[\uDC00-\uDFFF]/.test(chunk)) argumentBytes -= 2;
        if (chunk.length > 0) trailingHighSurrogate = /[\uD800-\uDBFF]$/.test(chunk);
        if (argumentBytes > TRANSLATOR_MAX_CALL_ARGUMENT_BYTES) {
          throw new TranslatorBudgetExceededError("tool_args", TRANSLATOR_MAX_CALL_ARGUMENT_BYTES);
        }
      } else {
        argumentBytes = undefined;
        trailingHighSurrogate = false;
      }
      const appended = coalescedIntoTail
        ? event.type === "text_delta" ? event.text : event.type === "thinking_delta" ? event.thinking : undefined
        : undefined;
      if (appended !== undefined) {
        budget.chargeRetained(Buffer.byteLength(JSON.stringify(appended)) - 2, {
          kind: "retained_collectors",
        });
        return;
      }
      budget.chargeRetained(Buffer.byteLength(JSON.stringify(event)) + (firstEvent ? 2 : 1), {
        kind: "retained_collectors",
      });
      firstEvent = false;
    },
    dispose: () => budget.dispose(),
  };
}

export async function collectMedia(turn: ModelTurn, iterParsed: OcxParsedRequest,
  deps: SidecarDeps & { onProducerEnd?: () => void }): Promise<IterationResponse> {
  const { signal, internalAbort, adapter, stallTimeoutMs, waitForRequestSlot } = turn;
  const { parsed, incomingMeta: { translatorBudget } } = deps;
  const pacingSlot = (await waitForRequestSlot?.(signal)) || undefined;
  const queue = createAdapterEventQueue({
    onBacklogExceeded: () => internalAbort.abort("runTurn backlog exceeded"),
  });
  const iterationBudget = createIterationEventBudget();
  let accepting = true;
  let collectionError: unknown;
  const closeOnAbort = (): void => { accepting = false; queue.close(); };
  signal.addEventListener("abort", closeOnAbort, { once: true });
  const emit = (event: AdapterEvent): void => {
    if (!accepting || signal.aborted) return;
    try {
      iterationBudget.retain(event, queue.push(event));
    } catch (error) {
      collectionError = error;
      closeOnAbort();
      internalAbort.abort(error);
      throw error;
    }
  };
  let timedOut = false;
  const idle = idleDeadline(stallTimeoutMs, () => {
    timedOut = true;
    internalAbort.abort(`runTurn inactivity timeout after ${stallTimeoutMs}ms`);
    queue.close();
  });
  const events: AdapterEvent[] = [];
  try {
    deps.onAttemptSend?.();
    turn.usage.dispatch();
    turn.activeProducers++;
    let producer: Promise<void>;
    try {
      producer = adapter.runTurn!(iterParsed, {
        ...deps.incomingMeta,
        headers: turn.headers ? new Headers(turn.headers) : new Headers(),
        ...(deps.incomingMeta.providerName ? { providerName: deps.incomingMeta.providerName } : {}),
        abortSignal: signal,
        translatorBudget,
        pacingSlot,
      }, emit);
    } catch (err) { producer = Promise.reject(err); }
    void producer.then(closeOnAbort).catch(err => {
      if (accepting) {
        collectionError = err;
        if (isTranslatorBudgetExceededError(err)) internalAbort.abort(err);
      }
      closeOnAbort();
    }).finally(() => { turn.activeProducers--; deps.onProducerEnd?.(); });
    idle.reset();
    for await (const event of queue.stream()) {
      if (timedOut) break;
      idle.reset();
      if (event.type !== "heartbeat") events.push(event);
    }
  } finally {
    releaseProviderRequestSlot(pacingSlot);
    accepting = false;
    idle.cancel();
    signal.removeEventListener("abort", closeOnAbort);
    iterationBudget.dispose();
  }
  if (collectionError) {
    if (isTranslatorBudgetExceededError(collectionError)) throw collectionError;
    const refusal = unwrapUpstreamRetryEvidenceError(collectionError);
    if (isLocalOAuthPoolRefusal(refusal)) throw refusal;
    throw new LoopError(502, collectionError instanceof Error ? collectionError.message : String(collectionError));
  }
  if (timedOut) {
    throw new LoopError(504, `runTurn inactivity timeout after ${stallTimeoutMs}ms during image-bridge`);
  }
  if (iterParsed._cursorConversationId) {
    parsed._cursorConversationId = iterParsed._cursorConversationId;
  }
  const errorEvent = events.find(e => e.type === "error");
  if (errorEvent && errorEvent.type === "error") {
    turn.usage.take(errorEvent.usage);
    if (errorEvent.code === "translation_buffer_limit") {
      throw new TranslatorBudgetExceededError("retained_collectors", TRANSLATOR_MAX_TURN_BYTES);
    }
    if (isReplayRefusalCode(errorEvent.code)) {
      const refusal = replayRefusalEvent(errorEvent.code, errorEvent.retryable === false);
      throw new LoopError(refusal.status, refusal.message, refusal);
    }
    throw new LoopError(502, errorEvent.message, errorEvent.code === "context_length_exceeded" ? errorEvent : undefined);
  }
  if (signal.aborted) throw new LoopError(499, "client closed request during image-bridge");
  return { response: new Response(new Uint8Array(0), { status: 200 }), responseAdapter: adapter, parsed: iterParsed, collectedEvents: events };
}

function validateTerminal(turn: ModelTurn, events: AdapterEvent[], response: Response) {
  const { deps, search } = turn;
  const name = search ? "Web-search" : "Image-bridge";
  const terminalIndexes = events.flatMap((event, index) =>
    event.type === "done" || event.type === "incomplete" || event.type === "error" ? [index] : []);
  if (terminalIndexes.length !== 1 || terminalIndexes[0] !== events.length - 1) {
    throw new LoopError(502, `${name} adapter stream protocol error: expected one final terminal event, received ${terminalIndexes.length}`);
  }
  const terminal = events[terminalIndexes[0]!];
  if (terminal.type === "error") {
    if (terminal.code === "translation_buffer_limit") {
      throw new TranslatorBudgetExceededError("retained_collectors", TRANSLATOR_MAX_TURN_BYTES);
    }
    if (!search) throw new LoopError(terminal.status ?? 502, terminal.message, terminal);
    if (isReplayRefusalCode(terminal.code)) {
      const refusal = replayRefusalEvent(terminal.code, terminal.retryable === false || hasExplicitClientReplayVeto(response));
      throw new LoopError(refusal.status, refusal.message, { ...terminal, ...refusal });
    }
    throw new LoopError(502, terminal.message, terminal.code === "context_length_exceeded" ? terminal : undefined);
  }
  deps.thinkingRecovery?.observeIteration(events);
}

function streamFailure(error: WebSearchAdapterEventError, response: Response) {
  const event = isReplayRefusalCode(error.event.code)
    ? { ...error.event, ...replayRefusalEvent(error.event.code, error.event.retryable === false || hasExplicitClientReplayVeto(response)) }
    : isAutomaticReplayBlocked(response)
    ? { ...error.event, message: "Provider stream error: upstream diagnostic withheld for a non-replayable failure", retryable: false as const }
    : error.event;
  return event;
}

export async function* consumeMedia(turn: ModelTurn, prepared: IterationResponse): AsyncGenerator<AdapterEvent, AdapterEvent[]> {
  const { signal, deps, internalAbort, stallTimeoutMs } = turn;
  const translatorBudget = deps.incomingMeta.translatorBudget;
  const events: AdapterEvent[] = prepared.collectedEvents ?? [];
  const iterationBudget = prepared.collectedEvents ? undefined : createIterationEventBudget();
  try {
    if (iterationBudget) {
      const parse = async function* (current: IterationResponse): AsyncGenerator<AdapterEvent> {
        if (!current.response.ok && deps.thinkingRecovery) {
          yield await deps.thinkingRecovery.projectHttpFailure(current.response, signal);
          return;
        }
        try {
          yield* parseStreamWithProgress(current.response, current.responseAdapter.parseStream.bind(current.responseAdapter), {
            signal, inactivityTimeoutMs: stallTimeoutMs, translatorBudget,
            preserveAdapterError: deps.thinkingRecovery !== undefined || isAutomaticReplayBlocked(current.response),
            onErrorUsage: turn.usage.take,
          });
        } catch (error) {
          if (!(error instanceof WebSearchAdapterEventError)) throw error;
          if (!error.replaySafe) yield { type: "heartbeat", replayUnsafe: true };
          yield streamFailure(error, current.response);
        }
      };
      const source = deps.thinkingRecovery && prepared.retryThinking
        ? deps.thinkingRecovery.wrap(parse(prepared), async function* () {
            yield* parse(await prepared.retryThinking!());
          }, () => prepared.responseAdapter.name, !isAutomaticReplayBlocked(prepared.response), prepared.response, prepared.parsed)
        : parse(prepared);
      for await (const event of source) {
        if (event.type === "heartbeat") yield event;
        else {
          iterationBudget.retain(event);
          events.push(event);
        }
      }
    }
  } catch (error) {
    if (isTranslatorBudgetExceededError(error)) {
      internalAbort.abort(error);
      throw error;
    }
    if (signal.aborted) throw new LoopError(499, "client closed request during image-bridge");
    if (error instanceof LoopError || isLocalOAuthPoolRefusal(error)) throw error;
    if (error instanceof SendBudgetExhaustedError) throw new LoopError(429, error.message,
      { type: "error", status: 429, errorType: "rate_limit_error", code: error.code, message: error.message, retryable: false });
    if (error instanceof RoutedModelInactivityError || error instanceof WebSearchConsumerInactivityError) throw new LoopError(504, error.message);
    if (error instanceof WebSearchStreamProtocolError) throw new LoopError(502, error.message);
    throw new LoopError(502, `Provider stream error: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    iterationBudget?.dispose();
  }
  validateTerminal(turn, events, prepared.response);
  return events;
}

export interface SearchEvents {
  events: AdapterEvent[];
  streamedPassthroughCount: number;
  commentaryBreaks?: ReadonlySet<number>;
  anthropicReplay?: AnthropicReplaySnapshot;
  resolveAdvisorCall?: ReturnType<typeof createAdvisorCallResolver>;
}

function canRecover(turn: ModelTurn, prepared: IterationResponse, error: WebSearchAdapterEventError) {
  return !turn.signal.aborted && error.replaySafe && error.event.retryable !== false
    && !isReplayRefusalCode(error.event.code) && !isAutomaticReplayBlocked(prepared.response)
    && turn.deps.thinkingRecovery?.prepareEvent(error.event.message, prepared.responseAdapter.name, prepared.parsed, prepared.response);
}

export async function* consumeSearch(turn: ModelTurn, prepared: IterationResponse,
  deps: SidecarDeps & { advisor?: AdvisorSidecarStep; streamRoutedModelOutput?: boolean },
  replaySnapshots: Set<AnthropicReplaySnapshot>): AsyncGenerator<AdapterEvent, SearchEvents> {
  const { signal, stallTimeoutMs: routedModelStallTimeoutMs } = turn;
  const translatorBudget = deps.incomingMeta.translatorBudget;
  const events: AdapterEvent[] = [];
  let liveWindowOpen = deps.streamRoutedModelOutput === true;
  let streamedPassthroughCount = 0;
  let commentaryBreaks: Set<number> | undefined;
  let anthropicReplay: AnthropicReplaySnapshot | undefined;
  let releaseCapture: (() => void) | undefined;
  const cooling = deps.advisor?.coolingDown() === true;
  const replayStaleAdvisor = cooling && prepared.responseAdapter.name === "anthropic";
  try {
    const parse: ProviderAdapter["parseStream"] = (response, budget) => {
      if (prepared.responseAdapter.name === "anthropic") releaseCapture = enableAnthropicReplayCapture(response);
      return prepared.responseAdapter.parseStream(response, budget);
    };
    const filter = cooling ? createStaleAdvisorFilter(replayStaleAdvisor ? undefined : translatorBudget, prepared.resolveAdvisorCall!) : undefined;
    for await (const raw of parseStreamWithProgress(prepared.response, parse, {
      signal,
      inactivityTimeoutMs: routedModelStallTimeoutMs,
      translatorBudget,
      preserveAdapterError: deps.thinkingRecovery !== undefined || isAutomaticReplayBlocked(prepared.response),
      onErrorUsage: usage => {
        turn.errorUsage = usage;
        turn.usage.take(usage);
      },
    })) {
      const event = filter ? filter(raw) : raw;
      if (!event) {
        if (replayStaleAdvisor) events.push(raw);
        continue;
      }
      if (raw.type === "done" && event.type === "error") throw new LoopError(502, event.message, event);
      if (event.type === "done") {
        anthropicReplay = takeAnthropicReplay(event);
        if (anthropicReplay) replaySnapshots.add(anthropicReplay);
      }
      if (event.type === "heartbeat") yield event;
      else if (event.type === "text_delta" && event.phase === "commentary" && !event.anthropicThinkingSignature) {
        if (liveWindowOpen && events.at(-1)?.type === "text_delta") (commentaryBreaks ??= new Set()).add(streamedPassthroughCount);
        turn.outputStarted = true;
        yield event;
      } else {
        liveWindowOpen &&= liveTypes.has(event.type);
        if (liveWindowOpen) {
          turn.outputStarted = true;
          streamedPassthroughCount++;
          yield* turn.browser.deliver([event], translatorBudget);
        } else {
          yield* turn.browser.release();
        }
        events.push(event);
      }
    }
  } catch (error) {
    if (isTranslatorBudgetExceededError(error) || error instanceof SendBudgetExhaustedError || isLocalOAuthPoolRefusal(error)) throw error;
    if (signal.aborted) throw new LoopError(499, "client closed request during web-search");
    if (error instanceof WebSearchAdapterEventError) {
      if (prepared.retryThinking && canRecover(turn, prepared, error)) {
        return yield* consumeSearch(turn, await prepared.retryThinking(), deps, replaySnapshots);
      }
      const event = streamFailure(error, prepared.response);
      throw new LoopError(event.status ?? 502, event.message, event);
    }
    if (error instanceof LoopError) throw error;
    if (error instanceof RoutedModelInactivityError) throw new LoopError(504, error.message, undefined, undefined,
      { code: "generation_timeout", value: error.timeoutMs });
    if (error instanceof WebSearchConsumerInactivityError) throw new LoopError(504, error.message, undefined, undefined,
      { code: "turn_inactivity", value: error.timeoutMs });
    if (error instanceof WebSearchStreamProtocolError) throw new LoopError(502, error.message);
    throw new LoopError(502, `Provider stream error: ${error instanceof Error ? error.message : String(error)}`);
  } finally { releaseCapture?.(); }
  validateTerminal(turn, events, prepared.response);
  return { streamedPassthroughCount, commentaryBreaks, events, anthropicReplay, resolveAdvisorCall: prepared.resolveAdvisorCall };
}
