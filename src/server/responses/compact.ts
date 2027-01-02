import { formatErrorResponse } from "../../bridge";
import { FORWARD_HEADERS } from "../../adapters/openai-responses/passthrough";
import { codexAuthContextLogLabel } from "../../codex/account-label";
import { applyCodexAuthContextToProvider, materializeCodexUpstreamAuthAsync, releaseCodexAuthContextProbeLease, resolveCodexAuthContext, type CodexAuthContext } from "../../codex/auth-context";
import { acquireUpstreamHostAdmission, releaseUpstreamHostAdmission, type UpstreamHostAdmissionLease } from "../../codex/upstream-host-health";
import type { AdmissionLease } from "../../lib/admission";
import { capRequestExecutionBudgetSends, type RequestExecutionBudget } from "../../lib/request-execution-budget";
import { runInTurnReplayIngress } from "../../lib/turn-replay-gate";
import { hasUpstreamReplayRefusal, SendBudgetExhaustedError } from "../../lib/upstream-retry";
import { wasAccountAutoPaused } from "../../oauth/account-auto-pause";
import { isProviderApiKeyPaused, ProviderApiKeyPausedError } from "../../providers/api-key-pause";
import { recordDistributedResponseFailure } from "../../providers/api-key-response-ownership";
import { selectProactiveApiKeyTransport, transientRetryPolicyFor } from "../../providers/key-failover";
import { resolveProviderApiKey } from "../../providers/key-store";
import { stampApiKeyAccountLabel } from "../../providers/label";
import { isCanonicalOpenAiForwardProvider, supportsNativeResponsesCompactEndpoint } from "../../providers/openai-tiers";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import type { DataPlaneAdmission } from "../auth-cors";
import { sealCredentialRefusal } from "../credential-recovery-attempt";
import { createInferenceSendBudget, fundChatGptRetryAttempts } from "../inference/context";
import { codexAccountSelectionForTurn } from "../lifecycle";
import type { RequestLogContext } from "../request-log";
import { affinityLaneFromRequest } from "../request-log-conversation";
import { withSyntheticReplayRefusalLog } from "../request-log-failure-detail";
import { conversationCarriesUploadedFiles } from "./account-change-state";
import { mapCodexAuthContextErrorToResponse } from "./codex-auth-error";
import { blueAccountSelection } from "./codex-daybreak-wire";
import { applyConfiguredCompactHeaders, refreshNativeMainCompactContext, refreshPoolCompactContext, resolveAlternateCompactContext } from "./compact-context";
import { parseAndRouteCompactRequest, prepareCompactBodyAndGateway, type CompactIngressOptions, type ParsedCompactIngress } from "./compact-ingress";
import { compactCancelledResponse, extractCodexResetHeaders, handleCompactTransportError, sendCompactAttempt, type CompactNativeContext } from "./compact-native-dispatch";
import { dispatchAlternateCompactAccount, finalizeBufferedCompactResponse, recoverNativeCompactPool401 } from "./compact-native-recovery";
import { executeRoutedCompactionTurn } from "./compact-routed-turn";
import { compactionRoutingKeepsProviderIdentity, wrapAutoCompactionGpt6LunaErrorResponse } from "./compaction-routing";
import { preAuthUpstreamHostCircuitKey, shouldRetryCodexScopedQuotaOnAlternate, upstreamHostCircuitOpenResponse, usesCodexForwardPoolAuth } from "./core";
import { shouldRetryCodexPoolAccountQuota, shouldRetryCodexPoolAccountTransient } from "./core-codex-account";
import { requestPacingOverloadResponse } from "./pacing-overload";
import { createUpstreamHostCircuitGuard } from "./upstream-host-circuit";

export { bufferCompactResponse, COMPACT_RESPONSE_MAX_BYTES, compactResponseTooLargeError } from "./compact-response-body";
export { clearCompactHandoffRoutesForTests, compactHandoffRoute, forgetCompactHandoffRoute, rememberCompactHandoffRoute } from "./compact-handoff-route";

export type HandleResponsesCompactOptions = CompactIngressOptions;

export function handleResponsesCompact(
  req: Request,
  config: OcxConfig,
  logCtx: RequestLogContext,
  turnAdmissionLease?: AdmissionLease,
  admission?: DataPlaneAdmission,
  options: HandleResponsesCompactOptions = {},
): Promise<Response> {
  return runInTurnReplayIngress(() => withSyntheticReplayRefusalLog(
    logCtx,
    () => handleResponsesCompactInTurn(req, config, logCtx, turnAdmissionLease, admission, options),
  ));
}

