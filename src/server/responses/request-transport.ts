import { publicOAuthErrorPresentation } from "../../oauth";
import { observeProviderFailureEvent, projectLocalModelRefusalLog } from "../request-log-failure-detail";
import { markProxyError } from "../../lib/client-error-body";
import { formatClientRetryAfter } from "../../lib/client-retry-after";
import { SendBudgetExhaustedError, errorDestinationText, providerErrorDestinationLabel } from "../../lib/upstream-retry";
import { appendLoadedToolDefinitions, toolLoadingModelMatches } from "../../claude/inbound-tool-loading";
import { applyChatToolDispatch } from "../../claude/chat-tool-dispatch";
import { isRec } from "../../claude/inbound-records";
import { isOpenCodeGoResponsesUrl } from "../../adapters/opencode-go-additional-tools";
import { buildResponsesTransport } from "../../adapters/openai-responses/transport";
import { anthropicBillingPhysicalFetch } from "../../providers/anthropic-billing-ownership";
import { passiveKeyPhysicalFetch } from "../../providers/passive-key-observation";
import { captureCurrentPhysicalSendUsage, rebindPhysicalSend, recordCurrentPhysicalSendUsage } from "../../lib/request-execution-budget";
import { withIncompleteCharges, withoutProviderCost } from "../../usage/provider-cost";
import { completeParsedAttemptCharge, noteMissingAttemptCharge, noteParsedAttemptUsage } from "../request-log-attempt-usage";
import { anthropicModelQuotaFor } from "../../oauth/anthropic-model-quota";
import { anthropicRatePolicyFor } from "../../oauth/anthropic-rate-limit-policy";
import { configuredAnthropicInstance } from "../../providers/anthropic-instance";
import { anthropicApiKeyForRequest, resolveAnthropicMessagesUrl } from "../../adapters/anthropic";
import { hostedAdvisorCredentials, stripHostedAdvisorBeta } from "../../adapters/anthropic/advisor-tool";
import { bindAnthropicRefusalCredentialForSend } from "../../oauth/anthropic-account-refusal";
import { captureAnthropicPhysicalSendOwnership, anthropicPhysicalSendOwnershipIsCurrent, type AnthropicPhysicalSendOwnership } from "../../oauth/anthropic-send-ownership";
import { responsesTimeoutProvider, type ResponsesRequestContext, type ResponsesAdmissionState } from "./core-options";
import type { PreparedResponsesRequest } from "./request-prepare";
import type { OAuthAccessSnapshot } from "../../oauth";
import {
  captureOAuthAccountSelection, sameAutomaticSelectionLine,
  commitOAuthAccountSelection,
  getAccountCredentialWithStatus,
  credentialGeneration,
  getAccountSet,
} from "../../oauth/store";
import { refreshKiroAccountModelsDetached } from "../../providers/kiro-model-catalog";
import { bindCodexDaybreakWire, isCodexDaybreakAlias, requestsNativeDaybreak } from "./codex-daybreak-wire";
import type { ProviderAdapter, AdapterRequest } from "../../adapters/base";
import { copyVertexRequestAuthority, hasVertexRequestAuthority, vertexRequestAuthorityIsCurrent } from "../../lib/gcp-adc";
import { registerProviderResponseProvenance, releaseProviderRequestSlot, waitForProviderRequestSlot, type ProviderRequestSlot } from "../../providers/request-pacing";
import type { AnthropicImageRecoveryPin } from "./anthropic-image-context";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig, OcxUsage } from "../../types";
import type { AnthropicAccountSelection, AnthropicAccountSelectionReason } from "../../oauth/anthropic-routing";
import { resolveAnthropicModelRouteForInstance, routeCandidates, type AnthropicRouteDecision } from "../../oauth/anthropic-model-routes";
import {
  anthropicRoutingFor,
  ANTHROPIC_POOL_MAX_FAILOVERS_PER_REQUEST,
  AnthropicAccountCooldownError,
  formatAnthropicProviderForLog,
} from "../../oauth/anthropic-routing";
import { anthropicProvenWindowFailoverLimit as computeAnthropicProvenWindowFailoverLimit } from "../../oauth/anthropic-rate-limit-policy";
import {
  OAuthAccountPausedError,
  isRetryableOAuthRefreshRefusal,
  getValidAccessSnapshotForAccount,
  forceRefreshOAuthAccessSnapshot,
  getValidAccessTokenSnapshot,
  OAuthLoginRequiredError,
  publicOAuthAuthenticationErrorMessage,
  UnsupportedOAuthProviderError,
} from "../../oauth";
import {
  GENERIC_OAUTH_MAX_ACCOUNTS_PER_REQUEST,
  GENERIC_OAUTH_MAX_FAILOVERS_PER_REQUEST,
  antigravityModelRefusal,
  eligibleFailoverAccounts,
  forgetGenericFailoverRoster,
  isGenericFailoverProvider,
  isProactivePreferenceEnabled,
  preferredInitialAccount,
  refusalAwareInitialKiroAccount,
  routeAntigravityModel,
  noteGenericPoolSelection,
} from "../../oauth/generic-account-failover";
import { admitGenericSessionAccount, bindGenericSessionAccount, genericSessionAccount, genericSessionAccountEligible, genericSessionAffinityEnabled, preferredGenericSessionAccount } from "../../oauth/generic-session-affinity";
import { oauthSessionKeyFromParts } from "../../oauth/session-affinity-key";
import { resolveContextPrincipal } from "../auth-cors";
import { tryKiroAlternateAfterTerminalRefresh } from "../../oauth/kiro-terminal-failover";
import { classifyModelFamilyForQuota } from "../../oauth/account-quota-rank";
import { expandInferenceOAuthSendBudget, fundChatGptRetryAttempts } from "../inference/context";
import { stampOAuthAccountLabel, stampApiKeyAccountLabel, usesApiKeyAccount } from "../../providers/label";
import { apiKeyAccountLogLabel, oauthAccountLogLabel } from "../../codex/account-label";
import { bindResponsesHostedAdvisorSpendTarget, bindResponsesSpendTarget, responsesSpendTarget } from "./request-spend-target";
import { isXaiResponsesDestination, resolveProviderTransport } from "../../providers/xai-transport";
import { captureRouteStaticPolicy } from "../../router";
import { CopilotAutoHttpError, resolveCopilotAuto } from "../../providers/github-copilot-auto";
import { assertModelNotDenied, ModelDeniedError, modelDeniedResponse, projectModelDeniedLog } from "../../lib/denied-models";
import { clientFacingModelText } from "../../lib/error-destination";
import { HostedAdvisorSpendRefusal, PolicyCandidateUnavailableError, MandatoryToolChoiceUnavailableError, policyCandidateRefusalResponse } from "./policy-request-scope";
import { assertMandatoryToolChoice, refuseMandatoryToolChoice } from "./mandatory-tool-choice";
import {
  AdmissionModelDeniedError,
  admissionModelDeniedResponse, projectAdmissionModelDeniedLog,
  assertRouteAllowedByScope,
} from "../admission-model-scope";
import { renameRoutedIdentityInContext } from "../../adapters/identity";
import { resolveCopilotApiBaseUrl } from "../../oauth/github-copilot";
import {
  providerAffinityGenerationIsCurrent,
  providerApiKeySelectionIsCurrent,
  resolveCurrentProviderApiKeyTransport,
} from "../../providers/api-key-selection";
import { isProviderApiKeyPaused, ProviderApiKeyPausedError } from "../../providers/api-key-pause";
import { resolveAdapter, resolveWireProtocolOverride } from "../adapter-resolve";
import { applyReasoningDisplayPolicy } from "./core-normalize";
import { codexWsExecutorBinding, fetchWithHeaderTimeout, physicalSendGuardInit, physicalSendObserverInit, providerFetch, sendWithConnectionPolicy } from "./fetch-helpers";
import { providerConnectTimeoutMs, resolveConnectTimeoutMs } from "../../stall-timeout";
import { isLocalUpstream } from "../../lib/local-upstream";
import { deepSeekImageFileBody, needsDeepSeekImageFiles } from "./deepseek-image-files";
import type { ProviderFetchOptions } from "./fetch-helpers";
import { captureConfigGeneration } from "../../lib/state-store-sweeper";
import { recordAnthropicAccountQuotaFromHeadersForInstance, hasPassiveAccountQuota } from "../../providers/quota";
import { checkOutboundBodySize, describeOutboundBodyRefusal } from "./outbound-body-guard";
import { formatErrorResponse } from "../../bridge";
import { bindRouteReasoningReplayScope } from "./core-replay";
import { affinityLaneFromRequest, assignNativeLogConversationId, normalizeLogConversationId, sessionIdHeaderFromRequest } from "../request-log-conversation";
import { redactSecretString } from "../../lib/redact";
import { captureAccountAutoPauseAttempt } from "../../oauth/account-auto-pause";
import { reselectQueuedMistralKey, selectProactiveApiKeyTransport, transientRetryPolicyFor } from "../../providers/key-failover";
import { distributedKeyPhysicalFetch, hasConflictingApiKeyHeaders } from "../../providers/api-key-response-ownership";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { providerConsumesCallerAuthorization } from "../../providers/caller-authorization";
import { releaseCodexAuthContextProbeLease, stripCodexRuntimeProviderFields } from "../../codex/auth-context";
import {
  beginRequestAttempt,
  sealRequestAttemptIdentity,
  recordAttemptCredentialSource,
  recordAdapterReasoning,
  recordAdapterTier,
  recordAdapterTierMetadata,
  recordAttemptRequestedEffort,
  noteProviderAttemptSend,
  recordKeyAttemptUsage,
  rebindCacheDiagnosticBody,
  type RequestLogContext,
} from "../request-log";
import { recordKeyAttemptFailure } from "../request-log-key-failure";
import { sealCredentialRefusal } from "../credential-recovery-attempt";
import { sealedCredentialRefusals } from "../request-log-attempt-recovery";
import { recordObservedServedModel, type AttemptRecoveryKind } from "../../usage/log";
import { bindAttemptDeliveryRecorder } from "../../usage/attempt-delivery";
import { observeResponseSendReadings } from "../../lib/response-send-readings";
import { observeResponseServedModel } from "../../lib/response-served-model";
import { resolvePassiveRouteSubjectId } from "../passive-route-linker";
import { anthropicPoolCooldownResponse, clientCancelledResponse } from "./core-errors";
import { attachInheritedConfigurationUpdateReasoning } from "./configuration-update-effort";
import { acquireAccountLease, KIRO_ACCOUNT_WAIT_MS } from "../../oauth/kiro-account-load";

type CopilotInferenceReceipt = {
  attempt: NonNullable<RequestLogContext["activeAttempt"]>;
  ordinal: number;
  sendCount: number;
};
const copilotInferenceReceipts = new WeakMap<Response, CopilotInferenceReceipt>();
registerProviderResponseProvenance(copilotInferenceReceipts);

/** Return a renewed Chat wire to the native owner before sending inference. */
export class CopilotAutoAdapterHandoff extends Error {
  constructor(readonly adapter: ProviderAdapter) {
    super("Copilot Auto dispatch requires the Chat adapter");
  }
}

type ImageDispatchPin = { current(): boolean; matches(target: string, headers: Headers): boolean };
const imageRefusals = new WeakMap<Response, AnthropicImageRecoveryPin | null>();
registerProviderResponseProvenance(imageRefusals);

