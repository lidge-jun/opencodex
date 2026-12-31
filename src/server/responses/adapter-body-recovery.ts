import { isAutomaticReplayBlocked, isNonReplayableResponse, isSameTargetRetryHold, prepareSameTarget429Wait, SendBudgetExhaustedError } from "../../lib/upstream-retry";
import { wasAccountAutoPaused, wasPermanentAccountRefusal } from "../../oauth/account-auto-pause";
import { rotateAntigravityAccountOnUpstreamFault } from "../../oauth/generic-account-failover";
import { isAnthropicBillingKeyPool } from "../../providers/anthropic-billing-recovery";
import { providerAffinityGenerationIsCurrent } from "../../providers/api-key-selection";
import { rateLimitRetryDelayMs, rateLimitRetryPolicyFor, transientRetryPolicyFor } from "../../providers/key-failover";
import { shouldAttemptImageTierRetry } from "../image-retry";
import { createAutoPauseRefreshErrorMapper, recoverAutoPausedAccount } from "./account-auto-pause-recovery";
import { recoverAdapterAnthropicBillingKeys, recoverAdapterAnthropicPool, recoverAdapterKeyPool401, recoverAdapterKeyPool429Or403, recoverAdapterOAuth401, type AdapterRecoveryEnv, type AdapterRecoveryStep, type createRetryPoolKey, type createRotateAntigravityAuth } from "./adapter-credential-recovery";
import type { createAnthropicThinkingRecovery } from "./anthropic-thinking-recovery";
import { isAntigravityAccessDeniedRefusal, isAntigravityValidationRefusal } from "./antigravity-validation-refusal";
import { omitRefusedCompactionImages } from "./context-overflow";
import { clientCancelledResponse } from "./core-errors";
import { anthropicFastRefused, attemptOpaqueBlobRecovery, type OpaqueBlobRecoveryGuard } from "./core-opaque-recovery";
import { recoverAdapterImageContext, type createAnthropicImageRecovery } from "./image-context-recovery";
import { attemptConsoleGoUploadRetry, attemptReasoningEffortDowngrade, discardResponseBody, type AttemptSingleShotGuard } from "./recovery-attempt-primitives";
import { transientSendCapFor } from "./request-send-budget";

async function recoverAdapterAnthropicFastDowngrade(
  env: AdapterRecoveryEnv,
  upstreamResponse: Response,
  guard: AttemptSingleShotGuard,
): Promise<AdapterRecoveryStep> {
  const { parsed, route } = env.requestState;
  const { transportState, sendBudgetState, upstream } = env;
  if (!await anthropicFastRefused(upstreamResponse, transportState.sameTargetRequest, transportState.activeAdapter.name, guard.attempted, upstream.signal)) {
    return { kind: "none", response: upstreamResponse };
  }
  const adapterOwnsDispatch = transportState.activeAdapter.fetchResponse !== undefined;
  const hop = sendBudgetState.reserveCredentialHop("repair", `${route.providerName}|${route.modelId}|anthropic-fast-downgrade`, !adapterOwnsDispatch && env.genericRefetchCountsSends());
  if (!hop.allowed) return { kind: "none", response: upstreamResponse };
  guard.attempted = true;
  parsed.options.tierDecision = { kind: "drop" };
  parsed.options.serviceTier = undefined;
  if (parsed.options.tierObservation) parsed.options.tierObservation = { ...parsed.options.tierObservation, upstreamDeclinedFast: true };
  transportState.invalidateSameTargetRequest();
  discardResponseBody(upstreamResponse);
  sendBudgetState.pendingHopPermit = hop.permit;
  let result: Response | { failed: Response };
  try {
    result = await env.rebuildAndRefetch("anthropic-fast-downgrade", () => { if (!adapterOwnsDispatch && hop.permit?.use() === false) throw new SendBudgetExhaustedError(); });
  } finally {
    sendBudgetState.pendingHopPermit = undefined;
  }
  if ("failed" in result) { hop.permit?.release(); return { kind: "return", response: result.failed }; }
  return { kind: "continue", response: result };
}

