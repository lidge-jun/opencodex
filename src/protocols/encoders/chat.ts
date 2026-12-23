import { responsesExtraContentFromProviderMetadata } from "../../responses/provider-opaque-metadata";
import { isProxyError, hasProxyErrorMessage } from "../../lib/client-error-body";
import type { FailureVerdictSink } from "../../chat/failure-verdict";
import { ownedChatErrorResponse } from "../../chat/outbound";
/**
 * AdapterEvent -> OpenAI Chat Completions, without the internal Responses SSE (PF-09).
 *
 * The writer reproduces `responsesSseToChatCompletionsSse` (src/chat/outbound.ts) for the frames
 * the bridge produced: one role frame first, content and `reasoning_content` deltas, each
 * function call as ONE complete tool_call chunk at its completion (Chat tool-call fields are
 * append-only, so the converter never streamed partial arguments), a finish chunk carrying the
 * usage, then `[DONE]`; failures end with one `{error}` frame and no `[DONE]`. Wire-silence
 * heartbeats become `: opencodex heartbeat` SSE comments, as the converter relays them. Ids, the finish
 * and error mapping and the usage shape are the converter's own exported helpers.
 */
import type { AdapterEvent } from "../../types";
import type { TranslatorBudget } from "../../lib/translator-budget";
import { responsesUsage } from "../../bridge/internal";
import {
  appendedUtf8Bytes,
  chatCompletionsFailedResponse,
  chatCompletionsIncompleteOutcome,
  chatCompletionsStreamErrorPayload,
  chatCompletionsUsage,
  chunkBase,
  collectChatCompletion,
  completionId,
  dataFrame,
  isChatCompletionsStreamError,
  type ChatCompletionsStreamFailure,
} from "../../chat/outbound";
import {
  encodeAdapterEventStream,
  type AdapterEventEncodeOptions,
  encoderOriginalErrorEvidence,
  type ClientFrameSink,
  type ClientWireWriter,
} from "./adapter-events";
import type { RelayedEventObservation } from "../../usage/attempt-delivery";
import { reasoningDetailEntries } from "../../chat/reasoning-details";

type Rec = Record<string, unknown>;

export interface ChatCompletionEncodeOptions extends AdapterEventEncodeOptions {
  /** The model string the client asked for; every chunk carries it. */
  model: string;
  failureVerdictSink?: FailureVerdictSink;
  proxyErrorContext?: object;
  /** The client set `stream_options.include_usage`: a failed terminal's usage precedes its error frame. */
  includeUsage?: boolean;
}

