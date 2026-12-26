import { chatToolCallGoogleMetadata } from "./google-thought-signature";
import { modelInList, type AdapterEvent, type OcxProviderConfig, type OcxUsage } from "../../types";
import { debugProviderDiagnostic } from "../../lib/debug";
import { sseFieldValue } from "../../lib/sse-decoder";
import type { AdapterTierMetadata } from "../../providers/fastwire";
import {
  isTranslatorBudgetExceededError,
  TRANSLATOR_MAX_SSE_EVENT_BYTES,
  type TranslatorBudget,
} from "../../lib/translator-budget";
import {
  isInvalidStreamStringField,
  isRecord,
  logInvalidToolCalls,
  type InvalidToolCallDiagnostic,
} from "./tool-call-validation";
import {
  chatContentEvents,
  createChatContentSplitter,
  createReasoningDetailSnapshotTracker,
  invalidChoicesEvent,
  invalidToolCallsEvent,
  reasoningDetailSegmentsFrom,
  reasoningTextFrom,
  stopReasonFor,
  unnamedToolCallEvent,
  usageFromOpenAIChat,
} from "./response-events";
import { upstreamErrorEvent } from "./errors";
import { type FreeformToolIdentity, reconcileStructuredToolCall, reconcileStructuredToolCalls } from "./serialized-tool-call-content";
import { StandaloneBareToolCallBuffer } from "./standalone-bare-tool-calls";
import { completedToolBlocksEnabled, completedToolPrefix, observeCompletedToolBlock, type PendingChatToolCall } from "./completed-tool-blocks";
import { observeChatResponseFacts } from "./response-facts";

export interface OpenAIChatStreamLiveState {
  readonly modelId: string | undefined;
  readonly freeformTools: Map<string, FreeformToolIdentity>;
}