function selectCompactProactiveKey(
  req: Request,
  config: OcxConfig,
  logCtx: RequestLogContext,
  admission: DataPlaneAdmission | undefined,
  route: ParsedCompactIngress["route"],
  compactProvider: OcxProviderConfig,
  headers: Headers,
): OcxProviderConfig | Response {
  if (compactProvider.authMode === "forward" || (!compactProvider.apiKey && !compactProvider.apiKeyPool?.length)) {
    return compactProvider;
  }
  const affinityLane = affinityLaneFromRequest(req, logCtx, config, admission);
  if (affinityLane) logCtx.affinityLane = affinityLane;
  let warmKeyProvider: OcxProviderConfig | null;
  try {
    warmKeyProvider = selectProactiveApiKeyTransport(config, route.providerName, compactProvider, undefined, Date.now(), {
      lane: affinityLane, model: route.modelId, log: logCtx,
    });
  } catch (error) {
    const refusal = requestPacingOverloadResponse(error);
    if (refusal) { logCtx.terminalSource = "synthetic"; return refusal; }
    if (error instanceof ProviderApiKeyPausedError) {
      logCtx.terminalSource = "synthetic";
      return formatErrorResponse(403, "permission_error", error.message);
    }
    throw error;
  }
  if (warmKeyProvider?.apiKey) compactProvider = warmKeyProvider;
  if (compactProvider.apiKey) {
    headers.set("authorization", `Bearer ${resolveProviderApiKey(compactProvider.apiKey)}`);
    stampApiKeyAccountLabel(logCtx, route.providerName, compactProvider);
  }
  return compactProvider;
}

async function resolveNativeCompactAuth(args: {
  req: Request;
  config: OcxConfig;
  logCtx: RequestLogContext;
  turnAdmissionLease?: AdmissionLease;
  admission?: DataPlaneAdmission;
  ingress: ParsedCompactIngress;
  onAuthCtxAcquired: (authCtx: CodexAuthContext) => void;
}): Promise<Response | { authCtx: CodexAuthContext; compactProvider: OcxProviderConfig; headers: Headers }> {
  const { req, config, logCtx, turnAdmissionLease, admission, ingress } = args;
  const { route, raw, selectedModelId, nativeBlue, compactFastRow, compactTier, customReserveForward, substituteMainCredential, requestScopedMainCredential, options } = ingress;
  const compactAccountMode = route.codexAccountMode ?? (nativeBlue ? "direct" : undefined);
  let authCtx: CodexAuthContext = { kind: "main", accountId: null };
  let compactProvider = route.provider;
  const headers = new Headers({ "content-type": "application/json" });
  try {
    if (compactAccountMode || customReserveForward) {
      if (compactAccountMode) authCtx = await resolveCodexAuthContext(req.headers, config, compactAccountMode, {
        serviceTier: compactFastRow ? "priority" : compactTier,
        admission,
        accountId: route.codexAccountId,
        modelId: selectedModelId,
        ...(nativeBlue ? { daybreakSelection: blueAccountSelection(selectedModelId, true, logCtx) } : {}),
        substituteMainCredentialForDirect: substituteMainCredential,
        requestScopedMainCredential,
        beginCodexAccountSelection: codexAccountSelectionForTurn(turnAdmissionLease),
        signal: req.signal,
        nativeMainRefreshDependencies: options.nativeMainRefreshDependencies,
        retainAccountForUploadedFiles: conversationCarriesUploadedFiles(raw),
      });
      args.onAuthCtxAcquired(authCtx);
      logCtx.accountLogLabel = codexAuthContextLogLabel(authCtx, config);
      const selected = await materializeCodexUpstreamAuthAsync(req.headers, authCtx, {
        admission,
        config: isCanonicalOpenAiForwardProvider(route.provider) ? config : undefined,
        modelId: selectedModelId,
        beginCodexAccountSelection: codexAccountSelectionForTurn(turnAdmissionLease),
        substituteMainCredential,
        signal: req.signal,
        nativeMainRefreshDependencies: options.nativeMainRefreshDependencies,
      });
      compactProvider = applyCodexAuthContextToProvider(route.provider, authCtx, route.codexAccountMode);
      for (const name of FORWARD_HEADERS) {
        const value = selected.get(name);
        if (value !== null) headers.set(name, value);
      }
      const override = (compactProvider as { _codexAccountOverride?: { accessToken: string; chatgptAccountId: string } })._codexAccountOverride;
      if (override) {
        headers.set("authorization", `Bearer ${override.accessToken}`);
        headers.set("chatgpt-account-id", override.chatgptAccountId);
      }
    }
  } catch (err) {
    if (req.signal.aborted) return compactCancelledResponse();
    const mapped = mapCodexAuthContextErrorToResponse(err, { accountSelector: route.codexAccountNamespace, now: Date.now() });
    if (mapped) return wrapAutoCompactionGpt6LunaErrorResponse(options.compactionRoutingOverride, mapped);
    throw err;
  }
  const keyed = selectCompactProactiveKey(req, config, logCtx, admission, route, compactProvider, headers);
  if (keyed instanceof Response) { releaseCodexAuthContextProbeLease(authCtx); return wrapAutoCompactionGpt6LunaErrorResponse(options.compactionRoutingOverride, keyed); }
  compactProvider = keyed;
  applyConfiguredCompactHeaders(headers, compactProvider, Boolean(compactAccountMode || customReserveForward));
  if (compactProvider.authMode !== "forward" && isProviderApiKeyPaused(compactProvider)) {
    releaseCodexAuthContextProbeLease(authCtx);
    return wrapAutoCompactionGpt6LunaErrorResponse(options.compactionRoutingOverride, formatErrorResponse(403, "permission_error", new ProviderApiKeyPausedError().message));
  }
  return { authCtx, compactProvider, headers };
}

