import { formatErrorResponse } from "../../bridge";
import { anthropicApiKeyForRequest } from "../../adapters/anthropic";
import type { AdapterRequest, ProviderAdapter } from "../../adapters/base";
import { apiKeyAccountLogLabel, oauthAccountLogLabel } from "../../codex/account-label";
import { releaseCodexAuthContextProbeLease, stripCodexRuntimeProviderFields } from "../../codex/auth-context";
import { markProxyError } from "../../lib/client-error-body";
import { captureConfigGeneration } from "../../lib/state-store-sweeper";
import { getValidAccessSnapshotForAccount, getValidAccessTokenSnapshot, isRetryableOAuthRefreshRefusal, OAuthAccountPausedError, publicOAuthAuthenticationErrorMessage, publicOAuthErrorPresentation, type OAuthAccessSnapshot } from "../../oauth";
import { resolveAnthropicModelRouteForInstance } from "../../oauth/anthropic-model-routes";
import { formatAnthropicProviderForLog } from "../../oauth/anthropic-routing";
import { antigravityModelRefusal, forgetGenericFailoverRoster, isGenericFailoverProvider, noteGenericPoolSelection, preferredInitialAccount, refusalAwareInitialKiroAccount, routeAntigravityModel } from "../../oauth/generic-account-failover";
import { genericSessionAccount, genericSessionAffinityEnabled, preferredGenericSessionAccount } from "../../oauth/generic-session-affinity";
import { resolveCopilotApiBaseUrl } from "../../oauth/github-copilot";
import { oauthSessionKeyFromParts } from "../../oauth/session-affinity-key";
import { captureOAuthAccountSelection, getAccountSet } from "../../oauth/store";
import { configuredAnthropicInstance } from "../../providers/anthropic-instance";
import { isProviderApiKeyPaused, ProviderApiKeyPausedError } from "../../providers/api-key-pause";
import { providerConsumesCallerAuthorization } from "../../providers/caller-authorization";
import { selectProactiveApiKeyTransport } from "../../providers/key-failover";
import { refreshKiroAccountModelsDetached } from "../../providers/kiro-model-catalog";
import { stampOAuthAccountLabel, usesApiKeyAccount } from "../../providers/label";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { hasPassiveAccountQuota } from "../../providers/quota";
import { resolveProviderTransport } from "../../providers/xai-transport";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import { resolveWireProtocolOverride } from "../adapter-resolve";
import { resolveContextPrincipal } from "../auth-cors";
import { resolvePassiveRouteSubjectId } from "../passive-route-linker";
import { beginRequestAttempt, recordAdapterTierMetadata, recordAttemptCredentialSource, sealRequestAttemptIdentity } from "../request-log";
import { affinityLaneFromRequest, assignNativeLogConversationId, normalizeLogConversationId, sessionIdHeaderFromRequest } from "../request-log-conversation";
import { projectLocalModelRefusalLog } from "../request-log-failure-detail";
import { anthropicPoolCooldownResponse, clientCancelledResponse } from "./core-errors";
import type { ResponsesAdmissionState, ResponsesRequestContext } from "./core-options";
import { bindRouteReasoningReplayScope } from "./core-replay";
import { applyOAuthProviderAuthContext } from "./recovery-attempt-primitives";
import type { PreparedResponsesRequest } from "./request-prepare";
import { bindResponsesHostedAdvisorSpendTarget, bindResponsesSpendTarget } from "./request-spend-target";
import { createSelectionAdapterResolver, createTransportAttemptAccounting, type HostedAdvisorDispatchEntry } from "./transport-adapter-binding";
import { CopilotAutoAdapterHandoff, mapInitialOAuthError, resolveDefaultOAuthTokenSnapshot, resolveTransportFailoverLimits, type DispatchBinding, type TransportMutableState } from "./transport-copilot-negotiation";
import { createOAuthDispatchController } from "./transport-oauth-dispatch";
import { acquireKiroAccountLease, createTransportOAuthSelection } from "./transport-oauth-selection";
import { persistentLoginAccount } from "./provider-persistent-authority";

export { CopilotAutoAdapterHandoff } from "./transport-copilot-negotiation";

const OAUTH_401_REPLAY_PROVIDERS = new Set([
  "xai", "grok-legacy-oauth", "github-copilot", "kiro", "google-antigravity",
  "cursor", "orcarouter-oauth", "devin", "workbuddy-ai", "dsh-account",
]);

