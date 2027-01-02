import { formatErrorResponse } from "../../bridge";
import { MAIN_CODEX_ACCOUNT_ID } from "../../codex/account-id";
import { codexAuthContextLogLabel } from "../../codex/account-label";
import { callerCodexWorkspaceAccountId, codexPoolAffinityKey, releaseCodexAuthContextProbeLease, type CodexAuthContext } from "../../codex/auth-context";
import type { NativeMainRefreshDependencies } from "../../codex/main-account";
import { conversationStateAccountId } from "../../codex/request-owned-affinity";
import { recordCodexUpstreamOutcome } from "../../codex/routing";
import { isRateLimitOrQuotaFailureMessage } from "../../lib/errors";
import { isLocalUpstream } from "../../lib/local-upstream";
import type { RequestExecutionBudget } from "../../lib/request-execution-budget";
import { classifyTransportFailureKind } from "../../lib/upstream-reachability";
import { carryReplayRefusal, carryReplayRefusalToClient, hasExplicitClientReplayVeto, hasUpstreamReplayRefusal, isAutomaticReplayBlocked, isReplayRefusalResponse, observedReplayRefusalCode, projectReplayRefusal, replayRefusalBodyVerdict, SendBudgetExhaustedError, UPSTREAM_RESET_REPLAY_REFUSED_CODE } from "../../lib/upstream-retry";
import { wasAccountAutoPaused, wasPermanentAccountRefusal } from "../../oauth/account-auto-pause";
import { commitReasoningReplayServingIdentity } from "../../responses/reasoning-replay-cache";
import { nativeCompactResponseSchema } from "../../responses/schema";
import { sealCredentialRefusal } from "../credential-recovery-attempt";
import { detachJson } from "../../lib/detached-json";
import { createInternalJsonRequest } from "../internal-json-request";
import { inspectResponseLogJson } from "../request-log";
import { applyAccountChangeConversationStateScrub, compactAlternateAffinityKey, conversationStateBindingFromAuth, rememberServingConversationStateIssuer } from "./account-change-state";
import { compactHandoffRoute, forgetCompactHandoffRoute } from "./compact-handoff-route";
import { applyCompactPoolQuotaHeaders, compactCancelledResponse, extractCodexResetHeaders, handleCompactTransportError, localCompactDispatchRefusal, recordCompactPoolOutcome, retainCompactRetryResponse, sendCompactAttempt, type CompactNativeContext } from "./compact-native-dispatch";
import { bufferCompactResponseWithBytes } from "./compact-response-body";
import { readPool401 } from "./core-auth";
import { bindCodexRescuingAccount, usesCodexForwardPoolAuth } from "./core-codex-account";
import { clientCancelledResponse } from "./core-errors";
import { rememberVetoedReasoningCiphertextRejection } from "./core-opaque-recovery";
import type { CompactionRoutingOverride } from "./compaction-routing";
import type { AttemptRecoveryKind } from "../../usage/log";

type AlternateCompactContext =
  | { authCtx: CodexAuthContext; provider: CompactNativeContext["state"]["compactProvider"]; headers: Headers }
  | { failure: Response }
  | null;

type CompactRefreshResult =
  | { ok: true; authCtx: CodexAuthContext; provider: CompactNativeContext["state"]["compactProvider"]; headers: Headers }
  | { ok: false; response: Response; quarantine?: boolean; quarantineGeneration?: number; quarantineEvidence?: Record<string, unknown> };

function scrubCompactStateForAlternate(
  ctx: CompactNativeContext,
  raw: Record<string, unknown>,
  alternateAuthCtx: CodexAuthContext,
  alternateHeaders: Headers,
): void {
  const affinityKey = compactAlternateAffinityKey(ctx.state.authCtx, () => codexPoolAffinityKey(ctx.req.headers)) ?? codexPoolAffinityKey(ctx.req.headers);
  const priorAccountId = conversationStateAccountId(ctx.state.authCtx);
  const binding = conversationStateBindingFromAuth(alternateAuthCtx, affinityKey)
    ?? (alternateAuthCtx.kind === "main" && priorAccountId && affinityKey
      ? { bindingKey: affinityKey, accountId: priorAccountId === MAIN_CODEX_ACCOUNT_ID ? "__caller_main__" : MAIN_CODEX_ACCOUNT_ID }
      : null);
  if (!binding) return;
  for (const body of [raw, ctx.compactBody]) {
    applyAccountChangeConversationStateScrub({
      body, headers: alternateHeaders, bindingKey: binding.bindingKey, servingAccountId: binding.accountId, priorAccountId, logCtx: ctx.logCtx,
    });
  }
}

