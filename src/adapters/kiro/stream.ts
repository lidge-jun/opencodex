import { decodeEventStream } from "../../lib/eventstream-decoder";
import { carryProxyError } from "../../lib/client-error-body";
import { debugProviderDiagnostic } from "../../lib/debug";
import {
  isTranslatorBudgetExceededError,
  type TranslatorBudget,
} from "../../lib/translator-budget";
import type { AdapterEvent, OcxUsage } from "../../types";
import { reportResponseSendReading } from "../../lib/response-send-readings";
import { sumCreditReadings, withMissingCreditReading } from "../../usage/credit-billing";
import { recordKiroCalibration, rekeyKiroCalibration } from "../kiro-calibration";
import {
  KIRO_COMPLETION_TOOL_NAME,
  KIRO_STRUCTURED_OUTPUT_TOOL_NAME,
  type KiroCompletionMode,
} from "../kiro-constants";
import {
  classifyKiroEventError,
  classifyKiroHttpError,
  classifyKiroStreamError,
  safeKiroErrorMessage,
  safeKiroHttpErrorMessage,
  type KiroErrorClassification,
} from "../kiro-errors";
import { parseKiroEvent, type KiroRefusalDetails } from "../kiro-events";
import { noteKiroTransientThrottle } from "../kiro-retry";
import { InlineThinkTagParser } from "../inline-think-tags";
import { isCompleteKiroToolInput, kiroTruncationErrorMessage } from "../kiro-truncation";
import { isValidKiroConversationId } from "../kiro-wire";
import { readDisplaySafeErrorPayloadText } from "../upstream-http-error";
import { tagKiroReasoningBlob } from "./reasoning";
import {
  isKiroStructuredCleanStop,
  KIRO_STRUCTURED_EMPTY_FAILURE,
  KIRO_STRUCTURED_TEXT_FAILURE,
  kiroStructuredOutputFailure,
  kiroStructuredStopFailure,
  parseKiroStructuredText,
  parseKiroStructuredToolInput,
  type KiroStructuredOutputSpec,
} from "./structured-output";
import { estimateKiroTokens, kiroUpstreamContextWindow } from "./usage";

// Stream parsing (shared by parseStream + parseResponse)
// CodeWhisperer GenerateAssistantResponse ALWAYS returns an AWS eventstream body (there is no
// non-streaming wire mode), so the streaming bridge and non-streaming Responses path decode the
// same way — parseResponse just collects what parseStream yields.
interface KiroAttemptParseResult {
  terminal?: AdapterEvent;
  needsFallback?: boolean;
  usage?: OcxUsage;
  providerState?: { kiro: { conversationId: string } };
  assistantText: string;
  sawReasoning: boolean;
}

interface KiroAttemptResult extends KiroAttemptParseResult {
  drainDeferred(supersededByCompletion?: boolean): AsyncGenerator<AdapterEvent>;
  releaseCollectors(): void;
  releaseRetained(): void;
}

/**
 * The token usage Kiro reported for the one physical response an attempt parsed, if it reported
 * any. A response without a tokenUsage frame (an empty body, a credit meter alone) still gets a
 * local estimate for the client and the request log, but an estimate is not a reading and must
 * not settle the send that produced it.
 */
function attemptReading(result: KiroAttemptParseResult): OcxUsage | undefined {
  const terminal = result.terminal;
  const usage = terminal && "usage" in terminal && terminal.usage ? terminal.usage : result.usage;
  return usage?.upstreamReported === true && !usage.estimated ? usage : undefined;
}

interface KiroAttemptRetention {
  trackReplacement(previousBytes: number, nextBytes: number): void;
  retainEvent(event: AdapterEvent, bytes: number): void;
  releaseEvent(event: AdapterEvent): void;
  releaseCollectors(): void;
  releaseAll(): void;
}

function createKiroAttemptRetention(budget: TranslatorBudget): KiroAttemptRetention {
  let retainedBytes = 0;
  const eventBytes = new Map<AdapterEvent, number>();
  return {
    trackReplacement(previousBytes, nextBytes) {
      retainedBytes = Math.max(0, retainedBytes - previousBytes) + nextBytes;
    },
    retainEvent(event, bytes) {
      retainedBytes += bytes;
      eventBytes.set(event, bytes);
    },
    releaseEvent(event) {
      const bytes = eventBytes.get(event);
      if (bytes === undefined) return;
      eventBytes.delete(event);
      retainedBytes = Math.max(0, retainedBytes - bytes);
      budget.releaseRetained(bytes, { kind: "retained_collectors" });
    },
    releaseCollectors() {
      const pendingBytes = [...eventBytes.values()].reduce((sum, bytes) => sum + bytes, 0);
      budget.releaseRetained(retainedBytes - pendingBytes, { kind: "retained_collectors" });
      retainedBytes = pendingBytes;
    },
    releaseAll() {
      if (retainedBytes > 0) budget.releaseRetained(retainedBytes, { kind: "retained_collectors" });
      retainedBytes = 0;
      eventBytes.clear();
    },
  };
}

interface KiroFallbackAttempt {
  response: Response;
  abortSignal?: AbortSignal;
  inputTokens: number;
  contextInputEstimate: number;
  nameMap: Map<string, string>;
  conversationId: string;
  releaseRequestBody?: () => void;
}

function appendedUtf8Bytes(previous: string, previousBytes: number, fragment: string): number {
  let nextBytes = previousBytes + Buffer.byteLength(fragment);
  const previousLast = previous.charCodeAt(previous.length - 1);
  const fragmentFirst = fragment.charCodeAt(0);
  if (previousLast >= 0xd800 && previousLast <= 0xdbff
    && fragmentFirst >= 0xdc00 && fragmentFirst <= 0xdfff) {
    nextBytes -= 2;
  }
  return nextBytes;
}