type PrepareTransportRequestState = Pick<
  PreparedResponsesRequest,
  | "route" | "parsed" | "inboundWire" | "selectedForwardHeaders" | "substituteMainCredential"
  | "translatorBudget" | "completedToolBlocks" | "inboundSelector" | "admissionScope"
>;

async function resolveAnthropicPoolInitialOAuth(args: {
  config: OcxConfig;
  logCtx: ResponsesRequestContext["logCtx"];
  options: ResponsesRequestContext["options"];
  route: PrepareTransportRequestState["route"];
  state: TransportMutableState;
  anthropicInstance: NonNullable<ReturnType<typeof configuredAnthropicInstance>>;
  selection: ReturnType<typeof createTransportOAuthSelection>;
}): Promise<Response | undefined> {
  const { config, logCtx, options, route, state, anthropicInstance, selection } = args;
  const routeResult = resolveAnthropicModelRouteForInstance(anthropicInstance, config, route.modelId);
  if (routeResult.error) return markProxyError(formatErrorResponse(400, "invalid_request_error", "Invalid Anthropic model routes"));
  state.anthropicRouteDecision = routeResult.decision;
  const picked = selection.placeOnAnthropicAccount();
  if (!picked.accountId) {
    if (picked.reason === "paused") return markProxyError(formatErrorResponse(403, "permission_error", "Anthropic OAuth accounts are paused. Resume an account in account settings and retry."));
    if (state.anthropicRouteDecision) console.warn(`[${anthropicInstance}-pool] route:#${state.anthropicRouteDecision.position} ${picked.reason}; answering locally`);
    if (picked.reason === "all-cooled") return anthropicPoolCooldownResponse(selection.anthropicRouting!.anthropicPoolCooldownError(Date.now(), state.anthropicRouteDecision, route.modelId), { comboAttempt: options.comboAttempt, logCtx });
    return markProxyError(formatErrorResponse(401, "authentication_error", state.anthropicRouteDecision ? "No eligible Anthropic OAuth account for this model route" : "No eligible Anthropic OAuth account available"));
  }
  const admitted = await selection.commitResolvedOAuthSelection(await selection.anthropicRouting!.getAnthropicPoolAccessSnapshot(picked.accountId), true, picked.reason);
  if (!admitted) return markProxyError(formatErrorResponse(409, "conflict_error", "OAuth account selection changed; retry the request"));
  state.anthropicPoolAccountId = admitted.accountId;
  if (state.anthropicRouteDecision) console.info(`[${anthropicInstance}-pool] route:#${state.anthropicRouteDecision.position} ${picked.reason}`);
  route.provider = { ...route.provider, apiKey: admitted.accessToken };
  logCtx.provider = formatAnthropicProviderForLog(anthropicInstance, admitted.accountId, config);
  return undefined;
}