export async function recoverNativeCompactPool401(
  ctx: CompactNativeContext,
  preserveConfiguredRefusal: boolean,
  configuredSendBudgetExhausted: () => boolean,
  refreshers: {
    refreshPool: (args: {
      req: Request; admission?: CompactNativeContext["admission"]; config: CompactNativeContext["config"]; modelId: string;
      provider: CompactNativeContext["state"]["compactProvider"]; codexAccountMode?: CompactNativeContext["route"]["codexAccountMode"];
      substituteMainCredential: boolean; options: { nativeMainRefreshDependencies?: NativeMainRefreshDependencies };
      authCtx: Extract<CodexAuthContext, { kind: "pool" }>; codexAccountNamespace?: string; rejection?: Awaited<ReturnType<typeof readPool401>>;
    }) => Promise<CompactRefreshResult>;
    refreshNativeMain: (args: {
      req: Request; admission?: CompactNativeContext["admission"]; config: CompactNativeContext["config"]; modelId: string;
      provider: CompactNativeContext["state"]["compactProvider"]; codexAccountMode?: CompactNativeContext["route"]["codexAccountMode"];
      substituteMainCredential: boolean; options: { nativeMainRefreshDependencies?: NativeMainRefreshDependencies };
      authCtx: CodexAuthContext;
    }) => Promise<CompactRefreshResult>;
  },
  nativeMainRefreshDependencies?: NativeMainRefreshDependencies,
): Promise<Response | undefined> {
  let upstream = ctx.state.upstream!;
  const authCtx = ctx.state.authCtx;
  if (upstream.status !== 401 || wasPermanentAccountRefusal(upstream) || (authCtx.kind !== "main-pool" && authCtx.kind !== "pool")
    || ctx.gatewayTransport || !usesCodexForwardPoolAuth(authCtx, ctx.state.compactProvider)
    || await hasUpstreamReplayRefusal(upstream, ctx.req.signal, { requireCompleteBody: true }) || ctx.req.signal.aborted) {
    return undefined;
  }
  const canReplay = !configuredSendBudgetExhausted();
  const rejection = await readPool401(authCtx, upstream, ctx.req.signal);
  if (canReplay) sealCredentialRefusal(ctx.logCtx, upstream.status, "oauth-401");
  if (canReplay && !preserveConfiguredRefusal) await upstream.body?.cancel().catch(() => undefined);
  if (canReplay && preserveConfiguredRefusal) upstream = ctx.state.upstream = await retainCompactRetryResponse(ctx, upstream);
  const poolAuthCtx = authCtx.kind === "pool" ? authCtx : undefined;
  ctx.state.storedPool401ReplayAttempted = poolAuthCtx !== undefined;
  const refreshArgs = {
    req: ctx.req, admission: ctx.admission, config: ctx.config, modelId: ctx.selectedModelId,
    provider: ctx.state.compactProvider, codexAccountMode: ctx.route.codexAccountMode,
    substituteMainCredential: ctx.substituteMainCredential, options: { nativeMainRefreshDependencies },
  };
  const poolReplay = poolAuthCtx
    ? await refreshers.refreshPool({ ...refreshArgs, authCtx: poolAuthCtx, codexAccountNamespace: ctx.route.codexAccountNamespace, rejection })
    : undefined;
  const replay = poolReplay ?? await refreshers.refreshNativeMain({ ...refreshArgs, authCtx });
  if (poolAuthCtx && poolReplay && !poolReplay.ok && poolReplay.quarantine) {
    recordCodexUpstreamOutcome(ctx.config, poolAuthCtx.accountId, 401, {
      threadId: poolAuthCtx.affinityKey, fixedAccount: poolAuthCtx.fixedAccount, modelId: ctx.selectedModelId,
      writerGeneration: poolAuthCtx.writerGeneration, credentialGeneration: poolReplay.quarantineGeneration ?? poolAuthCtx.generation, ...poolReplay.quarantineEvidence,
    });
  }
  if (!canReplay) {
    if (!replay.ok) await replay.response.body?.cancel().catch(() => undefined);
    if (ctx.req.signal.aborted) { await upstream.body?.cancel().catch(() => undefined); return clientCancelledResponse(); }
    ctx.state.pool401OutcomeSettled = true;
    return undefined;
  }
  if (!replay.ok) {
    if (preserveConfiguredRefusal) await upstream.body?.cancel().catch(() => undefined);
    if (!poolAuthCtx) recordCompactPoolOutcome(ctx, ctx.state.outcomeCtx, replay.response.status === 401 ? 401 : "connect_neutral");
    return replay.response;
  }
  return replayRefreshedCompact401(ctx, replay, preserveConfiguredRefusal);
}

