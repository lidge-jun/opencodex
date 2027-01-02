import { resolveAnthropicMessagesUrl } from "../../adapters/anthropic";
import type { ProviderAdapter } from "../../adapters/base";
import { markProxyError } from "../../lib/client-error-body";
import { forceRefreshOAuthAccessSnapshot, getValidAccessSnapshotForAccount, OAuthLoginRequiredError, type OAuthAccessSnapshot } from "../../oauth";
import { captureAccountAutoPauseAttempt } from "../../oauth/account-auto-pause";
import { anthropicModelQuotaFor } from "../../oauth/anthropic-model-quota";
import { resolveAnthropicModelRouteForInstance, routeCandidates, type AnthropicRouteDecision } from "../../oauth/anthropic-model-routes";
import { anthropicRatePolicyFor } from "../../oauth/anthropic-rate-limit-policy";
import { anthropicRoutingFor, formatAnthropicProviderForLog, type AnthropicAccountSelection, type AnthropicAccountSelectionReason } from "../../oauth/anthropic-routing";
import { antigravityModelRefusal, forgetGenericFailoverRoster, isProactivePreferenceEnabled } from "../../oauth/generic-account-failover";
import { admitGenericSessionAccount, bindGenericSessionAccount, genericSessionAccountEligible, preferredGenericSessionAccount } from "../../oauth/generic-session-affinity";
import { resolveCopilotApiBaseUrl } from "../../oauth/github-copilot";
import { acquireAccountLease, KIRO_ACCOUNT_WAIT_MS } from "../../oauth/kiro-account-load";
import { captureOAuthAccountSelection, commitOAuthAccountSelection, credentialGeneration, getAccountCredentialWithStatus, getAccountSet, sameAutomaticSelectionLine } from "../../oauth/store";
import { configuredAnthropicInstance } from "../../providers/anthropic-instance";
import { isProviderApiKeyPaused } from "../../providers/api-key-pause";
import { providerApiKeySelectionIsCurrent } from "../../providers/api-key-selection";
import { stampOAuthAccountLabel } from "../../providers/label";
import { resolveProviderTransport } from "../../providers/xai-transport";
import { captureRouteStaticPolicy } from "../../router";
import type { OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../types";
import { resolveWireProtocolOverride } from "../adapter-resolve";
import type { RequestLogContext } from "../request-log";
import type { HandleResponsesOptions } from "./core-options";
import { bindRouteReasoningReplayScope } from "./core-replay";
import { applyOAuthProviderAuthContext, resolveFreshApiKeyTransport } from "./recovery-attempt-primitives";
import type { PreparedResponsesRequest } from "./request-prepare";
import { mapCopilotRefusalResponse, negotiateCopilotSelection, type DispatchBinding, type TransportMutableState } from "./transport-copilot-negotiation";

export async function acquireKiroAccountLease(args: {
  accountId: string;
  kiroCap: number | undefined;
  signal: AbortSignal;
  accountLoad: HandleResponsesOptions["accountLoad"];
  waitMs?: number;
}): Promise<{ ok: true; lease: NonNullable<Awaited<ReturnType<typeof acquireAccountLease>>> } | { ok: false; cancelled: boolean }> {
  const lease = await acquireAccountLease("kiro", args.accountId, {
    maxConcurrentPerAccount: args.kiroCap,
    ...(args.waitMs !== undefined ? { waitMs: args.waitMs } : {}),
    signal: args.signal,
  });
  if (!lease) return { ok: false, cancelled: args.signal.aborted };
  if (args.accountLoad?.cancelled || args.signal.aborted) {
    lease.release();
    return { ok: false, cancelled: true };
  }
  return { ok: true, lease };
}

type SelectionEnv = {
  config: OcxConfig;
  logCtx: RequestLogContext;
  options: HandleResponsesOptions;
  req: Request;
  requestState: Pick<PreparedResponsesRequest, "route" | "parsed" | "inboundWire" | "selectedForwardHeaders" | "inboundSelector" | "admissionScope">;
  state: TransportMutableState;
  genericAffinityMode: boolean;
  genericSessionKey: string | null;
  anthropicInstance: ReturnType<typeof configuredAnthropicInstance>;
  anthropicSessionKey: string | null;
  deferPhysicalAttribution: boolean;
  triedKeyPoolKeys: Set<string>;
  getResolveSelectionAdapter: () => (provider: OcxProviderConfig, retention?: OcxConfig["cacheRetention"]) => ProviderAdapter;
};

type AnthropicSelectionHandles = {
  anthropicRouting?: ReturnType<typeof anthropicRoutingFor>;
  anthropicQuota?: ReturnType<typeof anthropicModelQuotaFor>;
  anthropicRatePolicy?: ReturnType<typeof anthropicRatePolicyFor>;
  authorizedAnthropicTarget?: string;
  anthropicManualSelectionGeneration?: number;
  requireAnthropicAdmission: () => void;
  currentAnthropicRouteDecision: () => AnthropicRouteDecision | null;
  placeOnAnthropicAccount: () => AnthropicAccountSelection;
};

async function commitResolvedOAuthCandidateLoop(
  env: SelectionEnv,
  anth: AnthropicSelectionHandles,
  initialCandidate: OAuthAccessSnapshot,
  proactive: boolean,
  initialAnthropicReason: AnthropicAccountSelectionReason | undefined,
  preserveSessionAffinity: boolean,
): Promise<OAuthAccessSnapshot | null> {
  const { config, requestState, state, genericAffinityMode, genericSessionKey, anthropicInstance, anthropicSessionKey } = env;
  const { route } = requestState;
  const { anthropicRouting, anthropicManualSelectionGeneration, requireAnthropicAdmission, currentAnthropicRouteDecision, placeOnAnthropicAccount } = anth;
  let candidate = initialCandidate;
  let anthropicReason = initialAnthropicReason;
  for (let attempt = 0; attempt < 3; attempt++) {
    requireAnthropicAdmission();
    if (candidate.provider !== route.providerName) return null;
    if (genericAffinityMode && route.provider.googleMode === "cloud-code-assist" && !candidate.projectId) throw new OAuthLoginRequiredError(route.providerName);
    if (anthropicInstance) state.anthropicRouteDecision = currentAnthropicRouteDecision();
    if (!state.oauthSelection) return null;
    const proactiveEnabled = anthropicInstance !== undefined
      ? anthropicRouting!.isAnthropicAccountPoolEnabled(config)
      : (config.providers[route.providerName]?.oauthAccountFailover?.enabled ?? config.oauthAccountFailover?.enabled) === true;
    if (proactive && candidate.accountId !== state.oauthSelection.accountId && !proactiveEnabled) {
      state.oauthSelection = captureOAuthAccountSelection(route.providerName);
      if (!state.oauthSelection) return null;
      candidate = anthropicInstance !== undefined
        ? await anthropicRouting!.getAnthropicPoolAccessSnapshot(state.oauthSelection.accountId)
        : await getValidAccessSnapshotForAccount(route.providerName, state.oauthSelection.accountId, { requireUsableAccount: true });
    }
    requireAnthropicAdmission();
    if (candidate.provider !== route.providerName) return null;
    if (anthropicInstance) state.anthropicRouteDecision = currentAnthropicRouteDecision();
    if (state.anthropicRouteDecision && !routeCandidates(anthropicRouting!.getEligibleAnthropicAccounts(Date.now(), route.modelId), state.anthropicRouteDecision).includes(candidate.accountId)) return null;
    if (antigravityModelRefusal(config, route.providerName, candidate.accountId, route.modelId)) return null;
    if (anthropicRouting && anthropicManualSelectionGeneration !== anthropicRouting.captureAnthropicManualSelectionGeneration()) return null;
    const committed = genericAffinityMode
      ? admitGenericSessionAccount(config, route.providerName, state.oauthSelection, candidate, route.modelId, genericAffinityMode)
      : await commitOAuthAccountSelection(route.providerName, candidate.accountId, {
        expectedSelection: state.oauthSelection,
        allowAutomaticMoves: anthropicReason !== undefined && anthropicInstance !== undefined && anthropicRouting!.isAnthropicAccountPoolEnabled(config)
          && anthropicRouting!.getEligibleAnthropicAccounts(Date.now(), route.modelId).includes(candidate.accountId),
        expectedCredentialGeneration: candidate.generation, requireUsableAccount: true,
      });
    requireAnthropicAdmission();
    if (anthropicRouting && anthropicManualSelectionGeneration !== anthropicRouting.captureAnthropicManualSelectionGeneration()) return null;
    if (committed) {
      if (anthropicInstance) state.anthropicRouteDecision = currentAnthropicRouteDecision();
      if (anthropicInstance !== undefined && !anthropicRouting!.commitAnthropicSelectionRouting(
        candidate.accountId, state.oauthSelection, committed,
        { config, sessionKey: anthropicSessionKey, reason: anthropicReason, expectedCredentialGeneration: candidate.generation, routeDecision: state.anthropicRouteDecision, model: route.modelId, rotationTurnTaken: anthropicReason !== undefined, preserveSessionAffinity },
      )) return null;
      state.oauthSelection = committed;
      state.servingOAuthSnapshot = candidate;
      bindGenericSessionAccount(config, route.providerName, genericSessionKey, candidate.accountId, route.modelId);
      if (anthropicInstance) state.replayOAuthCredentialSnapshot = { accountId: candidate.accountId, generation: candidate.generation };
      forgetGenericFailoverRoster(route.providerName);
      return candidate;
    }
    const resolveNextRetryCandidate = async (): Promise<OAuthAccessSnapshot | null> => {
      const previousSelection = state.oauthSelection!;
      state.oauthSelection = captureOAuthAccountSelection(route.providerName);
      if (!state.oauthSelection) return null;
      const selectionChanged = state.oauthSelection.accountId !== previousSelection.accountId || state.oauthSelection.revision !== previousSelection.revision;
      const revisedAnthropic = anthropicInstance !== undefined ? placeOnAnthropicAccount() : null;
      if (anthropicInstance !== undefined && !revisedAnthropic?.accountId) return null;
      if (revisedAnthropic) anthropicReason = revisedAnthropic.reason;
      const genericAccountId = genericAffinityMode && !selectionChanged
        ? (genericSessionAccountEligible(config, route.providerName, candidate.accountId, route.modelId, Date.now(), true)
          ? candidate.accountId : (preferredGenericSessionAccount(config, route.providerName, genericSessionKey, route.modelId) ?? state.oauthSelection.accountId))
        : state.oauthSelection.accountId;
      if (!genericAccountId && !anthropicInstance) return null;
      const next = anthropicInstance !== undefined
        ? await anthropicRouting!.getAnthropicPoolAccessSnapshot(revisedAnthropic!.accountId ?? state.oauthSelection.accountId)
        : await getValidAccessSnapshotForAccount(route.providerName, genericAccountId!, { requireUsableAccount: true });
      return route.provider.googleMode === "cloud-code-assist" && !next.projectId ? null : next;
    };
    const nextCandidate = await resolveNextRetryCandidate();
    if (!nextCandidate) return null;
    candidate = nextCandidate;
  }
  return null;
}

async function refreshTransportDispatchAdapter(
  env: SelectionEnv,
  anth: AnthropicSelectionHandles,
  requestParsed: OcxParsedRequest,
  applyFailoverSnapshot: (snapshot: OAuthAccessSnapshot, retryParsed?: OcxParsedRequest, insideDispatch?: boolean) => Promise<OAuthAccessSnapshot | null>,
  resolveCopilotSelection: (requestParsed: OcxParsedRequest, insideDispatch?: boolean, candidateProvider?: OcxProviderConfig) => Promise<void>,
): Promise<ProviderAdapter> {
  const { config, requestState, state, genericAffinityMode, genericSessionKey, anthropicInstance, anthropicSessionKey, triedKeyPoolKeys } = env;
  const { route, inboundWire } = requestState;
  anth.requireAnthropicAdmission();
  if (route.provider.authMode === "oauth") {
    let candidate = state.servingOAuthSnapshot;
    if (anthropicInstance === undefined && env.options.providerPersistent && candidate) {
      state.oauthSelection = captureOAuthAccountSelection(route.providerName);
      candidate = await getValidAccessSnapshotForAccount(route.providerName, candidate.accountId, { requireUsableAccount: true });
    }
    if (anthropicInstance === undefined && candidate && getAccountSet(route.providerName)?.accounts.find(row => row.id === candidate!.accountId)?.paused) {
      state.oauthSelection = captureOAuthAccountSelection(route.providerName);
      candidate = state.oauthSelection ? await getValidAccessSnapshotForAccount(route.providerName, state.oauthSelection.accountId, { requireUsableAccount: true }) : undefined;
    }
    if (anthropicInstance !== undefined) {
      state.oauthSelection = captureOAuthAccountSelection(route.providerName);
      const accountId = await anth.anthropicRouting!.resolveAnthropicDispatchAccountId(config, anthropicSessionKey, state.anthropicRouteDecision, route.modelId);
      candidate = await anth.anthropicRouting!.getAnthropicPoolAccessSnapshot(accountId);
    }
    if (genericAffinityMode && (!candidate || !genericSessionAccountEligible(config, route.providerName, candidate.accountId, route.modelId, Date.now(), true))) {
      const accountId = preferredGenericSessionAccount(config, route.providerName, genericSessionKey, route.modelId) ?? captureOAuthAccountSelection(route.providerName)?.accountId;
      candidate = accountId ? await getValidAccessSnapshotForAccount(route.providerName, accountId, { requireUsableAccount: true }) : undefined;
    }
    if (!candidate || !await applyFailoverSnapshot(candidate, requestParsed, true)) {
      if (anthropicInstance !== undefined) await anth.anthropicRouting!.resolveAnthropicDispatchAccountId(config, anthropicSessionKey, state.anthropicRouteDecision, route.modelId);
      throw new Error("OAuth account selection changed before dispatch");
    }
  } else {
    const current = resolveFreshApiKeyTransport({
      config, providerName: route.providerName, provider: route.provider, triedKeyPoolKeys,
      promptCacheKey: requestParsed.options.promptCacheKey, allowDistributed: true, keepSelection: !!env.options.providerPersistent,
      unavailableMessage: "API key selection is unavailable before dispatch",
    });
    if (route.provider.googleMode === "vertex" || current.googleMode === "vertex") {
      const freshPolicy = captureRouteStaticPolicy(route.providerName, route.modelId, current, route.staticPolicy.effectiveAlias, inboundWire);
      if (freshPolicy.model.adapter !== route.staticPolicy.model.adapter) throw new Error("Vertex model wire changed before dispatch");
    }
    await resolveCopilotSelection(requestParsed, true, current);
  }
  const nextAdapter = env.getResolveSelectionAdapter()(
    resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy),
  );
  state.adapter = state.activeAdapter = state.runTurnAdapter = nextAdapter;
  state.transportToken += 1;
  return nextAdapter;
}

