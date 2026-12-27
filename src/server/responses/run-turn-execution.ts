import { expandInferenceSearchSendBudget } from "../inference/context";
import { formatClientRetryAfter } from "../../lib/client-retry-after";
import { mapSpendLedgerStorageError } from "./spend-storage-error";
import { responsesTimeoutProvider, type ResponsesRequestContext, type ResponsesAdmissionState } from "./core-options";
import type { PreparedResponsesRequest } from "./request-prepare";
import type { ResponsesTransport } from "./request-transport";
import type { ResponsesSidecarAuth } from "./request-sidecar-auth";
import type { ResponsesEffects } from "./response-effects";
import type { ResponsesSendBudget } from "./request-send-budget";
import type { ResponsesCompletionPolicy } from "./completion-policy";
import { linkAbortSignal, runTurnAdapterSseResponses } from "./core-lifetime";
import { createAdapterEventQueue, preflightAdapterEvents, classifyZeroOutputTokenLimit, isContentEvent, DEFAULT_MAX_REASONING_HOLD_MS, type AdapterEventPreflight } from "../../adapters/run-turn-queue";
import {
  bindRouteReasoningReplayScope,
  adapterNeedsForcedContinuation,
  adapterNeedsToolCallContinuation,
  adapterResponseReachedServingTerminal,
} from "./core-replay";
import { noteAttemptRecoveryWithheld, sealRequestAttemptIdentity, recordAttemptCredentialSource, recordAdapterReasoningMetadata } from "../request-log";
import type { AdapterReasoningLog } from "../../adapters/base";
import { sealCredentialRefusal } from "../credential-recovery-attempt";
import { credentialRecoveryStatus } from "../request-log-attempt-recovery";
import { releaseProviderRequestSlot, waitForProviderRequestSlot, RequestPacingQueueOverloadError, type ProviderRequestSlot } from "../../providers/request-pacing";
import type { AdapterEventQueue } from "../../adapters/run-turn-queue";
import type { AttemptRecoveryKind } from "../../usage/log";
import { providerFetch } from "./fetch-helpers";
import { assignNativeLogConversationId, normalizeLogConversationId } from "../request-log-conversation";
import { normalizeDeclaredToolName, type AdapterEvent, type OcxProviderContinuationState } from "../../types";
import { adapterFailureFromMessage, SEND_BUDGET_EXHAUSTED_CODE, SPEND_LEDGER_STORAGE_UNAVAILABLE_CODE, type OcxErrorPayload } from "../../lib/errors";
import { SendBudgetExhaustedError, markLocalRefusalNonReplayable, markResponseNonReplayable } from "../../lib/upstream-retry";
import { markRewrittenUpstreamError } from "../../adapters/upstream-http-error";
import { hasKeyPoolFailover, rotateProviderTransportOn401, rotateProviderTransportOn429 } from "../../providers/key-failover";
import {
  hasEligibleGenericOAuthFailoverTarget,
  isGenericOAuthFailoverEnabled,
  rotateGenericOAuthAccountOn429,
  failoverAccountSnapshot,
} from "../../oauth/generic-account-failover";
import { isRetryableOAuthRefreshRefusal, OAuthAccountPausedError, OAuthTokenRefreshStaleError, publicOAuthAuthenticationErrorMessage, type OAuthAccessSnapshot } from "../../oauth/index";
import { tryAlternateAfterTerminalRefresh } from "../../oauth/kiro-terminal-failover";
import { resolveWireProtocolOverride } from "../adapter-resolve";
import { formatErrorResponse, bridgeToResponsesSSE, buildResponseJSON } from "../../bridge";
import { redactSecretString } from "../../lib/redact";
import { adapterFailureFromEvent } from "../../bridge/internal";
import { resolveClientRetryAfter } from "../../lib/retry-after";
import { DEFAULT_STALL_TIMEOUT_SEC, providerStallTimeoutSec, resolveStallTimeoutSec } from "../../stall-timeout";
import { jsonUtf8Bytes } from "../../lib/json-byte-size";
import { isTranslatorBudgetExceededError } from "../../lib/translator-budget";
import {
  guardEmptyCompletionEventStream,
  observeEmptyCompletion,
  emptyCompletionNotice,
} from "./empty-completion-guard";
import { rememberResponseState } from "../../responses/state";
import { trackStreamLifetime } from "../lifecycle";
import { awaitThoughtSignatureDurability } from "../../responses/thought-signature-replay";
import { undeclaredToolCallMessage } from "../responses-undeclared-tool-guard";
import { currentTurnToolBridgeMaps, emptyToolCatalogRefusal, guardEmptyToolCatalogEvents, guardEmptyToolCatalogStream } from "../../lib/empty-tool-catalog";
// LOCAL PATCH (runturn-websearch)
import { planWebSearch } from "../../web-search";
import { runTurnWebSearchInitialParsed, runTurnWebSearchIterationLimit, runTurnWebSearchLoop } from "../../web-search/run-turn-loop";
import { stripReplayedSearchPairs } from "../../web-search/sidecar-search-replay";
import { WEB_SEARCH_TOOL_NAME } from "../../web-search/synthetic-tool";
import { orderDevinMessagesOutput } from "../../claude/devin-output-order";
import { unboundPoolSpendRefusalMessage } from "../workflow-refusal";
import { claudeUsagePreflight } from "../../adapters/claude-cli/usage-admission";
import { CodexToolDelivery } from "./codex-tool-delivery";
import { CODEX_APP_SERVER_START_HOLD_MS, codexAppServerStartRefusal } from "./codex-app-server-refusal";
import { claudeCliPolicyRefusal } from "../../adapters/claude-cli/delegation";
import { markProxyError } from "../../lib/client-error-body";
import { responsesHasInstructionImage } from "../../adapters/claude-cli/instruction-images";
import { prepareClaudeStructuredOutput } from "../../adapters/claude-cli/structured-output";
import { recordSessionInspectorPayload } from "../../session-inspector/request-log-hook";

// LOCAL PATCH (runturn-websearch): top-level fields route binding or the
// adapter itself may write during a turn. Iteration-local `turnParsed` objects
// are shallow copies of `parsed`, so these are mirrored both directions around
// each runTurn dispatch — clones would otherwise keep stale route state and
// adapter-written values (e.g. Cursor's conversation id) would be lost.
const RUNTURN_WS_ROUTE_STATE_KEYS = [
  "_cursorIdentityScope",
  "_cursorConversationId",
  "_cursorClientThreadId",
  "_kiroAuthContext",
  "_zedAuthContext",
  "_providerContinuation",
  "_providerContinuationOwner",
  "_providerContinuationCandidate",
  "_stripReasoningEncryptedContent",
  "_stripNativeCompactionEncryptedContent",
  "_nativeReasoningRetention",
  "_nativeReasoningRetainedAcrossRoute",
  "_dropForeignReasoningItemIds",
  "_reasoningReplayScope",
] as const;