export async function* parseOpenAIChatStream(
  response: Response,
  budget: TranslatorBudget,
  provider: OcxProviderConfig,
  toolNames: { restore(wireName: string): string },
  live: OpenAIChatStreamLiveState,
  tierMetadata?: AdapterTierMetadata,
  streamContext?: { completedToolBlocks?: boolean },
): AsyncGenerator<AdapterEvent> {
  if (!response.body) {
    yield { type: "error", message: "No response body" };
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const budgetEncoder = new TextEncoder();
  let buffer = "";
  let bufferBytes = 0;
  const completedBlocksEnabled = completedToolBlocksEnabled(streamContext?.completedToolBlocks === true, provider, response.headers, live.modelId ?? "");
  const pendingToolCalls: PendingChatToolCall[] = [];
  const toolCallContent = new StandaloneBareToolCallBuffer(budget, live.modelId, live.freeformTools);
  const heldText = (): AdapterEvent[] => toolCallContent.drain([]);
  let toolCallSeq = 0;
  const closeToolCalls = (): PendingChatToolCall[] => {
    const calls = [...pendingToolCalls];
    for (const call of calls) budget.closeCall(call.key);
    pendingToolCalls.length = 0;
    return calls;
  };
  const pendingToolCallsAreCompleteJsonObjects = (): boolean =>
    pendingToolCalls.length > 0 && pendingToolCalls.every(call => {
      if (call.name.trim().length === 0 || !call.sawArgumentsString || call.args.length === 0) return false;
      try {
        const parsed = JSON.parse(reconcileStructuredToolCall(call.name, toolNames.restore(call.name), call.args, toolCallContent.current()).argumentsText) as unknown;
        return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
      } catch {
        return false;
      }
    });
  // Returns "terminate" when a pending call cannot be dispatched, so every flush site
  // stops the turn instead of emitting an unusable call. `closeToolCalls()` runs first,
  // so budget reservations are released for every pending call even on the early return.
  const flushToolCalls = function* (terminal = true): Generator<AdapterEvent, "continue" | "terminate"> {
    const calls = closeToolCalls();
    for (const call of calls) {
      // Ingest already proved `name` is a string; the typeof guard keeps this branch
      // total so a future ingest change cannot turn a malformed name into a throw.
      if (typeof call.name !== "string" || call.name.trim().length === 0) {
        debugProviderDiagnostic("openai-chat", "tool-call-unnamed", {
          hadId: call.id.length > 0,
          argsBytes: call.argsBytes,
        });
        return yield* terminateWithError(unnamedToolCallEvent(pendingUsage));
      }
    }
    const references = reconcileStructuredToolCalls(calls.map(call => ({ wireName: call.name, restoredName: toolNames.restore(call.name), argumentsText: call.args, freeformTool: live.freeformTools.get(call.name) })), toolCallContent.current(), !toolCallContent.releasedAnswerText && /(?:^|[/-])mimo-v2(?:\.|$)/i.test(live.modelId ?? ""));
    calls.forEach((call, index) => { call.args = references[index]!.argumentsText; });
    yield* toolCallContent.recoverStandalone(calls.length === 0 && terminal, () => `call_${++toolCallSeq}`, name => toolNames.restore(name));
    yield* toolCallContent.drain(references);
    for (const call of calls) {
      if (call.emittedEarly) continue;
      if (!call.id) call.id = `call_${++toolCallSeq}`;
      yield { type: "tool_call_start", id: call.id, name: toolNames.restore(call.name), ...(call.providerMetadata ? { providerMetadata: call.providerMetadata } : {}) };
      if (call.args.length > 0) yield { type: "tool_call_delta", arguments: call.args };
      yield { type: "tool_call_end" };
    }
    return "continue";
  };
  const terminateWithError = function* (
    event: Extract<AdapterEvent, { type: "error" }>,
  ): Generator<AdapterEvent, "terminate"> {
    closeToolCalls();
    yield* heldText(); // Pending tools are not dispatched, so held text stays visible.
    yield event;
    return "terminate";
  };
  let pendingUsage: OcxUsage | undefined;
  let finishReason: string | undefined;
  let sawUserFacingOutput = false;
  // MiniMax-style structured reasoning: each stream chunk repeats a detail's
  // full text-so-far, so deltas are derived by prefix-diffing per segment key.
  // A piece that does not extend the previous snapshot is appended whole, which
  // keeps incremental senders parseable on the same path.
  const reasoningDetailTracker = createReasoningDetailSnapshotTracker(budget);
  // Gate on the routed model, not list length: a mixed openai-chat provider
  // can list MiniMax ids without putting every sibling on MiniMax semantics.
  const reasoningDetailsOptIn = modelInList(provider.reasoningDetailsModels, live.modelId ?? "");
  // A gateway with no server-side reasoning parser leaves thinking inline in `content` as
  // <think> blocks, which would otherwise render as the answer. Passthrough unless opted in.
  const inlineThink = createChatContentSplitter(provider, live.modelId, budget);
  const emitContent = function* (events: AdapterEvent[]): Generator<AdapterEvent> {
    for (const event of events) {
      // Any other event keeps its place behind held text instead of overtaking it.
      if (event.type !== "text_delta") { yield* toolCallContent.hold(event); continue; }
      sawUserFacingOutput = true;
      const released = toolCallContent.ingestStreaming(event.text);
      yield* released.length > 0 ? released : [{ type: "heartbeat" } as AdapterEvent];
    }
  };

  const handleDataLine = function* (line: string): Generator<AdapterEvent, "continue" | "terminate"> {
    const rawPayload = sseFieldValue(line, "data");
    if (rawPayload === null) return "continue";
    const payload = rawPayload.trim();
    if (payload.length === 0) return "continue";
    if (payload === "[DONE]") {
      yield* emitContent(inlineThink.flush());
      if ((yield* flushToolCalls()) === "terminate") return "terminate";
      const stopReason = stopReasonFor(finishReason);
      yield { type: "done", usage: pendingUsage, ...(stopReason ? { stopReason } : {}) };
      return "terminate";
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      tierMetadata?.markResponseUnparseable();
      return yield* terminateWithError({ type: "error", message: "malformed upstream SSE data frame" });
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return "continue";
    const chunk = parsed as Record<string, unknown>;
    observeChatResponseFacts(tierMetadata, chunk);

    if (chunk.usage) pendingUsage = usageFromOpenAIChat(chunk.usage as Record<string, unknown>);

    const chunkError = chunk.error ?? chunk.last_error;
    if (chunkError !== undefined && chunkError !== null) {
      const event = upstreamErrorEvent(chunkError, pendingUsage, chunk);
      debugProviderDiagnostic("openai-chat", "stream-error", { message: event.message });
      return yield* terminateWithError(event);
    }

    const choices = chunk.choices;
    if (choices === undefined) return "continue";
    if (!Array.isArray(choices)) return yield* terminateWithError(invalidChoicesEvent(pendingUsage));
    if (choices.length === 0) return "continue";
    const rawChoice = choices[0];
    if (rawChoice === null || typeof rawChoice !== "object" || Array.isArray(rawChoice)) {
      return yield* terminateWithError(invalidChoicesEvent(pendingUsage));
    }
    const choice = rawChoice as {
      delta?: Record<string, unknown>;
      finish_reason?: string;
      error?: unknown;
    };
    if (choice.finish_reason === "error") {
      const event = upstreamErrorEvent(choice.error, pendingUsage, { ...chunk, error: choice.error });
      debugProviderDiagnostic("openai-chat", "stream-error", { message: event.message });
      return yield* terminateWithError(event);
    }
    if (typeof choice.finish_reason === "string" && choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta;
    if (delta) {
      const detailSegments = reasoningDetailsOptIn ? reasoningDetailSegmentsFrom(delta) : [];
      if (detailSegments.length > 0) {
        for (const segment of detailSegments) {
          const reasoningDelta = reasoningDetailTracker.ingest(segment);
          if (reasoningDelta !== null) yield* toolCallContent.hold({ type: "reasoning_raw_delta", text: reasoningDelta });
        }
      } else {
        const reasoningText = reasoningTextFrom(delta);
        if (reasoningText !== undefined) yield* toolCallContent.hold({ type: "reasoning_raw_delta", text: reasoningText });
      }
      for (const event of chatContentEvents(delta.content, provider.baseUrl, pendingUsage)) {
        if (event.type === "error") return yield* terminateWithError(event);
        yield* emitContent(inlineThink.feed(event));
      }

      const rawToolCalls = delta.tool_calls;
      if (rawToolCalls !== undefined && rawToolCalls !== null) {
        // A non-null claimed tool-call payload is not benign padding. Dropping it can leave the
        // matching result permanently orphaned, so malformed nested shapes fail closed
        // through the adapter error channel instead of escaping as TypeError (#1325). Null is
        // tolerated as absent because OpenAI-compatible providers may emit it as stream padding.
        if (!Array.isArray(rawToolCalls)) {
          logInvalidToolCalls("stream", rawToolCalls);
          return yield* terminateWithError(invalidToolCallsEvent(rawToolCalls, "stream", pendingUsage));
        }
        for (let callIndex = 0; callIndex < rawToolCalls.length; callIndex++) {
          const rawToolCall: unknown = rawToolCalls[callIndex];
          if (!isRecord(rawToolCall)) {
            const diagnostic: InvalidToolCallDiagnostic = {
              reason: "tool_call_not_object",
              callIndex,
              valueType: rawToolCall === null ? "null" : Array.isArray(rawToolCall) ? "array" : typeof rawToolCall,
            };
            logInvalidToolCalls("stream", rawToolCalls, diagnostic);
            return yield* terminateWithError(invalidToolCallsEvent(rawToolCalls, "stream", pendingUsage, diagnostic));
          }
          // This is upstream JSON, so every field is validated before it is stored: a
          // malformed value must fail closed through the #1325 channel here rather than
          // escaping later as a TypeError from string handling at flush time.
          const rawFunction = rawToolCall.function;
          if (rawFunction !== undefined && rawFunction !== null && !isRecord(rawFunction)) {
            const diagnostic: InvalidToolCallDiagnostic = {
              reason: "tool_call_function_not_object",
              callIndex,
              valueType: Array.isArray(rawFunction) ? "array" : typeof rawFunction,
            };
            logInvalidToolCalls("stream", rawToolCalls, diagnostic);
            return yield* terminateWithError(invalidToolCallsEvent(rawToolCalls, "stream", pendingUsage, diagnostic));
          }
          const fnRecord = isRecord(rawFunction) ? rawFunction : undefined;
          const rawName = fnRecord?.name;
          const rawArguments = fnRecord?.arguments;
          const rawId = rawToolCall.id;
          const idDelta = typeof rawId === "string" ? rawId : "";
          const rawIndex = rawToolCall.index;
          // Only missing/null indexes are absent; every claimed index must be valid.
          // Unsafe integers can collapse distinct wire indexes onto the same JS number.
          // Reject before an alias can bind or any pending call can consume the fragment.
          if (rawIndex !== undefined && rawIndex !== null
              && (typeof rawIndex !== "number"
                || !Number.isSafeInteger(rawIndex)
                || rawIndex < 0)) {
            return yield* terminateWithError({
              ...invalidToolCallsEvent(rawToolCalls, "stream", pendingUsage),
              message: "upstream response contained invalid tool calls (invalid index)",
            });
          }

          // Resolve the pending call BEFORE judging repeated string fields. Some OpenAI-compatible
          // streamers repeat an already-sent field as a non-string placeholder on a
          // continuation delta; judging first meant the whole stream died with a 502 even
          // though the value being repeated was already held in canonical form.
          const indexKey = typeof rawIndex === "number" ? `i:${rawIndex}` : undefined;
          const key = indexKey ?? (idDelta
            ? `id:${idDelta}`
            : pendingToolCalls[pendingToolCalls.length - 1]?.key);
          let call = key !== undefined ? pendingToolCalls.find(c => c.key === key) : undefined;
          if (!call && indexKey !== undefined) call = pendingToolCalls.find(c => c.indexKey === indexKey);
          if (!call && idDelta) call = pendingToolCalls.find(c => c.id === idDelta);
          const completion = completedBlocksEnabled
            ? observeCompletedToolBlock(call, rawToolCall.x_opencodex_completed, indexKey, idDelta, rawFunction !== undefined)
            : "ordinary";
          if (completion === "invalid") return yield* terminateWithError({ type: "error", message: "invalid negotiated tool completion sequence", ...(pendingUsage !== undefined ? { usage: pendingUsage } : {}) });
          if (completion === "completed") continue;
          if (!call) {
            call = {
              key: key ?? `seq:${pendingToolCalls.length}`,
              id: "",
              name: "",
              args: "",
              argsBytes: 0,
              sawArgumentsString: false,
            };
            pendingToolCalls.push(call);
            budget.openCall(call.key);
          }
          // An ID-only call may learn its index from a later ID+index fragment. Retain that
          // alias without changing the key that owns its argument budget. Only the first
          // observed index binds: a repeated ID on a different index must not alias both.
          if (indexKey !== undefined && call.indexKey === undefined) call.indexKey = indexKey;

          // Tolerance is per FIELD, keyed on that field's own provenance. A canonical name
          // says nothing about whether `arguments` was ever sent as a string, so it cannot
          // authorize a malformed arguments value — that would silently drop a real
          // argument payload the model intended to send.
          const rejection: InvalidToolCallDiagnostic | undefined =
            isInvalidStreamStringField(rawName) && call.name.trim() === ""
              ? { reason: "tool_call_function_name_invalid", callIndex, valueType: typeof rawName }
              : isInvalidStreamStringField(rawArguments) && !call.sawArgumentsString
                ? { reason: "tool_call_function_arguments_invalid", callIndex, valueType: typeof rawArguments }
                : isInvalidStreamStringField(rawId) && call.id === ""
                  ? { reason: "tool_call_id_invalid", callIndex, valueType: typeof rawId }
                  : undefined;
          if (rejection) {
            logInvalidToolCalls("stream", rawToolCalls, rejection);
            return yield* terminateWithError(invalidToolCallsEvent(rawToolCalls, "stream", pendingUsage, rejection));
          }

          if (idDelta && !call.id) call.id = idDelta;
          if (typeof rawName === "string" && rawName && !call.name) call.name = rawName;
          if (typeof rawArguments === "string") call.sawArgumentsString = true;
          if (!call.providerMetadata) { const meta = chatToolCallGoogleMetadata(rawToolCall, provider.baseUrl); if (meta) { budget.chargeRetained(budgetEncoder.encode(meta.google.thoughtSignature).byteLength, { kind: "tool_args", callId: call.key }); call.providerMetadata = meta; } }
          // Tool-call deltas are BUFFERED until a terminal signal, so this adapter can
          // consume upstream frames for a long time while yielding nothing. The Responses
          // bridge reads adapter activity, not socket activity, so a model that streams a
          // large argument payload looks identical to a hung upstream and the stall
          // watchdog can abort a turn that was progressing normally.
          //
          // Found while investigating #2156, but it is NOT that bug: a stall abort emits
          // `response.incomplete` with `upstream_stall_timeout` from the bridge, whereas
          // that report shows the adapter's own end-of-stream error after `reader.read()`
          // returned EOF with tool calls still pending. Different path, different frame.
          //
          // A heartbeat is invisible downstream — the bridge consumes it to re-arm the
          // watchdog and emits nothing — which is the same remedy the Cursor, Anthropic,
          // Google, and Kiro adapters already use for their own silent phases.
          yield { type: "heartbeat" };
          if (typeof rawArguments === "string" && rawArguments) {
            const previousBytes = call.argsBytes;
            const nextBytes = previousBytes + budgetEncoder.encode(rawArguments).byteLength;
            const scope = { kind: "tool_args" as const, callId: call.key };
            const reservation = budget.reserveTransient(nextBytes, scope);
            try {
              call.args += rawArguments;
              reservation.commitRetained();
              budget.releaseRetained(previousBytes, scope);
              call.argsBytes = nextBytes;
            } catch (error) {
              reservation.release();
              throw error;
            }
          }
        }
      }
      if (completedBlocksEnabled) yield* completedToolPrefix(pendingToolCalls, toolCallContent.hasHeldEvents(), live.freeformTools, name => toolNames.restore(name));
    }

    if (typeof choice.finish_reason === "string" && choice.finish_reason) {
      yield* emitContent(inlineThink.flush());
      if ((yield* flushToolCalls()) === "terminate") return "terminate";
    }
    return "continue";
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const decoded = decoder.decode(value, { stream: true });
      const nextBufferBytes = bufferBytes + budgetEncoder.encode(decoded).byteLength;
      if (nextBufferBytes > TRANSLATOR_MAX_SSE_EVENT_BYTES) {
        throw new Error(`translation SSE event exceeded ${TRANSLATOR_MAX_SSE_EVENT_BYTES} bytes`, {
          cause: { code: "translation_buffer_limit" },
        });
      }
      const appendReservation = budget.reserveTransient(nextBufferBytes, { kind: "live_transient" });
      try {
        buffer += decoded;
        appendReservation.commitRetained();
        budget.releaseRetained(bufferBytes, { kind: "live_transient" });
      } catch (error) {
        appendReservation.release();
        throw error;
      }
      bufferBytes = nextBufferBytes;

      const lines = decoded.includes("\n") ? buffer.split("\n") : [buffer];
      buffer = lines.pop() ?? "";
      const residualBytes = lines.length ? budgetEncoder.encode(buffer).byteLength : bufferBytes;
      const residualReservation = budget.reserveTransient(residualBytes, { kind: "live_transient" });
      residualReservation.commitRetained();
      budget.releaseRetained(bufferBytes, { kind: "live_transient" });
      bufferBytes = residualBytes;

      for (const line of lines) {
        if ((yield* handleDataLine(line)) === "terminate") return;
      }
    }

    if (buffer.length > 0) {
      if ((yield* handleDataLine(buffer)) === "terminate") return;
    }
    yield* emitContent(inlineThink.flush());
    const sawFinish = finishReason !== undefined;
    if (!sawFinish && pendingToolCalls.length > 0) {
      // Some OpenAI-compatible gateways close immediately after a complete function-call
      // delta and omit both terminal conventions. Keep the default fail-closed policy, and
      // let an opted-in provider recover only calls whose assembled argument payload is a
      // complete JSON object. A partial JSON prefix still takes the truncation path below.
      if (provider.openaiChatEofTolerance === true && pendingToolCallsAreCompleteJsonObjects()) {
        if ((yield* flushToolCalls()) === "terminate") return;
        yield { type: "done", usage: pendingUsage };
        return;
      }
      debugProviderDiagnostic("openai-chat", "stream-truncated", {
        finishReason: null,
        hadUsage: pendingUsage !== undefined,
        pendingToolCalls: pendingToolCalls.length,
      });
      yield* terminateWithError({ type: "error", message: "upstream stream ended mid tool call without a terminal signal — possible truncation" });
      return;
    }
    if (!sawFinish && !sawUserFacingOutput) {
      debugProviderDiagnostic("openai-chat", "stream-truncated", {
        finishReason: finishReason ?? null,
        hadUsage: pendingUsage !== undefined,
      });
      yield* terminateWithError({ type: "error", message: "upstream stream ended without a terminal signal ([DONE] or finish_reason) — possible truncation" });
      return;
    }
    if ((yield* flushToolCalls(sawFinish)) === "terminate") return; // A cut stream never synthesizes a bare call.
    const stopReason = stopReasonFor(finishReason);
    yield { type: "done", usage: pendingUsage, ...(stopReason ? { stopReason } : {}) };
  } catch (error) {
    closeToolCalls();
    yield* heldText();
    if (isTranslatorBudgetExceededError(error)
      || (error instanceof Error && (error.cause as { code?: unknown } | undefined)?.code === "translation_buffer_limit")) {
      yield {
        type: "error",
        status: 502,
        errorType: "upstream_error",
        code: "translation_buffer_limit",
        message: "upstream translation buffer exceeded the safe limit",
      };
      try { await reader.cancel(error); } catch { /* already closed */ }
      return;
    }
    throw error;
  } finally {
    budget.releaseRetained(bufferBytes, { kind: "live_transient" });
    reasoningDetailTracker.release();
    inlineThink.dispose();
    toolCallContent.dispose();
    closeToolCalls();
    reader.releaseLock();
  }
}