function buildAnthropicSelectionHandles(env: SelectionEnv): AnthropicSelectionHandles & { anthropicAdmissionIsCurrent: () => boolean } {
  const { config, requestState, state, anthropicInstance, anthropicSessionKey } = env;
  const { route } = requestState;
  const anthropicRouting = anthropicInstance ? anthropicRoutingFor(anthropicInstance) : undefined;
  const anthropicQuota = anthropicInstance ? anthropicModelQuotaFor(anthropicInstance) : undefined;
  const anthropicRatePolicy = anthropicInstance ? anthropicRatePolicyFor(anthropicInstance) : undefined;
  const authorizedAnthropicTarget = anthropicInstance === "anthropic2" ? resolveAnthropicMessagesUrl(route.provider) : undefined;
  const anthropicManualSelectionGeneration = anthropicRouting?.captureAnthropicManualSelectionGeneration();
  const anthropicAdmissionIsCurrent = (): boolean => {
    if (!anthropicInstance) return true;
    if (configuredAnthropicInstance(config, route.providerName) !== anthropicInstance || route.provider.authMode !== "oauth") return false;
    if (anthropicInstance !== "anthropic2") return true;
    try {
      return resolveAnthropicMessagesUrl(config.providers[anthropicInstance]!) === authorizedAnthropicTarget
        && resolveAnthropicMessagesUrl(route.provider) === authorizedAnthropicTarget;
    } catch { return false; }
  };
  const requireAnthropicAdmission = (): void => { if (!anthropicAdmissionIsCurrent()) throw new OAuthLoginRequiredError(anthropicInstance!); };
  const currentAnthropicRouteDecision = (): AnthropicRouteDecision | null => {
    requireAnthropicAdmission();
    if (!anthropicInstance || !anthropicRouting?.isAnthropicAccountPoolEnabled(config)) return null;
    const result = resolveAnthropicModelRouteForInstance(anthropicInstance, config, route.modelId);
    if (result.error) throw new Error("Invalid Anthropic model route configuration");
    return result.decision;
  };
  const placeOnAnthropicAccount = (): AnthropicAccountSelection => anthropicRouting!.takeAnthropicRotationTurn(
    anthropicRouting!.resolveAnthropicAccountForSession(anthropicSessionKey, config, Date.now(), state.anthropicRouteDecision, route.modelId),
    { config, sessionKey: anthropicSessionKey, routeDecision: state.anthropicRouteDecision, model: route.modelId },
  );
  return {
    anthropicRouting, anthropicQuota, anthropicRatePolicy, authorizedAnthropicTarget, anthropicManualSelectionGeneration,
    anthropicAdmissionIsCurrent, requireAnthropicAdmission, currentAnthropicRouteDecision, placeOnAnthropicAccount,
  };
}