async function replayRefreshedCompact401(
  ctx: CompactNativeContext,
  replay: { authCtx: CodexAuthContext; provider: CompactNativeContext["state"]["compactProvider"]; headers: Headers },
  preserveConfiguredRefusal: boolean,
): Promise<Response | undefined> {
  const rejectedAuthCtx = ctx.state.authCtx;
  const rejectedLabel = ctx.logCtx.accountLogLabel;
  const rejected = ctx.state.upstream!;
  ctx.state.authCtx = ctx.state.outcomeCtx = replay.authCtx;
  ctx.state.compactProvider = replay.provider;
  ctx.state.headers = replay.headers;
  const replayBinding = conversationStateBindingFromAuth(replay.authCtx, codexPoolAffinityKey(ctx.req.headers));
  if (replayBinding) {
    applyAccountChangeConversationStateScrub({ body: ctx.compactBody, headers: ctx.state.headers, bindingKey: replayBinding.bindingKey, servingAccountId: replayBinding.accountId, logCtx: ctx.logCtx });
  }
  ctx.logCtx.accountLogLabel = codexAuthContextLogLabel(replay.authCtx, ctx.config);
  try {
    ctx.state.upstream = await sendCompactAttempt(ctx, ctx.state.compactProvider, ctx.state.headers, "single", ctx.state.authCtx, { recovery: "oauth-401" });
    if (preserveConfiguredRefusal) await rejected.body?.cancel().catch(() => undefined);
    return undefined;
  } catch (err) {
    if (ctx.req.signal.aborted) { recordCompactPoolOutcome(ctx, ctx.state.outcomeCtx, 499); return compactCancelledResponse(); }
    if (preserveConfiguredRefusal && err instanceof SendBudgetExhaustedError) {
      releaseCodexAuthContextProbeLease(ctx.state.authCtx);
      ctx.state.authCtx = ctx.state.outcomeCtx = rejectedAuthCtx;
      ctx.logCtx.accountLogLabel = rejectedLabel;
      ctx.state.pool401OutcomeSettled = true;
      return undefined;
    }
    if (preserveConfiguredRefusal) await rejected.body?.cancel().catch(() => undefined);
    const localRefusal = localCompactDispatchRefusal(ctx, err);
    if (localRefusal) return localRefusal;
    recordCompactPoolOutcome(ctx, ctx.state.outcomeCtx, classifyTransportFailureKind(err));
    return formatErrorResponse(502, "upstream_error", "Failed to connect to compact upstream");
  }
}

