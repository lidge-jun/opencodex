import { normalizeFinalKiroHttpError } from "../../adapters/kiro-retry";
import { OllamaLateAttributionBudgetError } from "../../adapters/ollama-native";
import type { AdapterRequest } from "../../adapters/base";
import { bridgeToResponsesSSE, buildResponseJSON, formatErrorResponse, formatUpstreamFailureResponse } from "../../bridge";
import { releaseCodexAuthContextProbeLease, unwrapUpstreamRetryEvidenceError } from "../../codex/auth-context";
import { recordSubagentQuotaFailureForThreadSpawn } from "../../codex/subagent-model-fallback";
import { isProxyError } from "../../lib/client-error-body";
import { CYBER_POLICY_ERROR_CODE } from "../../lib/errors";
import { redactSecretString } from "../../lib/redact";
import { resolveClientRetryAfter } from "../../lib/retry-after";
import { isTranslatorBudgetExceededError } from "../../lib/translator-budget";
import { carryReplayRefusal, isReplayRefusalCode, isTerminalResetReplacement, SendBudgetExhaustedError, UpstreamRetryEvidenceError } from "../../lib/upstream-retry";
import { classifyAnthropic429 } from "../../oauth/anthropic-rate-limit-policy";
import { QueuedMistralKeysExhaustedError } from "../../providers/key-failover";
import { applyMistralKeyScopeComboFailure, mistralKeyScopeRefusalResponse } from "../../providers/mistral-key-scope-refusal";
import { isXaiGrokOAuth } from "../../providers/xai-privacy-mode";
import type { AdapterEvent } from "../../types";
import type { AttemptRecoveryKind } from "../../usage/log";
import { AdmissionModelDeniedError, admissionModelDeniedResponse, projectAdmissionModelDeniedLog } from "../admission-model-scope";
import { trackStreamLifetime } from "../lifecycle";
import { recordUpstreamProviderErrorDetail } from "../request-log-failure-detail";
import { formatAdapterUpstreamFailure, openRouterFreeEndpointUnavailable } from "./adapter-failure-message";
import type { AdapterDispatchRequestState, AdapterDispatchTransportState, AdapterSendContext } from "./adapter-send";
import type { createAntigravityModelDenialRecovery } from "./antigravity-model-denial-recovery";
import { mapCodexAuthContextErrorToResponse } from "./codex-auth-error";
import { lateAttributionLimitResponse } from "./context-overflow";
import { isFixedCodexAccount } from "./core-codex-account";
import { consumeComboFailure, exhaustedAnthropicPoolLimit } from "./core-combo-failure";
import { anthropicPoolCooldownResponse, clientCancelledResponse, localOAuthPoolRefusalResponse, readDisplaySafeErrorText } from "./core-errors";
import type { ResponsesAdmissionState, ResponsesRequestContext } from "./core-options";
import { projectResponsesUpstreamRefusal, sanitizeNonReplayableUpstreamError } from "./non-replayable-error";
import { adapterBuildRefusal } from "./passthrough-build-error";
import { carryPolicyCandidateRefusal, HostedAdvisorSpendRefusal } from "./policy-request-scope";
import { discardResponseBody } from "./recovery-attempt-primitives";
import { spendLedgerStorageErrorResponse } from "./spend-storage-error";