function isTransportSelectionCurrent(
  args: SelectionEnv,
  anth: ReturnType<typeof buildAnthropicSelectionHandles>,
  binding: DispatchBinding | undefined,
): boolean {
  const { config, requestState: { route }, state, genericAffinityMode, anthropicInstance } = args;
  const { anthropicRouting, anthropicQuota, anthropicRatePolicy, anthropicAdmissionIsCurrent, currentAnthropicRouteDecision } = anth;
  if (!anthropicAdmissionIsCurrent()) return false;
  if (route.provider.authMode === "forward") return true;
  if (!binding) return false;
  if (binding.kind === "api-key") return providerApiKeySelectionIsCurrent(config, route.providerName, binding.provider);
  if (binding.snapshot.provider !== route.providerName) return false;
  if (anthropicInstance) {
    state.anthropicRouteDecision = currentAnthropicRouteDecision();
    if (state.anthropicRouteDecision && !routeCandidates(anthropicRouting!.getEligibleAnthropicAccounts(Date.now(), route.modelId), state.anthropicRouteDecision).includes(binding.snapshot.accountId)) return false;
  }
  const selected = captureOAuthAccountSelection(route.providerName);
  const row = getAccountCredentialWithStatus(route.providerName, binding.snapshot.accountId);
  return ((selected?.accountId === binding.selection.accountId && selected?.revision === binding.selection.revision)
    || ((anthropicInstance === undefined ? args.options.providerPersistent !== undefined : anthropicRouting!.isAnthropicAccountPoolEnabled(config)) && Boolean(selected) && sameAutomaticSelectionLine(route.providerName, binding.selection, selected!)))
    && Boolean(row) && !row!.paused && !row!.needsReauth && row!.credential.expires > Date.now()
    && (anthropicInstance === undefined || (!anthropicRouting!.getAnthropicAccountHealthSnapshot(binding.snapshot.accountId) && !anthropicRatePolicy!.anthropicRatePauseUntil(binding.snapshot.accountId) && !anthropicQuota!.anthropicFamilyRejected(binding.snapshot.accountId, route.modelId)))
    && (!genericAffinityMode || genericSessionAccountEligible(config, route.providerName, binding.snapshot.accountId, route.modelId, Date.now(), true))
    && credentialGeneration(row!.credential) === binding.snapshot.generation;
}