async function resolveGenericInitialOAuth(args: {
  requestContext: Pick<ResponsesRequestContext, "config" | "logCtx" | "options" | "req">;
  requestState: PrepareTransportRequestState;
  state: TransportMutableState;
  selection: ReturnType<typeof createTransportOAuthSelection>;
  genericAffinityMode: boolean;
  genericSessionKey: string | null;
  anthropicInstance: ReturnType<typeof configuredAnthropicInstance>;
  isOAuth401ReplayProvider: boolean;
}): Promise<Response | undefined> {
  const { config, logCtx, options, req } = args.requestContext;
  const { requestState, state, selection, genericAffinityMode, genericSessionKey, anthropicInstance, isOAuth401ReplayProvider } = args;
  const { route, parsed } = requestState;
  const refusalAwareId = route.providerName === "kiro" && state.oauthSelection?.accountId
    ? refusalAwareInitialKiroAccount(config, state.oauthSelection.accountId, Date.now(), route.modelId) : null;
  const affinityAccountId = genericSessionAccount(config, route.providerName, genericSessionKey, route.modelId);
  const turnAccountId = anthropicInstance ? undefined : persistentLoginAccount(route.providerName, options.providerPersistent?.turn.dispatch);
  const proposedAccountId = turnAccountId ?? affinityAccountId
    ?? preferredGenericSessionAccount(config, route.providerName, genericSessionKey, route.modelId)
    ?? refusalAwareId
    ?? (isGenericFailoverProvider(route.providerName, route.provider) ? preferredInitialAccount(config, route.providerName, Date.now(), route.modelId) : null);
  const modelRoute = routeAntigravityModel(config, route.providerName, proposedAccountId ?? state.oauthSelection?.accountId, route.modelId, undefined, requestState.inboundSelector);
  if (modelRoute.kind === "refuse") { projectLocalModelRefusalLog(logCtx, requestState.inboundSelector); return markProxyError(formatErrorResponse(403, "permission_error", modelRoute.message), "roster"); }
  const routedAccountId = modelRoute.kind === "reroute" ? modelRoute.accountId : proposedAccountId;
  const preferredAccountId = genericAffinityMode && routedAccountId === state.oauthSelection?.accountId ? null : routedAccountId;
  let safetyAlternateId: string | null = !affinityAccountId && preferredAccountId === refusalAwareId ? refusalAwareId : null;
  let usedPreferredAccount = preferredAccountId !== null;
  let resolved: OAuthAccessSnapshot;
  if (preferredAccountId) {
    try { resolved = await getValidAccessSnapshotForAccount(route.providerName, preferredAccountId, { requireUsableAccount: true }); }
    catch {
      forgetGenericFailoverRoster(route.providerName);
      usedPreferredAccount = false;
      safetyAlternateId = null;
      resolved = await getValidAccessTokenSnapshot(route.providerName);
    }
  } else {
    const fallback = await resolveDefaultOAuthTokenSnapshot({
      config, route, state, anthropicInstance,
      getAnthropicPoolAccessSnapshot: selection.anthropicRouting ? id => selection.anthropicRouting!.getAnthropicPoolAccessSnapshot(id) : undefined,
    });
    resolved = fallback.resolved;
    safetyAlternateId = fallback.safetyAlternateId;
  }
  if (usedPreferredAccount && route.provider.googleMode === "cloud-code-assist" && !resolved.projectId) {
    resolved = await getValidAccessTokenSnapshot(route.providerName);
    usedPreferredAccount = false;
  }
  const unlisted = antigravityModelRefusal(config, route.providerName, resolved.accountId, route.modelId, undefined, requestState.inboundSelector);
  if (unlisted) { projectLocalModelRefusalLog(logCtx, requestState.inboundSelector); return markProxyError(formatErrorResponse(403, "permission_error", unlisted), "roster"); }
  const admitted = await selection.commitResolvedOAuthSelection(resolved, safetyAlternateId === null);
  if (!admitted || (safetyAlternateId && admitted.accountId !== safetyAlternateId)) {
    return markProxyError(formatErrorResponse(409, "conflict_error", "OAuth account selection changed; retry the request"));
  }
  if (selection.kiroLoadEnabled) {
    const leased = await acquireKiroAccountLease({
      accountId: admitted.accountId, kiroCap: selection.kiroCap, waitMs: selection.KIRO_ACCOUNT_WAIT_MS,
      signal: options.abortSignal ?? req.signal, accountLoad: options.accountLoad,
    });
    if (!leased.ok) return leased.cancelled ? clientCancelledResponse() : selection.capacityResponse();
    if (options.accountLoad) options.accountLoad.lease = leased.lease; else leased.lease.release();
  }
  if (route.providerName === "kiro") {
    const account = getAccountSet("kiro")?.accounts.find(row => row.id === admitted.accountId);
    if (account) refreshKiroAccountModelsDetached(account, route.provider);
  }
  resolved = admitted;
  const applyAdmittedOAuth = (): Response | undefined => {
    route.provider = { ...route.provider, apiKey: resolved.accessToken };
    if (route.providerName !== "github-copilot") {
      state.replayOAuthCredentialSnapshot = { accountId: resolved.accountId, generation: resolved.generation };
      if (isOAuth401ReplayProvider) state.sentOAuthSnapshot = resolved;
      stampOAuthAccountLabel(logCtx, route.providerName, route.provider, resolved.accountId);
    }
    if (isGenericFailoverProvider(route.providerName, route.provider)) {
      if (route.providerName !== "github-copilot") state.genericFailoverAccountId = resolved.accountId;
      if (!affinityAccountId || affinityAccountId !== resolved.accountId) noteGenericPoolSelection(config, route.providerName, resolved.accountId, route.modelId);
    }
    if (anthropicInstance !== undefined && selection.anthropicRouting!.hasAnthropicFailoverQuorum()) state.anthropicPoolAccountId = resolved.accountId;
    if (hasPassiveAccountQuota(route.providerName)) state.passiveQuotaWriterGeneration = captureConfigGeneration();
    applyOAuthProviderAuthContext(parsed, route.providerName, resolved);
    if (route.provider.googleMode === "cloud-code-assist") {
      if (!resolved.projectId) return markProxyError(formatErrorResponse(401, "authentication_error", publicOAuthAuthenticationErrorMessage(new Error("Cloud Code Assist account project is unavailable"))));
      route.provider = { ...route.provider, project: resolved.projectId };
    }
    return undefined;
  };
  return applyAdmittedOAuth();
}

