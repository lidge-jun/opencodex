import { formatErrorResponse } from "../../bridge";
import { releaseCodexAuthContextProbeLease } from "../../codex/auth-context";
import { markProxyError } from "../../lib/client-error-body";
import { isAutomaticReplayBlocked, SendBudgetExhaustedError } from "../../lib/upstream-retry";
import { isRetryableOAuthRefreshRefusal, OAuthAccountPausedError, OAuthLoginRequiredError, publicOAuthAuthenticationErrorMessage, publicOAuthErrorPresentation, type OAuthAccessSnapshot } from "../../oauth";
import { wasAccountAutoPaused, wasPermanentAccountRefusal } from "../../oauth/account-auto-pause";
import { anthropicRefusalCredentialChanged, rotateAnthropicAccountOnResponseForInstance } from "../../oauth/anthropic-account-refusal";
import { classifyAnthropic429, hasExplicitAnthropicWindowRejection } from "../../oauth/anthropic-rate-limit-policy";
import { anthropicRoutingFor, formatAnthropicProviderForLog } from "../../oauth/anthropic-routing";
import { rotateAntigravityAccountOnAuthRefusal } from "../../oauth/generic-account-failover";
import { resolveCopilotApiBaseUrl } from "../../oauth/github-copilot";
import { tryKiroAlternateAfterTerminalRefresh } from "../../oauth/kiro-terminal-failover";
import { getAccountSet } from "../../oauth/store";
import { rotateAnthropicBillingKeyOnResponse } from "../../providers/anthropic-billing-recovery";
import { hasKeyPoolFailover, rotateProviderTransportOn401, rotateProviderTransportOn429, rotateProviderTransportOnConcurrentLimit, rotateProviderTransportOnMistralKeyScope } from "../../providers/key-failover";
import { resolveProviderTransport } from "../../providers/xai-transport";
import type { AttemptRecoveryKind } from "../../usage/log";
import { resolveWireProtocolOverride } from "../adapter-resolve";
import type { AdapterDispatchRequestState, AdapterDispatchSendBudgetState, AdapterDispatchTransportState, CredentialReplay } from "./adapter-send";
import { recoverAntigravityAccount } from "./antigravity-model-denial-recovery";
import { compactReplayInputSnapshot, routedCompactLacksReadableHistory } from "./compact-readable-guard";
import { jsonProviderContextOverflowResponse } from "./context-overflow";
import { readQuotaRefusal } from "./combo-quota-refusal";
import { clientCancelledResponse } from "./core-errors";
import type { ResponsesAdmissionState, ResponsesRequestContext } from "./core-options";
import { bindRouteReasoningReplayScope, COMPACT_CONTEXT_UNAVAILABLE_MESSAGE } from "./core-replay";
import { discardResponseBody } from "./recovery-attempt-primitives";
import type { ResponsesEffects } from "./response-effects";

export type RebuildAndRefetchFn = (
  recovery: AttemptRecoveryKind,
  onDispatch?: () => void,
  preserveFailureResponse?: Response,
  staged?: CredentialReplay,
  queuedScopeRefusal?: Response,
) => Promise<Response | { failed: Response }>;

export interface AdapterRecoveryEnv {
  requestContext: Pick<ResponsesRequestContext, "options" | "config" | "logCtx" | "req">;
  admissionState: ResponsesAdmissionState;
  requestState: AdapterDispatchRequestState;
  transportState: AdapterDispatchTransportState;
  responseEffects: Pick<ResponsesEffects, "refreshRequestToolAliases">;
  sendBudgetState: AdapterDispatchSendBudgetState;
  upstream: AbortController;
  cleanupUpstreamAbort: () => void;
  antigravityPoolActivated: boolean;
  billingPoolRequest: boolean;
  getBillingRecoveryActive: () => boolean;
  setBillingRecoveryActive: (active: boolean) => void;
  genericRefetchCountsSends: () => boolean;
  reserveCompactRetrySpend: () => boolean;
  resolveRotatedCopilotSelection: (provider?: AdapterDispatchRequestState["route"]["provider"]) => Promise<Response | undefined>;
  retainFailureResponse: (response: Response) => Promise<Response>;
  setUpstreamResponse: (response: Response) => void;
  rebuildAndRefetch: RebuildAndRefetchFn;
}