/** Owns live credential selection and adapter bindings for one request. */
export async function prepareResponsesTransport(
  requestContext: Pick<ResponsesRequestContext, "config" | "logCtx" | "options" | "req">,
  admissionState: ResponsesAdmissionState,
  requestState: Pick<
    PreparedResponsesRequest,
    | "route"
    | "parsed"
    | "inboundWire"
    | "selectedForwardHeaders"
    | "substituteMainCredential"
    | "translatorBudget"
    | "completedToolBlocks"
    | "inboundSelector"
    | "admissionScope"
  >,
) {
  const { config, logCtx, options, req } = requestContext;
  const { route, parsed, inboundWire, translatorBudget } = requestState;
  const deferPhysicalAttribution = route.providerName === "github-copilot" && route.provider.authMode !== "forward";
  let copilotCandidate: { model: string; adapter: string; accountLogLabel?: string } | undefined;
  bindResponsesSpendTarget(logCtx);
  const genericAffinityMode = genericSessionAffinityEnabled(config, route.providerName);
  const anthropicInstance = route.provider.authMode === "oauth"
    ? configuredAnthropicInstance(config, route.providerName) : undefined;
  // Refuse custom/orphan B OAuth before any generic resolver can observe its auth row.
  if (route.providerName === "anthropic2" && route.provider.authMode === "oauth" && !anthropicInstance) {
    return markProxyError(formatErrorResponse(401, "authentication_error", "Anthropic Pool 2 requires an enabled builtin OAuth provider"));
  }
  const anthropicRouting = anthropicInstance ? anthropicRoutingFor(anthropicInstance) : undefined;
  const anthropicQuota = anthropicInstance ? anthropicModelQuotaFor(anthropicInstance) : undefined;
  const anthropicRatePolicy = anthropicInstance ? anthropicRatePolicyFor(anthropicInstance) : undefined;
  const authorizedAnthropicTarget = anthropicInstance === "anthropic2"
    ? resolveAnthropicMessagesUrl(route.provider) : undefined;
  const anthropicAdmissionIsCurrent = (): boolean => {
    if (!anthropicInstance) return true;
    if (configuredAnthropicInstance(config, route.providerName) !== anthropicInstance || route.provider.authMode !== "oauth") return false;
    if (anthropicInstance !== "anthropic2") return true;
    try {
      return resolveAnthropicMessagesUrl(config.providers[anthropicInstance]!) === authorizedAnthropicTarget
        && resolveAnthropicMessagesUrl(route.provider) === authorizedAnthropicTarget;
    } catch { return false; }
  };
  if (!anthropicAdmissionIsCurrent()) {
    return markProxyError(formatErrorResponse(401, "authentication_error", "Anthropic Pool 2 provider target changed; retry the request"));
  }
  const requireAnthropicAdmission = (): void => {
    if (!anthropicAdmissionIsCurrent()) throw new OAuthLoginRequiredError(anthropicInstance!);
  };
  const currentAnthropicRouteDecision = (): AnthropicRouteDecision | null => {
    requireAnthropicAdmission();
    if (!anthropicInstance || !anthropicRouting?.isAnthropicAccountPoolEnabled(config)) return null;
    const result = resolveAnthropicModelRouteForInstance(anthropicInstance, config, route.modelId);
    if (result.error) throw new Error("Invalid Anthropic model route configuration");
    return result.decision;
  };
  const rawKiroCap = route.providerName === "kiro" && route.provider.authMode === "oauth"
    ? config.providers.kiro?.oauthAccountFailover?.maxConcurrentPerAccount : undefined;
  const kiroCap = typeof rawKiroCap === "number" && Number.isInteger(rawKiroCap)
    && rawKiroCap >= 1 && rawKiroCap <= 100 ? rawKiroCap : undefined;
  const kiroLoadEnabled = route.providerName === "kiro" && route.provider.authMode === "oauth"
    && (kiroCap !== undefined || (config.pool?.kernel !== false
      && config.providers.kiro?.oauthAccountFailover?.strategy === "least-loaded"
      && isProactivePreferenceEnabled(config, "kiro", Date.now())));
  const capacityResponse = () => markProxyError(new Response(JSON.stringify({ error: {
    type: "server_error", code: "account_capacity", message: "Kiro account capacity is temporarily full; retry shortly.",
  } }), { status: 503, headers: { "content-type": "application/json", "retry-after": "1" } }));


  // OAuth providers: swap in a fresh access token (auto-refreshed) as the Bearer key, so the
  // existing openai-chat / anthropic adapters authenticate with no change.
  const isOAuth401ReplayProvider = route.providerName !== "opendesign" && route.provider.authMode === "oauth" && (
    route.providerName === "xai"
    || route.providerName === "grok-legacy-oauth"
    || route.providerName === "github-copilot"
    || route.providerName === "kiro"
    || route.providerName === "google-antigravity"
    || route.providerName === "cursor"
    || route.providerName === "orcarouter-oauth"
    // runTurn transport: the replay runs on the first-event preflight in run-turn-execution.
    || route.providerName === "devin"
    || route.providerName === "workbuddy-ai"
    || route.providerName === "dsh-account"
  );
  let sentOAuthSnapshot: OAuthAccessSnapshot | undefined;
  // One inference-401 replay belongs to this request, even when Auto changes exchange wire.
  let oauth401ReplayAttempted = false;
  let replayOAuthCredentialSnapshot: Pick<OAuthAccessSnapshot, "accountId" | "generation"> | undefined;
  let anthropicPoolAccountId: string | null = null;
  let anthropicPoolFailovers = 0;
  let anthropicRouteDecision: AnthropicRouteDecision | null = null;
  // Generic OAuth rotation (#2568) for providers with no pool of their own. Bound to the account
  // the request actually used, so a concurrent rotation cannot cool an innocent replacement.
  let genericFailoverAccountId: string | null = null;
  let genericFailovers = 0;
  let oauthSelection = route.provider.authMode === "oauth" && route.providerName !== "opendesign"
    ? captureOAuthAccountSelection(route.providerName) : null;
  const anthropicManualSelectionGeneration = anthropicRouting?.captureAnthropicManualSelectionGeneration();
  let servingOAuthSnapshot: OAuthAccessSnapshot | undefined;
  let hostedAdvisorSpendGuard: ((request: OcxParsedRequest, provider: OcxProviderConfig, finalRefusal?: HostedAdvisorSpendRefusal) => void) | undefined;
  let hostedAdvisorCredentialWithheld = false;
  if (deferPhysicalAttribution) bindResponsesSpendTarget(logCtx, () => ({
    poolId: logCtx.spendPoolId ?? route.providerName,
    identityId: copilotCandidate ? copilotCandidate.accountLogLabel : logCtx.accountLogLabel,
  }));
  // Hosted-Advisor identity follows admitted credentials without changing main-model accounting.
  // Anthropic's log uses a provider tag; its snapshot keeps same-ID instances distinct here.
  bindResponsesHostedAdvisorSpendTarget(logCtx, (provider = route.provider) => {
    const apiKey = provider.adapter === "anthropic" ? anthropicApiKeyForRequest(provider) : undefined;
    return {
      poolId: logCtx.spendPoolId ?? route.providerName,
      identityId: apiKey !== undefined
        ? apiKeyAccountLogLabel(route.providerName, provider._apiKeyAttempt?.reference ? provider._apiKeyAttempt : { reference: apiKey })
        : anthropicInstance && servingOAuthSnapshot ? oauthAccountLogLabel(servingOAuthSnapshot.accountId, servingOAuthSnapshot.provider)
        : logCtx.accountLogLabel,
    };
  });
  // These owners also serve early passthrough and sidecar sends. A dispatch-time
  // rebuild must update every later builder, without entering a later block's TDZ.
  let adapter: ProviderAdapter;
  let activeAdapter: ProviderAdapter;
  let runTurnAdapter: ProviderAdapter;
  let sameTargetRequest: AdapterRequest | undefined;
  let sameTargetParsed: OcxParsedRequest | undefined;
  let sameTargetToken = 0;
  let transportToken = 0;
  let imageTierBias = 0;
  const invalidateSameTargetRequest = (): void => { transportToken += 1; };
  type DispatchBinding =
    | { kind: "oauth"; selection: NonNullable<typeof oauthSelection>; snapshot: OAuthAccessSnapshot }
    | { kind: "api-key"; provider: OcxProviderConfig };
  const requestBindings = new WeakMap<AdapterRequest, DispatchBinding>();
  const capturedImagePins = new WeakSet<AnthropicImageRecoveryPin>();
  const imageHistoryPins = new WeakMap<AnthropicImageRecoveryPin["owner"], (request: AdapterRequest) => ImageDispatchPin>();
  const hostedAdvisorDispatches = new WeakMap<AdapterRequest, {
    credential: NonNullable<ReturnType<typeof hostedAdvisorCredentials.get>>;
    rebuild: (refusal: HostedAdvisorSpendRefusal, signal: AbortSignal) => Promise<AdapterRequest>;
  }>();
  const adapterBindings = new WeakMap<ProviderAdapter, DispatchBinding>();
  const rawRunTurns = new WeakMap<ProviderAdapter, NonNullable<ProviderAdapter["runTurn"]>>();
  /** Choose a pooled account and take its rotation turn in one synchronous step. */
  const placeOnAnthropicAccount = (): AnthropicAccountSelection => anthropicRouting!.takeAnthropicRotationTurn(
    anthropicRouting!.resolveAnthropicAccountForSession(anthropicSessionKey, config, Date.now(), anthropicRouteDecision, route.modelId),
    { config, sessionKey: anthropicSessionKey, routeDecision: anthropicRouteDecision, model: route.modelId });
  const commitResolvedOAuthSelection = async (
    candidate: OAuthAccessSnapshot,
    proactive = false,
    anthropicReason?: AnthropicAccountSelectionReason,
    preserveSessionAffinity = false,
  ): Promise<OAuthAccessSnapshot | null> => {
    const maxSelectionAttempts = 3;
    for (let attempt = 0; attempt < maxSelectionAttempts; attempt++) {
      requireAnthropicAdmission();
      if (candidate.provider !== route.providerName) return null;
      if (genericAffinityMode && route.provider.googleMode === "cloud-code-assist" && !candidate.projectId)
        throw new OAuthLoginRequiredError(route.providerName);
      if (anthropicInstance) anthropicRouteDecision = currentAnthropicRouteDecision();
      if (!oauthSelection) return null;
      const proactiveEnabled = anthropicInstance !== undefined
        ? anthropicRouting!.isAnthropicAccountPoolEnabled(config)
        : (config.providers[route.providerName]?.oauthAccountFailover?.enabled
          ?? config.oauthAccountFailover?.enabled) === true;
      if (proactive && candidate.accountId !== oauthSelection.accountId && !proactiveEnabled) {
        oauthSelection = captureOAuthAccountSelection(route.providerName);
        if (!oauthSelection) return null;
        candidate = anthropicInstance !== undefined
          ? await anthropicRouting!.getAnthropicPoolAccessSnapshot(oauthSelection.accountId)
          : await getValidAccessSnapshotForAccount(route.providerName, oauthSelection.accountId, { requireUsableAccount: true });
      }
      requireAnthropicAdmission();
      if (candidate.provider !== route.providerName) return null;
      if (anthropicInstance) anthropicRouteDecision = currentAnthropicRouteDecision();
      if (anthropicRouteDecision && !routeCandidates(anthropicRouting!.getEligibleAnthropicAccounts(Date.now(), route.modelId), anthropicRouteDecision).includes(candidate.accountId)) return null;
      // #7500: no admission, initial or a recovery/failover rebind, may land on an Antigravity
      // account whose own roster omits the model. Callers abandon the send on null.
      if (antigravityModelRefusal(config, route.providerName, candidate.accountId, route.modelId)) return null;
      if (anthropicRouting && anthropicManualSelectionGeneration !== anthropicRouting.captureAnthropicManualSelectionGeneration()) return null;
      const committed = genericAffinityMode
        ? admitGenericSessionAccount(config, route.providerName, oauthSelection, candidate, route.modelId, genericAffinityMode)
        : await commitOAuthAccountSelection(route.providerName, candidate.accountId, {
        expectedSelection: oauthSelection,
        // Another conversation's placement does not outdate this one. A replacement after a refusal has
        // no reason: when it is outrun, choose again, so that one conversation's requests stay together.
        allowAutomaticMoves: anthropicReason !== undefined && anthropicInstance !== undefined && anthropicRouting!.isAnthropicAccountPoolEnabled(config)
          && anthropicRouting!.getEligibleAnthropicAccounts(Date.now(), route.modelId).includes(candidate.accountId),
        expectedCredentialGeneration: candidate.generation,
        requireUsableAccount: true,
      });
      requireAnthropicAdmission();
      // Reset-only publication does not change the OAuth revision, but must fence old bindings.
      if (anthropicRouting && anthropicManualSelectionGeneration !== anthropicRouting.captureAnthropicManualSelectionGeneration()) return null;
      if (committed) {
        if (anthropicInstance) anthropicRouteDecision = currentAnthropicRouteDecision();
        if (anthropicInstance !== undefined && !anthropicRouting!.commitAnthropicSelectionRouting(
          candidate.accountId, oauthSelection, committed,
          { config, sessionKey: anthropicSessionKey, reason: anthropicReason, expectedCredentialGeneration: candidate.generation, routeDecision: anthropicRouteDecision, model: route.modelId, rotationTurnTaken: anthropicReason !== undefined, preserveSessionAffinity },
        )) return null;
        oauthSelection = committed;
        servingOAuthSnapshot = candidate;
        bindGenericSessionAccount(config, route.providerName, genericSessionKey, candidate.accountId, route.modelId);
        if (anthropicInstance) replayOAuthCredentialSnapshot = { accountId: candidate.accountId, generation: candidate.generation };
        forgetGenericFailoverRoster(route.providerName);
        return candidate;
      }
      // A newer manual choice wins over this request's old proposal, including A→B→A.
      // Resolve that choice, not the rejected candidate, before trying admission again.
      const previousSelection = oauthSelection;
      oauthSelection = captureOAuthAccountSelection(route.providerName);
      if (!oauthSelection) return null;
      const selectionChanged = oauthSelection.accountId !== previousSelection.accountId
        || oauthSelection.revision !== previousSelection.revision;
      // A revision also changes on per-account policy edits. Re-evaluate the selector
      // after credential waits even without a model route, rather than reusing stale active.
      const revisedAnthropic = anthropicInstance !== undefined
        ? placeOnAnthropicAccount() : null;
      const revisedAnthropicId = revisedAnthropic?.accountId;
      if (anthropicInstance !== undefined && !revisedAnthropicId) return null;
      if (revisedAnthropic) anthropicReason = revisedAnthropic.reason;
      const genericAccountId = genericAffinityMode && !selectionChanged
        ? (genericSessionAccountEligible(config, route.providerName, candidate.accountId, route.modelId, Date.now(), true)
          ? candidate.accountId : (preferredGenericSessionAccount(config, route.providerName, genericSessionKey, route.modelId)
            ?? oauthSelection.accountId))
        : oauthSelection.accountId;
      if (!genericAccountId && !anthropicInstance) return null;
      candidate = anthropicInstance !== undefined
        ? await anthropicRouting!.getAnthropicPoolAccessSnapshot(revisedAnthropicId ?? oauthSelection.accountId)
        : await getValidAccessSnapshotForAccount(route.providerName, genericAccountId!, { requireUsableAccount: true });
      if (route.provider.googleMode === "cloud-code-assist" && !candidate.projectId) return null;
    }
    return null;
  };
  const refreshResolvedOAuthSelection = async (sent: OAuthAccessSnapshot): Promise<OAuthAccessSnapshot> => {
    const current = captureOAuthAccountSelection(route.providerName);
    // Keyed on the account, not the selection revision: a selection that moved away and back
    // (A -> B -> A) before the 401 landed still serves the rejected credential, and skipping
    // the refresh would replay it and spend the one recovery attempt.
    const candidate = (current?.accountId === sent.accountId
      || (genericAffinityMode && current?.revision === oauthSelection?.revision
        && current?.accountId === oauthSelection?.accountId && servingOAuthSnapshot?.accountId === sent.accountId))
      ? await forceRefreshOAuthAccessSnapshot(sent) : sent;
    const admitted = await commitResolvedOAuthSelection(candidate);
    if (!admitted) throw new Error("OAuth selection changed during credential recovery");
    if (kiroLoadEnabled && options.accountLoad?.lease?.accountId !== admitted.accountId) {
      const signal = options.abortSignal ?? req.signal;
      const replayLease = await acquireAccountLease("kiro", admitted.accountId, {
        maxConcurrentPerAccount: kiroCap, signal,
      });
      if (!replayLease || !options.accountLoad || options.accountLoad.cancelled || signal.aborted) {
        replayLease?.release();
        throw new Error("Kiro replay account capacity is full");
      }
      options.accountLoad.lease?.release();
      options.accountLoad.lease = replayLease;
    }
    if (route.providerName !== "github-copilot") {
      genericFailoverAccountId = admitted.accountId;
      stampOAuthAccountLabel(logCtx, route.providerName, route.provider, admitted.accountId);
    }
    return admitted;
  };
  /**
   * Config generation captured where the serving credential is RESOLVED, not where the
   * quota is written. A streaming turn is a long await, so a generation captured at write
   * time cannot see a config or account change that happened earlier in the same turn —
   * the case the fence exists for. Stays 0 for every provider without a passive quota.
   */
  let passiveQuotaWriterGeneration = 0;
  const copilotRequestedModel = route.modelId;
  /** Project only bounded Copilot refusal metadata; upstream bodies and session tokens never reach the client. */
  const copilotRefusalResponse = (error: unknown): Response | undefined => {
    if (error instanceof ModelDeniedError) return modelDeniedResponse(projectModelDeniedLog(error, logCtx));
    if (error instanceof AdmissionModelDeniedError) return admissionModelDeniedResponse(projectAdmissionModelDeniedLog(error, logCtx));
    if (error instanceof PolicyCandidateUnavailableError) {
      if (options.comboAttempt || options.policyRequestScope?.eligibility) return policyCandidateRefusalResponse(error);
      return refuseMandatoryToolChoice(logCtx, options, error instanceof MandatoryToolChoiceUnavailableError ? error.claudeModel : undefined);
    }
    if (!(error instanceof CopilotAutoHttpError) || ![401, 403, 429].includes(error.status)) return;
    const response = markProxyError(formatErrorResponse(error.status, error.status === 429 ? "rate_limit_error" : "authentication_error",
      error.message), "copilot");
    const advice = formatClientRetryAfter(error.retryAfter);
    if (advice !== undefined) response.headers.set("retry-after", advice);
    return response;
  };
  let copilotSessionExpiresAt = Infinity;
  let copilotNegotiationRefreshed = false;
  let copilotAutoAdapter: OcxProviderConfig["adapter"] | undefined;
  /** The operator-configured wire, captured before the first Auto negotiation can rewrite route.provider. */
  let copilotConfiguredWire: { adapter: OcxProviderConfig["adapter"]; responsesPath?: string;
    chatCompletionsPath?: string; apiVersion?: string } | undefined;
  /** Start every negotiation from the configured wire, so a previous credential's Auto adapter,
   *  endpoint and session headers never carry over to a credential that keeps the named model. */
  const copilotNegotiationBase = (provider: OcxProviderConfig): OcxProviderConfig => {
    if (!copilotConfiguredWire) return provider;
    const headers = new Headers(provider.headers);
    headers.delete("Copilot-Session-Token");
    if (copilotConfiguredWire.apiVersion === undefined) headers.delete("X-GitHub-Api-Version");
    else headers.set("X-GitHub-Api-Version", copilotConfiguredWire.apiVersion);
    const base: OcxProviderConfig = { ...provider, adapter: copilotConfiguredWire.adapter,
      headers: Object.fromEntries(headers) };
    if (copilotConfiguredWire.responsesPath === undefined) delete base.responsesPath;
    else base.responsesPath = copilotConfiguredWire.responsesPath;
    if (copilotConfiguredWire.chatCompletionsPath === undefined) delete base.chatCompletionsPath;
    else base.chatCompletionsPath = copilotConfiguredWire.chatCompletionsPath;
    return base;
  };
  /** Resolve the request's ephemeral wire selection and recover at most one OAuth negotiation 401. */
  const resolveCopilotSelection = async (requestParsed: OcxParsedRequest, insideDispatch = false, candidateProvider: OcxProviderConfig = route.provider): Promise<void> => {
    if (route.providerName !== "github-copilot" || candidateProvider.authMode === "forward") { route.provider = candidateProvider; return; }
    let provider = candidateProvider;
    copilotConfiguredWire ??= {
      adapter: provider.adapter,
      responsesPath: provider.responsesPath,
      chatCompletionsPath: provider.chatCompletionsPath,
      apiVersion: new Headers(provider.headers).get("X-GitHub-Api-Version") ?? undefined,
    };
    /** Fence control-plane sends to the captured credential; reuse an already-held dispatch concurrency lease. */
    const negotiate = () => {
      const binding: DispatchBinding | undefined = oauthSelection && servingOAuthSnapshot
        ? { kind: "oauth", selection: { ...oauthSelection }, snapshot: servingOAuthSnapshot }
        : { kind: "api-key", provider: { ...provider } };
      return resolveCopilotAuto(copilotNegotiationBase(provider), copilotRequestedModel, requestParsed,
        options.abortSignal ?? req.signal, /** Fence each negotiation send against the captured credential binding before touching the network. */
          () => selectionIsCurrent(binding), !insideDispatch);
    };
    let selected: Awaited<ReturnType<typeof resolveCopilotAuto>>;
    try { selected = await negotiate(); }
    catch (error) {
      if (!(error instanceof CopilotAutoHttpError) || error.status !== 401 || copilotNegotiationRefreshed
        || oauth401ReplayAttempted || provider.authMode !== "oauth" || !servingOAuthSnapshot) throw error;
      copilotNegotiationRefreshed = true;
      const refreshed = await refreshResolvedOAuthSelection(servingOAuthSnapshot);
      provider = resolveProviderTransport(route.providerName,
        { ...provider, apiKey: refreshed.accessToken }, parsed.options.promptCacheKey,
        resolveCopilotApiBaseUrl(refreshed.apiBaseUrl));
      selected = await negotiate();
    }
    assertRouteAllowedByScope(
      // The scope captured at admission: a key edited or removed while negotiation was in
      // flight must not widen this request. The refusal names the caller's own selector.
      requestState.admissionScope,
      requestState.inboundSelector,
      { providerName: route.providerName, modelId: selected.modelId },
    );
    assertModelNotDenied(config.deniedModels, clientFacingModelText(requestState.inboundSelector), { providerName: route.providerName, modelId: selected.modelId });
    const staticPolicy = captureRouteStaticPolicy(route.providerName, selected.modelId, selected.provider,
      route.staticPolicy.effectiveAlias, inboundWire);
    const autoAdapter = selected.auto ? selected.provider.adapter : undefined;
    const negotiatedWire = autoAdapter === undefined
      ? resolveWireProtocolOverride(route.providerName, selected.modelId, selected.provider, inboundWire, staticPolicy)
      : { ...selected.provider, adapter: autoAdapter };
    assertMandatoryToolChoice({ parsed: requestParsed, provider: negotiatedWire, modelId: selected.modelId, config, req, options, logCtx });
    // Credential admission may persist a refresh or newer manual selection. Publish request-local
    // routing and accepted attribution only after this candidate's wire and scope both pass.
    copilotSessionExpiresAt = selected.expiresAt ?? Infinity;
    route.provider = selected.provider;
    route.modelId = selected.modelId;
    route.staticPolicy = staticPolicy;
    copilotAutoAdapter = autoAdapter;
    for (const target of new Set([parsed, requestParsed])) {
      target.modelId = selected.modelId;
      applyReasoningDisplayPolicy(target, negotiatedWire, inboundWire);
      if (target._rawBody && typeof target._rawBody === "object")
        (target._rawBody as { model?: string }).model = selected.modelId;
      target.context = renameRoutedIdentityInContext(target.context, selected.modelId);
    }
    const identity: { accountLogLabel?: string } = {};
    stampApiKeyAccountLabel(identity, route.providerName, route.provider);
    stampOAuthAccountLabel(identity, route.providerName, route.provider, servingOAuthSnapshot?.accountId);
    copilotCandidate = { model: selected.modelId, adapter: negotiatedWire.adapter, ...identity };
    if (servingOAuthSnapshot) {
      // Recovery controllers snapshot admitted credentials before dispatch. Physical log
      // attribution remains deferred, but these legacy recovery bindings must be available.
      genericFailoverAccountId = servingOAuthSnapshot.accountId;
      sentOAuthSnapshot = servingOAuthSnapshot;
      replayOAuthCredentialSnapshot = { accountId: servingOAuthSnapshot.accountId, generation: servingOAuthSnapshot.generation };
    }
  };
  /**
   * Apply a rotated account's FULL credential snapshot to the live route (#2568d).
   *
   * One helper for all three rotation sites on purpose. Each site used to inline the same four
   * lines, and the divergence that produced was the bug: `apiKey` was swapped while the routing
   * metadata paired with it stayed behind.
   *
   * Returns the admitted snapshot, which can differ when a newer manual selection wins the
   * proposal race. Returns null when the snapshot cannot be used safely, and the caller must then
   * abandon the rotation rather than send a half-applied identity:
   *
   * - Copilot pins its bearer to an account-scoped regional origin, so transport is re-resolved
   *   with the new account's `apiBaseUrl` instead of inheriting the previous account's host. The
   *   snapshot value is RESOLVED first: `rotatedProvider` is a clone of the FAILED account's
   *   provider, so passing a bare `undefined` origin let the transport resolver fall through its
   *   own `?? validateCopilotApiBaseUrl(provider.baseUrl)` step to the previous account's host —
   *   pairing B's bearer with A's accepted origin. Login and refresh always persist a resolved
   *   origin, so this fallback protects malformed or manually seeded credentials.
   * - A Cloud Code Assist provider needs an account-matched project. Antigravity's refresh path
   *   tolerates project discovery failing, so a stored account can legitimately have no project;
   *   sending that account's bearer with the FAILED account's project is worse than not rotating.
   */
  const applyFailoverSnapshot = async (
    snapshot: OAuthAccessSnapshot,
    retryParsed: OcxParsedRequest = parsed,
    insideDispatch = false,
  ): Promise<OAuthAccessSnapshot | null> => {
    requireAnthropicAdmission();
    if (snapshot.provider !== route.providerName) return null;
    if (route.provider.googleMode === "cloud-code-assist" && !snapshot.projectId) return null;
    if (route.providerName === "github-copilot" && !snapshot.apiBaseUrl) return null;
    const signal = options.abortSignal ?? req.signal;
    let speculative = kiroLoadEnabled && options.accountLoad?.lease?.accountId !== snapshot.accountId
      ? await acquireAccountLease("kiro", snapshot.accountId, { maxConcurrentPerAccount: kiroCap, signal }) : null;
    if (speculative && (options.accountLoad?.cancelled || signal.aborted)) { speculative.release(); return null; }
    if (kiroLoadEnabled && options.accountLoad?.lease?.accountId !== snapshot.accountId && !speculative) return null;
    let committed: OAuthAccessSnapshot | null;
    try { committed = await commitResolvedOAuthSelection(snapshot); }
    catch (error) { speculative?.release(); throw error; }
    if (!committed) { speculative?.release(); return null; }
    if (speculative && (options.accountLoad?.cancelled || signal.aborted)) { speculative.release(); return null; }
    if (kiroLoadEnabled && committed.accountId !== (speculative?.accountId ?? options.accountLoad?.lease?.accountId)) {
      speculative?.release();
      speculative = await acquireAccountLease("kiro", committed.accountId, { maxConcurrentPerAccount: kiroCap, signal });
      if (speculative && (options.accountLoad?.cancelled || signal.aborted)) { speculative.release(); return null; }
      if (!speculative) return null;
    }
    if (speculative && options.accountLoad) {
      options.accountLoad.lease?.release();
      options.accountLoad.lease = speculative;
    }
    snapshot = committed;
    let rotatedProvider: OcxProviderConfig = { ...route.provider, apiKey: snapshot.accessToken };
    if (route.providerName === "github-copilot") {
      rotatedProvider = resolveProviderTransport(
        route.providerName,
        rotatedProvider,
        parsed.options.promptCacheKey,
        resolveCopilotApiBaseUrl(snapshot.apiBaseUrl),
      ) as OcxProviderConfig;
    }
    if (snapshot.projectId) rotatedProvider = { ...rotatedProvider, project: snapshot.projectId };
    await resolveCopilotSelection(retryParsed, insideDispatch, rotatedProvider);
    // Negotiation itself may have recovered a 401 with a newer committed credential.
    if (route.providerName === "github-copilot" && servingOAuthSnapshot) snapshot = servingOAuthSnapshot;
    if (route.providerName === "kiro") {
      const kiroContext = { ...(snapshot.kiro ?? {}) };
      // Terminal-guard continuations are rebuilt from a shallow clone. Updating only the
      // outer request pairs the new bearer with the failed account's region/profile on
      // the retry. Keep both owners synchronized; for ordinary paths they are identical.
      parsed._kiroAuthContext = kiroContext;
      if (retryParsed !== parsed) retryParsed._kiroAuthContext = { ...kiroContext };
    }
    if (route.providerName === "workbuddy-ai") {
      parsed._workbuddyAuthContext = snapshot.workbuddy;
      if (retryParsed !== parsed) retryParsed._workbuddyAuthContext = snapshot.workbuddy;
    }
    if (route.providerName === "zed") {
      // Zed signs with its own user id; `snapshot.accountId` is the local slot hash.
      const zedContext = { userId: snapshot.providerUserId ?? "" };
      parsed._zedAuthContext = zedContext;
      if (retryParsed !== parsed) retryParsed._zedAuthContext = { ...zedContext };
    }
    // Re-stamp: a request that rotated accounts must be attributed to the account that actually
    // served it. All three rotation sites funnel through here, so this is the only re-stamp
    // needed -- and putting it anywhere else would let one of the three drift.
    if (!deferPhysicalAttribution) stampOAuthAccountLabel(logCtx, route.providerName, route.provider, snapshot.accountId);
    if (anthropicInstance !== undefined) {
      anthropicPoolAccountId = snapshot.accountId;
      logCtx.provider = formatAnthropicProviderForLog(anthropicInstance!, snapshot.accountId, config);
    } else if (!deferPhysicalAttribution) {
      genericFailoverAccountId = snapshot.accountId;
    }
    if (!deferPhysicalAttribution) sentOAuthSnapshot = snapshot;
    replayOAuthCredentialSnapshot = { accountId: snapshot.accountId, generation: snapshot.generation };
    return snapshot;
  };
  // Key and Copilot sends may be rebuilt or refused while queued. Keep metadata pending
  // until the guarded dispatch binds it to the selection that reaches the upstream.
  const attemptSendDeferred = (): boolean => usesApiKeyAccount(route.provider)
    || (route.providerName === "github-copilot" && route.provider.authMode !== "forward");
  let pendingKeySend: { estimate: number | undefined; recovery?: AttemptRecoveryKind } | undefined;
  const noteRoutedAttemptSend = (estimate: number | undefined, recovery?: AttemptRecoveryKind): void => {
    if (attemptSendDeferred()) pendingKeySend = { estimate, recovery };
    else noteProviderAttemptSend(logCtx, route.providerName, route.provider, estimate, recovery);
  };
  const commitRoutedAttemptSend = (estimate: number | undefined, recovery?: AttemptRecoveryKind, resolved = copilotCandidate): void => {
    if (copilotCandidate) {
      logCtx.model = copilotCandidate.model;
      logCtx.providerAdapter = copilotCandidate.adapter;
      if (copilotCandidate.accountLogLabel) logCtx.accountLogLabel = copilotCandidate.accountLogLabel;
      else delete logCtx.accountLogLabel;
      if (servingOAuthSnapshot) {
        genericFailoverAccountId = servingOAuthSnapshot.accountId;
        sentOAuthSnapshot = servingOAuthSnapshot;
      }
    }
    noteProviderAttemptSend(logCtx, route.providerName, route.provider, estimate, recovery, resolved);
  };
  const commitKeyAttemptSend = (): void => {
    if (!attemptSendDeferred()) return;
    const pending = pendingKeySend;
    pendingKeySend = undefined;
    commitRoutedAttemptSend(pending?.estimate ?? logCtx.usageLogInputTokens, pending?.recovery);
  };
  const bindPassiveSubject = (adapter: string, model: string): void => {
    const attempt = logCtx.activeAttempt;
    if (!attempt || sealedCredentialRefusals.has(attempt)) return;
    const subject = resolvePassiveRouteSubjectId(config, route.providerName, model, route.provider, inboundWire, adapter);
    if (subject) attempt.labRouteSubjectId = subject;
    else delete attempt.labRouteSubjectId;
  };
  const commitRunTurnAttemptSend = (requestParsed: OcxParsedRequest, recovery?: AttemptRecoveryKind): void => {
    const selected = runTurnAdapter;
    pendingKeySend = undefined;
    commitRoutedAttemptSend(logCtx.usageLogInputTokens, recovery, { model: route.modelId, adapter: selected.name });
    logCtx.providerAdapter = selected.name;
    bindPassiveSubject(selected.name, route.modelId);
    recordAttemptRequestedEffort(logCtx);
    recordAdapterTierMetadata(logCtx, selected.tierLogForRunTurn?.(requestParsed));
  };
  const commitAdapterAttemptSend = (request: AdapterRequest, adapter: string, recovery?: AttemptRecoveryKind): void => {
    const estimate = request.usageLog?.inputTokens;
    pendingKeySend = undefined;
    const identity = copilotCandidate ?? { model: route.modelId, adapter };
    commitRoutedAttemptSend(estimate, recovery, identity);
    logCtx.providerAdapter = identity.adapter;
    logCtx.usageLogInputTokens = estimate;
    attachInheritedConfigurationUpdateReasoning(logCtx, request);
    recordAdapterReasoning(logCtx, request);
    recordAdapterTier(logCtx, request);
  };
  const createCredentialReplayAttempt = (status: number, recovery: AttemptRecoveryKind) => {
    sealCredentialRefusal(logCtx, status, recovery);
    let dispatched = false;
    return (request: AdapterRequest, adapter: string, transportRecovery?: AttemptRecoveryKind): void => {
      const estimate = request.usageLog?.inputTokens;
      const identity = copilotCandidate ?? { model: route.modelId, adapter };
      if (!dispatched) pendingKeySend = undefined;
      commitRoutedAttemptSend(estimate, dispatched ? transportRecovery : recovery, identity);
      if (dispatched) return;
      logCtx.providerAdapter = identity.adapter;
      logCtx.usageLogInputTokens = estimate;
      bindPassiveSubject(identity.adapter, identity.model);
      attachInheritedConfigurationUpdateReasoning(logCtx, request);
      recordAdapterReasoning(logCtx, request);
      recordAdapterTier(logCtx, request);
      dispatched = true;
    };
  };
  let credentialReplayHandoff: ReturnType<typeof createCredentialReplayAttempt> | undefined;
  const isCurrentInferenceResponse = (response: Response): boolean => {
    if (route.providerName !== "github-copilot" || route.provider.authMode === "forward") return true;
    const receipt = copilotInferenceReceipts.get(response);
    const attempt = logCtx.activeAttempt;
    return receipt !== undefined && receipt.attempt === attempt
      && receipt.ordinal === attempt.ordinal && receipt.sendCount === attempt.sendCount;
  };
  let guardedOAuthAttemptOrdinal: number | undefined;
  const trackGuardedOAuthAttemptUsage = (): void => {
    if (route.provider.authMode === "oauth") guardedOAuthAttemptOrdinal = logCtx.activeAttempt?.ordinal;
  };
  // Attempt ordinals that dispatched a parsed leg with no usage: their parser-built charges
  // are incomplete however many other legs reported one (#8452). Keyed by ordinal, never by the
  // attempt object: a rotation reuses the live object for the next attempt.
  const attemptsMissingUsage = new Set<number>();
  const markMissingUsage = (attempt: typeof logCtx.activeAttempt): void => {
    if (attempt?.usage && attemptsMissingUsage.has(attempt.ordinal)) attempt.usage = withIncompleteCharges(attempt.usage);
  };
  const noteAttemptMissingCharge = (): void => {
    if (logCtx.activeAttempt) noteMissingAttemptCharge(logCtx.activeAttempt);
    if (logCtx.usage?.providerCost !== undefined) logCtx.usage = withoutProviderCost(logCtx.usage);
  };
  const bindKeyUsageFromBridge = (usage: OcxUsage | undefined, sidecarUsage = false): void => {
    logCtx.usageFromBridge = true;
    if (logCtx.activeAttempt && sealedCredentialRefusals.has(logCtx.activeAttempt)) return;
    if (usesApiKeyAccount(route.provider)) {
      if (!logCtx.activeAttempt?.usage && usage) recordKeyAttemptUsage(logCtx, usage);
      markMissingUsage(logCtx.activeAttempt);
      const parsedUsage = logCtx.activeAttempt?.usage;
      // The sidecar sees adapter-owned header retries that never reach the parser.
      const metered = sidecarUsage && usage && usage.providerCost === undefined
        ? withoutProviderCost(parsedUsage)
        : parsedUsage;
      logCtx.usage = completeParsedAttemptCharge(logCtx.activeAttempt, metered);
      if (logCtx.activeAttempt) logCtx.activeAttempt.usage = logCtx.usage;
    } else if (guardedOAuthAttemptOrdinal !== undefined && logCtx.activeAttempt?.ordinal !== guardedOAuthAttemptOrdinal) {
      // The bridge can sum across accounts. The parser already bound each response before rotation.
      markMissingUsage(logCtx.activeAttempt);
      logCtx.usage = completeParsedAttemptCharge(logCtx.activeAttempt, logCtx.activeAttempt?.usage);
    } else if (usage) {
      logCtx.usage = completeParsedAttemptCharge(logCtx.activeAttempt, usage);
      if (logCtx.activeAttempt) logCtx.activeAttempt.usage = logCtx.usage;
    }
    options.onBridgeUsageBound?.();
  };
  const selectionIsCurrent = (binding: DispatchBinding | undefined): boolean => {
    if (!anthropicAdmissionIsCurrent()) return false;
    if (route.provider.authMode === "forward") return true;
    if (!binding) return false;
    if (binding.kind === "api-key") return providerApiKeySelectionIsCurrent(config, route.providerName, binding.provider);
    if (binding.snapshot.provider !== route.providerName) return false;
    if (anthropicInstance) {
      anthropicRouteDecision = currentAnthropicRouteDecision();
      if (anthropicRouteDecision && !routeCandidates(anthropicRouting!.getEligibleAnthropicAccounts(Date.now(), route.modelId), anthropicRouteDecision).includes(binding.snapshot.accountId)) return false;
    }
    const selected = captureOAuthAccountSelection(route.providerName);
    const row = getAccountCredentialWithStatus(route.providerName, binding.snapshot.accountId);
    // Another conversation may move the automatic active pointer without revoking this account.
    return (selected?.accountId === binding.selection.accountId && selected?.revision === binding.selection.revision
      || anthropicInstance !== undefined && !!selected && anthropicRouting!.isAnthropicAccountPoolEnabled(config)
        && sameAutomaticSelectionLine(route.providerName, binding.selection, selected))
      && !!row && !row.paused && !row.needsReauth && row.credential.expires > Date.now()
      && (anthropicInstance === undefined || !anthropicRouting!.getAnthropicAccountHealthSnapshot(binding.snapshot.accountId) && !anthropicRatePolicy!.anthropicRatePauseUntil(binding.snapshot.accountId) && !anthropicQuota!.anthropicFamilyRejected(binding.snapshot.accountId, route.modelId))
      && (!genericAffinityMode
        || genericSessionAccountEligible(config, route.providerName, binding.snapshot.accountId, route.modelId, Date.now(), true))
      && credentialGeneration(row.credential) === binding.snapshot.generation;
  };
  /** Bind the negotiated wire adapter and its built requests to the serving credential's authority. */
  const resolveSelectionAdapter = (provider: OcxProviderConfig, retention = config.cacheRetention): ProviderAdapter => {
    if (copilotAutoAdapter) provider = { ...provider, adapter: copilotAutoAdapter };
    const resolved = resolveAdapter(provider, retention, route.providerName);
    bindCodexDaybreakWire(resolved, provider, route.modelId, admissionState.authCtx, requestState.substituteMainCredential,
      !isCodexDaybreakAlias(route.modelId) && requestsNativeDaybreak(provider, parsed._rawBody));
    // Capture this physical adapter's destination. A retry/rebind gets a fresh decision, and
    // each build projects a copy so unselected fallbacks retain the original tool catalog.
    const discovery = options.anthropicToolLoadingSource;
    // Shared by both direct-route opt-ins: combo attempts and policy-owned requests keep the
    // original catalog.
    const directToolLoadingRoute = inboundWire === "anthropic"
      && !options.comboAttempt && !route.combo && route.routeKind !== "combo" && route.routeKind !== "policy"
      && !options.policyFallbackCandidate && !options.policyRequestScope?.eligibility;
    const wireModel = `${route.providerName}/${parsed._wireModelOverride ?? route.modelId}`;
    const appendOnly = discovery && directToolLoadingRoute && provider.adapter === "openai-responses"
      && toolLoadingModelMatches(config.claudeCode?.appendOnlyToolLoadingModels, wireModel);
    // The Chat wire has no additional_tools; its own opt-in keeps the catalog stable through a
    // dispatcher instead, projected and un-projected at this one physical adapter (#7452).
    const chatDispatch = discovery && directToolLoadingRoute && provider.adapter === "openai-chat"
      && toolLoadingModelMatches(config.claudeCode?.chatToolDispatchModels, wireModel);
    if (chatDispatch) applyChatToolDispatch(resolved, discovery);
    if (appendOnly) {
      const buildWithOriginalCatalog = resolved.buildRequest.bind(resolved);
      resolved.buildRequest = (requestParsed, incoming) => {
        // Gate the actual URL, including responsesPath and forward-mode construction.
        const destination = buildResponsesTransport(provider, incoming).url;
        if (isOpenCodeGoResponsesUrl(destination) || isXaiResponsesDestination({ baseUrl: destination })) {
          return buildWithOriginalCatalog(requestParsed, incoming);
        }
        const original = requestParsed._rawBody;
        const projected = isRec(original) ? appendLoadedToolDefinitions(original, discovery) : original;
        if (projected === original) return buildWithOriginalCatalog(requestParsed, incoming);
        rebindCacheDiagnosticBody(projected, logCtx.cacheDiagnosticDraft);
        return buildWithOriginalCatalog({ ...requestParsed, _rawBody: projected }, incoming);
      };
    }
    const buildWithHostedAdvisorPolicy = resolved.buildRequest.bind(resolved);
    resolved.buildRequest = (requestParsed, incoming) => {
      hostedAdvisorSpendGuard?.(requestParsed, provider);
      const built = buildWithHostedAdvisorPolicy(requestParsed, incoming);
      if (resolved.name !== "anthropic") return built;
      return Promise.resolve(built).then(request => {
        const credential = hostedAdvisorCredentials.get(request);
        if (credential) hostedAdvisorDispatches.set(request, {
          credential,
          rebuild: async (refusal, signal) => {
            if (!hostedAdvisorSpendGuard) throw refusal;
            hostedAdvisorSpendGuard(requestParsed, provider, refusal);
            hostedAdvisorCredentialWithheld = true;
            const rebuilt = await buildWithHostedAdvisorPolicy(requestParsed, { ...incoming, abortSignal: signal });
            if (hostedAdvisorCredentials.has(rebuilt)) throw refusal;
            return rebuilt;
          },
        });
        return request;
      });
    };
    // The model an adapter parser reads from the upstream body (Anthropic `message.model`) reaches the
    // log through the same validation as a Responses body: known ids only, never the client's echo.
    // Registered before the forward-mode return so a caller-forwarded credential is observed too.
    const bindServedModel = (response: object): void => { observeResponseServedModel(response, model => recordObservedServedModel(logCtx, model)); };
    if (resolved.parseStream) {
      const parseStreamServed = resolved.parseStream.bind(resolved);
      resolved.parseStream = (...args) => { bindServedModel(args[0]); return parseStreamServed(...args); };
    }
    if (resolved.parseResponse) {
      const parseResponseServed = resolved.parseResponse.bind(resolved);
      resolved.parseResponse = (...args) => { bindServedModel(args[0]); return parseResponseServed(...args); };
    }
    if (route.provider.authMode === "forward") return resolved;
    const binding: DispatchBinding | undefined = route.provider.authMode === "oauth"
      ? oauthSelection && servingOAuthSnapshot
        ? { kind: "oauth", selection: { ...oauthSelection }, snapshot: servingOAuthSnapshot }
        : undefined
      : { kind: "api-key", provider: { ...route.provider } };
    if (binding) adapterBindings.set(resolved, binding);
    // Observe terminals before search/image loops or continuation guards hide earlier rounds.
    // Each adapter parser is called once per physical response; bridge totals are client-only.
    const observedResponses = new WeakSet<object>();
    const parserOwnsUsage = (): boolean => usesApiKeyAccount(provider) || guardedOAuthAttemptOrdinal !== undefined;
    const countedReadings = new WeakSet<object>();
    const observeUsage = (event: AdapterEvent, response: object): void => {
      if (!("usage" in event) || !event.usage) return;
      const attempt = logCtx.activeAttempt;
      // Charge completeness compares readings with sends for every auth mode. Only a
      // parser-owned attempt accumulates its token usage here.
      if (!countedReadings.has(response)) {
        countedReadings.add(response);
        if (attempt && !sealedCredentialRefusals.has(attempt)) noteParsedAttemptUsage(attempt);
      }
      if (parserOwnsUsage() && !observedResponses.has(response)) {
        observedResponses.add(response);
        recordKeyAttemptUsage(logCtx, event.usage);
        markMissingUsage(attempt);
      }
    };
    // One parse is one physical response. Its usage settles the send that produced it (#8902),
    // and a response that reports none leaves its issuing attempt's credits incomplete (#8452).
    // A parser that dispatches its own retry reports each response's reading instead, because its
    // terminal sums the sends; those readings then settle the sends and the terminal settles none.
    const observeLeg = (response: object) => {
      const recordSpend = logCtx.spendTracker?.captureRoutedSendUsage?.();
      const ordinal = logCtx.activeAttempt?.ordinal;
      let reported = false;
      let readings = 0;
      const releaseReadings = observeResponseSendReadings(response, reading => {
        // An absent reading marks its send unmetered, so no aggregate can settle it either.
        recordSpend?.(reading ?? null, readings === 0 ? "issuing" : "newest");
        readings++;
      });
      const end = (): void => {
        releaseReadings();
        if (reported || ordinal === undefined || !parserOwnsUsage()) return;
        attemptsMissingUsage.add(ordinal);
        // A rotation seals the issuing attempt. The replacement keeps its own reading.
        const live = logCtx.activeAttempt;
        markMissingUsage(live?.ordinal === ordinal ? live
          : logCtx.attempts?.find(attempt => attempt !== live && attempt.ordinal === ordinal));
      };
      return {
        event(event: AdapterEvent): void {
          if (!reported && "usage" in event && event.usage) {
            reported = true;
            if (readings === 0) recordSpend?.(event.usage);
          }
          // Before the consumer binds the terminal's usage, which can precede this parse's close.
          if (event.type === "done" || event.type === "incomplete" || event.type === "error") end();
        },
        end,
      };
    };
    // Counted at the one seam every adapter parse passes, and counted for EVERY event rather
    // than only usage-bearing ones: the number this pairs with is the frame count the client
    // transport relayed, and a difference between the two is the loss signal (#3983). Reading
    // the current attempt through logCtx rather than capturing one keeps the count with the
    // attempt that is live when the event arrives, across a mid-request attempt rotation.
    const delivery = bindAttemptDeliveryRecorder(translatorBudget, () => {
      const attempt = logCtx.activeAttempt;
      return attempt && !sealedCredentialRefusals.has(attempt) ? attempt : undefined;
    });
    const observeEvent = (event: AdapterEvent, response: object): void => {
      delivery.noteAdapterEvent();
      observeUsage(event, response);
      observeProviderFailureEvent(logCtx, event);
    };
    const parseStream = resolved.parseStream.bind(resolved);
    resolved.parseStream = async function* (...args) {
      const leg = observeLeg(args[0]);
      // A guard stops reading at the terminal, which closes this generator early.
      try {
        for await (const event of parseStream(...args)) { observeEvent(event, args[0]); leg.event(event); yield event; }
      } finally { leg.end(); }
    };
    if (resolved.parseResponse) {
      const parseResponse = resolved.parseResponse.bind(resolved);
      resolved.parseResponse = async (...args) => {
        const leg = observeLeg(args[0]);
        const events = await parseResponse(...args);
        events.forEach(event => { observeEvent(event, args[0]); leg.event(event); });
        leg.end();
        return events;
      };
    }
    const build = resolved.buildRequest.bind(resolved);
    const fileProvider = route.provider;
    const fileProviderName = route.providerName;
    // Persistence consent is configuration: capture its generation with the provider snapshot.
    const fileConsentGeneration = captureConfigGeneration();
    resolved.buildRequest = async (requestParsed, incoming) => {
      const guardedIncoming = incoming ? { ...incoming, beforePhysicalSend: () => {
        incoming.beforePhysicalSend?.();
        if (!selectionIsCurrent(binding)) throw new Error("Credential selection changed before auxiliary send");
      } } : incoming;
      const request = await build(requestParsed, guardedIncoming);
      // Capture at adapter creation, never from mutable serving state after an await.
      if (binding) requestBindings.set(request, binding);
      const allowedImageFileModels = fileProvider.modelCapabilities
        ? Object.entries(fileProvider.modelCapabilities)
          .filter(([, cap]) => cap?.deepseekImageFiles === true)
          .map(([model]) => model)
        : [];
      if (allowedImageFileModels.includes(request.outboundModelId ?? requestParsed.modelId) && needsDeepSeekImageFiles(request)) {
        const consentModel = request.outboundModelId ?? requestParsed.modelId;
        try {
          // Ordinary uploads use provider pacing. A queued rebuild retains its enclosing
          // fetch lease; reacquiring that same concurrency slot would deadlock at a limit of one.
          const uploadFetch = providerFetch(fileProvider, options.codexWsRuntimeIdentity, {
            httpOnly: true, providerName: fileProviderName, modelId: requestParsed.modelId,
            beforeDispatch: () => {
              if (!selectionIsCurrent(binding)) throw new Error("Credential selection changed before image upload");
              // A queued upload must not outlive a revoked opt-in or a configuration reload.
              if (captureConfigGeneration() !== fileConsentGeneration
                || fileProvider.modelCapabilities?.[consentModel]?.deepseekImageFiles !== true) {
                throw new Error("DeepSeek image file consent changed before image upload");
              }
            },
          });
          const uploadSignal = incoming.abortSignal ?? options.abortSignal ?? req.signal;
          const pacedUpload: typeof fetch = incoming.dispatchPacingHeld
            ? (async (input, init) => {
              // The inference lease owns concurrency, but each physical upload still
              // consumes an interval slot, including after a credential rebuild.
              const slot = await waitForProviderRequestSlot(fileProviderName, fileProvider, requestParsed.modelId,
                init?.signal ?? uploadSignal, { concurrency: false });
              try { return await uploadFetch.unpacedFetch!(input, init); }
              finally { releaseProviderRequestSlot(slot); }
            }) as typeof fetch
            : uploadFetch;
          const body = await deepSeekImageFileBody(request, pacedUpload,
            uploadSignal, {
              allowedModels: allowedImageFileModels, budget: incoming.translatorBudget,
            });
          if (body !== undefined) {
            request.releaseBodyObservation?.();
            request.body = body;
            const headers = new Headers(request.headers);
            headers.delete("content-length");
            request.headers = Object.fromEntries(headers);
            request.releaseBodyObservation = incoming.translatorBudget.observeExternallyCapped(
              "passthrough_serialization", Buffer.byteLength(body, "utf8"),
            );
          }
        } catch (error) { request.releaseBodyObservation?.(); throw error; }
      }
      return request;
    };
    if (resolved.runTurn) {
      const runTurn = resolved.runTurn.bind(resolved);
      rawRunTurns.set(resolved, (requestParsed, incoming, emit) => {
        const response = {};
        return runTurn(requestParsed, incoming, event => { observeEvent(event, response); emit(event); });
      });
      resolved.runTurn = (requestParsed, incoming, emit) => runSelectedTurn(resolved, requestParsed, incoming, emit);
    }
    return resolved;
  };
  const triedKeyPoolKeys = new Set<string>();
  /** Rebuild a stale queued selection while retaining the caller's dispatch lease and renewing Auto metadata. */
  const refreshDispatchAdapter = async (requestParsed: OcxParsedRequest): Promise<ProviderAdapter> => {
    requireAnthropicAdmission();
    if (route.provider.authMode === "oauth") {
      // Pacing may outlive admission. Preserve local pause/cooldown reasons even when
      // a strict route rejects the old proposal before another bearer can be resolved.
      let candidate = servingOAuthSnapshot;
      if (anthropicInstance === undefined && candidate && getAccountSet(route.providerName)?.accounts.find(row => row.id === candidate!.accountId)?.paused) {
        oauthSelection = captureOAuthAccountSelection(route.providerName);
        candidate = oauthSelection ? await getValidAccessSnapshotForAccount(route.providerName, oauthSelection.accountId, { requireUsableAccount: true }) : undefined;
      }
      if (anthropicInstance !== undefined) {
        oauthSelection = captureOAuthAccountSelection(route.providerName);
        const accountId = await anthropicRouting!.resolveAnthropicDispatchAccountId(config, anthropicSessionKey, anthropicRouteDecision, route.modelId);
        candidate = await anthropicRouting!.getAnthropicPoolAccessSnapshot(accountId);
      }
      if (genericAffinityMode
        && (!candidate || !genericSessionAccountEligible(config, route.providerName, candidate.accountId, route.modelId, Date.now(), true))) {
        const accountId = preferredGenericSessionAccount(config, route.providerName, genericSessionKey, route.modelId)
          ?? captureOAuthAccountSelection(route.providerName)?.accountId;
        candidate = accountId ? await getValidAccessSnapshotForAccount(route.providerName, accountId, { requireUsableAccount: true }) : undefined;
      }
      if (!candidate || !await applyFailoverSnapshot(candidate, requestParsed, true)) {
        if (anthropicInstance !== undefined) await anthropicRouting!.resolveAnthropicDispatchAccountId(config, anthropicSessionKey, anthropicRouteDecision, route.modelId);
        throw new Error("OAuth account selection changed before dispatch");
      }
    } else {
      if (!providerAffinityGenerationIsCurrent(config, route.providerName, route.provider)) throw new Error("Provider affinity selection is no longer available");
      const local = route.provider._apiKeyAttempt?.requestLocal;
      let current = local
        ? reselectQueuedMistralKey(config, route.providerName, route.provider, triedKeyPoolKeys, requestParsed.options.promptCacheKey)
        : resolveCurrentProviderApiKeyTransport(config, route.providerName, route.provider);
      if (!local && !current && (route.provider._apiKeyAttempt?.distributed || (route.provider.requestPacing?.enabled
        && (route.provider.requestPacing.keys || route.provider.requestPacing.keySelection === "round-robin")))) {
        const fresh = resolveCurrentProviderApiKeyTransport(config, route.providerName, { ...route.provider, _apiKeyAttempt: undefined });
        if (fresh) current = selectProactiveApiKeyTransport(config, route.providerName, fresh) ?? fresh;
      }
      if (!current) {
        // Rethrown through oauthDispatch so adapter-dispatch / passthrough-dispatch map it
        // as a local 403 admission refusal without charging an upstream send.
        if (isProviderApiKeyPaused(config.providers[route.providerName])) throw new ProviderApiKeyPausedError();
        throw new Error("API key selection is unavailable before dispatch");
      }
      if (route.provider.googleMode === "vertex" || current.googleMode === "vertex") {
        const freshPolicy = captureRouteStaticPolicy(route.providerName, route.modelId, current, route.staticPolicy.effectiveAlias, inboundWire);
        if (freshPolicy.model.adapter !== route.staticPolicy.model.adapter) throw new Error("Vertex model wire changed before dispatch");
      }
      await resolveCopilotSelection(requestParsed, true, current);
    }
    adapter = activeAdapter = runTurnAdapter = resolveSelectionAdapter(
      resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy),
    );
    invalidateSameTargetRequest();
    return adapter;
  };
  const recoverAutoPausedSelection = async (requestParsed: OcxParsedRequest): Promise<boolean> => {
    if (route.provider.authMode === "forward") return false;
    const available = route.provider.authMode === "oauth"
      ? getAccountSet(route.providerName)?.accounts.some(row => !row.paused && !row.needsReauth)
      : !isProviderApiKeyPaused(config.providers[route.providerName]) && !!config.providers[route.providerName]?.apiKey;
    if (!available) return false;
    await refreshDispatchAdapter(requestParsed);
    // Bind before the recovery caller rebuilds. A terminal retry can be a clone;
    // the outer request also owns continuation persistence and replay publication.
    for (const replayParsed of new Set([parsed, requestParsed])) {
      bindRouteReasoningReplayScope({
        parsed: replayParsed, providerName: route.providerName, provider: route.provider,
        adapterName: activeAdapter.name, oauthCredentialSnapshot: replayOAuthCredentialSnapshot,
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
  const runSelectedTurn = async (
    selectedAdapter: ProviderAdapter,
    ...[requestParsed, incoming, emit]: Parameters<NonNullable<ProviderAdapter["runTurn"]>>
  ): Promise<void> => {
    const producer = options.sendBudget && "beginSpendProducer" in options.sendBudget
      ? (options.sendBudget as import("../../lib/request-execution-budget").RequestExecutionBudget).beginSpendProducer?.() : undefined;
    try {
    for (let attempt = 0; attempt < 3; attempt++) {
      incoming.abortSignal?.throwIfAborted();
      const selectionRefreshed = !selectionIsCurrent(adapterBindings.get(selectedAdapter));
      if (attempt === 0 && selectionRefreshed) releaseProviderRequestSlot(incoming.pacingSlot);
      if (selectionRefreshed) selectedAdapter = await refreshRunTurnAdapter(requestParsed);
      const binding = adapterBindings.get(selectedAdapter);
      const run = rawRunTurns.get(selectedAdapter);
      if (!run) throw new Error("Selected provider no longer supports this turn transport");
      let sent = false;
      let refused = false;
      let attemptSlot: ProviderRequestSlot | undefined;
      // Both main and image-loop callers already acquired the initial pacing slot.
      // Subsequent physical messages retain this adapter/credential and are paced normally.
      try {
        // A pre-acquired lease belongs to the original selection, never its replacement.
        attemptSlot = attempt === 0 && !selectionRefreshed && incoming.pacingSlot
          ? incoming.pacingSlot
          : await waitForProviderRequestSlot(route.providerName, route.provider, route.modelId, incoming.abortSignal);
        incoming.abortSignal?.throwIfAborted();
        // Every admission can queue, including a replacement's. Never enter an
        // adapter on a lease whose credential changed while it waited.
        if (!selectionIsCurrent(binding)) {
          refused = true;
          throw new Error("Account selection changed before turn admission");
        }
        const beforeCredentialSend = (): void => {
          incoming.abortSignal?.throwIfAborted();
          incoming.beforeCredentialSend?.();
          if (!selectionIsCurrent(binding)) {
            refused = !sent;
            throw new Error("Account selection changed before turn dispatch");
          }
        };
        const beforePhysicalSend = (): void => {
          incoming.abortSignal?.throwIfAborted();
          if (sent) {
            if (binding?.kind === "api-key" && (binding.provider._apiKeyAttempt?.distributed || binding.provider._apiKeyAttempt?.cacheAffinity)
              && !selectionIsCurrent(binding)) throw new Error("API key became unavailable during the turn");
            return;
          }
          beforeCredentialSend();
          incoming.beforePhysicalSend?.();
        };
        const fetch = providerFetch(route.provider, options.codexWsRuntimeIdentity, {
          providerName: route.providerName, modelId: route.modelId, pacingSlotAcquired: true,
          pacingSlot: attemptSlot,
          turnScopedPacing: true,
          accountAutoPause: (name, provider, headers) => captureAccountAutoPauseAttempt(name, provider, { config, oauth: binding?.kind === "oauth" ? binding.snapshot : undefined }, headers),
          beforeDispatch: beforePhysicalSend,
          onPhysicalDispatch: () => {
            sent = true;
            if (incoming.onGuardedDispatch) incoming.onGuardedDispatch();
            else if (!selectedAdapter.reportsPhysicalSends) commitKeyAttemptSend();
          },
        });
        await run(requestParsed, { ...incoming, pacingSlot: attemptSlot, providerFetch: fetch, beforePhysicalSend, beforeCredentialSend,
          onPhysicalSend: send => { sent = true; incoming.onPhysicalSend?.(send); },
        }, event => { if (!refused) emit(event); });
      } catch (error) {
        if (!refused) throw error;
      } finally {
        releaseProviderRequestSlot(attemptSlot);
      }
      if (!refused) return;
      // The adapter may map the guard's exception to an error event. Neither that
      // event nor a refused send may escape before retrying the newly selected account.
      if (attempt < 2) selectedAdapter = await refreshRunTurnAdapter(requestParsed);
    }
    throw new Error("Account selection changed repeatedly before turn dispatch");
    } finally { producer?.close(); }
  };
  /** Fence the physical send, with bounded credential/session rebuilds and safe negotiated refusals. */
  const oauthDispatch = (wireRequest: AdapterRequest, requestParsed = parsed, owner: "adapter" | "passthrough" = "adapter",
    explicitAttemptCommit = false, imagePin?: ImageDispatchPin): ProviderFetchOptions["dispatchOverride"] => {
    const priorImageOwner = requestParsed._anthropicImageOwner;
    const pinned = imagePin ?? (priorImageOwner ? imageHistoryPins.get(priorImageOwner)?.(wireRequest) : undefined);
    if (priorImageOwner && (!pinned || route.provider.authMode === "forward")) {
      throw new Error("Anthropic image context has no dispatch authority");
    }
    const stripWithheldAdvisorBeta = () => hostedAdvisorCredentialWithheld
      || (route.provider.adapter === "anthropic" && options.hostedAdvisorSpendScope?.optionalWithheld === true);
    if (route.provider.authMode === "forward" && !hostedAdvisorDispatches.has(wireRequest)
      && !stripWithheldAdvisorBeta()) return undefined;
    return async (input, init, execute, reacquirePacing) => {
      let destination = input;
      let dispatchInit = init;
      let pacingChanged = false;
      // Withholding can rebuild once, independently of credential/session re-admission.
      let advisorRebuilt = false;
      for (let attempt = 0; attempt < 3 + Number(advisorRebuilt); attempt++) {
        let rebuildHostedAdvisor: (() => Promise<AdapterRequest>) | undefined;
        if (pacingChanged) {
          if (!reacquirePacing) throw new Error("Refreshed dispatch requires pacing readmission");
          await reacquirePacing(route.provider, route.modelId);
          pacingChanged = false;
        }
        if (pinned && !pinned.current()) throw new Error("Anthropic image recovery owner changed before dispatch");
        if (selectionIsCurrent(requestBindings.get(wireRequest)) && vertexRequestAuthorityIsCurrent(wireRequest) && copilotSessionExpiresAt > Date.now() + 1000) {
          const ws = codexWsExecutorBinding(execute);
          const fetchImpl = (route.provider as OcxProviderConfig & { fetch?: typeof globalThis.fetch }).fetch ?? ws?.http ?? execute;
          const binding = requestBindings.get(wireRequest);
          const hostedAdvisor = hostedAdvisorDispatches.get(wireRequest);
          const advisorCredential = hostedAdvisor?.credential;
          const advisorRefusal = advisorCredential && new HostedAdvisorSpendRefusal("credential-binding");
          const stripAdvisorBeta = stripWithheldAdvisorBeta();
          const vertexAuthority = hasVertexRequestAuthority(wireRequest);
          const snapshot = anthropicInstance !== undefined && binding?.kind === "oauth"
            ? binding.snapshot : undefined;
          const target = destination instanceof Request ? destination.url : String(destination);
          if (authorizedAnthropicTarget && target !== authorizedAnthropicTarget) {
            throw new OAuthLoginRequiredError(anthropicInstance!);
          }
          const recoveryOwner = owner === "adapter" && route.provider.adapter === "anthropic"
            && route.provider.anthropicImageContextRecovery === true ? requestParsed._providerContinuationOwner : undefined;
          const expectedHeaders = recoveryOwner ? new Headers(wireRequest.headers) : undefined;
          const expectedKey = binding?.kind === "oauth" ? binding.snapshot.accessToken : binding?.provider.apiKey;
          const bearer = binding?.kind === "oauth" || route.provider.apiKeyTransport === "bearer";
          const carriesSelectedKey = !!expectedKey && (bearer
            ? expectedHeaders?.get("authorization") === `Bearer ${expectedKey}` && !expectedHeaders.has("x-api-key")
            : expectedHeaders?.get("x-api-key") === expectedKey && !expectedHeaders.has("authorization"));
          const recoveryGeneration = recoveryOwner ? captureConfigGeneration() : undefined;
          const recoveryProvider = route.provider;
          const configuredProvider = recoveryOwner ? config.providers[route.providerName] : undefined;
          const configuredBase = configuredProvider?.baseUrl;
          const wireUrl = wireRequest.url;
          const wireMatches = (finalTarget: string, finalHeaders: Headers): boolean =>
            finalTarget === wireUrl && expectedHeaders !== undefined
            && finalHeaders.get("authorization") === expectedHeaders.get("authorization")
            && finalHeaders.get("x-api-key") === expectedHeaders.get("x-api-key")
            && !finalHeaders.has("api-key") && !finalHeaders.has("cookie");
          const recoveryCurrent = (): boolean => recoveryGeneration === captureConfigGeneration()
            && route.provider === recoveryProvider && config.providers[route.providerName] === configuredProvider
            && configuredProvider?.baseUrl === configuredBase && configuredProvider?.anthropicImageContextRecovery === true
            && resolveAnthropicMessagesUrl(recoveryProvider) === wireUrl && selectionIsCurrent(binding);
          let imageOwnerMatched = false;
          const writerGeneration = snapshot ? captureConfigGeneration() : 0;
          const sentHeaders = snapshot ? new Headers(dispatchInit.headers) : undefined;
          const ownsBearer = snapshot !== undefined
            && sentHeaders?.get("authorization") === `Bearer ${snapshot.accessToken}`
            && !sentHeaders?.has("x-api-key");
          // Reselection can choose a provider override instead of the supplied executor.
          // Either way the send crosses the physical boundary, so the connection policy is
          // applied around whichever implementation was just selected (#4992).
          // The binding travels with the send, so a rebuilt request resolves its provider route
          // against the destination it is actually going to rather than the one this dispatch
          // started with. Account reselection can move the upstream host, which would otherwise
          // apply a host-scoped decision to a different host.
          const releaseFamily = snapshot ? anthropicQuota!.claimAnthropicFamilyRevalidation(snapshot.accountId, route.modelId) : () => {};
          if (!releaseFamily) throw new AnthropicAccountCooldownError(1);
          const observeAutoPause = captureAccountAutoPauseAttempt(route.providerName, binding?.kind === "api-key" ? binding.provider : route.provider,
            { config, oauth: binding?.kind === "oauth" ? binding.snapshot : undefined }, new Headers(dispatchInit.headers));
          let response: Response | undefined;
          let copilotReceipt: CopilotInferenceReceipt | undefined;
          let physicalOwner: AnthropicPhysicalSendOwnership | null = null;
          try {
            requireAnthropicAdmission();
            if (!rebindPhysicalSend(options.sendBudget, responsesSpendTarget(logCtx, route.providerName))) throw new SendBudgetExhaustedError();
            if (snapshot) {
              // Reserve the incarnation at this synchronous send boundary, never on return.
              physicalOwner = captureAnthropicPhysicalSendOwnership(snapshot);
              if (!physicalOwner || !anthropicPhysicalSendOwnershipIsCurrent(physicalOwner)) {
                throw new OAuthLoginRequiredError(anthropicInstance!);
              }
              sentOAuthSnapshot = snapshot;
              passiveQuotaWriterGeneration = writerGeneration;
            }
            // Copilot's local negotiation may refuse before this point, and spend admission
            // may still refuse at the HTTP executor. Its note follows that final admission.
            const deferredCopilotNote = route.providerName === "github-copilot" && route.provider.authMode !== "forward";
            const deferAttemptNote = deferredCopilotNote || advisorCredential !== undefined || pinned !== undefined;
            if (!explicitAttemptCommit && !deferAttemptNote) commitKeyAttemptSend();
            // The WS executor dials its own socket: HTTP connection policy and body coding do not apply.
            // WS eligibility (egress, pacing, URL) was checked for the provider it was built for; a
            // provider reselected above was not, so it takes the HTTP fallback under its own route.
            const physicalFetch = ((input, physicalInit) => ws?.provider === route.provider ? execute(input, physicalInit) : sendWithConnectionPolicy(
              passiveKeyPhysicalFetch(distributedKeyPhysicalFetch(anthropicBillingPhysicalFetch(fetchImpl, route.providerName, route.provider), route.providerName, route.provider, target), config, route.providerName, route.provider),
              input,
              { ...physicalInit, redirect: "manual",
                ...physicalSendObserverInit(observeAutoPause, target, (!explicitAttemptCommit && deferAttemptNote) || pinned ? () => {
                  // An explicit caller commit has already published this attempt at dispatch.
                  if (!explicitAttemptCommit) commitKeyAttemptSend();
                  // A pinned receipt keeps its estimate until this send reports usage.
                  if (pinned) recordCurrentPhysicalSendUsage(null);
                } : undefined,
                deferredCopilotNote ? () => {
                  const attempt = logCtx.activeAttempt;
                  if (attempt?.sendCount) copilotReceipt = { attempt, ordinal: attempt.ordinal, sendCount: attempt.sendCount };
                } : undefined),
                ...(pinned || recoveryOwner || vertexAuthority || advisorCredential || stripAdvisorBeta ? physicalSendGuardInit((finalTarget, finalHeaders) => {
                    if (pinned && (!pinned.current() || !pinned.matches(finalTarget, finalHeaders))) {
                      throw new Error("Anthropic image recovery destination or credential changed before dispatch");
                    }
                    if (vertexAuthority && (!selectionIsCurrent(binding) || !vertexRequestAuthorityIsCurrent(wireRequest, finalTarget, finalHeaders))) {
                      throw new Error("Vertex credential authority changed before dispatch");
                    }
                    if (advisorCredential && (stripAdvisorBeta || !selectionIsCurrent(binding)
                      || finalHeaders.get(advisorCredential.header) !== advisorCredential.value
                      || hasConflictingApiKeyHeaders(finalHeaders.keys(), advisorCredential.header))) throw advisorRefusal;
                    if (stripAdvisorBeta) stripHostedAdvisorBeta(finalHeaders);
                    imageOwnerMatched = wireMatches(finalTarget, finalHeaders);
                  }) : {}) },
              { providerName: route.providerName, provider: route.provider },
            )) as typeof globalThis.fetch;
            const connectTimeoutMs = providerConnectTimeoutMs(config, owner === "passthrough" ? undefined : responsesTimeoutProvider(options, route.provider));
            response = await fetchWithHeaderTimeout(target, dispatchInit, dispatchInit.signal ?? options.abortSignal ?? req.signal,
              resolveConnectTimeoutMs(connectTimeoutMs, { localUpstream: isLocalUpstream(target) }), requestParsed.stream, physicalFetch);
          } catch (error) {
            if (pinned || !advisorRefusal || error !== advisorRefusal || !hostedAdvisor || advisorRebuilt) throw error;
            const signal = dispatchInit.signal ?? options.abortSignal ?? req.signal;
            rebuildHostedAdvisor = async () => {
              signal.throwIfAborted();
              const rebuilt = await hostedAdvisor.rebuild(advisorRefusal, signal);
              if (binding) requestBindings.set(rebuilt, binding);
              return rebuilt;
            };
          } finally { releaseFamily(); }
          // Observe each physical response before retries replace it. The binding belongs to
          // this dispatch, so a manual switch cannot file A's headers against B. Header
          // overrides and credential replacement make ownership unprovable: skip those writes.
          if (response && ownsBearer && snapshot && physicalOwner) {
            try {
              const current = getAccountCredentialWithStatus(anthropicInstance!, snapshot.accountId);
              if (anthropicPhysicalSendOwnershipIsCurrent(physicalOwner)
                && snapshot.provider === anthropicInstance && current && !current.needsReauth
                && current.credential.access === snapshot.accessToken
                && credentialGeneration(current.credential) === snapshot.generation) {
                bindAnthropicRefusalCredentialForSend(response, physicalOwner);
                recordAnthropicAccountQuotaFromHeadersForInstance(anthropicInstance!, snapshot.accountId, response.headers, writerGeneration, response.status, route.modelId, snapshot.generation, physicalOwner.credentialKey);
              }
            } catch { /* best-effort observation cannot fail the response */ }
          }
          if (response) {
            const recoveryRefusal = !pinned && response.status === 413 && binding && imageOwnerMatched
              && recoveryOwner && carriesSelectedKey;
            const recordFailureSpend = !response.ok && (pinned || recoveryRefusal) ? captureCurrentPhysicalSendUsage() : undefined;
            const failureUsage = response.ok ? undefined
              : await recordKeyAttemptFailure(logCtx, response, dispatchInit.signal ?? options.abortSignal,
                recordFailureSpend !== undefined);
            if (failureUsage && pinned) recordFailureSpend?.(failureUsage);
            if (observeAutoPause) response = await observeAutoPause(response);
            if (recoveryRefusal && response.status === 413) {
              const immutableRequest = { ...wireRequest, headers: { ...wireRequest.headers } };
              const bindImageHistory = (wire: AdapterRequest): ImageDispatchPin => ({
                current: () => recoveryCurrent() && requestBindings.get(wire) === binding
                  && wireMatches(wire.url, new Headers(wire.headers)),
                matches: wireMatches,
              });
              const pin: AnthropicImageRecoveryPin = {
                owner: recoveryOwner,
                request: immutableRequest,
                isCurrent: recoveryCurrent,
                recordRefusalSpend: recordFailureSpend && (() => recordFailureSpend(failureUsage ?? null)),
                dispatchOverride: (wire, input) => oauthDispatch(wire, input, "adapter", false, bindImageHistory(wire))!,
              };
              imageHistoryPins.set(recoveryOwner, bindImageHistory);
              capturedImagePins.add(pin);
              imageRefusals.set(response, imageRefusals.has(response) ? null : pin);
            }
            if (copilotReceipt) copilotInferenceReceipts.set(response, copilotReceipt);
            return response;
          }
        }
        let rebuilt: AdapterRequest;
        if (rebuildHostedAdvisor) {
          // The guard fired before the receipt. Keep this send's lease and exact serializer inputs.
          rebuilt = await rebuildHostedAdvisor();
          advisorRebuilt = true;
        } else {
          if (pinned || requestParsed._anthropicImageOwner) {
            throw new Error("Anthropic image recovery account changed before dispatch");
          }
          let nextAdapter: ProviderAdapter;
          try { nextAdapter = await refreshDispatchAdapter(requestParsed); }
          catch (error) {
            if (error instanceof AdmissionModelDeniedError) throw error;
            const refusal = copilotRefusalResponse(error);
            if (refusal) return refusal;
            throw error;
          }
          if (owner === "passthrough" && route.providerName === "github-copilot" && nextAdapter.name === "openai-chat") {
            throw new CopilotAutoAdapterHandoff(nextAdapter);
          }
          // Replay and continuation restoration must use the refreshed identity.
          bindRouteReasoningReplayScope({ parsed: requestParsed, providerName: route.providerName, provider: route.provider,
            adapterName: nextAdapter.name, oauthCredentialSnapshot: replayOAuthCredentialSnapshot });
          rebuilt = await nextAdapter.buildRequest(requestParsed, {
            completedToolBlocks: requestState.completedToolBlocks,
            headers: requestState.selectedForwardHeaders, providerName: route.providerName, translatorBudget,
            abortSignal: dispatchInit.signal ?? options.abortSignal ?? req.signal,
            dispatchPacingHeld: true,
            ...(imageTierBias > 0 ? { imageTierBias } : {}),
          });
        }
        const bodySize = checkOutboundBodySize(rebuilt.body, config.maxUpstreamBodyBytes);
        if (!bodySize.admitted) {
          rebuilt.releaseBodyObservation?.();
          return markProxyError(formatErrorResponse(413, "outbound_body_too_large", describeOutboundBodyRefusal(bodySize)), "outbound");
        }
        // A Google schema-repair replay owns its modified body. Retain it only when the
        // credential rebuild produced the same original payload; otherwise refuse to combine
        // a repair for the old request with a newly constructed request.
        let refreshedBody: BodyInit | null | undefined = rebuilt.body;
        if (route.provider.adapter === "google" && route.provider.googleMode === "vertex"
          && typeof dispatchInit.body === "string" && dispatchInit.body !== wireRequest.body) {
          if (rebuilt.body !== wireRequest.body) throw new Error("Vertex request changed during schema repair");
          refreshedBody = dispatchInit.body;
        }
        const headers = new Headers(dispatchInit.headers);
        for (const name of Object.keys(wireRequest.headers)) headers.delete(name);
        for (const [name, value] of Object.entries(rebuilt.headers)) headers.set(name, value);
        if (rebuildHostedAdvisor) headers.delete("content-length");
        wireRequest.releaseBodyObservation?.();
        Object.assign(wireRequest, rebuilt);
        copyVertexRequestAuthority(rebuilt, wireRequest);
        const hostedAdvisor = hostedAdvisorDispatches.get(rebuilt);
        if (hostedAdvisor) hostedAdvisorDispatches.set(wireRequest, hostedAdvisor);
        else hostedAdvisorDispatches.delete(wireRequest);
        const binding = requestBindings.get(rebuilt);
        if (binding) requestBindings.set(wireRequest, binding);
        else requestBindings.delete(wireRequest);
        sameTargetRequest = wireRequest;
        sameTargetParsed = requestParsed;
        sameTargetToken = transportToken;
        destination = rebuilt.url;
        dispatchInit = { ...dispatchInit, method: rebuilt.method, headers, body: refreshedBody };
        pacingChanged = !rebuildHostedAdvisor && route.provider.requestPacing?.enabled === true
          && (!!route.provider.requestPacing.keys || route.provider.requestPacing.keySelection === "round-robin");
        // A refreshed key must reacquire admission before the next synchronous send guard.
      }
      throw new Error("OAuth account selection changed repeatedly before dispatch");
    };
  };
  const oauthSessionKey = route.provider.authMode === "oauth"
    ? oauthSessionKeyFromParts({
      sessionIdHeader: sessionIdHeaderFromRequest(req.headers),
      threadIdHeader: req.headers.get("thread-id"),
      promptCacheKey: typeof parsed.options.promptCacheKey === "string" ? parsed.options.promptCacheKey : null,
      clientThreadId: typeof parsed._clientThreadId === "string" ? parsed._clientThreadId : null,
      promptCacheKeyIsSharedCohort: options.promptCacheKeyIsSharedCohort === true,
    })
    : null;
  const anthropicSessionKey = anthropicInstance ? oauthSessionKey : null;
  const genericSessionKey = genericAffinityMode && oauthSessionKey
    ? JSON.stringify([resolveContextPrincipal(req, config, options.admission) ?? "loopback", oauthSessionKey]) : null;
  if (route.providerName === "opendesign" && !route.provider.apiKey?.trim()) {
    return markProxyError(
      formatErrorResponse(401, "authentication_error", "Open Design inference API key missing — configure an inference key in provider config"),
    );
  }
  if (route.provider.authMode === "oauth" && route.providerName !== "opendesign") {
    try {
      if (anthropicInstance !== undefined && anthropicRouting!.isAnthropicAccountPoolEnabled(config)) {
        const routeResult = resolveAnthropicModelRouteForInstance(anthropicInstance, config, route.modelId);
        if (routeResult.error) return markProxyError(formatErrorResponse(400, "invalid_request_error", "Invalid Anthropic model routes"));
        anthropicRouteDecision = routeResult.decision;
        const selection = placeOnAnthropicAccount();
        if (!selection.accountId) {
          if (selection.reason === "paused") return markProxyError(formatErrorResponse(403, "permission_error", "Anthropic OAuth accounts are paused. Resume an account in account settings and retry."));
          // Route names may resemble account IDs; log only the matched rule position.
          if (anthropicRouteDecision) console.warn(`[${anthropicInstance}-pool] route:#${anthropicRouteDecision.position} ${selection.reason}; answering locally`);
          if (selection.reason === "all-cooled") {
            return anthropicPoolCooldownResponse(
              anthropicRouting!.anthropicPoolCooldownError(Date.now(), anthropicRouteDecision, route.modelId),
              { comboAttempt: options.comboAttempt, logCtx },
            );
          }
          return markProxyError(formatErrorResponse(401, "authentication_error", anthropicRouteDecision ? "No eligible Anthropic OAuth account for this model route" : "No eligible Anthropic OAuth account available"));
        }
        const admitted = await commitResolvedOAuthSelection(await anthropicRouting!.getAnthropicPoolAccessSnapshot(selection.accountId), true, selection.reason);
        if (!admitted) return markProxyError(formatErrorResponse(409, "conflict_error", "OAuth account selection changed; retry the request"));
        anthropicPoolAccountId = admitted.accountId;
        if (anthropicRouteDecision) console.info(`[${anthropicInstance}-pool] route:#${anthropicRouteDecision.position} ${selection.reason}`);
        route.provider = { ...route.provider, apiKey: admitted.accessToken };
        logCtx.provider = formatAnthropicProviderForLog(anthropicInstance!, admitted.accountId, config);
      } else {
        // Prefer the account with known headroom BEFORE the first attempt. Rotation alone
        // only reacts to a 429, so a turn could open on an account a previous probe already
        // measured as spent. A null answer means "use the active account", so every provider
        // without quota evidence keeps the resolution it has today.
        const refusalAwareId = route.providerName === "kiro" && oauthSelection?.accountId
          ? refusalAwareInitialKiroAccount(config, oauthSelection.accountId, Date.now(), route.modelId) : null;
        const affinityAccountId = genericSessionAccount(config, route.providerName, genericSessionKey, route.modelId);
        const proposedAccountId = affinityAccountId
          ?? preferredGenericSessionAccount(config, route.providerName, genericSessionKey, route.modelId)
          ?? refusalAwareId ?? (isGenericFailoverProvider(route.providerName, route.provider)
          ? preferredInitialAccount(config, route.providerName, Date.now(), route.modelId)
          : null);
        // #7500: an Antigravity account whose own discovery omits the model is never sent to.
        // A usable listing (or not-yet-discovered) sibling replaces it, or the request is refused.
        const modelRoute = routeAntigravityModel(config, route.providerName,
          proposedAccountId ?? oauthSelection?.accountId, route.modelId, undefined, requestState.inboundSelector);
        if (modelRoute.kind === "refuse") { projectLocalModelRefusalLog(logCtx, requestState.inboundSelector); return markProxyError(formatErrorResponse(403, "permission_error", modelRoute.message), "roster"); }
        const routedAccountId = modelRoute.kind === "reroute" ? modelRoute.accountId : proposedAccountId;
        // An unchanged active choice must retain the ordinary resolver's terminal-refresh
        // recovery (not the speculative-preference fallback that resolves the same dead grant).
        const preferredAccountId = genericAffinityMode && routedAccountId === oauthSelection?.accountId
          ? null : routedAccountId;
        let safetyAlternateId: string | null = !affinityAccountId && preferredAccountId === refusalAwareId ? refusalAwareId : null;
        // Resolved account-scoped, NOT through failoverAccountSnapshot: that helper marks a
        // rotation site, and rotation sites must apply their credential through
        // applyFailoverSnapshot's pairing rules. This is initial resolution — the code below
        // already pairs the snapshot's Kiro metadata, Copilot origin and Antigravity project
        // with this same bearer, exactly as it does for the active account.
        let usedPreferredAccount = preferredAccountId !== null;
        let resolved: OAuthAccessSnapshot;
        if (preferredAccountId) {
          try {
            // `requireUsableAccount` makes a removed OR reauth-flagged account throw from
            // inside the resolver's own store read. Without it a revoked account resolves
            // successfully — its credential is still readable — and the request would
            // dispatch on an account already known to need a fresh login.
            resolved = await getValidAccessSnapshotForAccount(
              route.providerName,
              preferredAccountId,
              { requireUsableAccount: true },
            );
          } catch {
            // The roster is read behind a short TTL, so a preferred account can be removed
            // or flagged for reauth in the window after it was cached. Resolving it then
            // throws, and a PREFERENCE that turns a healthy request into a 401 is worse
            // than no preference at all — the active account is still perfectly usable.
            // Drop the stale roster so the next request re-reads it, and carry on.
            forgetGenericFailoverRoster(route.providerName);
            usedPreferredAccount = false;
            safetyAlternateId = null;
            resolved = await getValidAccessTokenSnapshot(route.providerName);
          }
        } else {
          const failedId = route.providerName === "kiro" ? oauthSelection?.accountId : undefined;
          const failedRow = failedId ? getAccountCredentialWithStatus("kiro", failedId) : null;
          const failedGeneration = failedRow ? credentialGeneration(failedRow.credential) : undefined;
          try {
            if (anthropicInstance === "anthropic2") {
              const accountId = oauthSelection?.accountId;
              if (!accountId) throw new OAuthLoginRequiredError(anthropicInstance);
              resolved = await anthropicRouting!.getAnthropicPoolAccessSnapshot(accountId);
            } else resolved = await getValidAccessTokenSnapshot(route.providerName);
          }
          catch (error) {
            if (route.providerName !== "kiro" || !(error instanceof OAuthLoginRequiredError)
              || !failedId || !failedGeneration) throw error;
            const alternate = await tryKiroAlternateAfterTerminalRefresh(config, failedId, failedGeneration);
            if (!alternate) throw error;
            resolved = alternate;
            safetyAlternateId = alternate.accountId;
          }
        }
        // A Cloud Code Assist account needs its own project. Antigravity's refresh path
        // tolerates project discovery failing, so a stored account can legitimately have
        // none — and a PREFERENCE must never turn a working request into an error. Fall
        // back to the ordinary active-account resolution instead, which is exactly what
        // would have happened had the preference never existed.
        if (usedPreferredAccount && route.provider.googleMode === "cloud-code-assist" && !resolved.projectId) {
          resolved = await getValidAccessTokenSnapshot(route.providerName);
          usedPreferredAccount = false;
        }
        // Resolution fallbacks can still land on an omitting account; answer with the refusal
        // here, since the commit below would only report it as a changed selection.
        const unlisted = antigravityModelRefusal(config, route.providerName, resolved.accountId, route.modelId, undefined, requestState.inboundSelector);
        if (unlisted) { projectLocalModelRefusalLog(logCtx, requestState.inboundSelector); return markProxyError(formatErrorResponse(403, "permission_error", unlisted), "roster"); }
        const admitted = await commitResolvedOAuthSelection(resolved, safetyAlternateId === null);
        if (!admitted) return markProxyError(formatErrorResponse(409, "conflict_error", "OAuth account selection changed; retry the request"));
        if (safetyAlternateId && admitted.accountId !== safetyAlternateId)
          return markProxyError(formatErrorResponse(409, "conflict_error", "OAuth account selection changed; retry the request"));
        if (kiroLoadEnabled) {
          const transportSignal = options.abortSignal ?? req.signal;
          const lease = await acquireAccountLease("kiro", admitted.accountId, {
            maxConcurrentPerAccount: kiroCap, waitMs: KIRO_ACCOUNT_WAIT_MS, signal: transportSignal,
          });
          if (!lease) return transportSignal.aborted
            ? clientCancelledResponse() : capacityResponse();
          // The lease may be granted between the holder's cleanup and this install;
          // re-check cancellation before the holder can no longer reach it.
          if (options.accountLoad?.cancelled || transportSignal.aborted) {
            lease.release();
            return clientCancelledResponse();
          }
          if (options.accountLoad) options.accountLoad.lease = lease;
          else lease.release();
        }
        if (route.providerName === "kiro") {
          const account = getAccountSet("kiro")?.accounts.find(row => row.id === admitted.accountId);
          if (account) refreshKiroAccountModelsDetached(account, route.provider);
        }
        if (admitted.accountId !== resolved.accountId) usedPreferredAccount = true;
        resolved = admitted;
        route.provider = { ...route.provider, apiKey: resolved.accessToken };
        // Copilot publishes accepted attribution after negotiation. Other providers retain
        // snapshot-based attribution independently of the failover predicate (#2699).
        if (route.providerName !== "github-copilot") {
          replayOAuthCredentialSnapshot = { accountId: resolved.accountId, generation: resolved.generation };
          if (isOAuth401ReplayProvider) sentOAuthSnapshot = resolved;
          stampOAuthAccountLabel(logCtx, route.providerName, route.provider, resolved.accountId);
        }
        // Remember which account actually served this request so a 429 cools THAT one, not
        // whichever account is active by the time the response comes back (#2568).
        if (isGenericFailoverProvider(route.providerName, route.provider)) {
          if (route.providerName !== "github-copilot") genericFailoverAccountId = resolved.accountId;
          // Advance the pool cursor only now that this account is actually admitted. The
          // helper returns immediately unless the kernel is on AND the strategy is
          // round-robin, so quota and fill-first pools reach it without being touched.
          if (!affinityAccountId || affinityAccountId !== resolved.accountId)
            noteGenericPoolSelection(config, route.providerName, resolved.accountId, route.modelId);
        }
        // Anthropic is excluded from isGenericFailoverProvider -- its own pool owns affinity and
        // a fail-closed local-cli credential rule -- so without this stamp its identity is
        // dropped whenever the pool flag is off, and a later 429 has no account to cool. Reactive
        // failover needs only the id: no affinity bind, no promotion, no quota-ranked pick. Those
        // are proactive and stay behind anthropicAccountPool.enabled.
        if (anthropicInstance !== undefined && anthropicRouting!.hasAnthropicFailoverQuorum()) {
          anthropicPoolAccountId = resolved.accountId;
        }
        // Captured beside the account it fences, so the two can never disagree.
        if (hasPassiveAccountQuota(route.providerName)) {
          passiveQuotaWriterGeneration = captureConfigGeneration();
        }
        if (route.providerName === "kiro") {
          // `{}` is intentional: this is an account-scoped request with no stored routing metadata.
          // Only genuinely accountless adapter calls leave the context undefined and use local/env fallback.
          parsed._kiroAuthContext = { ...(resolved.kiro ?? {}) };
        }
        if (route.providerName === "workbuddy-ai") parsed._workbuddyAuthContext = resolved.workbuddy;
        if (route.providerName === "zed") {
          parsed._zedAuthContext = { userId: resolved.providerUserId ?? "" };
        }
        // Project identity belongs to the admitted account on EVERY request, including
        // the request after a pool transition made that account the persisted active one.
        if (route.provider.googleMode === "cloud-code-assist") {
          if (!resolved.projectId) return markProxyError(formatErrorResponse(401, "authentication_error", publicOAuthAuthenticationErrorMessage(new Error("Cloud Code Assist account project is unavailable"))));
          route.provider = { ...route.provider, project: resolved.projectId };
        }
      }
    } catch (err) {
      if (err instanceof UnsupportedOAuthProviderError) {
        const safeProviderName = redactSecretString(errorDestinationText(providerErrorDestinationLabel(route.providerName)));
        return markProxyError(formatErrorResponse(
          400,
          "invalid_request_error",
          `${redactSecretString(err.message)}. Remove or reconfigure provider '${safeProviderName}' in the OpenCodex configuration.`,
        ), "config");
      }
      if (isRetryableOAuthRefreshRefusal(err, route.providerName)) {
        return options.abortSignal?.aborted || req.signal.aborted ? clientCancelledResponse()
          : markProxyError(formatErrorResponse(503, "server_error", publicOAuthAuthenticationErrorMessage(err), { retryAfter: "1" }));
      }
      if (err instanceof OAuthAccountPausedError) {
        return markProxyError(formatErrorResponse(403, "permission_error", publicOAuthAuthenticationErrorMessage(err)), publicOAuthErrorPresentation(err));
      }
      return markProxyError(formatErrorResponse(401, "authentication_error", publicOAuthAuthenticationErrorMessage(err)), publicOAuthErrorPresentation(err));
    }
  }
  // Key-auth twin of the OAuth preference above: pick a warm key BEFORE the first attempt when
  // the committed one is already cooling, instead of spending the request earning a 429 the
  // runtime could already predict. The picker refuses to override a healthy committed key and
  // returns null without a configured strategy, so an ordinary install evaluates one predicate.
  //
  // It RETURNS a rebuilt route rather than mutating one, and the assignment has to land here --
  // ahead of the transport pin below, the adapterProvider copy that follows it, and the request
  // the HTTP path bakes later. The image bridge and web search read route.provider directly and
  // have no stale-selection re-read to save them, so ordering is the whole correctness argument.
  //
  // The Transport variant, not the bare picker: the picker answers with the PERSISTED row, and
  // a built-in provider stored in its valid minimal form would lose the adapter id, base URL
  // and static headers registry backfill supplies, throwing `Unknown adapter: undefined`.
  const affinityLane = affinityLaneFromRequest(req, logCtx, config, options.admission, options.replayPrincipal);
  if (affinityLane) logCtx.affinityLane = affinityLane;
  let proactiveKeyProvider: OcxProviderConfig | null;
  try {
    proactiveKeyProvider = selectProactiveApiKeyTransport(
      config,
      route.providerName,
      route.provider,
      parsed.options.promptCacheKey,
      Date.now(),
      { lane: affinityLane, model: route.modelId, log: logCtx, continuation: parsed.context.messages.at(-1)?.role === "toolResult" },
    );
  } catch (err) {
    if (err instanceof OAuthAccountPausedError) {
      return markProxyError(formatErrorResponse(403, "permission_error", publicOAuthAuthenticationErrorMessage(err)), publicOAuthErrorPresentation(err));
    }
    throw err;
  }
  if (proactiveKeyProvider) route.provider = proactiveKeyProvider;
  if (isProviderApiKeyPaused(route.provider)) {
    const err = new ProviderApiKeyPausedError();
    return markProxyError(formatErrorResponse(403, "permission_error", publicOAuthAuthenticationErrorMessage(err)), publicOAuthErrorPresentation(err));
  }
  route.provider = resolveProviderTransport(
    route.providerName,
    route.provider,
    parsed.options.promptCacheKey,
    route.providerName === "github-copilot" && route.provider.authMode === "oauth"
      ? resolveCopilotApiBaseUrl(servingOAuthSnapshot?.apiBaseUrl)
      : undefined,
  );
  try { await resolveCopilotSelection(parsed); }
  catch (error) {
    if ((options.abortSignal ?? req.signal).aborted) return clientCancelledResponse();
    const refusal = copilotRefusalResponse(error);
    if (refusal) return refusal;
    if (isRetryableOAuthRefreshRefusal(error, route.providerName))
      return markProxyError(formatErrorResponse(503, "server_error", publicOAuthAuthenticationErrorMessage(error), { retryAfter: "1" }));
    return markProxyError(formatErrorResponse(502, "provider_error", "GitHub Copilot Auto negotiation failed; retry or check your Copilot account permissions."));
  }
  let adapterProvider = resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy);
  if (copilotAutoAdapter) adapterProvider = { ...adapterProvider, adapter: copilotAutoAdapter };
  const stripClaudeMainAuth = options.stripClaudeMainAuthForNoncanonicalForward === true
    && !isCanonicalOpenAiForwardProvider(adapterProvider)
    && ((adapterProvider.adapter === "openai-responses" && adapterProvider.authMode === "forward")
      || providerConsumesCallerAuthorization(adapterProvider));
  if (stripClaudeMainAuth) {
    releaseCodexAuthContextProbeLease(admissionState.authCtx);
    admissionState.authCtx = { kind: "main", accountId: null };
    route.provider = stripCodexRuntimeProviderFields(route.provider);
    adapterProvider = stripCodexRuntimeProviderFields(adapterProvider);
    requestState.selectedForwardHeaders = new Headers(requestState.selectedForwardHeaders);
    requestState.selectedForwardHeaders.delete("authorization");
    requestState.selectedForwardHeaders.delete("chatgpt-account-id");
    delete route.codexAccountMode;
    delete route.codexAccountId;
    delete route.codexAccountNamespace;
    logCtx.provider = route.providerName;
    delete logCtx.accountLogLabel;
  }
  adapter = resolveSelectionAdapter(adapterProvider, config.cacheRetention);
  bindRouteReasoningReplayScope({
    parsed,
    providerName: route.providerName,
    provider: adapterProvider,
    adapterName: adapter.name,
    oauthCredentialSnapshot: replayOAuthCredentialSnapshot,
    codexAuthContext: admissionState.authCtx,
    forwardHeaders: requestState.selectedForwardHeaders,
  });
  assignNativeLogConversationId(logCtx, normalizeLogConversationId(parsed._cursorConversationId));
  if (!deferPhysicalAttribution) logCtx.providerAdapter = adapter.name;
  // Ordinary requests receive one durable attempt only after their final initial
  // adapter is resolved. Combo children own their attempt and retries keep it.
  if (!options.comboAttempt && !logCtx.activeAttempt) {
    const attempt = beginRequestAttempt(
      (logCtx.attempts?.length ?? 0) + 1,
      logCtx.provider,
      route.modelId,
      adapter.name,
    );
    logCtx.activeAttempt = attempt;
    logCtx.activeAttemptStartedAt = Date.now();
    (logCtx.attempts ??= []).push(attempt);
  }
  if (!deferPhysicalAttribution) sealRequestAttemptIdentity(logCtx.activeAttempt, logCtx.provider, adapter.name, logCtx.accountLogLabel);
  recordAttemptCredentialSource(logCtx.activeAttempt, route.providerName, adapterProvider, adapter.name);
  runTurnAdapter = adapter;
  if (adapter.runTurn) {
    recordAdapterTierMetadata(logCtx, adapter.tierLogForRunTurn?.(parsed));
  }
  // Optional route-identity linkage for attempt correlation (CL-09 consumes it). The slot
  // resolves to null unless an opt-in subsystem registered a linker, so an install without
  // routing profiles does no work here and loads no additional module. The non-throwing
  // guarantee lives in the slot helper.
  if (logCtx.activeAttempt && !logCtx.activeAttempt.labRouteSubjectId) {
    const passiveSubjectId = resolvePassiveRouteSubjectId(
      config,
      route.providerName,
      route.modelId,
      adapterProvider,
      inboundWire,
      adapter.name,
    );
    if (passiveSubjectId) logCtx.activeAttempt.labRouteSubjectId = passiveSubjectId;
  }
  const isPassthrough = "passthrough" in adapter && !!adapter.passthrough;

  const rawInput = (parsed._rawBody as { input?: unknown }).input;
  if (!isPassthrough && Array.isArray(rawInput) && rawInput.some(
    item => item !== null && typeof item === "object" && item.type === "computer_call_output",
  )) {
    return markProxyError(formatErrorResponse(
      400,
      "invalid_request_error",
      "computer_call_output requires a Responses passthrough route; send screenshots as user input_image content on translated routes.",
    ));
  }

  // Freeze the request ceiling before any 429 writes cooldowns. Selection still reads
  // live eligibility on every hop; cooled accounts cannot shorten this request's allowance.
  // The snapshot is clamped: a larger roster must not raise one request's hops or sends.
  const fundingAccountId = deferPhysicalAttribution && isGenericFailoverProvider(route.providerName, route.provider)
    ? servingOAuthSnapshot?.accountId : genericFailoverAccountId;
  const genericRosterSize = fundingAccountId ? new Set([
    fundingAccountId,
    ...eligibleFailoverAccounts(route.providerName, Date.now(), classifyModelFamilyForQuota(route.providerName, route.modelId)),
  ]).size : 0;
  const fundedAccounts = Math.min(genericRosterSize, GENERIC_OAUTH_MAX_ACCOUNTS_PER_REQUEST);
  const genericFailoverLimit = Math.max(GENERIC_OAUTH_MAX_FAILOVERS_PER_REQUEST, fundedAccounts - 1);
  const anthropicRosterSize = anthropicRouting && anthropicPoolAccountId ? new Set([
    anthropicPoolAccountId,
    ...anthropicRouting.getEligibleAnthropicAccounts(Date.now(), route.modelId),
  ]).size : 0;
  const anthropicFundedAccounts = Math.min(anthropicRosterSize, GENERIC_OAUTH_MAX_ACCOUNTS_PER_REQUEST);
  const anthropicFailoverLimit = Math.max(ANTHROPIC_POOL_MAX_FAILOVERS_PER_REQUEST, anthropicFundedAccounts - 1);
  const anthropicProvenWindowFailoverLimit = computeAnthropicProvenWindowFailoverLimit(anthropicRosterSize, anthropicFailoverLimit);
  if (fundingAccountId || anthropicPoolAccountId) {
    expandInferenceOAuthSendBudget(options.sendBudget, Math.max(fundedAccounts, anthropicFundedAccounts));
  } else if (isPassthrough && !options.comboAttempt && isCanonicalOpenAiForwardProvider(route.provider)) {
    const policy = transientRetryPolicyFor(route.provider);
    if (policy) fundChatGptRetryAttempts(options.sendBudget, policy.attempts);
  }

  const triedAnthropicAccountIds = new Set<string>();
  return {
    genericFailoverLimit, anthropicFailoverLimit, anthropicProvenWindowFailoverLimit,
    get triedKeyPoolKeys() { return triedKeyPoolKeys; },
    get triedAnthropicAccountIds() { return triedAnthropicAccountIds; },
    isOAuth401ReplayProvider,
    get sentOAuthSnapshot(): OAuthAccessSnapshot | undefined {
      return sentOAuthSnapshot;
    },
    set sentOAuthSnapshot(value: OAuthAccessSnapshot | undefined) {
      sentOAuthSnapshot = value;
    },
    get replayOAuthCredentialSnapshot(): Pick<OAuthAccessSnapshot, "accountId" | "generation"> | undefined {
      return replayOAuthCredentialSnapshot;
    },
    set replayOAuthCredentialSnapshot(value: Pick<OAuthAccessSnapshot, "accountId" | "generation"> | undefined) {
      replayOAuthCredentialSnapshot = value;
    },
    get anthropicRouteDecision(): AnthropicRouteDecision | null { return anthropicRouteDecision; },
    get anthropicInstance() { return anthropicInstance; },
    currentAnthropicRouteDecision,
    get anthropicPoolAccountId(): string | null {
      return anthropicPoolAccountId;
    },
    set anthropicPoolAccountId(value: string | null) {
      anthropicPoolAccountId = value;
    },
    get anthropicPoolFailovers(): typeof anthropicPoolFailovers {
      return anthropicPoolFailovers;
    },
    set anthropicPoolFailovers(value: typeof anthropicPoolFailovers) {
      anthropicPoolFailovers = value;
    },
    get genericFailoverAccountId(): string | null {
      return genericFailoverAccountId;
    },
    set genericFailoverAccountId(value: string | null) {
      genericFailoverAccountId = value;
    },
    get genericFailovers(): typeof genericFailovers {
      return genericFailovers;
    },
    set genericFailovers(value: typeof genericFailovers) {
      genericFailovers = value;
    },
    get oauth401ReplayAttempted(): boolean { return oauth401ReplayAttempted; },
    set oauth401ReplayAttempted(value: boolean) { oauth401ReplayAttempted = value; },
    get adapter(): ProviderAdapter {
      return adapter;
    },
    set adapter(value: ProviderAdapter) {
      adapter = value;
    },
    get activeAdapter(): ProviderAdapter {
      return activeAdapter;
    },
    set activeAdapter(value: ProviderAdapter) {
      activeAdapter = value;
    },
    get runTurnAdapter(): ProviderAdapter {
      return runTurnAdapter;
    },
    set runTurnAdapter(value: ProviderAdapter) {
      runTurnAdapter = value;
    },
    get sameTargetRequest(): AdapterRequest | undefined {
      return sameTargetRequest;
    },
    set sameTargetRequest(value: AdapterRequest | undefined) {
      sameTargetRequest = value;
    },
    get sameTargetParsed(): OcxParsedRequest | undefined {
      return sameTargetParsed;
    },
    set sameTargetParsed(value: OcxParsedRequest | undefined) {
      sameTargetParsed = value;
    },
    get sameTargetToken(): typeof sameTargetToken {
      return sameTargetToken;
    },
    set sameTargetToken(value: typeof sameTargetToken) {
      sameTargetToken = value;
    },
    get transportToken(): typeof transportToken {
      return transportToken;
    },
    set transportToken(value: typeof transportToken) {
      transportToken = value;
    },
    get imageTierBias(): typeof imageTierBias {
      return imageTierBias;
    },
    set imageTierBias(value: typeof imageTierBias) {
      imageTierBias = value;
    },
    invalidateSameTargetRequest,
    requestBindings,
    adapterBindings,
    commitResolvedOAuthSelection,
    refreshResolvedOAuthSelection,
    get passiveQuotaWriterGeneration(): number { return passiveQuotaWriterGeneration; },
    applyFailoverSnapshot,
    selectionIsCurrent,
    resolveSelectionAdapter,
    // Optional preflight sees the same effective wire as the first physical builder.
    initialAdapterProvider: adapterProvider,
    get hostedAdvisorSpendGuard() { return hostedAdvisorSpendGuard; },
    set hostedAdvisorSpendGuard(guard: typeof hostedAdvisorSpendGuard) { hostedAdvisorSpendGuard = guard; },
    resolveCopilotSelection,
    copilotRefusalResponse,
    isCurrentInferenceResponse,
    refreshRunTurnAdapter,
    oauthDispatch,
    pinAnthropicImageRecovery: (response: Response): AnthropicImageRecoveryPin | undefined => {
      const pin = imageRefusals.get(response);
      return pin && capturedImagePins.has(pin) && pin.isCurrent() ? pin : undefined;
    },
    noteRoutedAttemptSend,
    createCredentialReplayAttempt,
    commitRunTurnAttemptSend,
    commitAdapterAttemptSend,
    get credentialReplayHandoff() { return credentialReplayHandoff; },
    set credentialReplayHandoff(value: typeof credentialReplayHandoff) { credentialReplayHandoff = value; },
    attemptSendDeferred,
    deferPhysicalAttribution,
    commitKeyAttemptSend,
    recoverAutoPausedSelection,
    bindKeyUsageFromBridge,
    noteAttemptMissingCharge,
    trackGuardedOAuthAttemptUsage,
    anthropicSessionKey,
    isPassthrough,
  };
}

export type ResponsesTransport = Exclude<Awaited<ReturnType<typeof prepareResponsesTransport>>, Response>;