/** Exact UTF-8 size JSON.stringify() will use for a string, without materializing that copy. */
export function jsonStringSerializedUtf8Bytes(value: string): number {
  let bytes = 2; // Opening and closing quotes.
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code === 0x22 || code === 0x5c) {
      bytes += 2;
    } else if (code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) {
      bytes += 2;
    } else if (code < 0x20) {
      bytes += 6;
    } else if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index++;
      } else {
        bytes += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

interface KiroContextWindowState {
  value?: number;
}

export type KiroFallbackFactory = (
  conversationId: string | undefined,
  assistantText: string,
  sawReasoning: boolean,
  budget: TranslatorBudget,
  /** Invoked once for each physical send, including transport replays. */
  onDispatch?: () => void,
) => Promise<KiroFallbackAttempt>;

function mergeKiroUsage(
  first: OcxUsage | undefined,
  second: OcxUsage | undefined,
  preserveFirstContextGrowth = false,
): OcxUsage | undefined {
  const providerCredits = sumCreditReadings([first?.providerCredits, second?.providerCredits]);
  if (!first || !second) {
    const usage = first ?? second;
    return usage && { ...usage, ...(providerCredits !== undefined ? { providerCredits } : {}) };
  }
  const sumOptional = (key: keyof OcxUsage): number | undefined => {
    const a = first[key];
    const b = second[key];
    return typeof a === "number" || typeof b === "number"
      ? (typeof a === "number" ? a : 0) + (typeof b === "number" ? b : 0)
      : undefined;
  };
  const totalTokens = typeof first.totalTokens === "number" && typeof second.totalTokens === "number"
    ? first.totalTokens + second.totalTokens
    : undefined;
  const carriedContextTotal = preserveFirstContextGrowth && typeof first.contextTotalTokens === "number"
    ? first.contextTotalTokens + second.outputTokens
    : undefined;
  const combinedOutputTokens = first.outputTokens + second.outputTokens;
  return {
    inputTokens: first.inputTokens + second.inputTokens,
    outputTokens: combinedOutputTokens,
    ...(typeof first.contextTotalTokens === "number" || typeof second.contextTotalTokens === "number"
      ? {
          contextTotalTokens: Math.max(
            first.contextTotalTokens ?? 0,
            second.contextTotalTokens ?? 0,
            carriedContextTotal ?? 0,
            combinedOutputTokens,
          ),
        }
      : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(sumOptional("cachedInputTokens") !== undefined ? { cachedInputTokens: sumOptional("cachedInputTokens") } : {}),
    ...(sumOptional("cacheReadInputTokens") !== undefined ? { cacheReadInputTokens: sumOptional("cacheReadInputTokens") } : {}),
    ...(sumOptional("cacheCreationInputTokens") !== undefined ? { cacheCreationInputTokens: sumOptional("cacheCreationInputTokens") } : {}),
    ...(providerCredits !== undefined ? { providerCredits } : {}),
    ...(sumOptional("reasoningOutputTokens") !== undefined ? { reasoningOutputTokens: sumOptional("reasoningOutputTokens") } : {}),
    ...(first.estimated || second.estimated ? { estimated: true } : {}),
    ...(first.upstreamReported && second.upstreamReported ? { upstreamReported: true as const } : {}),
  };
}

function retryableKiroIncomplete(
  reason: string,
  message: string,
  usage: OcxUsage,
  providerState: { kiro: { conversationId: string } } | undefined,
  retryable = true,
): AdapterEvent {
  return {
    type: "incomplete",
    reason,
    message,
    usage,
    retryable,
    endTurn: false,
    ...(providerState ? { providerState } : {}),
  };
}

/**
 * Kiro's safety-filter stops. For Claude models CONTENT_FILTERED is the model's own safety
 * classifier, a deterministic verdict on this exact context, so every completion mode maps it to
 * the non-retryable `content_filter` incomplete: Claude outbound renders `stop_reason: "refusal"`
 * and Responses a terminal `response.failed` (`src/bridge/terminal-refusal.ts`). Kiro's refusal
 * category and explanation are model-side copy, never request content, so they ride the message.
 */
function isKiroContentFilterStop(
  stopReason: string | undefined,
): stopReason is "CONTENT_FILTERED" | "GUARDRAIL_INTERVENED" {
  return stopReason === "CONTENT_FILTERED" || stopReason === "GUARDRAIL_INTERVENED";
}

/** The non-retryable `content_filter` incomplete for a filter stop, carrying Kiro's refusal category and explanation when present. */
function kiroContentFilterIncomplete(
  stopReason: string,
  refusal: KiroRefusalDetails | undefined,
  usage: OcxUsage,
  providerState: { kiro: { conversationId: string } } | undefined,
): AdapterEvent {
  const category = refusal?.category ? `, category ${refusal.category}` : "";
  const explanation = refusal?.explanation ? `: ${refusal.explanation}` : "";
  return retryableKiroIncomplete(
    "content_filter",
    `Kiro stopped with ${stopReason}${category}${explanation}`,
    usage,
    providerState,
    false,
  );
}

/**
 * Catch-path retryability for #519: only transport/socket failures with no emitted output
 * are replay-safe. Malformed event payloads (`invalid Kiro …`) and any post-output failure
 * stay terminal — same spirit as cursor's emittedOutput gate.
 */
export function isRetryableKiroStreamCatchError(err: unknown, emittedOutput: boolean): boolean {
  if (emittedOutput) return false;
  const message = err instanceof Error ? err.message : String(err);
  if (/^invalid Kiro\b/i.test(message)) return false;
  // Include Smithy/eventstream truncation (`eventstream: truncated message at end of stream`):
  // partial frame + clean EOF with zero output is the same replay-safe class as a socket close.
  return /socket connection was closed|connection(?: was)? closed unexpectedly|ECONNRESET|EPIPE|UND_ERR_|fetch failed|decoder failed|premature close|other side closed|unexpected EOF|network connection lost|terminated|truncated message at end of stream|eventstream:\s*truncated/i
    .test(message);
}

/** Native clean-stop reason eligible for bounded private-completion validation. */
const KIRO_END_TURN_STOP_REASON = "END_TURN";

/**
 * Run one attempt through `parseKiroAttemptEvents` while holding commentary until completion is
 * validated, and hand the held events back to the caller so a bounded retry can release or drop them.
 */
async function* parseKiroAttempt(
  response: Response,
  budget: TranslatorBudget,
  mode: KiroCompletionMode,
  modelId: string | undefined,
  inputTokens: number,
  contextWindowState: KiroContextWindowState,
  nameMap: Map<string, string> | undefined,
  conversationId: string | undefined,
  contextInputEstimate?: number,
  /** True when an earlier attempt has output that must survive a failed retry. */
  priorEmittedOutput = false,
  priorAttempt?: KiroAttemptResult,
  structuredOutput?: KiroStructuredOutputSpec,
): AsyncGenerator<AdapterEvent, KiroAttemptResult> {
  // Hold commentary through completion validation; tools and failures still release progress.
  const deferred: AdapterEvent[] = [];
  const retention = createKiroAttemptRetention(budget);
  const drainDeferred = async function* (supersededByCompletion = false): AsyncGenerator<AdapterEvent> {
    for (const event of deferred.splice(0)) {
      try {
        if (!supersededByCompletion || event.type !== "text_delta") yield event;
      } finally { retention.releaseEvent(event); }
    }
  };
  // Shared box: the inner parser stages its calibration observation here on the completion path,
  // and this wrapper decides whether the attempt was terminal enough to commit it. A box rather
  // than a return field because the completion path has a dozen terminal returns and threading a
  // field through every one of them is exactly the kind of edit that misses one.
  const attemptCalibration: { value?: { conversationId: string; estimated: number; charged: number } } = {};
  const attempt = parseKiroAttemptEvents(
    response,
    budget,
    mode,
    modelId,
    inputTokens,
    contextWindowState,
    nameMap,
    conversationId,
    deferred,
    retention,
    attemptCalibration,
    contextInputEstimate,
    priorEmittedOutput,
    priorAttempt,
    structuredOutput,
  );
  // Held text that no terminal claimed is prose. On an ordinary turn that is still real progress
  // and is released before a failure; for a structured-output caller it is exactly the wrong-format
  // answer the contract exists to withhold, so only its non-text events are released. A real tool
  // call has already flushed its leading commentary by the time anything reaches these drains.
  const dropHeldProse = structuredOutput !== undefined;
  let handedOff = false;
  try {
    const result = yield* attempt;
    // A staged observation only counts when this attempt is the LAST one for the user turn. An
    // attempt that asks for the bounded fallback streams again against a rebuilt payload, so
    // committing here would move the factor twice for one turn and score the second observation
    // against a payload the first had already inflated.
    const staged = attemptCalibration.value;
    attemptCalibration.value = undefined;
    if (staged && !result.needsFallback) {
      recordKiroCalibration(staged.conversationId, staged.estimated, staged.charged);
    }
    if (priorAttempt) yield* priorAttempt.drainDeferred(dropHeldProse);
    if (!result.needsFallback) yield* drainDeferred(dropHeldProse);
    handedOff = true;
    return {
      ...result, drainDeferred,
      releaseCollectors: () => retention.releaseCollectors(),
      releaseRetained: () => retention.releaseAll(),
    };
  } finally {
    if (!handedOff) retention.releaseAll();
  }
}

/**
 * Parse one Kiro attempt's event stream into adapter events and a terminal decision: text, reasoning,
 * real tool calls, the private terminal tool, usage and the stop reason. In `required` mode it may
 * return `needsFallback` instead of a terminal, which asks the caller for the one bounded retry.
 */
async function* parseKiroAttemptEvents(
  response: Response,
  budget: TranslatorBudget,
  mode: KiroCompletionMode,
  modelId: string | undefined,
  inputTokens: number,
  contextWindowState: KiroContextWindowState,
  nameMap: Map<string, string> | undefined,
  conversationId: string | undefined,
  deferred: AdapterEvent[],
  retention: KiroAttemptRetention,
  attemptCalibration: { value?: { conversationId: string; estimated: number; charged: number } },
  contextInputEstimate?: number,
  priorEmittedOutput = false,
  priorAttempt?: KiroAttemptResult,
  structuredOutput?: KiroStructuredOutputSpec,
): AsyncGenerator<AdapterEvent, KiroAttemptParseResult> {
  const emptyResult = (): KiroAttemptParseResult => ({ assistantText: "", sawReasoning: false });
  // Every early return below is a failure path that stages nothing; only the completion path
  // writes `attemptCalibration`, and the wrapper decides whether to commit it.
  if (!response.body) {
    return {
      ...emptyResult(),
      terminal: { type: "error", message: "Kiro response has no body", status: 502, errorType: "upstream_error" },
    };
  }

  let open: { id: string; name: string; chunks: string[]; inputBytes: number; completion: boolean } | null = null;
  let openCallId: string | undefined;
  const closeOpenCall = () => {
    if (!openCallId) return;
    budget.closeCall(openCallId);
    openCallId = undefined;
  };
  let outputChars = "";
  let outputCharsBytes = 0;
  let contextUsagePercentage: number | undefined;
  let returnedConversationId = conversationId;
  let assistantText = "";
  let assistantTextBytes = 0;
  let sawText = false;
  let sawReasoning = false;
  let sawRealTool = false;
  let completionAnswer: string | undefined;
  let completionCalls = 0;
  // A structured-output call whose input failed validation on the FIRST attempt. It earns the one
  // bounded retry instead of failing the turn, because the likely fault (a missing required key, a
  // wrong root type) is one the model can correct when told; the retry itself gets no second one.
  let structuredRetry = false;
  // Structured output replaces the completion tool as the turn's terminal channel (payload.ts).
  const terminalToolName = structuredOutput ? KIRO_STRUCTURED_OUTPUT_TOOL_NAME : KIRO_COMPLETION_TOOL_NAME;
  let authoritativeUsage: OcxUsage | undefined;
  let providerCredits: number | undefined;
  let stopReason: string | undefined;
  let refusal: KiroRefusalDetails | undefined;
  const fallbackEvents: AdapterEvent[] = [];
  const thinking = new InlineThinkTagParser(budget);

  const retainedEventBytes = (event: AdapterEvent): number => Buffer.byteLength(JSON.stringify(event));
  const retainEvent = (event: AdapterEvent): void => {
    const bytes = retainedEventBytes(event);
    budget.chargeRetained(bytes, { kind: "retained_collectors" });
    retention.retainEvent(event, bytes);
  };
  const emitRetained = async function* (events: Iterable<AdapterEvent>): AsyncGenerator<AdapterEvent> {
    for (const event of events) {
      try { yield event; } finally { retention.releaseEvent(event); }
    }
  };
  // A valid private completion answer supersedes the progress prose staged during the SAME
  // inference: Kiro emits answer-like text and then calls the completion tool, so releasing both
  // makes the bridge close the commentary message and open a second one with near-identical text
  // (#2819 follow-up). Consume the collection instead — drop the redundant text, keep every
  // non-text event, and release retention either way.
  //
  // The preceding attempt uses the same rule when bounded validation succeeds. Failures retain
  // the ordinary leftover flush so a failed turn's only progress is still delivered.
  const consumeSupersededByCompletion = async function* (
    events: AdapterEvent[],
  ): AsyncGenerator<AdapterEvent> {
    for (const event of events.splice(0)) {
      try {
        if (event.type !== "text_delta") yield event;
      } finally {
        retention.releaseEvent(event);
      }
    }
  };

  const providerState = (): { kiro: { conversationId: string } } | undefined =>
    returnedConversationId ? { kiro: { conversationId: returnedConversationId } } : undefined;

  const contextUsageTotalFloor = (): number | undefined => {
    if (contextUsagePercentage === undefined || !contextWindowState.value) return undefined;
    const floor = Math.ceil(contextWindowState.value * Math.min(contextUsagePercentage, 100) / 100);
    return Number.isFinite(floor) && floor > 0 ? floor : undefined;
  };
  const usage = (): OcxUsage => {
    const base = authoritativeUsage ?? {
      inputTokens,
      outputTokens: estimateKiroTokens(outputChars, modelId),
      estimated: true,
    };
    const estimatedContextTotal = contextInputEstimate !== undefined
      ? contextInputEstimate + base.outputTokens
      : undefined;
    const authoritativeTurnTotal = base.inputTokens + base.outputTokens;
    const contextTotal = Math.max(
      estimatedContextTotal ?? 0,
      contextUsageTotalFloor() ?? 0,
      authoritativeTurnTotal,
    );
    return {
      ...base,
      ...(contextTotal > 0 ? { contextTotalTokens: contextTotal } : {}),
      ...(providerCredits !== undefined ? { providerCredits } : {}),
    };
  };

  /** The terminal for a classified upstream error frame; retryable only while nothing has been emitted. */
  const classifiedTerminal = (failure: KiroErrorClassification): AdapterEvent => {
    // Upstream exception/error frames can arrive after commentary was already staged (and will be
    // flushed before this terminal is yielded). Replaying after that content would duplicate it.
    const emittedOutput = priorEmittedOutput
      || sawText
      || sawReasoning
      || sawRealTool
      || assistantText.length > 0
      || deferred.length > 0
      || completionAnswer !== undefined
      || completionCalls > 0
      || open !== null
      || fallbackEvents.length > 0;
    if (failure.status === 429 && failure.retryable) noteKiroTransientThrottle();
    return {
      type: "error",
      message: failure.message,
      status: failure.status,
      errorType: failure.errorType,
      code: failure.code,
      retryable: emittedOutput ? false : failure.retryable,
      usage: usage(),
    };
  };

  /**
   * The terminal for a protocol violation. A malformed private-tool answer on the bounded retry is
   * a retryable incomplete for ordinary turns and a non-retryable failure for structured output;
   * everything else is a non-retryable 502.
   */
  const protocolTerminal = (message: string, malformedCompletion = false): AdapterEvent => {
    if (mode === "text_fallback" && malformedCompletion) {
      // The bounded retry was the structured contract's second ask; a malformed answer on it ends
      // the turn with the non-retryable structured failure, never a replayable incomplete.
      if (structuredOutput) return kiroStructuredOutputFailure(message, usage());
      return retryableKiroIncomplete(
        "malformed_kiro_completion",
        message,
        usage(),
        providerState(),
        // Failed validation releases first-attempt progress before the terminal.
        !priorEmittedOutput,
      );
    }
    return {
      type: "error",
      message,
      status: 502,
      errorType: "upstream_error",
      code: malformedCompletion ? "invalid_kiro_completion" : "kiro_stream_protocol_error",
      retryable: false,
      usage: usage(),
    };
  };

  // A real tool call and the private final-answer call can share one turn, in either order. The
  // turn then continues through the real tools, so the final answer is dropped: it is held until
  // the stream ends and is never relayed, which makes the drop invisible to the client. A second
  // completion call, a completion call in `disabled` mode and a malformed completion stay errors.
  const noteDroppedCompletion = (): void => {
    console.warn("[kiro] dropped the private final-answer call; the turn also carried a real tool call");
  };

  /**
   * Mark a tool call as the turn's private terminal tool or an ordinary client tool, and return a
   * terminal when the call names a reserved tool this turn did not advertise or completion is disabled.
   */
  const classifyTool = (
    tool: { id: string; name: string; chunks: string[]; completion: boolean },
  ): AdapterEvent | undefined => {
    if (tool.name !== KIRO_COMPLETION_TOOL_NAME && tool.name !== KIRO_STRUCTURED_OUTPUT_TOOL_NAME) {
      tool.completion = false;
      return undefined;
    }
    // Both private names are reserved against client tools (kiro-wire.ts), so a call to the one
    // this turn did not advertise can only be the model inventing it. Relaying it as a client
    // tool would hand the client a call to a tool it never declared.
    if (tool.name !== terminalToolName) {
      return protocolTerminal("Kiro returned a reserved private tool this turn did not advertise");
    }
    if (mode === "disabled") {
      return protocolTerminal("Kiro returned the reserved private final-answer tool while explicit completion was disabled");
    }
    tool.completion = true;
    if (completionCalls > 0) {
      return protocolTerminal("Kiro returned more than one private final-answer tool call", true);
    }
    return undefined;
  };

  const beginTool = (
    id: string,
    name: string,
  ): { tool?: { id: string; name: string; chunks: string[]; inputBytes: number; completion: boolean }; terminal?: AdapterEvent } => {
    const next = { id, name, chunks: [], inputBytes: 0, completion: false };
    const terminal = classifyTool(next);
    return terminal ? { terminal } : { tool: next };
  };

  // In `required` mode Kiro's stop reason only arrives on the terminal metadata event, so staged
  // commentary is held until either a real tool call proves the turn continues (flush as
  // commentary) or bounded validation settles the held text. A heartbeat
  // stands in for each held event so the bridge's stall watchdog stays armed.
  const defer = (event: AdapterEvent): AdapterEvent[] => {
    if (sawRealTool) return [...deferred.splice(0), event];
    if (event.type !== "text_delta" && deferred.length === 0) return [event];
    deferred.push(event);
    retainEvent(event);
    return [{ type: "heartbeat" }];
  };

  /**
   * Account for one content event and route it by completion mode: emitted directly when completion
   * is disabled, held until validation in `required` mode, and retained for the bounded retry's
   * decision in `text_fallback` mode.
   */
  const stage = (event: AdapterEvent): AdapterEvent[] => {
    if (event.type === "text_delta") {
      const nextAssistantTextBytes = appendedUtf8Bytes(assistantText, assistantTextBytes, event.text);
      const assistantReservation = budget.reserveTransient(nextAssistantTextBytes, { kind: "retained_collectors" });
      assistantText += event.text;
      assistantReservation.commitRetained();
      budget.releaseRetained(assistantTextBytes, { kind: "retained_collectors" });
      retention.trackReplacement(assistantTextBytes, nextAssistantTextBytes);
      assistantTextBytes = nextAssistantTextBytes;
      if (event.text.trim()) sawText = true;
      const nextOutputCharsBytes = appendedUtf8Bytes(outputChars, outputCharsBytes, event.text);
      const outputReservation = budget.reserveTransient(nextOutputCharsBytes, { kind: "retained_collectors" });
      outputChars += event.text;
      outputReservation.commitRetained();
      budget.releaseRetained(outputCharsBytes, { kind: "retained_collectors" });
      retention.trackReplacement(outputCharsBytes, nextOutputCharsBytes);
      outputCharsBytes = nextOutputCharsBytes;
      const phased = mode === "disabled"
        ? event
        : { ...event, phase: "commentary" as const };
      if (mode === "text_fallback") {
        fallbackEvents.push(phased);
        retainEvent(phased);
        return [];
      }
      return mode === "required" ? defer(phased) : [phased];
    }
    if (event.type === "reasoning_raw_delta" || event.type === "thinking_delta") {
      const text = event.type === "reasoning_raw_delta" ? event.text : event.thinking;
      if (text.trim()) sawReasoning = true;
      const nextOutputCharsBytes = appendedUtf8Bytes(outputChars, outputCharsBytes, text);
      const reasoningReservation = budget.reserveTransient(nextOutputCharsBytes, { kind: "retained_collectors" });
      outputChars += text;
      reasoningReservation.commitRetained();
      budget.releaseRetained(outputCharsBytes, { kind: "retained_collectors" });
      retention.trackReplacement(outputCharsBytes, nextOutputCharsBytes);
      outputCharsBytes = nextOutputCharsBytes;
    }
    if (mode === "text_fallback" && event.type !== "heartbeat") {
      fallbackEvents.push(event);
      retainEvent(event);
      return [];
    }
    return mode === "required" ? defer(event) : [event];
  };

  /** Parse the private terminal tool's input into the answer text: the validated JSON for structured output, otherwise the completion tool's `answer`. */
  const parseCompletion = (chunks: string[]): string | Error => {
    if (structuredOutput) {
      const parsed = parseKiroStructuredToolInput(structuredOutput, chunks.join(""));
      return "json" in parsed ? parsed.json : new Error(parsed.error);
    }
    const raw = chunks.join("").trim();
    let value: unknown;
    try {
      value = JSON.parse(raw || "{}");
    } catch {
      return new Error("Kiro returned invalid JSON for the private final-answer tool");
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return new Error("Kiro returned a non-object value for the private final-answer tool");
    }
    const answer = (value as { answer?: unknown }).answer;
    if (typeof answer !== "string" || !answer.trim()) {
      return new Error("Kiro returned an empty final answer");
    }
    return answer;
  };

  /**
   * Close the open tool call: record a private terminal answer (or schedule its bounded retry), or
   * emit a real client tool call. Returns a terminal when the call cannot be accepted.
   */
  const flushOpen = (): { events: AdapterEvent[]; terminal?: AdapterEvent } => {
    if (!open) return { events: [] };
    const tool = open;
    open = null;
    closeOpenCall();
    const input = tool.chunks.join("");
    if (!isCompleteKiroToolInput(input)) {
      // A truncated structured answer is the same correctable fault as one that fails to parse: it
      // earns the bounded retry, decided with the stop reason at the end of the attempt. The retry
      // itself (text_fallback) ends non-retryably through protocolTerminal.
      if (structuredOutput && mode === "required" && tool.completion) {
        completionCalls++;
        structuredRetry = true;
        return { events: [] };
      }
      return { events: [], terminal: protocolTerminal(kiroTruncationErrorMessage("incomplete tool input JSON"), tool.completion) };
    }
    if (tool.completion) {
      completionCalls++;
      if (completionCalls > 1) {
        return { events: [], terminal: protocolTerminal("Kiro returned more than one private final-answer tool call", true) };
      }
      const answer = parseCompletion(tool.chunks);
      if (answer instanceof Error && structuredOutput) {
        if (mode !== "required") return { events: [], terminal: kiroStructuredOutputFailure(answer.message, usage()) };
        structuredRetry = true;
        return { events: [] };
      }
      if (answer instanceof Error) return { events: [], terminal: protocolTerminal(answer.message, true) };
      if (sawRealTool) {
        noteDroppedCompletion();
        return { events: [] };
      }
      completionAnswer = answer;
      return { events: [] };
    }
    sawRealTool = true;
    if (completionAnswer !== undefined) {
      completionAnswer = undefined;
      noteDroppedCompletion();
    }
    const restored = nameMap?.get(tool.name) ?? tool.name;
    return {
      events: [
        { type: "tool_call_start", id: tool.id, name: restored },
        ...tool.chunks.filter(Boolean).map(argumentsChunk => ({ type: "tool_call_delta", arguments: argumentsChunk }) as AdapterEvent),
        { type: "tool_call_end" },
      ],
    };
  };

  try {
    for await (const msg of decodeEventStream(response.body)) {
      const mt = msg.headers[":message-type"];
      if (mt === "exception" || mt === "error") {
        open = null;
        return {
          assistantText,
          sawReasoning,
          terminal: classifiedTerminal(classifyKiroStreamError(msg.headers, new TextDecoder().decode(msg.payload))),
        };
      }
      if (mt !== "event") {
        open = null;
        return {
          assistantText,
          sawReasoning,
          terminal: protocolTerminal(`Kiro response protocol error: unsupported Smithy message type ${JSON.stringify(mt ?? "missing")}`),
        };
      }
      const eventType = msg.headers[":event-type"];
      if (!eventType) {
        open = null;
        return { assistantText, sawReasoning, terminal: protocolTerminal("Kiro response protocol error: event is missing :event-type") };
      }
      const ev = parseKiroEvent(eventType, msg.payload);
      if (!ev) continue;
      switch (ev.type) {
        case "metering":
          if (ev.unit === "credit" || ev.unit === "credits") providerCredits = ev.usage;
          break;
        case "metadata":
          if (ev.usage) authoritativeUsage = ev.usage;
          if (ev.contextUsagePercentage !== undefined && ev.contextUsagePercentage > 0) {
            contextUsagePercentage = ev.contextUsagePercentage;
          }
          if (ev.stopReason !== undefined) stopReason = ev.stopReason;
          if (ev.refusal) refusal = ev.refusal;
          break;
        case "message_metadata":
          if (isValidKiroConversationId(ev.conversationId)) {
            // Kiro can answer under a different conversation id than the request was built with.
            // Carry the calibration entry across so the record below finds its own raw estimate
            // instead of silently falling back to the already-corrected value.
            rekeyKiroCalibration(returnedConversationId, ev.conversationId);
            returnedConversationId = ev.conversationId;
          }
          break;
        case "content":
          if (ev.modelId) {
            contextWindowState.value = kiroUpstreamContextWindow(ev.modelId) ?? contextWindowState.value;
          }
          if (open) {
            open = null;
            return { assistantText, sawReasoning, terminal: protocolTerminal(kiroTruncationErrorMessage("content arrived before tool stop")) };
          }
          if (ev.data) {
            for (const contentEvent of thinking.feed(ev.data)) {
              yield* emitRetained(stage(contentEvent));
            }
          }
          break;
        case "reasoning":
          for (const contentEvent of thinking.flush()) {
            yield* emitRetained(stage(contentEvent));
          }
          if (ev.data) {
            yield* emitRetained(stage({ type: "reasoning_raw_delta", text: ev.data }));
          }
          // The blob is replayed on the field it arrived on, so remember that field here — this is
          // the only place that still knows it. See kiro/reasoning.ts for why the distinction is
          // load-bearing rather than cosmetic.
          if (ev.signature) {
            yield* emitRetained(stage({ type: "kiro_redacted_reasoning", data: tagKiroReasoningBlob("signature", ev.signature) }));
          } else if (ev.redactedContent) {
            yield* emitRetained(stage({ type: "kiro_redacted_reasoning", data: tagKiroReasoningBlob("redactedContent", ev.redactedContent) }));
          }
          break;
        case "context_usage":
          if (ev.contextUsagePercentage > 0) contextUsagePercentage = ev.contextUsagePercentage;
          break;
        case "tool": {
          for (const contentEvent of thinking.flush()) {
            yield* emitRetained(stage(contentEvent));
          }
          if (!open) {
            if (ev.stop === true) {
              return { assistantText, sawReasoning, terminal: protocolTerminal("Kiro response protocol error: tool stop received without an open tool call") };
            }
            if (!ev.toolUseId || !ev.name) {
              return { assistantText, sawReasoning, terminal: protocolTerminal("Kiro response protocol error: new tool event is missing toolUseId or name") };
            }
            const started = beginTool(ev.toolUseId, ev.name);
            if (started.terminal) return { assistantText, sawReasoning, terminal: started.terminal };
            open = started.tool!;
            budget.openCall(open.id);
            openCallId = open.id;
          } else if (
            (ev.toolUseId && ev.toolUseId !== open.id)
            || (ev.name && open.name !== "unknown" && ev.name !== open.name)
          ) {
            closeOpenCall();
            open = null;
            return { assistantText, sawReasoning, terminal: protocolTerminal(kiroTruncationErrorMessage("tool input changed identity before stop")) };
          }
          if (open && open.name === "unknown" && ev.name) {
            open.name = ev.name;
            const terminal = classifyTool(open);
            if (terminal) {
              open = null;
              return { assistantText, sawReasoning, terminal };
            }
          }
          if (open && ev.input !== undefined) {
            const previousCallBytes = open.inputBytes;
            const nextCallBytes = previousCallBytes + Buffer.byteLength(ev.input);
            const callReservation = budget.reserveTransient(nextCallBytes, { kind: "tool_args", callId: open.id });
            open.chunks.push(ev.input);
            callReservation.commitRetained();
            budget.releaseRetained(previousCallBytes, { kind: "tool_args", callId: open.id });
            open.inputBytes = nextCallBytes;
            const nextOutputCharsBytes = appendedUtf8Bytes(outputChars, outputCharsBytes, ev.input);
            const toolOutputReservation = budget.reserveTransient(nextOutputCharsBytes, { kind: "retained_collectors" });
            outputChars += ev.input;
            toolOutputReservation.commitRetained();
            budget.releaseRetained(outputCharsBytes, { kind: "retained_collectors" });
            retention.trackReplacement(outputCharsBytes, nextOutputCharsBytes);
            outputCharsBytes = nextOutputCharsBytes;
          }
          if (ev.stop === true) {
            const flushed = flushOpen();
            if (flushed.terminal) return { assistantText, sawReasoning, terminal: flushed.terminal };
            if (priorAttempt && flushed.events.length) yield* priorAttempt.drainDeferred();
            for (const event of flushed.events) {
              yield* emitRetained(stage(event));
            }
          } else {
            yield { type: "heartbeat" };
          }
          break;
        }
        case "invalid_state":
          open = null;
          return { assistantText, sawReasoning, terminal: classifiedTerminal(classifyKiroEventError(undefined, ev.message ?? "Kiro entered an invalid state")) };
        case "error":
          open = null;
          return { assistantText, sawReasoning, terminal: classifiedTerminal(classifyKiroEventError(ev.reason, ev.message)) };
        case "truncation":
          open = null;
          return { assistantText, sawReasoning, terminal: protocolTerminal(kiroTruncationErrorMessage(ev.data)) };
      }
    }

    for (const contentEvent of thinking.flush()) {
      yield* emitRetained(stage(contentEvent));
    }
    if (open) {
      const input = open.chunks.join("");
      // A truncated structured answer still open at end of stream goes through flushOpen like one
      // closed by a tool-stop frame: the bounded retry, decided with the stop reason below. Every
      // other open call keeps this guard's terminal.
      const structuredTruncation = structuredOutput !== undefined && mode === "required" && open.completion;
      if (!structuredTruncation && !isCompleteKiroToolInput(input)) {
        const privateTool = open.completion;
        open = null;
        return {
          assistantText,
          sawReasoning,
          terminal: protocolTerminal(kiroTruncationErrorMessage("stream ended before tool stop"), privateTool),
        };
      }
      const flushed = flushOpen();
      if (flushed.terminal) return { assistantText, sawReasoning, terminal: flushed.terminal };
      if (priorAttempt && flushed.events.length) yield* priorAttempt.drainDeferred();
      for (const event of flushed.events) {
        yield* emitRetained(stage(event));
      }
    }

    const finalUsage = usage();
    const finalProviderState = providerState();
    if (contextUsagePercentage !== undefined) {
      debugProviderDiagnostic("kiro", "context_usage", {
        contextUsagePercentage,
        ...(contextWindowState.value ? { upstreamContextWindow: contextWindowState.value } : {}),
      });
    }
    // Upstream just told us what this payload cost. The ratio between that and our pre-request
    // estimate is this conversation's own measured error, and it is the only feedback the
    // estimator ever receives.
    //
    // Staged, not recorded. An attempt that sets `needsFallback` is not over: the adapter rebuilds
    // the payload and streams a second time for the SAME user turn. Learning here would apply the
    // fresh factor to that rebuild and then learn again from it, so one turn would move the factor
    // twice and the second observation would score a payload the first had already inflated. Only
    // the outer parser knows whether an attempt is terminal, so it commits.
    //
    // Subtract the output first. `contextUsageTotalFloor` is the absolute context size AFTER the
    // response (`OcxUsage.contextTotalTokens`, types/request.ts), while `contextInputEstimate`
    // covers the request payload alone. Dividing one by the other would charge generated tokens to
    // prompt-tokenization error, so a short prompt answered at length would learn a large factor
    // and inflate every later request in that conversation — the premature compaction this work
    // exists to prevent.
    const chargedTotal = contextUsageTotalFloor();
    if (chargedTotal !== undefined && contextInputEstimate !== undefined) {
      const chargedInput = chargedTotal - finalUsage.outputTokens;
      if (chargedInput > 0 && returnedConversationId) {
        attemptCalibration.value = { conversationId: returnedConversationId, estimated: contextInputEstimate, charged: chargedInput };
      }
    }
    // Native stop metadata proves that this inference ended, but it does not prove that ordinary
    // text is a final answer. Kiro has emitted END_TURN for progress prose, so tool-enabled turns
    // still require the private completion call to distinguish commentary from completion (#531).
    const normalizedStopReason = stopReason?.trim().toUpperCase();
    const nativeCompletionStop = (normalizedStopReason === KIRO_END_TURN_STOP_REASON
      || normalizedStopReason === "STOP_SEQUENCE")
      && sawText
      && !sawRealTool
      && completionAnswer === undefined
      && completionCalls === 0;

    debugProviderDiagnostic("kiro", "attempt_complete", {
      mode,
      sawText,
      sawReasoning,
      sawRealTool,
      completionCalls,
      nativeCompletionStop,
      ...(structuredOutput ? { structuredOutput: true, structuredRetry } : {}),
      ...(stopReason !== undefined ? { stopReason: [
        "END_TURN", "STOP_SEQUENCE", "MAX_TOKENS", "MODEL_CONTEXT_WINDOW_EXCEEDED",
        "MALFORMED_TOOL_USE", "MALFORMED_MODEL_OUTPUT", "TOOL_USE",
        "CONTENT_FILTERED", "GUARDRAIL_INTERVENED",
      ].includes(normalizedStopReason ?? "") ? normalizedStopReason : "other" } : {}),
      assistantChars: assistantText.length,
    });

    if (mode === "required" && completionAnswer !== undefined) {
      yield* consumeSupersededByCompletion(deferred);
    }

    if (mode === "text_fallback") {
      // A validated final answer and a real tool call keep their precedence; only a turn that would
      // otherwise end on its text is read as refused. Neither attempt produced an accepted answer, so
      // the first attempt's held progress is released rather than superseded (retry text normally
      // replaces it), and the filtered retry text follows as the commentary it was staged as.
      if (completionAnswer === undefined && !sawRealTool && isKiroContentFilterStop(normalizedStopReason)) {
        // A structured-output caller never receives prose: text from either attempt is dropped and
        // only their non-text events and the filter terminal remain.
        if (priorAttempt) yield* priorAttempt.drainDeferred(structuredOutput !== undefined);
        yield* structuredOutput ? consumeSupersededByCompletion(fallbackEvents) : emitRetained(fallbackEvents);
        return {
          assistantText,
          sawReasoning,
          terminal: kiroContentFilterIncomplete(normalizedStopReason, refusal, finalUsage, finalProviderState),
        };
      }
      if (priorAttempt) {
        // Structured output supersedes first-attempt prose on every outcome but a real tool call:
        // success replaces it, and failure must not relay it (see `dropHeldProse`).
        yield* priorAttempt.drainDeferred(structuredOutput
          ? !sawRealTool
          : completionAnswer !== undefined || (sawText && !sawRealTool));
      }
      if (completionAnswer !== undefined) {
        yield* consumeSupersededByCompletion(fallbackEvents);
        yield { type: "text_delta", text: completionAnswer, phase: "final_answer" };
        return {
          assistantText,
          sawReasoning,
          terminal: { type: "done", usage: finalUsage, endTurn: true, ...(finalProviderState ? { providerState: finalProviderState } : {}) },
        };
      }
      if (sawRealTool) {
        yield* emitRetained(fallbackEvents);
        return {
          assistantText,
          sawReasoning,
          terminal: { type: "done", usage: finalUsage, endTurn: false, ...(finalProviderState ? { providerState: finalProviderState } : {}) },
        };
      }
      if (sawText && structuredOutput) {
        // Same clean-stop rule as the first attempt: text a MAX_TOKENS cut ended is not an answer,
        // even when its prefix parses.
        const cleanStop = isKiroStructuredCleanStop(normalizedStopReason);
        const json = cleanStop ? parseKiroStructuredText(structuredOutput, assistantText) : undefined;
        yield* consumeSupersededByCompletion(fallbackEvents);
        if (json === undefined) {
          const message = !cleanStop && normalizedStopReason
            ? kiroStructuredStopFailure(normalizedStopReason)
            : KIRO_STRUCTURED_TEXT_FAILURE;
          return { assistantText, sawReasoning, terminal: kiroStructuredOutputFailure(message, finalUsage) };
        }
        yield { type: "text_delta", text: json, phase: "final_answer" };
        return {
          assistantText,
          sawReasoning,
          terminal: { type: "done", usage: finalUsage, endTurn: true, ...(finalProviderState ? { providerState: finalProviderState } : {}) },
        };
      }
      if (sawText) {
        for (const event of fallbackEvents) {
          try {
            if (event.type !== "text_delta") yield event;
            else yield { ...event, phase: "final_answer" };
          } finally {
            retention.releaseEvent(event);
          }
        }
        return {
          assistantText,
          sawReasoning,
          terminal: { type: "done", usage: finalUsage, endTurn: true, ...(finalProviderState ? { providerState: finalProviderState } : {}) },
        };
      }
      if (structuredOutput) {
        // The model was already asked twice inside this turn; an empty or reasoning-only retry ends
        // the structured contract with its non-retryable failure, never a retryable empty fallback
        // that would let the proxy replay the whole turn.
        yield* consumeSupersededByCompletion(fallbackEvents);
        return { assistantText, sawReasoning, terminal: kiroStructuredOutputFailure(KIRO_STRUCTURED_EMPTY_FAILURE, finalUsage) };
      }
      yield* emitRetained(fallbackEvents);
      return {
        assistantText,
        sawReasoning,
        terminal: retryableKiroIncomplete(
          sawReasoning ? "reasoning_only_kiro_fallback" : "empty_kiro_fallback",
          sawReasoning
            ? "Kiro produced reasoning but no final answer on its bounded completion retry"
            : "Kiro produced no final answer on its bounded completion retry",
          finalUsage,
          finalProviderState,
          // Failed validation releases first-attempt progress before the terminal.
          !priorEmittedOutput,
        ),
      };
    }

    // Ahead of the empty-stream fallback below: a tool-less (`disabled`) turn Kiro refuses carries
    // no content at all, and reading it as a replay-safe empty stream made clients resend a refusal
    // that repeats deterministically. Partial text before the filter is not a finished answer either.
    // A validated final answer and a real tool call keep their precedence, as on the retry path.
    if (completionAnswer === undefined && !sawRealTool && isKiroContentFilterStop(normalizedStopReason)) {
      return {
        assistantText,
        sawReasoning,
        terminal: kiroContentFilterIncomplete(normalizedStopReason, refusal, finalUsage, finalProviderState),
      };
    }
    if (completionAnswer !== undefined) {
      yield { type: "text_delta", text: completionAnswer, phase: "final_answer" };
      return {
        assistantText,
        sawReasoning,
        terminal: { type: "done", usage: finalUsage, endTurn: true, ...(finalProviderState ? { providerState: finalProviderState } : {}) },
      };
    }
    if (sawRealTool) {
      return {
        assistantText,
        sawReasoning,
        terminal: { type: "done", usage: finalUsage, endTurn: false, ...(finalProviderState ? { providerState: finalProviderState } : {}) },
      };
    }
    if (mode === "required" && structuredOutput) {
      // Any stop reason other than a clean one falls through to its own handling below: a failed
      // structured answer under MAX_TOKENS, a content filter or an exhausted context window earns no
      // retry, and a MAX_TOKENS cut is never mistaken for an answer even when its prefix parses.
      const cleanStop = isKiroStructuredCleanStop(normalizedStopReason);
      if (structuredRetry && cleanStop) {
        return { assistantText, sawReasoning, needsFallback: true, usage: finalUsage, providerState: finalProviderState };
      }
      // A model that wrote the requested JSON as text, and stopped cleanly, has answered: accept it
      // without a second paid request.
      const json = sawText && cleanStop && completionCalls === 0
        ? parseKiroStructuredText(structuredOutput, assistantText)
        : undefined;
      if (json !== undefined) {
        yield* consumeSupersededByCompletion(deferred);
        yield { type: "text_delta", text: json, phase: "final_answer" };
        return {
          assistantText,
          sawReasoning,
          terminal: { type: "done", usage: finalUsage, endTurn: true, ...(finalProviderState ? { providerState: finalProviderState } : {}) },
        };
      }
      // A clean stop without an accepted answer, prose or nothing at all, earns the one bounded
      // retry: an empty END_TURN is as recoverable as prose, and the caller still needs JSON.
      if (cleanStop) {
        return { assistantText, sawReasoning, needsFallback: true, usage: finalUsage, providerState: finalProviderState };
      }
    }
    if (mode === "required" && nativeCompletionStop) {
      return {
        assistantText,
        sawReasoning,
        needsFallback: true,
        usage: finalUsage,
        providerState: finalProviderState,
      };
    }

    // An explicit non-completion stop reason has already terminated this inference. Converting it into
    // another model request would hide truncation behind a second paid call, and for context
    // exhaustion it would resubmit a request that cannot fit. Only a MISSING stop reason falls
    // through to the bounded compatibility fallback below.
    //
    // END_TURN and STOP_SEQUENCE with text take the bounded validation path above; reaching here
    // with either means the turn produced no replayable text.
    if (mode === "required" && normalizedStopReason !== undefined) {
      const providerStateField = finalProviderState ? { providerState: finalProviderState } : {};
      const incomplete = (reason: string, retryable: boolean) => ({
        assistantText,
        sawReasoning,
        terminal: {
          type: "incomplete" as const,
          reason,
          message: `Kiro stopped with ${normalizedStopReason} before an explicit final answer`,
          usage: finalUsage,
          retryable,
          endTurn: false,
          ...providerStateField,
        },
      });

      if (normalizedStopReason === "MODEL_CONTEXT_WINDOW_EXCEEDED") {
        // Reuse the existing context-length contract (kiro-errors.ts) instead of inventing an
        // incomplete reason: an unrecognized incomplete becomes a retryable 529 in Claude
        // outbound, and `max_output_tokens` would make responses/state.ts cache this partial
        // for continuation replay. Both invite a retry that cannot succeed.
        return {
          assistantText,
          sawReasoning,
          terminal: {
            type: "error" as const,
            message: "Kiro stopped because the model context window was exhausted",
            status: 400,
            errorType: "invalid_request_error",
            code: "context_length_exceeded",
            retryable: false,
            usage: finalUsage,
          },
        };
      }
      if (normalizedStopReason === "MAX_TOKENS") return incomplete("max_output_tokens", true);
      if (normalizedStopReason === "MALFORMED_TOOL_USE") return incomplete("kiro_malformed_tool_use", false);
      if (normalizedStopReason === "MALFORMED_MODEL_OUTPUT") return incomplete("kiro_malformed_model_output", false);
      // TOOL_USE here means Kiro claimed a tool call it never emitted.
      if (normalizedStopReason === "TOOL_USE") return incomplete("kiro_tool_use_without_call", false);
      if (normalizedStopReason === KIRO_END_TURN_STOP_REASON || normalizedStopReason === "STOP_SEQUENCE") {
        return incomplete(`kiro_${normalizedStopReason.toLowerCase()}_without_text`, false);
      }
      return incomplete(`kiro_${normalizedStopReason.toLowerCase() || "unknown_stop"}`, false);
    }
    // Kiro text has no trustworthy final/progress marker. When completion is required, ordinary
    // text and reasoning remain unfinished until the one bounded fallback validates the turn.
    if (mode === "required" && (sawText || sawReasoning)) {
      return { assistantText, sawReasoning, needsFallback: true, usage: finalUsage, providerState: finalProviderState };
    }
    if (!sawText && !sawReasoning) {
      return {
        assistantText,
        sawReasoning,
        terminal: retryableKiroIncomplete(
          "empty_kiro_stream",
          "Kiro returned a successful but empty response stream",
          finalUsage,
          finalProviderState,
        ),
      };
    }
    return {
      assistantText,
      sawReasoning,
      terminal: {
        type: "done",
        usage: finalUsage,
        endTurn: mode === "disabled" ? sawText : false,
        ...(finalProviderState ? { providerState: finalProviderState } : {}),
      },
    };
  } catch (err) {
    if (isTranslatorBudgetExceededError(err)) {
      closeOpenCall();
      return {
        assistantText,
        sawReasoning,
        terminal: {
          type: "error",
          status: 502,
          errorType: "upstream_error",
          code: "translation_buffer_limit",
          message: "upstream translation buffer exceeded the safe limit",
        },
      };
    }
    // Mid-stream socket closes after response.created / heartbeats only must stay retryable:
    // nothing was relayed to the client, so a string-body replay is safe (see #519 / cursor's
    // emittedOutput gate). Once any assistant text, reasoning, tool, or deferred content exists
    // — including content flushed by a prior attempt before a bounded fallback — fail closed;
    // the client may already have partial output. Protocol parse throws stay non-retryable even
    // with zero output.
    const emittedOutput = priorEmittedOutput
      || sawText
      || sawReasoning
      || sawRealTool
      || assistantText.length > 0
      || deferred.length > 0
      || completionAnswer !== undefined
      || completionCalls > 0
      || open !== null
      || fallbackEvents.length > 0;
    return {
      assistantText,
      sawReasoning,
      terminal: {
        type: "error",
        message: safeKiroErrorMessage({}, err instanceof Error ? err.message : String(err)),
        status: 502,
        errorType: "server_error",
        code: "kiro_stream_protocol_error",
        retryable: isRetryableKiroStreamCatchError(err, emittedOutput),
        usage: usage(),
      },
    };
  } finally {
    thinking.dispose();
    closeOpenCall();
  }
}

/**
 * Parse a Kiro response into adapter events, running at most one bounded retry through
 * `fallbackFactory` when the first attempt ends without a validated answer.
 */
export async function* parseKiroStream(
  response: Response,
  budget: TranslatorBudget,
  modelId?: string,
  inputTokens = 0,
  contextWindow?: number,
  nameMap?: Map<string, string>,
  conversationId?: string,
  completionMode: KiroCompletionMode = "disabled",
  fallbackFactory?: KiroFallbackFactory,
  contextInputEstimate?: number,
  structuredOutput?: KiroStructuredOutputSpec,
): AsyncGenerator<AdapterEvent> {
  const contextWindowState: KiroContextWindowState = { value: contextWindow };
  // See `dropHeldProse` in parseKiroAttempt: a structured-output caller never receives held prose.
  const dropHeldProse = structuredOutput !== undefined;
  const firstResult = yield* parseKiroAttempt(
    response,
    budget,
    completionMode,
    modelId,
    inputTokens,
    contextWindowState,
    nameMap,
    conversationId,
    contextInputEstimate,
    false,
    undefined,
    structuredOutput,
  );
  try {
    if (!firstResult.needsFallback) {
      if (firstResult.terminal) yield firstResult.terminal;
      return;
    }
    if (!fallbackFactory) {
      yield* firstResult.drainDeferred(dropHeldProse);
      yield retryableKiroIncomplete(
        "uncompleted_kiro_response",
        "Kiro produced progress without an explicit final answer and no bounded retry transport was available",
        firstResult.usage ?? { inputTokens, outputTokens: 0, estimated: true },
        firstResult.providerState,
      );
      return;
    }

    // The retry below is a second physical send inside this parse, and the terminal will sum both
    // readings. Report the first response's reading now so it settles the send that produced it;
    // a retry that reports nothing then stays unresolved instead of absorbing this reading.
    // A first response with no reading of its own is marked unmetered only once the retry has
    // left: a retry refused before dispatch keeps it the request's one routed send, which settles
    // with the request's aggregate usage like any other single send.
    const firstReading = attemptReading(firstResult);
    let firstReadingReported = false;
    const reportFirstReading = (): void => {
      if (firstReadingReported) return;
      firstReadingReported = true;
      reportResponseSendReading(response, firstReading);
    };
    if (firstReading) reportFirstReading();
    yield { type: "heartbeat" };
    // Failed validation releases held progress. Keep those failures non-retryable so a later
    // replay cannot duplicate it; successful validation instead discards the superseded text.
    const priorEmittedOutput = Boolean(firstResult.assistantText.trim()) || firstResult.sawReasoning;
    let firstAssistantText = firstResult.assistantText;
    const firstHadAssistantText = firstAssistantText.length > 0;
    let fallback: KiroFallbackAttempt;
    let fallbackSends = 0;
    try {
      fallback = await fallbackFactory(
        firstResult.providerState?.kiro.conversationId ?? conversationId,
        firstAssistantText,
        firstResult.sawReasoning,
        budget,
        () => { fallbackSends++; reportFirstReading(); },
      );
    } catch (err) {
      // A retry the factory already sent read nothing back: mark it unmetered.
      if (fallbackSends > 0) reportResponseSendReading(response, undefined);
      yield* firstResult.drainDeferred(dropHeldProse);
      firstAssistantText = "";
      firstResult.assistantText = "";
      firstResult.releaseRetained();
      if (isTranslatorBudgetExceededError(err)) {
        yield {
          type: "error",
          message: "upstream translation buffer exceeded the safe limit",
          status: 502,
          errorType: "upstream_error",
          code: "translation_buffer_limit",
          usage: fallbackSends > 0 ? mergeKiroUsage(firstResult.usage, undefined) : firstResult.usage,
        };
        return;
      }
      yield {
        type: "error",
        message: safeKiroErrorMessage({}, err instanceof Error ? err.message : String(err)),
        status: err instanceof Error && err.name === "TimeoutError" ? 504 : 502,
        errorType: "upstream_error",
        retryable: !priorEmittedOutput,
        usage: fallbackSends > 0 ? mergeKiroUsage(firstResult.usage, undefined) : firstResult.usage,
      };
      return;
    }
    // A transport timeout before the retry's dispatch receipt comes back as a synthetic 504 with
    // no send behind it. Readings below are reported only for a retry that left, so the first
    // response stays the one routed send and settles with the request total.
    const retryDispatched = fallbackSends > 0;
    if (retryDispatched) reportFirstReading();
    // The factory has retained its retry serialization. First-attempt progress remains charged
    // until the second attempt decides whether it is superseded or must be released.
    firstAssistantText = "";
    firstResult.assistantText = "";
    firstResult.releaseCollectors();
    fallback.releaseRequestBody?.();
    if (!fallback.response.ok) {
      // An HTTP failure body carries no usage: the retry stays unresolved at its reservation.
      if (retryDispatched) reportResponseSendReading(response, undefined);
      yield* firstResult.drainDeferred(dropHeldProse);
      const payload = await readDisplaySafeErrorPayloadText(fallback.response, fallback.abortSignal);
      const failure = classifyKiroHttpError(fallback.response.status, fallback.response.headers, payload);
      yield {
        type: "error",
        message: safeKiroHttpErrorMessage(fallback.response.status, fallback.response.headers, payload),
        status: failure.status,
        errorType: failure.errorType,
        code: failure.code,
        retryable: priorEmittedOutput ? false : failure.retryable,
        usage: mergeKiroUsage(firstResult.usage, undefined),
      };
      return;
    }

    // Only the final response can expose a metering snapshot. A reset/replay (or another
    // send discarded inside the retry transport) leaves at least one reading unknown.
    const mergeFallbackUsage = (usage: OcxUsage | undefined) => mergeKiroUsage(
      firstResult.usage, fallbackSends > 1 ? withMissingCreditReading(usage) : usage, firstHadAssistantText,
    );
    const secondResult = yield* parseKiroAttempt(
      fallback.response,
      budget,
      "text_fallback",
      modelId,
      fallback.inputTokens,
      contextWindowState,
      fallback.nameMap,
      fallback.conversationId,
      fallback.contextInputEstimate,
      // Failed validation will release the held first-attempt progress.
      priorEmittedOutput,
      firstResult,
      structuredOutput,
    );
    reportResponseSendReading(response, attemptReading(secondResult));
    try {
      if (!secondResult.terminal) {
        yield retryableKiroIncomplete(
          "empty_kiro_fallback",
          "Kiro's bounded completion retry ended without a terminal result",
          mergeFallbackUsage(secondResult.usage)
            ?? { inputTokens, outputTokens: 0, estimated: true },
          secondResult.providerState ?? firstResult.providerState,
          !priorEmittedOutput,
        );
        return;
      }
      if (secondResult.terminal.type === "done" || secondResult.terminal.type === "incomplete") {
        yield {
          ...secondResult.terminal,
          // Belt-and-suspenders: never advertise a replay-safe incomplete after flushed progress.
          ...(secondResult.terminal.type === "incomplete" && priorEmittedOutput
            ? { retryable: false as const }
            : {}),
          usage: mergeFallbackUsage(secondResult.terminal.usage),
          providerState: secondResult.terminal.providerState ?? firstResult.providerState,
        };
        return;
      }
      yield carryProxyError(secondResult.terminal, {
        ...secondResult.terminal,
        ...(secondResult.terminal.type === "error"
          ? { usage: mergeFallbackUsage(secondResult.terminal.usage) }
          : {}),
      });
    } finally {
      secondResult.releaseRetained();
    }
  } finally {
    firstResult.releaseRetained();
  }
}