function buildResponsesTransportView(args: {
  limits: ReturnType<typeof resolveTransportFailoverLimits>;
  triedKeyPoolKeys: Set<string>;
  isOAuth401ReplayProvider: boolean;
  state: TransportMutableState;
  anthropicInstance: ReturnType<typeof configuredAnthropicInstance>;
  anthropicSessionKey: string | null;
  selection: ReturnType<typeof createTransportOAuthSelection>;
  accounting: ReturnType<typeof createTransportAttemptAccounting>;
  requestBindings: WeakMap<AdapterRequest, DispatchBinding>;
  adapterBindings: WeakMap<ProviderAdapter, DispatchBinding>;
  resolveSelectionAdapter: (provider: OcxProviderConfig, retention?: OcxConfig["cacheRetention"]) => ProviderAdapter;
  adapterProvider: OcxProviderConfig;
  oauthDispatch: ReturnType<typeof createOAuthDispatchController>["oauthDispatch"];
  pinAnthropicImageRecovery: ReturnType<typeof createOAuthDispatchController>["pinAnthropicImageRecovery"];
  deferPhysicalAttribution: boolean;
  isPassthrough: boolean;
}) {
  const { limits, triedKeyPoolKeys, isOAuth401ReplayProvider, state, anthropicInstance, anthropicSessionKey, selection, accounting, requestBindings, adapterBindings, resolveSelectionAdapter, adapterProvider, oauthDispatch, pinAnthropicImageRecovery, deferPhysicalAttribution, isPassthrough } = args;
  const triedAnthropicAccountIds = new Set<string>();
  return {
    ...limits,
    get triedKeyPoolKeys() { return triedKeyPoolKeys; },
    get triedAnthropicAccountIds() { return triedAnthropicAccountIds; },
    isOAuth401ReplayProvider,
    get sentOAuthSnapshot() { return state.sentOAuthSnapshot; },
    set sentOAuthSnapshot(value: OAuthAccessSnapshot | undefined) { state.sentOAuthSnapshot = value; },
    get replayOAuthCredentialSnapshot() { return state.replayOAuthCredentialSnapshot; },
    set replayOAuthCredentialSnapshot(value: Pick<OAuthAccessSnapshot, "accountId" | "generation"> | undefined) { state.replayOAuthCredentialSnapshot = value; },
    get anthropicRouteDecision() { return state.anthropicRouteDecision; },
    get anthropicInstance() { return anthropicInstance; },
    currentAnthropicRouteDecision: selection.currentAnthropicRouteDecision,
    get anthropicPoolAccountId() { return state.anthropicPoolAccountId; },
    set anthropicPoolAccountId(value: string | null) { state.anthropicPoolAccountId = value; },
    get anthropicPoolFailovers() { return state.anthropicPoolFailovers; },
    set anthropicPoolFailovers(value: number) { state.anthropicPoolFailovers = value; },
    get genericFailoverAccountId() { return state.genericFailoverAccountId; },
    set genericFailoverAccountId(value: string | null) { state.genericFailoverAccountId = value; },
    get genericFailovers() { return state.genericFailovers; },
    set genericFailovers(value: number) { state.genericFailovers = value; },
    get oauth401ReplayAttempted() { return state.oauth401ReplayAttempted; },
    set oauth401ReplayAttempted(value: boolean) { state.oauth401ReplayAttempted = value; },
    get adapter() { return state.adapter!; },
    set adapter(value: ProviderAdapter) { state.adapter = value; },
    get activeAdapter() { return state.activeAdapter!; },
    set activeAdapter(value: ProviderAdapter) { state.activeAdapter = value; },
    get runTurnAdapter() { return state.runTurnAdapter!; },
    set runTurnAdapter(value: ProviderAdapter) { state.runTurnAdapter = value; },
    get sameTargetRequest() { return state.sameTargetRequest; },
    set sameTargetRequest(value: AdapterRequest | undefined) { state.sameTargetRequest = value; },
    get sameTargetParsed() { return state.sameTargetParsed; },
    set sameTargetParsed(value: typeof state.sameTargetParsed) { state.sameTargetParsed = value; },
    get sameTargetToken() { return state.sameTargetToken; },
    set sameTargetToken(value: number) { state.sameTargetToken = value; },
    get transportToken() { return state.transportToken; },
    set transportToken(value: number) { state.transportToken = value; },
    get imageTierBias() { return state.imageTierBias; },
    set imageTierBias(value: number) { state.imageTierBias = value; },
    invalidateSameTargetRequest: selection.invalidateSameTargetRequest,
    requestBindings, adapterBindings, commitResolvedOAuthSelection: selection.commitResolvedOAuthSelection,
    refreshResolvedOAuthSelection: selection.refreshResolvedOAuthSelection,
    get passiveQuotaWriterGeneration() { return state.passiveQuotaWriterGeneration; },
    applyFailoverSnapshot: selection.applyFailoverSnapshot, selectionIsCurrent: selection.selectionIsCurrent,
    resolveSelectionAdapter, initialAdapterProvider: adapterProvider,
    get hostedAdvisorSpendGuard() { return state.hostedAdvisorSpendGuard; },
    set hostedAdvisorSpendGuard(value: TransportMutableState["hostedAdvisorSpendGuard"]) { state.hostedAdvisorSpendGuard = value; },
    resolveCopilotSelection: selection.resolveCopilotSelection, copilotRefusalResponse: selection.copilotRefusalResponse,
    isCurrentInferenceResponse: accounting.isCurrentInferenceResponse, refreshRunTurnAdapter: selection.refreshRunTurnAdapter,
    oauthDispatch, pinAnthropicImageRecovery, noteRoutedAttemptSend: accounting.noteRoutedAttemptSend,
    createCredentialReplayAttempt: accounting.createCredentialReplayAttempt,
    commitRunTurnAttemptSend: accounting.commitRunTurnAttemptSend, commitAdapterAttemptSend: accounting.commitAdapterAttemptSend,
    get credentialReplayHandoff() { return state.credentialReplayHandoff; },
    set credentialReplayHandoff(value: TransportMutableState["credentialReplayHandoff"]) { state.credentialReplayHandoff = value; },
    attemptSendDeferred: accounting.attemptSendDeferred, deferPhysicalAttribution,
    commitKeyAttemptSend: accounting.commitKeyAttemptSend, recoverAutoPausedSelection: selection.recoverAutoPausedSelection,
    bindKeyUsageFromBridge: accounting.bindKeyUsageFromBridge, noteAttemptMissingCharge: accounting.noteAttemptMissingCharge,
    trackGuardedOAuthAttemptUsage: accounting.trackGuardedOAuthAttemptUsage, anthropicSessionKey, isPassthrough,
  };
}