export function answerAdapterLocalTerminal(
  ctx: AdapterSendContext,
  localTerminal: { reason: string },
): Response {
  const { options, logCtx } = ctx.requestContext;
  const { parsed, toolBridgeMaps, translatorBudget } = ctx.requestState;
  const { cancelResponseCompletion, notifyResponseComplete } = ctx.responseEffects;
  logCtx.localTerminalReason = localTerminal.reason;
  if (logCtx.activeAttempt) logCtx.activeAttempt.locallyAnswered = true;
  ctx.cleanupUpstreamAbort();
  ctx.upstream.abort();
  const terminalEvents: AdapterEvent[] = [{ type: "done", endTurn: true, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }];
  if (parsed.stream) {
    const localSse = bridgeToResponsesSSE(
      (async function* () { yield* terminalEvents; })(),
      parsed._responseModelId ?? parsed.modelId,
      toolBridgeMaps.toolNsMap, toolBridgeMaps.freeformToolNames, toolBridgeMaps.toolSearchToolNames,
      cancelResponseCompletion, 2_000,
      {
        translatorBudget, onCompletedResponse: notifyResponseComplete,
        ...(options.forceEmptyResponseId ? { responseId: "" } : {}),
        ...(options.onFirstOutput ? { onFirstOutput: options.onFirstOutput } : {}),
      },
    );
    const localTurnAc = new AbortController();
    return new Response(trackStreamLifetime(localSse, localTurnAc, undefined, options.turnAdmissionLease), {
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "keep-alive", "X-Accel-Buffering": "no" },
    });
  }
  const json = buildResponseJSON(terminalEvents, parsed._responseModelId ?? parsed.modelId, { translatorBudget });
  notifyResponseComplete(json);
  return new Response(JSON.stringify(json), { headers: { "Content-Type": "application/json" } });
}

export function mapAdapterBuildError(
  ctx: AdapterSendContext,
  err: unknown,
  opts?: { initialRequest?: AdapterRequest; preserveFailureResponse?: Response; recovery?: AttemptRecoveryKind },
): Response {
  const { options } = ctx.requestContext;
  const { route } = ctx.requestState;
  opts?.initialRequest?.releaseBodyObservation?.();
  if (opts?.preserveFailureResponse !== undefined || opts?.recovery !== undefined) {
    const buildRefusal = options.abortSignal?.aborted
      ? undefined
      : adapterBuildRefusal(err, ctx.admissionState.authCtx, route.codexAccountNamespace, () => { ctx.cleanupUpstreamAbort(); ctx.upstream.abort(); });
    if (buildRefusal) return buildRefusal;
    if (opts.preserveFailureResponse && opts.recovery !== "image-413" && opts.recovery !== "reasoning-effort-downgrade" && !options.abortSignal?.aborted) {
      return opts.preserveFailureResponse;
    }
  }
  ctx.cleanupUpstreamAbort();
  ctx.upstream.abort();
  if (options.abortSignal?.aborted) return clientCancelledResponse();
  if (err instanceof OllamaLateAttributionBudgetError) return lateAttributionLimitResponse();
  if (isTranslatorBudgetExceededError(err)) {
    return formatErrorResponse(413, "request_too_large", "request translation buffer exceeded the safe limit", { code: "translation_buffer_limit" });
  }
  if (opts?.preserveFailureResponse === undefined && opts?.recovery === undefined) {
    const buildRefusal = adapterBuildRefusal(err, ctx.admissionState.authCtx, route.codexAccountNamespace);
    if (buildRefusal) return buildRefusal;
  }
  return formatErrorResponse(400, "invalid_request_error", redactSecretString(err instanceof Error ? err.message : String(err)));
}