export type AdapterRecoveryStep =
  | { kind: "none"; response: Response }
  | { kind: "continue"; response: Response }
  | { kind: "break"; response: Response }
  | { kind: "return"; response: Response };

function rebindActiveAdapterScope(env: AdapterRecoveryEnv, includeOAuthSnapshot: boolean): void {
  const { config } = env.requestContext;
  const { parsed, route, inboundWire } = env.requestState;
  const { transportState } = env;
  transportState.invalidateSameTargetRequest();
  transportState.activeAdapter = transportState.resolveSelectionAdapter(
    resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy),
    config.cacheRetention,
  );
  bindRouteReasoningReplayScope({
    parsed, providerName: route.providerName, provider: route.provider, adapterName: transportState.activeAdapter.name,
    ...(includeOAuthSnapshot ? { oauthCredentialSnapshot: transportState.replayOAuthCredentialSnapshot } : {}),
  });
}

export function createRotateAntigravityAuth(env: AdapterRecoveryEnv) {
  const { route } = env.requestState;
  const { transportState, sendBudgetState } = env;
  return async (
    failedResponse: Response,
    recovery: AttemptRecoveryKind,
    pick: string | ((sent: { accountId: string; generation: string }) => string | null) = sent =>
      rotateAntigravityAccountOnAuthRefusal(env.antigravityPoolActivated, sent.accountId, sent.generation, route.modelId),
  ): Promise<Response | null> => {
    const sent = transportState.replayOAuthCredentialSnapshot ?? transportState.sentOAuthSnapshot;
    if (!env.antigravityPoolActivated || !sent || transportState.genericFailovers >= transportState.genericFailoverLimit) return null;
    const nextId = typeof pick === "string" ? pick : pick(sent);
    if (!nextId) return null;
    const adapterOwnsDispatch = transportState.activeAdapter.fetchResponse !== undefined;
    return recoverAntigravityAccount({
      nextId, failedResponse, adapterOwnsDispatch,
      reserve: () => sendBudgetState.reserveCredentialHop("auth-recovery", `${route.providerName}|${route.modelId}|antigravity-auth`, !adapterOwnsDispatch && env.genericRefetchCountsSends()),
      applyFailoverSnapshot: transportState.applyFailoverSnapshot,
      setPermit: permit => { sendBudgetState.pendingHopPermit = permit; },
      complete: () => { transportState.genericFailovers += 1; },
      refetch: onDispatch => env.rebuildAndRefetch(recovery, onDispatch, failedResponse, transportState.createCredentialReplayAttempt(failedResponse.status, recovery)),
      prepare: () => rebindActiveAdapterScope(env, true),
    });
  };
}