async function recoverAdapterSameTarget429(
  env: AdapterRecoveryEnv,
  upstreamResponse: Response,
  rateLimitPolicy: ReturnType<typeof rateLimitRetryPolicyFor>,
  rateLimitState: { retries: number },
): Promise<AdapterRecoveryStep> {
  const { config, options } = env.requestContext;
  const { route } = env.requestState;
  const { sendBudgetState, upstream } = env;
  let current = upstreamResponse;
  while (
    current.status === 429 && !isAutomaticReplayBlocked(current) && !isSameTargetRetryHold(current)
    && rateLimitPolicy !== null && providerAffinityGenerationIsCurrent(config, route.providerName, route.provider)
    && rateLimitState.retries < rateLimitPolicy.attempts && !sendBudgetState.sendBudgetExhausted()
  ) {
    rateLimitState.retries += 1;
    const retryAfterHeader = current.headers.get("retry-after");
    const preceding = env.reserveCompactRetrySpend() ? await env.retainFailureResponse(current) : undefined;
    if (preceding) current = preceding;
    try {
      for await (const _ of prepareSameTarget429Wait({
        body: preceding ? null : current.body,
        signal: options.abortSignal,
        delayMs: rateLimitRetryDelayMs(rateLimitPolicy, retryAfterHeader, Date.now()),
      })) { /* pre-stream: no stall watchdog to feed */ }
    } catch {
      env.cleanupUpstreamAbort();
      upstream.abort();
      return { kind: "return", response: clientCancelledResponse() };
    }
    if (options.abortSignal?.aborted || upstream.signal.aborted) {
      env.cleanupUpstreamAbort();
      upstream.abort();
      return { kind: "return", response: clientCancelledResponse() };
    }
    const result = await env.rebuildAndRefetch("rate-limit-429", undefined, preceding);
    if ("failed" in result) return { kind: "return", response: result.failed };
    void preceding?.body?.cancel().catch(() => undefined);
    current = result;
    env.setUpstreamResponse(current);
    if (isAutomaticReplayBlocked(current) || (isAnthropicBillingKeyPool(route.provider) && [400, 402].includes(current.status))) {
      return { kind: "continue", response: current };
    }
  }
  return { kind: "none", response: current };
}

async function recoverAdapterBodyShape(
  env: AdapterRecoveryEnv,
  args: {
    upstreamResponse: Response;
    opaqueBlobRecoveryGuard: OpaqueBlobRecoveryGuard;
    imageRecovery: ReturnType<typeof createAnthropicImageRecovery> | undefined;
    imageRetryState: { attempted: boolean };
    consoleGoUploadRetryGuard: AttemptSingleShotGuard;
    reasoningEffortDowngradeGuard: AttemptSingleShotGuard;
  },
): Promise<AdapterRecoveryStep> {
  const { options } = env.requestContext;
  const { parsed, route } = env.requestState;
  const { transportState, upstream } = env;
  let current = args.upstreamResponse;
  const opaqueBlobRecovery = await attemptOpaqueBlobRecovery({
    response: current, outboundBody: transportState.sameTargetRequest?.body, adapterName: transportState.activeAdapter.name,
    parsed, guard: args.opaqueBlobRecoveryGuard, signal: upstream.signal,
  }, recovery => { transportState.invalidateSameTargetRequest(); return env.rebuildAndRefetch(recovery); });
  if (opaqueBlobRecovery.kind === "failed") return { kind: "return", response: opaqueBlobRecovery.response };
  if (opaqueBlobRecovery.kind === "recovered") return { kind: "continue", response: opaqueBlobRecovery.response };
  const summaryNotes = await omitRefusedCompactionImages(parsed, current, upstream.signal);
  if (!summaryNotes && args.imageRecovery && current.status === 413) {
    const recovered = await recoverAdapterImageContext(args.imageRecovery, current, parsed, transportState, upstream.signal, env.responseEffects.refreshRequestToolAliases);
    if (!recovered) { env.cleanupUpstreamAbort(); return { kind: "return", response: clientCancelledResponse() }; }
    return { kind: "break", response: recovered };
  }
  if (summaryNotes || shouldAttemptImageTierRetry({ status: current.status, adapterName: transportState.activeAdapter.name, parsed, alreadyAttempted: args.imageRetryState.attempted })) {
    if (!summaryNotes) { args.imageRetryState.attempted = true; transportState.imageTierBias = 1; }
    transportState.invalidateSameTargetRequest();
    const failedResponse = await env.retainFailureResponse(current);
    current = failedResponse;
    const result = await env.rebuildAndRefetch("image-413", undefined, failedResponse);
    if ("failed" in result) return result.failed !== failedResponse ? { kind: "return", response: result.failed } : { kind: "break", response: current };
    discardResponseBody(failedResponse);
    return { kind: "continue", response: result };
  }
  const uploadOutcome = await attemptConsoleGoUploadRetry({
    upstreamResponse: current, guard: args.consoleGoUploadRetryGuard, outboundUrl: transportState.sameTargetRequest?.url,
    signal: upstream.signal, onCancel: env.cleanupUpstreamAbort, rebuildAndRefetch: () => env.rebuildAndRefetch("console-go-upload-retry"),
  });
  if (uploadOutcome.kind === "return") return { kind: "return", response: uploadOutcome.response };
  if (uploadOutcome.kind === "continue") return { kind: "continue", response: uploadOutcome.response };
  const downgradeOutcome = await attemptReasoningEffortDowngrade({
    upstreamResponse: current, guard: args.reasoningEffortDowngradeGuard, comboAttempt: options.comboAttempt,
    provider: route.provider, parsed, signal: upstream.signal,
    invalidateSameTargetRequest: transportState.invalidateSameTargetRequest,
    retainFailure: options.comboAttempt ? async () => { current = await env.retainFailureResponse(current); return current; } : undefined,
    breakOnSameFailure: true,
    rebuildAndRefetch: refusal => env.rebuildAndRefetch("reasoning-effort-downgrade", undefined, refusal),
  });
  if (downgradeOutcome.kind === "return") return { kind: "return", response: downgradeOutcome.response };
  if (downgradeOutcome.kind === "break") return { kind: "break", response: current };
  if (downgradeOutcome.kind === "continue") return { kind: "continue", response: downgradeOutcome.response };
  return { kind: "none", response: current };
}