async function maybeRetryCompactAlternate(
  ctx: CompactNativeContext,
  ingress: ParsedCompactIngress,
  turnAdmissionLease: AdmissionLease | undefined,
  preserveConfiguredRefusal: boolean,
  configuredSendBudgetExhausted: () => boolean,
): Promise<Response | undefined> {
  const { req, config, logCtx, admission, route, selectedModelId, nativeBlue } = ctx;
  const { raw, compactFastRow, compactTier } = ingress;
  const upstream = ctx.state.upstream!;
  const poolEligible = !configuredSendBudgetExhausted()
    && (!ctx.state.storedPool401ReplayAttempted || wasAccountAutoPaused(upstream))
    && !ctx.gatewayTransport && usesCodexForwardPoolAuth(ctx.state.authCtx, route.provider)
    && !ctx.state.authCtx.fixedAccount && Boolean(route.codexAccountMode) && !req.signal.aborted;
  if (poolEligible && (upstream.status === 429 || upstream.status === 402 || wasAccountAutoPaused(upstream))
    && !await hasUpstreamReplayRefusal(upstream, req.signal, { requireCompleteBody: true }) && !req.signal.aborted) {
    const firstStatus = upstream.status;
    const recovery = firstStatus === 402 ? "oauth-account-402" : firstStatus === 403 ? "oauth-account-403" : "oauth-account-429";
    sealCredentialRefusal(logCtx, upstream.status, recovery);
    const alternate = conversationCarriesUploadedFiles(raw)
      ? undefined
      : await resolveAlternateCompactContext({
        req, admission, config, route, selectedModelId, nativeBlue,
        serviceTier: compactFastRow ? "priority" : compactTier,
        excludeAccountId: ctx.state.authCtx.accountId, turnAdmissionLease,
      });
    const failed = await dispatchAlternateCompactAccount({
      ctx, raw, mode: "quota", alternate, firstStatus, recovery, preserveConfiguredRefusal,
      firstRetryAfter: upstream.headers.get("retry-after"), firstResetAt: extractCodexResetHeaders(upstream.headers),
      shouldRetryScopedQuota: shouldRetryCodexScopedQuotaOnAlternate,
    });
    if (failed) return failed;
  }
  const latest = ctx.state.upstream!;
  if (shouldRetryCodexPoolAccountTransient(latest) && !configuredSendBudgetExhausted()
    && (!ctx.state.storedPool401ReplayAttempted || wasAccountAutoPaused(latest))
    && !ctx.gatewayTransport && usesCodexForwardPoolAuth(ctx.state.authCtx, route.provider)
    && !ctx.state.authCtx.fixedAccount && route.codexAccountMode && ctx.state.outcomeCtx === ctx.state.authCtx
    && !req.signal.aborted && !conversationCarriesUploadedFiles(raw)
    && !await hasUpstreamReplayRefusal(latest, req.signal, { requireCompleteBody: true })
    && !await shouldRetryCodexPoolAccountQuota(latest, req.signal)) {
    const firstStatus = latest.status;
    sealCredentialRefusal(logCtx, firstStatus);
    const alternate = await resolveAlternateCompactContext({
      req, admission, config, route, selectedModelId, nativeBlue,
      serviceTier: compactFastRow ? "priority" : compactTier,
      excludeAccountId: ctx.state.authCtx.accountId, turnAdmissionLease,
    });
    return dispatchAlternateCompactAccount({
      ctx, raw, mode: "transient", alternate, firstStatus, preserveConfiguredRefusal,
      firstRetryAfter: latest.headers.get("retry-after"), firstResetAt: extractCodexResetHeaders(latest.headers),
    });
  }
  return undefined;
}

