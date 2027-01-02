import { credentialRecoveryStatus } from "../request-log-attempt-recovery";
import { sealCredentialRefusal } from "../credential-recovery-attempt";
import { providerAffinityGenerationIsCurrent } from "../../providers/api-key-selection";
import { bindAnthropicRejectionResponse } from "../../adapters/anthropic-rejection-memo";
import { hostedAdvisorCredentials } from "../../adapters/anthropic/advisor-tool";
import { deferPhysicalSendReporter } from "./deferred-send-reporter";
import { responsesSpendTarget } from "./request-spend-target";
import { adapterResponseSpendObserver, bindAdapterResponseSpend } from "./request-spend";
import { anthropicRefusalCredentialChanged, rotateAnthropicAccountOnResponseForInstance } from "../../oauth/anthropic-account-refusal";
import { classifyAnthropic429, hasExplicitAnthropicWindowRejection } from "../../oauth/anthropic-rate-limit-policy";
import { responsesTimeoutProvider, type ResponsesRequestContext } from "./core-options";
import type { PreparedResponsesRequest } from "./request-prepare";
import type { ResponsesTransport } from "./request-transport";
import type { ResponsesSidecarAuth } from "./request-sidecar-auth";
import type { ResponsesSendBudget } from "./request-send-budget";
import type { AdapterExchange } from "./adapter-dispatch";
import type { OcxParsedRequest, AdapterEvent, OcxUsage } from "../../types";
import type { AttemptRecoveryKind } from "../../usage/log";
import type { AdapterRequest } from "../../adapters/base";
import {
} from "../request-log";
import { noteAttemptRecoveryWithheld } from "../request-log";
import { withProviderRequestSlot } from "../../providers/request-pacing";
import { providerFetch } from "./provider-fetch";
import { fetchWithHeaderTimeout } from "./header-timeout";
import { safeHostLabel } from "./upstream-host";
import { isLocalUpstream } from "../../lib/local-upstream";
import {
  transientRetryPolicyFor,
  rateLimitRetryDelayMs,
  hasKeyPoolFailover,
  rotateProviderTransportOn429,
} from "../../providers/key-failover";
import { fetchWithTransientRetry, fetchWithResetRetry, applyUpstreamRecoveryInit, isAutomaticReplayBlocked, hasUpstreamReplayRefusal, observedReplayRefusalCode, isSameTargetRetryHold, prepareSameTarget429Wait, hasExplicitClientReplayVeto, SendBudgetExhaustedError, errorDestinationLabel } from "../../lib/upstream-retry";
import { unwrapUpstreamRetryEvidenceError } from "../../codex/auth-context";
import { AdmissionModelDeniedError } from "../admission-model-scope";
import { redactSecretString } from "../../lib/redact";
import { useRemainingReviewSlot } from "../inference/context";
import { resolveWireProtocolOverride } from "../adapter-resolve";
import { bindRouteReasoningReplayScope } from "./core-replay";
import { anthropicRoutingFor, formatAnthropicProviderForLog } from "../../oauth/anthropic-routing";
import {
  hasEligibleGenericOAuthFailoverTarget,
  isGenericOAuthFailoverEnabled,
  rotateGenericOAuthAccountOn429,
  rotateGenericOAuthAccountOnRefusal,
  quarantineKiroSuspendedAccount,
  failoverAccountSnapshot,
} from "../../oauth/generic-account-failover";
import { classifyKiroRefusal } from "../../adapters/kiro-refusal";
import { noteKiroMonthlyRefusal } from "../../providers/kiro-usage";
import { persistKiroAccountState } from "../../providers/kiro-account-state-disk";
import { shouldAttemptImageTierRetry } from "../image-retry";
import { readDisplaySafeErrorText } from "./core-errors";
import {
  readResponseBodyWithInactivity,
  readResponseStreamWithInactivity,
  ResponseBodyInactivityError,
} from "../../lib/response-body-inactivity";
import { providerStallTimeoutSec, resolveStallTimeoutMs } from "../../stall-timeout";
import { guardTerminalEventStream } from "./terminal-guard";
import { releaseSettledRequestBody } from "./adapter-send";
import { continuationErrorEvent, continuationHttpFailure, projectContinuationFailure } from "./continuation-failures";