function createChatCompletionWriter(sink: ClientFrameSink, model: string, failureVerdictSink?: FailureVerdictSink, proxyErrorContext?: object,
  includeUsage = false): ClientWireWriter {
  const id = completionId();
  const created = Math.floor(Date.now() / 1000);
  let started = false;
  let sawToolUse = false;
  let terminated = false;
  let failed = false;
  // call_id -> streaming index: OpenAI requires a stable index per tool call.
  const toolIndexByCallId = new Map<string, number>();
  const toolIndexByItemId = new Map<string, number>();
  const toolNameByIndex = new Map<number, string>();
  const emittedToolIndexes = new Set<number>();
  let nextToolIndex = 0;
  let staged: { text: string; observation?: RelayedEventObservation }[] | undefined;
  // #7429: the shown thinking text of the open reasoning item, which its signature pairs with.
  const budget = sink.budget;
  let reasoningItemId: string | undefined;
  let reasoningText = "";
  let reasoningTextBytes = 0;
  let nextReasoningDetailIndex = 0;
  const releaseReasoningText = () => {
    budget.releaseRetained(reasoningTextBytes, { kind: "reasoning" });
    reasoningItemId = undefined;
    reasoningText = "";
    reasoningTextBytes = 0;
  };
  const retainReasoningText = (itemId: string, delta: string) => {
    if (reasoningItemId !== itemId) releaseReasoningText();
    reasoningItemId = itemId;
    const nextBytes = appendedUtf8Bytes(reasoningText, reasoningTextBytes, delta);
    const reservation = budget.reserveTransient(nextBytes, { kind: "reasoning" });
    try {
      reasoningText += delta;
      reservation.commitRetained();
      budget.releaseRetained(reasoningTextBytes, { kind: "reasoning" });
      reasoningTextBytes = nextBytes;
    } catch (error) {
      reservation.release();
      throw error;
    }
  };
  const emitReasoningDetails = (entries: Rec[]) => {
    if (entries.length === 0) return;
    nextReasoningDetailIndex += entries.length;
    ensureRole();
    const frame = chunkBase(id, model, created);
    frame.choices = [{ index: 0, delta: { reasoning_details: entries }, finish_reason: null }];
    emit(frame);
  };

  const emit = (payload: Rec | "[DONE]", observation?: RelayedEventObservation) => {
    if (failed) return;
    const text = dataFrame(payload);
    if (staged) staged.push({ text, ...(observation ? { observation } : {}) });
    else sink.emit(text, observation);
  };
  const ensureRole = () => {
    if (started) return;
    started = true;
    const frame = chunkBase(id, model, created);
    frame.choices = [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }];
    emit(frame);
  };
  const emitToolCall = (toolIndex: number, callId: string, name: string, args: string, extra?: Record<string, unknown>) => {
    if (!callId || emittedToolIndexes.has(toolIndex)) return;
    emittedToolIndexes.add(toolIndex);
    ensureRole();
    const frame = chunkBase(id, model, created);
    frame.choices = [{
      index: 0,
      delta: {
        tool_calls: [{
          index: toolIndex,
          id: callId,
          type: "function",
          function: { name, arguments: args },
          ...(extra ?? {}),
        }],
      },
      finish_reason: null,
    }];
    emit(frame, { sideEffect: true, semanticBytes: Buffer.byteLength(args) });
  };
  // Every started call reaches toolDone before a finishing terminal (the driver closes or fails
  // it first), so the converter's pending-call flush has nothing left to flush here.
  const finish = (finishReason: string, usage: Rec | null) => {
    if (terminated) return;
    // Admit every terminal frame before exposing any of them.
    const batch: NonNullable<typeof staged> = [];
    staged = batch;
    try {
      ensureRole();
      const frame = chunkBase(id, model, created);
      frame.choices = [{ index: 0, delta: {}, finish_reason: finishReason }];
      if (usage) frame.usage = chatCompletionsUsage(usage);
      emit(frame, { terminal: true });
      emit("[DONE]");
    } finally {
      staged = undefined;
    }
    sink.emitBatch(batch);
    terminated = true;
  };
  const fail = (message: string, details?: ChatCompletionsStreamFailure, usage?: Rec | null) => {
    if (terminated) return;
    // As the converter: the failed terminal's usage rides its own chunk before the error frame.
    if (includeUsage && usage) {
      try {
        const frame = chunkBase(id, model, created);
        frame.usage = chatCompletionsUsage(usage);
        emit(frame);
      } catch { /* the error frame below still ends the stream */ }
    }
    terminated = true;
    failed = true;
    // A real error event, then an abnormal close without [DONE].
    const { payload, bounded, verdict } = chatCompletionsStreamErrorPayload(message, details);
    try {
      if (bounded) sink.emitBounded(dataFrame(payload));
      else sink.emit(dataFrame(payload), { terminal: true });
      if (failureVerdictSink) { failureVerdictSink.verdict = verdict; failureVerdictSink.contract = details?.contract; failureVerdictSink.proxyAuthored = details?.proxyAuthored; failureVerdictSink.replayVeto = details?.replayVeto; }
    } catch {
      /* the converter drops an unadmittable error frame the same way */
    }
  };

  return {
    start: ensureRole,
    heartbeat() {
      // The converter answers each typed heartbeat with the role frame (once) and then an SSE
      // comment (#5805): transport liveness without a chunk a parser could count as output.
      if (terminated) return;
      ensureRole();
      sink.emitKeepalive(": opencodex heartbeat\n\n");
    },
    text(delta) {
      if (!delta) return;
      ensureRole();
      const frame = chunkBase(id, model, created);
      frame.choices = [{ index: 0, delta: { content: delta }, finish_reason: null }];
      emit(frame, { semanticBytes: Buffer.byteLength(delta) });
    },
    messageDone() { /* the converter reads nothing from a finished message */ },
    reasoning(delta, itemId, channel) {
      if (!delta) return;
      ensureRole();
      // Many OpenAI-compatible clients accept reasoning_content; harmless if ignored.
      const frame = chunkBase(id, model, created);
      frame.choices = [{ index: 0, delta: { reasoning_content: delta }, finish_reason: null }];
      emit(frame, { semanticBytes: Buffer.byteLength(delta) });
      // Only summary-channel thinking can carry a signature; raw reasoning never does.
      if (channel === "summary") retainReasoningText(itemId, delta);
    },
    reasoningDone({ itemId, signature, redacted, hidden }) {
      // The bridge converter's output_item.done for a reasoning item (#7429), entry for entry.
      const entries = reasoningDetailEntries({
        text: reasoningItemId === itemId ? reasoningText : "",
        ...(signature ? { signature } : {}),
        ...(redacted ? { redacted } : {}),
        ...(hidden ? { hidden } : {}),
      }, nextReasoningDetailIndex);
      releaseReasoningText();
      emitReasoningDetails(entries);
    },
    progressThinking(text, signature) {
      emitReasoningDetails(reasoningDetailEntries({ text, signature }, nextReasoningDetailIndex));
    },
    toolStart(call) {
      // Custom and tool-search calls have no Chat representation; the converter skips them.
      if (call.kind !== "function") return;
      ensureRole();
      sawToolUse = true;
      let toolIndex = toolIndexByCallId.get(call.callId);
      if (toolIndex === undefined) {
        toolIndex = nextToolIndex++;
        toolIndexByCallId.set(call.callId, toolIndex);
      }
      toolIndexByItemId.set(call.itemId, toolIndex);
      if (call.name) toolNameByIndex.set(toolIndex, call.name);
    },
    toolArgsDelta() { /* arguments are delivered once, complete, at toolDone */ },
    toolArgsDone() { /* likewise */ },
    toolDone(call) {
      if (call.kind !== "function") return;
      sawToolUse = true;
      if (!call.callId) return;
      const toolIndex = toolIndexByCallId.get(call.callId) ?? toolIndexByItemId.get(call.itemId) ?? nextToolIndex++;
      toolIndexByCallId.set(call.callId, toolIndex);
      toolIndexByItemId.set(call.itemId, toolIndex);
      if (call.name) toolNameByIndex.set(toolIndex, call.name);
      // The completed arguments are never empty ("{}" at least), so they win over the stream.
      emitToolCall(toolIndex, call.callId, call.name || toolNameByIndex.get(toolIndex) || "", call.arguments,
        responsesExtraContentFromProviderMetadata(call.providerMetadata));
    },
    webSearchDone() { /* server-side search has no Chat representation */ },
    terminal(terminal) {
      if (terminal.status === "completed") {
        finish(sawToolUse ? "tool_calls" : "stop", responsesUsage(terminal.usage));
        return;
      }
      if (terminal.status === "incomplete") {
        const outcome = chatCompletionsIncompleteOutcome(terminal.incomplete?.reason, terminal.incomplete?.message);
        if ("finishReason" in outcome) {
          finish(outcome.finishReason, terminal.usageOnWire ? responsesUsage(terminal.usage) : null);
        } else {
          const explicitVeto = terminal.incomplete?.retryable === false || terminal.retryable === false;
          fail(outcome.originalFailMessage, {
            contract: outcome.contract ?? "stream_incomplete",
            ...(outcome.code ? { code: outcome.code } : {}),
            ...(outcome.type ? { type: outcome.type } : {}),
            ...(outcome.status ? { status: outcome.status } : {}),
            ...(explicitVeto ? { replayVeto: "preserve_error" as const } : {}),
            proxyAuthored: isProxyError(terminal),
          }, terminal.usageOnWire ? responsesUsage(terminal.usage) : null);
        }
        return;
      }
      const failure = chatCompletionsFailedResponse((terminal.error ?? {}) as unknown as Rec, terminal.retryable,
        encoderOriginalErrorEvidence(terminal)?.status, proxyErrorContext);
      fail(failure.message, { ...failure.details, proxyAuthored: hasProxyErrorMessage(proxyErrorContext, failure.message, failure.details) },
        terminal.usageOnWire ? responsesUsage(terminal.usage) : null);
    },
    overflow() {
      fail("upstream translation buffer exceeded the safe limit", {
        code: "translation_buffer_limit",
        status: 502,
        type: "upstream_error",
      });
    },
    dispose() { releaseReasoningText(); },
  };
}