export async function dispatchAlternateCompactAccount(args: {
  ctx: CompactNativeContext;
  raw: Record<string, unknown>;
  mode: "quota" | "transient";
  alternate: AlternateCompactContext | undefined;
  firstStatus: number;
  firstRetryAfter: string | null;
  firstResetAt: string[];
  recovery?: AttemptRecoveryKind;
  preserveConfiguredRefusal: boolean;
  shouldRetryScopedQuota?: (upstream: Response, currentWorkspace: string, alternateWorkspace: string | undefined, signal?: AbortSignal) => Promise<boolean>;
}): Promise<Response | undefined> {
  const { ctx, raw, mode, alternate, firstStatus, firstRetryAfter, firstResetAt, preserveConfiguredRefusal } = args;
  let upstream = ctx.state.upstream!;
  if (!alternate) return undefined;
  if ("failure" in alternate) {
    await applyCompactPoolQuotaHeaders(ctx.state.authCtx, ctx.route.modelId, upstream);
    recordCompactPoolOutcome(ctx, ctx.state.authCtx, firstStatus, { retryAfter: firstRetryAfter, resetAt: firstResetAt });
    await upstream.body?.cancel().catch(() => undefined);
    return alternate.failure;
  }
  const abortCancelled = () => {
    releaseCodexAuthContextProbeLease(alternate.authCtx);
    recordCompactPoolOutcome(ctx, ctx.state.outcomeCtx, 499);
    void upstream.body?.cancel(ctx.req.signal.reason).catch(() => undefined);
    return compactCancelledResponse();
  };
  if (ctx.req.signal.aborted) return abortCancelled();
  if (mode === "quota" && args.shouldRetryScopedQuota && (ctx.state.authCtx.kind === "pool" || ctx.state.authCtx.kind === "main-pool")) {
    const alternateWorkspace = alternate.authCtx.kind === "pool" || alternate.authCtx.kind === "main-pool"
      ? alternate.authCtx.chatgptAccountId : callerCodexWorkspaceAccountId(ctx.req.headers);
    const sharedWorkspaceScope = !await args.shouldRetryScopedQuota(upstream, ctx.state.authCtx.chatgptAccountId, alternateWorkspace, ctx.req.signal);
    if (ctx.req.signal.aborted) return abortCancelled();
    if (sharedWorkspaceScope) { releaseCodexAuthContextProbeLease(alternate.authCtx); return undefined; }
  }
  if (preserveConfiguredRefusal) upstream = ctx.state.upstream = await retainCompactRetryResponse(ctx, upstream);
  const rejected = upstream;
  const rejectedLabel = ctx.logCtx.accountLogLabel;
  if (mode === "quota") {
    const recordMove = async () => {
      await applyCompactPoolQuotaHeaders(ctx.state.authCtx, ctx.route.modelId, rejected);
      recordCompactPoolOutcome(ctx, ctx.state.authCtx, rejected.status, {
        retryAfter: firstRetryAfter, resetAt: firstResetAt,
        ...(alternate.authCtx.accountId ? { promoteAccountId: alternate.authCtx.accountId } : {}),
      });
      await rejected.body?.cancel().catch(() => undefined);
      ctx.state.outcomeCtx = alternate.authCtx;
    };
    if (!preserveConfiguredRefusal) await recordMove();
    ctx.logCtx.accountLogLabel = codexAuthContextLogLabel(alternate.authCtx, ctx.config);
    scrubCompactStateForAlternate(ctx, raw, alternate.authCtx, alternate.headers);
    try {
      ctx.state.upstream = await sendCompactAttempt(ctx, alternate.provider, alternate.headers, "single", alternate.authCtx, { recovery: args.recovery });
    } catch (err) {
      if (!preserveConfiguredRefusal || !(err instanceof SendBudgetExhaustedError) || ctx.req.signal.aborted) {
        if (preserveConfiguredRefusal) await recordMove();
        return handleCompactTransportError(ctx, err);
      }
      ctx.logCtx.accountLogLabel = rejectedLabel;
      releaseCodexAuthContextProbeLease(alternate.authCtx);
    }
    if (preserveConfiguredRefusal && ctx.state.upstream !== rejected) await recordMove();
    if (ctx.state.upstream !== rejected) {
      bindCodexRescuingAccount({ firstAuthCtx: ctx.state.authCtx, retryAuthCtx: alternate.authCtx, outcomeStatus: firstStatus, succeeded: ctx.state.upstream!.ok, modelId: ctx.selectedModelId });
    }
    return undefined;
  }
  ctx.logCtx.accountLogLabel = codexAuthContextLogLabel(alternate.authCtx, ctx.config);
  scrubCompactStateForAlternate(ctx, raw, alternate.authCtx, alternate.headers);
  const recordFirstMove = () => {
    recordCompactPoolOutcome(ctx, ctx.state.authCtx, firstStatus, { retryAfter: firstRetryAfter, resetAt: firstResetAt });
    void rejected.body?.cancel().catch(() => undefined);
    ctx.state.outcomeCtx = alternate.authCtx;
  };
  let alternateDispatched = false;
  try {
    ctx.state.upstream = await sendCompactAttempt(ctx, alternate.provider, alternate.headers, "single", alternate.authCtx, { onDispatch: () => { alternateDispatched = true; } });
    recordFirstMove();
  } catch (err) {
    if (alternateDispatched) { recordFirstMove(); return handleCompactTransportError(ctx, err); }
    ctx.logCtx.accountLogLabel = rejectedLabel;
    releaseCodexAuthContextProbeLease(alternate.authCtx);
  }
  return undefined;
}

