import { currentTurnReplayState, turnReplayRefusal } from "./turn-replay-gate";
import type { AnthropicImageRecovery } from "../server/responses/image-context-recovery";
import type { createAnthropicThinkingRecovery } from "../server/responses/anthropic-thinking-recovery";
import type { AdapterRequest, IncomingMeta, ProviderAdapter } from "../adapters/base";
import type { AdapterEvent, OcxParsedRequest, OcxUsage, RateLimitRetryPolicy, OcxProviderContinuationState } from "../types";
import type { AttemptRecoveryKind } from "../usage/log";
import type { ClientToolCatalogRestriction } from "./empty-tool-catalog";
import { withIncompleteCharges, sumProviderCosts } from "../usage/provider-cost";
import { mergeUsage } from "../server/responses/empty-completion-guard";
import { HostedBrowserTurn } from "../server/responses/terminal-guard";
import { LoopError } from "../server/responses/sidecar-loop-error";
import { REPLAY_REFUSAL_MESSAGE, UPSTREAM_RESET_REPLAY_REFUSED_CODE, replayRefusalEvent } from "./upstream-retry";
import type { createAdvisorCallResolver } from "../server/responses/advisor-slot";
import { sumCreditReadings } from "../usage/credit-billing";
import type { ProviderRequestSlot } from "../providers/request-pacing";

export interface SidecarDeps {
  parsed: OcxParsedRequest;
  chatRawReasoningVisible?: boolean;
  browserCompletionGuard?: boolean;
  clientToolCatalogRestriction?: ClientToolCatalogRestriction;
  adapter: ProviderAdapter;
  incomingMeta: IncomingMeta;
  forceEmptyResponseId?: boolean;
  terminalRefusalAsFailed?: boolean;
  escapeMemoryCitationTags?: boolean;
  abortSignal?: AbortSignal;
  connectTimeoutMs?: number;
  stallTimeoutSec?: number;
  onFirstOutput?: () => void;
  onUsage?: (usage: OcxUsage | undefined) => void;
  proxyErrorContext?: object;
  configureModelSendAllowance?: (baseSends: number) => void;
  onRotatedUsage?: (usage: OcxUsage | undefined) => boolean;
  onRequestBuilt?: (request: AdapterRequest) => void;
  thinkingRecovery?: ReturnType<typeof createAnthropicThinkingRecovery>;
  imageRecovery?: AnthropicImageRecovery;
  fetchForRequest?: (request: AdapterRequest, parsed: OcxParsedRequest, adapter: ProviderAdapter,
    recovery: AttemptRecoveryKind | undefined, onPhysicalDispatch: () => void) =>
      typeof globalThis.fetch & { reportsPhysicalDispatch?: true };
  onAttemptSend?: (recovery?: AttemptRecoveryKind) => void;
  on429?: (
    retryAfterHeader: string | null,
    responseHeaders?: Headers,
    retryParsed?: OcxParsedRequest,
    originalResponse?: Response,
    hiddenUsage?: OcxUsage,
  ) =>
    | { adapter: ProviderAdapter; recoveryKind: AttemptRecoveryKind }
    | null
    | Promise<{ adapter: ProviderAdapter; recoveryKind: AttemptRecoveryKind } | null>;
  onIterationEnd?: () => void;
  retryOn429Policy?: Required<RateLimitRetryPolicy> | null;
  onCompletedResponse?: (response: Record<string, unknown>, providerState?: OcxProviderContinuationState) => void;
}

export interface IterationResponse {
  response: Response;
  responseAdapter: ProviderAdapter;
  parsed: OcxParsedRequest;
  retryThinking?: () => Promise<IterationResponse>;
  collectedEvents?: AdapterEvent[];
  resolveAdvisorCall?: ReturnType<typeof createAdvisorCallResolver>;
}

export function assertReplayAllowed(turn: ModelTurn): void {
  if (turnReplayRefusal(turn.replay) !== undefined) {
    throw new LoopError(429, REPLAY_REFUSAL_MESSAGE, replayRefusalEvent(UPSTREAM_RESET_REPLAY_REFUSED_CODE, true),
      { upstreamCode: UPSTREAM_RESET_REPLAY_REFUSED_CODE, nonReplayable: true });
  }
}