export async function recoverAdapterAutoPaused(
  env: AdapterRecoveryEnv,
  upstreamResponse: Response,
): Promise<AdapterRecoveryStep> {
  const { options, req } = env.requestContext;
  const { parsed, route } = env.requestState;
  const { transportState, sendBudgetState, upstream } = env;
  if (isAutomaticReplayBlocked(upstreamResponse) || !wasAccountAutoPaused(upstreamResponse) || route.provider.authMode === "forward") {
    return { kind: "none", response: upstreamResponse };
  }
  const recovered = await recoverAutoPausedAccount({
    requestKey: transportState, reserve: sendBudgetState.reserveCredentialHop,
    remaining: transientSendCapFor(transientRetryPolicyFor(route.provider)?.attempts, sendBudgetState.targetSendsUsed),
    mapRefreshError: createAutoPauseRefreshErrorMapper(upstreamResponse, upstream, env.cleanupUpstreamAbort, transportState.copilotRefusalResponse, () => (options.abortSignal ?? req.signal).aborted, clientCancelledResponse),
    refresh: () => transportState.recoverAutoPausedSelection(parsed), refetch: () => env.rebuildAndRefetch("oauth-account-429"),
    setPermit: permit => { sendBudgetState.pendingHopPermit = permit; },
  });
  if (!recovered) return { kind: "break", response: upstreamResponse };
  if ("failed" in recovered) return { kind: "return", response: recovered.failed };
  return { kind: "continue", response: recovered };
}

async function recoverAdapterAntigravityAuthOrFault(
  env: AdapterRecoveryEnv,
  args: {
    upstreamResponse: Response;
    oauth401Attempted: boolean;
    antigravityAuthState: { attempted: boolean };
    antigravityFaultRotatable: (response: Response) => boolean;
    markFaultRotated: () => void;
    rotateAntigravityAuth: ReturnType<typeof createRotateAntigravityAuth>;
  },
): Promise<AdapterRecoveryStep> {
  const { options } = env.requestContext;
  const { route } = env.requestState;
  const { transportState } = env;
  const { upstreamResponse, oauth401Attempted, antigravityAuthState, antigravityFaultRotatable, markFaultRotated, rotateAntigravityAuth } = args;
  if (route.providerName === "google-antigravity" && upstreamResponse.status === 401 && !wasPermanentAccountRefusal(upstreamResponse)
    && oauth401Attempted && !antigravityAuthState.attempted && !isNonReplayableResponse(upstreamResponse)) {
    antigravityAuthState.attempted = true;
    const rotated = await rotateAntigravityAuth(upstreamResponse, "oauth-401");
    if (rotated) return { kind: "continue", response: rotated };
  }
  if (route.providerName === "google-antigravity" && upstreamResponse.status === 403 && transportState.activeAdapter.name === "google"
    && env.antigravityPoolActivated && !isNonReplayableResponse(upstreamResponse) && transportState.genericFailovers < transportState.genericFailoverLimit
    && ((!antigravityAuthState.attempted && await isAntigravityValidationRefusal(upstreamResponse, options.abortSignal)) || await isAntigravityAccessDeniedRefusal(upstreamResponse, options.abortSignal))) {
    antigravityAuthState.attempted = true;
    const rotated = await rotateAntigravityAuth(upstreamResponse, "oauth-account-403");
    if (rotated) return { kind: "continue", response: rotated };
  }
  if (antigravityFaultRotatable(upstreamResponse)) {
    markFaultRotated();
    const rotated = await rotateAntigravityAuth(upstreamResponse, "transient-5xx", sent =>
      rotateAntigravityAccountOnUpstreamFault(env.antigravityPoolActivated, sent.accountId, sent.generation, route.modelId));
    if (rotated) return { kind: "continue", response: rotated };
  }
  return { kind: "none", response: upstreamResponse };
}