async function tryRememberedCompactHandoff(
  ctx: CompactNativeContext,
  raw: { model: string; [key: string]: unknown },
  buffered: Response,
  retryHandoffCompact: (fallbackReq: Request, budget: RequestExecutionBudget) => Promise<Response>,
): Promise<Response | undefined> {
  const fallbackModel = compactHandoffRoute(ctx.req, ctx.admission, raw.model);
  if (!fallbackModel || ctx.req.signal.aborted) return undefined;
  const fallbackReq = createInternalJsonRequest(ctx.req.url, { headers: ctx.req.headers, signal: ctx.req.signal },
    detachJson({ ...raw, model: fallbackModel }));
  try {
    const fallback = await retryHandoffCompact(fallbackReq, ctx.sendBudget);
    if (fallback.ok || fallback.status === 499 || isAutomaticReplayBlocked(fallback)) {
      void buffered.body?.cancel().catch(() => undefined);
      return fallback;
    }
    await fallback.body?.cancel().catch(() => undefined);
  } catch {
    /* preserve primary rejection when remembered handoff route fails */
  }
  return undefined;
}

function commitGatewayCompactReplayIdentity(
  compactText: string,
  scope: Parameters<typeof commitReasoningReplayServingIdentity>[0],
): void {
  try {
    if (nativeCompactResponseSchema.safeParse(JSON.parse(compactText)).success) {
      commitReasoningReplayServingIdentity(scope);
    }
  } catch {
    /* malformed compact JSON cannot establish serving provenance */
  }
}

