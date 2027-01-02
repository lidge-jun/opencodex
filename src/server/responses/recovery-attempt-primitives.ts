import type { OAuthAccessSnapshot } from "../../oauth";
import { reselectQueuedMistralKey, selectProactiveApiKeyTransport } from "../../providers/key-failover";
import { isProviderApiKeyPaused, ProviderApiKeyPausedError } from "../../providers/api-key-pause";
import { providerAffinityGenerationIsCurrent, resolveCurrentProviderApiKeyTransport } from "../../providers/api-key-selection";
import { isTransientConsoleGoUploadRejection } from "../../providers/opencode-zen-rate-limit";
import { CONSOLE_GO_UPLOAD_RETRY_DELAY_MS, consoleGoUploadRejectionBody, refusedReasoningEffortDowngrade, withRawBodyReasoningEffort } from "./core-opaque-recovery";
import { clientCancelledResponse } from "./core-errors";
import { isAutomaticReplayBlocked, isReplayRefusalResponse, replayRefusalBodyCode, retainPacedRetryResponse, sleepWithAbort } from "../../lib/upstream-retry";
import type { OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../types";

export function discardResponseBody(response?: Response): void {
  try { void response?.body?.cancel().catch(() => undefined); } catch { /* already consumed or closed */ }
}

export interface AttemptSingleShotGuard { attempted: boolean; }

export function applyOAuthProviderAuthContext(
  parsed: OcxParsedRequest,
  providerName: string,
  snapshot: OAuthAccessSnapshot,
  retryParsed?: OcxParsedRequest,
): void {
  const secondary = retryParsed && retryParsed !== parsed ? retryParsed : undefined;
  if (providerName === "kiro") {
    const kiroContext = { ...(snapshot.kiro ?? {}) };
    parsed._kiroAuthContext = kiroContext;
    if (secondary) secondary._kiroAuthContext = { ...kiroContext };
    return;
  }
  if (providerName === "workbuddy-ai") {
    parsed._workbuddyAuthContext = snapshot.workbuddy;
    if (secondary) secondary._workbuddyAuthContext = snapshot.workbuddy;
    return;
  }
  if (providerName === "zed") {
    const zedContext = { userId: snapshot.providerUserId ?? "" };
    parsed._zedAuthContext = zedContext;
    if (secondary) secondary._zedAuthContext = { ...zedContext };
  }
}

export function resolveFreshApiKeyTransport(args: {
  config: OcxConfig;
  providerName: string;
  provider: OcxProviderConfig;
  triedKeyPoolKeys?: Set<string>;
  promptCacheKey?: string;
  allowDistributed?: boolean;
  keepSelection?: boolean;
  validateCandidate?: (candidate: OcxProviderConfig) => boolean;
  unavailableMessage: string;
}): OcxProviderConfig {
  const { config, providerName, provider } = args;
  if (!providerAffinityGenerationIsCurrent(config, providerName, provider)) {
    throw new Error("Provider affinity selection is no longer available");
  }
  const local = args.triedKeyPoolKeys !== undefined && provider._apiKeyAttempt?.requestLocal;
  let current = local
    ? reselectQueuedMistralKey(config, providerName, provider, args.triedKeyPoolKeys!, args.promptCacheKey)
    : resolveCurrentProviderApiKeyTransport(config, providerName, provider);
  const pacingRotates = provider.requestPacing?.enabled
    && (provider.requestPacing.keys || provider.requestPacing.keySelection === "round-robin");
  if (!args.keepSelection && !local && !current && ((args.allowDistributed && provider._apiKeyAttempt?.distributed) || pacingRotates)) {
    const fresh = resolveCurrentProviderApiKeyTransport(config, providerName, { ...provider, _apiKeyAttempt: undefined });
    if (fresh) current = selectProactiveApiKeyTransport(config, providerName, fresh) ?? fresh;
  }
  if (!current || (args.validateCandidate && !args.validateCandidate(current))) {
    if (!current?.apiKey && isProviderApiKeyPaused(config.providers[providerName])) {
      throw new ProviderApiKeyPausedError();
    }
    throw new Error(args.unavailableMessage);
  }
  return current;
}

type RecoveryStepOutcome =
  | { kind: "none" }
  | { kind: "continue"; response: Response }
  | { kind: "return"; response: Response }
  | { kind: "break" };

export async function attemptConsoleGoUploadRetry(args: {
  upstreamResponse: Response; guard: AttemptSingleShotGuard; outboundUrl: string | undefined; signal: AbortSignal;
  checkReplayRefusalBody?: boolean; budgetExhausted?: () => boolean; onCancel?: () => void;
  rebuildAndRefetch: () => Promise<Response | { failed: Response }>;
}): Promise<RecoveryStepOutcome> {
  if (args.guard.attempted) return { kind: "none" };
  const uploadRejectionBody = await consoleGoUploadRejectionBody(args.upstreamResponse, args.guard.attempted, args.signal);
  if (uploadRejectionBody === undefined || (args.checkReplayRefusalBody && replayRefusalBodyCode(uploadRejectionBody))
    || args.budgetExhausted?.() || !isTransientConsoleGoUploadRejection({ status: args.upstreamResponse.status, errorBody: uploadRejectionBody, outboundUrl: args.outboundUrl })) {
    return { kind: "none" };
  }
  args.guard.attempted = true;
  discardResponseBody(args.upstreamResponse);
  if (!args.signal.aborted) {
    try { await sleepWithAbort(CONSOLE_GO_UPLOAD_RETRY_DELAY_MS, args.signal); }
    catch { args.onCancel?.(); return { kind: "return", response: clientCancelledResponse() }; }
  }
  if (args.signal.aborted) { args.onCancel?.(); return { kind: "return", response: clientCancelledResponse() }; }
  const result = await args.rebuildAndRefetch();
  return "failed" in result ? { kind: "return", response: result.failed } : { kind: "continue", response: result };
}

export async function attemptReasoningEffortDowngrade(args: {
  upstreamResponse: Response; guard: AttemptSingleShotGuard; comboAttempt?: boolean; provider: OcxProviderConfig;
  parsed: OcxParsedRequest; signal: AbortSignal; updateRawBody?: boolean; budgetExhausted?: () => boolean;
  invalidateSameTargetRequest?: () => void; retainFailure?: () => Promise<Response | undefined>;
  breakOnSameFailure?: boolean; rebuildAndRefetch: (refusal?: Response) => Promise<Response | { failed: Response }>;
}): Promise<RecoveryStepOutcome> {
  if (isReplayRefusalResponse(args.upstreamResponse)) return { kind: "none" };
  const downgrade = await refusedReasoningEffortDowngrade(args.upstreamResponse, args.signal, args.guard, args.comboAttempt, { provider: args.provider, modelId: args.parsed.modelId, requested: args.parsed.options.reasoning });
  if (!downgrade || isAutomaticReplayBlocked(args.upstreamResponse) || args.budgetExhausted?.()) return { kind: "none" };
  args.guard.attempted = true;
  args.parsed.options.reasoning = downgrade.effort;
  if (args.updateRawBody) args.parsed._rawBody = withRawBodyReasoningEffort(args.parsed._rawBody, downgrade.effort);
  args.invalidateSameTargetRequest?.();
  const refusal = args.retainFailure ? await args.retainFailure()
    : args.comboAttempt ? await retainPacedRetryResponse(args.upstreamResponse, args.signal) : undefined;
  if (!refusal) discardResponseBody(args.upstreamResponse);
  const result = await args.rebuildAndRefetch(refusal);
  if ("failed" in result) return args.breakOnSameFailure && result.failed === refusal ? { kind: "break" } : { kind: "return", response: result.failed };
  if (refusal && refusal !== result) discardResponseBody(refusal);
  return { kind: "continue", response: result };
}