export function mapAdapterNonBudgetError(
  ctx: AdapterSendContext,
  err: unknown,
  recoveryCtx?: { recovery: AttemptRecoveryKind; preserveFailureResponse?: Response; queuedScopeRefusal?: Response; replacementAdmitted: boolean },
): Response | null {
  const { options, logCtx, req } = ctx.requestContext;
  const { route } = ctx.requestState;
  const aborted = Boolean(options.abortSignal?.aborted);
  if (!recoveryCtx) {
    ctx.cleanupUpstreamAbort();
    ctx.upstream.abort();
    if (aborted) return clientCancelledResponse();
  }
  const storageRefusal = !aborted && spendLedgerStorageErrorResponse(err, logCtx);
  if (storageRefusal) {
    if (recoveryCtx) { ctx.cleanupUpstreamAbort(); ctx.upstream.abort(); }
    releaseCodexAuthContextProbeLease(ctx.admissionState.authCtx);
    return storageRefusal;
  }
  const scopeRefusal = unwrapUpstreamRetryEvidenceError(err);
  if (recoveryCtx?.queuedScopeRefusal && !recoveryCtx.replacementAdmitted && scopeRefusal instanceof QueuedMistralKeysExhaustedError
    && !aborted && !ctx.upstream.signal.aborted && !req.signal.aborted) {
    return recoveryCtx.queuedScopeRefusal;
  }
  const refusal = err instanceof UpstreamRetryEvidenceError ? err.cause : err;
  const typedRefusal = recoveryCtx ? scopeRefusal : refusal;
  if (!aborted && typedRefusal instanceof HostedAdvisorSpendRefusal) {
    if (recoveryCtx) { ctx.cleanupUpstreamAbort(); ctx.upstream.abort(); releaseCodexAuthContextProbeLease(ctx.admissionState.authCtx); }
    return typedRefusal.response();
  }
  if (!aborted && typedRefusal instanceof AdmissionModelDeniedError) {
    if (recoveryCtx) { ctx.cleanupUpstreamAbort(); ctx.upstream.abort(); }
    releaseCodexAuthContextProbeLease(ctx.admissionState.authCtx);
    return admissionModelDeniedResponse(projectAdmissionModelDeniedLog(typedRefusal, logCtx));
  }
  const codexRefusal = !aborted && mapCodexAuthContextErrorToResponse(scopeRefusal, { now: Date.now(), accountSelector: route.codexAccountNamespace });
  if (codexRefusal) {
    if (recoveryCtx) { ctx.cleanupUpstreamAbort(); ctx.upstream.abort(); }
    releaseCodexAuthContextProbeLease(ctx.admissionState.authCtx);
    return codexRefusal;
  }
  if (recoveryCtx?.preserveFailureResponse && (recoveryCtx.recovery !== "reasoning-effort-downgrade" || err instanceof SendBudgetExhaustedError)
    && !recoveryCtx.replacementAdmitted && !aborted) {
    return recoveryCtx.preserveFailureResponse;
  }
  if (recoveryCtx) {
    ctx.cleanupUpstreamAbort();
    ctx.upstream.abort();
    if (aborted) return clientCancelledResponse();
  }
  return localOAuthPoolRefusalResponse(refusal, { comboAttempt: options.comboAttempt, logCtx }) ?? null;
}

export async function prepareAdapterFailureText(args: {
  upstreamResponse: Response;
  requestContext: Pick<ResponsesRequestContext, "options" | "logCtx">;
  requestState: AdapterDispatchRequestState;
  transportState: AdapterDispatchTransportState;
  upstream: AbortController;
  cleanupUpstreamAbort: () => void;
}): Promise<{ response: Response } | { upstreamResponse: Response; errorText: string; poolUsageLimit: ReturnType<typeof exhaustedAnthropicPoolLimit> }> {
  const { options, logCtx } = args.requestContext;
  const { route } = args.requestState;
  const { transportState, upstream, cleanupUpstreamAbort } = args;
  let upstreamResponse = args.upstreamResponse;
  if (route.providerName === "kiro") upstreamResponse = await normalizeFinalKiroHttpError(upstreamResponse, upstream.signal);
  const grokOAuth = isXaiGrokOAuth(route.providerName, route.provider);
  const poolUsageLimit = !options.comboAttempt || logCtx.comboQuotaOnlyFallback
    ? exhaustedAnthropicPoolLimit(upstreamResponse, route, transportState.anthropicInstance, transportState.anthropicRouteDecision) : null;
  if (options.comboAttempt) {
    if (poolUsageLimit) {
      discardResponseBody(upstreamResponse);
      upstreamResponse = anthropicPoolCooldownResponse(poolUsageLimit, { comboAttempt: true, logCtx });
    }
    const failure = await consumeComboFailure(upstreamResponse, options.abortSignal, Date.now(), logCtx, !isProxyError(upstreamResponse), grokOAuth)
      .finally(cleanupUpstreamAbort);
    const scoped = applyMistralKeyScopeComboFailure(route.provider, failure, logCtx);
    if (scoped) failure.response = carryPolicyCandidateRefusal(upstreamResponse, scoped);
    options.onConsumedComboFailure?.(failure);
    return { response: failure.response };
  }
  if (isTerminalResetReplacement(upstreamResponse)) {
    return {
      response: await sanitizeNonReplayableUpstreamError(upstreamResponse, upstream.signal, {
        terminalReplacement: true, grokOAuthLogCtx: grokOAuth ? logCtx : undefined,
      }).finally(cleanupUpstreamAbort),
    };
  }
  let errorText: string;
  try { errorText = await readDisplaySafeErrorText(upstreamResponse, upstream.signal, "unknown error"); }
  finally { cleanupUpstreamAbort(); }
  const refusal = projectResponsesUpstreamRefusal(upstreamResponse, errorText, grokOAuth ? logCtx : undefined);
  if (refusal) return { response: refusal };
  const mistralScopeRefusal = mistralKeyScopeRefusalResponse(route.provider, upstreamResponse.status, errorText, logCtx);
  if (mistralScopeRefusal) return { response: carryPolicyCandidateRefusal(upstreamResponse, carryReplayRefusal(upstreamResponse, mistralScopeRefusal.response)) };
  if (!isProxyError(upstreamResponse)) recordUpstreamProviderErrorDetail(logCtx, upstreamResponse.status, errorText, upstreamResponse);
  return { upstreamResponse, errorText, poolUsageLimit };
}