function finalizeInitialAdapterAndAttempt(args: {
  requestContext: Pick<ResponsesRequestContext, "config" | "logCtx" | "options">;
  admissionState: ResponsesAdmissionState;
  requestState: PrepareTransportRequestState;
  state: TransportMutableState;
  deferPhysicalAttribution: boolean;
  resolveSelectionAdapter: (provider: OcxProviderConfig, retention?: OcxConfig["cacheRetention"]) => ProviderAdapter;
}): { adapterProvider: OcxProviderConfig; isPassthrough: boolean } | Response {
  const { config, logCtx, options } = args.requestContext;
  const { admissionState, requestState, state, deferPhysicalAttribution, resolveSelectionAdapter } = args;
  const { route, parsed, inboundWire } = requestState;
  let adapterProvider = resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy);
  if (state.copilotAutoAdapter) adapterProvider = { ...adapterProvider, adapter: state.copilotAutoAdapter };
  if (options.stripClaudeMainAuthForNoncanonicalForward === true && !isCanonicalOpenAiForwardProvider(adapterProvider)
    && ((adapterProvider.adapter === "openai-responses" && adapterProvider.authMode === "forward") || providerConsumesCallerAuthorization(adapterProvider))) {
    releaseCodexAuthContextProbeLease(admissionState.authCtx);
    admissionState.authCtx = { kind: "main", accountId: null };
    route.provider = stripCodexRuntimeProviderFields(route.provider);
    adapterProvider = stripCodexRuntimeProviderFields(adapterProvider);
    requestState.selectedForwardHeaders = new Headers(requestState.selectedForwardHeaders);
    requestState.selectedForwardHeaders.delete("authorization");
    requestState.selectedForwardHeaders.delete("chatgpt-account-id");
    delete route.codexAccountMode; delete route.codexAccountId; delete route.codexAccountNamespace;
    logCtx.provider = route.providerName;
    delete logCtx.accountLogLabel;
  }
  const initialAdapter = resolveSelectionAdapter(adapterProvider, config.cacheRetention);
  state.adapter = initialAdapter;
  bindRouteReasoningReplayScope({
    parsed, providerName: route.providerName, provider: adapterProvider, adapterName: initialAdapter.name,
    oauthCredentialSnapshot: state.replayOAuthCredentialSnapshot, codexAuthContext: admissionState.authCtx, forwardHeaders: requestState.selectedForwardHeaders,
  });
  assignNativeLogConversationId(logCtx, normalizeLogConversationId(parsed._cursorConversationId));
  if (!deferPhysicalAttribution) logCtx.providerAdapter = initialAdapter.name;
  if (!options.comboAttempt && !logCtx.activeAttempt) {
    const attempt = beginRequestAttempt((logCtx.attempts?.length ?? 0) + 1, logCtx.provider, route.modelId, initialAdapter.name);
    logCtx.activeAttempt = attempt;
    logCtx.activeAttemptStartedAt = Date.now();
    (logCtx.attempts ??= []).push(attempt);
  }
  if (!deferPhysicalAttribution) sealRequestAttemptIdentity(logCtx.activeAttempt, logCtx.provider, initialAdapter.name, logCtx.accountLogLabel);
  recordAttemptCredentialSource(logCtx.activeAttempt, route.providerName, adapterProvider, initialAdapter.name);
  state.runTurnAdapter = initialAdapter;
  if (initialAdapter.runTurn) recordAdapterTierMetadata(logCtx, initialAdapter.tierLogForRunTurn?.(parsed));
  if (logCtx.activeAttempt && !logCtx.activeAttempt.labRouteSubjectId) {
    const passiveSubjectId = resolvePassiveRouteSubjectId(config, route.providerName, route.modelId, adapterProvider, inboundWire, initialAdapter.name);
    if (passiveSubjectId) logCtx.activeAttempt.labRouteSubjectId = passiveSubjectId;
  }
  const isPassthrough = "passthrough" in initialAdapter && Boolean(initialAdapter.passthrough);
  const rawInput = (parsed._rawBody as { input?: unknown }).input;
  if (!isPassthrough && Array.isArray(rawInput) && rawInput.some(item => item !== null && typeof item === "object" && item.type === "computer_call_output")) {
    return markProxyError(formatErrorResponse(400, "invalid_request_error", "computer_call_output requires a Responses passthrough route; send screenshots as user input_image content on translated routes."));
  }
  return { adapterProvider, isPassthrough };
}