export async function finalizeBufferedCompactResponse(args: {
  ctx: CompactNativeContext;
  raw: { model: string; [key: string]: unknown };
  compactionRoutingOverride?: CompactionRoutingOverride | null;
  preserveConfiguredRefusal: boolean;
  configuredSendBudgetExhausted: () => boolean;
  retryHandoffCompact: (fallbackReq: Request, budget: RequestExecutionBudget) => Promise<Response>;
}): Promise<{ response?: Response; nativeNotFound?: Response }> {
  const { ctx, raw, preserveConfiguredRefusal, configuredSendBudgetExhausted } = args;
  const upstream = ctx.state.upstream!;
  if (ctx.state.outcomeCtx.kind === "pool") await applyCompactPoolQuotaHeaders(ctx.state.outcomeCtx, ctx.route.modelId, upstream);
  const retryAfter = upstream.headers.get("retry-after");
  const resetAt = extractCodexResetHeaders(upstream.headers);
  await hasUpstreamReplayRefusal(upstream, ctx.req.signal, { requireCompleteBody: true });
  const bufferedResult = await bufferCompactResponseWithBytes(upstream, ctx.req.signal, ctx.config.stallTimeoutSec, isLocalUpstream(ctx.state.compactUrl));
  const buffered = bufferedResult.response;
  const nativeAttempt = ctx.nativeCompactAttempts.get(upstream);
  ctx.nativeCompactAttempts.delete(upstream);
  try {
    if (nativeAttempt && upstream.status === 400 && isAutomaticReplayBlocked(upstream)) {
      await rememberVetoedReasoningCiphertextRejection({ response: buffered, outboundBody: nativeAttempt.outboundBody, parsed: nativeAttempt.parsed, signal: ctx.req.signal });
    }
    if (nativeAttempt) nativeAttempt.outboundBody = "";
    const bufferedErrorText = buffered.ok ? "" : bufferedResult.bytes ? new TextDecoder().decode(bufferedResult.bytes) : await buffered.clone().text().catch(() => "");
    if (!buffered.ok) bufferedResult.bytes = undefined;
    const classifyBufferedStatus = () => {
      const replayRefused = isReplayRefusalResponse(upstream);
      const observedRefusal = observedReplayRefusalCode(upstream);
      const bodyRefusal = observedRefusal || !bufferedErrorText ? undefined : replayRefusalBodyVerdict(bufferedErrorText);
      const refusalCode = observedRefusal ?? bodyRefusal?.refusalCode;
      const explicitQuotaStatus = !replayRefused && (buffered.status === 429 || buffered.status === 402);
      const bodyInferredQuota = !replayRefused && !buffered.ok && !explicitQuotaStatus && isRateLimitOrQuotaFailureMessage(bufferedErrorText);
      return { replayRefused, bodyRefusal, refusalCode, explicitQuotaStatus, bodyInferredQuota };
    };
    const { replayRefused, bodyRefusal, refusalCode, explicitQuotaStatus, bodyInferredQuota } = classifyBufferedStatus();
    if (buffered.status === 499) { recordCompactPoolOutcome(ctx, ctx.state.outcomeCtx, 499); return { response: buffered }; }
    if (!ctx.state.pool401OutcomeSettled) {
      recordCompactPoolOutcome(ctx, ctx.state.outcomeCtx, bodyInferredQuota ? 429 : replayRefused ? 502 : upstream.status, { retryAfter, resetAt });
    }
    const recordBufferedSuccess = async (): Promise<void> => {
      const compactText = bufferedResult.bytes ? new TextDecoder().decode(bufferedResult.bytes) : await buffered.clone().text();
      bufferedResult.bytes = undefined;
      if (ctx.gatewayTransport && nativeAttempt?.parsed) {
        commitGatewayCompactReplayIdentity(compactText, nativeAttempt.parsed._reasoningReplayScope);
      }
      inspectResponseLogJson(ctx.logCtx, compactText);
      if (!args.compactionRoutingOverride) forgetCompactHandoffRoute(ctx.req, ctx.admission);
      rememberServingConversationStateIssuer(ctx.state.outcomeCtx, codexPoolAffinityKey(ctx.req.headers));
    };
    if (buffered.ok) {
      await recordBufferedSuccess();
    } else if (!refusalCode && !isAutomaticReplayBlocked(upstream) && !args.compactionRoutingOverride
      && (explicitQuotaStatus || bodyInferredQuota) && !configuredSendBudgetExhausted()
      && (!ctx.state.storedPool401ReplayAttempted || wasAccountAutoPaused(upstream))) {
      const handoff = await tryRememberedCompactHandoff(ctx, raw, buffered, args.retryHandoffCompact);
      if (handoff) return { response: handoff };
    }
    if (buffered.status !== 499 && (refusalCode || replayRefused)) {
      void buffered.body?.cancel().catch(() => undefined);
      return { response: carryReplayRefusal(upstream, projectReplayRefusal(refusalCode ?? UPSTREAM_RESET_REPLAY_REFUSED_CODE, hasExplicitClientReplayVeto(upstream) || bodyRefusal?.explicitVeto)) };
    }
    if (buffered.status !== 404 || isAutomaticReplayBlocked(upstream) || configuredSendBudgetExhausted()) {
      return { response: carryReplayRefusalToClient(upstream, buffered) };
    }
    return { nativeNotFound: preserveConfiguredRefusal ? buffered : undefined };
  } finally {
    bufferedResult.bytes = undefined;
  }
}