/** Stream adapter events as Chat Completions SSE bytes. */
export function encodeChatCompletionSse(
  events: AsyncIterable<AdapterEvent>,
  options: ChatCompletionEncodeOptions,
): ReadableStream<Uint8Array> {
  return encodeAdapterEventStream(events, sink => createChatCompletionWriter(sink, options.model, options.failureVerdictSink, options.proxyErrorContext,
    options.includeUsage), options);
}

/**
 * Fold an encoded Chat stream into the non-streaming client response, with the status mapping
 * the Chat ingress applied to its collected completion: a stream failure becomes the matching
 * Chat error response, anything else unexpected a 502.
 */
export async function collectChatCompletionResponse(
  stream: ReadableStream<Uint8Array>,
  model: string,
  translatorBudget: TranslatorBudget,
  failureVerdictSink?: FailureVerdictSink,
): Promise<Response> {
  try {
    const completion = await collectChatCompletion(stream, model, translatorBudget, failureVerdictSink);
    return new Response(JSON.stringify(completion), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    if (isChatCompletionsStreamError(err)) {
      return ownedChatErrorResponse(err.status, err.message, err.type, err.code, failureVerdictSink?.contract, failureVerdictSink?.proxyAuthored, failureVerdictSink?.replayVeto);
    }
    return ownedChatErrorResponse(502, err instanceof Error ? err.message : String(err), "server_error");
  }
}

/** Non-streaming client: the encoded stream folded exactly as the Chat collector folds it. */
export function foldChatCompletion(
  events: AsyncIterable<AdapterEvent>,
  options: ChatCompletionEncodeOptions,
): Promise<Response> {
  const failureVerdictSink: FailureVerdictSink = {};
  return collectChatCompletionResponse(encodeChatCompletionSse(events, { ...options, failureVerdictSink }), options.model, options.translatorBudget, failureVerdictSink);
}