export function createRetryPoolKey(env: AdapterRecoveryEnv) {
  const { options } = env.requestContext;
  const { parsed, route } = env.requestState;
  const { transportState, sendBudgetState, upstream } = env;
  return async (rotated: typeof route.provider, recovery: "key-401" | "key-429", currentResponse: Response): Promise<{ kind: "sent"; response: Response } | { kind: "exhausted" | "stop"; response: Response } | { kind: "return"; response: Response }> => {
    if (env.getBillingRecoveryActive() && (options.abortSignal?.aborted || upstream.signal.aborted)) {
      env.cleanupUpstreamAbort();
      upstream.abort();
      return { kind: "return", response: clientCancelledResponse() };
    }
    const billingHop = (env.billingPoolRequest || env.getBillingRecoveryActive())
      ? sendBudgetState.reserveCredentialHop("auth-recovery", `${route.providerName}|${route.modelId}|${recovery}`, transportState.activeAdapter.fetchResponse === undefined)
      : undefined;
    if (billingHop && !billingHop.allowed) return { kind: "stop", response: currentResponse };
    const refusedProvider = route.provider;
    const refusedAdapter = transportState.activeAdapter;
    const scope = rotated._apiKeyAttempt?.requestLocal;
    const failedResponse = env.billingPoolRequest || env.getBillingRecoveryActive() || scope ? await env.retainFailureResponse(currentResponse) : undefined;
    const latestResponse = failedResponse ?? currentResponse;
    env.setUpstreamResponse(latestResponse);
    try {
      if (!failedResponse) discardResponseBody(currentResponse);
      route.provider = rotated;
      const selectionFailure = await env.resolveRotatedCopilotSelection();
      if (selectionFailure) return { kind: "return", response: selectionFailure };
      const compactGuard = options.compactionRecoveryKind === "compaction-v1" && parsed._compactionRequest === true;
      const compactBefore = compactGuard ? compactReplayInputSnapshot(parsed) : undefined;
      rebindActiveAdapterScope(env, false);
      if (compactGuard && routedCompactLacksReadableHistory({ parsed, provider: route.provider, adapterName: transportState.activeAdapter.name, beforeInput: compactBefore })) {
        env.cleanupUpstreamAbort();
        upstream.abort();
        return { kind: "return", response: jsonProviderContextOverflowResponse(COMPACT_CONTEXT_UNAVAILABLE_MESSAGE) };
      }
      if (billingHop) sendBudgetState.pendingHopPermit = billingHop.permit;
      const result = await env.rebuildAndRefetch(
        recovery,
        billingHop ? () => { if (billingHop.permit?.use() === false) throw new SendBudgetExhaustedError(); } : undefined,
        scope ? undefined : failedResponse,
        undefined,
        scope ? failedResponse : undefined,
      );
      if ("failed" in result) {
        if (result.failed !== failedResponse) return { kind: "return", response: result.failed };
        if (!scope) return { kind: "stop", response: latestResponse };
        route.provider = refusedProvider;
        transportState.activeAdapter = refusedAdapter;
        return { kind: "exhausted", response: latestResponse };
      }
      if (failedResponse) discardResponseBody(failedResponse);
      return { kind: "sent", response: result };
    } finally {
      if (billingHop) { sendBudgetState.pendingHopPermit = undefined; billingHop.permit?.release(); }
    }
  };
}