async function refreshTransportOAuthSnapshot(
  args: SelectionEnv,
  sent: OAuthAccessSnapshot,
  kiroLoadEnabled: boolean,
  kiroCap: number | undefined,
  commitResolvedOAuthSelection: (candidate: OAuthAccessSnapshot) => Promise<OAuthAccessSnapshot | null>,
): Promise<OAuthAccessSnapshot> {
  const { logCtx, options, req, requestState: { route }, state, genericAffinityMode } = args;
  const current = captureOAuthAccountSelection(route.providerName);
  const candidate = (current?.accountId === sent.accountId
    || (genericAffinityMode && current?.revision === state.oauthSelection?.revision && current?.accountId === state.oauthSelection?.accountId && state.servingOAuthSnapshot?.accountId === sent.accountId))
    ? await forceRefreshOAuthAccessSnapshot(sent) : sent;
  const admitted = await commitResolvedOAuthSelection(candidate);
  if (!admitted) throw new Error("OAuth selection changed during credential recovery");
  if (kiroLoadEnabled && options.accountLoad?.lease?.accountId !== admitted.accountId) {
    const leased = await acquireKiroAccountLease({ accountId: admitted.accountId, kiroCap, signal: options.abortSignal ?? req.signal, accountLoad: options.accountLoad });
    if (!leased.ok || !options.accountLoad) { if (leased.ok) leased.lease.release(); throw new Error("Kiro replay account capacity is full"); }
    options.accountLoad.lease?.release();
    options.accountLoad.lease = leased.lease;
  }
  if (route.providerName !== "github-copilot") {
    state.genericFailoverAccountId = admitted.accountId;
    stampOAuthAccountLabel(logCtx, route.providerName, route.provider, admitted.accountId);
  }
  return admitted;
}

