import { formatErrorResponse } from "../../bridge";
import { applyCodexRoutingHint, isolateCodexPoolClientMetadata } from "../../codex/forward-transport-headers";
import { codexProbeLeaseId, codexProbeQuotaScope, codexTransientProbeGrant, createCodexAuthDispatchGuard, releaseCodexAuthContextProbeLease, unwrapUpstreamRetryEvidenceError, type CodexAuthContext } from "../../codex/auth-context";
import { CodexDaybreakGrantError, CodexDaybreakSelectionError } from "../../codex/daybreak-model-choice";
import { isKeyedRequestOwnedMain, releaseRequestOwnedMainOnOutcome } from "../../codex/request-owned-affinity";
import { recordCodexUpstreamOutcome, type CodexUpstreamOutcome } from "../../codex/routing";
import { codexFailureWindowOutcomeMeta } from "../../codex/routing/failure-window";
import { buildResponsesTransport } from "../../adapters/openai-responses/transport";
import { dropResponsesReasoningInputItems } from "../../adapters/openai-responses/reasoning";
import { requiresPlaintextReasoningReplay } from "../../adapters/openai-responses/passthrough";
import { sanitizeReasoningInputContent } from "../../adapters/openai-responses/reasoning";
import { repairUrlCitationAnnotations, scrubOcxCompactionItems, stripCanonicalOnlyChatgptTopLevelFields, stripCanonicalOnlyInputItems, stripCanonicalOnlyTopLevelFields, stripInternalChatMessageMetadataPassthrough } from "../../adapters/openai-responses/request-strips";
import { jevPacingHistoryActive } from "../../combos/jev-quota-pacing-history";
import { isLocalUpstream } from "../../lib/local-upstream";
import { redactSecretString } from "../../lib/redact";
import { createPhysicalSendReporter, rebindPhysicalSend, type RequestExecutionBudget } from "../../lib/request-execution-budget";
import { classifyTransportFailureKind } from "../../lib/upstream-reachability";
import { applyUpstreamRecoveryInit, errorDestinationLabel, fetchWithTransientRetry, isNonReplayableResponse, retainPacedRetryResponse, SendBudgetExhaustedError, type UpstreamSendRecovery } from "../../lib/upstream-retry";
import { captureAccountAutoPauseAttempt, wasPermanentAccountRefusal } from "../../oauth/account-auto-pause";
import { ProviderApiKeyPausedError } from "../../providers/api-key-pause";
import { distributedKeyPhysicalFetch } from "../../providers/api-key-response-ownership";
import { providerApiKeySelectionIsCurrent } from "../../providers/api-key-selection";
import { captureServiceTier } from "../../providers/fastwire";
import { transientRetryPolicyFor } from "../../providers/key-failover";
import { resolveProviderApiKey } from "../../providers/key-store";
import { stampApiKeyAccountLabel } from "../../providers/label";
import { isCanonicalOpenAiForwardProvider, supportsNativeResponsesCompactEndpoint } from "../../providers/openai-tiers";
import { destinationDecodesNativeCompactionBlob, isOpenAiOperatedResponsesDestination } from "../../providers/openai-tiers-destination";
import { passiveKeyPhysicalFetch } from "../../providers/passive-key-observation";
import { rewriteRoutedCustomToolsForUpstream, RoutedCustomToolCompatError, validateFinalCustomToolCompatibility } from "../../responses/custom-tool-compat";
import { InvalidRetainedCompactionEnvelopeError } from "../../responses/retained-compaction";
import type { RouteResult } from "../../router";
import { resolveConnectTimeoutMs } from "../../stall-timeout";
import type { OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../types";
import { beginDaybreakObservation } from "../../usage/daybreak-program";
import type { AttemptRecoveryKind } from "../../usage/log";
import { projectCapturedCustomToolPolicy } from "../adapter-resolve";
import type { DataPlaneAdmission } from "../auth-cors";
import { noteCredentialAttemptSend } from "../credential-recovery-attempt";
import type { RequestLogContext } from "../request-log";
import { unboundPoolSpendRefusalResponse } from "../workflow-refusal";
import { mapCodexAuthContextErrorToResponse } from "./codex-auth-error";
import { compactDaybreakGuard } from "./codex-daybreak-wire";
import { readCompactResponseBytes } from "./compact-response-body";
import { jsonProviderContextOverflowResponse } from "./context-overflow";
import { readPool401 } from "./core-auth";
import { codexPoolAccountEgressRoute, usesCodexForwardPoolAuth } from "./core-codex-account";
import { applyNativeCompactReasoningReplay, compactReplayBodyHasReadableContinuation, NativeCompactContextUnavailableError } from "./core-replay";
import { fetchWithHeaderTimeout } from "./header-timeout";
import { providerFetch } from "./provider-fetch";
import { safeHostLabel } from "./upstream-host";
import { sendWithConnectionPolicy } from "./http-send";
import { recordJevPacingDispatch } from "./jev-quota-pacing-apply";
import { requestPacingOverloadResponse } from "./pacing-overload";
import { resolveFreshApiKeyTransport } from "./recovery-attempt-primitives";
import { sendSingleCompactRecovery, transientSendCapFor } from "./request-send-budget";
import { spendLedgerStorageErrorResponse } from "./spend-storage-error";
import type { UpstreamHostCircuitGuard } from "./upstream-host-circuit";

interface CompactNativeRuntimeState {
  authCtx: CodexAuthContext;
  outcomeCtx: CodexAuthContext;
  compactProvider: OcxProviderConfig;
  headers: Headers;
  compactUrl: string;
  upstream?: Response;
  storedPool401ReplayAttempted: boolean;
  pool401OutcomeSettled: boolean;
}

export interface CompactNativeContext {
  req: Request;
  config: OcxConfig;
  logCtx: RequestLogContext;
  admission?: DataPlaneAdmission;
  route: RouteResult;
  selectedModelId: string;
  nativeBlue: boolean;
  substituteMainCredential: boolean;
  compactPrincipalId?: string;
  gatewayTransport?: ReturnType<typeof buildResponsesTransport>;
  gatewayReplayParsed?: OcxParsedRequest;
  compactBody: Record<string, unknown>;
  sendBudget: RequestExecutionBudget;
  enteredWithConfiguredSend: boolean;
  hostCircuit: UpstreamHostCircuitGuard;
  applyConfiguredHeaders: (headers: Headers, provider: OcxProviderConfig, includeSessionId: boolean) => void;
  nativeCompactAttempts: WeakMap<Response, { outboundBody: string; parsed: OcxParsedRequest }>;
  state: CompactNativeRuntimeState;
}

export const compactCancelledResponse = (): Response =>
  formatErrorResponse(499, "client_cancelled", "Client cancelled compact request");

export const extractCodexResetHeaders = (headers: Headers): string[] =>
  [headers.get("x-codex-primary-reset-at"), headers.get("x-codex-secondary-reset-at"), headers.get("x-codex-tertiary-reset-at")].filter(Boolean) as string[];

export async function applyCompactPoolQuotaHeaders(ctx: CodexAuthContext, modelId: string, response: Response): Promise<void> {
  if (ctx.kind !== "pool" && ctx.kind !== "main-pool") return;
  const { applyAccountQuotaFromUpstreamHeaders } = await import("../../codex/quota");
  applyAccountQuotaFromUpstreamHeaders(
    ctx.accountId, response.headers, ctx.writerGeneration,
    ctx.kind === "main-pool" ? ctx.mainQuotaWriter : undefined,
    { modelId, poolWriter: ctx.kind === "pool" ? ctx.poolQuotaWriter : undefined, poolResponse: ctx.kind === "pool" },
  );
}

export function recordCompactPoolOutcome(
  ctx: CompactNativeContext,
  authCtx: CodexAuthContext,
  outcome: CodexUpstreamOutcome,
  meta: { retryAfter?: string | null; resetAt?: unknown | unknown[]; promoteAccountId?: string } = {},
): void {
  if (ctx.gatewayTransport) return;
  const currentUpstream = ctx.state.upstream;
  if ((outcome === 401 || outcome === 403) && currentUpstream && wasPermanentAccountRefusal(currentUpstream)) return;
  if (!usesCodexForwardPoolAuth(authCtx, ctx.route.provider)) {
    if (isKeyedRequestOwnedMain(authCtx) && typeof outcome === "number"
      && (!currentUpstream || !isNonReplayableResponse(currentUpstream))
      && isCanonicalOpenAiForwardProvider(ctx.route.provider)) {
      releaseRequestOwnedMainOnOutcome(authCtx, outcome, ctx.selectedModelId);
    }
    return;
  }
  recordCodexUpstreamOutcome(ctx.config, authCtx.accountId, outcome, {
    ...meta,
    ...codexFailureWindowOutcomeMeta(authCtx),
    threadId: authCtx.kind === "pool" || authCtx.kind === "main-pool" ? authCtx.affinityKey : undefined,
    fixedAccount: authCtx.fixedAccount,
    modelId: ctx.selectedModelId,
    probeLeaseId: codexProbeLeaseId(authCtx),
    ...(authCtx.kind === "pool" ? { credentialGeneration: authCtx.generation } : {}),
    probeQuotaScope: codexProbeQuotaScope(authCtx),
    transientProbe: codexTransientProbeGrant(authCtx),
    writerGeneration: authCtx.kind === "pool" || authCtx.kind === "main-pool" ? authCtx.writerGeneration : undefined,
  });
}

function buildCompactSendBody(
  ctx: CompactNativeContext,
  sendProvider: OcxProviderConfig,
  sendAuthCtx: CodexAuthContext,
  wireHeaders: Headers,
): { body: Record<string, unknown>; parsed?: OcxParsedRequest; requestedBlue: boolean } {
  const replay = applyNativeCompactReasoningReplay({
    replayParsed: ctx.gatewayReplayParsed, compactBody: ctx.compactBody, providerName: ctx.route.providerName,
    provider: sendProvider, adapterName: sendProvider.adapter, codexAuthContext: sendAuthCtx, forwardHeaders: wireHeaders,
  });
  const replayParsed = replay.parsed;
  const isOpenAi = isOpenAiOperatedResponsesDestination(sendProvider);
  const requirePlaintext = !isOpenAi && requiresPlaintextReasoningReplay(sendProvider);
  const destinationDecodesNative = destinationDecodesNativeCompactionBlob(sendProvider);
  const stripNativeCompaction = replayParsed?._stripNativeCompactionEncryptedContent === true;
  let replayBody = (replayParsed
    ? sanitizeReasoningInputContent(replay.body, {
      preserveRawReasoningContent: !isOpenAi && sendProvider.preserveResponsesReasoningContent === true,
      dropNullContentChannel: !isOpenAi,
      stripEncryptedContent: replayParsed._stripReasoningEncryptedContent === true || requirePlaintext,
      dropForeignItemId: replayParsed._dropForeignReasoningItemIds === true,
      requirePlaintextReasoning: requirePlaintext,
    })
    : scrubOcxCompactionItems(ctx.compactBody, destinationDecodesNative, false)) as Record<string, unknown>;
  if (!isOpenAi && sendProvider.dropResponsesReasoningItems === true) replayBody = dropResponsesReasoningInputItems(replayBody) as Record<string, unknown>;
  if (!isOpenAi && sendProvider.preserveResponsesMessageMetadata !== true) replayBody = stripInternalChatMessageMetadataPassthrough(replayBody) as Record<string, unknown>;
  if (sendAuthCtx.kind === "pool" && isCanonicalOpenAiForwardProvider(sendProvider)) replayBody = isolateCodexPoolClientMetadata(replayBody, sendAuthCtx.chatgptAccountId) as Record<string, unknown>;
  const projected = isOpenAi ? repairUrlCitationAnnotations(replayBody) : stripCanonicalOnlyInputItems(stripCanonicalOnlyTopLevelFields(replayBody));
  const canonical = isCanonicalOpenAiForwardProvider(sendProvider);
  replayBody = (canonical ? projected : stripCanonicalOnlyChatgptTopLevelFields(projected)) as Record<string, unknown>;
  if (sendProvider.supportsResponsesCustomTools === false && !canonical) {
    replayBody = rewriteRoutedCustomToolsForUpstream(replayBody, sendProvider.supportsResponsesCustomTools).body as Record<string, unknown>;
    validateFinalCustomToolCompatibility(replayBody, sendProvider.supportsResponsesCustomTools);
  }
  if (replay.rejectionMemoApplied && !compactReplayBodyHasReadableContinuation(replayBody, {
    destinationDecodesNativeCompactionBlob: destinationDecodesNative, stripNativeCompactionEncryptedContent: stripNativeCompaction,
  })) throw new NativeCompactContextUnavailableError();
  if (replayParsed) replayBody = scrubOcxCompactionItems(replayBody, destinationDecodesNative, stripNativeCompaction) as Record<string, unknown>;
  const programs = replayBody.access_programs;
  const requestedBlue = canonical && typeof programs === "object" && programs !== null && "cyber" in programs && (programs as { cyber?: unknown }).cyber === "daybreak_blue";
  if (ctx.nativeBlue && !requestedBlue) throw new CodexDaybreakSelectionError("The compact request lost its Daybreak Blue selection.");
  if (canonical) applyCodexRoutingHint(wireHeaders, { ...replayBody, model: ctx.route.modelId });
  return { body: replayBody, parsed: replayParsed, requestedBlue };
}

async function refreshCompactApiKeySelection(
  ctx: CompactNativeContext,
  sendProvider: OcxProviderConfig,
  sendHeaders: Headers,
  reacquirePacing?: (provider: OcxProviderConfig, modelId: string) => Promise<void>,
): Promise<{ provider: OcxProviderConfig; headers: Headers }> {
  for (let attempt = 0; !providerApiKeySelectionIsCurrent(ctx.config, ctx.route.providerName, sendProvider); attempt++) {
    if (attempt >= 3) throw new Error("Provider key selection changed repeatedly before compact dispatch");
    const current = projectCapturedCustomToolPolicy(
      resolveFreshApiKeyTransport({
        config: ctx.config, providerName: ctx.route.providerName, provider: sendProvider,
        validateCandidate: candidate => Boolean(candidate.apiKey) && supportsNativeResponsesCompactEndpoint(ctx.route.providerName, candidate),
        unavailableMessage: "Provider key selection is no longer available for compact",
      }),
      ctx.route.staticPolicy,
    );
    const rebuilt = new Headers(sendHeaders);
    for (const name of Object.keys(sendProvider.headers ?? {})) rebuilt.delete(name);
    if (!rebuilt.has("content-type")) rebuilt.set("content-type", "application/json");
    ctx.applyConfiguredHeaders(rebuilt, current, false);
    rebuilt.set("authorization", `Bearer ${resolveProviderApiKey(current.apiKey!)}`);
    const currentGateway = ctx.gatewayTransport
      ? buildResponsesTransport({ ...current, apiKey: resolveProviderApiKey(current.apiKey!) }, { headers: ctx.req.headers }, { clientPrincipalId: ctx.compactPrincipalId })
      : undefined;
    sendHeaders = ctx.state.headers = currentGateway ? new Headers(currentGateway.headers) : rebuilt;
    sendProvider = ctx.state.compactProvider = current;
    ctx.state.compactUrl = currentGateway ? `${currentGateway.url.replace(/\/+$/, "")}/compact` : `${(current.baseUrl ?? "").replace(/\/+$/, "")}/responses/compact`;
    ctx.hostCircuit.updateUrl(ctx.state.compactUrl);
    if (current.requestPacing?.enabled && (current.requestPacing.keys || current.requestPacing.keySelection === "round-robin")) {
      if (!reacquirePacing) throw new Error("Refreshed compact dispatch requires pacing readmission");
      await reacquirePacing(current, ctx.route.modelId);
    }
  }
  return { provider: sendProvider, headers: sendHeaders };
}

export function localCompactDispatchRefusal(ctx: CompactNativeContext, error: unknown): Response | undefined {
  const cause = unwrapUpstreamRetryEvidenceError(error);
  if (ctx.nativeBlue && cause instanceof CodexDaybreakGrantError && !ctx.logCtx.daybreakProgramOutcome) ctx.logCtx.daybreakProgramReason = "no_eligible_account";
  const response = (cause instanceof RoutedCustomToolCompatError ? formatErrorResponse(400, "invalid_request_error", redactSecretString(cause.message))
    : cause instanceof InvalidRetainedCompactionEnvelopeError ? formatErrorResponse(400, "invalid_request_error", cause.message)
    : cause instanceof NativeCompactContextUnavailableError ? jsonProviderContextOverflowResponse(cause.message)
    : cause instanceof ProviderApiKeyPausedError ? formatErrorResponse(403, "permission_error", cause.message) : undefined)
    ?? requestPacingOverloadResponse(cause) ?? spendLedgerStorageErrorResponse(error, ctx.logCtx)
    ?? (cause instanceof SendBudgetExhaustedError
      ? unboundPoolSpendRefusalResponse(ctx.logCtx) ?? formatErrorResponse(429, "request_send_budget_exhausted", cause.message)
      : mapCodexAuthContextErrorToResponse(cause, { now: Date.now(), accountSelector: ctx.route.codexAccountNamespace }));
  if (response) {
    ctx.logCtx.terminalSource = "synthetic";
    ctx.hostCircuit.release();
    releaseCodexAuthContextProbeLease(ctx.state.outcomeCtx);
  }
  return response;
}

export function handleCompactTransportError(ctx: CompactNativeContext, err: unknown): Response {
  if (ctx.req.signal.aborted) {
    recordCompactPoolOutcome(ctx, ctx.state.outcomeCtx, 499);
    return compactCancelledResponse();
  }
  const localRefusal = localCompactDispatchRefusal(ctx, err);
  if (localRefusal) return localRefusal;
  const outcome = classifyTransportFailureKind(err);
  ctx.hostCircuit.recordFailure(outcome, err);
  recordCompactPoolOutcome(ctx, ctx.state.outcomeCtx, outcome);
  return formatErrorResponse(502, "upstream_error", "Failed to connect to compact upstream");
}

export const retainCompactRetryResponse = async (ctx: CompactNativeContext, response: Response): Promise<Response> =>
  retainPacedRetryResponse(response, ctx.req.signal, (upstream, signal) => readCompactResponseBytes(upstream, signal, ctx.config.stallTimeoutSec));

function resolveCompactWireHeaders(ctx: CompactNativeContext, sendProvider: OcxProviderConfig, sendHeaders: Headers, sendAuthCtx: CodexAuthContext): Headers {
  const wireHeaders = ctx.gatewayTransport ? new Headers(ctx.gatewayTransport.headers) : sendHeaders;
  if (ctx.gatewayTransport && !sendHeaders.has("x-codex-turn-state")) wireHeaders.delete("x-codex-turn-state");
  if (isCanonicalOpenAiForwardProvider(sendProvider)) {
    const name = "x-openai-account-routing-override";
    wireHeaders.delete(name);
    const callerAuth = ctx.req.headers.get("authorization");
    const routing = ctx.req.headers.get(name);
    if (sendAuthCtx.kind === "main" && callerAuth && wireHeaders.get("authorization") === callerAuth && routing) wireHeaders.set(name, routing);
  }
  return wireHeaders;
}

export async function sendCompactAttempt(
  ctx: CompactNativeContext,
  sendProvider: OcxProviderConfig,
  sendHeaders: Headers,
  recovery: "normal" | "single",
  sendAuthCtx: CodexAuthContext,
  receipt?: { recovery?: AttemptRecoveryKind; onDispatch?: () => void },
): Promise<Response> {
  sendProvider = projectCapturedCustomToolPolicy(sendProvider, ctx.route.staticPolicy);
  let wireHeaders = resolveCompactWireHeaders(ctx, sendProvider, sendHeaders, sendAuthCtx);
  sendHeaders = wireHeaders;
  const beforeDispatch = ctx.nativeBlue
    ? await compactDaybreakGuard(new Headers(wireHeaders), ctx.route.modelId, ctx.substituteMainCredential, sendAuthCtx, ctx.config, ctx.selectedModelId, ctx.admission)
    : isCanonicalOpenAiForwardProvider(sendProvider)
      ? createCodexAuthDispatchGuard(sendAuthCtx, ctx.config, ctx.selectedModelId, ctx.admission)
      : undefined;
  let requestedBlue = false;
  let attemptForSend: { outboundBody: string; parsed: OcxParsedRequest } | undefined;
  let compactTier: ReturnType<typeof captureServiceTier>;
  let serializedCompactModel = ctx.route.modelId;
  const connectMs = () => resolveConnectTimeoutMs(ctx.config.connectTimeoutMs, { localUpstream: isLocalUpstream(ctx.state.compactUrl) });
  const serializeCompactBody = () => {
    const built = buildCompactSendBody(ctx, sendProvider, sendAuthCtx, wireHeaders);
    requestedBlue = built.requestedBlue;
    const body = { ...built.body, model: ctx.route.modelId };
    const text = JSON.stringify(body);
    serializedCompactModel = body.model;
    compactTier = captureServiceTier(text, body);
    attemptForSend = built.parsed ? { outboundBody: text, parsed: built.parsed } : undefined;
    return text;
  };
  const keyedDispatchOverride: NonNullable<Parameters<typeof providerFetch>[2]>["dispatchOverride"] = async (_input, init, execute, reacquirePacing) => {
    const refreshed = await refreshCompactApiKeySelection(ctx, sendProvider, sendHeaders, reacquirePacing);
    sendProvider = refreshed.provider;
    sendHeaders = wireHeaders = refreshed.headers;
    if (ctx.req.signal.aborted) throw ctx.req.signal.reason;
    stampApiKeyAccountLabel(ctx.logCtx, ctx.route.providerName, sendProvider);
    if (!rebindPhysicalSend(ctx.sendBudget, { poolId: ctx.logCtx.spendPoolId ?? ctx.route.providerName, identityId: ctx.logCtx.accountLogLabel })) {
      throw new SendBudgetExhaustedError(errorDestinationLabel(ctx.state.compactUrl));
    }
    const physicalFetch = ((input, physicalInit) => sendWithConnectionPolicy(
      passiveKeyPhysicalFetch(distributedKeyPhysicalFetch((sendProvider as { fetch?: typeof fetch }).fetch ?? execute, ctx.route.providerName, sendProvider, ctx.state.compactUrl), ctx.config, ctx.route.providerName, sendProvider),
      String(input), physicalInit, { providerName: ctx.route.providerName, provider: sendProvider },
    )) as typeof fetch;
    return fetchWithHeaderTimeout(ctx.state.compactUrl, { ...init, headers: sendHeaders, body: serializeCompactBody() }, init.signal ?? ctx.req.signal, connectMs(), false, physicalFetch);
  };
  const doFetch = (upstreamRecovery?: UpstreamSendRecovery) => {
    attemptForSend = undefined;
    const initialBody = serializeCompactBody();
    const keyed = sendProvider.authMode !== "forward" && Boolean(sendProvider.apiKey);
    return fetchWithHeaderTimeout(
      ctx.state.compactUrl, applyUpstreamRecoveryInit({ method: "POST", headers: wireHeaders, body: initialBody }, upstreamRecovery),
      ctx.req.signal, keyed ? 0 : connectMs(), false,
      providerFetch(sendProvider, undefined, {
        providerName: ctx.route.providerName, account: () => codexPoolAccountEgressRoute(ctx.config, sendAuthCtx), modelId: ctx.route.modelId,
        accountAutoPause: (name, provider, headers) => captureAccountAutoPauseAttempt(name, provider, { config: ctx.config, codex: sendAuthCtx }, headers),
        beforeDispatch, dispatchOverride: keyed ? keyedDispatchOverride : undefined,
        onPhysicalDispatch: () => {
          noteCredentialAttemptSend(ctx.logCtx, ctx.route, sendProvider, receipt?.recovery ?? upstreamRecovery);
          receipt?.onDispatch?.();
          beginDaybreakObservation(ctx.logCtx, requestedBlue);
        },
        onWireSend: event => {
          if (!ctx.config.autoSpeed?.enabled && !jevPacingHistoryActive()) return;
          recordJevPacingDispatch(ctx.config, { provider: sendProvider, modelId: ctx.route.modelId, sentModel: "serviceTier" in event ? event.model : serializedCompactModel }, sendAuthCtx, "serviceTier" in event ? event.serviceTier : compactTier(event.body));
        },
      }),
      sendProvider.authMode === "forward",
    ).then(async res => {
      if (!ctx.gatewayTransport && usesCodexForwardPoolAuth(sendAuthCtx, sendProvider)) await readPool401(sendAuthCtx, res, ctx.req.signal);
      if (attemptForSend) ctx.nativeCompactAttempts.set(res, attemptForSend);
      attemptForSend = undefined;
      ctx.hostCircuit.settle();
      return res;
    });
  };
  const spendTarget = () => ({ poolId: ctx.logCtx.spendPoolId ?? ctx.route.providerName, identityId: ctx.logCtx.accountLogLabel });
  if (recovery === "single") {
    return sendSingleCompactRecovery(ctx.sendBudget, spendTarget, `${ctx.route.providerName}|${ctx.route.modelId}|compact`, errorDestinationLabel(ctx.state.compactUrl), doFetch);
  }
  const reporter = createPhysicalSendReporter(ctx.sendBudget, spendTarget);
  if (ctx.enteredWithConfiguredSend && reporter.beforeSend) {
    const orig = reporter.beforeSend;
    reporter.beforeSend = () => orig(true);
  }
  const retryPolicy = transientRetryPolicyFor(sendProvider);
  return fetchWithTransientRetry(doFetch, {
    abortSignal: ctx.req.signal, label: safeHostLabel(ctx.state.compactUrl), destination: errorDestinationLabel(ctx.state.compactUrl),
    attempts: ctx.sendBudget.remainingBaseSends(transientSendCapFor(retryPolicy?.attempts, ctx.sendBudget.used)),
    overloadBackoff: retryPolicy?.overloadBackoff,
    reserveRetrySpend: () => ctx.sendBudget.explicitSendCeiling !== undefined && ctx.sendBudget.spendEnforced === true,
    readRetryResponseBody: (upstream, signal) => readCompactResponseBytes(upstream, signal, ctx.config.stallTimeoutSec),
    onSendsConsumed: reporter,
  });
}