export async function recoverAdapterOAuth401(
  env: AdapterRecoveryEnv,
  args: {
    upstreamResponse: Response;
    oauth401State: { attempted: boolean };
    antigravityAuthState: { attempted: boolean };
    rotateAntigravityAuth: ReturnType<typeof createRotateAntigravityAuth>;
  },
): Promise<AdapterRecoveryStep> {
  const { config, options, req } = env.requestContext;
  const { parsed, route, inboundWire } = env.requestState;
  const { transportState, sendBudgetState, upstream } = env;
  const { upstreamResponse, oauth401State, antigravityAuthState, rotateAntigravityAuth } = args;
  if (upstreamResponse.status !== 401 || wasPermanentAccountRefusal(upstreamResponse)
    || !transportState.isOAuth401ReplayProvider || !transportState.sentOAuthSnapshot
    || oauth401State.attempted || sendBudgetState.sendBudgetExhausted()) {
    return { kind: "none", response: upstreamResponse };
  }
  oauth401State.attempted = transportState.oauth401ReplayAttempted = true;
  const replay = transportState.createCredentialReplayAttempt(upstreamResponse.status, "oauth-401");
  let refreshed: OAuthAccessSnapshot;
  try {
    refreshed = await transportState.refreshResolvedOAuthSelection(transportState.sentOAuthSnapshot);
  } catch (err) {
    return await handleAdapterOAuth401RefreshError(env, err, upstreamResponse, antigravityAuthState, rotateAntigravityAuth);
  }
  if (route.provider.googleMode === "cloud-code-assist" && !refreshed.projectId) {
    env.cleanupUpstreamAbort();
    return { kind: "return", response: markProxyError(formatErrorResponse(401, "authentication_error", publicOAuthAuthenticationErrorMessage(new Error("Cloud Code Assist project is required")))) };
  }
  if (route.providerName === "kiro") parsed._kiroAuthContext = { ...(refreshed.kiro ?? {}) };
  let refreshedProvider = resolveProviderTransport(
    route.providerName,
    { ...route.provider, apiKey: refreshed.accessToken, ...(refreshed.projectId ? { project: refreshed.projectId } : {}) },
    parsed.options.promptCacheKey,
    route.providerName === "github-copilot" ? resolveCopilotApiBaseUrl(refreshed.apiBaseUrl) : undefined,
  );
  const copilotRefusal = await env.resolveRotatedCopilotSelection(refreshedProvider);
  if (copilotRefusal) return { kind: "return", response: copilotRefusal };
  refreshedProvider = route.provider;
  if (route.providerName !== "github-copilot") {
    transportState.sentOAuthSnapshot = refreshed;
    transportState.replayOAuthCredentialSnapshot = { accountId: refreshed.accountId, generation: refreshed.generation };
  }
  transportState.invalidateSameTargetRequest();
  transportState.activeAdapter = transportState.resolveSelectionAdapter(
    resolveWireProtocolOverride(route.providerName, route.modelId, refreshedProvider, inboundWire, route.staticPolicy),
    config.cacheRetention,
  );
  bindRouteReasoningReplayScope({
    parsed, providerName: route.providerName, provider: refreshedProvider, adapterName: transportState.activeAdapter.name,
    oauthCredentialSnapshot: transportState.replayOAuthCredentialSnapshot,
  });
  const result = await env.rebuildAndRefetch("oauth-401", undefined, undefined, replay);
  if ("failed" in result) return { kind: "return", response: result.failed };
  return { kind: "continue", response: result };
}

async function recoverKiroTerminalRefreshAlternate(
  env: AdapterRecoveryEnv,
  failed: OAuthAccessSnapshot,
): Promise<AdapterRecoveryStep | null> {
  const { config } = env.requestContext;
  const { route } = env.requestState;
  const { transportState, sendBudgetState } = env;
  const alternate = await tryKiroAlternateAfterTerminalRefresh(config, failed.accountId, failed.generation);
  if (!alternate) return null;
  const adapterOwnsDispatch = transportState.activeAdapter.fetchResponse !== undefined;
  const hop = sendBudgetState.reserveCredentialHop("auth-recovery", `${route.providerName}|${route.modelId}|terminal-refresh-account`, !adapterOwnsDispatch && env.genericRefetchCountsSends());
  if (!hop.allowed) return null;
  try {
    const admitted = await transportState.applyFailoverSnapshot(alternate);
    if (admitted?.accountId !== alternate.accountId) return null;
    transportState.genericFailovers += 1;
    rebindActiveAdapterScope(env, true);
    sendBudgetState.pendingHopPermit = hop.permit;
    const result = await env.rebuildAndRefetch("oauth-account-429", () => { if (!adapterOwnsDispatch && hop.permit?.use() === false) throw new SendBudgetExhaustedError(); });
    return "failed" in result ? { kind: "return", response: result.failed } : { kind: "continue", response: result };
  } catch {
    return null;
  } finally {
    sendBudgetState.pendingHopPermit = undefined;
    hop.permit?.release();
  }
}