export function createTransportOAuthSelection(args: SelectionEnv) {
  const { config, logCtx, options, req, requestState, state, anthropicInstance, deferPhysicalAttribution } = args;
  const { route, parsed } = requestState;
  const anth = buildAnthropicSelectionHandles(args);
  const { anthropicRouting, anthropicQuota, anthropicRatePolicy, authorizedAnthropicTarget, anthropicAdmissionIsCurrent, requireAnthropicAdmission, currentAnthropicRouteDecision, placeOnAnthropicAccount } = anth;
  const rawKiroCap = route.providerName === "kiro" && route.provider.authMode === "oauth"
    ? config.providers.kiro?.oauthAccountFailover?.maxConcurrentPerAccount : undefined;
  const kiroCap = typeof rawKiroCap === "number" && Number.isInteger(rawKiroCap) && rawKiroCap >= 1 && rawKiroCap <= 100 ? rawKiroCap : undefined;
  const kiroLoadEnabled = route.providerName === "kiro" && route.provider.authMode === "oauth"
    && (kiroCap !== undefined || (config.pool?.kernel !== false && config.providers.kiro?.oauthAccountFailover?.strategy === "least-loaded" && isProactivePreferenceEnabled(config, "kiro", Date.now())));
  const copilotRequestedModel = route.modelId;
  const capacityResponse = () => markProxyError(new Response(JSON.stringify({
    error: { type: "server_error", code: "account_capacity", message: "Kiro account capacity is temporarily full; retry shortly." },
  }), { status: 503, headers: { "content-type": "application/json", "retry-after": "1" } }));
  const invalidateSameTargetRequest = (): void => { state.transportToken += 1; };
  const selectionIsCurrent = (binding: DispatchBinding | undefined): boolean => isTransportSelectionCurrent(args, anth, binding);
  const commitResolvedOAuthSelection = (candidate: OAuthAccessSnapshot, proactive = false, anthropicReason?: AnthropicAccountSelectionReason, preserveSessionAffinity = false) =>
    commitResolvedOAuthCandidateLoop(args, anth, candidate, proactive, anthropicReason, preserveSessionAffinity);
  const refreshResolvedOAuthSelection = (sent: OAuthAccessSnapshot): Promise<OAuthAccessSnapshot> =>
    refreshTransportOAuthSnapshot(args, sent, kiroLoadEnabled, kiroCap, commitResolvedOAuthSelection);
  const copilotRefusalResponse = (error: unknown) => mapCopilotRefusalResponse(error, logCtx, options);
  const resolveCopilotSelection = (requestParsed: OcxParsedRequest, insideDispatch = false, candidateProvider: OcxProviderConfig = route.provider) =>
    negotiateCopilotSelection({
      config, logCtx, options, req, requestState, state, copilotRequestedModel, requestParsed, insideDispatch, candidateProvider,
      selectionIsCurrent, refreshResolvedOAuthSelection,
    });
  const applyFailoverSnapshot = async (snapshot: OAuthAccessSnapshot, retryParsed: OcxParsedRequest = parsed, insideDispatch = false): Promise<OAuthAccessSnapshot | null> => {
    requireAnthropicAdmission();
    if (snapshot.provider !== route.providerName) return null;
    if (route.provider.googleMode === "cloud-code-assist" && !snapshot.projectId) return null;
    if (route.providerName === "github-copilot" && !snapshot.apiBaseUrl) return null;
    const signal = options.abortSignal ?? req.signal;
    let speculative: Awaited<ReturnType<typeof acquireAccountLease>> = null;
    if (kiroLoadEnabled && options.accountLoad?.lease?.accountId !== snapshot.accountId) {
      const leased = await acquireKiroAccountLease({ accountId: snapshot.accountId, kiroCap, signal, accountLoad: options.accountLoad });
      if (!leased.ok) return null;
      speculative = leased.lease;
    }
    let committed: OAuthAccessSnapshot | null;
    try { committed = await commitResolvedOAuthSelection(snapshot); }
    catch (error) { speculative?.release(); throw error; }
    if (!committed) { speculative?.release(); return null; }
    if (speculative && (options.accountLoad?.cancelled || signal.aborted)) { speculative.release(); return null; }
    if (kiroLoadEnabled && committed.accountId !== (speculative?.accountId ?? options.accountLoad?.lease?.accountId)) {
      speculative?.release();
      const leased = await acquireKiroAccountLease({ accountId: committed.accountId, kiroCap, signal, accountLoad: options.accountLoad });
      if (!leased.ok) return null;
      speculative = leased.lease;
    }
    if (speculative && options.accountLoad) { options.accountLoad.lease?.release(); options.accountLoad.lease = speculative; }
    snapshot = committed;
    let rotatedProvider: OcxProviderConfig = { ...route.provider, apiKey: snapshot.accessToken };
    if (route.providerName === "github-copilot") {
      rotatedProvider = resolveProviderTransport(route.providerName, rotatedProvider, parsed.options.promptCacheKey, resolveCopilotApiBaseUrl(snapshot.apiBaseUrl)) as OcxProviderConfig;
    }
    if (snapshot.projectId) rotatedProvider = { ...rotatedProvider, project: snapshot.projectId };
    await resolveCopilotSelection(retryParsed, insideDispatch, rotatedProvider);
    if (route.providerName === "github-copilot" && state.servingOAuthSnapshot) snapshot = state.servingOAuthSnapshot;
    const finalizeFailoverAttribution = () => {
      if (route.providerName === "kiro") {
        const kiroContext = { ...(snapshot.kiro ?? {}) };
        parsed._kiroAuthContext = kiroContext;
        if (retryParsed !== parsed) retryParsed._kiroAuthContext = { ...kiroContext };
      } else applyOAuthProviderAuthContext(parsed, route.providerName, snapshot, retryParsed);
      if (!deferPhysicalAttribution) stampOAuthAccountLabel(logCtx, route.providerName, route.provider, snapshot.accountId);
      if (anthropicInstance !== undefined) {
        state.anthropicPoolAccountId = snapshot.accountId;
        logCtx.provider = formatAnthropicProviderForLog(anthropicInstance!, snapshot.accountId, config);
      } else if (!deferPhysicalAttribution) {
        state.genericFailoverAccountId = snapshot.accountId;
      }
      if (!deferPhysicalAttribution) state.sentOAuthSnapshot = snapshot;
      state.replayOAuthCredentialSnapshot = { accountId: snapshot.accountId, generation: snapshot.generation };
    };
    finalizeFailoverAttribution();
    return snapshot;
  };
  const refreshDispatchAdapter = (requestParsed: OcxParsedRequest) =>
    refreshTransportDispatchAdapter(args, anth, requestParsed, applyFailoverSnapshot, resolveCopilotSelection);
  const recoverAutoPausedSelection = async (requestParsed: OcxParsedRequest): Promise<boolean> => {
    if (route.provider.authMode === "forward") return false;
    const available = route.provider.authMode === "oauth"
      ? getAccountSet(route.providerName)?.accounts.some(row => !row.paused && !row.needsReauth)
      : !isProviderApiKeyPaused(config.providers[route.providerName]) && Boolean(config.providers[route.providerName]?.apiKey);
    if (!available) return false;
    const refreshedAdapter = await refreshDispatchAdapter(requestParsed);
    for (const replayParsed of new Set([parsed, requestParsed])) {
      bindRouteReasoningReplayScope({
        parsed: replayParsed, providerName: route.providerName, provider: route.provider,
        adapterName: refreshedAdapter.name, oauthCredentialSnapshot: state.replayOAuthCredentialSnapshot,
        forwardHeaders: requestState.selectedForwardHeaders,
      });
    }
    return true;
  };
  const refreshRunTurnAdapter = async (requestParsed: OcxParsedRequest): Promise<ProviderAdapter> => {
    requestParsed._cursorIdentityScope = undefined;
    requestParsed._cursorConversationId = undefined;
    if (requestParsed._providerContinuation?.cursor) {
      const { cursor: _oldCursor, ...rest } = requestParsed._providerContinuation;
      requestParsed._providerContinuation = rest;
    }
    return refreshDispatchAdapter(requestParsed);
  };
  return {
    anthropicRouting, anthropicQuota, anthropicRatePolicy, authorizedAnthropicTarget,
    kiroCap, kiroLoadEnabled, KIRO_ACCOUNT_WAIT_MS,
    anthropicAdmissionIsCurrent, requireAnthropicAdmission, currentAnthropicRouteDecision, capacityResponse,
    placeOnAnthropicAccount, invalidateSameTargetRequest, selectionIsCurrent, commitResolvedOAuthSelection,
    refreshResolvedOAuthSelection, copilotRefusalResponse, resolveCopilotSelection, applyFailoverSnapshot,
    refreshDispatchAdapter, recoverAutoPausedSelection, refreshRunTurnAdapter, captureAccountAutoPauseAttempt,
  };
}
