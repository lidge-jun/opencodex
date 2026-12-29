import { currentTurnReplayState, runOutsideTurnReplay, turnReplayRefusal } from "../lib/turn-replay-gate";
import { getProviderRegistryEntry } from "../providers/registry";
import { resolveVideoImageInput } from "./video-image-input";
import type { AnthropicImageRecovery } from "../server/responses/image-context-recovery";
import type { createAnthropicThinkingRecovery } from "../server/responses/anthropic-thinking-recovery";
import { markSidecarContextOverflow, sidecarLoopTerminalEvent, upstreamErrorCode, type SidecarLoopFailure } from "../server/responses/context-overflow";
import { markVerifiedModelNotInPlanResponse, MODEL_NOT_IN_PLAN_CODE, verifiedPlanRefusalMessage } from "../lib/errors";
import { browserAnswerMissingEvent, HostedBrowserTurn } from "../server/responses/terminal-guard";
import { bindAnthropicRejectionResponse } from "../adapters/anthropic-rejection-memo";
/**
 * Media bridge agentic loop — supports both image and video generation sidecars.
 *
 * The routed (non-OpenAI) model runs in a bounded loop. Each iteration is streamed and fully
 * buffered internally. If the model calls an image-generation or video-generation tool, the
 * bridge fulfills it via the xAI sidecar, injects the result as a tool_result, and loops
 * (bounded by maxRounds). When the model produces a real tool call or the budget is exhausted,
 * the passthrough events are replayed to the bridge for final SSE output.
 *
 * Removed vs web-search: no sidecar backend selection, no forced-answer nudge, no failed-query
 * dedup, no describeImages/structuredOutput, no recordSidecarOutcome.
 */
import type { AdapterRequest, IncomingMeta, ProviderAdapter } from "../adapters/base";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createAdapterEventQueue } from "../adapters/run-turn-queue";
import type { AdapterEvent, OcxMessage, OcxParsedRequest, OcxProviderContinuationState, OcxProviderOpaqueToolCallMetadata, OcxRequestOptions, OcxThinkingContent, OcxUsage, RateLimitRetryPolicy } from "../types";
import { namespacedToolName, toolChoiceToolPredicate } from "../types";
import { isAnthropicInstanceId } from "../providers/anthropic-instance-id";
import { cloneProviderOpaqueToolCallMetadata } from "../responses/provider-opaque-metadata";
import type { AttemptRecoveryKind } from "../usage/log";
import { sumCreditReadings } from "../usage/credit-billing";
import { sumProviderCosts, withIncompleteCharges } from "../usage/provider-cost";
import { bridgeToResponsesSSE } from "../bridge";
import { isTruncatedStopReason } from "../responses/truncated-stop-reason";
import { clearableDeadline, idleDeadline } from "../lib/abort";
import { readBoundedResponseBody } from "../lib/bounded-body";
import { REPLAY_REFUSAL_MESSAGE, applyUpstreamRecoveryInit, fetchWithResetRetry, prepareSameTarget429Wait, isAutomaticReplayBlocked, isReplayRefusalCode, hasExplicitClientReplayVeto, hasUpstreamReplayRefusal, markResponseNonReplayable, observedReplayRefusalCode, replayRefusalBodyVerdict, replayRefusalEvent, isSameTargetRetryHold, UPSTREAM_RESET_REPLAY_REFUSED_CODE, RESET_RETRY_MAX_ATTEMPTS, SendBudgetExhaustedError } from "../lib/upstream-retry";
import { unwrapUpstreamRetryEvidenceError } from "../codex/auth-context";
import { HostedAdvisorSpendRefusal } from "../server/responses/policy-request-scope";
import { isLocalOAuthPoolRefusal, localOAuthPoolRefusalEvent, localOAuthPoolRefusalResponse } from "../server/responses/core-errors";
import { rateLimitRetryDelayMs } from "../providers/key-failover";
import { releaseProviderRequestSlot, RequestPacingQueueOverloadError, sendTrackingRequestSlot, type ProviderRequestSlot } from "../providers/request-pacing";
import {
  createTranslatorBudget,
  isTranslatorBudgetExceededError,
  TRANSLATOR_MAX_CALL_ARGUMENT_BYTES,
  TRANSLATOR_MAX_TURN_BYTES,
  TranslatorBudgetExceededError,
} from "../lib/translator-budget";
import { parseStreamWithProgress, withHeartbeats, RoutedModelInactivityError, WebSearchConsumerInactivityError, WebSearchStreamProtocolError, WebSearchAdapterEventError } from "../web-search/progress-stream";
import { fulfillImageCall } from "./fulfill";
import { parseVideoCallArgs, pollVideoWithHeartbeats, buildVideoResult, createVideoBudget } from "./fulfill-video";
import { videoWireFor } from "./video-wire";
import { createImageBudget, pruneArtifacts } from "./artifacts";
import { IMAGE_GEN_TOOL_NAME, VIDEO_GEN_TOOL_NAME } from "./synthetic-tool";
import type { ImageBridgePlan, VideoBridgePlan } from "./types";
import { guardEmptyToolCatalogStream, type ClientToolCatalogRestriction } from "../lib/empty-tool-catalog";

const SSE_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  "Connection": "keep-alive",
  "X-Accel-Buffering": "no",
};

const CONNECT_TIMEOUT_MS = 200_000;
const STALL_TIMEOUT_MS = 200_000;
export const DEFAULT_MAX_ROUNDS = 3;
/** Absolute ceiling so a hand-edited `images.maxRounds: 10000` cannot unbound paid xAI calls. */
export const MAX_ROUNDS_HARD_LIMIT = 10;
/** Cap paid xAI image fulfillments per turn (parallel calls in one round count separately). */
export const MAX_IMAGE_CALLS_PER_TURN = 10;
/** Cap paid xAI video fulfillments per turn (video is slower/costlier than image). */
export const MAX_VIDEO_CALLS_PER_TURN = 3;

/**
 * Clamp a configured maxRounds value to a safe integer in [0, MAX_ROUNDS_HARD_LIMIT].
 * Non-finite / non-number inputs fall back to DEFAULT_MAX_ROUNDS.
 */
export function clampImageMaxRounds(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_MAX_ROUNDS;
  return Math.max(0, Math.min(MAX_ROUNDS_HARD_LIMIT, Math.floor(value)));
}

/** Drop image/video-specific tool_choice when media tools are stripped for a forced-final pass. */
function stripMediaToolChoice(
  options: OcxRequestOptions,
  plan?: ImageBridgePlan,
  videoPlan?: VideoBridgePlan,
): OcxRequestOptions {
  const tc = options.toolChoice;
  if (!tc || typeof tc !== "object") return options;
  const isMediaTool = (name: string): boolean =>
    name === IMAGE_GEN_TOOL_NAME ||
    name === VIDEO_GEN_TOOL_NAME ||
    (plan?.toolNames.has(name) ?? false) ||
    (videoPlan?.toolNames.has(name) ?? false);
  if ("name" in tc && typeof tc.name === "string") {
    if (isMediaTool(tc.name)) {
      return { ...options, toolChoice: "auto" };
    }
    return options;
  }
  if ("allowedTools" in tc && Array.isArray(tc.allowedTools)) {
    const filtered = tc.allowedTools.filter(name => !isMediaTool(name));
    if (filtered.length === tc.allowedTools.length) return options;
    if (filtered.length === 0) return { ...options, toolChoice: "auto" };
    return { ...options, toolChoice: { ...tc, allowedTools: filtered } };
  }
  return options;
}

interface ImageCall {
  id: string;
  name: string;
  args: string;
  /**
   * Provider-opaque metadata from the originating part (issue #1735). Stored PER CALL: a
   * signature belongs to one specific part, so parallel calls must not share one value.
   */
  providerMetadata?: OcxProviderOpaqueToolCallMetadata;
}