function countersOnly(usage: OcxUsage | undefined): OcxUsage | undefined {
  if (!usage) return undefined;
  const { contextTotalTokens: _context, rawUsage: _raw, ...counters } = usage;
  return counters;
}

export function withTerminalUsageMetadata(cumulative: OcxUsage, terminal: OcxUsage | undefined): OcxUsage {
  const { contextTotalTokens: _context, rawUsage: _raw, ...counters } = cumulative;
  return {
    ...counters,
    ...(terminal?.contextTotalTokens !== undefined ? { contextTotalTokens: terminal.contextTotalTokens } : {}),
    ...(terminal?.rawUsage !== undefined ? { rawUsage: terminal.rawUsage } : {}),
  };
}

function addMediaUsage(a: OcxUsage | undefined, b: OcxUsage | undefined, bothDispatched: boolean): OcxUsage | undefined {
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
}

function createUsageLedger(deps: SidecarDeps, search: boolean) {
  let hidden: OcxUsage | undefined;
  let hiddenLegs = 0;
  let pending = 0;
  let rotated: OcxUsage | undefined;
  let rotatedLegs = 0;
  let ledgerUsage: OcxUsage | undefined;

  function preview(usage?: OcxUsage) {
    const previous = search ? countersOnly(hidden) : hidden;
    if (!pending) return previous;
    const reading = pending > 1 ? withIncompleteCharges(usage) : usage;
    return (search ? mergeUsage : addMediaUsage)(previous, reading, hiddenLegs > 0);
  }
  function take(usage?: OcxUsage) {
    if (!pending) return;
    hidden = preview(usage);
    hiddenLegs += pending;
    pending = 0;
  }
  function rotate() {
    take();
    if (hiddenLegs > 0 && deps.onRotatedUsage?.(hidden)) {
      if (!search) {
        rotated = addMediaUsage(rotated, hidden, rotatedLegs > 0);
        rotatedLegs += hiddenLegs;
      }
      hidden = undefined;
      hiddenLegs = 0;
    }
  }
  function mediaTotal() {
    ledgerUsage = hidden;
    return addMediaUsage(rotated, hidden, rotatedLegs > 0 && hiddenLegs > 0);
  }
  function report(usage: OcxUsage | undefined) {
    if (!search) deps.onUsage?.(rotatedLegs > 0 ? ledgerUsage : usage);
    else if (pending > 0) deps.onUsage?.(preview(usage));
    else deps.onUsage?.(hidden ? withTerminalUsageMetadata(hidden, usage) : usage);
  }
  return { preview, take, rotate, mediaTotal, report,
    get hidden() { return hidden; },
    dispatch() { pending++; },
  };
}

interface TransportPolicy {
  kind: "web-search" | "image-bridge";
  fetchImpl: typeof globalThis.fetch;
  connectTimeoutMs: number;
  stallTimeoutMs: number;
  retryHeartbeatMs: number;
  headers?: Headers;
  waitForRequestSlot?: (signal?: AbortSignal) => Promise<ProviderRequestSlot | void>;
  onPhysicalSend?: IncomingMeta["onPhysicalSend"];
  advisorResolver?: (parsed: OcxParsedRequest) => ReturnType<typeof createAdvisorCallResolver>;
}

export type ModelTurn = ReturnType<typeof createModelTurn>;

export function createModelTurn(deps: SidecarDeps, policy: TransportPolicy) {
  const { abortSignal, parsed } = deps;
  const internalAbort = new AbortController();
  const linkAbort = (): void => internalAbort.abort(abortSignal?.reason);
  if (abortSignal) {
    if (abortSignal.aborted) linkAbort();
    else abortSignal.addEventListener("abort", linkAbort, { once: true });
  }
  const signal = internalAbort.signal;
  return {
    ...policy, deps, internalAbort, signal, adapter: deps.adapter,
    browser: new HostedBrowserTurn(parsed, deps.adapter.name, deps.browserCompletionGuard),
    replay: currentTurnReplayState(), messages: [...parsed.context.messages],
    search: policy.kind === "web-search",
    usage: createUsageLedger(deps, policy.kind === "web-search"),
    outputStarted: false, rateLimitRetries: 0, activeProducers: 0,
    errorUsage: undefined as OcxUsage | undefined,
    detach() { abortSignal?.removeEventListener("abort", linkAbort); },
    closed() { return new LoopError(499, `client closed request during ${policy.kind}`); },
  };
}