async function handleAdapterOAuth401RefreshError(
  env: AdapterRecoveryEnv,
  err: unknown,
  upstreamResponse: Response,
  antigravityAuthState: { attempted: boolean },
  rotateAntigravityAuth: ReturnType<typeof createRotateAntigravityAuth>,
): Promise<AdapterRecoveryStep> {
  const { options, req } = env.requestContext;
  const { route } = env.requestState;
  const { transportState, upstream } = env;
  const cancelled = options.abortSignal?.aborted || req.signal.aborted;
  if (cancelled || isRetryableOAuthRefreshRefusal(err, route.providerName)) {
    env.cleanupUpstreamAbort();
    upstream.abort();
    discardResponseBody(upstreamResponse);
    releaseCodexAuthContextProbeLease(env.admissionState.authCtx);
    return {
      kind: "return",
      response: cancelled ? clientCancelledResponse()
        : markProxyError(formatErrorResponse(503, "server_error", publicOAuthAuthenticationErrorMessage(err), { retryAfter: "1" }), publicOAuthErrorPresentation(err)),
    };
  }
  const failed = transportState.sentOAuthSnapshot;
  if (route.providerName === "google-antigravity" && !antigravityAuthState.attempted && err instanceof OAuthLoginRequiredError && failed
    && getAccountSet(route.providerName)?.accounts.some(row => row.id === failed.accountId && row.needsReauth === true)) {
    antigravityAuthState.attempted = true;
    const rotated = await rotateAntigravityAuth(upstreamResponse, "oauth-401");
    if (rotated) return { kind: "continue", response: rotated };
  }
  if (route.providerName === "kiro" && err instanceof OAuthLoginRequiredError && failed && transportState.genericFailovers < transportState.genericFailoverLimit) {
    const recovered = await recoverKiroTerminalRefreshAlternate(env, failed);
    if (recovered) return recovered;
  }
  env.cleanupUpstreamAbort();
  if (err instanceof OAuthAccountPausedError) {
    return { kind: "return", response: markProxyError(formatErrorResponse(403, "permission_error", publicOAuthAuthenticationErrorMessage(err)), publicOAuthErrorPresentation(err)) };
  }
  return { kind: "return", response: markProxyError(formatErrorResponse(401, "authentication_error", publicOAuthAuthenticationErrorMessage(err)), publicOAuthErrorPresentation(err)) };
}

export async function recoverAdapterKeyPool401(
  env: AdapterRecoveryEnv,
  upstreamResponse: Response,
  retryPoolKey: ReturnType<typeof createRetryPoolKey>,
): Promise<AdapterRecoveryStep> {
  const { config } = env.requestContext;
  const { parsed, route } = env.requestState;
  const { triedKeyPoolKeys } = env.transportState;
  let current = upstreamResponse;
  while (current.status === 401 && hasKeyPoolFailover(route.provider)) {
    if (route.provider._apiKeyAttempt?.requestLocal && route.provider.apiKey) triedKeyPoolKeys.add(route.provider.apiKey);
    const rotated = rotateProviderTransportOn401(config, route.providerName, route.provider, {
      now: Date.now(), attemptedKey: route.provider.apiKey, excludedKeys: triedKeyPoolKeys, promptCacheKey: parsed.options.promptCacheKey,
    });
    if (!rotated) break;
    const outcome = await retryPoolKey(rotated, "key-401", current);
    if (outcome.kind === "return") return { kind: "return", response: outcome.response };
    if (outcome.kind === "exhausted") return { kind: "break", response: outcome.response };
    if (outcome.kind === "stop") return { kind: "none", response: outcome.response };
    current = outcome.response;
    env.setUpstreamResponse(current);
    if (isAutomaticReplayBlocked(current)) return { kind: "continue", response: current };
  }
  return { kind: "none", response: current };
}