/** Independent retention owner: adapter leases and final SSE buffers have separate lifetimes. */
function createIterationEventBudget() {
  const budget = createTranslatorBudget();
  let firstEvent = true;
  let argumentBytes: number | undefined;
  let trailingHighSurrogate = false;
  return {
    retain(event: AdapterEvent, coalescedIntoTail = false): void {
      // Heartbeats are never retained or passed to scanEventsForImageCall.
      if (event.type === "heartbeat") return;
      if (event.type === "tool_call_start") {
        argumentBytes = 0;
        trailingHighSurrogate = false;
      } else if (event.type === "tool_call_delta" && argumentBytes !== undefined) {
        const chunk = event.arguments;
        argumentBytes += Buffer.byteLength(chunk);
        // A surrogate pair may straddle adapter deltas; count the concatenated UTF-8 string.
        if (trailingHighSurrogate && /^[\uDC00-\uDFFF]/.test(chunk)) argumentBytes -= 2;
        if (chunk.length > 0) trailingHighSurrogate = /[\uD800-\uDBFF]$/.test(chunk);
        if (argumentBytes > TRANSLATOR_MAX_CALL_ARGUMENT_BYTES) {
          throw new TranslatorBudgetExceededError("tool_args", TRANSLATOR_MAX_CALL_ARGUMENT_BYTES);
        }
      } else {
        argumentBytes = undefined;
        trailingHighSurrogate = false;
      }
      // A delta the queue merged into its buffered tail leaves one object behind, not two,
      // so it costs the appended payload rather than another envelope. Charging the whole
      // event here would bill over 32 MiB for the ~1 MiB that a million one-character text
      // deltas actually retain, and abort a turn far below the documented limit.
      const appended = coalescedIntoTail
        ? event.type === "text_delta" ? event.text : event.type === "thinking_delta" ? event.thinking : undefined
        : undefined;
      if (appended !== undefined) {
        // JSON escaping is per character, so the tail grows by the quoted form minus its
        // quotes. A surrogate pair split across two deltas is the one over-count, by eight
        // bytes, which bounds memory conservatively and never under-charges.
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

/**
 * Split an iteration's adapter events into (a) the image-generation tool calls to intercept and
 * (b) the events to pass through to Codex. An image tool-call's own start/delta/end events are
 * dropped (Codex never sees the synthetic tool); every other event — text, thinking, real tool
 * calls, done — is preserved in order.
 */
function scanEventsForImageCall(events: AdapterEvent[], toolNames: Set<string>): {
  calls: ImageCall[];
  passthrough: AdapterEvent[];
  hasRealToolCall: boolean;
  hasIncompleteToolCall: boolean;
} {
  const calls: ImageCall[] = [];
  const passthrough: AdapterEvent[] = [];
  let hasRealToolCall = false;
  let hasIncompleteToolCall = false;
  let pending: { name: string; id: string; argsBuf: string; events: AdapterEvent[]; providerMetadata?: OcxProviderOpaqueToolCallMetadata } | null = null;
  const flushPending = (): void => {
    if (!pending) return;
    if (toolNames.has(pending.name)) {
      // Unterminated image call still carries buffered args — fulfill so malformed JSON
      // becomes a normal tool_result error instead of silently vanishing.
      calls.push({ id: pending.id, name: pending.name, args: pending.argsBuf, providerMetadata: pending.providerMetadata });
    } else {
      passthrough.push(...pending.events);
      hasRealToolCall = true;
    }
    pending = null;
  };
  for (const e of events) {
    if (e.type === "tool_call_start") {
      flushPending();
      pending = { name: e.name, id: e.id, argsBuf: "", events: [e], providerMetadata: e.providerMetadata };
    } else if (e.type === "tool_call_delta" && pending) {
      pending.argsBuf += e.arguments;
      pending.events.push(e);
    } else if (e.type === "tool_call_end" && pending) {
      pending.events.push(e);
      if (e.incomplete) {
        hasIncompleteToolCall = true;
        passthrough.push(...pending.events);
      } else if (toolNames.has(pending.name)) {
        calls.push({ id: pending.id, name: pending.name, args: pending.argsBuf, providerMetadata: pending.providerMetadata });
      } else {
        passthrough.push(...pending.events);
        hasRealToolCall = true;
      }
      pending = null;
    } else {
      flushPending();
      passthrough.push(e);
    }
  }
  flushPending();
  return { calls, passthrough, hasRealToolCall, hasIncompleteToolCall };
}

async function* replay(events: AdapterEvent[]): AsyncGenerator<AdapterEvent> {
  for (const e of events) yield e;
}

/**
 * Collect thinking / redacted_thinking blocks that preceded an image tool call, preserving
 * stream order and per-block signatures. Anthropic extended thinking REQUIRES the assistant
 * message containing tool_use to start with its signed thinking blocks — flattening multiple
 * blocks into one signature 400s on replay.
 */
function extractIterationThinking(events: AdapterEvent[]): OcxThinkingContent[] {
  const parts: OcxThinkingContent[] = [];
  let thinking = "";
  let signature: string | undefined;
  let rawReasoning = "";

  const flushVisible = () => {
    if (!thinking && !signature) return;
    parts.push({
      type: "thinking",
      thinking,
      ...(signature ? { signature } : {}),
    });
    thinking = "";
    signature = undefined;
  };
  const flushRaw = () => {
    if (!rawReasoning) return;
    parts.push({ type: "thinking", thinking: rawReasoning });
    rawReasoning = "";
  };

  for (const e of events) {
    if (e.type === "text_delta" && e.anthropicThinkingSignature) {
      flushVisible();
      flushRaw();
      parts.push({ type: "thinking", thinking: e.text, signature: e.anthropicThinkingSignature });
    } else if (e.type === "thinking_delta") {
      flushRaw();
      thinking += e.thinking;
    } else if (e.type === "reasoning_raw_delta") {
      // OpenAI-compatible providers emit raw reasoning instead of signed
      // thinking; DeepSeek thinking mode requires it back alongside replayed
      // tool_calls (mirrors src/web-search/loop.ts, issue #950).
      flushVisible();
      rawReasoning += e.text;
    } else if (e.type === "thinking_signature") {
      signature = e.signature;
      flushVisible();
    } else if (e.type === "redacted_thinking") {
      flushVisible();
      flushRaw();
      parts.push({ type: "thinking", thinking: "", redacted: [e.data] });
    }
  }
  flushVisible();
  flushRaw();
  return parts;
}

function jsonError(status: number, message: string, event?: Extract<AdapterEvent, { type: "error" }>): Response {
  const retryable = event?.retryable === false || isReplayRefusalCode(event?.code) ? event?.retryable : undefined;
  const response = new Response(JSON.stringify({ error: { message, type: event?.errorType ?? "upstream_error", code: event?.code ?? null,
    ...(retryable !== undefined ? { retryable } : {}) } }), {
    status,
    headers: { "Content-Type": "application/json", ...(retryable !== undefined ? { "x-should-retry": String(retryable) } : {}) },
  });
  if (isReplayRefusalCode(event?.code)) markResponseNonReplayable(response);
  return response;
}

/** Hard provider/parse failure inside an iteration. The eager first iteration converts it to a
 *  non-2xx jsonError; later (already-streaming) iterations surface it as an in-stream error event. */
class LoopError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly event?: Extract<AdapterEvent, { type: "error" }>,
    readonly detail?: Pick<SidecarLoopFailure, "upstreamCode" | "nonReplayable" | "verifiedPlanRefusal">,
  ) {
    super(message);
    this.name = "LoopError";
  }
}

function loopFailure(e: LoopError): SidecarLoopFailure {
  return { status: e.status, message: e.message, ...(e.event ? { event: e.event } : {}), ...e.detail };
}

/**
 * Dependencies for one image-bridge iteration: parsed request, active adapter, incoming
 * metadata, and the optional image/video bridge plans.
 */
export interface ImageBridgeDeps {
  configureModelSendAllowance?: (baseSends: number) => void;
  thinkingRecovery?: ReturnType<typeof createAnthropicThinkingRecovery>;
  imageRecovery?: AnthropicImageRecovery;
  parsed: OcxParsedRequest;
  /** Chat delivery only; never copied into parsed generation options. */
  chatRawReasoningVisible?: boolean;
  /** Anthropic Responses turns only: keep a Browser Use completion marker out of the final answer. */
  browserCompletionGuard?: boolean;
  clientToolCatalogRestriction?: ClientToolCatalogRestriction;
  adapter: ProviderAdapter;
  incomingMeta: IncomingMeta;
  plan?: ImageBridgePlan;
  videoPlan?: VideoBridgePlan;
  /** Per-video generation timeout (ms) including polling. */
  videoTimeoutMs?: number;
  /** Headers forwarded from the original request (e.g. Codex auth). Cloned per iteration. */
  forwardHeaders?: Headers;
  /** Called before each routed-model dispatch in the bridge loop, for attempt telemetry. Same-target 429 replays pass the `rate-limit-429` recovery kind. */
  onAttemptSend?: (recovery?: AttemptRecoveryKind) => void;
  /** Called after each upstream request is built (parity with web-search / normal path). */
  onRequestBuilt?: (request: AdapterRequest) => void;
  abortSignal?: AbortSignal;
  onFirstOutput?: () => void;
  /** Transfer prepaid cleanup before asynchronous inference can outlive Response construction. */
  onProducerStart?: () => void;
  onProducerEnd?: () => void;
  /** Release a prepaid recovery that did not dispatch during this fetch iteration. */
  onIterationEnd?: () => void;
  /** Max image-generation rounds before forcing a final answer. Defaults to 3; clamped to [0, 10]. */
  maxRounds?: number;
  /** Response-header budget for HTTP iterations. Zero disables the timer. */
  connectTimeoutMs?: number;
  /** Inactivity budget (seconds) for HTTP bodies, runTurn collection, and downstream SSE. Zero disables it. */
  stallTimeoutSec?: number;
  /** Provider-specific fetch (e.g. xAI transport wrapper). Falls back to global fetch. */
  fetchImpl?: typeof globalThis.fetch;
  /** Bind physical dispatch to this iteration's built request; pacing remains owned by the loop. */
  fetchForRequest?: (request: AdapterRequest, parsed: OcxParsedRequest, adapter: ProviderAdapter,
    recovery: AttemptRecoveryKind | undefined, onPhysicalDispatch: () => void) =>
    typeof globalThis.fetch & { reportsPhysicalDispatch?: true };
  /** Reserve the routed provider's next request-start slot before each adapter dispatch. */
  waitForRequestSlot?: (signal?: AbortSignal) => Promise<ProviderRequestSlot | void>;
  /** Raw adapter usage at the terminal event, pre wire-normalization (see bridgeToResponsesSSE onUsage). */
  onUsage?: (usage: OcxUsage | undefined) => void;
  proxyErrorContext?: object;
  /**
   * After an `on429` rotation, offered the usage of the hidden iterations the left credential
   * served, including undefined when no usage arrived. Returning true hands off the old attempt,
   * so `onUsage` will not
   * report it again; the client terminal still includes it.
   */
  onRotatedUsage?: (usage: OcxUsage | undefined) => boolean;
  /**
   * Optional 429 failover for the routed (non-xAI) model. Return a rebuilt adapter for the
   * rotated credential, or null when the pool is exhausted. Async hooks support OAuth refresh;
   * existing synchronous key-pool hooks remain valid.
   *
   * `responseHeaders` carries the whole refusal, not just Retry-After, because an Anthropic
   * 429 states the window's reset epoch even when it omits Retry-After -- and a rotation that
   * cannot see it cools the drained account for the short default instead of until the window
   * actually reopens. Optional so existing callers keep compiling.
   *
   * `retryParsed` is the exact iteration-local request the retry will be built from. The loop
   * sends a shallow copy of the outer parsed request, so a rotation that rebinds only the outer
   * object never reaches the wire. Optional so existing callers keep compiling.
   *
   * A rotation may cross ACCOUNTS, not just keys, and the attempt row is where an operator reads
   * which one happened. A rotator that knows which kind it performed returns it alongside the
   * adapter -- the same `{ adapter, recoveryKind }` shape `onCredentialError` already uses below.
   */
  on429?: (
    retryAfterHeader: string | null,
    responseHeaders?: Headers,
    retryParsed?: OcxParsedRequest,
    // A 403 requires this complete response; status-only callbacks retain 429 semantics.
    originalResponse?: Response,
  ) =>
    | { adapter: ProviderAdapter; recoveryKind: AttemptRecoveryKind }
    | null
    | Promise<{ adapter: ProviderAdapter; recoveryKind: AttemptRecoveryKind } | null>;
  /** Opt-in same-target 429 policy (key-auth providers). When present, 429 replays on the SAME key before on429 rotation. */
  retryOn429Policy?: Required<RateLimitRetryPolicy> | null;
  /** Called when the bridged Responses stream completes (parity with runTurn / routed paths). */
  onCompletedResponse?: (response: Record<string, unknown>, providerState?: OcxProviderContinuationState) => void;
  /** WebSocket Responses path only — leave response id empty for protocol compatibility. */
  forceEmptyResponseId?: boolean;
  /** Responses inbound only: deliver a non-retryable upstream refusal as `response.failed`. */
  terminalRefusalAsFailed?: boolean;
  /** False for Chat/Messages inbound: their clients never parse `<oai-mem-citation>`, so text stays raw. */
  escapeMemoryCitationTags?: boolean;
}

/**
 * Run the main (non-OpenAI) model in a small agentic loop. Each upstream iteration is streamed and
 * fully buffered internally so raw byte progress is observable without leaking the synthetic tool or
 * preliminary assistant output. If the model invokes image generation, run it via the xAI sidecar,
 * inject the answer as a tool_result, and loop (bounded by `maxRounds`).
 */
export async function runWithImageBridge(deps: ImageBridgeDeps): Promise<Response> {
  // Captured here: the live iterations run in stream callbacks after this returns.
  const turnReplay = currentTurnReplayState();
  const translatorBudget = deps.incomingMeta.translatorBudget;
  const { parsed, plan, videoPlan, videoTimeoutMs, abortSignal } = deps;
  let adapter = deps.adapter;
  const maxRounds = clampImageMaxRounds(deps.maxRounds ?? DEFAULT_MAX_ROUNDS);
  const HARD_CAP = maxRounds + 1;
  const browserTurn = deps.browserCompletionGuard && adapter.name === "anthropic"
    ? HostedBrowserTurn.forRequest(parsed) : undefined;
  let browserReasks = 0;
  const connectTimeoutMs = typeof deps.connectTimeoutMs === "number" && Number.isFinite(deps.connectTimeoutMs) && deps.connectTimeoutMs >= 0
    ? Math.floor(deps.connectTimeoutMs)
    : CONNECT_TIMEOUT_MS;
  const stallTimeoutMs = typeof deps.stallTimeoutSec === "number" && Number.isFinite(deps.stallTimeoutSec) && deps.stallTimeoutSec >= 0
    ? Math.floor(deps.stallTimeoutSec * 1000)
    : STALL_TIMEOUT_MS;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  let paidImageCalls = 0;
  let paidVideoCalls = 0;
  let hiddenUsage: OcxUsage | undefined;
  let hiddenLegs = 0;
  let pendingLegs = 0;
  // Hidden usage already billed through onRotatedUsage: still on the client terminal, not in
  // ledgerUsage, which is what onUsage reports once a rotation has moved some.
  let rotatedUsage: OcxUsage | undefined;
  let rotatedLegs = 0;
  let ledgerUsage: OcxUsage | undefined;
  let activeProducers = 0;

  const addUsage = (a: OcxUsage | undefined, b: OcxUsage | undefined, bothDispatched: boolean): OcxUsage | undefined => {
    if (!a || !b) return bothDispatched ? withIncompleteCharges(a ?? b) : a ?? b;
    const providerCredits = sumCreditReadings([a.providerCredits, b.providerCredits]);
    const providerCost = sumProviderCosts([a.providerCost, b.providerCost]);
    return {
      inputTokens: a.inputTokens + b.inputTokens,
      outputTokens: a.outputTokens + b.outputTokens,
      ...(a.contextTotalTokens !== undefined || b.contextTotalTokens !== undefined
        ? { contextTotalTokens: Math.max(a.contextTotalTokens ?? 0, b.contextTotalTokens ?? 0) }
        : {}),
      ...(a.cachedInputTokens !== undefined || b.cachedInputTokens !== undefined
        ? { cachedInputTokens: (a.cachedInputTokens ?? 0) + (b.cachedInputTokens ?? 0) }
        : {}),
      ...(a.cacheReadInputTokens !== undefined || b.cacheReadInputTokens !== undefined
        ? { cacheReadInputTokens: (a.cacheReadInputTokens ?? 0) + (b.cacheReadInputTokens ?? 0) }
        : {}),
      ...(a.cacheCreationInputTokens !== undefined || b.cacheCreationInputTokens !== undefined
        ? { cacheCreationInputTokens: (a.cacheCreationInputTokens ?? 0) + (b.cacheCreationInputTokens ?? 0) }
        : {}),
      ...(a.cacheCreation1hInputTokens !== undefined || b.cacheCreation1hInputTokens !== undefined
        ? { cacheCreation1hInputTokens: (a.cacheCreation1hInputTokens ?? 0) + (b.cacheCreation1hInputTokens ?? 0) }
        : {}),
      ...(a.reasoningOutputTokens !== undefined || b.reasoningOutputTokens !== undefined
        ? { reasoningOutputTokens: (a.reasoningOutputTokens ?? 0) + (b.reasoningOutputTokens ?? 0) }
        : {}),
      ...(providerCredits !== undefined ? { providerCredits } : {}),
      ...(providerCost ? { providerCost } : {}),
      ...(a.estimated || b.estimated ? { estimated: true } : {}),
    };
  };
  // A missing usage object still counts for a dispatched leg. A send replay without a
  // terminal reading also counts, even if the replacement supplies its own reading.
  const takeUsage = (usage: OcxUsage | undefined): void => {
    if (pendingLegs === 0) return;
    const reading = pendingLegs > 1 ? withIncompleteCharges(usage) : usage;
    hiddenUsage = addUsage(hiddenUsage, reading, hiddenLegs > 0);
    hiddenLegs += pendingLegs;
    pendingLegs = 0;
  };

  const messages: OcxMessage[] = [...parsed.context.messages];
  const allTools = parsed.context.tools ?? [];
  // Merge tool names from both plans for event scanning.
  const mediaToolNames = new Set<string>();
  if (plan) for (const n of plan.toolNames) mediaToolNames.add(n);
  if (videoPlan) for (const n of videoPlan.toolNames) mediaToolNames.add(n);
  // Forced-final must strip every image/video-generation alias the plans know about — not only
  // tools flagged `imageGeneration:true` or `videoGeneration:true`. Hosted `image_generation` /
  // function aliases would otherwise remain callable; scanEventsForImageCall would strip the
  // call while forceFinal blocks fulfillment, leaving the client an empty completion.
  const toolsNoMedia = allTools.filter(t => {
    if (t.imageGeneration) return false;
    if (t.videoGeneration) return false;
    if (plan && plan.toolNames.has(t.name)) return false;
    if (plan && t.namespace && plan.toolNames.has(namespacedToolName(t.namespace, t.name))) return false;
    if (videoPlan && videoPlan.toolNames.has(t.name)) return false;
    return true;
  });
  const budget = createImageBudget();
  const vBudget = createVideoBudget();

  // Link an internal AbortController to the turn signal so a client cancel of the SSE body aborts
  // in-flight model fetches AND the sidecar.
  const internalAbort = new AbortController();
  const linkAbort = (): void => internalAbort.abort(abortSignal?.reason);
  if (abortSignal) {
    if (abortSignal.aborted) linkAbort();
    else abortSignal.addEventListener("abort", linkAbort, { once: true });
  }
  const signal = internalAbort.signal;

  interface IterationResponse {
    response: Response;
    responseAdapter: ProviderAdapter;
    parsed?: OcxParsedRequest;
    retryThinking?: () => Promise<IterationResponse>;
    /** runTurn events are already bounded; consume them without replaying or charging twice. */
    collectedEvents?: AdapterEvent[];
  }
  type IterationSplit = ReturnType<typeof scanEventsForImageCall>;

  // Same-target 429 budget is per REQUEST, not per model iteration: later image rounds inherit
  // what earlier rounds left of `attempts`, so a bounded multi-round turn can never exceed the
  // configured replay count in total (a per-round reset would multiply it by maxRounds).
  const rateLimitRetryPolicy = deps.retryOn429Policy ?? null;
  deps.configureModelSendAllowance?.((adapter.hostedIterationSendLimit ?? RESET_RETRY_MAX_ATTEMPTS)
    * (HARD_CAP + Number(browserTurn !== undefined) + (rateLimitRetryPolicy?.attempts ?? 0)));
  let rateLimitRetries = 0;

  // Acquire one iteration's final response headers. The first call is drained eagerly so an initial
  // connect/header/HTTP failure stays a non-2xx JSON response — except for runTurn adapters, which
  // have no HTTP status surface and must not block SSE headers behind queue.collect().
  /**
   * Fetch one image-bridge iteration's final response headers, applying the response-header
   * deadline and the same-target 429 retry policy (with awaited body release and deadline
   * restart) before the `on429` key rotation.
   */
  const prepareIterationEvents = async function* (forceFinal: boolean): AsyncGenerator<AdapterEvent, IterationResponse> {
    const iterParsed: OcxParsedRequest = {
      ...parsed,
      stream: true,
      context: { ...parsed.context, messages, tools: forceFinal ? toolsNoMedia : allTools },
      options: forceFinal ? stripMediaToolChoice(parsed.options, plan, videoPlan) : parsed.options,
    };

    // runTurn adapters (Cursor) own all upstream communication via an emit callback. They don't
    // expose buildRequest/fetchResponse/parseStream to the bridge, so collect their events through
    // an AdapterEventQueue and pass the bounded collection directly to the common scanner.
    if (adapter.runTurn) {
      const pacingSlot = (await deps.waitForRequestSlot?.(signal)) || undefined;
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
          // Check at emission, before even a synchronous producer can fill the queue. push
          // reports whether it merged this delta into the buffered tail, which is what the
          // iteration actually retains once the consumer drains it.
          iterationBudget.retain(event, queue.push(event));
        } catch (error) {
          collectionError = error;
          closeOnAbort();
          internalAbort.abort(error);
          throw error;
        }
      };

      // Bound collect with a real *idle* deadline that resets on each emitted event.
      // A fixed wall-clock race would abort legitimate long Cursor turns that keep
      // producing tokens. Do NOT manufacture adapter heartbeats here — bridgeToResponsesSSE
      // treats those as upstream activity and would defeat the stall guard. SSE keepalives
      // come from the bridge heartbeat interval instead.
      //
      // On idle expiry: abort the runTurn signal AND close the queue so the consumer
      // unblocks even when adapter.runTurn ignores cancellation and never settles.
      let timedOut = false;
      const idle = idleDeadline(stallTimeoutMs, () => {
        timedOut = true;
        // Cancel the fire-and-forget runTurn so a well-behaved adapter can stop.
        internalAbort.abort(`runTurn inactivity timeout after ${stallTimeoutMs}ms`);
        // Independently unblock queue.stream() — do not wait for runTurn to observe abort.
        queue.close();
      });
      const events: AdapterEvent[] = [];
      try {
        // Attempt telemetry must fire at dispatch time, not after collection.
        deps.onAttemptSend?.();
        pendingLegs++;
        activeProducers++;
        let producer: Promise<void>;
        try {
          producer = adapter.runTurn(iterParsed, {
            ...deps.incomingMeta,
            headers: deps.forwardHeaders ? new Headers(deps.forwardHeaders) : new Headers(),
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
        }).finally(() => { activeProducers--; deps.onProducerEnd?.(); });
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

      // Preserve Cursor conversation continuity across image-loop iterations. runTurn mutates
      // iterParsed (shallow copy); copy the id back onto the shared parsed request.
      if (iterParsed._cursorConversationId) {
        parsed._cursorConversationId = iterParsed._cursorConversationId;
      }

      // runTurn adapters signal errors via {type:"error"} events, not HTTP status codes.
      const errorEvent = events.find(e => e.type === "error");
      if (errorEvent && errorEvent.type === "error") {
        takeUsage(errorEvent.usage);
        if (errorEvent.code === "translation_buffer_limit") {
          throw new TranslatorBudgetExceededError("retained_collectors", TRANSLATOR_MAX_TURN_BYTES);
        }
        if (isReplayRefusalCode(errorEvent.code)) {
          const refusal = replayRefusalEvent(errorEvent.code, errorEvent.retryable === false);
          throw new LoopError(refusal.status, refusal.message, refusal);
        }
        // Keep a runTurn adapter's own overflow verdict; every other error stays a generic 502.
        throw new LoopError(502, errorEvent.message, errorEvent.code === "context_length_exceeded" ? errorEvent : undefined);
      }
      if (signal.aborted) throw new LoopError(499, "client closed request during image-bridge");

      return { response: new Response(new Uint8Array(0), { status: 200 }), responseAdapter: adapter, collectedEvents: events };
    }

    let headerDeadline = clearableDeadline(connectTimeoutMs, signal);
    let postDispatched = false;
    const headerTimeout = () => {
      if (!postDispatched) return new LoopError(504, `Provider response-header timeout after ${connectTimeoutMs}ms during image-bridge`);
      const refusal = replayRefusalEvent(UPSTREAM_RESET_REPLAY_REFUSED_CODE);
      return new LoopError(refusal.status, refusal.message, refusal);
    };
    const paceThenResetHeaderDeadline = async (): Promise<ProviderRequestSlot | undefined> => {
      headerDeadline.clear();
      const slot = (await deps.waitForRequestSlot?.(signal)) || undefined;
      headerDeadline = clearableDeadline(connectTimeoutMs, signal);
      return slot;
    };
    try {
      /**
       * Build and fetch one image-bridge iteration on the given adapter, under the iteration
       * header deadline. The caller owns same-target 429 replays and key rotation around it.
       * The outbound request is cached per adapter so a same-target replay reuses the EXACT
       * URL, serialized body, and headers (builder runs once per target sequence).
       */
      let cachedRequest: AdapterRequest | undefined;
      let cachedAdapter: ProviderAdapter | undefined;
      /**
       * Build and fetch one image-bridge iteration on the given adapter, under the iteration
       * header deadline. The caller owns same-target 429 replays and key rotation around it.
       */
      const fetchOnce = async (requestAdapter: ProviderAdapter, recovery?: AttemptRecoveryKind): Promise<IterationResponse> => {
        postDispatched = false;
        let request: AdapterRequest;
        if (cachedRequest !== undefined && cachedAdapter === requestAdapter) {
          request = cachedRequest;
        } else {
          request = await requestAdapter.buildRequest(iterParsed, {
            headers: deps.forwardHeaders ? new Headers(deps.forwardHeaders) : new Headers(),
            ...(deps.incomingMeta.providerName ? { providerName: deps.incomingMeta.providerName } : {}),
            abortSignal: headerDeadline.signal,
            translatorBudget,
          });
          try { deps.onRequestBuilt?.(request); } catch { /* diagnostics are best-effort */ }
          cachedRequest = request;
          cachedAdapter = requestAdapter;
        }
        let awaitingHeaders = true;
        const onPhysicalDispatch = (): void => {
          if (awaitingHeaders) pendingLegs++;
        };
        const routedExecutor = deps.fetchForRequest?.(request, iterParsed, requestAdapter, recovery, onPhysicalDispatch);
        const requestFetch = routedExecutor ?? fetchImpl;
        let response: Response;
        try {
          if (requestAdapter.fetchResponse) {
            const slot = await paceThenResetHeaderDeadline();
            try {
              response = await sendTrackingRequestSlot(slot, () => requestAdapter.fetchResponse!(request, {
                abortSignal: headerDeadline.signal,
                timeoutMs: connectTimeoutMs,
                returnRawErrors: true,
                stream: true,
                executor: requestFetch,
                sendBudget: deps.incomingMeta.sendBudget,
                onPhysicalSend: send => {
                  postDispatched ||= request.method.toUpperCase() === "POST";
                  // Adapter-owned stream retries meter themselves. Only header-time sends
                  // can leave a missing reading for this iteration's terminal.
                  if (awaitingHeaders && send.ordinal === 1) deps.onAttemptSend?.(recovery);
                  if (!routedExecutor?.reportsPhysicalDispatch) onPhysicalDispatch();
                  deps.incomingMeta.onPhysicalSend?.(send);
                },
                onRecoveryWithheld: deps.incomingMeta.onRecoveryWithheld,
              }));
            } finally {
              releaseProviderRequestSlot(slot);
            }
          } else {
            response = await fetchWithResetRetry(
              async (retryRecovery) => {
                const slot = await paceThenResetHeaderDeadline();
                try {
                  // Record every helper-driven send (the callback runs for the first attempt and
                  // each connection-reset replay); preserve the caller's recovery kind
                  // (rate-limit-429 / key-429) when the retry layer supplies none.
                  deps.onAttemptSend?.(retryRecovery ?? recovery);
                  if (!routedExecutor?.reportsPhysicalDispatch) onPhysicalDispatch();
                  const h = new Headers(request.headers);
                  if (!h.has("accept-encoding")) h.set("accept-encoding", "identity");
                  // Same reset-recovery parity as the web-search loop: the replay needs
                  // `keepalive: false` to abandon the pooled socket, because Bun has ignored the
                  // hop-by-hop header alone (oven-sh/bun#20492).
                  return await sendTrackingRequestSlot(slot, () => {
                    postDispatched ||= request.method.toUpperCase() === "POST";
                    return requestFetch(request.url, applyUpstreamRecoveryInit({
                    method: request.method,
                    redirect: "manual",
                    headers: h,
                    body: request.body,
                    signal: headerDeadline.signal,
                    }, retryRecovery));
                  });
                } finally {
                  releaseProviderRequestSlot(slot);
                }
              },
              { replaySafe: true, abortSignal: headerDeadline.signal, label: "image-bridge-loop" },
            );
          }
        } finally {
          awaitingHeaders = false;
          request.releaseBodyObservation?.();
        }
        headerDeadline.clear();
        if (!response.ok) await hasUpstreamReplayRefusal(response, signal,
          { requireCompleteBody: [400, 401, 403, 413, 429].includes(response.status) });
        signal.throwIfAborted();
        bindAnthropicRejectionResponse(request, response);
        return { response, responseAdapter: requestAdapter, parsed: iterParsed };
      };

      let prepared = await fetchOnce(adapter);
      // Same-target 429 wait-and-retry (opt-in `retryOn429`) BEFORE key rotation: a primary-key
      // rate-limit blip replays on the SAME key; rotation only runs after attempts exhaust.
      while (
        prepared.response.status === 429 && !isAutomaticReplayBlocked(prepared.response) && !isSameTargetRetryHold(prepared.response)
        && rateLimitRetryPolicy !== null
        && rateLimitRetries < rateLimitRetryPolicy.attempts
      ) {
        rateLimitRetries += 1;
        // Release unread body + heartbeat-fed wait via the shared same-target helper.
        const retryAfterHeader = prepared.response.headers.get("retry-after");
        // The old header deadline must not stay armed across the deliberate wait: clear it
        // before sleeping so a stale expiry can never race the client-cancel path.
        headerDeadline.clear();
        try {
          yield* prepareSameTarget429Wait({
            body: prepared.response.body,
            signal,
            delayMs: rateLimitRetryDelayMs(rateLimitRetryPolicy, retryAfterHeader, Date.now()),
            heartbeatIntervalMs: stallTimeoutMs === 0 ? 10_000 : Math.min(10_000, Math.max(250, stallTimeoutMs / 2)),
          });
        } catch {
          throw new LoopError(499, "client closed request during image-bridge");
        }
        // Client cancellation wins over any stale-deadline edge: re-check before telemetry/replay.
        if (signal.aborted) throw new LoopError(499, "client closed request during image-bridge");
        // The deliberate backoff must not consume the cumulative response-header deadline:
        // start a fresh one so the replay gets a new connect budget (504 stays reserved for real
        // upstream latency).
        headerDeadline = clearableDeadline(connectTimeoutMs, signal);
        // Stall-watchdog seam between bounded retry fetches.
        yield { type: "heartbeat" };
        prepared = await fetchOnce(adapter, "rate-limit-429");
      }
      // 429 key-failover parity with web-search / normal routed path.
      while (!isAutomaticReplayBlocked(prepared.response) && (prepared.response.status === 429
        || ((prepared.response.status === 403 || prepared.response.status === 401) && isAnthropicInstanceId(deps.incomingMeta?.providerName))
        || (iterParsed._kiroAuthContext && (prepared.response.status === 400 || prepared.response.status === 403))) && deps.on429) {
        const rotated = await deps.on429(prepared.response.headers.get("retry-after"), prepared.response.headers,
          iterParsed, prepared.response);
        if (!rotated) break;
        takeUsage(undefined);
        if (hiddenLegs > 0 && deps.onRotatedUsage?.(hiddenUsage)) {
          rotatedUsage = addUsage(rotatedUsage, hiddenUsage, rotatedLegs > 0);
          rotatedLegs += hiddenLegs;
          hiddenUsage = undefined;
          hiddenLegs = 0;
        }
        try { void prepared.response.body?.cancel().catch(() => {}); } catch { /* already closed */ }
        adapter = rotated.adapter;
        yield { type: "heartbeat" };
        prepared = await fetchOnce(adapter, rotated.recoveryKind);
      }

      let imageReplacement: AdapterRequest | undefined;
      if (!isAutomaticReplayBlocked(prepared.response) && deps.imageRecovery && prepared.response.status === 413) {
        headerDeadline.clear();
        const recovered = yield* withHeartbeats(deps.imageRecovery(prepared.response, iterParsed, prepared.responseAdapter, signal), signal);
        prepared.response = recovered.response;
        imageReplacement = recovered.request;
        if (recovered.response.ok && imageReplacement) {
          messages.splice(0, messages.length, ...iterParsed.context.messages);
          parsed._anthropicImageOwner = iterParsed._anthropicImageOwner;
          cachedRequest = imageReplacement;
        }
      }
      if (!imageReplacement && !isAutomaticReplayBlocked(prepared.response) && await deps.thinkingRecovery?.prepareHttp(prepared.response, prepared.responseAdapter.name, iterParsed)) {
        try { void prepared.response.body?.cancel().catch(() => {}); } catch { /* closed */ }
        cachedRequest = undefined;
        prepared = await fetchOnce(adapter, "opaque-blob-rejection");
      }
      // Final headers have arrived. Clear only the deadline timer before ANY body read.
      headerDeadline.clear();
      if (!prepared.response.ok) {
        if (deps.thinkingRecovery && prepared.responseAdapter.name === "anthropic") {
          const event = await deps.thinkingRecovery.projectHttpFailure(prepared.response, signal);
          throw new LoopError(event.status ?? prepared.response.status, event.message, event);
        }
        let body: Awaited<ReturnType<typeof readBoundedResponseBody>> | undefined;
        try {
          body = await readBoundedResponseBody(prepared.response, { signal });
        } catch {
          if (signal.aborted) throw new LoopError(499, "client closed request during image-bridge");
        }
        let formatted = "";
        const safeText = body?.displaySafe && !body.truncated ? body.text : "";
        const verdict = replayRefusalBodyVerdict(safeText);
        const upstreamCode = verdict.refusalCode ?? observedReplayRefusalCode(prepared.response)
          ?? upstreamErrorCode(safeText);
        if (isReplayRefusalCode(upstreamCode)) {
          const refusal = replayRefusalEvent(upstreamCode, verdict.explicitVeto || hasExplicitClientReplayVeto(prepared.response));
          throw new LoopError(refusal.status, refusal.message, refusal);
        }
        if (safeText.trim() && prepared.responseAdapter.formatErrorBody) {
          try {
            formatted = prepared.responseAdapter.formatErrorBody(
              prepared.response.status,
              prepared.response.headers,
              safeText,
            ).trim();
          } catch { /* formatter hooks are best-effort */ }
        }
        // A verified plan refusal keeps its fixed copy, code and provenance through this envelope, so a
        // combo or policy can still move past it; an unverified echo of the code stays an ordinary failure.
        const planMessage = safeText ? verifiedPlanRefusalMessage(prepared.response, safeText) : undefined;
        if (planMessage !== undefined) {
          throw new LoopError(400, `Provider error 400: ${planMessage}`,
            { type: "error", status: 400, message: planMessage, errorType: "invalid_request_error", code: MODEL_NOT_IN_PLAN_CODE },
            { upstreamCode: MODEL_NOT_IN_PLAN_CODE, nonReplayable: verdict.explicitVeto || isAutomaticReplayBlocked(prepared.response), verifiedPlanRefusal: true });
        }
        const suffix = formatted ? `: ${formatted.slice(0, 400)}` : "";
        throw new LoopError(prepared.response.status, `Provider error ${prepared.response.status}${suffix}`, undefined,
          { upstreamCode, nonReplayable: verdict.explicitVeto || isAutomaticReplayBlocked(prepared.response) });
      }
      return { ...prepared, retryThinking: async () => {
        cachedRequest = undefined;
        headerDeadline = clearableDeadline(connectTimeoutMs, signal);
        try { return await fetchOnce(adapter, "opaque-blob-rejection"); }
        catch (error) {
          if (signal.aborted) throw new LoopError(499, "client closed request during image-bridge");
          if (headerDeadline.didExpire()) throw headerTimeout();
          const refusal = unwrapUpstreamRetryEvidenceError(error);
          if (isLocalOAuthPoolRefusal(refusal)) throw refusal;
          throw error;
        } finally { headerDeadline.clear(); deps.onIterationEnd?.(); }
      } };
    } catch (error) {
      if (isTranslatorBudgetExceededError(error)) throw error;
      if (error instanceof SendBudgetExhaustedError) throw new LoopError(429, error.message,
        { type: "error", status: 429, errorType: "rate_limit_error", code: error.code, message: error.message, retryable: false });
      if (signal.aborted) throw new LoopError(499, "client closed request during image-bridge");
      if (headerDeadline.didExpire()) throw headerTimeout();
      const refusal = unwrapUpstreamRetryEvidenceError(error);
      if (refusal instanceof HostedAdvisorSpendRefusal) throw new LoopError(400, refusal.message, refusal.event());
      if (isLocalOAuthPoolRefusal(refusal)) throw refusal;
      if (error instanceof LoopError || error instanceof RequestPacingQueueOverloadError) throw error;
      throw new LoopError(502, `Provider unreachable: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      headerDeadline.clear();
      deps.onIterationEnd?.();
    }
  };

  const prepareIterationDrained = async (forceFinal: boolean): Promise<IterationResponse> => {
    const it = prepareIterationEvents(forceFinal);
    let r = await it.next();
    while (!r.done) r = await it.next();
    return r.value;
  };

  // Consume and validate one successful response body. Only invisible heartbeat events escape while
  // semantic output remains buffered for safe scanning.
  const consumeIterationEvents = async function* (prepared: IterationResponse): AsyncGenerator<AdapterEvent, IterationSplit> {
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
              onErrorUsage: takeUsage,
            });
          } catch (error) {
            if (!(error instanceof WebSearchAdapterEventError)) throw error;
            if (!error.replaySafe) yield { type: "heartbeat", replayUnsafe: true };
            yield isReplayRefusalCode(error.event.code)
              ? { ...error.event, ...replayRefusalEvent(error.event.code, error.event.retryable === false || hasExplicitClientReplayVeto(current.response)) }
              : isAutomaticReplayBlocked(current.response)
              ? { ...error.event, message: "Provider stream error: upstream diagnostic withheld for a non-replayable failure", retryable: false }
              : error.event;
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

    const terminalIndexes = events.flatMap((event, index) =>
      event.type === "done" || event.type === "incomplete" || event.type === "error" ? [index] : []);
    if (terminalIndexes.length !== 1 || terminalIndexes[0] !== events.length - 1) {
      throw new LoopError(502, `Image-bridge adapter stream protocol error: expected one final terminal event, received ${terminalIndexes.length}`);
    }
    const terminal = events[terminalIndexes[0]!];
    if (terminal.type === "error") {
      if (terminal.code === "translation_buffer_limit") {
        throw new TranslatorBudgetExceededError("retained_collectors", TRANSLATOR_MAX_TURN_BYTES);
      }
      throw new LoopError(terminal.status ?? 502, terminal.message, terminal);
    }
    deps.thinkingRecovery?.observeIteration(events);
    return scanEventsForImageCall(events, mediaToolNames);
  };

  // Eagerly acquire only the FIRST iteration's final headers so connect/header/HTTP failures remain
  // non-2xx JSON. Skip for runTurn adapters: their "headers" are synthetic, and awaiting
  // queue.collect() before returning SSE starves clients of headers/heartbeats on slow first turns.
  const skipEagerDrain = !!adapter.runTurn;
  if (skipEagerDrain) deps.onProducerStart?.();
  let firstPrepared: IterationResponse | undefined;
  if (!skipEagerDrain) {
    try {
      firstPrepared = await prepareIterationDrained(maxRounds <= 0);
    } catch (e) {
      if (abortSignal) abortSignal.removeEventListener("abort", linkAbort);
      const localRefusal = localOAuthPoolRefusalResponse(e, {
        comboAttempt: deps.incomingMeta.comboAttempt,
        logCtx: deps.proxyErrorContext as { errorCode?: string } | undefined,
      });
      if (localRefusal) return localRefusal;
      if (e instanceof LoopError) {
        const failure = loopFailure(e);
        const event = e.event ?? (failure.nonReplayable ? sidecarLoopTerminalEvent(failure) : undefined);
        const failed = markSidecarContextOverflow(jsonError(e.status, e.message, event), failure);
        if (failure.verifiedPlanRefusal) markVerifiedModelNotInPlanResponse(failed);
        return failed;
      }
      if (e instanceof SendBudgetExhaustedError) return jsonError(429, e.message,
        { type: "error", status: 429, errorType: "rate_limit_error", code: e.code, message: e.message, retryable: false });
      throw e;
    }
  }

  const toolNsMap = new Map<string, { namespace: string; name: string; freeform?: true }>();
  const freeform = new Set<string>();
  const toolSearch = new Set<string>();
  const requestedTools = parsed.context.tools ?? [];
  const toolAllowed = toolChoiceToolPredicate(parsed.options.toolChoice, requestedTools);
  for (const t of requestedTools) {
    if (!toolAllowed(t)) continue;
    if (t.namespace) {
      toolNsMap.set(namespacedToolName(t.namespace, t.name), {
        namespace: t.namespace,
        name: t.name,
        ...(t.freeform ? { freeform: true } : {}),
      });
    }
    if (t.freeform) freeform.add(t.name);
    if (t.toolSearch) toolSearch.add(t.name);
  }

  const sealedTurnError = () => new LoopError(429, REPLAY_REFUSAL_MESSAGE,
    replayRefusalEvent(UPSTREAM_RESET_REPLAY_REFUSED_CODE, true),
    { upstreamCode: UPSTREAM_RESET_REPLAY_REFUSED_CODE, nonReplayable: true });

  // Drive the remaining iterations live. Image generation runs interleaved with the real sidecar
  // timing; the final answer's passthrough events come last.
  async function* produce(): AsyncGenerator<AdapterEvent> {
    let prepared = firstPrepared;
    try {
      for (let i = 0; i < HARD_CAP + browserReasks; i++) {
        const forceFinal = i - browserReasks >= maxRounds;
        try {
          // First loop turn reuses the eager HEADERS when present. runTurn (and later iterations)
          // acquire headers inside the live SSE stream so clients already have the response open.
          if (!prepared || i > 0) {
            // A sealed turn sends no further iteration, continuation or retry (#7148).
            if (i > 0 && turnReplayRefusal(turnReplay) !== undefined) throw sealedTurnError();
            yield { type: "heartbeat" };
            prepared = yield* prepareIterationEvents(forceFinal);
          }
          // Raw-byte progress heartbeats reach the bridge; semantic events remain buffered.
          const split = yield* consumeIterationEvents(prepared);
          const replayBlocked = isAutomaticReplayBlocked(prepared.response);
          prepared = undefined;

          // Loop (fulfill + re-ask) ONLY when the model's actionable output is purely image_gen. A
          // real tool call means this turn is terminal for Codex — finalize so those calls reach
          // Codex. forceFinal also finalizes.
          // A refused iteration also finalizes: fulfilling its media call would re-ask the model
          // with the refused context (#7148).
          const shouldLoop = split.calls.length > 0 && !split.hasRealToolCall && !split.hasIncompleteToolCall && !forceFinal
            && !split.passthrough.some(event => event.type === "incomplete" || event.type === "error"
              || (event.type === "done" && isTruncatedStopReason(event.stopReason)));
          const terminal = split.passthrough.findLast(e => e.type === "done" || e.type === "incomplete");
          if (terminal?.type === "done" || terminal?.type === "incomplete") takeUsage(terminal.usage);
          if (!shouldLoop) {
            browserTurn?.beginIteration();
            const delivered = browserTurn ? [...browserTurn.deliver(split.passthrough, translatorBudget)] : split.passthrough;
            // The marker alone is commentary, so the user still has no answer. Ask for it once.
            if (browserTurn?.owesAnswer(terminal) && !signal.aborted && split.calls.length === 0
              && !split.hasRealToolCall && !split.hasIncompleteToolCall) {
              yield* replay(delivered.filter(event => event.type !== "done"));
              const request = replayBlocked ? undefined
                : browserTurn.askForAnswer({ ...parsed, context: { ...parsed.context, messages } }, split.passthrough);
              if (!request) throw new LoopError(502, browserAnswerMissingEvent().message,
                { ...browserAnswerMissingEvent(), ...(replayBlocked ? { retryable: false } : {}) });
              messages.push(...request);
              browserReasks++;
              continue;
            }
            ledgerUsage = hiddenUsage;
            if (terminal?.type === "done" || terminal?.type === "incomplete") {
              const usage = addUsage(rotatedUsage, ledgerUsage, rotatedLegs > 0 && hiddenLegs > 0);
              delivered[delivered.lastIndexOf(terminal)] = { ...terminal, usage };
            }
            yield* replay(delivered);
            return;
          }

          // A sealed turn can never send the next iteration, so a media result could not reach the
          // model. End the turn here, before paying for image or video generation.
          if (turnReplayRefusal(turnReplay) !== undefined) throw sealedTurnError();

          for (const event of split.passthrough) {
            if (event.type === "text_delta" && event.anthropicThinkingSignature) yield event;
          }

          // Fulfill each image/video call, then inject ONE assistant turn (thinking once + all tool
          // calls) so Anthropic extended-thinking continuations stay valid across parallel calls.
          const iterationThinking = extractIterationThinking(split.passthrough);
          const fulfilled: Array<{ call: ImageCall; result: Awaited<ReturnType<typeof fulfillImageCall>>; args: Record<string, unknown> }> = [];
          for (const call of split.calls) {
            const isVideoCall = videoPlan?.toolNames.has(call.name) === true;
            if (isVideoCall) {
              yield { type: "heartbeat" };
              if (paidVideoCalls >= MAX_VIDEO_CALLS_PER_TURN) {
                const vResult = {
                  ok: false, model: videoPlan!.model, prompt: "", files: [], count: 0,
                  error: `video call budget exhausted (max ${MAX_VIDEO_CALLS_PER_TURN} per turn)`,
                };
                let pArgs: Record<string, unknown> = {};
                try { const raw: unknown = JSON.parse(call.args || "{}"); if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) pArgs = raw as Record<string, unknown>; } catch { /* malformed args */ }
                fulfilled.push({ call, result: vResult, args: pArgs });
                continue;
              }
              const vArgs = parseVideoCallArgs(call.args, videoPlan!.model);
              const videoAuth = videoPlan!.auth;
              let vResult;
              if (!vArgs.ok) {
                vResult = { ok: false, model: videoPlan!.model, prompt: "", files: [], count: 0, error: vArgs.error };
              } else if (!videoAuth) {
                // An unusable images.videoProvider answers the call; it never reaches any upstream.
                vResult = { ok: false, model: videoPlan!.model, prompt: vArgs.prompt, files: [], count: 0, error: videoPlan!.unavailable };
              } else {
                const videoTimeout = videoTimeoutMs ?? 300_000;
                const deadlineSignal = AbortSignal.timeout(videoTimeout);
                try {
                  const videoDeadline = Date.now() + videoTimeout;
                  // Bind submit to the shared deadline so submit + poll fit one budget.
                  const linkedDeadline = signal
                    ? AbortSignal.any([signal, deadlineSignal])
                    : deadlineSignal;
                  const allowArtifacts = videoAuth.providerName === "xai" && videoAuth.baseUrl === (getProviderRegistryEntry("xai")?.baseUrl ?? "https://api.x.ai/v1").replace(/\/+$/, "");
                  const resolveInput = (value: string) => resolveVideoImageInput(value, Date.now(), allowArtifacts);
                  const image = vArgs.image === undefined ? undefined : resolveInput(vArgs.image);
                  const lastFrame = vArgs.lastFrame === undefined ? undefined : resolveInput(vArgs.lastFrame);
                  const keyframes = vArgs.keyframes?.map(frame => ({ ...frame, image: resolveInput(frame.image) }));
                  const referenceImages = vArgs.referenceImages?.map(resolveInput);
                  const wire = videoWireFor(videoAuth);
                  paidVideoCalls += 1;
                  // Media sidecars are separate requests: their refusals never seal this turn.
                  const { requestId } = await runOutsideTurnReplay(() => wire.submit(
                    {
                      prompt: vArgs.prompt, model: videoPlan!.model,
                      ...(image !== undefined ? { image } : {}),
                      ...(lastFrame !== undefined ? { lastFrame } : {}),
                      ...(keyframes !== undefined ? { keyframes } : {}),
                      ...(referenceImages !== undefined ? { referenceImages } : {}),
                      ...(vArgs.duration != null ? { duration: vArgs.duration } : {}),
                      ...(vArgs.resolution != null ? { resolution: vArgs.resolution } : {}),
                      ...(vArgs.aspectRatio != null ? { aspectRatio: vArgs.aspectRatio } : {}),
                    },
                    videoAuth, linkedDeadline,
                  ));
                  const remainingMs = videoDeadline - Date.now();
                  if (remainingMs <= 0) {
                    vResult = { ok: false, model: videoPlan!.model, prompt: vArgs.prompt, files: [], count: 0, error: `video generation timed out after ${Math.floor(videoTimeout / 1000)}s` };
                  } else {
                  const pollGen = pollVideoWithHeartbeats(requestId, videoAuth, linkedDeadline, remainingMs, undefined, wire.poll, wire.requireUrl);
                  let pollResult: { ok: true; videoUrl?: string } | { ok: false; error: string };
                  try {
                    for (;;) {
                      const { value, done } = await pollGen.next();
                      if (done) { pollResult = value; break; }
                      yield { type: "heartbeat" };
                    }
                  } finally {
                    await pollGen.return({ ok: false, error: "cancelled" }).catch(() => {});
                  }
                  if (signal.aborted) throw new LoopError(499, "client closed request during video-bridge");
                  if (pollResult.ok) {
                    const dlPath = await wire.download(requestId, pollResult.videoUrl, videoAuth, vBudget, signal);
                    vResult = buildVideoResult(dlPath, vArgs.prompt, videoPlan!.model);
                  } else {
                    vResult = { ok: false, model: videoPlan!.model, prompt: vArgs.prompt, files: [], count: 0, error: pollResult.error };
                  }
                  }
                } catch (e) {
                  if (deadlineSignal.aborted && !signal.aborted) {
                    vResult = { ok: false, model: videoPlan!.model, prompt: vArgs.prompt ?? "", files: [], count: 0, error: `video generation timed out after ${Math.floor(videoTimeout / 1000)}s` };
                  } else if (signal.aborted) {
                    throw new LoopError(499, "client closed request during video-bridge");
                  } else {
                    const error = e instanceof Error ? e.message : String(e);
                    vResult = { ok: false, model: videoPlan!.model, prompt: vArgs.prompt ?? "", files: [], count: 0, error };
                  }
                }
              }
              if (signal.aborted) throw new LoopError(499, "client closed request during video-bridge");
              let vParsedArgs: Record<string, unknown> = {};
              try { const raw: unknown = JSON.parse(call.args || "{}"); if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) vParsedArgs = raw as Record<string, unknown>; } catch { /* malformed args */ }
              fulfilled.push({ call, result: vResult, args: vParsedArgs });
            } else {
              yield { type: "heartbeat" };
              if (!plan) {
                fulfilled.push({ call, result: { ok: false, model: "", prompt: "", files: [], count: 0, error: "image bridge not configured" }, args: {} });
                continue;
              }
              let result: Awaited<ReturnType<typeof fulfillImageCall>>;
              if (paidImageCalls >= MAX_IMAGE_CALLS_PER_TURN) {
                result = {
                  ok: false,
                  model: plan.model,
                  prompt: "",
                  files: [],
                  count: 0,
                  error: `image call budget exhausted (max ${MAX_IMAGE_CALLS_PER_TURN} per turn)`,
                };
              } else {
                paidImageCalls += 1;
                result = await runOutsideTurnReplay(() => fulfillImageCall(
                  { id: call.id, name: call.name, arguments: call.args },
                  plan, budget, signal,
                ));
              }
              if (signal.aborted) throw new LoopError(499, "client closed request during image-bridge");
              let parsedArgs: Record<string, unknown> = {};
              try {
                const raw: unknown = JSON.parse(call.args || "{}");
                if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
                  parsedArgs = raw as Record<string, unknown>;
                }
              } catch { /* malformed args */ }
              fulfilled.push({ call, result, args: parsedArgs });
            }
          }
          // Prune artifacts once after the entire batch so a tight keepCount
          // cannot delete a video from an earlier call in this same iteration.
          pruneArtifacts(videoPlan?.artifactsKeepCount ?? plan?.artifactsKeepCount);
          // Drop results whose artifact files were pruned — never hand the model a dead path.
          for (const f of fulfilled) {
            if (!f.result.ok || !f.result.files || f.result.files.length === 0) continue;
            const survivors = f.result.files.filter(p => existsSync(p));
            if (survivors.length === f.result.files.length) continue; // nothing pruned
            if (survivors.length === 0) {
              f.result = {
                ok: false, model: f.result.model, prompt: f.result.prompt ?? "",
                files: [], count: 0,
                error: "artifact was pruned before delivery (increase artifactsKeepCount)",
              } as typeof f.result;
            } else {
              // Some files survived — refresh from survivors
              f.result = { ...f.result, files: survivors, count: survivors.length };
              const primary = survivors[0]!;
              (f.result as { path?: string }).path = primary;
              if ("markdown" in f.result && f.result.markdown) {
                // Image markdown references the primary path; video uses pathToFileURL
                if (f.result.markdown.startsWith("![")) {
                  (f.result as { markdown: string }).markdown = `![image](${pathToFileURL(primary).href})`;
                } else {
                  (f.result as { markdown: string }).markdown = `[video](${pathToFileURL(primary).href})`;
                }
              }
            }
          }
          const now = Date.now();
          messages.push({
            role: "assistant",
            content: [
              ...iterationThinking,
              ...fulfilled.map(({ call, args }) => ({
                type: "toolCall" as const,
                id: call.id,
                name: call.name,
                arguments: args,
                // Clone per call: parallel media calls each keep their own signature.
                ...(cloneProviderOpaqueToolCallMetadata(call.providerMetadata)
                  ? { providerMetadata: cloneProviderOpaqueToolCallMetadata(call.providerMetadata) }
                  : {}),
              })),
            ],
            timestamp: now,
          });
          for (const { call, result } of fulfilled) {
            messages.push({
              role: "toolResult",
              toolCallId: call.id,
              toolName: call.name,
              content: JSON.stringify(result),
              isError: !result.ok,
              timestamp: now,
            });
          }
        } catch (e) {
          takeUsage(e instanceof LoopError ? e.event?.usage : undefined);
          ledgerUsage = hiddenUsage;
          const usage = addUsage(rotatedUsage, hiddenUsage, rotatedLegs > 0 && hiddenLegs > 0);
          const localEvent = localOAuthPoolRefusalEvent(e, {
            comboAttempt: deps.incomingMeta.comboAttempt,
            logCtx: deps.proxyErrorContext as { errorCode?: string } | undefined,
          });
          if (localEvent) {
            yield { ...localEvent, ...(usage ? { usage } : {}) };
          } else if (isTranslatorBudgetExceededError(e)) {
            yield {
              type: "error",
              status: 502,
              errorType: "upstream_error",
              code: e.code,
              message: "upstream translation buffer exceeded the safe limit",
              ...(usage ? { usage } : {}),
            };
          } else {
            // A later iteration's overflow ends the turn as the main path's terminal
            // context_length_exceeded, so Codex compacts instead of resending (#7316).
            const terminal = e instanceof LoopError ? sidecarLoopTerminalEvent(loopFailure(e)) : undefined;
            yield {
              type: "error",
              ...(terminal ?? {
                message: e instanceof LoopError ? e.message : (e instanceof Error ? e.message : String(e)),
                ...(e instanceof LoopError ? { status: e.status, ...(e.event ?? {}) } : {}),
              }),
              ...(usage ? { usage } : {}),
            };
          }
          return;
        }
      }
    } finally {
      if (skipEagerDrain && activeProducers === 0) deps.onProducerEnd?.();
      if (abortSignal) abortSignal.removeEventListener("abort", linkAbort);
    }
  }

  const sse = bridgeToResponsesSSE(
    guardEmptyToolCatalogStream(produce(), deps.clientToolCatalogRestriction, translatorBudget), parsed._responseModelId ?? parsed.modelId, toolNsMap, freeform, toolSearch, () => {
      internalAbort.abort("client closed responses stream");
    }, 2_000,
    {
      translatorBudget, proxyErrorContext: deps.proxyErrorContext,
      replayCacheScope: parsed._reasoningReplayScope,
      ...(deps.clientToolCatalogRestriction ? { ...deps.clientToolCatalogRestriction, enforceDeclaredToolNames: false } : {}),
      ...(deps.forceEmptyResponseId ? { responseId: "" } : {}),
      ...(deps.terminalRefusalAsFailed ? { terminalRefusalAsFailed: true } : {}),
      ...(deps.escapeMemoryCitationTags === false ? { escapeMemoryCitationTags: false } : {}),
      hideThinkingSummary: parsed.options.hideThinkingSummary,
      chatRawReasoningVisible: deps.chatRawReasoningVisible,
      hideRawReasoning: parsed.options.hideRawReasoning,
      rawReasoningAsSummary: parsed.options.rawReasoningAsSummary,
      stallTimeoutSec: deps.stallTimeoutSec,
      ...(deps.onFirstOutput ? { onFirstOutput: deps.onFirstOutput } : {}),
      ...(deps.onUsage ? {
        // Terminal done/incomplete already includes hiddenUsage (merged above). Do not
        // add it again here or request logs double-count multi-iteration image turns.
        onUsage: (usage: OcxUsage | undefined) => deps.onUsage?.(rotatedLegs > 0 ? ledgerUsage : usage),
      } : {}),
      ...(deps.onCompletedResponse ? { onCompletedResponse: deps.onCompletedResponse } : {}),
    },
  );
  return new Response(sse, { headers: SSE_HEADERS });
}