async function executeNativeCompactEndpoint(args: {
  req: Request;
  config: OcxConfig;
  logCtx: RequestLogContext;
  turnAdmissionLease?: AdmissionLease;
  admission?: DataPlaneAdmission;
  ingress: ParsedCompactIngress;
  sendBudget: RequestExecutionBudget;
  enteredWithConfiguredSend: boolean;
}): Promise<{ response?: Response; nativeNotFound?: Response; sendBudget?: RequestExecutionBudget }> {
  const { req, config, logCtx, turnAdmissionLease, admission, ingress } = args;
  const { route, raw, selectedModelId, nativeBlue, substituteMainCredential, options } = ingress;
  let sendBudget = args.sendBudget;
  const configuredAttempts = transientRetryPolicyFor(route.provider)?.attempts;
  if (configuredAttempts !== undefined && isCanonicalOpenAiForwardProvider(route.provider)) fundChatGptRetryAttempts(sendBudget, configuredAttempts);
  if (req.signal.aborted) return { response: compactCancelledResponse() };
  if (configuredAttempts !== undefined) {
    const cappedBudget = capRequestExecutionBudgetSends(sendBudget, configuredAttempts);
    if (!cappedBudget) return { response: formatErrorResponse(429, "request_send_budget_exhausted", new SendBudgetExhaustedError().message) };
    sendBudget = cappedBudget;
  }
  const configuredSendBudgetExhausted = () => sendBudget.used >= (sendBudget.explicitSendCeiling ?? Infinity);
  const preAuthCompactHostKey = preAuthUpstreamHostCircuitKey(route, config, { requireResponsesAdapter: false });
  const hostState: { lease: UpstreamHostAdmissionLease | null } = { lease: null };
  if (preAuthCompactHostKey) {
    const hostAdmission = acquireUpstreamHostAdmission(preAuthCompactHostKey, config.upstreamHostCircuitThreshold);
    if (hostAdmission.kind === "blocked") return { response: wrapAutoCompactionGpt6LunaErrorResponse(options.compactionRoutingOverride, upstreamHostCircuitOpenResponse(hostAdmission.retryAfterSeconds)) };
    hostState.lease = hostAdmission.lease;
  }
  let ctx: CompactNativeContext | undefined;
  let resolvedAuthCtx: CodexAuthContext | undefined;
  try {
    const auth = await resolveNativeCompactAuth({
      req, config, logCtx, turnAdmissionLease, admission, ingress,
      onAuthCtxAcquired: acquired => { resolvedAuthCtx = acquired; },
    });
    if (auth instanceof Response) return { response: auth };
    resolvedAuthCtx = auth.authCtx;
    const prepared = prepareCompactBodyAndGateway({
      req, config, logCtx, admission, ingress, compactProvider: auth.compactProvider, headers: auth.headers, authCtx: auth.authCtx,
    });
    if (prepared instanceof Response) return { response: prepared };
    const hostCircuit = createUpstreamHostCircuitGuard({
      providerName: route.providerName, url: prepared.compactUrl, forwardAuth: auth.compactProvider.authMode === "forward",
      threshold: config.upstreamHostCircuitThreshold, state: hostState,
    });
    if (req.signal.aborted) { releaseCodexAuthContextProbeLease(auth.authCtx); return { response: compactCancelledResponse() }; }
    const blocked = hostCircuit.admit(() => releaseCodexAuthContextProbeLease(auth.authCtx));
    if (blocked) return { response: wrapAutoCompactionGpt6LunaErrorResponse(options.compactionRoutingOverride, blocked) };
    ctx = {
      req, config, logCtx, admission, route, selectedModelId, nativeBlue, substituteMainCredential,
      compactPrincipalId: prepared.compactPrincipalId, gatewayTransport: prepared.gatewayTransport,
      gatewayReplayParsed: prepared.gatewayReplayParsed, compactBody: prepared.compactBody,
      sendBudget, enteredWithConfiguredSend: args.enteredWithConfiguredSend, hostCircuit,
      applyConfiguredHeaders: applyConfiguredCompactHeaders, nativeCompactAttempts: new WeakMap(),
      state: {
        authCtx: auth.authCtx, outcomeCtx: auth.authCtx, compactProvider: auth.compactProvider, headers: prepared.headers,
        compactUrl: prepared.compactUrl, storedPool401ReplayAttempted: false, pool401OutcomeSettled: false,
      },
    };
    try {
      ctx.state.upstream = await sendCompactAttempt(ctx, ctx.state.compactProvider, ctx.state.headers, "normal", ctx.state.authCtx);
    } catch (err) {
      return { response: wrapAutoCompactionGpt6LunaErrorResponse(options.compactionRoutingOverride, handleCompactTransportError(ctx, err)) };
    }
    recordDistributedResponseFailure(ctx.state.upstream, config, route.providerName, req.signal);
    const preserveConfiguredRefusal = sendBudget.explicitSendCeiling !== undefined && sendBudget.spendEnforced === true;
    const pool401Res = await recoverNativeCompactPool401(
      ctx, preserveConfiguredRefusal, configuredSendBudgetExhausted,
      { refreshPool: refreshPoolCompactContext, refreshNativeMain: refreshNativeMainCompactContext },
      options.nativeMainRefreshDependencies,
    );
    if (pool401Res) return { response: wrapAutoCompactionGpt6LunaErrorResponse(options.compactionRoutingOverride, pool401Res) };
    const failoverRes = await maybeRetryCompactAlternate(ctx, ingress, turnAdmissionLease, preserveConfiguredRefusal, configuredSendBudgetExhausted);
    if (failoverRes) return { response: wrapAutoCompactionGpt6LunaErrorResponse(options.compactionRoutingOverride, failoverRes) };
    const finalized = await finalizeBufferedCompactResponse({
      ctx, raw, compactionRoutingOverride: options.compactionRoutingOverride, preserveConfiguredRefusal, configuredSendBudgetExhausted,
      retryHandoffCompact: (fallbackReq, budget) => handleResponsesCompact(fallbackReq, config, logCtx, turnAdmissionLease, admission, { ...options, sendBudget: budget }),
    });
    return { ...finalized, ...(finalized.response ? { response: wrapAutoCompactionGpt6LunaErrorResponse(options.compactionRoutingOverride, finalized.response) } : {}), sendBudget };
  } finally {
    if (ctx) ctx.hostCircuit.release();
    else releaseUpstreamHostAdmission(hostState.lease);
    if (ctx?.state.authCtx ?? resolvedAuthCtx) releaseCodexAuthContextProbeLease((ctx?.state.authCtx ?? resolvedAuthCtx)!);
  }
}