function applyProactiveApiKeyTransport(
  requestContext: Pick<ResponsesRequestContext, "config" | "logCtx" | "options" | "req">,
  requestState: PrepareTransportRequestState,
): Response | undefined {
  const { config, logCtx, options, req } = requestContext;
  const { route, parsed } = requestState;
  const affinityLane = affinityLaneFromRequest(req, logCtx, config, options.admission, options.replayPrincipal);
  if (affinityLane) logCtx.affinityLane = affinityLane;
  try {
    // A cached lane may prefer an older key. A managed turn never rotates the pool.
    const proactiveKeyProvider = options.providerPersistent ? null : selectProactiveApiKeyTransport(config, route.providerName, route.provider, parsed.options.promptCacheKey, Date.now(), {
      lane: affinityLane, model: route.modelId, log: logCtx, continuation: parsed.context.messages.at(-1)?.role === "toolResult",
    });
    if (proactiveKeyProvider) route.provider = proactiveKeyProvider;
  } catch (err) {
    if (err instanceof OAuthAccountPausedError) return markProxyError(formatErrorResponse(403, "permission_error", publicOAuthAuthenticationErrorMessage(err)), publicOAuthErrorPresentation(err));
    throw err;
  }
  if (isProviderApiKeyPaused(route.provider)) {
    const err = new ProviderApiKeyPausedError();
    return markProxyError(formatErrorResponse(403, "permission_error", publicOAuthAuthenticationErrorMessage(err)), publicOAuthErrorPresentation(err));
  }
  return undefined;
}

