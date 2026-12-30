import { carryProxyIncompleteContext } from "../lib/client-error-body";
import { isTranslatorBudgetExceededError, releaseTranslatedEvent, type TranslatorBudget } from "../lib/translator-budget";
import { releaseCompactionCiphertextLease } from "../responses/compaction";
import { awaitThoughtSignatureDurability } from "../responses/thought-signature-replay";
import { resolveStallTimeoutSec } from "../stall-timeout";
import type { AdapterEvent } from "../types";
import { SseEvents } from "./sse-events";
import { SseState, type SseOptions } from "./sse-state";
import { SseTerminal } from "./sse-terminal";

export type { ResponsesTerminalStatus } from "./sse-state";

function adapterIterator(events: AsyncIterable<AdapterEvent>, budget: TranslatorBudget, onCancel?: () => void) {
  const releaseEvent = (event: AdapterEvent) => {
    releaseTranslatedEvent(event, budget);
    releaseCompactionCiphertextLease(event, budget);
  };
  const it = events[Symbol.asyncIterator]();
  let iteratorStarted = false;
  let iteratorReturned = false;
  const returnIterator = () => {
    if (iteratorReturned) return;
    iteratorReturned = true;
    const finishReturn = () => {
      try {
        void it.return?.()?.catch(() => {});
      } catch {
        /* synchronous iterator cleanup failure is also best-effort */
      }
    };
    if (!iteratorStarted) {
      iteratorStarted = true;
      try {
        void it.next().then(next => {
          try { if (!next.done) releaseEvent(next.value); } finally { finishReturn(); }
        }, finishReturn).catch(() => {});
      } catch {
        finishReturn();
        /* synchronous iterator start failure is also best-effort */
      }
      return;
    }
    finishReturn();
  };
  let upstreamCancelled = false;
  const cancelUpstreamOnce = () => {
    if (upstreamCancelled) return;
    upstreamCancelled = true;
    try { onCancel?.(); } catch { /* cancellation must not strand the client stream */ }
    returnIterator();
  };

  return {
    next() {
      iteratorStarted = true;
      return it.next();
    },
    releaseEvent,
    cancelUpstreamOnce,
  };
}

/** Stream adapter events as Responses frames, applying tool authorization before relaying calls. */
export function bridgeToResponsesSSE(
  events: AsyncIterable<AdapterEvent>,
  modelId: string,
  toolNsMap?: Map<string, { namespace: string; name: string; freeform?: true }>,
  freeformToolNames?: Set<string>,
  toolSearchToolNames?: Set<string>,
  onCancel?: () => void,
  heartbeatMs = 2_000,
  options?: SseOptions,
): ReadableStream<Uint8Array> {
  const setBeatInterval = options?.timers?.setInterval ?? ((handler: () => void, ms: number) => setInterval(handler, ms));
  const clearBeatInterval = options?.timers?.clearInterval ?? ((id: unknown) => clearInterval(id as ReturnType<typeof setInterval>));
  const state = new SseState(modelId, options ?? {}, terminateForTranslatorOverflow);
  const handlers = new SseEvents(state, { toolNsMap, freeformToolNames, toolSearchToolNames });
  const terminal = new SseTerminal(state, handlers);
  const source = adapterIterator(events, state.budget, onCancel);
  let localUpstream = options?.localUpstream;
  let upstreamActivity = false;
  let beat: unknown;
  let stallTicks = 0;
  let gated = false;
  let stepping = false;
  let handlingTranslatorOverflow = false;

  function stopBeat() {
    if (beat !== undefined) clearBeatInterval(beat);
    beat = undefined;
  }

  function terminateForTranslatorOverflow(error: unknown) {
    if (handlingTranslatorOverflow || state.terminated || state.clientCancelled || state.closed) return;
    handlingTranslatorOverflow = true;
    terminal.overflow(error);
    state.terminated = true;
    source.cancelUpstreamOnce();
    stopBeat();
    state.close();
    gated = true;
    stepping = false;
  }

  function finishInterruptedOutput(): boolean {
    try {
      handlers.finish();
      return !state.terminated && !state.closed;
    } catch (error) {
      if (!isTranslatorBudgetExceededError(error)) throw error;
      terminateForTranslatorOverflow(error);
      return false;
    }
  }

  function heartbeat() {
    if (state.closed || gated) return;
    if (localUpstream !== options?.localUpstream) {
      localUpstream = options?.localUpstream;
      stallTicks = 0;
    }
    const stallSec = resolveStallTimeoutSec(options?.stallTimeoutSec, { localUpstream });
    const maxStallTicks = Math.ceil((stallSec * 1000) / heartbeatMs);
    if (upstreamActivity) {
      upstreamActivity = false;
      stallTicks = 0;
    } else if (stallSec > 0 && ++stallTicks >= maxStallTicks) {
      if (!finishInterruptedOutput()) return;
      terminal.stall();
      source.cancelUpstreamOnce();
      state.terminated = true;
      state.emitDone();
      stopBeat();
      state.close();
      return;
    }
    state.heartbeat();
  }

  async function step() {
    if (stepping || state.closed) return;
    stepping = true;
    gated = false;
    const emittedAtStart = state.emittedFrames;
    let upstreamDone = false;
    try {
      while (!state.terminated && !state.closed && state.emittedFrames === emittedAtStart) {
        const next = await source.next();
        try {
          if (state.closed || state.clientCancelled) {
            gated = true;
            stepping = false;
            return;
          }
          if (next.done) {
            upstreamDone = true;
            break;
          }
          const event = next.value;
          state.maxOutputCompletion.observe(event);
          upstreamActivity = true;
          stallTicks = 0;
          state.reportFirstOutput(event);
          if (event.type === "error" && event.code === "translation_buffer_limit") {
            return terminateForTranslatorOverflow(event);
          }
          if (event.type === "done" || event.type === "incomplete" || event.type === "error") {
            const emitTerminal = terminal.prepare(event);
            await awaitThoughtSignatureDurability();
            emitTerminal();
          } else if (!handlers.handle(event)) continue;
          source.cancelUpstreamOnce();
          state.terminated = true;
          break;
        } finally {
          if (!next.done) source.releaseEvent(next.value);
        }
      }
    } catch (error) {
      if (isTranslatorBudgetExceededError(error)) return terminateForTranslatorOverflow(error);
      if (!state.terminated) {
        if (!finishInterruptedOutput()) return;
        terminal.exception(error);
        source.cancelUpstreamOnce();
        state.terminated = true;
      }
    }
    if (!state.terminated && !upstreamDone) {
      gated = true;
      stepping = false;
      return;
    }
    stopBeat();
    if (!state.terminated) {
      if (!finishInterruptedOutput()) return;
      options?.onUsage?.(undefined);
      await awaitThoughtSignatureDurability();
      terminal.eof();
      state.terminated = true;
    }
    state.emitDone();
    state.close();
    gated = true;
    stepping = false;
  }

  return carryProxyIncompleteContext(state.proxyIncompleteContext, new ReadableStream<Uint8Array>({
    start(controller) {
      state.controller = controller;
      state.emit("response.created", { response: state.responseSnapshot("in_progress", []) });
      state.emit("response.in_progress", { response: state.responseSnapshot("in_progress", []) });
      gated = true;
      beat = setBeatInterval(heartbeat, heartbeatMs);
    },
    pull: step,
    cancel() {
      state.clientCancelled = true;
      state.closed = true;
      state.clearOwnedWatchdog();
      stopBeat();
      source.cancelUpstreamOnce();
      handlers.cancel();
      state.disposeOwnedBudget();
    },
  }));
}