export function formatFinalAdapterUpstreamError(args: {
  upstreamResponse: Response;
  errorText: string;
  poolUsageLimit: ReturnType<typeof exhaustedAnthropicPoolLimit>;
  requestContext: Pick<ResponsesRequestContext, "options" | "config" | "logCtx" | "req">;
  admissionState: ResponsesAdmissionState;
  requestState: AdapterDispatchRequestState;
  transportState: AdapterDispatchTransportState;
  antigravityDenial: ReturnType<typeof createAntigravityModelDenialRecovery>;
}): Response {
  const { options, config, logCtx, req } = args.requestContext;
  const { route, inboundWire, subagentQuotaFailureModel, subagentFallbackAccountId } = args.requestState;
  const { upstreamResponse, errorText, poolUsageLimit, transportState, antigravityDenial } = args;
  if (!isFixedCodexAccount(args.admissionState.authCtx)) {
    recordSubagentQuotaFailureForThreadSpawn(
      req.headers, subagentQuotaFailureModel,
      upstreamResponse.status === 429 || upstreamResponse.status === 402
        ? upstreamResponse.status
        : `Provider error ${upstreamResponse.status}: ${redactSecretString(errorText.slice(0, 500))}`,
      config, subagentFallbackAccountId,
    );
  }
  if (poolUsageLimit) return anthropicPoolCooldownResponse(poolUsageLimit, { logCtx });
  const upstreamRetryAfter = upstreamResponse.headers.get("retry-after");
  const { normalized, message } = formatAdapterUpstreamFailure({
    status: upstreamResponse.status, errorText, route, upstreamRetryAfter,
    denialMessage: fallback => antigravityDenial.message(route.modelId, fallback), logCtx,
  });
  options.onCompactionRecoveryAdapterEvent?.({
    type: "error", status: upstreamResponse.status, errorType: normalized.type, code: normalized.code,
    message: "Structured upstream failure observed before client formatting",
  });
  const retryAfter = normalized.cyberPolicy ? undefined : resolveClientRetryAfter({
    status: upstreamResponse.status, message, upstreamRetryAfter,
    includeDefault: !(transportState.anthropicPoolAccountId && classifyAnthropic429(upstreamResponse.headers) === "request-scoped-unknown"),
  });
  return carryPolicyCandidateRefusal(upstreamResponse, carryReplayRefusal(upstreamResponse, formatUpstreamFailureResponse(
    upstreamResponse, normalized.code,
    openRouterFreeEndpointUnavailable(upstreamResponse.status, errorText, inboundWire, route) ? 529 : upstreamResponse.status,
    normalized.cyberPolicy ? (normalized.type ?? CYBER_POLICY_ERROR_CODE) : "upstream_error",
    message,
    {
      ...(normalized.cyberPolicy ? { code: CYBER_POLICY_ERROR_CODE } : isReplayRefusalCode(normalized.code) ? { code: normalized.code } : {}),
      ...(retryAfter !== undefined ? { retryAfter } : {}),
    },
  )));
}