async function handleResponsesCompactInTurn(
  req: Request,
  config: OcxConfig,
  logCtx: RequestLogContext,
  turnAdmissionLease?: AdmissionLease,
  admission?: DataPlaneAdmission,
  options: HandleResponsesCompactOptions = {},
): Promise<Response> {
  const ingress = await parseAndRouteCompactRequest(req, config, logCtx, admission, options);
  if (ingress instanceof Response) return ingress;
  let sendBudget = ingress.options.sendBudget ?? createInferenceSendBudget(req, logCtx);
  const enteredWithConfiguredSend = sendBudget.explicitSendCeiling !== undefined && sendBudget.used > 0;
  let nativeNotFound: Response | undefined;
  const manualOverrideCrossesProvider = ingress.options.compactionRoutingOverride
    ? !compactionRoutingKeepsProviderIdentity(config, ingress.options.compactionRoutingOverride, ingress.route)
    : false;
  if (supportsNativeResponsesCompactEndpoint(ingress.route.providerName, ingress.route.provider)
    && !ingress.daybreakCompact && !ingress.route.combo && !manualOverrideCrossesProvider) {
    const nativeResult = await executeNativeCompactEndpoint({ req, config, logCtx, turnAdmissionLease, admission, ingress, sendBudget, enteredWithConfiguredSend });
    if (nativeResult.response) return nativeResult.response;
    if (nativeResult.sendBudget) sendBudget = nativeResult.sendBudget;
    nativeNotFound = nativeResult.nativeNotFound;
  }
  return executeRoutedCompactionTurn({
    req, config, logCtx, route: ingress.route, raw: ingress.raw, daybreakCompact: ingress.daybreakCompact,
    sendBudget, nativeNotFound, turnAdmissionLease, admission,
    clientModelLabel: ingress.options.clientModelLabel,
    compactionRoutingOverride: ingress.options.compactionRoutingOverride,
    advisorAdmissionPolicy: ingress.options.advisorAdmissionPolicy,
  });
}