export async function recoverAdapterAnthropicBillingKeys(
  env: AdapterRecoveryEnv,
  upstreamResponse: Response,
): Promise<AdapterRecoveryStep> {
  const { config, options } = env.requestContext;
  const { parsed, route } = env.requestState;
  const { transportState, sendBudgetState, upstream } = env;
  let current = upstreamResponse;
  while ((current.status === 400 || current.status === 402) && hasKeyPoolFailover(route.provider)) {
    const rotated = await rotateAnthropicBillingKeyOnResponse(current, config, route.providerName, route.provider, {
      signal: upstream.signal, promptCacheKey: parsed.options.promptCacheKey,
    });
    if (upstream.signal.aborted || options.abortSignal?.aborted) {
      env.cleanupUpstreamAbort();
      upstream.abort();
      return { kind: "return", response: clientCancelledResponse() };
    }
    if (!rotated) break;
    env.setBillingRecoveryActive(true);
    const hop = sendBudgetState.reserveCredentialHop("auth-recovery", `${route.providerName}|${route.modelId}|key-401`, transportState.activeAdapter.fetchResponse === undefined);
    if (!hop.allowed) break;
    const failedResponse = await env.retainFailureResponse(current);
    current = failedResponse;
    try {
      route.provider = rotated;
      rebindActiveAdapterScope(env, false);
      sendBudgetState.pendingHopPermit = hop.permit;
      const result = await env.rebuildAndRefetch("key-401", () => { if (hop.permit?.use() === false) throw new SendBudgetExhaustedError(); }, failedResponse);
      if ("failed" in result) {
        if (result.failed !== failedResponse) return { kind: "return", response: result.failed };
        break;
      }
      discardResponseBody(failedResponse);
      return { kind: "continue", response: result };
    } finally {
      sendBudgetState.pendingHopPermit = undefined;
      hop.permit?.release();
    }
  }
  return { kind: "none", response: current };
}

export async function recoverAdapterKeyPool429Or403(
  env: AdapterRecoveryEnv,
  upstreamResponse: Response,
  retryPoolKey: ReturnType<typeof createRetryPoolKey>,
): Promise<AdapterRecoveryStep> {
  const { config, options } = env.requestContext;
  const { parsed, route } = env.requestState;
  const { triedKeyPoolKeys } = env.transportState;
  let current = upstreamResponse;
  while ((current.status === 429 || (current.status === 403 && !wasAccountAutoPaused(current))) && !isAutomaticReplayBlocked(current) && hasKeyPoolFailover(route.provider)) {
    const peeked = await readQuotaRefusal(current, options.abortSignal).catch(() => undefined);
    if (!peeked || options.abortSignal?.aborted) {
      env.cleanupUpstreamAbort();
      env.upstream.abort();
      return { kind: "return", response: clientCancelledResponse() };
    }
    current = peeked.response;
    env.setUpstreamResponse(current);
    if (route.provider.apiKey) triedKeyPoolKeys.add(route.provider.apiKey);
    const keyOpts = { retryAfter: current.headers.get("retry-after"), now: Date.now(), attemptedKey: route.provider.apiKey, promptCacheKey: parsed.options.promptCacheKey, excludedKeys: triedKeyPoolKeys };
    const rotated = current.status === 403
      ? rotateProviderTransportOnConcurrentLimit(config, route.providerName, route.provider, 403, peeked.text, keyOpts)
        ?? rotateProviderTransportOnMistralKeyScope(config, route.providerName, route.provider, 403, peeked.text, keyOpts)
      : rotateProviderTransportOn429(config, route.providerName, route.provider, { ...keyOpts, quotaResetAt: peeked.at, quotaExhausted: peeked.quotaExhausted, errorBody: peeked.text });
    if (!rotated || (rotated.apiKey && triedKeyPoolKeys.has(rotated.apiKey))) break;
    const outcome = await retryPoolKey(rotated, "key-429", current);
    if (outcome.kind === "return") return { kind: "return", response: outcome.response };
    if (outcome.kind === "exhausted") return { kind: "break", response: outcome.response };
    if (outcome.kind === "stop") return { kind: "none", response: outcome.response };
    current = outcome.response;
    env.setUpstreamResponse(current);
    if (isAutomaticReplayBlocked(current) || current.status === 401 || (route.provider.adapter === "anthropic" && [400, 402].includes(current.status))) {
      return { kind: "continue", response: current };
    }
  }
  return { kind: "none", response: current };
}