export async function runAdapterRecoveryStepPipeline(
  env: AdapterRecoveryEnv,
  args: {
    upstreamResponse: Response; thinkingSignatureRecovery: ReturnType<typeof createAnthropicThinkingRecovery>;
    oauth401State: { attempted: boolean }; antigravityAuthState: { attempted: boolean };
    antigravityFaultRotatable: (response: Response) => boolean; markFaultRotated: () => void;
    rotateAntigravityAuth: ReturnType<typeof createRotateAntigravityAuth>; retryPoolKey: ReturnType<typeof createRetryPoolKey>;
    anthropicFastDowngradeGuard: AttemptSingleShotGuard; rateLimitPolicy: ReturnType<typeof rateLimitRetryPolicyFor>;
    rateLimitState: { retries: number }; opaqueBlobRecoveryGuard: OpaqueBlobRecoveryGuard;
    imageRecovery: ReturnType<typeof createAnthropicImageRecovery> | undefined;
    imageRetryState: { attempted: boolean }; consoleGoUploadRetryGuard: AttemptSingleShotGuard;
    reasoningEffortDowngradeGuard: AttemptSingleShotGuard;
    runGenericOAuthFailover: (response: Response) => Promise<AdapterRecoveryStep>;
  },
): Promise<AdapterRecoveryStep> {
  const { transportState } = env;
  let current = args.upstreamResponse;
  if (await args.thinkingSignatureRecovery.prepareHttp(current, transportState.activeAdapter.name)) {
    discardResponseBody(current);
    transportState.invalidateSameTargetRequest();
    const result = await env.rebuildAndRefetch("opaque-blob-rejection");
    return "failed" in result ? { kind: "return", response: result.failed } : { kind: "continue", response: result };
  }
  for (const step of [
    () => recoverAdapterOAuth401(env, { upstreamResponse: current, oauth401State: args.oauth401State, antigravityAuthState: args.antigravityAuthState, rotateAntigravityAuth: args.rotateAntigravityAuth }),
    () => recoverAdapterAntigravityAuthOrFault(env, { upstreamResponse: current, oauth401Attempted: args.oauth401State.attempted, antigravityAuthState: args.antigravityAuthState, antigravityFaultRotatable: args.antigravityFaultRotatable, markFaultRotated: args.markFaultRotated, rotateAntigravityAuth: args.rotateAntigravityAuth }),
    () => recoverAdapterKeyPool401(env, current, args.retryPoolKey),
    () => recoverAdapterAnthropicBillingKeys(env, current),
    () => recoverAdapterAnthropicFastDowngrade(env, current, args.anthropicFastDowngradeGuard),
    () => recoverAdapterSameTarget429(env, current, args.rateLimitPolicy, args.rateLimitState),
    () => recoverAdapterKeyPool429Or403(env, current, args.retryPoolKey),
    () => recoverAdapterAnthropicPool(env, current),
    () => args.runGenericOAuthFailover(current),
    () => recoverAdapterBodyShape(env, { upstreamResponse: current, opaqueBlobRecoveryGuard: args.opaqueBlobRecoveryGuard, imageRecovery: args.imageRecovery, imageRetryState: args.imageRetryState, consoleGoUploadRetryGuard: args.consoleGoUploadRetryGuard, reasoningEffortDowngradeGuard: args.reasoningEffortDowngradeGuard }),
  ]) {
    const outcome = await step();
    current = outcome.response;
    env.setUpstreamResponse(current);
    if (outcome.kind !== "none") return outcome;
  }
  return { kind: "none", response: current };
}