/** One responsibility of the Responses request pipeline; state owners are explicit. */
export function createAdapterContinuations(
  requestContext: Pick<ResponsesRequestContext, "options" | "logCtx" | "config">,
  requestState: Pick<
    PreparedResponsesRequest,
    | "route"
    | "selectedForwardHeaders"
    | "translatorBudget"
    | "inboundWire"
    | "parsed"
  >,
  transportState: Pick<
    ResponsesTransport,
    | "activeAdapter"
    | "sameTargetRequest"
    | "sameTargetParsed"
    | "sameTargetToken"
    | "transportToken"
    | "imageTierBias"
    | "oauthDispatch"
    | "invalidateSameTargetRequest"
    | "resolveSelectionAdapter"
    | "resolveCopilotSelection"
    | "anthropicInstance"
    | "currentAnthropicRouteDecision"
    | "anthropicRouteDecision"
    | "anthropicPoolAccountId"
    | "anthropicPoolFailovers"
    | "triedAnthropicAccountIds"
    | "anthropicSessionKey"
    | "commitResolvedOAuthSelection"
    | "genericFailoverAccountId"
    | "genericFailovers"
    | "genericFailoverLimit" | "anthropicFailoverLimit" | "anthropicProvenWindowFailoverLimit"
    | "applyFailoverSnapshot"
    | "replayOAuthCredentialSnapshot"
    | "commitAdapterAttemptSend" | "createCredentialReplayAttempt" | "isCurrentInferenceResponse" | "noteAttemptMissingCharge"
  >,
  sidecarState: Pick<ResponsesSidecarAuth, "routedCompaction">,
  sendBudgetState: Pick<
    ResponsesSendBudget,
    | "adapterDispatchBudget"
    | "noteAdapterPhysicalSend"
    | "noteAdapterRecoveryWithheld"
    | "remainingTransientSendBudget"
    | "adapterSendBudget"
    | "transientSendReporter"
    | "reserveCredentialHop"
    | "pendingHopPermit"
    | "sendBudgetExhausted"
  >,
  adapterExchange: Pick<
    AdapterExchange,
    | "upstream"
    | "connectMs"
    | "rateLimitPolicy"
    | "rateLimitRetries"
    | "stallTimeoutMs"
    | "localUpstream"
    | "thinkingSignatureRecovery"
   >,
) {
  // A request-local symbol survives event spreads without being serialized or forgeable by a provider.
  const continuationBodyStall = Symbol("continuation-body-stall");
  const { options, logCtx, config } = requestContext;
  const {
    oauthDispatch,
    invalidateSameTargetRequest,
    resolveSelectionAdapter,
    anthropicInstance,
    currentAnthropicRouteDecision,
    anthropicSessionKey,
    commitResolvedOAuthSelection,
    applyFailoverSnapshot,
  } = transportState;
  const { route, translatorBudget, inboundWire, parsed } = requestState;
  const { routedCompaction } = sidecarState;
  const { upstream, connectMs, rateLimitPolicy, stallTimeoutMs } = adapterExchange;
  const {
    adapterDispatchBudget,
    noteAdapterPhysicalSend,
    noteAdapterRecoveryWithheld,
    remainingTransientSendBudget,
    transientSendReporter,
    reserveCredentialHop,
    sendBudgetExhausted,
  } = sendBudgetState;

  const continuationFailureEvent = (error: unknown) => options.abortSignal?.aborted || upstream.signal.aborted
    ? { type: "error" as const, message: "client closed request during terminal continuation", status: 499 }
    : continuationErrorEvent(error, logCtx, !!options.providerPersistent);

  // Anthropic browser markers still need the guard when announcement re-asks are disabled.
  const terminalGuardEnabled = (transportState.activeAdapter.name === "anthropic"
      || (transportState.activeAdapter.name === "openai-chat" && route.provider.terminalContinuationGuard === true))
    && !options.comboAttempt && !routedCompaction;
  let continuationReplayVetoed = false;
  // Sends across every continuation of this request, so each guard can tell a leg that reached
  // the provider from one refused while it was being built or paced.
  let continuationSendCount = 0;
  const continuationSends = (): number => continuationSendCount;
  const observeContinuationResponse = (response: Response): void => {
    continuationReplayVetoed ||= isAutomaticReplayBlocked(response);
  };
  /** One bounded re-ask for an Anthropic end_turn without a tool call. A failure is an in-stream error, so the
   * client never sees a second hidden HTTP response or an unbounded retry loop. */
  const fetchTerminalGuardContinuation = async function* (
    nextParsed: OcxParsedRequest,
    initialRecoveryKind?: AttemptRecoveryKind,
    // Ordinary terminal continuations have already delivered output; empty retries opt in.
    allowAccountRefusal = false,
  ): AsyncGenerator<AdapterEvent> {
    if (continuationReplayVetoed) {
      yield { type: "error", status: 502, message: "The provider declined further automatic recovery.", retryable: false };
      return;
    }
    // Without a reading the full reservation stays. Messages always reports one, so a gap there is a fault.
    if (options.providerPersistent && sendBudgetState.adapterSendBudget?.spendEnforced
      && !logCtx.spendTracker?.settleBeforeVerification?.() && options.providerPersistent.signed) {
      yield { type: "error", status: 500, code: "provider_persistent_stopped", retryable: false,
        message: "OpenCodex Persistent: cannot confirm checkpoint accounting" };
      return;
    }
    if (options.providerPersistent?.isRevisedAnswerReview(nextParsed)) useRemainingReviewSlot(sendBudgetState.adapterSendBudget);
    let response: Response | undefined;
    let refusalPendingReplay: Response | undefined;
    let replaySetupFailed = false;
    // Refused account's request attribution, restored when its replacement fails before sending.
    let refusalAttribution: { provider: string; label?: string; ordinal?: number; sends?: number;
      attemptLabel?: NonNullable<typeof logCtx.activeAttempt>["accountLogLabel"] } | undefined;
    const captureRefusalAttribution = () => {
      const attempt = logCtx.activeAttempt;
      refusalAttribution = { provider: logCtx.provider, label: logCtx.accountLogLabel, ordinal: attempt?.ordinal,
        sends: attempt?.sendCount, attemptLabel: attempt?.accountLogLabel };
    };
    // One-shot recovery label for the next top-of-loop continuation send after a failover rotation.
    let nextContinuationRecoveryKind: AttemptRecoveryKind | undefined = initialRecoveryKind;
    /** A build failure surfaces in-stream, because the main body is already streaming. */
    const currentContinuationRequest = async (): Promise<AdapterRequest> => {
      if (transportState.sameTargetRequest !== undefined && transportState.sameTargetParsed === nextParsed && transportState.sameTargetToken === transportState.transportToken) {
        return transportState.sameTargetRequest;
      }
      const continuationRequest = await transportState.activeAdapter.buildRequest(nextParsed, {
        headers: requestState.selectedForwardHeaders,
        providerName: route.providerName,
        translatorBudget,
        abortSignal: upstream.signal,
        ...(transportState.imageTierBias > 0 ? { imageTierBias: transportState.imageTierBias } : {}),
      });
      transportState.sameTargetRequest = continuationRequest;
      transportState.sameTargetParsed = nextParsed;
      transportState.sameTargetToken = transportState.transportToken;
      return continuationRequest;
    };
    /** Build and send one terminal-guard continuation. The rebuild is deterministic for the same parsed request. */
    const fetchContinuation = async (
      recoveryKind: AttemptRecoveryKind | undefined, onPhysicalSend: () => void,
    ): Promise<Response> => {
      const replay = recoveryKind && credentialRecoveryStatus(recoveryKind) !== undefined && response && logCtx.activeAttempt?.sendCount
        ? transportState.createCredentialReplayAttempt(response.status, recoveryKind) : undefined;
      const builtContinuationRequest = await currentContinuationRequest();
      const continuationEstimate = builtContinuationRequest.usageLog?.inputTokens;
      const commit = (physicalRecovery?: AttemptRecoveryKind): void => {
        const adapter = transportState.activeAdapter.name;
        if (replay) replay(builtContinuationRequest, adapter, physicalRecovery);
        else transportState.commitAdapterAttemptSend(builtContinuationRequest, adapter, physicalRecovery ?? recoveryKind);
      };
      try {
        if (transportState.activeAdapter.fetchResponse) {
          let published = false;
          const publish = (): void => {
            if (published) return;
            commit();
            published = true;
          };
          const producer = adapterDispatchBudget?.beginSpendProducer?.();
          try {
          return await withProviderRequestSlot(route.providerName, route.provider, nextParsed.modelId, upstream.signal, pacingSlot =>
            transportState.activeAdapter.fetchResponse!(builtContinuationRequest, {
              kiroPreferAccountFailover: route.providerName === "kiro" && isGenericOAuthFailoverEnabled(config, "kiro"),
              abortSignal: upstream.signal,
              timeoutMs: route.provider.authMode === "forward" ? connectMs : 0,
              ...(options.providerPersistent ? { maxAttempts: 1 } : {}),
              sendBudget: adapterDispatchBudget,
              onPhysicalSend: send => {
                if (transportState.activeAdapter.reportsPhysicalSends) {
                  publish();
                  onPhysicalSend();
                }
                noteAdapterPhysicalSend(continuationEstimate, send);
              },
              onRecoveryWithheld: noteAdapterRecoveryWithheld,
              stream: nextParsed.stream,
              executor: providerFetch(route.provider, options.codexWsRuntimeIdentity, {
                pacingSlotAcquired: true,
                pacingSlot,
                dispatchOverride: oauthDispatch(builtContinuationRequest, nextParsed, "adapter", true),
                onPhysicalDispatch: () => {
                  publish();
                  if (!transportState.activeAdapter.reportsPhysicalSends) onPhysicalSend();
                },
                providerName: route.providerName,
                modelId: nextParsed.modelId,
              }),
            }));
          } finally { producer?.close(); }
        }
        // Same #1851 scope guard as the initial send: transient-5xx retry only for direct
        // Google AI Studio; every other adapter keeps reset-only semantics here.
        const continuationTransientPolicy = options.providerPersistent ? null : transientRetryPolicyFor(route.provider);
        const fetchContinuationWithRetryPolicy = (route.provider.adapter === "google" || continuationTransientPolicy)
          ? fetchWithTransientRetry
          : fetchWithResetRetry;
        const continuationReporter = transientSendReporter();
        const countsContinuationSends = options.providerPersistent || continuationTransientPolicy || anthropicInstance || sendBudgetState.adapterSendBudget?.spendEnforced;
        const deferredContinuation = countsContinuationSends && (options.providerPersistent || hostedAdvisorCredentials.has(builtContinuationRequest)
          || ((continuationTransientPolicy || sendBudgetState.adapterSendBudget?.spendEnforced)
            && route.providerName === "github-copilot" && route.provider.authMode !== "forward"))
          ? deferPhysicalSendReporter(continuationReporter) : undefined;
        const continuationResponse = await fetchContinuationWithRetryPolicy(
          recovery => {
            sendBudgetState.adapterSendBudget?.startRequest?.(responsesSpendTarget(logCtx, route.providerName));
            return fetchWithHeaderTimeout(
              builtContinuationRequest.url,
              applyUpstreamRecoveryInit({
                method: builtContinuationRequest.method,
                headers: builtContinuationRequest.headers,
                body: builtContinuationRequest.body,
              }, recovery),
              upstream.signal,
              route.provider.authMode === "forward" ? connectMs : 0,
              nextParsed.stream,
              providerFetch(route.provider, options.codexWsRuntimeIdentity, {
                dispatchOverride: oauthDispatch(builtContinuationRequest, nextParsed, "adapter", true),
                onPhysicalDispatch: () => {
                  if (deferredContinuation && !deferredContinuation.beforeDispatch()) throw new SendBudgetExhaustedError(errorDestinationLabel(builtContinuationRequest.url));
                  commit(recovery);
                  onPhysicalSend();
                },
                providerName: route.providerName,
                modelId: nextParsed.modelId,
              }),
            );
          },
          {
            abortSignal: upstream.signal,
            label: safeHostLabel(builtContinuationRequest.url),
            // Same request-scoped budget as the initial send and the 429/rotation refetches:
            // a terminal-guard continuation is another leg of ONE request, so handing it a
            // fresh `attempts` would let one request exceed the configured total-send ceiling.
            ...(countsContinuationSends
              ? {
                attempts: Math.min(continuationTransientPolicy?.attempts ?? 1,
                  remainingTransientSendBudget(continuationTransientPolicy?.attempts ?? 1)
                    + (sendBudgetState.pendingHopPermit ? 1 : 0)),
                onSendsConsumed: deferredContinuation?.report ?? continuationReporter,
              }
              : {}),
          },
        );
        if (nextParsed._anthropicImageOwner && sendBudgetState.adapterSendBudget?.spendEnforced) {
          bindAdapterResponseSpend(continuationResponse, continuationReporter.recordUsage);
        }
        return continuationResponse;
      } finally {
        builtContinuationRequest.releaseBodyObservation?.();
      }
    };
    let unmeteredRecheck: ((usage: null) => void) | undefined;
    const fetchObservedContinuation = async (recoveryKind?: AttemptRecoveryKind): Promise<Response> => {
      let physicalSends = 0;
      let responseCanReportUsage = false;
      try {
        const current = await fetchContinuation(recoveryKind, () => { physicalSends++; continuationSendCount++; });
        await hasUpstreamReplayRefusal(current, upstream.signal, { requireCompleteBody: true });
        observeContinuationResponse(current);
        responseCanReportUsage = current.ok && (!options.providerPersistent || current.body !== null);
        return current;
      } finally {
        // Only the response handed to the parser can contribute usage. Local failures that
        // never dispatched leave the preceding charge intact.
        if (physicalSends > Number(responseCanReportUsage)) transportState.noteAttemptMissingCharge();
        // A checkpoint reading must never settle a dispatched recheck.
        if (options.providerPersistent && physicalSends > 0) {
          const record = logCtx.spendTracker?.captureRoutedSendUsage?.();
          if (responseCanReportUsage) unmeteredRecheck = record;
          else record?.(null);
        }
      }
    };
    while (true) {
      try {
        const recoveryKind = nextContinuationRecoveryKind;
        nextContinuationRecoveryKind = undefined;
        response = await fetchObservedContinuation(recoveryKind);
        if (options.providerPersistent) break;
        bindAnthropicRejectionResponse(transportState.sameTargetRequest, response);
        if (initialRecoveryKind === "empty-completion" && !isAutomaticReplayBlocked(response) && await adapterExchange.thinkingSignatureRecovery.prepareHttp(
          response, transportState.activeAdapter.name, nextParsed,
        )) {
          try { void response.body?.cancel().catch(() => {}); } catch { /* closed */ }
          invalidateSameTargetRequest();
          response = await fetchObservedContinuation("opaque-blob-rejection");
        }
        if (refusalPendingReplay) {
          try { void refusalPendingReplay.body?.cancel().catch(() => {}); } catch { /* already closed */ }
          refusalPendingReplay = undefined;
          sendBudgetState.pendingHopPermit = undefined;
        }
      } catch (error) {
        if (refusalPendingReplay && !options.abortSignal?.aborted && !upstream.signal.aborted) {
          sendBudgetState.pendingHopPermit?.release();
          sendBudgetState.pendingHopPermit = undefined;
          response = refusalPendingReplay;
          refusalPendingReplay = undefined;
          replaySetupFailed = true;
          const attempt = logCtx.activeAttempt;
          // Same attempt and send count: the replacement never dispatched, so the refusal stays the refused account's.
          if (attempt && refusalAttribution && attempt.ordinal === refusalAttribution.ordinal && attempt.sendCount === refusalAttribution.sends) {
            logCtx.provider = refusalAttribution.provider;
            if (refusalAttribution.label === undefined) delete logCtx.accountLogLabel;
            else logCtx.accountLogLabel = refusalAttribution.label;
            if (refusalAttribution.attemptLabel === undefined) delete attempt.accountLogLabel;
            else attempt.accountLogLabel = refusalAttribution.attemptLabel;
          }
        } else {
          if (refusalPendingReplay) {
            sendBudgetState.pendingHopPermit?.release();
            sendBudgetState.pendingHopPermit = undefined;
            try { void refusalPendingReplay.body?.cancel().catch(() => {}); } catch { /* closed */ }
          }
          yield continuationFailureEvent(error); return;
        }
      }

      // Same-target 429 wait-and-retry (opt-in `retryOn429`) before key/account failover:
      // a primary-key rate-limit blip replays on the SAME key, matching the main recovery
      // loop; only after the attempts are exhausted does the continuation fail over.
     while (
       response.status === 429
        && transportState.isCurrentInferenceResponse(response)
        && !replaySetupFailed
        // A synthesized replay refusal is not a rate limit; replaying the continuation on
        // it would re-send a turn whose first send may already have been processed.
        && !isAutomaticReplayBlocked(response) && !isSameTargetRetryHold(response)
       && rateLimitPolicy !== null && providerAffinityGenerationIsCurrent(config, route.providerName, route.provider)
        && adapterExchange.rateLimitRetries < rateLimitPolicy.attempts
        // The main recovery loop and the passthrough ladder both consult the shared remainder
        // here; this loop did not, so a request whose budget was already spent could still
        // same-key replay on a live stream. Checked BEFORE the wait below cancels the body, so
        // a refusal keeps the real upstream 429 -- status, Retry-After, quota evidence -- intact.
        && !sendBudgetExhausted()
      ) {
        adapterExchange.rateLimitRetries += 1;
        // Release unread body + heartbeat-fed wait via the shared same-target helper.
        const retryAfterHeader = response.headers.get("retry-after");
        try {
          yield* prepareSameTarget429Wait({
            body: response.body,
            // Listen on the upstream signal: once the SSE body is being streamed, a client
            // cancel aborts `upstream` through the bridge, and upstream is also linked from
            // options.abortSignal — so this covers both cancellation paths.
            signal: upstream.signal,
            delayMs: rateLimitRetryDelayMs(rateLimitPolicy, retryAfterHeader, Date.now()),
            heartbeatIntervalMs: Math.min(10_000, Math.max(250, stallTimeoutMs / 2)),
          });
        } catch {
          if (options.abortSignal?.aborted || upstream.signal.aborted) {
            yield { type: "error", message: "client closed request during terminal continuation", status: 499 };
          } else {
            yield { type: "error", message: "Provider continuation failed: retry wait interrupted" };
          }
          return;
        }
        // Client cancellation wins over any stale timer edge: re-check before dispatching the
        // replay so the continuation never starts work for a request the client abandoned.
        if (options.abortSignal?.aborted || upstream.signal.aborted) {
          yield { type: "error", message: "client closed request during terminal continuation", status: 499 };
          return;
        }
        try {
          response = await fetchObservedContinuation("rate-limit-429");
        } catch (error) {
          yield continuationFailureEvent(error); return;
        }
      }

      if (response.status === 429 && !transportState.isCurrentInferenceResponse(response)) break;
      if (response.status === 429 && !isAutomaticReplayBlocked(response) && hasKeyPoolFailover(route.provider)) {
        const rotated = rotateProviderTransportOn429(config, route.providerName, route.provider, {
          retryAfter: response.headers.get("retry-after"),
          now: Date.now(),
          attemptedKey: route.provider.apiKey,
          promptCacheKey: nextParsed.options.promptCacheKey,
        });
        if (rotated) {
          sealCredentialRefusal(logCtx, response.status, "key-429");
          try { void response.body?.cancel().catch(() => {}); } catch { /* already closed */ }
          route.provider = rotated;
          try { await transportState.resolveCopilotSelection(nextParsed); }
          catch (error) {
            yield continuationFailureEvent(error); return;
          }
          invalidateSameTargetRequest();
          transportState.activeAdapter = resolveSelectionAdapter(
            resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy),
            config.cacheRetention,
          );
          bindRouteReasoningReplayScope({
            parsed: nextParsed,
            providerName: route.providerName,
            provider: route.provider,
            adapterName: transportState.activeAdapter.name,
          });
          // Response persistence closes over the outer parsed request; keep its owner binding in
          // sync with the terminal-guard clone that builds the rotated continuation request.
          bindRouteReasoningReplayScope({
            parsed,
            providerName: route.providerName,
            provider: route.provider,
            adapterName: transportState.activeAdapter.name,
          });
          nextContinuationRecoveryKind = "key-429";
          continue;
        }
      }
     if (
       (response.status === 429 || response.status === 403 || response.status === 401)
       && anthropicInstance
       && transportState.anthropicPoolAccountId
        && !replaySetupFailed && !isAutomaticReplayBlocked(response)
      ) {
        const adapterOwnsDispatch = transportState.activeAdapter.fetchResponse !== undefined;
        const hop = reserveCredentialHop("auth-recovery", `${route.providerName}|${route.modelId}|continuation-anthropic-429`,
          !adapterOwnsDispatch);
        transportState.triedAnthropicAccountIds.add(transportState.anthropicPoolAccountId);
        let nextAccountId: string | null;
        try {
          nextAccountId = await rotateAnthropicAccountOnResponseForInstance(anthropicInstance, response, {
            config, accountId: transportState.anthropicPoolAccountId, sessionKey: anthropicSessionKey,
            model: route.modelId, requestKey: transportState, decision: transportState.anthropicRouteDecision, currentDecision: currentAnthropicRouteDecision, signal: upstream.signal,
            excludedAccountIds: transportState.triedAnthropicAccountIds,
            canRetry: hop.allowed && transportState.anthropicPoolFailovers < (
              response.status === 429 && hasExplicitAnthropicWindowRejection(response.headers)
                ? transportState.anthropicProvenWindowFailoverLimit
                : transportState.anthropicFailoverLimit
            ),
            allowAccountRefusal, allow429Recovery: allowAccountRefusal,
          });
        } catch (error) { hop.permit?.release(); throw error; }
        if (!nextAccountId) hop.permit?.release();
        if (nextAccountId) {
          captureRefusalAttribution();
          const recovery = response.status === 401 ? "oauth-401"
            : response.status === 403 ? "oauth-account-403" : "anthropic-oauth-429";
          const preserveSessionAffinity = response.status === 429
            && classifyAnthropic429(response.headers) === "request-scoped-unknown";
          try {
            const admitted = await commitResolvedOAuthSelection(
              await anthropicRoutingFor(anthropicInstance).getAnthropicPoolAccessSnapshot(nextAccountId),
              false,
              undefined,
              preserveSessionAffinity,
            );
            if (!admitted) throw new Error("OAuth selection changed during recovery");
            const changed = anthropicRefusalCredentialChanged(response, admitted);
            if (changed) sealCredentialRefusal(logCtx, response.status, recovery);
            transportState.anthropicPoolAccountId = admitted.accountId;
            transportState.anthropicPoolFailovers += 1;
            route.provider = { ...route.provider, apiKey: admitted.accessToken };
            invalidateSameTargetRequest();
            logCtx.provider = formatAnthropicProviderForLog(anthropicInstance, admitted.accountId, config);
            transportState.activeAdapter = resolveSelectionAdapter(
              resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy),
              config.cacheRetention,
            );
            // Rebind both the continuation clone and the outer request that persists the response.
            for (const requestParsed of [nextParsed, parsed]) {
              bindRouteReasoningReplayScope({
                parsed: requestParsed,
                providerName: route.providerName,
                provider: route.provider,
                adapterName: transportState.activeAdapter.name,
                oauthCredentialSnapshot: transportState.replayOAuthCredentialSnapshot,
              });
            }

            nextContinuationRecoveryKind = changed ? recovery : "rate-limit-429";
            sendBudgetState.pendingHopPermit = hop.permit;
            refusalPendingReplay = response;
            continue;
          } catch {
            hop.permit?.release();
            // fall through to emit continuation error below
          }
        }
      }
      // Generic OAuth rotation for the continuation loop. The streaming loop grew this arm with
      // #2568 and this one did not, so an xAI/Cursor/Kimi/Copilot/Antigravity/Nous continuation
      // 429 stayed terminal even with failover fully active -- the same class of divergence the
      // two sidecars already produced once. Request-local state is shared with the other arms so
      // the per-request bound cannot be silently re-armed by reaching a different loop.
      if (route.providerName === "kiro") {
     if (
       (response.status === 429 || response.status === 400 || response.status === 403)
       && transportState.genericFailoverAccountId
        && !isAutomaticReplayBlocked(response)
        && !replaySetupFailed
      ) {
        const refusal = classifyKiroRefusal(response.status,
          await readDisplaySafeErrorText(response.clone(), upstream.signal, ""));
        if (refusal.kind === "other") break;
        const sent = transportState.replayOAuthCredentialSnapshot;
        const monthlyCooldownMs = refusal.kind === "monthly_quota" && sent
          ? noteKiroMonthlyRefusal(sent.accountId, sent.generation, Date.now()) : undefined;
        if (monthlyCooldownMs !== undefined) persistKiroAccountState();
        if (refusal.kind === "suspended")
          quarantineKiroSuspendedAccount(transportState.genericFailoverAccountId, sent?.generation);
        if (transportState.genericFailovers >= transportState.genericFailoverLimit
          || !isGenericOAuthFailoverEnabled(config, "kiro")) break;
        // Intersection with the shared request budget. The continuation loop re-sends the
        // turn, so without this the per-request bound could be re-armed simply by reaching a
        // different loop -- which is the divergence the comment above already warns about.
        //
        // Who settles the reservation depends on who sends the replay (#4709). An adapter that
        // owns its ladder reserves once per physical send and would charge this replay twice;
        // the helper path reports it back instead, which is what `countedExternally` names.
        const adapterOwnsDispatch = transportState.activeAdapter.fetchResponse !== undefined;
        const hop = reserveCredentialHop(
          "auth-recovery",
          `${route.providerName}|${route.modelId}|continuation-oauth-429`,
          !adapterOwnsDispatch && transientRetryPolicyFor(route.provider) !== null,
        );
        const nextAccountId = hop.allowed
          ? rotateGenericOAuthAccountOnRefusal(
            config,
            route.providerName,
            transportState.genericFailoverAccountId,
            refusal.kind,
            response.headers.get("retry-after"),
            Date.now(),
            route.modelId,
            monthlyCooldownMs,
          )
          : null;
        // A roster quorum ignores cooldowns, so only attribute a budget refusal when the
        // non-mutating selector confirms that an alternate account could serve this model now.
        if (!hop.allowed && hasEligibleGenericOAuthFailoverTarget(
          route.providerName, transportState.genericFailoverAccountId, Date.now(), route.modelId,
        )) noteAttemptRecoveryWithheld(logCtx.activeAttempt, "rotation-send-budget");
        if (!nextAccountId) hop.permit?.release();
        if (nextAccountId) {
          sealCredentialRefusal(logCtx, response.status, "oauth-account-429");
          try {
            // The FULL snapshot through the shared helper, never a bare bearer: Antigravity
            // pairs an account-matched projectId with its token and Kiro carries routing
            // metadata, so a token-only swap would mix one account's credential with another's
            // routing data.
            const snapshot = await failoverAccountSnapshot(route.providerName, nextAccountId);
            captureRefusalAttribution();
            const applied = await applyFailoverSnapshot(snapshot, nextParsed);
            if (!applied) hop.permit?.release();
            if (applied) {
              transportState.genericFailovers += 1;
              invalidateSameTargetRequest();
              transportState.activeAdapter = resolveSelectionAdapter(
                resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy),
                config.cacheRetention,
              );
              bindRouteReasoningReplayScope({
                parsed: nextParsed,
                providerName: route.providerName,
                provider: route.provider,
                adapterName: transportState.activeAdapter.name,
                oauthCredentialSnapshot: transportState.replayOAuthCredentialSnapshot,
              });
              // Response persistence closes over the outer parsed request; keep its owner binding in
              // sync with the terminal-guard clone that builds the rotated continuation request.
              bindRouteReasoningReplayScope({
                parsed,
                providerName: route.providerName,
                provider: route.provider,
                adapterName: transportState.activeAdapter.name,
                oauthCredentialSnapshot: transportState.replayOAuthCredentialSnapshot,
              });

              // The replay goes out on the next iteration. An adapter that owns its ladder
              // reserves for that send itself, so hand this reservation down rather than let it
              // take a second one for the same replay. A helper-routed replay carries the
              // same permit so its reporter settles only this booking.
              sendBudgetState.pendingHopPermit = hop.permit;
              nextContinuationRecoveryKind = "oauth-account-429";
              refusalPendingReplay = response;
              continue;
            }
          } catch {
            // Everything in this try runs before the replay: the send happens on the next
            // iteration, after `continue`. A throw here therefore leaves a reservation that
            // never dispatched, and holding it would refuse a later recovery in this same
            // request for a send that never left the process.
            hop.permit?.release();
            // fall through to emit continuation error below
          }
        }
      }
      } else {
     if (
       response.status === 429
       && transportState.genericFailoverAccountId
        && !isAutomaticReplayBlocked(response)
       && transportState.genericFailovers < transportState.genericFailoverLimit
        && isGenericOAuthFailoverEnabled(config, route.providerName)
      ) {
        // Intersection with the shared request budget. The continuation loop re-sends the
        // turn, so without this the per-request bound could be re-armed simply by reaching a
        // different loop -- which is the divergence the comment above already warns about.
        //
        // Who settles the reservation depends on who sends the replay (#4709). An adapter that
        // owns its ladder reserves once per physical send and would charge this replay twice;
        // the helper path reports it back instead, which is what `countedExternally` names.
        const adapterOwnsDispatch = transportState.activeAdapter.fetchResponse !== undefined;
        const hop = reserveCredentialHop(
          "auth-recovery",
          `${route.providerName}|${route.modelId}|continuation-oauth-429`,
          !adapterOwnsDispatch && transientRetryPolicyFor(route.provider) !== null,
        );
        const nextAccountId = hop.allowed
          ? rotateGenericOAuthAccountOn429(
            config,
            route.providerName,
            transportState.genericFailoverAccountId,
            response.headers.get("retry-after"),
            Date.now(),
            route.modelId,
          )
          : null;
        // A roster quorum ignores cooldowns, so only attribute a budget refusal when the
        // non-mutating selector confirms that an alternate account could serve this model now.
        if (!hop.allowed && hasEligibleGenericOAuthFailoverTarget(
          route.providerName, transportState.genericFailoverAccountId, Date.now(), route.modelId,
        )) noteAttemptRecoveryWithheld(logCtx.activeAttempt, "rotation-send-budget");
        if (!nextAccountId) hop.permit?.release();
        if (nextAccountId) {
          sealCredentialRefusal(logCtx, response.status, "oauth-account-429");
          try { void response.body?.cancel().catch(() => {}); } catch { /* already closed */ }
          try {
            // The FULL snapshot through the shared helper, never a bare bearer: Antigravity
            // pairs an account-matched projectId with its token and Kiro carries routing
            // metadata, so a token-only swap would mix one account's credential with another's
            // routing data.
            const snapshot = await failoverAccountSnapshot(route.providerName, nextAccountId);
                transportState.genericFailovers += 1;
            const applied = await applyFailoverSnapshot(snapshot, nextParsed);
            if (!applied) hop.permit?.release();
            if (applied) {
              invalidateSameTargetRequest();
              transportState.activeAdapter = resolveSelectionAdapter(
                resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy),
                config.cacheRetention,
              );
              bindRouteReasoningReplayScope({
                parsed: nextParsed,
                providerName: route.providerName,
                provider: route.provider,
                adapterName: transportState.activeAdapter.name,
                oauthCredentialSnapshot: transportState.replayOAuthCredentialSnapshot,
              });
              // Response persistence closes over the outer parsed request; keep its owner binding in
              // sync with the terminal-guard clone that builds the rotated continuation request.
              bindRouteReasoningReplayScope({
                parsed,
                providerName: route.providerName,
                provider: route.provider,
                adapterName: transportState.activeAdapter.name,
                oauthCredentialSnapshot: transportState.replayOAuthCredentialSnapshot,
              });

              // The replay goes out on the next iteration. An adapter that owns its ladder
              // reserves for that send itself, so hand this reservation down rather than let it
              // take a second one for the same replay. A helper-routed replay carries the
              // same permit so its reporter settles only this booking.
              sendBudgetState.pendingHopPermit = hop.permit;
              nextContinuationRecoveryKind = "oauth-account-429";
              continue;
            }
          } catch (error) {
            // Everything in this try runs before the replay: the send happens on the next
            // iteration, after `continue`. A throw here therefore leaves a reservation that
            // never dispatched, and holding it would refuse a later recovery in this same
            // request for a send that never left the process.
            hop.permit?.release();
            if (unwrapUpstreamRetryEvidenceError(error) instanceof AdmissionModelDeniedError) {
              yield continuationFailureEvent(error);
              return;
            }
            // Other negotiation failures preserve the original provider refusal.
          }
        }
      }
      }
      if (!isAutomaticReplayBlocked(response) && shouldAttemptImageTierRetry({
        status: response.status,
        adapterName: transportState.activeAdapter.name,
        parsed: nextParsed,
        alreadyAttempted: transportState.imageTierBias > 0,
      })) {
        transportState.imageTierBias = 1;
        invalidateSameTargetRequest();
        try { void response.body?.cancel().catch(() => {}); } catch { /* already closed */ }
        nextContinuationRecoveryKind = "image-413";
        continue;
      }
      break;
    }

    if (!response.ok) {
      options.providerPersistent?.noteFailure(response);
      yield await continuationHttpFailure(response, logCtx, route.providerName, upstream.signal);
      return;
    }
    const projectFailure = (event: AdapterEvent, current: Response) => projectContinuationFailure(event, current, logCtx, options.providerPersistent !== undefined);
    let parsingResponse = response;
    try {
      // Each successful continuation owns a fresh pending-read deadline and an abort
      // listener that can cancel its reader even while the parser holds the body lock.
      // The shared signal is not aborted on timeout: this generator must still emit
      // the error that the already-live Responses bridge turns into a terminal.
      const parse = async function* (current: Response): AsyncGenerator<AdapterEvent> {
        parsingResponse = current;
        const bodyInactivityMs = resolveStallTimeoutMs(providerStallTimeoutSec(config, responsesTimeoutProvider(options, route.provider)), { localUpstream: isLocalUpstream(transportState.sameTargetRequest?.url ?? route.provider.baseUrl) });
        if (!current.ok) {
          yield projectFailure(await adapterExchange.thinkingSignatureRecovery.projectHttpFailure(current, upstream.signal), current);
          return;
        }
        if (!nextParsed.stream && !transportState.activeAdapter.parseResponse) {
          try { void current.body?.cancel().catch(() => {}); } catch { /* closed */ }
          yield { type: "error", message: "Provider continuation does not support response parsing" };
          return;
        }
        const observeSpend = adapterResponseSpendObserver(current);
        const events = nextParsed.stream
          ? readResponseStreamWithInactivity(current, upstream.signal, bodyInactivityMs,
            guarded => transportState.activeAdapter.parseStream(guarded, translatorBudget, logCtx.activeTierMetadata, { providerPersistent: nextParsed._providerPersistent }))
          : await readResponseBodyWithInactivity(current, upstream.signal, bodyInactivityMs,
            guarded => transportState.activeAdapter.parseResponse!(guarded, translatorBudget, logCtx.activeTierMetadata));
        for await (const event of events) {
          observeSpend?.(event);
          releaseSettledRequestBody(transportState, event);
          yield projectFailure(event, current);
        }
      };
      if (options.providerPersistent) {
        try { yield* parse(response); }
        finally { unmeteredRecheck?.(null); }
        return;
      }
      yield* adapterExchange.thinkingSignatureRecovery.wrap(parse(response), async function* () {
        invalidateSameTargetRequest();
        yield* parse(await fetchObservedContinuation("opaque-blob-rejection"));
      }, () => transportState.activeAdapter.name,
      initialRecoveryKind === "empty-completion" && !isAutomaticReplayBlocked(response), response, nextParsed);
    } catch (error) {
      // Classify the thrown error before reading signal state: cancelling the stalled
      // source can synchronously abort the shared signal, which would otherwise report
      // this timeout as a client cancellation.
      const code = observedReplayRefusalCode(parsingResponse);
      if (code || hasExplicitClientReplayVeto(parsingResponse)) {
        yield projectFailure({
          type: "error", message: "", code,
          status: error instanceof ResponseBodyInactivityError ? 504 : undefined,
        }, parsingResponse);
      } else if (error instanceof ResponseBodyInactivityError) {
        const event: AdapterEvent = { type: "error", message: error.message, status: 504,
          errorType: "upstream_error", code: "upstream_stall_timeout" };
        Object.defineProperty(event, continuationBodyStall, { value: true, enumerable: true });
        yield event;
      } else if (options.abortSignal?.aborted || upstream.signal.aborted) {
        yield { type: "error", message: "client closed request during terminal continuation", status: 499 };
      } else {
        yield { type: "error", message: `Provider continuation parse failed: ${redactSecretString(error instanceof Error ? error.message : String(error))}` };
      }
    }
  };

  // The delivery's onHiddenUsage, so a re-ask inside the retry keeps its legs off the client terminal (#8877).
  const fetchGuardedEmptyCompletionRetry = (onHiddenUsage?: (usage: OcxUsage) => void): AsyncIterable<AdapterEvent> => {
    const retryEvents = fetchTerminalGuardContinuation(parsed, "empty-completion", true);
    const terminalGuardedRetry = terminalGuardEnabled
      ? guardTerminalEventStream({
          parsed,
          firstEvents: retryEvents,
          inboundWire,
          bufferedBudget: parsed.stream ? undefined : translatorBudget,
          adapterName: transportState.activeAdapter.name,
          reaskAnnouncements: route.provider.terminalContinuationGuard,
          continuation: next => fetchTerminalGuardContinuation(next, undefined, !parsed.stream),
          continuationSends,
          onHiddenUsage,
        })
      : retryEvents;
    return parsed._advisorGuard
      ? parsed._advisorGuard({
          parsed,
          translatorBudget,
          firstEvents: terminalGuardedRetry,
          continuation: fetchTerminalGuardContinuation,
          continuationSends,
        })
      : terminalGuardedRetry;
  };

  return {
    terminalGuardEnabled,
    continuationSends,
    observeContinuationResponse,
    fetchTerminalGuardContinuation,
    fetchGuardedEmptyCompletionRetry,
    isContinuationBodyStall: (event: AdapterEvent): boolean => continuationBodyStall in event,
  };
}

export type AdapterContinuations = Exclude<ReturnType<typeof createAdapterContinuations>, Response>;
