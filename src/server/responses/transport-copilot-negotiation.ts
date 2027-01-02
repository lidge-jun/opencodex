import { formatErrorResponse } from "../../bridge";
import type { AdapterRequest, ProviderAdapter } from "../../adapters/base";
import { renameRoutedIdentityInContext } from "../../adapters/identity";
import { markProxyError } from "../../lib/client-error-body";
import { assertModelNotDenied, ModelDeniedError, modelDeniedResponse, projectModelDeniedLog } from "../../lib/denied-models";
import { clientFacingModelText } from "../../lib/error-destination";
import { formatClientRetryAfter } from "../../lib/client-retry-after";
import { redactSecretString } from "../../lib/redact";
import { errorDestinationText, providerErrorDestinationLabel } from "../../lib/upstream-retry";
import { getValidAccessTokenSnapshot, isRetryableOAuthRefreshRefusal, OAuthAccountPausedError, OAuthLoginRequiredError, publicOAuthAuthenticationErrorMessage, publicOAuthErrorPresentation, UnsupportedOAuthProviderError, type OAuthAccessSnapshot } from "../../oauth";
import { classifyModelFamilyForQuota } from "../../oauth/account-quota-rank";
import type { AnthropicRouteDecision } from "../../oauth/anthropic-model-routes";
import { anthropicProvenWindowFailoverLimit as computeAnthropicProvenWindowFailoverLimit } from "../../oauth/anthropic-rate-limit-policy";
import { ANTHROPIC_POOL_MAX_FAILOVERS_PER_REQUEST } from "../../oauth/anthropic-routing";
import { eligibleFailoverAccounts, GENERIC_OAUTH_MAX_ACCOUNTS_PER_REQUEST, GENERIC_OAUTH_MAX_FAILOVERS_PER_REQUEST, isGenericFailoverProvider } from "../../oauth/generic-account-failover";
import { resolveCopilotApiBaseUrl } from "../../oauth/github-copilot";
import { tryKiroAlternateAfterTerminalRefresh } from "../../oauth/kiro-terminal-failover";
import { credentialGeneration, getAccountCredentialWithStatus, type captureOAuthAccountSelection } from "../../oauth/store";
import type { configuredAnthropicInstance } from "../../providers/anthropic-instance";
import { CopilotAutoHttpError, CopilotNamedModelUnavailableError, resolveCopilotAuto } from "../../providers/github-copilot-auto";
import { transientRetryPolicyFor } from "../../providers/key-failover";
import { stampApiKeyAccountLabel, stampOAuthAccountLabel } from "../../providers/label";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { registerProviderResponseProvenance } from "../../providers/request-pacing";
import { resolveProviderTransport } from "../../providers/xai-transport";
import { captureRouteStaticPolicy } from "../../router";
import type { OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../types";
import type { AttemptRecoveryKind } from "../../usage/log";
import { resolveWireProtocolOverride } from "../adapter-resolve";
import { AdmissionModelDeniedError, admissionModelDeniedResponse, assertRouteAllowedByScope, projectAdmissionModelDeniedLog } from "../admission-model-scope";
import { expandInferenceOAuthSendBudget, fundChatGptRetryAttempts } from "../inference/context";
import type { RequestLogContext } from "../request-log";
import type { AnthropicImageRecoveryPin } from "./anthropic-image-context";
import { clientCancelledResponse } from "./core-errors";
import { applyReasoningDisplayPolicy } from "./core-normalize";
import type { HandleResponsesOptions } from "./core-options";
import { assertMandatoryToolChoice, refuseMandatoryToolChoice } from "./mandatory-tool-choice";
import { HostedAdvisorSpendRefusal, MandatoryToolChoiceUnavailableError, PolicyCandidateUnavailableError, policyCandidateRefusalResponse } from "./policy-request-scope";
import type { PreparedResponsesRequest } from "./request-prepare";

export type CopilotInferenceReceipt = {
  attempt: NonNullable<RequestLogContext["activeAttempt"]>;
  ordinal: number;
  sendCount: number;
};

export const copilotInferenceReceipts = new WeakMap<Response, CopilotInferenceReceipt>();
registerProviderResponseProvenance(copilotInferenceReceipts);

/** Return a renewed Chat wire to the native owner before sending inference. */
export class CopilotAutoAdapterHandoff extends Error {
  constructor(readonly adapter: ProviderAdapter) {
    super("Copilot Auto dispatch requires the Chat adapter");
  }
}

export type ImageDispatchPin = { current(): boolean; matches(target: string, headers: Headers): boolean };
export const imageRefusals = new WeakMap<Response, AnthropicImageRecoveryPin | null>();
registerProviderResponseProvenance(imageRefusals);

export type DispatchBinding =
  | { kind: "oauth"; selection: NonNullable<ReturnType<typeof captureOAuthAccountSelection>>; snapshot: OAuthAccessSnapshot }
  | { kind: "api-key"; provider: OcxProviderConfig };

export interface TransportMutableState {
  copilotCandidate?: { model: string; adapter: string; accountLogLabel?: string };
  sentOAuthSnapshot?: OAuthAccessSnapshot;
  oauth401ReplayAttempted: boolean;
  replayOAuthCredentialSnapshot?: Pick<OAuthAccessSnapshot, "accountId" | "generation">;
  anthropicPoolAccountId: string | null;
  anthropicPoolFailovers: number;
  anthropicRouteDecision: AnthropicRouteDecision | null;
  genericFailoverAccountId: string | null;
  genericFailovers: number;
  oauthSelection: ReturnType<typeof captureOAuthAccountSelection>;
  servingOAuthSnapshot?: OAuthAccessSnapshot;
  hostedAdvisorSpendGuard?: (request: OcxParsedRequest, provider: OcxProviderConfig, finalRefusal?: HostedAdvisorSpendRefusal) => void;
  hostedAdvisorCredentialWithheld: boolean;
  adapter?: ProviderAdapter;
  activeAdapter?: ProviderAdapter;
  runTurnAdapter?: ProviderAdapter;
  sameTargetRequest?: AdapterRequest;
  sameTargetParsed?: OcxParsedRequest;
  sameTargetToken: number;
  transportToken: number;
  imageTierBias: number;
  passiveQuotaWriterGeneration: number;
  copilotSessionExpiresAt: number;
  copilotNegotiationRefreshed: boolean;
  copilotAutoAdapter?: OcxProviderConfig["adapter"];
  copilotConfiguredWire?: { adapter: OcxProviderConfig["adapter"]; responsesPath?: string; chatCompletionsPath?: string; apiVersion?: string };
  credentialReplayHandoff?: (request: AdapterRequest, adapter: string, transportRecovery?: AttemptRecoveryKind) => void;
  guardedOAuthAttemptOrdinal?: number;
  pendingKeySend?: { estimate: number | undefined; recovery?: AttemptRecoveryKind };
}

export function mapCopilotRefusalResponse(
  error: unknown,
  logCtx: RequestLogContext,
  options: HandleResponsesOptions,
): Response | undefined {
  if (error instanceof ModelDeniedError) return modelDeniedResponse(projectModelDeniedLog(error, logCtx));
  if (error instanceof AdmissionModelDeniedError) return admissionModelDeniedResponse(projectAdmissionModelDeniedLog(error, logCtx));
  if (error instanceof PolicyCandidateUnavailableError) {
    if (options.comboAttempt || options.policyRequestScope?.eligibility) return policyCandidateRefusalResponse(error);
    return refuseMandatoryToolChoice(logCtx, options, error instanceof MandatoryToolChoiceUnavailableError ? error.claudeModel : undefined);
  }
  if (error instanceof CopilotNamedModelUnavailableError) return options.providerPersistent?.decline({ logCtx }, error.message);
  if (!(error instanceof CopilotAutoHttpError) || ![401, 403, 429].includes(error.status)) return undefined;
  const response = markProxyError(formatErrorResponse(error.status, error.status === 429 ? "rate_limit_error" : "authentication_error", error.message), "copilot");
  const advice = formatClientRetryAfter(error.retryAfter);
  if (advice !== undefined) response.headers.set("retry-after", advice);
  return response;
}

function copilotNegotiationBase(state: TransportMutableState, provider: OcxProviderConfig): OcxProviderConfig {
  if (!state.copilotConfiguredWire) return provider;
  const headers = new Headers(provider.headers);
  headers.delete("Copilot-Session-Token");
  if (state.copilotConfiguredWire.apiVersion === undefined) headers.delete("X-GitHub-Api-Version");
  else headers.set("X-GitHub-Api-Version", state.copilotConfiguredWire.apiVersion);
  const base: OcxProviderConfig = { ...provider, adapter: state.copilotConfiguredWire.adapter, headers: Object.fromEntries(headers) };
  if (state.copilotConfiguredWire.responsesPath === undefined) delete base.responsesPath; else base.responsesPath = state.copilotConfiguredWire.responsesPath;
  if (state.copilotConfiguredWire.chatCompletionsPath === undefined) delete base.chatCompletionsPath; else base.chatCompletionsPath = state.copilotConfiguredWire.chatCompletionsPath;
  return base;
}

export async function negotiateCopilotSelection(args: {
  config: OcxConfig;
  logCtx: RequestLogContext;
  options: HandleResponsesOptions;
  req: Request;
  requestState: Pick<PreparedResponsesRequest, "route" | "parsed" | "inboundWire" | "inboundSelector" | "admissionScope">;
  state: TransportMutableState;
  copilotRequestedModel: string;
  requestParsed: OcxParsedRequest;
  insideDispatch: boolean;
  candidateProvider: OcxProviderConfig;
  selectionIsCurrent: (binding: DispatchBinding | undefined) => boolean;
  refreshResolvedOAuthSelection: (sent: OAuthAccessSnapshot) => Promise<OAuthAccessSnapshot>;
}): Promise<void> {
  const { config, logCtx, options, req, requestState, state, copilotRequestedModel, requestParsed, insideDispatch, candidateProvider } = args;
  const { route, parsed, inboundWire } = requestState;
  if (route.providerName !== "github-copilot" || candidateProvider.authMode === "forward") { route.provider = candidateProvider; return; }
  let provider = candidateProvider;
  state.copilotConfiguredWire ??= {
    adapter: provider.adapter, responsesPath: provider.responsesPath, chatCompletionsPath: provider.chatCompletionsPath,
    apiVersion: new Headers(provider.headers).get("X-GitHub-Api-Version") ?? undefined,
  };
  const negotiate = () => {
    const binding: DispatchBinding = state.oauthSelection && state.servingOAuthSnapshot
      ? { kind: "oauth", selection: { ...state.oauthSelection }, snapshot: state.servingOAuthSnapshot }
      : { kind: "api-key", provider: { ...provider } };
    return resolveCopilotAuto(copilotNegotiationBase(state, provider), copilotRequestedModel, requestParsed, options.abortSignal ?? req.signal, () => args.selectionIsCurrent(binding), !insideDispatch, !options.providerPersistent);
  };
  let selected: Awaited<ReturnType<typeof resolveCopilotAuto>>;
  try { selected = await negotiate(); }
  catch (error) {
    if (!(error instanceof CopilotAutoHttpError) || error.status !== 401 || state.copilotNegotiationRefreshed || state.oauth401ReplayAttempted || provider.authMode !== "oauth" || !state.servingOAuthSnapshot) throw error;
    state.copilotNegotiationRefreshed = true;
    const refreshed = await args.refreshResolvedOAuthSelection(state.servingOAuthSnapshot);
    provider = resolveProviderTransport(route.providerName, { ...provider, apiKey: refreshed.accessToken }, parsed.options.promptCacheKey, resolveCopilotApiBaseUrl(refreshed.apiBaseUrl));
    selected = await negotiate();
  }
  assertRouteAllowedByScope(requestState.admissionScope, requestState.inboundSelector, { providerName: route.providerName, modelId: selected.modelId });
  assertModelNotDenied(config.deniedModels, clientFacingModelText(requestState.inboundSelector), { providerName: route.providerName, modelId: selected.modelId });
  const staticPolicy = captureRouteStaticPolicy(route.providerName, selected.modelId, selected.provider, route.staticPolicy.effectiveAlias, inboundWire);
  const autoAdapter = selected.auto ? selected.provider.adapter : undefined;
  const negotiatedWire = autoAdapter === undefined
    ? resolveWireProtocolOverride(route.providerName, selected.modelId, selected.provider, inboundWire, staticPolicy)
    : { ...selected.provider, adapter: autoAdapter };
  assertMandatoryToolChoice({ parsed: requestParsed, provider: negotiatedWire, modelId: selected.modelId, config, req, options, logCtx });
  state.copilotSessionExpiresAt = selected.expiresAt ?? Infinity;
  route.provider = selected.provider;
  route.modelId = selected.modelId;
  route.staticPolicy = staticPolicy;
  state.copilotAutoAdapter = autoAdapter;
  for (const target of new Set([parsed, requestParsed])) {
    target.modelId = selected.modelId;
    applyReasoningDisplayPolicy(target, negotiatedWire, inboundWire);
    if (target._rawBody && typeof target._rawBody === "object") (target._rawBody as { model?: string }).model = selected.modelId;
    target.context = renameRoutedIdentityInContext(target.context, selected.modelId);
  }
  const identity: { accountLogLabel?: string } = {};
  stampApiKeyAccountLabel(identity, route.providerName, route.provider);
  stampOAuthAccountLabel(identity, route.providerName, route.provider, state.servingOAuthSnapshot?.accountId);
  state.copilotCandidate = { model: selected.modelId, adapter: negotiatedWire.adapter, ...identity };
  if (state.servingOAuthSnapshot) {
    state.genericFailoverAccountId = state.servingOAuthSnapshot.accountId;
    state.sentOAuthSnapshot = state.servingOAuthSnapshot;
    state.replayOAuthCredentialSnapshot = { accountId: state.servingOAuthSnapshot.accountId, generation: state.servingOAuthSnapshot.generation };
  }
}

export function mapInitialOAuthError(err: unknown, providerName: string, options: HandleResponsesOptions, req: Request): Response {
  if (err instanceof UnsupportedOAuthProviderError) {
    const safeProviderName = redactSecretString(errorDestinationText(providerErrorDestinationLabel(providerName)));
    return markProxyError(formatErrorResponse(400, "invalid_request_error", `${redactSecretString(err.message)}. Remove or reconfigure provider '${safeProviderName}' in the OpenCodex configuration.`), "config");
  }
  if (isRetryableOAuthRefreshRefusal(err, providerName)) {
    return options.abortSignal?.aborted || req.signal.aborted ? clientCancelledResponse()
      : markProxyError(formatErrorResponse(503, "server_error", publicOAuthAuthenticationErrorMessage(err), { retryAfter: "1" }));
  }
  if (err instanceof OAuthAccountPausedError) return markProxyError(formatErrorResponse(403, "permission_error", publicOAuthAuthenticationErrorMessage(err)), publicOAuthErrorPresentation(err));
  return markProxyError(formatErrorResponse(401, "authentication_error", publicOAuthAuthenticationErrorMessage(err)), publicOAuthErrorPresentation(err));
}

export function resolveTransportFailoverLimits(args: {
  options: HandleResponsesOptions;
  route: PreparedResponsesRequest["route"];
  state: TransportMutableState;
  getEligibleAnthropicAccounts?: (now: number, modelId: string) => readonly string[];
  deferPhysicalAttribution: boolean;
  isPassthrough: boolean;
}) {
  const { options, route, state, getEligibleAnthropicAccounts, deferPhysicalAttribution, isPassthrough } = args;
  const fundingAccountId = deferPhysicalAttribution && isGenericFailoverProvider(route.providerName, route.provider) ? state.servingOAuthSnapshot?.accountId : state.genericFailoverAccountId;
  const genericRosterSize = fundingAccountId ? new Set([fundingAccountId, ...eligibleFailoverAccounts(route.providerName, Date.now(), classifyModelFamilyForQuota(route.providerName, route.modelId))]).size : 0;
  const fundedAccounts = Math.min(genericRosterSize, GENERIC_OAUTH_MAX_ACCOUNTS_PER_REQUEST);
  const genericFailoverLimit = Math.max(GENERIC_OAUTH_MAX_FAILOVERS_PER_REQUEST, fundedAccounts - 1);
  const anthropicRosterSize = getEligibleAnthropicAccounts && state.anthropicPoolAccountId ? new Set([state.anthropicPoolAccountId, ...getEligibleAnthropicAccounts(Date.now(), route.modelId)]).size : 0;
  const anthropicFundedAccounts = Math.min(anthropicRosterSize, GENERIC_OAUTH_MAX_ACCOUNTS_PER_REQUEST);
  const anthropicFailoverLimit = Math.max(ANTHROPIC_POOL_MAX_FAILOVERS_PER_REQUEST, anthropicFundedAccounts - 1);
  const anthropicProvenWindowFailoverLimit = computeAnthropicProvenWindowFailoverLimit(anthropicRosterSize, anthropicFailoverLimit);
  if (fundingAccountId || state.anthropicPoolAccountId) {
    expandInferenceOAuthSendBudget(options.sendBudget, Math.max(fundedAccounts, anthropicFundedAccounts));
  } else if (isPassthrough && !options.comboAttempt && isCanonicalOpenAiForwardProvider(route.provider)) {
    const policy = transientRetryPolicyFor(route.provider);
    if (policy) fundChatGptRetryAttempts(options.sendBudget, policy.attempts);
  }
  return { genericFailoverLimit, anthropicFailoverLimit, anthropicProvenWindowFailoverLimit };
}

export async function resolveDefaultOAuthTokenSnapshot(args: {
  config: OcxConfig;
  route: PreparedResponsesRequest["route"];
  state: TransportMutableState;
  anthropicInstance: ReturnType<typeof configuredAnthropicInstance>;
  getAnthropicPoolAccessSnapshot?: (accountId: string) => Promise<OAuthAccessSnapshot>;
}): Promise<{ resolved: OAuthAccessSnapshot; safetyAlternateId: string | null }> {
  const { config, route, state, anthropicInstance, getAnthropicPoolAccessSnapshot } = args;
  const failedId = route.providerName === "kiro" ? state.oauthSelection?.accountId : undefined;
  const failedRow = failedId ? getAccountCredentialWithStatus("kiro", failedId) : null;
  const failedGeneration = failedRow ? credentialGeneration(failedRow.credential) : undefined;
  try {
    if (anthropicInstance === "anthropic2") {
      const accountId = state.oauthSelection?.accountId;
      if (!accountId) throw new OAuthLoginRequiredError(anthropicInstance);
      return { resolved: await getAnthropicPoolAccessSnapshot!(accountId), safetyAlternateId: null };
    }
    return { resolved: await getValidAccessTokenSnapshot(route.providerName), safetyAlternateId: null };
  } catch (error) {
    if (route.providerName !== "kiro" || !(error instanceof OAuthLoginRequiredError) || !failedId || !failedGeneration) throw error;
    const alternate = await tryKiroAlternateAfterTerminalRefresh(config, failedId, failedGeneration);
    if (!alternate) throw error;
    return { resolved: alternate, safetyAlternateId: alternate.accountId };
  }
}