/** One responsibility of the Responses request pipeline; state owners are explicit. */
export async function executeResponsesRunTurn(
  requestContext: Pick<ResponsesRequestContext, "req" | "options" | "logCtx" | "config">,
  admissionState: ResponsesAdmissionState,
  requestState: Pick<
    PreparedResponsesRequest,
    | "parsed"
    | "route"
    | "subagentFallbackSelected"
    | "selectedForwardHeaders"
    | "translatorBudget"
    | "inboundWire"
    | "toolBridgeMaps"
    | "clientToolCatalogRestriction"
    | "rememberKiroDeliveredFinalAnswer"
    | "responseStateOptions"
  >,
  transportState: Pick<
    ResponsesTransport,
    | "selectionIsCurrent"
    | "adapterBindings"
    | "runTurnAdapter"
    | "refreshRunTurnAdapter"
    | "replayOAuthCredentialSnapshot"
    | "genericFailoverAccountId"
    | "genericFailovers"
    | "genericFailoverLimit"
    | "applyFailoverSnapshot"
    | "refreshResolvedOAuthSelection"
    | "isOAuth401ReplayProvider"
    | "sentOAuthSnapshot"
    | "resolveSelectionAdapter"
    | "adapter"
    | "noteRoutedAttemptSend"
    | "commitRunTurnAttemptSend"
    | "bindKeyUsageFromBridge"
  >,
  sidecarState: Pick<ResponsesSidecarAuth, "routedCompaction" | "openAiSidecar">,
  responseEffects: Pick<
    ResponsesEffects,
    | "cancelResponseCompletion"
    | "commitReasoningReplayServingRoute"
    | "continuationStateForResponse"
    | "notifyResponseComplete"
  >,
  sendBudgetState: Pick<
    ResponsesSendBudget,
    | "adapterDispatchBudget"
    | "noteAdapterPhysicalSend"
    | "noteAdapterRecoveryWithheld"
    | "reserveCredentialHop"
    | "pendingHopPermit"
    | "dispatchSidecarSend"
  >,
  completionPolicy: Pick<ResponsesCompletionPolicy, "emptyCompletionGuardEnabled">,
): Promise<Response> {
  const { req, options, logCtx, config } = requestContext;
  const {
    selectionIsCurrent,
    adapterBindings,
    refreshRunTurnAdapter,
    applyFailoverSnapshot,
    refreshResolvedOAuthSelection,
    resolveSelectionAdapter,
  } = transportState;
  const {
    parsed,
    route,
    translatorBudget,
    inboundWire,
    toolBridgeMaps,
    rememberKiroDeliveredFinalAnswer,
    responseStateOptions,
  } = requestState;
  recordSessionInspectorPayload(logCtx, {
    replayedResponseId: parsed._previousResponseInputExpanded ? parsed.previousResponseId : undefined,
    body: parsed._rawBody,
    headers: requestState.selectedForwardHeaders,
    provider: route.providerName,
    model: parsed.modelId,
    // Bridges can already have converted Chat or Messages to Responses at this point.
    wireFormatHint: inboundWire === "responses" ? "openai-responses" : undefined,
    payloadSource: "inbound-fallback",
  });
  const {
    adapterDispatchBudget,
    noteAdapterPhysicalSend,
    noteAdapterRecoveryWithheld,
    reserveCredentialHop,
  } = sendBudgetState;
  const { emptyCompletionGuardEnabled } = completionPolicy;
  const {
    cancelResponseCompletion,
    commitReasoningReplayServingRoute,
    continuationStateForResponse,
    notifyResponseComplete,
  } = responseEffects;
  const { routedCompaction } = sidecarState;

  // LOCAL PATCH (runturn-websearch): resolving the OpenAI search credential can
  // hold the account's sole cooldown-recovery probe lease. The fetch path hands
  // it back through the bridge's onFinalize; runTurn owns no such hook, so this
  // turn releases it on every exit — normal end, error, cancel, and every
  // pre-response failure below. After an executed search the outcome recorder
  // already settled the lease, making each release a generation-bound no-op.
  const releaseSearchProbeLease = (): void => {
    sidecarState.openAiSidecar?.releaseProbeLease?.();
  };
  // Publish the known subscription pause before headers or a CLI turn, preserving its reset
  // across both Responses and translated Chat instead of presenting a retryable generic 502.
  if (transportState.runTurnAdapter.name === "claude-cli") {
    const delegationRefusal = claudeCliPolicyRefusal({
      headers: req.headers,
      body: parsed._rawBody,
      inboundTransport: options.inboundTransport,
      unattendedHttpTurn: options.agyAcpUnattendedHttpTurn,
      comboAttempt: options.comboAttempt,
      subagentFallback: requestState.subagentFallbackSelected,
      internalDecisionCall: options.internalDecisionCall,
    });
    if (delegationRefusal) {
      cancelResponseCompletion();
      releaseSearchProbeLease();
      const refusal = new Response(JSON.stringify({
        error: {
          type: delegationRefusal.errorType,
          code: delegationRefusal.code,
          param: null,
          message: delegationRefusal.message,
        },
      }), { status: delegationRefusal.status, headers: { "Content-Type": "application/json" } });
      markProxyError(refusal);
      markLocalRefusalNonReplayable(refusal);
      return refusal;
    }
    if (options.droppedMessagesJsonSchemaFormat && !parsed.options.textFormat) {
      parsed._droppedMessagesJsonSchemaFormat = options.droppedMessagesJsonSchemaFormat;
    }
    if (options.chatInstructionImage || options.responsesInstructionImage || responsesHasInstructionImage(parsed._rawBody)
      || parsed.context.messages.some(message => message.role === "developer"
        && Array.isArray(message.content) && message.content.some(part => part.type === "image"))) {
      cancelResponseCompletion();
      releaseSearchProbeLease();
      const refusal = new Response(JSON.stringify({ error: {
        type: "invalid_request_error", code: "unsupported_input_modality", param: null,
        message: "Claude Code CLI does not support images in developer instructions.",
      } }), { status: 400, headers: { "Content-Type": "application/json" } });
      markLocalRefusalNonReplayable(refusal);
      return refusal;
    }
    let schemaAdmissible = true;
    try {
      prepareClaudeStructuredOutput(parsed);
    } catch {
      schemaAdmissible = false;
    }
    if (schemaAdmissible) {
      let usage: Awaited<ReturnType<typeof claudeUsagePreflight>>;
      try {
        usage = await claudeUsagePreflight(parsed.modelId, parsed);
      } catch (error) {
        // The outer cleanup does not own the sidecar's probe lease: hand it back before rethrowing.
        releaseSearchProbeLease();
        throw error;
      }
      if (usage.state === "exhausted") {
        cancelResponseCompletion();
        releaseSearchProbeLease();
        const refusal = new Response(JSON.stringify({ error: {
          type: "rate_limit_error", code: "claude_subscription_cooldown", param: null,
          message: usage.message ?? "Claude subscription usage is exhausted.",
        } }), {
          status: 429,
          headers: { "Content-Type": "application/json",
            ...(usage.resetAt ? { "Retry-After": formatClientRetryAfter(Math.max(1, Math.ceil((usage.resetAt - Date.now()) / 1000)))! } : {}),
          },
        });
        markLocalRefusalNonReplayable(refusal);
        return refusal;
      }
    }
  }
  // When Codex declared hosted web_search and a sidecar plan resolves, drive
  // the routed model through the same search interception the fetch-path loop
  // runs — injected as a function tool, calls intercepted, results appended to
  // the message history between runTurn dispatches.
  let wsPlan: ReturnType<typeof planWebSearch>;
  try {
    wsPlan = !routedCompaction
      ? planWebSearch(config, parsed, false, route.provider, route.modelId, sidecarState.openAiSidecar, {
        admission: options.admission, codexAuthPolicy: options.codexAuthPolicy, providerName: route.providerName,
        routedTransport: "runTurn",
      })
      : undefined;
  } catch (error) {
    releaseSearchProbeLease();
    throw error;
  }
  if (!wsPlan) stripReplayedSearchPairs(parsed);
  const iterationSendLimit = transportState.runTurnAdapter.hostedIterationSendLimit;
  if (wsPlan && iterationSendLimit && !options.comboAttempt && !options.comboInitialSend) {
    expandInferenceSearchSendBudget(options.sendBudget,
      runTurnWebSearchIterationLimit(wsPlan.maxSearches) * iterationSendLimit);
  }

    const runTurnAbort = new AbortController();
    const delivery = transportState.runTurnAdapter.name === "codex-app-server" && parsed.context.tools?.length
      ? new CodexToolDelivery() : undefined;
    const cleanupRequestAbort = linkAbortSignal(runTurnAbort, req.signal);
    const cleanupOptionAbort = linkAbortSignal(runTurnAbort, options.abortSignal);
    const cleanupRunTurnAbort = (): void => { cleanupRequestAbort(); cleanupOptionAbort(); };
    const devinProducers = new Set<AbortController>();
    const orderMessagesOutput = (source: AsyncIterable<AdapterEvent>): AsyncIterable<AdapterEvent> =>
      inboundWire === "anthropic" && transportState.runTurnAdapter.name === "devin" && !routedCompaction
        ? orderDevinMessagesOutput(source, translatorBudget, runTurnAbort.signal, () => {
            for (const producer of devinProducers) producer.abort();
          })
        : source;
    const queue = createAdapterEventQueue({
      onBacklogExceeded: () => runTurnAbort.abort(),
    });
    const refreshRunTurnSelection = async (): Promise<boolean> => {
      if (selectionIsCurrent(adapterBindings.get(transportState.runTurnAdapter))) return false;
      await refreshRunTurnAdapter(parsed);
      bindRouteReasoningReplayScope({ parsed, providerName: route.providerName, provider: route.provider,
        adapterName: transportState.runTurnAdapter.name, oauthCredentialSnapshot: transportState.replayOAuthCredentialSnapshot });
      sealRequestAttemptIdentity(logCtx.activeAttempt, logCtx.provider, transportState.runTurnAdapter.name, logCtx.accountLogLabel);
      return true;
    };
    // Initial admission must settle before the streaming Response commits HTTP 200.
    // Let the outer Responses facade preserve the local retryable-429 contract.
    let initialPacingSlot: ProviderRequestSlot;
    try {
      initialPacingSlot = await waitForProviderRequestSlot(route.providerName, route.provider, route.modelId, runTurnAbort.signal);
    } catch (error) {
      cleanupRunTurnAbort();
      queue.close();
      releaseSearchProbeLease();
      throw error;
    }
    // One attempt of the runTurn transport, against an explicit queue. The
    // empty-completion guard re-invokes the IDENTICAL turn (same parsed request,
    // same forwarded headers, same abort signal) through a fresh queue, so the
    // attempt body must not capture the first queue. Each attempt consumes its
    // own provider pacing slot (#1584): retries are paced like first attempts.
    // LOCAL PATCH (runturn-websearch): dispatch sequence. A 429 preflight
    // rotation replays the turn while the abandoned attempt may still be
    // in-flight; only the latest dispatch may merge adapter-written route
    // state back onto `parsed`, or the superseded attempt would restore the
    // failed account's cursor/continuation over the rotation's rebind.
    type KeyBinding = Extract<NonNullable<ReturnType<typeof adapterBindings.get>>, { kind: "api-key" }>;
    const failedKeyBindings = new WeakMap<Extract<AdapterEvent, { type: "error" }>, KeyBinding>();
    const failedKeys = new Set<string>();
    const keyAttemptLimit = route.provider.apiKeyPool?.length ?? 0;
    let lastKeyFailure: Extract<AdapterEvent, { type: "error" }> | undefined;
    let authRecoveryRefusal: Response | undefined;
    let runTurnAttemptSeq = 0;
    const runTurnAttempt = async (
      targetQueue: AdapterEventQueue,
      recovery?: AttemptRecoveryKind,
      pacingSlotAcquired = false,
      // LOCAL PATCH (runturn-websearch): iteration-local parsed — later search
      // rounds carry the grown message history and adjusted tool list while
      // selection/replay binding stays on the request's own parsed object.
      turnParsed: PreparedResponsesRequest["parsed"] = parsed,
      preacquiredSlot?: ProviderRequestSlot,
    ): Promise<void> => {
      const attemptSeq = ++runTurnAttemptSeq;
      if (attemptSeq === 1 && options.comboInitialSend) options.comboInitialSend.producerOwned = true;
      let pacingSlot = preacquiredSlot;
      let sentKeyBinding: KeyBinding | undefined;
      const emit = (event: AdapterEvent) => {
        if (event.type === "error" && sentKeyBinding) failedKeyBindings.set(event, sentKeyBinding);
        options.onCompactionRecoveryAdapterEvent?.(event);
        targetQueue.push(event);
      };
      let producerAbort = runTurnAbort;
      let cleanupProducerAbort: (() => void) | undefined;
      try {
        if (!pacingSlotAcquired) {
          pacingSlot = await waitForProviderRequestSlot(route.providerName, route.provider, route.modelId, runTurnAbort.signal);
        }
        const selectionChanged = await refreshRunTurnSelection();
        const selectedBinding = adapterBindings.get(transportState.runTurnAdapter);
        if (lastKeyFailure && selectedBinding?.kind === "api-key"
          && failedKeys.has(selectedBinding.provider.apiKey ?? "")) {
          emit(lastKeyFailure);
          return;
        }
        if (selectionChanged) {
          releaseProviderRequestSlot(pacingSlot);
          pacingSlot = undefined;
          pacingSlot = await waitForProviderRequestSlot(route.providerName, route.provider, route.modelId, runTurnAbort.signal);
        }
        // LOCAL PATCH (runturn-websearch): refreshRunTurnSelection binds route
        // state onto `parsed`; mirror it onto the iteration-local copy the
        // adapter actually receives.
        {
          const routeState: Record<string, unknown> = {};
          for (const k of RUNTURN_WS_ROUTE_STATE_KEYS) routeState[k] = parsed[k];
          Object.assign(turnParsed, routeState);
        }
        // An adapter that reports its own sends accounts for the first one at the boundary that
        // dispatches it. Logging here would claim a send that the adapter's own budget can still
        // refuse, which is exactly what happens once earlier recovery has spent the allowance.
        const reportsOwnSends = transportState.runTurnAdapter.reportsPhysicalSends === true;
        const credentialReplay = credentialRecoveryStatus(recovery) !== undefined;
        let published = false;
        let pendingReasoningLog: AdapterReasoningLog | undefined;
        if (!reportsOwnSends && !credentialReplay) {
          transportState.noteRoutedAttemptSend(logCtx.usageLogInputTokens, recovery);
          recordAdapterReasoningMetadata(logCtx, undefined);
        }
        const publishAttempt = () => {
          if (published) return;
          transportState.commitRunTurnAttemptSend(turnParsed, recovery);
          published = true;
          recordAdapterReasoningMetadata(logCtx, pendingReasoningLog);
        };
        const publishReplacement = !reportsOwnSends && credentialReplay ? publishAttempt : undefined;
        const runTurnProviderFetch = providerFetch(
          route.provider,
          options.codexWsRuntimeIdentity,
          {
            providerName: route.providerName,
            modelId: route.modelId,
            // runTurnAttempt acquired this logical turn's first physical-request slot above.
            // Cursor HTTP/1.1 consumes it for RunSSE; every BidiAppend and redial then waits on
            // the same provider queue through this stateful wrapper.
            pacingSlotAcquired: true,
            pacingSlot,
            turnScopedPacing: true,
            onPhysicalDispatch: publishReplacement,
          },
        );
        if (inboundWire === "anthropic" && transportState.runTurnAdapter.name === "devin" && !routedCompaction) {
          producerAbort = new AbortController();
          cleanupProducerAbort = linkAbortSignal(producerAbort, runTurnAbort.signal);
          devinProducers.add(producerAbort);
        }
        await transportState.runTurnAdapter.runTurn?.(
          turnParsed,
          {
            headers: requestState.selectedForwardHeaders,
            inboundTransport: options.inboundTransport,
            agyAcpUnattendedHttpTurn: options.agyAcpUnattendedHttpTurn,
            abortSignal: producerAbort.signal,
            onToolResponse: delivery?.register,
            comboAttempt: options.comboAttempt === true,
            ...(requestState.subagentFallbackSelected ? { subagentFallback: true } : {}),
            ...(options.internalDecisionCall ? { internalDecisionCall: true } : {}),
            translatorBudget,
            providerFetch: runTurnProviderFetch,
            pacingSlot,
            onGuardedDispatch: publishReplacement,
            // The only way the request budget reaches a transport the adapter owns. Without it
            // a Cursor turn's inner ladder was three physical sends the cap read as one.
            ...(adapterDispatchBudget ? { sendBudget: adapterDispatchBudget } : {}),
            onPhysicalSend: send => {
              // Capture once at this attempt's send, before later selection or recovery changes it.
              const binding = adapterBindings.get(transportState.runTurnAdapter);
              if (!sentKeyBinding && binding?.kind === "api-key") sentKeyBinding = binding;
              if (reportsOwnSends) publishAttempt();
              noteAdapterPhysicalSend(logCtx.usageLogInputTokens, send);
            },
            onRecoveryWithheld: noteAdapterRecoveryWithheld,
            onReasoningLog: reasoningLog => {
              pendingReasoningLog = reasoningLog;
              if ((!reportsOwnSends && !credentialReplay) || published) {
                recordAdapterReasoningMetadata(logCtx, reasoningLog);
              }
            },
          },
          emit,
        );
        // LOCAL PATCH (runturn-websearch): adapters may write conversation/
        // continuation state onto the object they received; merge it back so
        // the next iteration's copy and request-level consumers observe it.
        // Skipped once a newer attempt has dispatched: this attempt was
        // abandoned by a 429 rotation, so its account's route state is stale
        // and writing it back would undo the rotation's rebind.
        if (attemptSeq === runTurnAttemptSeq) {
          const routeState: Record<string, unknown> = {};
          for (const k of RUNTURN_WS_ROUTE_STATE_KEYS) routeState[k] = turnParsed[k];
          Object.assign(parsed, routeState);
        }
      } catch (err) {
        if (err instanceof OAuthAccountPausedError) {
          const message = publicOAuthAuthenticationErrorMessage(err);
          authRecoveryRefusal ??= formatErrorResponse(403, "permission_error", message);
          emit({ type: "error", status: 403, errorType: "permission_error", message });
        } else {
          const storageRefusal = mapSpendLedgerStorageError(err, logCtx);
          emit(storageRefusal ? { type: "error", ...storageRefusal } : err instanceof RequestPacingQueueOverloadError
          ? {
              type: "error",
              status: 429,
              errorType: "rate_limit_error",
              retryable: true,
              message: err.message,
            }
          : err instanceof SendBudgetExhaustedError
            // A structured terminal, not a bare message. The turn is already committed to an
            // SSE response by the time most of these arrive, so the only way to carry "this
            // proxy refused" to the client is on the event itself -- an unstructured message
            // is inferred back to 502, which the Codex client retries.
            ? {
                type: "error",
                status: 429,
                errorType: "rate_limit_error",
                code: SEND_BUDGET_EXHAUSTED_CODE,
                message: unboundPoolSpendRefusalMessage(logCtx) ?? err.message,
              }
            : {
                type: "error",
                message: err instanceof Error ? err.message : String(err),
              });
        }
      } finally {
        if (attemptSeq === 1) options.comboInitialSend?.permit.release();
        devinProducers.delete(producerAbort);
        cleanupProducerAbort?.();
        releaseProviderRequestSlot(pacingSlot);
        // Cursor assigns a stable conversation id inside runTurn on the first headerless
        // turn; backfill so Logs can filter/total that opening request (#330 / #522).
        assignNativeLogConversationId(logCtx, normalizeLogConversationId(parsed._cursorConversationId));
        targetQueue.close();
      }
    };
    // LOCAL PATCH (runturn-websearch): the first iteration carries the
    // synthetic web_search tool; later iterations get their own queue so the
    // search loop can buffer each turn's events before deciding to intercept.
    const wsFirstParsed = wsPlan ? runTurnWebSearchInitialParsed(parsed) : parsed;
    const runTurn = async (): Promise<void> => runTurnAttempt(queue, undefined, true, wsFirstParsed, initialPacingSlot);
    const runTurnFailoverArmed = () =>
      route.provider.authMode === "oauth"
      || (transportState.runTurnAdapter.name === "qoder" && hasKeyPoolFailover(route.provider))
      || !!(transportState.genericFailoverAccountId
        && isGenericOAuthFailoverEnabled(config, route.providerName));
    const dispatchSearchIteration = (iterParsed: PreparedResponsesRequest["parsed"]): AsyncIterable<AdapterEvent> => {
      const iterQueue = createAdapterEventQueue({
        onBacklogExceeded: () => runTurnAbort.abort(),
      });
      void runTurnAttempt(iterQueue, undefined, false, iterParsed);
      const stream = iterQueue.stream();
      if (!runTurnFailoverArmed()) return orderMessagesOutput(stream);
      // LOCAL PATCH (runturn-websearch): a post-search iteration can open on a
      // 429 too — the search cells already reached the client, so only this
      // answer call rotates. Preflight replays it on the next account with the
      // grown history intact; a mid-stream error still ends the turn as before.
      return orderMessagesOutput((async function* () {
        yield* await preflightRunTurnFailover(stream, iterParsed);
      })());
    };
    // Rebind the turn to an admitted account. The failed attempt emitted no client-visible bytes,
    // so replay is safe, but a Cursor conversation/checkpoint is credential-scoped: carrying its
    // account identity into the next account would not be. The rotated adapter derives its own.
    const adoptRunTurnAccount = (admittedSnapshot: Pick<OAuthAccessSnapshot, "accountId" | "generation">): boolean => {
      parsed._cursorIdentityScope = undefined;
      parsed._cursorConversationId = undefined;
      if (parsed._providerContinuation?.cursor) {
        const { cursor: _discardedCursor, ...otherProviderState } = parsed._providerContinuation;
        parsed._providerContinuation = otherProviderState;
      }
      const rotatedProvider = resolveWireProtocolOverride(
        route.providerName,
        route.modelId,
        route.provider,
        inboundWire,
        route.staticPolicy,
      );
      const rotatedAdapter = resolveSelectionAdapter(rotatedProvider, config.cacheRetention);
      if (!rotatedAdapter.runTurn) return false;
      transportState.runTurnAdapter = rotatedAdapter;
      bindRouteReasoningReplayScope({
        parsed,
        providerName: route.providerName,
        provider: rotatedProvider,
        adapterName: rotatedAdapter.name,
        oauthCredentialSnapshot: {
          accountId: admittedSnapshot.accountId,
          generation: admittedSnapshot.generation,
        },
        codexAuthContext: admissionState.authCtx,
        forwardHeaders: requestState.selectedForwardHeaders,
      });
      sealRequestAttemptIdentity(logCtx.activeAttempt, logCtx.provider, rotatedAdapter.name, logCtx.accountLogLabel);
      recordAttemptCredentialSource(logCtx.activeAttempt, route.providerName, route.provider, rotatedAdapter.name);
      return true;
    };
    // The runTurn half of the upstream-401 replay adapter-dispatch runs for HTTP transports:
    // force-refresh the credential that was sent, once per request. A refresh that cannot
    // succeed marks the account needsReauth inside the OAuth owner, so the account stops being
    // selected; the turn then moves to a surviving stored account, or, with none, the client
    // gets the login instruction instead of an opaque upstream 401.
    let oauth401ReplayAttempted = false;
    const refuseLocalAuthRecovery = (error: Extract<AdapterEvent, { type: "error" }>, cause: unknown): boolean => {
      const cancelled = runTurnAbort.signal.aborted;
      const retryable = isRetryableOAuthRefreshRefusal(cause, route.providerName);
      if (!cancelled && !retryable && !(cause instanceof OAuthAccountPausedError)) return false;
      const status = cancelled ? 499 : retryable ? 503 : 403;
      const errorType = cancelled ? "client_cancelled" : status === 503 ? "server_error" : "permission_error";
      const message = cancelled ? "Client cancelled request" : publicOAuthAuthenticationErrorMessage(cause);
      // If a readiness heartbeat already committed SSE, the mapped event remains retryable
      // capacity rather than retaining the rejected credential's authentication error/code.
      Object.assign(error, { status, errorType, message, code: undefined, retryable: status === 503 });
      authRecoveryRefusal = formatErrorResponse(status, errorType, message, status === 503 ? { retryAfter: "1" } : undefined);
      return true;
    };
    const recoverRunTurnAdapterOnPreflight401 = async (
      error: Extract<AdapterEvent, { type: "error" }>,
    ): Promise<boolean> => {
      const sent = transportState.sentOAuthSnapshot;
      const status = error.status ?? adapterFailureFromMessage(error.message).httpStatus;
      if (status !== 401 || !transportState.isOAuth401ReplayProvider || !sent || oauth401ReplayAttempted) return false;
      oauth401ReplayAttempted = true;
      if (error.usage) transportState.bindKeyUsageFromBridge(error.usage);
      sealCredentialRefusal(logCtx, status, "oauth-401");
      const hop = reserveCredentialHop("auth-recovery", `${route.providerName}|${route.modelId}|runturn-oauth-401`);
      if (!hop.allowed) return false;
      try {
        let admitted: OAuthAccessSnapshot | null;
        try {
          admitted = await applyFailoverSnapshot(await refreshResolvedOAuthSelection(sent));
        } catch (err) {
          // A stale refresh concerns this account only, so a surviving sibling is tried first.
          const trySibling = err instanceof OAuthTokenRefreshStaleError && !runTurnAbort.signal.aborted;
          if (!trySibling && refuseLocalAuthRecovery(error, err)) {
            hop.permit?.release();
            return false;
          }
          // Not only OAuthLoginRequiredError: a concurrent request that already flagged this
          // account and moved the selection makes this refresh fail as "selection changed". The
          // helper still requires the sent generation to be flagged needsReauth, so it is safe.
          const alternate = transportState.genericFailovers < transportState.genericFailoverLimit
            ? await tryAlternateAfterTerminalRefresh(config, route.providerName, sent.accountId, sent.generation)
            : null;
          admitted = alternate ? await applyFailoverSnapshot(alternate) : null;
          if (admitted) transportState.genericFailovers += 1;
          else if (!refuseLocalAuthRecovery(error, err)) {
            Object.assign(error, { errorType: "authentication_error", message: publicOAuthAuthenticationErrorMessage(err) });
          }
        }
        if (!admitted || !adoptRunTurnAccount(admitted)) {
          hop.permit?.release();
          return false;
        }
        sendBudgetState.pendingHopPermit = hop.permit;
        return true;
      } catch (err) {
        // Applying the alternate can still fail, e.g. when a newer manual selection points back
        // at the flagged account; the client then needs the login instruction, not the raw 401.
        if (!refuseLocalAuthRecovery(error, err)) {
          Object.assign(error, { errorType: "authentication_error", message: publicOAuthAuthenticationErrorMessage(err) });
        }
        hop.permit?.release();
        return false;
      }
    };
    const recoverRunTurnKey = async (
      error: Extract<AdapterEvent, { type: "error" }>,
    ): Promise<AttemptRecoveryKind | undefined> => {
      const binding = failedKeyBindings.get(error);
      if (error.apiKeyRecovery !== true || (error.status !== 401 && error.status !== 429)
        || !binding || runTurnAbort.signal.aborted || !hasKeyPoolFailover(route.provider)
        || failedKeys.size >= keyAttemptLimit) return undefined;
      const failed = binding.provider;
      if (!failed.apiKey || !failed._apiKeyAttempt || failedKeys.has(failed.apiKey)) return undefined;
      const recovery = error.status === 401 ? "key-401" : "key-429";
      sealCredentialRefusal(logCtx, error.status, recovery);
      const hop = reserveCredentialHop("auth-recovery", `${route.providerName}|${route.modelId}|runturn-key-${error.status}`);
      if (!hop.allowed) return undefined;
      failedKeys.add(failed.apiKey);
      lastKeyFailure = error;
      try {
        const rotate = error.status === 401 ? rotateProviderTransportOn401 : rotateProviderTransportOn429;
        const rotated = rotate(config, route.providerName, failed, {
          attemptedKey: failed.apiKey, attemptedSelection: failed._apiKeyAttempt,
          promptCacheKey: parsed.options.promptCacheKey,
          ...(error.status === 429 ? { errorBody: error.message } : {}),
        });
        if (!rotated || failedKeys.size >= keyAttemptLimit || failedKeys.has(rotated.apiKey ?? "") || runTurnAbort.signal.aborted) {
          hop.permit?.release();
          return undefined;
        }
        route.provider = rotated;
        const adapter = await refreshRunTurnAdapter(parsed);
        if (!adapter.runTurn || failedKeys.has(route.provider.apiKey ?? "") || runTurnAbort.signal.aborted) {
          hop.permit?.release();
          return undefined;
        }
        bindRouteReasoningReplayScope({ parsed, providerName: route.providerName, provider: route.provider,
          adapterName: adapter.name, forwardHeaders: requestState.selectedForwardHeaders });
        sealRequestAttemptIdentity(logCtx.activeAttempt, logCtx.provider, adapter.name, logCtx.accountLogLabel);
        recordAttemptCredentialSource(logCtx.activeAttempt, route.providerName, route.provider, adapter.name);
        sendBudgetState.pendingHopPermit = hop.permit;
        return recovery;
      } catch {
        hop.permit?.release();
        return undefined;
      }
    };
    const recoverRunTurnAdapterOnPreflightError = async (
      error: Extract<AdapterEvent, { type: "error" }>,
    ): Promise<AttemptRecoveryKind | undefined> => {
      const keyRecovery = await recoverRunTurnKey(error);
      if (keyRecovery) return keyRecovery;
      if (await recoverRunTurnAdapterOnPreflight401(error)) return "oauth-401";
      if (await rotateRunTurnAdapterOnPreflight429(error)) return "oauth-account-429";
      return undefined;
    };
    const rotateRunTurnAdapterOnPreflight429 = async (
      error: Extract<AdapterEvent, { type: "error" }>,
    ): Promise<boolean> => {
      // Our own refusal wears a 429 now, and rotating on it would record a cooldown against an
      // account that never rate-limited anything -- a fake quota signal that outlives the
      // request and misroutes later ones. The passthrough path has never had this problem
      // because it answers before any rotation arm is reached.
      if (error.code === SEND_BUDGET_EXHAUSTED_CODE) return false;
      const status = error.status ?? adapterFailureFromMessage(error.message).httpStatus;
      if (
        status !== 429
        || !transportState.genericFailoverAccountId
        || transportState.genericFailovers >= transportState.genericFailoverLimit
        || !isGenericOAuthFailoverEnabled(config, route.providerName)
      ) return false;
      // Intersection with the request's shared budget: the roster bound above answers "may this
      // credential set rotate again", this answers "may this request send again at all". The
      // replayed turn is dispatched by runTurnAttempt and never reaches `onSendsConsumed`, so
      // this reservation is the charge. Refusing returns false, which leaves the preflight 429
      // to reach the client exactly as the adapter produced it.
      const hop = reserveCredentialHop(
        "auth-recovery",
        `${route.providerName}|${route.modelId}|runturn-oauth-429`,
      );
      if (!hop.allowed) {
        // The activation quorum deliberately ignores cooldowns. Attribute a withheld recovery
        // only when the non-mutating selector proves a usable alternate exists right now.
        if (hasEligibleGenericOAuthFailoverTarget(
          route.providerName, transportState.genericFailoverAccountId, Date.now(), route.modelId,
        )) noteAttemptRecoveryWithheld(logCtx.activeAttempt, "rotation-send-budget");
        return false;
      }
      const nextAccountId = rotateGenericOAuthAccountOn429(
        config,
        route.providerName,
        transportState.genericFailoverAccountId,
        null,
        Date.now(),
        route.modelId,
      );
      if (!nextAccountId) {
        hop.permit?.release();
        return false;
      }
      sealCredentialRefusal(logCtx, status, "oauth-account-429");
      try {
        const snapshot = await failoverAccountSnapshot(route.providerName, nextAccountId);
        transportState.genericFailovers += 1;
        const admittedSnapshot = await applyFailoverSnapshot(snapshot);
        if (!admittedSnapshot) {
          hop.permit?.release();
          return false;
        }
        if (!adoptRunTurnAccount(admittedSnapshot)) {
          hop.permit?.release();
          return false;
        }
        // The caller replays the turn on this rotation, and a runTurn adapter dispatches through
        // its own reservation ladder -- Cursor reserves once per physical send. Confirming here
        // would leave that ladder to charge the same replay a second time (#4709), so hand the
        // reservation down and let the send that actually happens spend it.
        sendBudgetState.pendingHopPermit = hop.permit;
        return true;
      } catch {
        hop.permit?.release();
        return false;
      }
    };
    const streamAfterPreflight = (
      initialSource: AsyncIterable<AdapterEvent>,
      replayParsed: PreparedResponsesRequest["parsed"],
      initiallyReplayUnsafe: boolean,
    ): AsyncIterable<AdapterEvent> => (async function* () {
      let source = initialSource;
      let replayUnsafe = initiallyReplayUnsafe;
      let firstMeaningfulSeen = false;
      while (true) {
        let rotated = false;
        for await (const event of source) {
          if (!firstMeaningfulSeen && event.type === "heartbeat") {
            replayUnsafe ||= event.replayUnsafe === true;
            yield event;
            continue;
          }
          const recovery = !firstMeaningfulSeen && !replayUnsafe && event.type === "error"
            ? await recoverRunTurnAdapterOnPreflightError(event) : undefined;
          if (recovery) {
            const retryQueue = createAdapterEventQueue({
              onBacklogExceeded: () => runTurnAbort.abort(),
            });
            const pendingPermit = sendBudgetState.pendingHopPermit;
            const retryAttempt = runTurnAttempt(retryQueue, recovery, false, replayParsed);
            if (pendingPermit) {
              const releaseIfUnclaimed = () => {
                if (sendBudgetState.pendingHopPermit !== pendingPermit) return;
                sendBudgetState.pendingHopPermit = undefined;
                pendingPermit.release();
              };
              void retryAttempt.then(releaseIfUnclaimed, releaseIfUnclaimed);
            }
            source = retryQueue.stream();
            rotated = true;
            break;
          }
          firstMeaningfulSeen = true;
          yield event;
        }
        if (!rotated) return;
      }
    })();
    const preflightRunTurnFailover = async (
      firstSource: AsyncIterable<AdapterEvent>,
      // LOCAL PATCH (runturn-websearch): replayed attempts re-dispatch this
      // request — the grown-history iteration for post-search legs, the
      // tool-injected first request elsewhere.
      replayParsed: PreparedResponsesRequest["parsed"] = wsFirstParsed,
      deadlineAt?: number,
    ): Promise<AsyncIterable<AdapterEvent>> => {
      let source = firstSource;
      let latestRetryAttempt: Promise<void> | undefined;
      let deferPendingPermitCleanup = false;
      try {
        while (true) {
          const preflight = await preflightAdapterEvents(source, undefined, {
            ...(deadlineAt === undefined ? {} : { maxWaitMs: deadlineAt - Date.now() }),
            honorReady: replayParsed.stream,
          });
          if (preflight.timedOut) {
            const pendingPermit = sendBudgetState.pendingHopPermit;
            if (pendingPermit && latestRetryAttempt) {
              // The timed-out replay may still be waiting for its first physical dispatch.
              // Keep its reservation available until the adapter claims it; if the attempt ends
              // before claiming, refund it then rather than charging a later send twice.
              deferPendingPermitCleanup = true;
              const releaseIfUnclaimed = () => {
                if (sendBudgetState.pendingHopPermit !== pendingPermit) return;
                sendBudgetState.pendingHopPermit = undefined;
                pendingPermit.release();
              };
              void latestRetryAttempt.then(releaseIfUnclaimed, releaseIfUnclaimed);
            }
            return streamAfterPreflight(preflight.stream, replayParsed, preflight.replayUnsafe);
          }
          if (preflight.ready) return streamAfterPreflight(preflight.stream, replayParsed, preflight.replayUnsafe);
          const recovery = preflight.replayUnsafe || !preflight.error
            ? undefined : await recoverRunTurnAdapterOnPreflightError(preflight.error);
          if (!recovery) return preflight.stream;
          const retryQueue = createAdapterEventQueue({
            onBacklogExceeded: () => runTurnAbort.abort(),
          });
          latestRetryAttempt = runTurnAttempt(retryQueue, recovery, false, replayParsed);
          void latestRetryAttempt;
          source = retryQueue.stream();
        }
      } finally {
        // On ordinary exit the replay's first event proves its first-send reservation was reached.
        // A timed-out replay may not have dispatched yet, so that path defers cleanup above.
        if (!deferPendingPermitCleanup) sendBudgetState.pendingHopPermit = undefined;
      }
    };
    // The empty-completion retry re-runs the turn against a fresh queue: the
    // first queue is closed once its attempt settles, and pushing into it after
    // close is a silent no-op.
    const runTurnRetrySource = (): AsyncIterable<AdapterEvent> => {
      const retryQueue = createAdapterEventQueue({
        onBacklogExceeded: () => runTurnAbort.abort(),
      });
      void runTurnAttempt(retryQueue, "empty-completion");
      return orderMessagesOutput(retryQueue.stream());
    };

    const clientToolCatalog = requestState.clientToolCatalogRestriction && route.provider.authMode !== "forward"
      ? requestState.clientToolCatalogRestriction : undefined;
    const { toolNsMap, declaredToolNames, toolParameterSchemas, freeformToolNames, bareCustomToolNames, toolSearchToolNames } = currentTurnToolBridgeMaps(toolBridgeMaps, clientToolCatalog);
    const enforceDeclaredToolNames = inboundWire !== "chat" && inboundWire !== "anthropic";
    const classifyUndeclaredFirstTool = (
      event: AdapterEvent,
    ): Extract<AdapterEvent, { type: "error" }> | undefined => {
      // Called only at the first meaningful event; preflight protects side effects.
      const zeroOutputLimit = options.comboAttempt
        ? classifyZeroOutputTokenLimit(event, { allowCompactionWithContent: routedCompaction })
        : undefined;
      if (zeroOutputLimit) return zeroOutputLimit;
      // This tool is declared to the adapter by the private search loop.
      if (wsPlan && event.type === "tool_call_start" && event.name === WEB_SEARCH_TOOL_NAME) return undefined;
      const emptyCatalogRefusal = emptyToolCatalogRefusal(event, clientToolCatalog);
      if (emptyCatalogRefusal) return emptyCatalogRefusal;
      if (!enforceDeclaredToolNames || event.type !== "tool_call_start") return undefined;
      const effectiveName = normalizeDeclaredToolName(event.name, declaredToolNames, undefined, bareCustomToolNames);
      if (declaredToolNames.has(effectiveName)) return undefined;
      return {
        type: "error",
        status: 502,
        errorType: "upstream_error",
        message: undeclaredToolCallMessage(),
      };
    };
    const grokDevinPreflight = !options.comboAttempt && logCtx.surface === "grok" && inboundWire === "responses"
      && transportState.runTurnAdapter.name === "devin";
    const grokRateLimitResponse = (preflight: AdapterEventPreflight): Response | undefined => {
      if (preflight.replayUnsafe || preflight.error?.status !== 429
        || preflight.error.code === SEND_BUDGET_EXHAUSTED_CODE) return;
      const { httpStatus, error } = adapterFailureFromEvent(preflight.error);
      transportState.bindKeyUsageFromBridge(preflight.error.usage);
      cancelResponseCompletion();
      runTurnAbort.abort();
      queue.close();
      cleanupRunTurnAbort();
      releaseSearchProbeLease();
      return formatErrorResponse(httpStatus, error.type, error.message, {
        code: error.code,
        retryAfter: resolveClientRetryAfter({ status: httpStatus, message: error.message }),
      });
    };
    const codexAppServerStart = transportState.runTurnAdapter.name === "codex-app-server";
    const codexAppServerStartResponse = (preflight: AdapterEventPreflight): Response | undefined => {
      const refusal = preflight.replayUnsafe ? undefined : codexAppServerStartRefusal(preflight.error, logCtx);
      if (!refusal) return undefined;
      cancelResponseCompletion();
      runTurnAbort.abort();
      queue.close();
      cleanupRunTurnAbort();
      releaseSearchProbeLease();
      return refusal;
    };
    // Messages ingress forces internal streaming, including buffered client requests.
    if (parsed.stream) {
      try {
      void runTurn();
      let eventSource: AsyncIterable<AdapterEvent> = queue.stream();
      const stallTimeoutSec = wsPlan?.stallTimeoutSec ?? providerStallTimeoutSec(config, responsesTimeoutProvider(options, route.provider));
      // A disabled watchdog (0) is not a zero preflight: it would commit SSE before Devin's first
      // event and deliver a pre-output 429 in-stream. Fall back to the default finite bound.
      // A key-pool preflight must not outlast the stall budget, or a silent CLI holds the SSE
      // Response (heartbeats, stall watchdog) hostage; the OAuth preflight wait is unchanged.
      const keyPoolPreflight = transportState.runTurnAdapter.name === "qoder"
        && route.provider.authMode !== "oauth" && hasKeyPoolFailover(route.provider);
      const preflightDeadlineAt = grokDevinPreflight || keyPoolPreflight
        ? Date.now() + (resolveStallTimeoutSec(stallTimeoutSec) || DEFAULT_STALL_TIMEOUT_SEC) * 1_000
        : undefined;
      if (runTurnFailoverArmed()) {
        // Preflight holds heartbeats, pre-output reasoning up to the reasoning hold bound,
        // and the first meaningful event. A first-event 429 or zero-output token-limit terminal
        // can be replayed transparently; after any output reaches the bridge or the reasoning
        // hold expires, a later error stays terminal.
        eventSource = await preflightRunTurnFailover(eventSource, wsFirstParsed, preflightDeadlineAt);
      }
      if (authRecoveryRefusal) {
        cancelResponseCompletion();
        runTurnAbort.abort();
        queue.close();
        cleanupRunTurnAbort();
        releaseSearchProbeLease();
        return authRecoveryRefusal;
      }
      if (grokDevinPreflight) {
        const preflight = await preflightAdapterEvents(eventSource, undefined, {
          maxWaitMs: (preflightDeadlineAt ?? Date.now()) - Date.now(),
        });
        eventSource = preflight.stream;
        const refusal = grokRateLimitResponse(preflight);
        if (refusal) return refusal;
      }
      if (codexAppServerStart) {
        const preflight = await preflightAdapterEvents(eventSource, undefined, { maxWaitMs: CODEX_APP_SERVER_START_HOLD_MS });
        eventSource = preflight.stream;
        const refusal = codexAppServerStartResponse(preflight);
        if (refusal) return refusal;
      }
      if (options.comboAttempt) {
        const preflight = await preflightAdapterEvents(
          eventSource, classifyUndeclaredFirstTool, {
            honorReady: false,
            bufferCompaction: routedCompaction,
            maxReasoningHoldMs: DEFAULT_MAX_REASONING_HOLD_MS,
          },
        );
        if (preflight.error || preflight.empty) {
          if (preflight.error?.usage) transportState.bindKeyUsageFromBridge(preflight.error.usage);
          runTurnAbort.abort();
          queue.close();
          const classified = adapterFailureFromEvent(preflight.error ?? {
            type: "error", status: 502, message: "Adapter ended before producing a response",
          });
          const storageRefusal = preflight.error?.code === SPEND_LEDGER_STORAGE_UNAVAILABLE_CODE;
          const failure = formatErrorResponse(storageRefusal ? 503 : classified.httpStatus,
            storageRefusal ? SPEND_LEDGER_STORAGE_UNAVAILABLE_CODE : classified.error.type,
            redactSecretString(classified.error.message), {
              code: classified.error.code, classified: true, upstreamCode: preflight.error?.code ?? null,
            });
          // A replay-unsafe heartbeat means the adapter already ran a local side effect, so the
          // combo must not send this turn to another target: the failure stays with this child.
          if (preflight.replayUnsafe) markResponseNonReplayable(failure);
          // A run-turn adapter reports a provider failure as an event, without the provider's body,
          // so a 413 built here is not the provider's evidence for the provider-413 hop (#9017).
          if (failure.status === 413) markRewrittenUpstreamError(failure);
          releaseSearchProbeLease();
          return failure;
        }
        eventSource = preflight.stream;
      }
      // Preflight sees raw output before Messages delays text for the late signature.
      eventSource = orderMessagesOutput(eventSource);
      // LOCAL PATCH (runturn-websearch): intercept web_search calls across
      // iterations; terminal output keeps flowing through the same queue/bridge.
      if (wsPlan) {
        eventSource = runTurnWebSearchLoop(eventSource, {
          dispatchSidecarSend: sendBudgetState.dispatchSidecarSend,
          parsed,
          plan: wsPlan,
          translatorBudget,
          emptyCompletionRetry: emptyCompletionGuardEnabled,
          forwardProvider: wsPlan.forwardSidecar?.provider,
          forwardHeaders: wsPlan.forwardSidecar?.headers ?? requestState.selectedForwardHeaders,
          ...(wsPlan.exaConfigured ? { exaApiKey: config.webSearchSidecar?.exaApiKey } : {}),
          recordSidecarOutcome: wsPlan.forwardSidecar?.recordOutcome,
          abortSignal: runTurnAbort.signal,
          dispatch: dispatchSearchIteration,
        });
      }
      // LOCAL PATCH (runturn-websearch): the empty-completion retry replays
      // the ORIGINAL parsed request — no synthetic tool, no gathered results —
      // so it must not fire while the search loop owns the turn. An empty
      // forced answer is recovered inside runTurnWebSearchLoop instead.
      const guardedSource = emptyCompletionGuardEnabled && !wsPlan
        ? guardEmptyCompletionEventStream({
            firstEvents: eventSource,
            // Identical-turn retry: same parsed request, same headers, same
            // signal — run the adapter transport again against a fresh queue.
            continuation: runTurnRetrySource,
          })
        // Guard off (the default): leave the stream alone, but record that the turn ended
        // empty so the user has something to correlate instead of an unexplained blank
        // result (#2472). Retrying by default would re-send a turn that may already have had
        // billable side effects, so the honest default is observability, not recovery.
        : observeEmptyCompletion(eventSource, () => {
          console.warn(emptyCompletionNotice(route.providerName, route.modelId));
        });
      const sseStream = bridgeToResponsesSSE(
        guardEmptyToolCatalogStream(guardedSource, clientToolCatalog, translatorBudget), parsed._responseModelId ?? parsed.modelId, toolNsMap, freeformToolNames, toolSearchToolNames,
        () => {
          cancelResponseCompletion();
          // The SSE bridge also stops its producer after a successful terminal. Real request
          // aborts stay linked and the body wrapper still reports cancellation until EOF.
          if (!delivery?.awaitingBodyEnd) runTurnAbort.abort();
          queue.close();
        }, 2_000,
        {
          translatorBudget, proxyErrorContext: logCtx,
          replayCacheScope: parsed._reasoningReplayScope,
          ...(options.forceEmptyResponseId ? { responseId: "" } : {}),
          stallTimeoutSec,
          hideThinkingSummary: parsed.options.hideThinkingSummary,
          chatRawReasoningVisible: options.chatRawReasoningVisible,
          hideRawReasoning: parsed.options.hideRawReasoning,
          rawReasoningAsSummary: parsed.options.rawReasoningAsSummary,
          declaredToolNames,
          bareCustomToolNames,
          enforceDeclaredToolNames,
          comboAttempt: options.comboAttempt,
          // Same wire split: only a Responses client (Codex) needs the refusal as a failure.
          terminalRefusalAsFailed: enforceDeclaredToolNames,
          escapeMemoryCitationTags: enforceDeclaredToolNames,
          toolParameterSchemas,
          ...(options.onFirstOutput ? { onFirstOutput: options.onFirstOutput } : {}),
          ...(routedCompaction ? { compaction: true, compactionRetention: parsed._compactionRetention } : {}),
          completeOnMaxOutputTokens: config.completeOnMaxOutputTokens === true && enforceDeclaredToolNames,
          textFormat: parsed.options.textFormat,
          // grok-build's strict decoder dies on the typed response.heartbeat frame; its
          // eventsource layer tolerates comment keep-alives. Codex needs the opposite.
          ...(logCtx.surface === "grok" ? { heartbeatStyle: "comment" as const } : {}),
          onUsage: usage => {
            // Raw adapter usage, pre wire-normalization: the bridged SSE now always carries
            // zero-default detail objects, so provenance must come from here (cache_detail_missing).
            transportState.bindKeyUsageFromBridge(usage);
          },
          onCompletedResponse: (response: Record<string, unknown>, providerState?: OcxProviderContinuationState) => {
            commitReasoningReplayServingRoute();
            rememberKiroDeliveredFinalAnswer(transportState.adapter.name, response);
            if (!routedCompaction) {
              rememberResponseState(
                parsed._rawBody,
                response,
                continuationStateForResponse(providerState),
                {
                  ...responseStateOptions(adapterNeedsForcedContinuation(transportState.adapter.name)),
                  retainForToolContinuation: adapterNeedsToolCallContinuation(transportState.adapter.name),
                },
              );
            }
            delivery?.translated(response);
            notifyResponseComplete(response);
          },
        },
      );
      const bridgeTurnAc = new AbortController();
      // LOCAL PATCH (runturn-websearch): sidecar resolution may hold the
      // account's cooldown-recovery probe. Hand it back when the stream ends —
      // completion, failure, or client cancel; a search that ran already
      // settled it through recordOutcome, so this release is a safe no-op then.
      const trackedSse = trackStreamLifetime(sseStream, bridgeTurnAc, releaseSearchProbeLease, options.turnAdmissionLease);
      const response = new Response(delivery ? delivery.track(trackedSse) : trackedSse, {
        headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "keep-alive", "X-Accel-Buffering": "no" },
      });
      runTurnAdapterSseResponses.add(response);
      return response;
      } catch (error) {
        delivery?.finish(false);
        // Every pre-response exit hands the probe lease back too: a turn that
        // never started streaming has no later owner to release it.
        releaseSearchProbeLease();
        throw error;
      }
    }

    let bodyOwnsDelivery = false;
    try {
    await runTurn();
    const firstAttemptEvents = await queue.collect();
    let runTurnEvents: AdapterEvent[] = firstAttemptEvents;
    if (runTurnFailoverArmed()) {
      runTurnEvents = [];
      for await (const event of await preflightRunTurnFailover(
        (async function* () { yield* firstAttemptEvents; })(),
      )) runTurnEvents.push(event);
    }
    if (authRecoveryRefusal) {
      cancelResponseCompletion();
      runTurnAbort.abort();
      queue.close();
      cleanupRunTurnAbort();
      releaseSearchProbeLease();
      return authRecoveryRefusal;
    }
    if (grokDevinPreflight) {
      const preflight = await preflightAdapterEvents(
        (async function* () { yield* runTurnEvents; })(), undefined, { honorReady: false },
      );
      const refusal = grokRateLimitResponse(preflight);
      if (refusal) return refusal;
    }
    if (codexAppServerStart) {
      const refusal = codexAppServerStartResponse(await preflightAdapterEvents(
        (async function* () { yield* runTurnEvents; })(), undefined, { honorReady: false },
      ));
      if (refusal) return refusal;
    }
    let events: AdapterEvent[];
    // LOCAL PATCH (runturn-websearch): same exclusion as the streaming branch —
    // a search-aware retry runs inside runTurnWebSearchLoop, not the raw guard.
    if (emptyCompletionGuardEnabled && !wsPlan) {
      events = [];
      for await (const event of guardEmptyCompletionEventStream({
        firstEvents: (async function* () { yield* runTurnEvents; })(),
        continuation: runTurnRetrySource,
      })) events.push(event);
    } else {
      events = runTurnEvents;
    }
    // This collector outlives each search iteration, including live-output
    // events that the loop no longer owns. Keep its lease until JSON is built.
    let searchOutputBytes = 0;
    try {
      // LOCAL PATCH (runturn-websearch): buffered path runs the same interception
      // loop; iterations dispatch through the same attempt body on fresh queues.
      if (wsPlan) {
        const searched: AdapterEvent[] = [];
        let retainedReplayUnsafe = false;
        for await (const event of runTurnWebSearchLoop(
          (async function* () { yield* events; })(),
          {
            parsed,
            plan: wsPlan,
            dispatchSidecarSend: sendBudgetState.dispatchSidecarSend,
            translatorBudget,
            emptyCompletionRetry: emptyCompletionGuardEnabled,
            forwardProvider: wsPlan.forwardSidecar?.provider,
            forwardHeaders: wsPlan.forwardSidecar?.headers ?? requestState.selectedForwardHeaders,
            ...(wsPlan.exaConfigured ? { exaApiKey: config.webSearchSidecar?.exaApiKey } : {}),
            recordSidecarOutcome: wsPlan.forwardSidecar?.recordOutcome,
            abortSignal: runTurnAbort.signal,
            dispatch: dispatchSearchIteration,
          },
        )) {
          if (event.type === "heartbeat") {
            if (!event.replayUnsafe || retainedReplayUnsafe) continue;
            retainedReplayUnsafe = true;
          }
          if (event.type === "error" && event.code === "translation_buffer_limit") runTurnAbort.abort();
          const bytes = jsonUtf8Bytes(event) + 1;
          translatorBudget.chargeRetained(bytes, { kind: "retained_collectors" });
          searchOutputBytes += bytes;
          searched.push(event);
        }
        events = searched;
      }
      events = guardEmptyToolCatalogEvents(events, clientToolCatalog, translatorBudget);
      if (options.comboAttempt) {
        const firstMeaningfulIndex = events.findIndex(event => event.type !== "heartbeat");
        const firstMeaningful = firstMeaningfulIndex === -1 ? undefined : events[firstMeaningfulIndex];
        // Same boundary as the streaming preflight: a replay-unsafe heartbeat means the adapter
        // already ran a local side effect, so an undeclared tool call or error after it keeps the bridge's
        // fail-closed refusal instead of becoming a hop that sends the turn to another target.
        // Fail closed: any replay-unsafe heartbeat anywhere in the buffered turn disables replaying
        // undeclared tools or zero-output token-limit terminals.
        const replayUnsafe = events.some(event => event.type === "heartbeat" && event.replayUnsafe === true);
        const sawContent = events.some(isContentEvent);
        const terminalEvent = [...events].reverse().find(event => event.type === "done" || event.type === "incomplete");
        const zeroOutputLimit = (!sawContent || routedCompaction) && terminalEvent
          ? classifyZeroOutputTokenLimit(terminalEvent, { allowCompactionWithContent: routedCompaction })
          : undefined;
        const classifiedError = !replayUnsafe
          ? (zeroOutputLimit ?? (firstMeaningful ? classifyUndeclaredFirstTool(firstMeaningful) : undefined))
          : undefined;
        if (!firstMeaningful || firstMeaningful.type === "error" || classifiedError) {
          if (classifiedError?.usage) transportState.bindKeyUsageFromBridge(classifiedError.usage);
          const classified = adapterFailureFromEvent(classifiedError ?? (firstMeaningful?.type === "error"
            ? firstMeaningful
            : { type: "error", status: 502, message: "Adapter ended before producing a response" }));
          const storageRefusal = firstMeaningful?.type === "error" && firstMeaningful.code === SPEND_LEDGER_STORAGE_UNAVAILABLE_CODE;
          const failure = formatErrorResponse(storageRefusal ? 503 : classified.httpStatus,
            storageRefusal ? SPEND_LEDGER_STORAGE_UNAVAILABLE_CODE : classified.error.type,
            redactSecretString(classified.error.message), {
              code: classified.error.code, classified: true,
              upstreamCode: classifiedError?.code ?? (firstMeaningful?.type === "error" ? firstMeaningful.code : null) ?? null,
            });
          if (replayUnsafe) markResponseNonReplayable(failure);
          // The buffered path builds the same event-only 413 as the streaming preflight above.
          if (failure.status === 413) markRewrittenUpstreamError(failure);
          return failure;
        }
      }
      let providerState: OcxProviderContinuationState | undefined;
      const json = buildResponseJSON(events, parsed._responseModelId ?? parsed.modelId, {
        translatorBudget,
        replayCacheScope: parsed._reasoningReplayScope,
        hideThinkingSummary: parsed.options.hideThinkingSummary,
        chatRawReasoningVisible: options.chatRawReasoningVisible,
        hideRawReasoning: parsed.options.hideRawReasoning,
        rawReasoningAsSummary: parsed.options.rawReasoningAsSummary,
        toolNsMap,
        declaredToolNames,
        enforceDeclaredToolNames,
        comboAttempt: options.comboAttempt,
        escapeMemoryCitationTags: enforceDeclaredToolNames,
        toolParameterSchemas,
        freeformToolNames,
        bareCustomToolNames,
        toolSearchToolNames,
        ...(routedCompaction ? { compaction: true, compactionRetention: parsed._compactionRetention } : {}),
        completeOnMaxOutputTokens: config.completeOnMaxOutputTokens === true && enforceDeclaredToolNames,
        textFormat: parsed.options.textFormat,
        onProviderState: state => { providerState = state; },
        onUsage: usage => {
          transportState.bindKeyUsageFromBridge(usage);
        },
      });
      if (!routedCompaction) {
        rememberKiroDeliveredFinalAnswer(transportState.adapter.name, json);
        rememberResponseState(
          parsed._rawBody,
          json,
          continuationStateForResponse(providerState),
          {
            ...responseStateOptions(adapterNeedsForcedContinuation(transportState.adapter.name)),
            retainForToolContinuation: adapterNeedsToolCallContinuation(transportState.adapter.name),
          },
        );
      }
      // #1926 gap 2: the buffered path queued its signature persists inside
      // buildResponseJSON; bound the durability window before the JSON becomes
      // externally visible.
      await awaitThoughtSignatureDurability();
      if (adapterResponseReachedServingTerminal(events, json)) {
        commitReasoningReplayServingRoute();
      }
      notifyResponseComplete(json);
      delivery?.translated(json);
      const body = JSON.stringify(json);
      const response = new Response(delivery ? delivery.track(new Response(body).body!) : body, {
        status: (json.error as OcxErrorPayload | undefined)?.code === SPEND_LEDGER_STORAGE_UNAVAILABLE_CODE ? 503 : 200,
        headers: { "Content-Type": "application/json" },
      });
      bodyOwnsDelivery = true;
      runTurnAdapterSseResponses.add(response);
      return response;
    } catch (error) {
      if (!isTranslatorBudgetExceededError(error)) throw error;
      runTurnAbort.abort();
      return formatErrorResponse(502, "upstream_error", "upstream translation buffer exceeded the safe limit", {
        code: "translation_buffer_limit",
      });
    } finally {
      translatorBudget.releaseRetained(searchOutputBytes, { kind: "retained_collectors" });
    }
    } finally {
      if (!bodyOwnsDelivery) delivery?.finish(false);
      // The buffered turn ends inside this function, so its every exit —
      // JSON response, combo failure, or thrown error — hands the lease back.
      releaseSearchProbeLease();
    }
}