export async function recoverAdapterAnthropicPool(
  env: AdapterRecoveryEnv,
  upstreamResponse: Response,
): Promise<AdapterRecoveryStep> {
  const { config, logCtx } = env.requestContext;
  const { route } = env.requestState;
  const { transportState, sendBudgetState, upstream } = env;
  const { anthropicInstance } = transportState;
  let current = upstreamResponse;
  while ((current.status === 429 || current.status === 403 || current.status === 401) && anthropicInstance && transportState.anthropicPoolAccountId) {
    const adapterOwnsDispatch = transportState.activeAdapter.fetchResponse !== undefined;
    const hop = sendBudgetState.reserveCredentialHop("auth-recovery", `${route.providerName}|${route.modelId}|anthropic-pool-rotation`, !adapterOwnsDispatch && env.genericRefetchCountsSends());
    transportState.triedAnthropicAccountIds.add(transportState.anthropicPoolAccountId);
    let nextAccountId: string | null;
    try {
      nextAccountId = await rotateAnthropicAccountOnResponseForInstance(anthropicInstance, current, {
        config, accountId: transportState.anthropicPoolAccountId, sessionKey: transportState.anthropicSessionKey,
        model: route.modelId, requestKey: transportState, decision: transportState.anthropicRouteDecision,
        currentDecision: transportState.currentAnthropicRouteDecision, signal: upstream.signal,
        excludedAccountIds: transportState.triedAnthropicAccountIds,
        canRetry: hop.allowed && (hop.permit !== undefined || !sendBudgetState.sendBudgetExhausted())
          && transportState.anthropicPoolFailovers < (current.status === 429 && hasExplicitAnthropicWindowRejection(current.headers)
            ? transportState.anthropicProvenWindowFailoverLimit : transportState.anthropicFailoverLimit),
      });
    } catch (rotationError) {
      hop.permit?.release();
      throw rotationError;
    }
    if (!nextAccountId) { hop.permit?.release(); break; }
    const preserveSessionAffinity = current.status === 429 && classifyAnthropic429(current.headers) === "request-scoped-unknown";
    try {
      const admitted = await transportState.commitResolvedOAuthSelection(
        await anthropicRoutingFor(anthropicInstance).getAnthropicPoolAccessSnapshot(nextAccountId), false, undefined, preserveSessionAffinity,
      );
      if (!admitted) throw new Error("OAuth selection changed during recovery");
      discardResponseBody(current);
      transportState.anthropicPoolAccountId = admitted.accountId;
      transportState.anthropicPoolFailovers += 1;
      route.provider = { ...route.provider, apiKey: admitted.accessToken };
      logCtx.provider = formatAnthropicProviderForLog(anthropicInstance, admitted.accountId, config);
      rebindActiveAdapterScope(env, true);
      sendBudgetState.pendingHopPermit = hop.permit;
      let result: Response | { failed: Response };
      try {
        result = await env.rebuildAndRefetch(
          !anthropicRefusalCredentialChanged(current, admitted) ? "rate-limit-429"
            : current.status === 401 ? "oauth-401" : current.status === 403 ? "oauth-account-403" : "anthropic-oauth-429",
          () => { if (!adapterOwnsDispatch && hop.permit?.use() === false) throw new SendBudgetExhaustedError(); },
        );
      } finally {
        sendBudgetState.pendingHopPermit = undefined;
      }
      if ("failed" in result) { hop.permit?.release(); return { kind: "return", response: result.failed }; }
      current = result;
      env.setUpstreamResponse(current);
      if (isAutomaticReplayBlocked(current)) return { kind: "continue", response: current };
    } catch {
      hop.permit?.release();
      break;
    }
  }
  return { kind: "none", response: current };
}