/** Owns live credential selection and adapter bindings for one request. */
export async function prepareResponsesTransport(
  requestContext: Pick<ResponsesRequestContext, "config" | "logCtx" | "options" | "req">,
  admissionState: ResponsesAdmissionState,
  requestState: PrepareTransportRequestState,
) {
  const { config, logCtx, options, req } = requestContext;
  const { route, parsed } = requestState;
  const deferPhysicalAttribution = route.providerName === "github-copilot" && route.provider.authMode !== "forward";
  bindResponsesSpendTarget(logCtx);
  const genericAffinityMode = genericSessionAffinityEnabled(config, route.providerName);
  const anthropicInstance = route.provider.authMode === "oauth" ? configuredAnthropicInstance(config, route.providerName) : undefined;
  if (route.providerName === "anthropic2" && route.provider.authMode === "oauth" && !anthropicInstance) {
    return markProxyError(formatErrorResponse(401, "authentication_error", "Anthropic Pool 2 requires an enabled builtin OAuth provider"));
  }
  const isOAuth401ReplayProvider = OAUTH_401_REPLAY_PROVIDERS.has(route.providerName) && route.provider.authMode === "oauth";
  const oauthSessionKey = route.provider.authMode === "oauth"
    ? oauthSessionKeyFromParts({
      sessionIdHeader: sessionIdHeaderFromRequest(req.headers), threadIdHeader: req.headers.get("thread-id"),
      promptCacheKey: typeof parsed.options.promptCacheKey === "string" ? parsed.options.promptCacheKey : null,
      clientThreadId: typeof parsed._clientThreadId === "string" ? parsed._clientThreadId : null,
      promptCacheKeyIsSharedCohort: options.promptCacheKeyIsSharedCohort === true,
    }) : null;
  const anthropicSessionKey = anthropicInstance ? oauthSessionKey : null;
  const genericSessionKey = genericAffinityMode && oauthSessionKey
    ? JSON.stringify([resolveContextPrincipal(req, config, options.admission) ?? "loopback", oauthSessionKey]) : null;
  const state: TransportMutableState = {
    oauth401ReplayAttempted: false, anthropicPoolAccountId: null, anthropicPoolFailovers: 0, anthropicRouteDecision: null,
    genericFailoverAccountId: null, genericFailovers: 0,
    oauthSelection: route.provider.authMode === "oauth" ? captureOAuthAccountSelection(route.providerName) : null,
    hostedAdvisorCredentialWithheld: false, sameTargetToken: 0, transportToken: 0, imageTierBias: 0,
    passiveQuotaWriterGeneration: 0, copilotSessionExpiresAt: Infinity, copilotNegotiationRefreshed: false,
  };
  if (deferPhysicalAttribution) bindResponsesSpendTarget(logCtx, () => ({
    poolId: logCtx.spendPoolId ?? route.providerName,
    identityId: state.copilotCandidate ? state.copilotCandidate.accountLogLabel : logCtx.accountLogLabel,
  }));
  else if (options.providerPersistent && (anthropicInstance || usesApiKeyAccount(route.provider))) bindResponsesSpendTarget(logCtx, () => ({
    poolId: logCtx.spendPoolId ?? route.providerName,
    identityId: anthropicInstance
      ? state.servingOAuthSnapshot && oauthAccountLogLabel(state.servingOAuthSnapshot.accountId, state.servingOAuthSnapshot.provider)
      : apiKeyAccountLogLabel(route.providerName, route.provider._apiKeyAttempt),
  }));
  bindResponsesHostedAdvisorSpendTarget(logCtx, (provider = route.provider) => {
    const apiKey = provider.adapter === "anthropic" ? anthropicApiKeyForRequest(provider) : undefined;
    return {
      poolId: logCtx.spendPoolId ?? route.providerName,
      identityId: apiKey !== undefined ? apiKeyAccountLogLabel(route.providerName, provider._apiKeyAttempt?.reference ? provider._apiKeyAttempt : { reference: apiKey })
        : anthropicInstance && state.servingOAuthSnapshot ? oauthAccountLogLabel(state.servingOAuthSnapshot.accountId, state.servingOAuthSnapshot.provider) : logCtx.accountLogLabel,
    };
  });
  const requestBindings = new WeakMap<AdapterRequest, DispatchBinding>();
  const adapterBindings = new WeakMap<ProviderAdapter, DispatchBinding>();
  const hostedAdvisorDispatches = new WeakMap<AdapterRequest, HostedAdvisorDispatchEntry>();
  const triedKeyPoolKeys = new Set<string>();
  let resolveSelectionAdapter!: (provider: OcxProviderConfig, retention?: OcxConfig["cacheRetention"]) => ProviderAdapter;
  const selection = createTransportOAuthSelection({
    config, logCtx, options, req, requestState, state, genericAffinityMode, genericSessionKey,
    anthropicInstance, anthropicSessionKey, deferPhysicalAttribution, triedKeyPoolKeys,
    getResolveSelectionAdapter: () => resolveSelectionAdapter,
  });
  if (!selection.anthropicAdmissionIsCurrent()) {
    return markProxyError(formatErrorResponse(401, "authentication_error", "Anthropic Pool 2 provider target changed; retry the request"));
  }
  const accounting = createTransportAttemptAccounting({ config, logCtx, options, requestState, state });
  resolveSelectionAdapter = createSelectionAdapterResolver({
    config, logCtx, options, req, admissionState, requestState, state, requestBindings, adapterBindings, hostedAdvisorDispatches,
    selectionIsCurrent: selection.selectionIsCurrent, refreshRunTurnAdapter: selection.refreshRunTurnAdapter,
    commitKeyAttemptSend: accounting.commitKeyAttemptSend, attemptsMissingUsage: accounting.attemptsMissingUsage, markMissingUsage: accounting.markMissingUsage,
  });
  const { oauthDispatch, pinAnthropicImageRecovery } = createOAuthDispatchController({
    config, logCtx, options, req, requestState, state, requestBindings, hostedAdvisorDispatches, anthropicInstance,
    anthropicQuota: selection.anthropicQuota, authorizedAnthropicTarget: selection.authorizedAnthropicTarget,
    requireAnthropicAdmission: selection.requireAnthropicAdmission, selectionIsCurrent: selection.selectionIsCurrent, anthropicRouting: selection.anthropicRouting,
    commitKeyAttemptSend: accounting.commitKeyAttemptSend, refreshDispatchAdapter: selection.refreshDispatchAdapter,
    copilotRefusalResponse: selection.copilotRefusalResponse,
  });

  if (route.provider.authMode === "oauth") {
    try {
      const oauthRes = anthropicInstance !== undefined && selection.anthropicRouting!.isAnthropicAccountPoolEnabled(config)
        ? await resolveAnthropicPoolInitialOAuth({ config, logCtx, options, route, state, anthropicInstance, selection })
        : await resolveGenericInitialOAuth({ requestContext, requestState, state, selection, genericAffinityMode, genericSessionKey, anthropicInstance, isOAuth401ReplayProvider });
      if (oauthRes) return oauthRes;
    } catch (err) {
      return mapInitialOAuthError(err, route.providerName, options, req);
    }
  }
  const keyRefusal = applyProactiveApiKeyTransport(requestContext, requestState);
  if (keyRefusal) return keyRefusal;
  route.provider = resolveProviderTransport(
    route.providerName, route.provider, parsed.options.promptCacheKey,
    route.providerName === "github-copilot" && route.provider.authMode === "oauth" ? resolveCopilotApiBaseUrl(state.servingOAuthSnapshot?.apiBaseUrl) : undefined,
  );
  try { await selection.resolveCopilotSelection(parsed); }
  catch (error) {
    if ((options.abortSignal ?? req.signal).aborted) return clientCancelledResponse();
    const refusal = selection.copilotRefusalResponse(error);
    if (refusal) return refusal;
    if (isRetryableOAuthRefreshRefusal(error, route.providerName)) return markProxyError(formatErrorResponse(503, "server_error", publicOAuthAuthenticationErrorMessage(error), { retryAfter: "1" }));
    return markProxyError(formatErrorResponse(502, "provider_error", "GitHub Copilot Auto negotiation failed; retry or check your Copilot account permissions."));
  }
  const finalized = finalizeInitialAdapterAndAttempt({ requestContext, admissionState, requestState, state, deferPhysicalAttribution, resolveSelectionAdapter });
  if (finalized instanceof Response) return finalized;
  const { adapterProvider, isPassthrough } = finalized;
  const limits = resolveTransportFailoverLimits({
    options, route, state, deferPhysicalAttribution, isPassthrough,
    getEligibleAnthropicAccounts: selection.anthropicRouting ? (now, modelId) => selection.anthropicRouting!.getEligibleAnthropicAccounts(now, modelId) : undefined,
  });
  return buildResponsesTransportView({
    limits, triedKeyPoolKeys, isOAuth401ReplayProvider, state, anthropicInstance, anthropicSessionKey,
    selection, accounting, requestBindings, adapterBindings, resolveSelectionAdapter, adapterProvider,
    oauthDispatch, pinAnthropicImageRecovery, deferPhysicalAttribution, isPassthrough,
  });
}

export type ResponsesTransport = Exclude<Awaited<ReturnType<typeof prepareResponsesTransport>>, Response>;
