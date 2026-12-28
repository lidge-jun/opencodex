import { applyJevQuotaPacing, createPacedDispatchGuard, createPacingDispatchObserver } from "./jev-quota-pacing-apply";
import { isCodexDaybreakAlias } from "./codex-daybreak-wire";
import { beginDaybreakObservation } from "../../usage/daybreak-program";
import { ContinuationReplayRequiredError } from "../../responses/continuation-replay-required";
import { clientFacingModelText } from "../../lib/error-destination";
import { recordSessionInspectorAdapterRequest } from "../../session-inspector/request-log-hook";
import { providerAffinityGenerationIsCurrent } from "../../providers/api-key-selection";
import { markProxyError } from "../../lib/client-error-body";
import { CodexInstallationIdUnavailableError } from "../../codex/installation-id";
import { continuationReplayRequiredResponse, passthroughBuildErrorResponse } from "./passthrough-build-error";
import { isOpenAiFlexCapacityResponse, recoverAutoPausedAccount, rotatePassthroughKeyOn429 } from "./passthrough-key-rotation";
import { createAutoPauseRefreshErrorMapper } from "./account-auto-pause-recovery";
import { physicalSendAccounting } from "./deferred-send-reporter";
import { adoptCodexWsStage, capturePassthroughAffinity, observePassthroughCodexModelDenial } from "./passthrough-observations";
import { spendLedgerStorageErrorResponse } from "./spend-storage-error";
import { requestPacingOverloadResponse } from "./pacing-overload";
import { recordDistributedResponseFailure } from "../../providers/api-key-response-ownership";
import { createSteeringSettingsNormalizer } from "./native-steering-policy";
import { nativeResponseControlEligible } from "./native-response-control";
import { resolveContextPrincipal } from "../auth-cors";
import { NativeInjectionReplay } from "./native-injection-replay";
import { NativeSteeringReplay } from "./native-steering-replay";
import type {
  ResponsesRequestContext,
  ResponsesAdmissionState,
  PassthroughAdmissionState,
} from "./core-options";
import type { PreparedResponsesRequest } from "./request-prepare";
import { CopilotAutoAdapterHandoff, type ResponsesTransport } from "./request-transport";
import type { ResponsesEffects } from "./response-effects";
import { transientSendCapFor, type ResponsesSendBudget } from "./request-send-budget";
import { renewMainQuotaDispatchForAttempt } from "../../codex/main-account-cache";
import { isCanonicalOpenAiForwardProvider, isOpenAiOperatedResponsesDestination } from "../../providers/openai-tiers";
import { isLocalUpstream } from "../../lib/local-upstream";
import { resolveConnectTimeoutMs } from "../../stall-timeout";
import { codexSafetyBufferingFilterOptions, createTerminalStatusTracker } from "../relay";
import { imageGenToolCallAliases } from "../responses-image-gen-repair";
import { rememberResponseState, isBodyNonPersistable } from "../../responses/state";
import {
  currentTurnWireToolCatalogBody,
  hasExplicitEmptyToolCatalog,
  hasExplicitWireToolCatalog,
  collectDeclaredWireToolNames,
  collectDeclaredBareWireToolNames,
  collectDeclaredBareCustomWireToolNames,
  collectDeclaredNamelessClientCallTypes,
  collectProviderExecutedCallTypes,
  undeclaredToolCallName,
  undeclaredToolCallNameInResponse,
  normalizeDefaultNamespaceInResponse,
} from "../responses-undeclared-tool-guard";
import { collectSelfNamedNamespaceScrubAuthorization } from "../responses-self-named-namespace-scrub";
import type { ProviderExecutedCallType } from "../responses-undeclared-tool-guard";
import {
  releaseCodexAuthContextProbeLease,
  unwrapUpstreamRetryEvidenceError,
  codexProbeLeaseId,
  codexProbeQuotaScope,
  codexTransientProbeGrant,
} from "../../codex/auth-context";
import { restoreRoutedNamespaceCalls } from "../../responses/namespace-tool-compat";
import { preSend } from "./pre-send";
import { restoreRoutedCustomCalls } from "../../responses/custom-tool-compat";
import { formatErrorResponse } from "../../bridge";
import { redactSecretString } from "../../lib/redact";
import {
  collectFunctionCallRepairSchemas,
  repairFunctionCallsInJson,
} from "../../responses/function-call-compat";
import { authorizedBareNamespaceToolAliases as authorizedBareNamespaceAliases } from "./bare-namespace-aliases";
import { outboundToolScope } from "./outbound-request-body";
import { hasResponsesSnapshotRepair, repairResponsesSnapshotJson } from "../responses-snapshot-repair";
import { backfillResponsesFieldsJson } from "./responses-field-backfill";
import type { AdapterRequest } from "../../adapters/base";
import { isXaiResponsesDestination, resolveProviderTransport } from "../../providers/xai-transport";
import { isXaiGrokOAuth } from "../../providers/xai-privacy-mode";
import { CODE_MODE_EXEC_TOOL_NAME } from "../../types";
import type { ResponsesTerminalStatus } from "../../bridge";
import { hasPassiveAccountQuota, recordPassiveAccountQuota } from "../../providers/quota";
import {
  isMuseSubscriptionUsagePayload,
  parseMuseSubscriptionUsage,
} from "../../providers/muse-subscription-usage";
import { restoreMuseToolNames } from "../../responses/muse-tool-name-alias";
import { restorePlaintextV2AgentMessageCalls } from "../../responses/plaintext-v2-agent-messages";
import {
  recordAdapterReasoning,
  recordAdapterTier,
  sealRequestAttemptIdentity,
  recordAttemptCredentialSource,
} from "../request-log";
import { noteAttemptRecoveryWithheld } from "../request-log";
import { credentialRecoveryStatus } from "../request-log-attempt-recovery";
import {
  upstreamHostHealthKey,
  normalizeUpstreamHostCircuitThreshold,
  disableUpstreamHostCircuitForKey,
  acquireUpstreamHostAdmission,
  resetUpstreamHostHealth,
  releaseUpstreamHostAdmission,
  recordUpstreamHostFailure,
} from "../../codex/upstream-host-health";
import {
  safeOriginLabel,
  fetchWithHeaderTimeout,
  providerFetch,
  safeHostLabel, codexWsAdmittedCaller,
} from "./fetch-helpers";
import { classifyPoolRecoveryDispatch } from "../../routing/probe-lease";
import { anthropicPoolCooldownResponse, clientCancelledResponse } from "./core-errors";
import { projectXaiResetRefusal } from "./non-replayable-error";
import {
  upstreamHostCircuitOpenResponse,
  usesCodexForwardPoolAuth,
  codexWsQuotaObserver,
  CODEX_POOL_TRAVERSAL_ADMISSION_MS,
  rotateCodexPoolOnRefusals,
  PoolPreOutputRefusals,
  subscriptionPreOutputRefusalHold,
  codexPoolAccountRoute,
} from "./core-codex-account";
import { CodexWsCooldownTurn } from "./codex-ws-cooldown";
import { codexAuthContextLogLabel } from "../../codex/account-label";
import { codexWsSocketDeathStage, isCodexWsUpstreamResponse } from "./codex-ws-wire";
import { codexWsReceiptMode, capturePhysicalSendRecovery } from "./codex-ws-send-accounting";
import { linkAbortSignal } from "./core-lifetime";
import type { CodexAuthContext } from "../../codex/auth-context";
import { checkOutboundBodySize, describeOutboundBodyRefusal } from "./outbound-body-guard";
import { streamingContextOverflowResponse } from "./context-overflow";
import {
  SendBudgetExhaustedError, errorDestinationLabel,
  fetchWithTransientRetry,
  applyUpstreamRecoveryInit,
  isNonReplayableResponse, isAutomaticReplayBlocked, isReplayRefusalResponse, hasUpstreamReplayRefusal, replayRefusalBodyCode,
  isConnectionResetError,
  settleOperatorReplacement,
  refetchAfterProtocolSafeReset,
  replayRefusalResponse,
  retainPacedRetryResponse,
  prepareSameTarget429Wait,
  sleepWithAbort,
} from "../../lib/upstream-retry";
import { mapCodexAuthContextErrorToResponse } from "./codex-auth-error";
import { classifyTransportFailureKind, transportErrorCode } from "../../lib/upstream-reachability";
import { captureAccountAutoPauseAttempt, wasAccountAutoPaused, wasPermanentAccountRefusal } from "../../oauth/account-auto-pause";
import { codexFailureWindowOutcomeMeta, recordCodexUpstreamOutcome } from "../../codex/routing";
import { describeUpstreamConnectFailure } from "./upstream-error";
import { createProviderOfflineResendWait } from "../../lib/offline-resend";
import type { OpaqueBlobRecoveryGuard } from "./core-opaque-recovery";
import {
  rateLimitRetryPolicyFor,
  rateLimitRetryDelayMs,
  transientRetryPolicyFor,
} from "../../providers/key-failover";
import type { AttemptRecoveryKind } from "../../usage/log";
import { resolveWireProtocolOverride } from "../adapter-resolve";
import { notePool401, readPool401, refreshPoolForwardAuth, refreshNativeMainForwardAuth, withClaudeNativeSession } from "./core-auth";
import { bindRouteReasoningReplayScope } from "./core-replay";
import type { OAuthAccessSnapshot } from "../../oauth";
import { publicOAuthErrorPresentation, OAuthAccountPausedError, OAuthLoginRequiredError, isRetryableOAuthRefreshRefusal, publicOAuthAuthenticationErrorMessage } from "../../oauth";
import { AnthropicAccountCooldownError } from "../../oauth/anthropic-routing";
import { resolveCopilotApiBaseUrl } from "../../oauth/github-copilot";
import {
  hasEligibleGenericOAuthFailoverTarget,
  isGenericOAuthFailoverEnabled,
  rotateGenericOAuthAccountOn429,
  failoverAccountSnapshot,
} from "../../oauth/generic-account-failover";
import { ACCOUNT_GATED_NATIVE_OPENAI_MODELS } from "../../codex/catalog/native-models";
import {
  attemptOpaqueBlobRecovery,
  isEncryptedFunctionOutputRejection, retainedReasoningStreamCandidate, retainedReasoningStreamRejection,
  outboundResponsesBodyCarriesEncryptedFunctionOutput,
  resetStreamedOpaqueBlobLogContext,
  rememberVetoedReasoningCiphertextRejection,
  consoleGoUploadRejectionBody,
  CONSOLE_GO_UPLOAD_RETRY_DELAY_MS,
  refusedReasoningEffortDowngrade, withRawBodyReasoningEffort,
} from "./core-opaque-recovery";
import type { RequestLogContext } from "../request-log";
import { preflightComboStreamResponse } from "./combo-stream-preflight";
import { captureCurrentPhysicalSendUsage } from "../../lib/request-execution-budget";
import { failedTerminalUsage } from "../request-log-payload";
import type { RequestFailureStage } from "../../lib/request-failure-model";
import {
  ambiguousResendAllowanceFor, ambiguousResendAuthorizer, UnsafePhysicalReplacement,
} from "./reset-replay";
import { createNativeReplayGuard } from "./native-replay-guard";
import { upstreamErrorMessageFromPayload, ENCRYPTED_FUNCTION_OUTPUT_REJECTION } from "../../lib/errors";
import { isTransientConsoleGoUploadRejection } from "../../providers/opencode-zen-rate-limit";
import { unboundPoolSpendRefusalResponse } from "../workflow-refusal";
import { createNativeContinuationDispatch } from "./native-continuation-send";
import {
  attachInheritedConfigurationUpdateReasoning,
  bindConfigurationUpdateEffortScope,
  buildPassthroughConfigurationUpdateEffortScope,
  rememberConfigurationUpdateEffortForLog,
  rememberInspectedConfigurationUpdateEffort,
} from "./configuration-update-effort";
import { guardPassthroughCompletion, isResetReplacementStream, parseOutboundRequestBody, selectPassthroughResetResponse } from "./passthrough-completion";

/** Transfer an uncommitted Copilot exchange to the existing translated pipeline without new admission. */
export interface PassthroughAdapterHandoff { kind: "adapter-handoff" }

/** Prepares and recovers one native Responses exchange before client commitment. */
export async function preparePassthroughExchange(
  requestContext: Pick<ResponsesRequestContext, "config" | "logCtx" | "options" | "req">,
  admissionState: ResponsesAdmissionState,
  nativeHostState: PassthroughAdmissionState,
  requestState: Pick<
    PreparedResponsesRequest,
    | "route"
    | "toolBridgeMaps"
    | "parsed"
    | "translatorBudget"
    | "responseStateOptions"
    | "selectedForwardHeaders"
    | "clientRequestedStream"
    | "inboundWire"
    | "clientDeclaredEmptyToolCatalog"
    | "substituteMainCredential"
    | "callerAuthHeaders"
    | "subagentFallbackAccountId"
  >,
  transportState: Pick<
    ResponsesTransport,
    | "adapter"
    | "genericFailoverAccountId"
    | "passiveQuotaWriterGeneration"
    | "oauthDispatch"
    | "recoverAutoPausedSelection"
    | "resolveSelectionAdapter"
    | "resolveCopilotSelection"
    | "copilotRefusalResponse"
    | "oauth401ReplayAttempted"
    | "activeAdapter"
    | "runTurnAdapter"
    | "invalidateSameTargetRequest"
    | "isOAuth401ReplayProvider"
    | "sentOAuthSnapshot"
    | "refreshResolvedOAuthSelection"
    | "replayOAuthCredentialSnapshot"
    | "genericFailovers"
    | "genericFailoverLimit"
    | "applyFailoverSnapshot"
    | "noteRoutedAttemptSend" | "createCredentialReplayAttempt" | "credentialReplayHandoff" | "deferPhysicalAttribution"
    | "selectionIsCurrent"
    | "requestBindings"
  >,
  responseEffects: Pick<
    ResponsesEffects,
    | "refreshRequestToolAliases"
    | "routedMuseToolNameAliases"
    | "plaintextV2AgentMessageToolNames"
    | "routedNamespaceToolAliases"
    | "plaintextV2AgentMessageAliasedToolNames"
    | "notifyResponseComplete"
  >,
  sendBudgetState: Pick<
    ResponsesSendBudget,
    | "remainingTransientSendBudget"
    | "noteTransientSends"
    | "transientSendReporter"
    | "continuationSendReporter"
    | "recoverySendAllowance"
    | "recoveryClassFor"
    | "sendBudgetExhausted"
    | "claimAmbiguousResend"
    | "ambiguousResendSpent"
    | "reserveCredentialHop"
    | "pendingHopPermit"
    | "workflowRootId"
    | "sendsUsed"
    | "targetSendsUsed"
    | "compactHandoffSendCeiling"
    | "noteTargetSends"
    | "initialSendAllowance"
    | "noteInitialDispatch"
    | "adapterSendBudget"
  >,
) {
  const { config, logCtx, options, req } = requestContext;
  // Read at each physical send: failover may move this request to another pool account.
  const accountRoute = () => codexPoolAccountRoute(config, admissionState.authCtx);
  const codexWsCaller = codexWsAdmittedCaller(options.replayPrincipal, () => resolveContextPrincipal(req, config, options.admission));
  const codexWsCooldown = new CodexWsCooldownTurn(codexWsCaller);
  const {
    route,
    toolBridgeMaps,
    parsed,
    translatorBudget,
    responseStateOptions,
    clientRequestedStream,
    inboundWire,
    clientDeclaredEmptyToolCatalog,
    substituteMainCredential,
    callerAuthHeaders,
  } = requestState;
  const {
    passiveQuotaWriterGeneration,
    oauthDispatch,
    resolveSelectionAdapter,
    resolveCopilotSelection,
    copilotRefusalResponse,
    isOAuth401ReplayProvider,
    refreshResolvedOAuthSelection,
    applyFailoverSnapshot,
  } = transportState;
  const { refreshRequestToolAliases, notifyResponseComplete } = responseEffects;
  const {
    remainingTransientSendBudget,
    noteTransientSends,
    transientSendReporter,
    recoverySendAllowance,
    recoveryClassFor,
    sendBudgetExhausted,
    claimAmbiguousResend,
    reserveCredentialHop,
    workflowRootId,
  } = sendBudgetState;

    const codexSafetyBufferingOptions = isCanonicalOpenAiForwardProvider(route.provider)
      ? codexSafetyBufferingFilterOptions(config)
      : undefined;
    // The canonical ChatGPT adapter coerces only its final outbound copy to `stream:true` so the
    // separately captured client preference can still select JSON delivery. Recovery runs before
    // delivery, though, and must classify the bytes the upstream was actually asked to send:
    // ChatGPT may omit Content-Type, so consulting `parsed.stream` here would mistake its SSE body
    // for non-streaming JSON and skip both opaque-state and safe-reset recovery.
    const upstreamRequestsStream = parsed.stream === true
      || isCanonicalOpenAiForwardProvider(route.provider);
    // A JSON client still needs the canonical destination's HTTP/SSE response so delivery can
    // validate and fold it. Letting the forced `stream:true` body select the WebSocket transport
    // bypasses manual HTTP redirects and can turn a real 3xx into a connect timeout.
    const canonicalBufferedJson = clientRequestedStream !== true
      && isCanonicalOpenAiForwardProvider(route.provider);
    const imageGenCallAliases = route.provider.authMode === "forward"
      ? new Map<string, { namespace: string; name: string }>()
      : imageGenToolCallAliases(toolBridgeMaps.toolNsMap, parsed._rawBody, translatorBudget);
    const routedCustomToolNames = new Set<string>();
    const routedCustomToolRepairNames = new Set<string>();
    const routedToolSearchNames = new Set<string>();
    // Local continuation cache for the ChatGPT passthrough. Codex WS turns chain with
    // previous_response_id, ocx converts them to internal HTTP requests, and the ChatGPT Codex
    // REST backend rejects the parameter — the adapter strips it in forward mode, so the ONLY
    // way a chained turn keeps its earlier context is the local replay expansion. Record
    // completed passthrough responses (force bypasses Codex's blanket store:false) so the next
    // turn's expansion hits. Never record a body whose own previous_response_id failed to
    // expand: its input is a delta, and storing it would replay a truncated conversation.
    // Compaction turns are excluded: _rawBody still carries the full pre-compaction history and
    // recording it would let a later expansion rehydrate the chain Codex just replaced.
    const passthroughRecordEligible = parsed._compactionRequest !== true
      && (!parsed.previousResponseId || parsed._previousResponseInputExpanded === true);
    const rememberPassthroughResponse = passthroughRecordEligible
      ? (response: { id?: unknown; output?: unknown; status?: unknown }) =>
        rememberResponseState(parsed._rawBody, response, undefined, responseStateOptions(true))
      : undefined;
    if (options.nativeControl && nativeResponseControlEligible(route.provider, options.nativeControl)
      && options.inboundTransport === "websocket" && !options.comboAttempt) {
      const body = parsed._rawBody as Record<string, unknown>;
      if (options.nativeControl.kind === "steering") {
        options.nativeControl.normalizeContinuation = createSteeringSettingsNormalizer(parsed, route, config, req.headers);
      }
      const Replay = options.nativeControl.kind === "injection" ? NativeInjectionReplay : NativeSteeringReplay;
      options.nativeControl.replayFactory = () => new Replay(body.input, (input, response) => {
        if (passthroughRecordEligible && !isBodyNonPersistable(body)) {
          rememberResponseState({ ...body, input }, response, undefined, responseStateOptions(true));
        }
      });
    }
    if (parsed.previousResponseId && !parsed._previousResponseInputExpanded) {
      console.warn(
        `[responses] previous_response_id ${parsed.previousResponseId} not found in local replay state `
        + `(model ${parsed.modelId}); forwarding without it — earlier turns may be missing from this request`,
      );
    }
    // Preserve the caller's readable catalog boundary before provider-specific normalization can
    // remove an unsupported final entry (for example xAI cached-only web search).
    const replayedInputPrefixLength = parsed._replayPrefixLen ?? 0;
    const clientToolAuthorizationBody = currentTurnWireToolCatalogBody(
      parsed._rawBody,
      replayedInputPrefixLength,
    );
    const selfNamedNamespaceScrubAuthorization = collectSelfNamedNamespaceScrubAuthorization(
      clientToolAuthorizationBody,
      toolBridgeMaps.bareCustomToolNames,
      toolBridgeMaps.bareFunctionToolNames,
    );
    const clientExplicitWireToolCatalog = hasExplicitWireToolCatalog(clientToolAuthorizationBody);
    const clientDeclaredWireToolNames = collectDeclaredWireToolNames(clientToolAuthorizationBody);
    const clientDeclaredBareWireToolNames = collectDeclaredBareWireToolNames(clientToolAuthorizationBody);
    const clientDeclaredBareCustomWireToolNames = collectDeclaredBareCustomWireToolNames(clientToolAuthorizationBody);
    const clientDeclaredNamelessCallTypes = collectDeclaredNamelessClientCallTypes(
      clientToolAuthorizationBody,
    );
    // Hosted calls the PROVIDER runs itself. Gated on the destination actually being xAI, so a
    // declaration alone cannot buy the exemption on some other upstream that never serves it.
    // Provider-executed declarations are authorized from the actual outbound body, after the
    // adapter has applied destination-specific injection and normalization. Client-executed tool
    // authority remains bounded to the caller-owned catalog above.
    const providerExecutedCallTypes = new Set<ProviderExecutedCallType>();
    let request: Awaited<ReturnType<typeof transportState.adapter.buildRequest>>;
    try {
      request = await transportState.adapter.buildRequest(parsed, {
        headers: requestState.selectedForwardHeaders,
        providerName: route.providerName,
        translatorBudget,
      });
      recordSessionInspectorAdapterRequest(logCtx, parsed, request, route.providerName, transportState.adapter.name);
    } catch (error) {
      releaseCodexAuthContextProbeLease(admissionState.authCtx);
      const refusal = passthroughBuildErrorResponse(error, route.codexAccountNamespace);
      if (refusal) return refusal;
      throw error;
    }
    const functionRepairSchemas = isCanonicalOpenAiForwardProvider(route.provider)
      ? new Map()
      : collectFunctionCallRepairSchemas(clientToolAuthorizationBody);
    if (!isCanonicalOpenAiForwardProvider(route.provider)) {
      for (const name of request.convertedRoutedCustomToolNames ?? []) {
        if (
          toolBridgeMaps.freeformToolNames.has(name)
          || toolBridgeMaps.toolNsMap.get(name)?.freeform === true
        ) routedCustomToolNames.add(name);
      }
      for (const name of request.routedCustomToolRepairNames ?? []) {
        if (
          toolBridgeMaps.freeformToolNames.has(name)
          || toolBridgeMaps.toolNsMap.get(name)?.freeform === true
        ) routedCustomToolRepairNames.add(name);
      }
    }
    // Only grant direct MCP recovery when this delivery actually restores converted custom
    // calls. Native forward and injection paths have no such rewrite.
    const recoverableBareCustomWireToolNames = new Set(
      [...clientDeclaredBareCustomWireToolNames].filter(name => routedCustomToolNames.has(name)),
    );
    for (const name of request.convertedRoutedToolSearchNames ?? []) {
      // The adapter already keeps this set empty when tool_choice forbids the private search.
      // Its wire name may be collision-aliased, so comparing it to the caller-facing name here
      // would incorrectly disable restoration for the exact ambiguous-name case the alias fixes.
      routedToolSearchNames.add(name);
    }
    refreshRequestToolAliases(request);
    // #1700: the bridged paths refuse a call to a tool the request never declared
    // (`declaredToolNames`, src/bridge.ts). The passthrough had no equivalent, so a routed
    // provider's top-level `apply_patch` — which under Codex code mode exists only as a nested
    // `tools.apply_patch(...)` helper inside `exec`, never as a wire tool — reached Codex as a
    // call it cannot execute, and the turn showed a bare `aborted` with the file untouched.
    // Forward auth is the canonical ChatGPT backend speaking Codex's own protocol rather than a
    // routed provider, so it keeps passing through unguarded, as it does for the rewrites above.
    // The guard needs a catalog to compare against, so it stands down when the request omits one.
    // An explicit empty catalog is still authoritative: it declares that no client tools may be
    // called. A passthrough request can legitimately omit `tools` entirely and still receive a call
    // the client understands — `tests/providers/github-copilot/github-copilot-stream-contract.test.ts` sends
    // `{model, input, stream}` with no tools and Copilot answers with a `custom_tool_call` for
    // `apply_patch`. Policing an absent catalog truncates that turn. An unreadable body lands there
    // too because the proxy cannot establish the caller's declared authorization boundary.
    // #8601: only the outbound body's tool scope (outbound-request-body.ts) stays with the turn, never a parsed copy of it.
    let outboundRequestScope: Record<string, unknown> | undefined;
    const declaredWireToolNames = new Set<string>();
    const declaredBareWireToolNames = new Set<string>();
    const declaredNamelessClientCallTypes = new Set<string>();
    // `buildToolBridgeMaps` adds each eligible bare alias to `declaredToolNames` and `toolNsMap`
    // (one authorized identity claims the bare name). `refreshUndeclaredToolGuard` normally copies
    // those entries into `declaredWireToolNames`, but passthrough restoration runs before the
    // undeclared-tool guard, so restore that request-bounded identity here, before authorization
    // checks. `exec` uses separate handling: its bridge alias is copied into the declared set only
    // when the client itself declared bare `exec`, because otherwise code-mode normalization could
    // authorize the unrelated code-mode helper names.
    const authorizedBareNamespaceToolAliases = authorizedBareNamespaceAliases(toolBridgeMaps.toolNsMap);
    const restoreAuthorizedBareNamespaceToolCalls = (value: unknown): unknown =>
      restoreRoutedNamespaceCalls(value, authorizedBareNamespaceToolAliases).value;
    const normalizeFunctionCompletionJson = (text: string): string => {
      const snapshot = hasResponsesSnapshotRepair(route.provider.responsesSnapshotRepair)
        ? repairResponsesSnapshotJson(text, outboundRequestScope)
        : text;
      // Sparse gateways need completion status inferred before schema repair can
      // distinguish completed arguments from in-progress placeholders.
      return repairFunctionCallsInJson(backfillResponsesFieldsJson(snapshot), functionRepairSchemas);
    };
    let undeclaredToolGuardActive = false;
    const refreshUndeclaredToolGuard = (builtRequest: AdapterRequest): void => {
      const outboundRequestBody = parseOutboundRequestBody(builtRequest.body);
      outboundRequestScope = outboundToolScope(outboundRequestBody);
      providerExecutedCallTypes.clear();
      if (isXaiResponsesDestination(route.provider)) {
        // Preserve the caller-declared authorization recognized by the original classifier, then
        // add adapter-injected declarations from the actual current-turn outbound catalog.
        for (const callType of collectProviderExecutedCallTypes(clientToolAuthorizationBody)) {
          providerExecutedCallTypes.add(callType);
        }
        // Serialization drops provenance, so never slice transformed input by the raw prefix.
        // Current wrappers were captured above; adapter-injected hosted tools are top-level.
        const currentOutboundCatalog = { tools: outboundRequestBody?.tools };
        for (const callType of collectProviderExecutedCallTypes(currentOutboundCatalog)) {
          providerExecutedCallTypes.add(callType);
        }
      }
      declaredWireToolNames.clear();
      // With no replay prefix the full outbound body belongs to this turn and its normalized
      // aliases are authoritative. A continuation's outbound body still contains historical
      // catalogs (and may promote historical tool-search definitions), so it can never widen the
      // current caller snapshot captured above.
      declaredBareWireToolNames.clear();
      if (replayedInputPrefixLength === 0) {
        for (const name of collectDeclaredWireToolNames(outboundRequestBody)) {
          declaredWireToolNames.add(name);
        }
        for (const name of collectDeclaredBareWireToolNames(outboundRequestBody)) {
          declaredBareWireToolNames.add(name);
        }
      }
      for (const name of clientDeclaredWireToolNames) declaredWireToolNames.add(name);
      for (const name of clientDeclaredBareWireToolNames) declaredBareWireToolNames.add(name);
      declaredNamelessClientCallTypes.clear();
      if (replayedInputPrefixLength === 0) {
        for (const callType of collectDeclaredNamelessClientCallTypes(outboundRequestBody)) {
          declaredNamelessClientCallTypes.add(callType);
        }
      }
      for (const callType of clientDeclaredNamelessCallTypes) {
        declaredNamelessClientCallTypes.add(callType);
      }
      // On an ordinary request these maps capture caller-catalog identities that normalization may
      // replace on the outbound wire (for example a client image tool becoming hosted). On replay,
      // however, the parsed maps also contain historical catalog entries, so only the bounded
      // current-turn wire snapshot above may authorize a call.
      if (replayedInputPrefixLength === 0) {
        for (const name of toolBridgeMaps.declaredToolNames) {
          // `buildToolBridgeMaps` also aliases a namespaced tool under its bare name when the
          // caller's `tool_choice` selected it unambiguously, which the bridge needs to route the
          // call back. For `exec` alone that alias would also switch on nested-helper
          // normalization and re-authorize `exec_command`/`shell_command`/`apply_patch`/`view_image`, so it is
          // admitted here only when the caller's own catalog declared a bare `exec`. Selecting an
          // MCP `exec` is not a declaration of the code-mode shell tool.
          if (
            name === CODE_MODE_EXEC_TOOL_NAME
            && !clientDeclaredWireToolNames.has(CODE_MODE_EXEC_TOOL_NAME)
          ) continue;
          declaredWireToolNames.add(name);
        }
      }
      // Chat and Anthropic inbounds may deliver tools deferred/partially: their client registry
      // owns the full catalog, so this guard cannot read the translated body as the authorization
      // boundary. An explicit empty catalog — flagged by the translating ingress or present
      // verbatim in a replayed body — is still a deny-all the caller declared; everything else
      // stays deferred to the caller's own tool handling.
      undeclaredToolGuardActive = (
        inboundWire === "responses"
          ? declaredWireToolNames.size > 0
            || clientDeclaredNamelessCallTypes.size > 0
            || clientExplicitWireToolCatalog
          : clientDeclaredEmptyToolCatalog
            || hasExplicitEmptyToolCatalog(clientToolAuthorizationBody)
      ) && route.provider.authMode !== "forward";
      options.nativeControl?.configureToolAuthorization?.(
        undeclaredToolGuardActive,
        declaredWireToolNames,
        declaredBareWireToolNames,
        declaredNamelessClientCallTypes,
        providerExecutedCallTypes,
      );
    };
    refreshUndeclaredToolGuard(request);
    // A refused turn must not seed `previous_response_id` replay. The inspection branch reads the
    // untouched upstream stream, so it can still observe a `response.completed` the client never
    // received; checking the payload itself rather than a flag shared with the client relay keeps
    // this free of tee ordering races.
    // Checking only the terminal snapshot is not enough. An upstream can announce the undeclared
    // call in `response.output_item.added`, which trips the client guard, and then close with a
    // `response.completed` whose `output` is empty. The client gets `response.failed`, the terminal
    // check sees nothing undeclared, and the refused turn enters continuation state anyway. So the
    // rejection is sticky for the whole turn, set from every parsed payload on the inspection side.
    let inspectionSawUndeclaredTool = false;
    let inspectedTerminal: ResponsesTerminalStatus | null = null;
    let inspectedCompletionSeen = false;
    let firstTerminalAllowsRecall = false;
    const inspectedTerminalStatus = createTerminalStatusTracker();
    const passiveQuotaObserved = hasPassiveAccountQuota(route.providerName)
      && route.provider.authMode === "oauth";
    let recordComboSpend: ReturnType<typeof captureCurrentPhysicalSendUsage>;
    const noteInspectedPayload = (payload: unknown) => {
      // First terminal stays authoritative even in metadata-only inspection, which
      // intentionally continues parsing after a failed/incomplete terminal.
      const terminal = inspectedTerminalStatus(payload);
      const isFirstTerminal = inspectedTerminal === null && terminal !== null;
      if (isFirstTerminal) {
        inspectedTerminal = terminal;
        // A failed target's raw usage belongs to this send. The next target reports only its own.
        const failedUsage = recordComboSpend && terminal === "failed" ? failedTerminalUsage(payload) : undefined;
        if (failedUsage) recordComboSpend?.(failedUsage);
        // The client boundary accepts a terminal by event type, even without a
        // response object. Such a terminal must permanently decline recall.
        if (terminal === "completed" && payload && typeof payload === "object"
          && "response" in payload && payload.response && typeof payload.response === "object"
          && !Array.isArray(payload.response) && "model" in payload.response) {
          firstTerminalAllowsRecall = typeof payload.response.model === "string"
            && payload.response.model.trim().length > 0;
        }
      }
      // Meta reports subscription usage ONLY as an in-stream event; there is no endpoint
      // to poll (003 §E probed 17 paths, all 404). Observed here rather than behind a
      // dedicated inspector handler because onParsedPayload already reaches every
      // passthrough shape -- eager relay and both tee consumers -- through this one
      // function.
      //
      // Placed BEFORE the undeclared-tool early return below, which is load-bearing: that
      // guard latches for the rest of the turn once it fires, and a turn that tripped it
      // still legitimately reports usage.
      if (passiveQuotaObserved && isMuseSubscriptionUsagePayload(payload)) {
        const quota = parseMuseSubscriptionUsage(payload);
        // Read at EVENT time, not at handler construction: failover rebinds this, and the
        // quota belongs to the account that actually served the turn.
        const servingAccountId = transportState.genericFailoverAccountId;
        if (quota && servingAccountId) {
          recordPassiveAccountQuota(route.providerName, servingAccountId, quota, passiveQuotaWriterGeneration);
        }
      }
      // Gated on the same flag as the guard itself: with no readable catalog (or a forward-auth
      // provider) every name looks undeclared, and flipping this would stop recording continuation
      // state for exactly the passthrough traffic the guard deliberately stands down for.
      if (undeclaredToolGuardActive && !inspectionSawUndeclaredTool && undeclaredToolCallName(
        restoreAuthorizedBareNamespaceToolCalls(
          restoreMuseToolNames(payload, responseEffects.routedMuseToolNameAliases).value,
        ),
        declaredWireToolNames,
        declaredNamelessClientCallTypes,
        providerExecutedCallTypes,
        declaredBareWireToolNames,
        recoverableBareCustomWireToolNames,
      ) !== undefined) {
        inspectionSawUndeclaredTool = true;
      }
      rememberInspectedConfigurationUpdateEffort(logCtx, terminal, isFirstTerminal, inspectionSawUndeclaredTool, payload);
      // The snapshot callback opts the inspector into output reconstruction. Compaction
      // has no continuation cache, so use the parsed terminal here without adding retention.
      if (responseEffects.plaintextV2AgentMessageToolNames.size === 0 && !rememberPassthroughResponse
        && terminal === "completed" && inspectedTerminal === "completed" && payload && typeof payload === "object"
        && "response" in payload && payload.response && typeof payload.response === "object"
        && !Array.isArray(payload.response)) {
        rememberPassthroughResponseChecked(payload.response as Record<string, unknown>);
      }
    };
    const rememberPassthroughResponseChecked = (
      response: { id?: unknown; output?: unknown; status?: unknown; model?: unknown },
    ) => {
      if (inspectionSawUndeclaredTool) return;
      const restored = restoreRoutedCustomCalls(
        restoreAuthorizedBareNamespaceToolCalls(
          restoreRoutedNamespaceCalls(
            restoreMuseToolNames(response, responseEffects.routedMuseToolNameAliases).value,
            responseEffects.routedNamespaceToolAliases,
          ).value,
        ),
        routedCustomToolNames,
        routedCustomToolRepairNames,
        declaredWireToolNames,
      ).value;
      const normalizedResponse = (functionRepairSchemas.size > 0
        ? JSON.parse(normalizeFunctionCompletionJson(JSON.stringify(restored)))
        : restored) as { id?: unknown; output?: unknown; status?: unknown };
      const plaintextRestore = restorePlaintextV2AgentMessageCalls(
        normalizedResponse, responseEffects.plaintextV2AgentMessageToolNames, responseEffects.plaintextV2AgentMessageAliasedToolNames,
      );
      if (plaintextRestore.overflowed) return;
      const restoredResponse = plaintextRestore.value as typeof normalizedResponse;
      // Replay overlap compares the items the client echoes, including visible reasoning shape.
      const replayResponse = restoredResponse;
      if (
        undeclaredToolGuardActive
        && undeclaredToolCallNameInResponse(
          restoredResponse,
          declaredWireToolNames,
          declaredNamelessClientCallTypes,
          providerExecutedCallTypes,
          declaredBareWireToolNames,
          recoverableBareCustomWireToolNames,
        ) !== undefined
      ) {
        return;
      }
      const normalizedReplayResponse = (undeclaredToolGuardActive
        ? normalizeDefaultNamespaceInResponse(
            replayResponse,
            declaredWireToolNames,
            declaredBareWireToolNames,
          ).value
        : replayResponse) as typeof replayResponse;
      rememberPassthroughResponse?.(normalizedReplayResponse);
      if (inspectedTerminal !== "failed" && (response.status === "completed" || response.status === "incomplete")) {
        rememberConfigurationUpdateEffortForLog(logCtx, response.id);
      }
      const firstCompletion = !inspectedCompletionSeen;
      inspectedCompletionSeen = true;
      if (firstCompletion && (inspectedTerminal === null || firstTerminalAllowsRecall)) {
        // A model-less first completion permanently declines recall; later terminal
        // frames are hidden by the client boundary and cannot supply its identity.
        // Native inspection sees the pre-rewrite model. Only an actual terminal
        // model can seed recall; an absent model never falls back to the pick.
        if (typeof response.model === "string" && response.model.trim()) {
          notifyResponseComplete({
            status: response.status,
            model: parsed._responseModelId !== undefined && parsed._responseModelId !== parsed.modelId
              ? parsed._responseModelId : response.model,
          });
        }
      }
    };
    const recordPassthroughReasoning = (outbound: typeof request): void => {
      bindConfigurationUpdateEffortScope(logCtx, buildPassthroughConfigurationUpdateEffortScope({
        openAiOperated: isOpenAiOperatedResponsesDestination(route.provider),
        providerName: route.providerName,
        admissionPrincipalId: parsed._admissionPrincipalId,
        admission: options.admission,
        inboundTransport: options.inboundTransport,
        replayScope: options.replayScope,
        stateOptions: responseStateOptions(),
        ownThreadId: parsed._codexOwnThreadId,
        conversationId: logCtx.conversationId,
      }));
      attachInheritedConfigurationUpdateReasoning(logCtx, outbound);
      recordAdapterReasoning(logCtx, outbound);
    };
    recordPassthroughReasoning(request);
    recordAdapterTier(logCtx, request);
    const actualHostKey = upstreamHostHealthKey(
      route.providerName,
      safeOriginLabel(request.url),
    );
    const hostKey = route.provider.authMode === "forward"
      ? actualHostKey
      : null;
    const hostCircuitEnabled = hostKey !== null
      && normalizeUpstreamHostCircuitThreshold(config.upstreamHostCircuitThreshold) > 0;
    if (hostKey !== null && !hostCircuitEnabled) {
      disableUpstreamHostCircuitForKey(actualHostKey);
    }
    if (nativeHostState.lease && nativeHostState.lease.key !== hostKey) {
      return formatErrorResponse(502, "upstream_error", "Provider host changed after circuit admission");
    }
    if (options.abortSignal?.aborted) {
      releaseCodexAuthContextProbeLease(admissionState.authCtx);
      return clientCancelledResponse();
    }
    if (!nativeHostState.lease && hostCircuitEnabled) {
      const admission = acquireUpstreamHostAdmission(
        hostKey!,
        config.upstreamHostCircuitThreshold,
      );
      if (admission.kind === "blocked") {
        releaseCodexAuthContextProbeLease(admissionState.authCtx);
        return upstreamHostCircuitOpenResponse(admission.retryAfterSeconds);
      }
      nativeHostState.lease = admission.lease;
    }
    const settleObservedHostResponse = (): void => {
      if (hostCircuitEnabled) {
        resetUpstreamHostHealth(actualHostKey, nativeHostState.lease);
      } else {
        resetUpstreamHostHealth(actualHostKey);
      }
      nativeHostState.lease = null;
    };
    let upstreamResponse: Response, lastDistributedResponse: Response | undefined;
    const adoptObservedResponse = <T extends Response>(response: T): T => {
      if (!isNonReplayableResponse(response)) lastDistributedResponse = response.status === 401 || response.status === 429 ? response : undefined;
      settleObservedHostResponse(); if (usesCodexForwardPoolAuth(admissionState.authCtx, route.provider)) notePool401(admissionState.authCtx, response);
      adoptCodexWsStage(response, logCtx);
      return response;
    };
    let passthroughEstimate = typeof request.usageLog?.inputTokens === "number"
      ? request.usageLog.inputTokens
      : undefined;
    if (passthroughEstimate !== undefined) {
      logCtx.usageLogInputTokens = passthroughEstimate;
    }
    // Abort the upstream if the client disconnects. A directly-relayed body does not propagate the
    // consumer's cancel to a signalled fetch, so we pass the signal and relay through relayWithAbort,
    // whose cancel() aborts the upstream — preventing leaked connections (RC2, passthrough path).
    const upstream = new AbortController();
    const cleanupUpstreamAbort = linkAbortSignal(upstream, options.abortSignal ?? req.signal);
    const sendConnectMs = () => route.provider.authMode === "forward" ? resolveConnectTimeoutMs(config.connectTimeoutMs, { localUpstream: isLocalUpstream(request.url) }) : 0;
    const connectMs = resolveConnectTimeoutMs(config.connectTimeoutMs, { localUpstream: isLocalUpstream(route.provider.baseUrl) });
    // Each leg re-reads the live provider policy and remaining physical sends.
    const transientSendPolicy = () => transientRetryPolicyFor(route.provider);
    const overloadBackoff = () => options.comboAttempt ? undefined : transientSendPolicy()?.overloadBackoff;
    const { compactHandoffSendCeiling } = sendBudgetState;
    const reserveRetrySpend = () => sendBudgetState.adapterSendBudget?.spendEnforced === true
      && (compactHandoffSendCeiling !== undefined || isCanonicalOpenAiForwardProvider(route.provider) && transientSendPolicy() !== null);
    const transientSendAttempts = (): number => transientSendCapFor(
      transientSendPolicy()?.attempts,
      sendBudgetState.targetSendsUsed,
    );
    const configuredTransientSendBudgetExhausted = (): boolean => transientSendPolicy() !== null && transientSendAttempts() === 0;
    // Check replay safety on the inbound body and again on each physical send.
    const replayGuard = createNativeReplayGuard({
      providerExecuted: () => isXaiResponsesDestination(route.provider)
        && collectProviderExecutedCallTypes(clientToolAuthorizationBody).size > 0,
      parsed,
      currentRequest: () => request,
    });
    // Native Codex skips alias selection for Blue, so inspect the serialized request after admission.
    const observePhysicalSend = (sent: AdapterRequest) => {
      preSend?.dispatched(sent.headers);
      if (options.comboAttempt) recordComboSpend = captureCurrentPhysicalSendUsage();
      beginDaybreakObservation(logCtx, sent.outboundDaybreakBlue === true && isCanonicalOpenAiForwardProvider(route.provider));
    };
    const recordPhysicalSend = (next?: () => void) => replayGuard.sendHandler(() => {
      next?.();
      observePhysicalSend(request);
    });
    const onWireSend = createPacingDispatchObserver(config, route, admissionState, parsed, () => request);
    const dispatchGuard = () => isCanonicalOpenAiForwardProvider(route.provider)
      ? createPacedDispatchGuard(parsed, request, admissionState.authCtx, options.codexAuthPolicy ?? config,
        route.modelId, options.admission, options.visionDescribeTerminal === true) : undefined;
    /**
     * The operator's replacement grant for THIS logical request.
     *
     * Read per leg because `route.provider` is reassigned by credential rotation and transport
     * resolution inside the recovery loop, exactly like `transientSendPolicy`. The counter it
     * claims from is not per leg: it lives on the request's execution budget, which a combo
     * child shares, so every ambiguous stage of this request draws on the same grant.
     */
    const ambiguousResend = () =>
      ambiguousResendAllowanceFor(route.provider, replayGuard.isSelfContained, claimAmbiguousResend);
    const authorizeAmbiguousResend = ambiguousResendAuthorizer(ambiguousResend, () => safeHostLabel(request.url));
    /**
     * The pre-header row of the stage table, asked through the one gate.
     *
     * `fetchWithResetRetry` takes a plain callback because it is a leaf that must not import
     * the server tree; routing the answer through `authorizeResendForRecovery` here is what
     * keeps the decision derived from the table rather than restated as a boolean.
     */
    const claimRecoveryResend = (stage: RequestFailureStage): boolean => {
      const allowed = authorizeAmbiguousResend(stage);
      if (allowed) replayGuard.authorize();
      return allowed;
    };
    const claimPreHeaderResend = (): boolean => claimRecoveryResend("pre-header");
    /**
     * The one replacement send the ambiguous rows at the end of the recovery loop may buy: an SSE
     * body that died before any output, and a Codex WebSocket that died under its create frame
     * (#4191).
     *
     * HTTP-only for both. A replacement HTTP body must not open a fresh WebSocket exchange: the SSE
     * row replaces an HTTP stream, which a WS create frame is not, and the WebSocket row replaces
     * the transport that just failed.
     */
    const sendAccounting = (permit?: Parameters<typeof transientSendReporter>[0]) => physicalSendAccounting(
      transientSendReporter(permit), (route.providerName === "github-copilot" && route.provider.authMode !== "forward")
        || ((request.outboundDaybreakBlue || isCodexDaybreakAlias(route.modelId)) && isCanonicalOpenAiForwardProvider(route.provider))
        ? { permit, destination: () => errorDestinationLabel(request.url) } : undefined);
    const sendAmbiguousReplacement = (
      signal: AbortSignal = upstream.signal,
    ): Promise<Response> => {
      if (admissionState.authCtx.kind === "main" && admissionState.authCtx.mainQuotaDispatch) {
        admissionState.authCtx.mainQuotaDispatch = renewMainQuotaDispatchForAttempt(admissionState.authCtx.mainQuotaDispatch);
      }
      const accounting = sendAccounting(), report = accounting.report;
      const credentialGuard = dispatchGuard();
      let started = false;
      const run = () => fetchWithHeaderTimeout(
      request.url,
      applyUpstreamRecoveryInit({
        method: request.method,
        headers: request.headers,
        body: request.body,
      }, "connection-reset"),
      signal,
      sendConnectMs(),
      true,
      providerFetch(route.provider, options.codexWsRuntimeIdentity, { account: accountRoute,
        httpOnly: true,
        providerName: route.providerName,
        modelId: route.modelId,
        dispatchOverride: oauthDispatch(request, parsed, "passthrough"),
        onWireSend,
        onPhysicalDispatch: recordPhysicalSend(() => {
          transportState.noteRoutedAttemptSend(passthroughEstimate, "connection-reset");
          if (report.beforeSend?.(reserveRetrySpend()) === false) throw new SendBudgetExhaustedError(errorDestinationLabel(request.url));
          accounting.onPhysicalDispatch?.();
          started = true;
        }),
        beforeDispatch: Object.assign((headers: Headers) => {
          if (signal.aborted) throw signal.reason;
          if (!transportState.selectionIsCurrent(transportState.requestBindings.get(request))) {
            throw new Error("Credential selection changed before pre-output stream recovery");
          }
          credentialGuard?.(headers);
        }, { finalCredentials: credentialGuard?.finalCredentials }),
      }),
      route.provider.authMode === "forward",
    );
      return (report.execute ? report.execute(run) : run()).finally(() => {
        try { if (started) report(1); }
        finally { report.close?.(); }
      });
    };
    /**
     * Refuse a built body that exceeds the operator's configured ceiling, before it is sent.
     *
     * Unconfigured this measures nothing and returns undefined, so an unset proxy behaves
     * exactly as it does today. Runs at every point a body is built or rebuilt, because a
     * rebuild can produce a payload the initial check never saw.
     */
    const refuseOversizedOutboundBody = (
      builtRequest: AdapterRequest,
      refusalAuthCtx: CodexAuthContext = admissionState.authCtx,
    ): Response | undefined => {
      const result = checkOutboundBodySize(builtRequest.body, config.maxUpstreamBodyBytes);
      if (result.admitted) return undefined;
      // This returns before the surrounding fetch/finally owns the observation, so release
      // it here or one refused body holds translator budget for the process lifetime.
      builtRequest.releaseBodyObservation?.();
      upstream.abort();
      releaseUpstreamHostAdmission(nativeHostState.lease);
      nativeHostState.lease = null;
      releaseCodexAuthContextProbeLease(refusalAuthCtx);
      logCtx.errorCode = "outbound_body_too_large";
      console.warn(
        `[responses] refused an oversized outbound body: bytes=${result.bytes} limit=${result.limit} `
        + `input_images=${result.imageCount} image_bytes=${result.imageBytes} `
        + `model=${JSON.stringify(clientFacingModelText(options.clientModelLabel))}`,
      );
      // A streaming client treats HTTP 413 as a retryable transport error and resends the same
      // oversized body — the reconnect loop #3177 exists to stop. Terminal overflow is the
      // honest shape, and it is what the upstream-413 path already returns.
      if (clientRequestedStream) {
        return streamingContextOverflowResponse(
          clientFacingModelText(options.clientModelLabel),
          translatorBudget,
        );
      }
      return formatErrorResponse(
        413,
        "outbound_body_too_large",
        describeOutboundBodyRefusal(result),
      );
    };
    type CredentialReplay = ReturnType<typeof transportState.createCredentialReplayAttempt>;
    const transportFailureResponse = (err: unknown, replay?: CredentialReplay): Response | PassthroughAdapterHandoff => {
      cleanupUpstreamAbort();
      upstream.abort();
      if (options.abortSignal?.aborted || req.signal.aborted) {
        releaseUpstreamHostAdmission(nativeHostState.lease);
        nativeHostState.lease = null;
        releaseCodexAuthContextProbeLease(admissionState.authCtx);
        return clientCancelledResponse();
      }
      const replayRefusal = continuationReplayRequiredResponse(err);
      if (replayRefusal) {
        releaseUpstreamHostAdmission(nativeHostState.lease);
        nativeHostState.lease = null;
        releaseCodexAuthContextProbeLease(admissionState.authCtx);
        return replayRefusal;
      }
      if (lastDistributedResponse) recordDistributedResponseFailure(lastDistributedResponse, config, route.providerName, options.abortSignal);
      // A budget refusal is local; a 502 would falsely record an account reachability failure.
      if (err instanceof SendBudgetExhaustedError) {
        logCtx.terminalSource = "synthetic";
        releaseUpstreamHostAdmission(nativeHostState.lease);
        nativeHostState.lease = null;
        releaseCodexAuthContextProbeLease(admissionState.authCtx);
        return unboundPoolSpendRefusalResponse(logCtx)
          ?? markProxyError(formatErrorResponse(429, "request_send_budget_exhausted", err.message));
      }
      const refusal = unwrapUpstreamRetryEvidenceError(err);
      if (refusal instanceof CopilotAutoAdapterHandoff) {
        bindRefreshedAdapter(refusal.adapter, !replay);
        return handoffToChat(refusal.adapter, replay);
      }
      const pacingRefusal = requestPacingOverloadResponse(refusal);
      if (pacingRefusal) logCtx.terminalSource = "synthetic";
      const localDispatchRefusal = pacingRefusal ?? copilotRefusalResponse(refusal);
      if (localDispatchRefusal) {
        releaseUpstreamHostAdmission(nativeHostState.lease); nativeHostState.lease = null;
        releaseCodexAuthContextProbeLease(admissionState.authCtx);
        return localDispatchRefusal;
      }
      // Pacing may outlive the selected account's admission. No fetch occurred, so do
      // not turn an operator pause into a 502 or charge it to host/account health.
      if (refusal instanceof OAuthAccountPausedError || refusal instanceof OAuthLoginRequiredError || refusal instanceof AnthropicAccountCooldownError) {
        releaseUpstreamHostAdmission(nativeHostState.lease);
        nativeHostState.lease = null;
        releaseCodexAuthContextProbeLease(admissionState.authCtx);
        if (refusal instanceof OAuthLoginRequiredError) {
          return markProxyError(formatErrorResponse(401, "authentication_error", publicOAuthAuthenticationErrorMessage(refusal)), publicOAuthErrorPresentation(refusal));
        }
        if (refusal instanceof AnthropicAccountCooldownError) {
          return anthropicPoolCooldownResponse(refusal, { comboAttempt: options.comboAttempt, logCtx });
        }
        return markProxyError(formatErrorResponse(403, "permission_error", publicOAuthAuthenticationErrorMessage(refusal)), publicOAuthErrorPresentation(refusal));
      }
      const localRefusal = spendLedgerStorageErrorResponse(err, logCtx) ?? mapCodexAuthContextErrorToResponse(refusal, {
        now: Date.now(), accountSelector: route.codexAccountNamespace,
      });
      if (localRefusal) {
        releaseUpstreamHostAdmission(nativeHostState.lease);
        nativeHostState.lease = null;
        releaseCodexAuthContextProbeLease(admissionState.authCtx);
        return localRefusal;
      }
      const outcome = classifyTransportFailureKind(err);
      // Host-level evidence stands regardless of pool membership: a direct
      // forward send has no pool accounting, but the reachability failure is
      // still host-wide, not account evidence (#914 review).
      if (outcome === "connect_neutral") {
        if (hostCircuitEnabled) {
          recordUpstreamHostFailure(actualHostKey, {
            code: transportErrorCode(err),
            threshold: config.upstreamHostCircuitThreshold,
            lease: nativeHostState.lease,
          });
        } else {
          recordUpstreamHostFailure(actualHostKey, { code: transportErrorCode(err) });
        }
        nativeHostState.lease = null;
      } else {
        releaseUpstreamHostAdmission(nativeHostState.lease);
        nativeHostState.lease = null;
      }
      if (usesCodexForwardPoolAuth(admissionState.authCtx, route.provider)) {
        recordCodexUpstreamOutcome(config, admissionState.authCtx.accountId, outcome, {
          ...codexFailureWindowOutcomeMeta(admissionState.authCtx),
          threadId: admissionState.authCtx.affinityKey,
          fixedAccount: admissionState.authCtx.fixedAccount,
          modelId: route.modelId,
          probeLeaseId: codexProbeLeaseId(admissionState.authCtx),
          probeQuotaScope: codexProbeQuotaScope(admissionState.authCtx),
          transientProbe: codexTransientProbeGrant(admissionState.authCtx),
          writerGeneration: admissionState.authCtx.writerGeneration,
        });
      }
      const msg = outcome === "timeout"
        ? `Provider connect timeout after ${connectMs}ms`
        : describeUpstreamConnectFailure(err, connectMs);
      return formatErrorResponse(502, "upstream_error", msg);
    };
    const initialBodyRefusal = refuseOversizedOutboundBody(request);
    if (initialBodyRefusal) return initialBodyRefusal;
    const initialAccounting = codexWsReceiptMode(sendBudgetState.adapterSendBudget, Boolean(options.comboInitialSend))
      ? { report: transientSendReporter(undefined, true), onPhysicalDispatch: sendBudgetState.noteInitialDispatch }
      : sendAccounting();
    // #6969: Subscription sends hold empty lifecycle frames so a pre-output refusal reaches the ladder below.
    const preOutputRefusals = new PoolPreOutputRefusals();
    const poolTraversal = {
      visited: new Set<string>(),
      identities: [],
      deadline: Date.now() + CODEX_POOL_TRAVERSAL_ADMISSION_MS,
    };
    const preOutputRefusalHold = () => subscriptionPreOutputRefusalHold(admissionState.authCtx, route.provider, connectMs, options.comboAttempt);
    const onContinuationDispatch = createNativeContinuationDispatch(sendBudgetState, logCtx);
    try {
      // Transient-5xx pre-stream retry (devlog/_plan/260716_claudecode_hardening/010):
      // the ChatGPT backend emits transient 502/520s that an immediate retry absorbs.
      // Body is a replayable string; nothing has streamed to the client yet.
      upstreamResponse = await fetchWithTransientRetry(
        recovery => {
          // The pool-wide recovery window measures recovery traffic against observed demand,
          // and this is where demand is observed: `recovery === undefined` is a new request's
          // first send, everything after it is the same request trying again. Without this the
          // ratio has no denominator and the window collapses to its quiet-pool floor, which
          // would throttle recovery on a busy proxy exactly as hard as on an idle one (#4701).
          if (recovery === undefined) classifyPoolRecoveryDispatch("initial");
          transportState.noteRoutedAttemptSend(passthroughEstimate, recovery);
          return fetchWithHeaderTimeout(request.url, applyUpstreamRecoveryInit({
            method: request.method,
            headers: request.headers,
            body: request.body,
          }, recovery), upstream.signal, sendConnectMs(), upstreamRequestsStream,
            providerFetch(route.provider, options.codexWsRuntimeIdentity, { account: accountRoute, codexWsCooldown,
              httpOnly: canonicalBufferedJson, codexWsCaller, captureCodexWsRecovery: capturePhysicalSendRecovery, onRecoveryPhysicalDispatch: recordPhysicalSend(),
              nativeControl: nativeResponseControlEligible(route.provider, options.nativeControl) && options.inboundTransport === "websocket" && !options.comboAttempt
                && responseEffects.plaintextV2AgentMessageToolNames.size === 0
                ? options.nativeControl : undefined,
              dispatchOverride: oauthDispatch(request, parsed, "passthrough"),
              providerName: route.providerName,
              modelId: route.modelId,
              onWireSend,
              onPhysicalDispatch: recordPhysicalSend(initialAccounting.onPhysicalDispatch),
              onContinuationDispatch,
              accountAutoPause: (name, provider, headers) => captureAccountAutoPauseAttempt(name, provider, { config, codex: admissionState.authCtx }, headers),
              onCodexWsQuota: codexWsQuotaObserver(admissionState.authCtx, route.provider, route.modelId),
              beforeDispatch: dispatchGuard(),
              preOutputRefusalHold: preOutputRefusalHold(),
            }),
            route.provider.authMode === "forward")
            // Every real attempt response — including an intermediate 5xx the
            // retry wrapper replaces — proves the host was reached (#914 review).
            .then(adoptObservedResponse).then(preOutputRefusals.observe);
        },
        { abortSignal: upstream.signal, label: safeHostLabel(request.url), destination: errorDestinationLabel(request.url),
          attempts: sendBudgetState.initialSendAllowance(transientSendAttempts()),
          overloadBackoff: overloadBackoff(),
          reserveRetrySpend,
          onSendsConsumed: initialAccounting.report,
          claimAmbiguousResend: claimPreHeaderResend,
          // A combo fails over to another member instead of waiting once per target.
          offlineWait: options.comboAttempt ? undefined : createProviderOfflineResendWait(route.providerName, route.provider, request.url, config.offlineResendWaitSec),
        },
      );
    } catch (err) {
      preOutputRefusals.recordOnLocalExit(err, options.abortSignal?.aborted === true || req.signal.aborted,
        config, admissionState.authCtx, route.provider, route.modelId);
      return transportFailureResponse(err);
    } finally {
      request.releaseBodyObservation?.();
    }

    const opaqueBlobRecoveryGuard: OpaqueBlobRecoveryGuard = { attempted: false };
    // Direct requests get one reasoning-effort downgrade. Combo candidates may walk down the
    // published ladder one refused rung at a time; the request send budget bounds those retries.
    const reasoningEffortDowngradeGuard: { attempted: boolean } = { attempted: false };
    /** Rebind the refreshed wire before transferring this request to the Chat pipeline. */
    function bindRefreshedAdapter(refreshedAdapter: typeof transportState.adapter, publishAttempt = true) {
      bindRouteReasoningReplayScope({
        parsed,
        providerName: route.providerName,
        provider: route.provider,
        adapterName: refreshedAdapter.name,
        oauthCredentialSnapshot: transportState.replayOAuthCredentialSnapshot,
      });
      if (!publishAttempt) return;
      if (!transportState.deferPhysicalAttribution) {
        logCtx.providerAdapter = refreshedAdapter.name;
        sealRequestAttemptIdentity(logCtx.activeAttempt, logCtx.provider, refreshedAdapter.name, logCtx.accountLogLabel);
      }
      recordAttemptCredentialSource(logCtx.activeAttempt, route.providerName, route.provider, refreshedAdapter.name);
    }
    /** Transfer adapter ownership without retaining the native abort link or request cache. */
    function handoffToChat(refreshedAdapter: typeof transportState.adapter, replay?: CredentialReplay) {
      transportState.credentialReplayHandoff = replay;
      cleanupUpstreamAbort();
      upstream.abort();
      transportState.adapter = transportState.activeAdapter = transportState.runTurnAdapter = refreshedAdapter;
      transportState.invalidateSameTargetRequest();
      return { kind: "adapter-handoff" as const };
    }
    let oauth401ReplayAttempted = transportState.oauth401ReplayAttempted;
    let codex401ReplayKind: "main" | "stored" | null = null;
    let pool401OutcomeSettled = false;
    // Console Go answers a transient 400 "Invalid upload request." for bodies it accepts
    // moments later; at most one byte-identical replay is allowed per request.
    const consoleGoUploadRetryGuard: { attempted: boolean } = { attempted: false };
    const rateLimitPolicy = rateLimitRetryPolicyFor(route.provider);
    let rateLimitRetries = 0;
    const fetchCredentialReplay = (commit: CredentialReplay, adapter: string, notify?: () => void, retryFrom?: Response) => {
      const accounting = sendAccounting();
      return fetchWithTransientRetry(
        recovery => fetchWithHeaderTimeout(request.url, applyUpstreamRecoveryInit({
          method: request.method, headers: request.headers, body: request.body,
        }, recovery), upstream.signal, sendConnectMs(), upstreamRequestsStream,
          providerFetch(route.provider, options.codexWsRuntimeIdentity, { account: accountRoute, codexWsCooldown,
            httpOnly: canonicalBufferedJson, codexWsCaller, captureCodexWsRecovery: capturePhysicalSendRecovery, onRecoveryPhysicalDispatch: recordPhysicalSend(() => commit(request, adapter)),
            nativeControl: nativeResponseControlEligible(route.provider, options.nativeControl) && options.inboundTransport === "websocket" && !options.comboAttempt
              && responseEffects.plaintextV2AgentMessageToolNames.size === 0 ? options.nativeControl : undefined,
            dispatchOverride: oauthDispatch(request, parsed, "passthrough", true),
            onWireSend,
            onPhysicalDispatch: recordPhysicalSend(() => {
              upstream.signal.throwIfAborted();
              accounting.onPhysicalDispatch?.();
              notify?.();
              commit(request, adapter, recovery);
              passthroughEstimate = request.usageLog?.inputTokens;
            }),
            providerName: route.providerName,
            modelId: route.modelId,
            onContinuationDispatch,
            accountAutoPause: (name, provider, headers) => captureAccountAutoPauseAttempt(name, provider, { config, codex: admissionState.authCtx }, headers),
            onCodexWsQuota: codexWsQuotaObserver(admissionState.authCtx, route.provider, route.modelId),
            beforeDispatch: dispatchGuard(),
          }), route.provider.authMode === "forward").then(adoptObservedResponse),
        { abortSignal: upstream.signal, label: safeHostLabel(request.url), destination: errorDestinationLabel(request.url),
          attempts: remainingTransientSendBudget(transientSendAttempts()),
          overloadBackoff: overloadBackoff(),
          reserveRetrySpend, retryFrom, onSendsConsumed: accounting.report, claimAmbiguousResend: claimPreHeaderResend },
      );
    };
    const rebuildAndRefetch = async (
      recovery: AttemptRecoveryKind,
      preserveFailureResponse?: Response,
      staged?: CredentialReplay,
    ): Promise<Response | { failed: Response | PassthroughAdapterHandoff }> => {
      const replay = staged ?? (credentialRecoveryStatus(recovery) === undefined ? undefined
        : transportState.createCredentialReplayAttempt(upstreamResponse.status, recovery));
      const retryAdapter = resolveSelectionAdapter(
        resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy),
        config.cacheRetention,
      );
      if (!("passthrough" in retryAdapter) || !retryAdapter.passthrough) {
        upstream.abort();
        return { failed: formatErrorResponse(502, "upstream_error", "Recovery changed the provider wire unexpectedly") };
      }
      try {
        if (recovery !== "console-go-upload-retry") {
          request = await retryAdapter.buildRequest(parsed, {
            headers: requestState.selectedForwardHeaders,
          providerName: route.providerName,
            translatorBudget,
          });
        }
        refreshRequestToolAliases(request);
        if (!replay) { recordPassthroughReasoning(request); recordAdapterTier(logCtx, request); }
      } catch (err) {
        if (err instanceof CodexInstallationIdUnavailableError || err instanceof ContinuationReplayRequiredError) return { failed: transportFailureResponse(err) };
        upstream.abort();
        if (options.abortSignal?.aborted) return { failed: clientCancelledResponse() };
        const msg = err instanceof Error ? err.message : String(err);
        return { failed: formatErrorResponse(400, "invalid_request_error", redactSecretString(msg)) };
      }
      passthroughEstimate = typeof request.usageLog?.inputTokens === "number"
        ? request.usageLog.inputTokens
        : undefined;
      refreshUndeclaredToolGuard(request);
      if (!replay) {
        if (passthroughEstimate !== undefined) logCtx.usageLogInputTokens = passthroughEstimate;
        if (!transportState.deferPhysicalAttribution) {
          logCtx.providerAdapter = retryAdapter.name;
          sealRequestAttemptIdentity(logCtx.activeAttempt, logCtx.provider, retryAdapter.name, logCtx.accountLogLabel);
        }
        recordAttemptCredentialSource(logCtx.activeAttempt, route.providerName, route.provider, retryAdapter.name);
      }
      const rebuiltBodyRefusal = refuseOversizedOutboundBody(request);
      if (rebuiltBodyRefusal) return { failed: rebuiltBodyRefusal };
      // Unconfigured recovery can draw the shared final reserve after base sends are spent.
      const allowance = recoverySendAllowance(
        transientSendAttempts(),
        recoveryClassFor(recovery),
        `${route.providerName}|${route.modelId}|${recovery}`,
        { allowFinalRecoveryReserve: transientSendPolicy() === null && !reserveRetrySpend() },
      );
      if (recovery === "empty-completion") allowance.attempts = Math.min(1, allowance.attempts);
      // An unfunded combo rung keeps the upstream refusal for combo failover instead of a budget 429.
      if (preserveFailureResponse && allowance.attempts < 1) { request.releaseBodyObservation?.(); return { failed: preserveFailureResponse }; }
      const recoveryAccounting = sendAccounting(allowance.permit);
      try {
        return await fetchWithTransientRetry(
          innerRecovery => {
            if (!recoveryAccounting.onPhysicalDispatch && allowance.permit && !allowance.permit.use()) {
              throw new SendBudgetExhaustedError(errorDestinationLabel(request.url));
            }
            if (!replay) transportState.noteRoutedAttemptSend(passthroughEstimate, innerRecovery ?? recovery);
            return fetchWithHeaderTimeout(request.url, applyUpstreamRecoveryInit({
              method: request.method,
              headers: request.headers,
              body: request.body,
            }, innerRecovery), upstream.signal, sendConnectMs(), upstreamRequestsStream,
              providerFetch(route.provider, options.codexWsRuntimeIdentity, { account: accountRoute, codexWsCooldown,
                httpOnly: canonicalBufferedJson, codexWsCaller, captureCodexWsRecovery: capturePhysicalSendRecovery, onRecoveryPhysicalDispatch: recordPhysicalSend(),
                nativeControl: nativeResponseControlEligible(route.provider, options.nativeControl) && options.inboundTransport === "websocket" && !options.comboAttempt
                  && responseEffects.plaintextV2AgentMessageToolNames.size === 0
                  ? options.nativeControl : undefined,
                dispatchOverride: oauthDispatch(request, parsed, "passthrough", Boolean(replay)),
                onWireSend,
                onPhysicalDispatch: recordPhysicalSend(() => {
                  recoveryAccounting.onPhysicalDispatch?.();
                  replay?.(request, retryAdapter.name, innerRecovery);
                }),
                providerName: route.providerName,
                modelId: route.modelId,
                onContinuationDispatch,
                accountAutoPause: (name, provider, headers) => captureAccountAutoPauseAttempt(name, provider, { config, codex: admissionState.authCtx }, headers),
                onCodexWsQuota: codexWsQuotaObserver(admissionState.authCtx, route.provider, route.modelId),
                beforeDispatch: dispatchGuard(),
              }),
              route.provider.authMode === "forward")
              .then(adoptObservedResponse);
          },
          { abortSignal: upstream.signal, label: safeHostLabel(request.url), destination: errorDestinationLabel(request.url), attempts: allowance.attempts,
            overloadBackoff: overloadBackoff(),
            reserveRetrySpend, retryFrom: reserveRetrySpend() ? preserveFailureResponse : undefined, onSendsConsumed: recoveryAccounting.report,
            claimAmbiguousResend: recovery === "empty-completion" ? undefined : claimPreHeaderResend },
        );
      } catch (err) {
        return { failed: transportFailureResponse(err, replay) };
      } finally {
        // A no-op once the permit was used or once onSendsConsumed settled it; it only refunds
        // a reservation whose send never happened.
        allowance.permit?.release();
        request.releaseBodyObservation?.();
      }
    };

    // Keep recovery kinds in sync with the generic `recovery:` loop below.
    passthroughRecovery: for (;;) {
      // Credential and request-shape recovery use the same veto even on reset-only sends.
      await hasUpstreamReplayRefusal(upstreamResponse, upstream.signal, { requireCompleteBody: true });
      if (!isAutomaticReplayBlocked(upstreamResponse) && wasAccountAutoPaused(upstreamResponse) && route.provider.authMode !== "forward") {
        const recovered = await recoverAutoPausedAccount({ requestKey: transportState, reserve: reserveCredentialHop,
          remaining: transientSendCapFor(transientRetryPolicyFor(route.provider)?.attempts, sendBudgetState.targetSendsUsed),
          mapRefreshError: createAutoPauseRefreshErrorMapper(upstreamResponse, upstream, cleanupUpstreamAbort, copilotRefusalResponse, () => (options.abortSignal ?? req.signal).aborted, clientCancelledResponse),
          refresh: () => transportState.recoverAutoPausedSelection(parsed), refetch: () => rebuildAndRefetch("oauth-account-429"), setPermit: permit => { sendBudgetState.pendingHopPermit = permit; } });
        if (!recovered) break;
        if ("failed" in recovered) return recovered.failed;
        upstreamResponse = recovered; continue passthroughRecovery;
      }

    if (
      upstreamResponse.status === 401 && !wasPermanentAccountRefusal(upstreamResponse) && !isAutomaticReplayBlocked(upstreamResponse)
      && usesCodexForwardPoolAuth(admissionState.authCtx, route.provider)
      && codex401ReplayKind === null
    ) {
      codex401ReplayKind = admissionState.authCtx.kind === "pool" ? "stored" : "main";
      const canReplay = (transientSendPolicy() === null && sendBudgetState.adapterSendBudget?.explicitSendCeiling === undefined)
        || remainingTransientSendBudget(transientSendAttempts()) > 0;
      // Seal only a refusal with a replay plan; an unaffordable replay keeps the 401 final.
      const commit = canReplay ? transportState.createCredentialReplayAttempt(upstreamResponse.status, "oauth-401") : undefined;
      const poolAuthCtx = admissionState.authCtx.kind === "pool" ? admissionState.authCtx : undefined;
      const rejection = await readPool401(poolAuthCtx, upstreamResponse, upstream.signal);
      const retryFrom = canReplay && reserveRetrySpend() ? await retainPacedRetryResponse(upstreamResponse, upstream.signal) : undefined;
      if (canReplay && !retryFrom) void upstreamResponse.body?.cancel().catch(() => {});
      const poolReplay = poolAuthCtx
        ? await refreshPoolForwardAuth({ req, config, route, authCtx: poolAuthCtx, rejection, substituteMainCredential, options, logCtx: canReplay ? logCtx : undefined })
        : undefined;
      const replay = poolReplay
        ?? await refreshNativeMainForwardAuth({ req, config, route, authCtx: admissionState.authCtx, substituteMainCredential, options });
      if (poolAuthCtx && poolReplay && !poolReplay.ok && poolReplay.quarantine) {
        // A dead grant retires only the rejected credential generation (#2887).
        recordCodexUpstreamOutcome(config, poolAuthCtx.accountId, 401, {
          threadId: poolAuthCtx.affinityKey,
          fixedAccount: poolAuthCtx.fixedAccount,
          modelId: route.modelId,
          writerGeneration: poolAuthCtx.writerGeneration,
          credentialGeneration: poolReplay.quarantineGeneration ?? poolAuthCtx.generation, ...poolReplay.quarantineEvidence,
        });
      }
      // Keep the original 401 after refresh when another send is unaffordable.
      if (!commit) {
        if (!replay.ok) void replay.response.body?.cancel().catch(() => {});
        if (upstream.signal.aborted || req.signal.aborted) {
          void upstreamResponse.body?.cancel().catch(() => {});
          upstream.abort();
          releaseCodexAuthContextProbeLease(admissionState.authCtx);
          return clientCancelledResponse();
        }
        pool401OutcomeSettled = true;
        break passthroughRecovery;
      }
      if (!replay.ok) {
        void retryFrom?.body?.cancel().catch(() => undefined);
        upstream.abort();
        releaseCodexAuthContextProbeLease(admissionState.authCtx);
        return replay.response;
      }
      const rejectedAuthCtx = admissionState.authCtx;
      const rejectedAccountLabel = logCtx.accountLogLabel;
      const rejectedProvider = route.provider;
      admissionState.authCtx = replay.authCtx;
      if (retryFrom) logCtx.accountLogLabel = codexAuthContextLogLabel(replay.authCtx, config);
      route.provider = replay.provider;
      requestState.selectedForwardHeaders = withClaudeNativeSession(replay.headers, replay.provider, options.claudeNativeSessionId);
      const replayAdapter = resolveSelectionAdapter(
        resolveWireProtocolOverride(route.providerName, route.modelId, replay.provider, inboundWire, route.staticPolicy),
        config.cacheRetention,
      );
      if (!("passthrough" in replayAdapter) || !replayAdapter.passthrough) {
        upstream.abort();
        return formatErrorResponse(502, "upstream_error", "Native main refresh changed the provider wire unexpectedly");
      }
      bindRouteReasoningReplayScope({
        parsed,
        providerName: route.providerName,
        provider: replay.provider,
        adapterName: replayAdapter.name,
        codexAuthContext: admissionState.authCtx,
        forwardHeaders: requestState.selectedForwardHeaders,
      });
      try {
        applyJevQuotaPacing(parsed, route, admissionState.authCtx, Date.now(), config, requestState.selectedForwardHeaders, options.codexAuthPolicy);
        request = await replayAdapter.buildRequest(parsed, {
          headers: requestState.selectedForwardHeaders,
          providerName: route.providerName,
          translatorBudget,
        });
        refreshRequestToolAliases(request);
        refreshUndeclaredToolGuard(request);
        const replayBodyRefusal = refuseOversizedOutboundBody(request);
        if (replayBodyRefusal) return replayBodyRefusal;
        let replayNotified = false;
        upstreamResponse = await fetchCredentialReplay(commit, replayAdapter.name, () => {
          if (codex401ReplayKind === "stored" && !replayNotified) {
            replayNotified = true;
            options.onStoredPool401ReplayDispatched?.();
          }
        }, retryFrom);
      } catch (err) {
        return transportFailureResponse(err);
      } finally {
        request.releaseBodyObservation?.();
      }
      if (retryFrom && upstreamResponse === retryFrom) {
        admissionState.authCtx = rejectedAuthCtx;
        logCtx.accountLogLabel = rejectedAccountLabel;
        route.provider = rejectedProvider;
        releaseCodexAuthContextProbeLease(replay.authCtx);
        pool401OutcomeSettled = true;
        break passthroughRecovery;
      }
      continue passthroughRecovery;
    }

    if (usesCodexForwardPoolAuth(admissionState.authCtx, route.provider)) await readPool401(admissionState.authCtx, upstreamResponse, upstream.signal);
    if (codex401ReplayKind !== null && upstreamResponse.status === 401 && !wasPermanentAccountRefusal(upstreamResponse)) break;

    // Native Responses providers return before the generic adapter recovery loop below. Keep
    // their OAuth contract identical: one pre-stream 401 forces a credential refresh and one
    // rebuilt replay. xAI's current subscription models use this branch now that their official
    // Grok CLI catalog declares the Responses backend.
    if (
      upstreamResponse.status === 401 && !wasPermanentAccountRefusal(upstreamResponse) && !isAutomaticReplayBlocked(upstreamResponse)
      && isOAuth401ReplayProvider
      && transportState.sentOAuthSnapshot
      && !oauth401ReplayAttempted
      // Refused here, before the 401 body is cancelled: once it is gone the request can only
      // answer with a synthetic 502, which would report a proxy budget decision as an upstream
      // fault and throw away the credential evidence the client needs.
      && !sendBudgetExhausted(transientSendAttempts())
    ) {
      oauth401ReplayAttempted = transportState.oauth401ReplayAttempted = true;
      const commit = transportState.createCredentialReplayAttempt(upstreamResponse.status, "oauth-401");
      try { void upstreamResponse.body?.cancel().catch(() => {}); } catch { /* already consumed/closed */ }
      let refreshed: OAuthAccessSnapshot;
      try {
        refreshed = await refreshResolvedOAuthSelection(transportState.sentOAuthSnapshot);
      } catch (err) {
        upstream.abort();
        releaseCodexAuthContextProbeLease(admissionState.authCtx);
        if (options.abortSignal?.aborted || req.signal.aborted) return clientCancelledResponse();
        if (isRetryableOAuthRefreshRefusal(err, route.providerName)) return markProxyError(formatErrorResponse(503, "server_error", publicOAuthAuthenticationErrorMessage(err), { retryAfter: "1" }), publicOAuthErrorPresentation(err));
        return markProxyError(formatErrorResponse(401, "authentication_error", publicOAuthAuthenticationErrorMessage(err)), publicOAuthErrorPresentation(err));
      }
      if (route.provider.googleMode === "cloud-code-assist" && !refreshed.projectId) {
        upstream.abort();
        releaseCodexAuthContextProbeLease(admissionState.authCtx);
        return markProxyError(formatErrorResponse(401, "authentication_error", publicOAuthAuthenticationErrorMessage(new Error("Cloud Code Assist project is required"))));
      }
      if (route.providerName === "kiro") {
        parsed._kiroAuthContext = { ...(refreshed.kiro ?? {}) };
      }
      let refreshedProvider = resolveProviderTransport(
        route.providerName,
        {
          ...route.provider,
          apiKey: refreshed.accessToken,
          ...(refreshed.projectId ? { project: refreshed.projectId } : {}),
        },
        parsed.options.promptCacheKey,
        route.providerName === "github-copilot"
          ? resolveCopilotApiBaseUrl(refreshed.apiBaseUrl)
          : undefined,
      );
      try { await resolveCopilotSelection(parsed, false, refreshedProvider); }
      catch (err) { return transportFailureResponse(err); }
      refreshedProvider = route.provider;
      if (route.providerName !== "github-copilot") {
        transportState.sentOAuthSnapshot = refreshed;
        transportState.replayOAuthCredentialSnapshot = { accountId: refreshed.accountId, generation: refreshed.generation };
      }
      const refreshedAdapter = resolveSelectionAdapter(
        resolveWireProtocolOverride(route.providerName, route.modelId, refreshedProvider, inboundWire, route.staticPolicy),
        config.cacheRetention,
      );
      bindRefreshedAdapter(refreshedAdapter, false);
      if (!("passthrough" in refreshedAdapter) || !refreshedAdapter.passthrough) {
        if (route.providerName === "github-copilot" && refreshedAdapter.name === "openai-chat") {
          return handoffToChat(refreshedAdapter, commit);
        }
        upstream.abort();
        return formatErrorResponse(502, "upstream_error", "OAuth refresh changed the provider wire unexpectedly");
      }
      try {
        request = await refreshedAdapter.buildRequest(parsed, {
          headers: requestState.selectedForwardHeaders,
          providerName: route.providerName,
          translatorBudget,
        });
        refreshRequestToolAliases(request);
      } catch (err) {
        if (err instanceof CodexInstallationIdUnavailableError || err instanceof ContinuationReplayRequiredError) return transportFailureResponse(err);
        upstream.abort();
        if (options.abortSignal?.aborted) return clientCancelledResponse();
        const msg = err instanceof Error ? err.message : String(err);
        return formatErrorResponse(400, "invalid_request_error", redactSecretString(msg));
      }
      refreshUndeclaredToolGuard(request);
      const refreshedBodyRefusal = refuseOversizedOutboundBody(request);
      if (refreshedBodyRefusal) return refreshedBodyRefusal;
      try {
        upstreamResponse = await fetchCredentialReplay(commit, refreshedAdapter.name);
      } catch (err) {
        return transportFailureResponse(err, commit);
      } finally {
        request.releaseBodyObservation?.();
      }
    }

    if (oauth401ReplayAttempted) {
      await hasUpstreamReplayRefusal(upstreamResponse, upstream.signal, { requireCompleteBody: true });
    }
    if (upstreamResponse.status === 429 && !isReplayRefusalResponse(upstreamResponse)
      && isAutomaticReplayBlocked(upstreamResponse) && transportState.genericFailoverAccountId) {
      // The real refusal still informs later account selection. Record its cooldown
      // without committing a rotation or reserving another physical send.
      rotateGenericOAuthAccountOn429(config, route.providerName, transportState.genericFailoverAccountId,
        upstreamResponse.headers.get("retry-after"), Date.now(), route.modelId, false);
    }

    // Native Responses returns before the generic adapter's OAuth rotation loop. Keep
    // the same quorum, cooldown and request budget here, before any client bytes flow.
   if (
     upstreamResponse.status === 429
      // Not a provider rate limit when this proxy synthesized it for a refused reset
      // replay; rotating accounts on it would re-send an inference that may already
      // have run and would cool down an account that refused nothing.
      && !isAutomaticReplayBlocked(upstreamResponse)
     && transportState.genericFailoverAccountId
      && transportState.genericFailovers < transportState.genericFailoverLimit
      && isGenericOAuthFailoverEnabled(config, route.providerName)
    ) {
      // The roster cap above is one half of the bound; the request's shared budget is the
      // other. A refused hop leaves the real 429 -- body, Retry-After and any quota evidence
      // -- exactly as upstream sent it.
      const hop = reserveCredentialHop(
        "auth-recovery",
        `${route.providerName}|${route.modelId}|oauth-account-429`,
        true,
      );
      if (hop.allowed) {
        let transferred = false;
        try {
          const nextAccountId = rotateGenericOAuthAccountOn429(
            config, route.providerName, transportState.genericFailoverAccountId,
            upstreamResponse.headers.get("retry-after"),
            Date.now(),
            route.modelId,
          );
          let snapshot: OAuthAccessSnapshot | undefined;
          let commit: CredentialReplay | undefined;
          if (nextAccountId) {
            commit = transportState.createCredentialReplayAttempt(upstreamResponse.status, "oauth-account-429");
            try { snapshot = await failoverAccountSnapshot(route.providerName, nextAccountId); }
            catch { /* Keep the original 429 body readable when the next credential is unavailable. */ }
          }
          if (snapshot && await applyFailoverSnapshot(snapshot)) {
            transportState.genericFailovers += 1;
            route.provider = resolveProviderTransport(
              route.providerName, route.provider, parsed.options.promptCacheKey, transportState.sentOAuthSnapshot?.apiBaseUrl,
            );
            const rotatedAdapter = resolveSelectionAdapter(
              resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy),
              config.cacheRetention,
            );
            bindRefreshedAdapter(rotatedAdapter, false);
            try { void upstreamResponse.body?.cancel().catch(() => {}); } catch { /* already closed */ }
            sendBudgetState.pendingHopPermit = hop.permit;
            if (route.providerName === "github-copilot" && rotatedAdapter.name === "openai-chat") {
              transferred = true;
              return handoffToChat(rotatedAdapter, commit);
            }
            const result = await rebuildAndRefetch("oauth-account-429", undefined, commit);
            sendBudgetState.pendingHopPermit = undefined;
            if ("failed" in result) return result.failed;
            upstreamResponse = result;
            continue passthroughRecovery;
          }
        } catch (err) {
          try { void upstreamResponse.body?.cancel().catch(() => {}); } catch { /* already closed */ }
          return transportFailureResponse(err);
        } finally {
          if (!transferred) {
            if (sendBudgetState.pendingHopPermit === hop.permit) sendBudgetState.pendingHopPermit = undefined;
            hop.permit?.release();
          }
        }
      } else {
        // The activation quorum ignores cooldowns; prove that the selector has a live alternate
        // before describing this as a recovery that only the shared request budget withheld.
        if (hasEligibleGenericOAuthFailoverTarget(
          route.providerName, transportState.genericFailoverAccountId, Date.now(), route.modelId,
        )) noteAttemptRecoveryWithheld(logCtx.activeAttempt, "rotation-send-budget");
      }
    }
    // Same-target 429 wait-and-retry (opt-in `retryOn429`) for key-auth providers on the
    // passthrough wire. This branch returns before the recovery loop below, so Responses-shaped
    // key-auth gateways (e.g. the built-in DeepSeek preset) would otherwise surface 429
    // immediately with no same-key replay. Pre-stream only — nothing has been relayed yet, so
    // the replay is lossless (same invariant as the recovery loop). Forward/OAuth providers
    // keep their pool logic below (rateLimitRetryPolicyFor returns null for them).
   while (
     upstreamResponse.status === 429
      && !isAutomaticReplayBlocked(upstreamResponse)
     && rateLimitPolicy !== null && providerAffinityGenerationIsCurrent(config, route.providerName, route.provider)
      && rateLimitRetries < rateLimitPolicy.attempts
      // Checked here rather than inside the helper: prepareSameTarget429Wait releases the 429
      // body, so a refusal discovered after the wait can no longer return the real rate-limit
      // answer and would surface a synthetic 502 instead.
      && !sendBudgetExhausted(transientSendAttempts())
    ) {
      rateLimitRetries += 1;
      // Release unread body + deliberate wait via the shared same-target helper.
      const retryAfterHeader = upstreamResponse.headers.get("retry-after");
      const retryFrom = reserveRetrySpend() ? await retainPacedRetryResponse(upstreamResponse, upstream.signal) : undefined;
      try {
        for await (const _ of prepareSameTarget429Wait({
          body: retryFrom ? null : upstreamResponse.body,
          signal: options.abortSignal,
          delayMs: rateLimitRetryDelayMs(rateLimitPolicy, retryAfterHeader, Date.now()),
        })) {
          // pre-stream: no stall watchdog to feed
        }
      } catch {
        upstream.abort();
        return clientCancelledResponse();
      }
      // Client cancellation wins over any stale timer edge: re-check before dispatching the
      // replay so the wire never starts work for a request the client already abandoned.
      if (options.abortSignal?.aborted || upstream.signal.aborted) {
        upstream.abort();
        return clientCancelledResponse();
      }
      const failoverAccounting = sendAccounting();
      try {
        upstreamResponse = await fetchWithTransientRetry(
          recovery => {
            // The first send of every replay is itself a rate-limit retry; inner transient-5xx
            // recoveries keep their own label (recovery is provided for those).
            transportState.noteRoutedAttemptSend(passthroughEstimate, recovery ?? "rate-limit-429");
            return fetchWithHeaderTimeout(request.url, applyUpstreamRecoveryInit({
              method: request.method,
              headers: request.headers,
              body: request.body,
            }, recovery), upstream.signal, sendConnectMs(), upstreamRequestsStream,
              providerFetch(route.provider, options.codexWsRuntimeIdentity, { account: accountRoute, codexWsCooldown,
                httpOnly: canonicalBufferedJson, codexWsCaller, captureCodexWsRecovery: capturePhysicalSendRecovery, onRecoveryPhysicalDispatch: recordPhysicalSend(),
                nativeControl: nativeResponseControlEligible(route.provider, options.nativeControl) && options.inboundTransport === "websocket" && !options.comboAttempt
                  && responseEffects.plaintextV2AgentMessageToolNames.size === 0
                  ? options.nativeControl : undefined,
                dispatchOverride: oauthDispatch(request, parsed, "passthrough"),
                onWireSend,
                onPhysicalDispatch: recordPhysicalSend(failoverAccounting.onPhysicalDispatch),
                providerName: route.providerName,
                modelId: route.modelId,
                onContinuationDispatch,
                accountAutoPause: (name, provider, headers) => captureAccountAutoPauseAttempt(name, provider, { config, codex: admissionState.authCtx }, headers),
                onCodexWsQuota: codexWsQuotaObserver(admissionState.authCtx, route.provider, route.modelId),
                beforeDispatch: dispatchGuard(),
              }),
              route.provider.authMode === "forward")
              .then(adoptObservedResponse);
          },
          { abortSignal: upstream.signal, label: safeHostLabel(request.url), destination: errorDestinationLabel(request.url), attempts: remainingTransientSendBudget(transientSendAttempts()),
            overloadBackoff: overloadBackoff(),
            reserveRetrySpend, retryFrom, onSendsConsumed: failoverAccounting.report, claimAmbiguousResend: claimPreHeaderResend },
        );
      } catch (err) {
        return transportFailureResponse(err);
      }
      if (retryFrom && upstreamResponse === retryFrom) break passthroughRecovery;
      await hasUpstreamReplayRefusal(upstreamResponse, upstream.signal, { requireCompleteBody: true });
    }
    if (upstreamResponse.status === 429 && request.tierLog?.outcome.firstPartyOpenAiFlexModel
      && await isOpenAiFlexCapacityResponse(upstreamResponse, upstream.signal)) break passthroughRecovery;
    const keyRotation = await rotatePassthroughKeyOn429({ config, route, parsed, response: upstreamResponse, adapterName: transportState.adapter.name, signal: upstream.signal, onResponseReplaced: next => { upstreamResponse = next; }, budgetSpent: () => sendBudgetExhausted(transientSendAttempts()), refetch: () => rebuildAndRefetch("key-429") }); if (keyRotation) { if ("failed" in keyRotation) return keyRotation.failed; upstreamResponse = keyRotation; continue passthroughRecovery; }
    const captureAffinityResponse = (
      response: Response,
      captureAuthCtx: CodexAuthContext = admissionState.authCtx,
      captureRequest: Awaited<ReturnType<typeof transportState.adapter.buildRequest>> = request,
      credentialSubstituted = substituteMainCredential
        || captureAuthCtx.kind === "pool"
        || captureAuthCtx.kind === "main-pool",
    ): void => {
      capturePassthroughAffinity(response, req.headers, captureRequest.headers, captureAuthCtx, route, parsed.modelId, credentialSubstituted);
    };
    recordDistributedResponseFailure(lastDistributedResponse ?? upstreamResponse, config, route.providerName, options.abortSignal);
    captureAffinityResponse(upstreamResponse);
    const poolRotation = await rotateCodexPoolOnRefusals({
      traversal: poolTraversal,
      upstreamResponse,
      authCtx: admissionState.authCtx,
      callerAuthHeaders,
      config,
      route,
      parsed,
      logCtx,
      options: { ...options, workflowRootId, codexWsCooldown },
      codex401ReplayKind,
      configuredSendsRemaining: () => transientSendPolicy() ? transientSendAttempts()
        : compactHandoffSendCeiling === undefined ? undefined : Math.max(0, compactHandoffSendCeiling - sendBudgetState.sendsUsed),
      upstream,
      connectMs,
      stream: upstreamRequestsStream,
      httpOnly: canonicalBufferedJson,
      preOutputRefusalHold,
      observeModelDenial: (response, authCtx) => observePassthroughCodexModelDenial(response, authCtx, route.modelId, parsed.modelId, options.abortSignal),
      onPhysicalSend: (retryRequest, body) => {
        sendBudgetState.noteTargetSends(1);
        replayGuard.record(retryRequest, body);
        observePhysicalSend(retryRequest);
      },
      onResponse: (response, retryAuthCtx, retryRequest) => {
        adoptCodexWsStage(response, logCtx);
        captureAffinityResponse(response, retryAuthCtx, retryRequest, retryAuthCtx.kind !== "main");
      },
      onRetried: retry => {
        admissionState.authCtx = retry.authCtx;
        request = retry.request;
        refreshRequestToolAliases(request);
        refreshUndeclaredToolGuard(request);
        requestState.selectedForwardHeaders = retry.selectedForwardHeaders;
        // Keep subagent quota-failure health keyed to the account that actually served.
        requestState.subagentFallbackAccountId = retry.authCtx.accountId;
      },
    });
    if (poolRotation.kind === "transport") {
      admissionState.authCtx = poolRotation.authCtx;
      return transportFailureResponse(poolRotation.error);
    }
    upstreamResponse = poolRotation.upstreamResponse;
    // #6969: a projection nothing above recovered goes on as the original stream, before any reader.
    upstreamResponse = preOutputRefusals.restore(upstreamResponse);
    // The deterministic route record cannot classify history it never observed (restart, expiry,
    // eviction, or an older transcript). Inspect only a bounded clone of a 4xx whose exact outbound
    // Responses body still carries opaque state, then rebuild once through the ordinary adapter
    // sanitation path. A second rejection falls through unchanged because the guard stays armed.
    if (!isAutomaticReplayBlocked(upstreamResponse) && !configuredTransientSendBudgetExhausted()) {
      const opaqueBlobRecovery = await attemptOpaqueBlobRecovery({
        response: upstreamResponse,
        outboundBody: request.body,
        adapterName: transportState.adapter.name,
        parsed,
        guard: opaqueBlobRecoveryGuard,
        signal: upstream.signal,
        preserveResponse: reserveRetrySpend(),
      }, rebuildAndRefetch);
      if (opaqueBlobRecovery.kind === "failed") return opaqueBlobRecovery.response;
      if (opaqueBlobRecovery.kind === "recovered") {
        upstreamResponse = opaqueBlobRecovery.response;
        continue passthroughRecovery;
      }
    } else if (upstreamResponse.status === 400 && isAutomaticReplayBlocked(upstreamResponse)) {
      // A vetoed refusal keeps its original failure and is never resent. Only the client's next
      // request may omit the ciphertext this destination refused (#9701).
      await rememberVetoedReasoningCiphertextRejection({
        response: upstreamResponse, outboundBody: request.body, parsed, signal: upstream.signal,
      });
    }

    const recoveryContentType = upstreamResponse.headers.get("content-type")?.toLowerCase() ?? "";
    const streamedFunctionOutputCandidate = upstreamResponse.ok
      && !isAutomaticReplayBlocked(upstreamResponse)
      && !!upstreamResponse.body
      && (recoveryContentType.includes("text/event-stream") || (!recoveryContentType && upstreamRequestsStream))
      && !opaqueBlobRecoveryGuard.attempted
      && !configuredTransientSendBudgetExhausted()
      && (outboundResponsesBodyCarriesEncryptedFunctionOutput(request.body) || (!sendBudgetState.ambiguousResendSpent && retainedReasoningStreamCandidate(parsed, request.body)));
    if (streamedFunctionOutputCandidate) {
      const preflightLog: RequestLogContext = { model: logCtx.model, provider: logCtx.provider };
      const preflight = await preflightComboStreamResponse(upstreamResponse, preflightLog,
        payload => {
          if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
          const type = (payload as { type?: unknown }).type;
          const decryptRejection = (type === "error" || type === "response.failed" || type === "response.incomplete")
            && isEncryptedFunctionOutputRejection(JSON.stringify(payload));
          // `detail` is a real WebSocket error shape but the generic preflight failure projector
          // intentionally understands only Responses error/message fields. Preserve only this
          // exact identity so the projected 502 can enter the existing single-shot recovery.
          if (decryptRejection) preflightLog.upstreamError = ENCRYPTED_FUNCTION_OUTPUT_REJECTION;
          return decryptRejection || (!sendBudgetState.ambiguousResendSpent && retainedReasoningStreamRejection(payload, parsed, request.body, preflightLog));
        }, {
          allowMissingContentType: !recoveryContentType && upstreamRequestsStream,
          replayReadErrors: true,
        });
      if (options.abortSignal?.aborted) return transportFailureResponse(options.abortSignal.reason);
      upstreamResponse = preflight.response;
      if (preflight.kind === "failed") {
        // A zero-output failure does not undo an ambiguous replacement already sent.
        if (!isAutomaticReplayBlocked(upstreamResponse) && !configuredTransientSendBudgetExhausted() && !sendBudgetState.ambiguousResendSpent) {
          const streamedOpaqueRecovery = await attemptOpaqueBlobRecovery({
            response: upstreamResponse,
            outboundBody: request.body,
            adapterName: transportState.adapter.name,
            parsed,
            guard: opaqueBlobRecoveryGuard,
            signal: upstream.signal,
            preserveResponse: reserveRetrySpend(),
          }, rebuildAndRefetch);
          if (streamedOpaqueRecovery.kind === "failed") return streamedOpaqueRecovery.response;
          if (streamedOpaqueRecovery.kind === "recovered") {
            resetStreamedOpaqueBlobLogContext(logCtx);
            upstreamResponse = streamedOpaqueRecovery.response;
            continue passthroughRecovery;
          }
        }
        logCtx.upstreamError = preflightLog.upstreamError;
        logCtx.terminalHttpStatus = preflightLog.terminalHttpStatus; logCtx.terminalResetAt = preflightLog.terminalResetAt;
        logCtx.terminalErrorCode = preflightLog.terminalErrorCode;
        logCtx.terminalIncompleteReason = preflightLog.terminalIncompleteReason;
        // The projected failure must not invite another send after the replacement was spent.
        if (sendBudgetState.ambiguousResendSpent) upstreamResponse = await settleOperatorReplacement(upstreamResponse, upstream.signal);
      }
    }
    // Console Go (opencode-zen / opencode-go) intermittently rejects a body it accepts seconds
    // later with 400 invalid_request_error / "Invalid upload request." Replay the byte-identical
    // request once after the exact gateway rejection. Single-shot guard.
    // This recovery reuses the captured request; other recovery kinds still rebuild.
    if (!isAutomaticReplayBlocked(upstreamResponse) && !consoleGoUploadRetryGuard.attempted) {
      const uploadRejectionBody = await consoleGoUploadRejectionBody(
        upstreamResponse,
        consoleGoUploadRetryGuard.attempted,
        upstream.signal,
      );
      if (uploadRejectionBody !== undefined
        && !replayRefusalBodyCode(uploadRejectionBody)
        && !configuredTransientSendBudgetExhausted()
        && isTransientConsoleGoUploadRejection({
          status: upstreamResponse.status,
          errorBody: uploadRejectionBody,
          outboundUrl: request.url,
        })) {
        consoleGoUploadRetryGuard.attempted = true;
        try { void upstreamResponse.body?.cancel().catch(() => {}); } catch { /* already consumed/closed */ }
        if (!upstream.signal.aborted) {
          try {
            await sleepWithAbort(CONSOLE_GO_UPLOAD_RETRY_DELAY_MS, upstream.signal);
          } catch { return clientCancelledResponse(); }
        }
        if (upstream.signal.aborted) return clientCancelledResponse();
        const result = await rebuildAndRefetch("console-go-upload-retry");
        if ("failed" in result) return result.failed;
        upstreamResponse = result;
        continue passthroughRecovery;
      }
    }
    // Learn each refused effort. Direct requests repair once and Combo targets can walk the ladder.
    const downgrade = isReplayRefusalResponse(upstreamResponse) ? undefined
      : await refusedReasoningEffortDowngrade(upstreamResponse, upstream.signal, reasoningEffortDowngradeGuard,
        options.comboAttempt, { provider: route.provider, modelId: parsed.modelId, requested: parsed.options.reasoning });
    if (downgrade && !isAutomaticReplayBlocked(upstreamResponse) && !configuredTransientSendBudgetExhausted()) {
      reasoningEffortDowngradeGuard.attempted = true;
      parsed.options.reasoning = downgrade.effort;
      parsed._rawBody = withRawBodyReasoningEffort(parsed._rawBody, downgrade.effort);
      const refusal = reserveRetrySpend() ? await retainPacedRetryResponse(upstreamResponse, upstream.signal)
        : options.comboAttempt ? upstreamResponse : undefined;
      if (!refusal) try { void upstreamResponse.body?.cancel().catch(() => {}); } catch { /* already consumed/closed */ }
      const result = await rebuildAndRefetch("reasoning-effort-downgrade", refusal);
      if ("failed" in result) return result.failed;
      if (refusal && refusal !== result) try { void refusal.body?.cancel().catch(() => {}); } catch { /* already consumed/closed */ }
      upstreamResponse = result;
      continue passthroughRecovery;
    }

    // The WebSocket row of the same table (#4191). A Codex socket that closed or failed under its
    // create frame, before any Responses event, settled as a non-replayable 502 and every leg above
    // let it through. Whether the turn ran upstream is as unknown as after a reset before the head,
    // so the same grant decides, asked with the stage the exchange reached. The replacement's answer
    // then goes round the loop like any other, and once the grant is spent nothing may send the
    // turn a third time.
    const socketDeathStage = codexWsSocketDeathStage(upstreamResponse);
    if (
      socketDeathStage
      && !upstream.signal.aborted
      // Asked before the gate, which claims last: a replacement the budget cannot fund must not
      // spend the request's one grant.
      && remainingTransientSendBudget(transientSendAttempts()) > 0
      && claimRecoveryResend(socketDeathStage)
    ) {
      console.warn(`[upstream-retry] codex websocket died before any Responses event (${safeHostLabel(request.url)}); `
        + "using one replacement over HTTP");
      let replacement: Response | undefined;
      let unsafeReplacement = false, replacementReset = false;
      while (!replacement) {
        try {
          replacement = await sendAmbiguousReplacement().then(adoptObservedResponse);
        } catch (err) {
          if (upstream.signal.aborted) return transportFailureResponse(err);
          replacementReset = isConnectionResetError(err);
          if (reserveRetrySpend() && err instanceof SendBudgetExhaustedError) break passthroughRecovery;
          if (err instanceof UnsafePhysicalReplacement) { unsafeReplacement = true; break; }
          // A replacement that reset before its head is the pre-header row again: a configured
          // second grant (and a send the budget can still fund) may buy one more send. The gate
          // claims from the request's finite allowance, so this loop is bounded by it.
          if (
            isConnectionResetError(err)
            && remainingTransientSendBudget(transientSendAttempts()) > 0
            && claimPreHeaderResend()
          ) continue;
          break;
        }
      }
      // The first send may already have run the turn, so a replacement that failed settles as
      // the refusal rather than as a transport error the client would retry.
      if (unsafeReplacement) break passthroughRecovery;
      try { void upstreamResponse.body?.cancel().catch(() => {}); } catch { /* already consumed/closed */ }
      upstreamResponse = replacement ? await settleOperatorReplacement(replacement, upstream.signal)
        : replayRefusalResponse(replacementReset ? { code: "connection_reset" } : undefined); // Logs keep the observed reset.
      continue passthroughRecovery;
    }

    // The post-header row of the same table. A native SSE body can die after the head with the
    // caller having observed nothing, which is the identical question the pre-header helper
    // answers -- and the identical grant, because both claim from this request's one allowance.
    const streamRecoveryContentType = upstreamResponse.headers.get("content-type")?.toLowerCase() ?? "";
    const protocolRecoveryCandidate = upstreamResponse.ok
      && !!upstreamResponse.body
      && !isAutomaticReplayBlocked(upstreamResponse)
      // The WebSocket transport settles its own ambiguous failures and marks them
      // non-replayable; re-reading its body here would be a second owner of one exchange.
      && !isCodexWsUpstreamResponse(upstreamResponse)
      // A downstream WebSocket turn that fell back to HTTP must relay response.created
      // immediately so the client can address the turn and receive explicit control refusal.
      // This preflight retains that event until output commits, so the two contracts cannot
      // share one body owner.
      && !(options.nativeControl && options.inboundTransport === "websocket")
      // Only a self-contained request can be replaced; any other preflight only delays its head.
      && ambiguousResend()?.selfContained === true
      && remainingTransientSendBudget(transientSendAttempts()) > 0
      && (streamRecoveryContentType.includes("text/event-stream") || (!streamRecoveryContentType && upstreamRequestsStream));
    if (protocolRecoveryCandidate) {
      const grokOAuthLogCtx = isXaiGrokOAuth(route.providerName, route.provider) ? logCtx : undefined;
      // Selection may publish the replacement's own head until one is committed; see the helper.
      upstreamResponse = await selectPassthroughResetResponse(
        upstreamResponse, admissionState,
        { model: logCtx.model, provider: logCtx.provider },
        (error, stage, signal, accepts) => refetchAfterProtocolSafeReset(
          (signal = upstream.signal) => sendAmbiguousReplacement(signal).then(adoptObservedResponse),
          error,
          {
            abortSignal: AbortSignal.any([upstream.signal, signal]),
            label: safeHostLabel(request.url), destination: errorDestinationLabel(request.url),
            attempts: remainingTransientSendBudget(transientSendAttempts()),
            // The observed stage gates the same replacement grant as pre-header recovery.
            authorize: () => claimRecoveryResend(stage),
            acceptTerminalRefusal: true,
            projectTerminalRefusal: grokOAuthLogCtx ? candidate => projectXaiResetRefusal(candidate, signal, grokOAuthLogCtx) : undefined,
            acceptResponse: candidate => accepts(candidate) && isResetReplacementStream(candidate, upstreamRequestsStream),
          },
        ),
        { request, config, signal: upstream.signal, allowMissingContentType: !streamRecoveryContentType && upstreamRequestsStream, grokOAuthLogCtx,
          delivery: canonicalBufferedJson ? "buffered-json" : options.comboAttempt ? "combo-child" : "direct-stream" },
      );
    }
    break;
    }

  upstreamResponse = await guardPassthroughCompletion(
    upstreamResponse, request, config, upstream.signal, logCtx, rebuildAndRefetch,
  );
  // Where this relay dials upstream. Local infrastructure (loopback / private / `.local` / `.lan`)
  // is operator-trusted and its silent phases are normal. Use the refreshed serving URL.
  const localUpstream = isLocalUpstream(request.url);

  return {
    kind: undefined,
    codexSafetyBufferingOptions,
    imageGenCallAliases,
    routedCustomToolNames,
    routedCustomToolRepairNames,
    routedToolSearchNames,
    rememberPassthroughResponse,
    selfNamedNamespaceScrubAuthorization,
    providerExecutedCallTypes,
    get request(): Awaited<ReturnType<typeof transportState.adapter.buildRequest>> {
      return request;
    },
    set request(value: Awaited<ReturnType<typeof transportState.adapter.buildRequest>>) {
      request = value;
    },
    functionRepairSchemas,
    get outboundRequestBody(): Record<string, unknown> | undefined {
      return outboundRequestScope;
    },
    set outboundRequestBody(value: Record<string, unknown> | undefined) {
      outboundRequestScope = outboundToolScope(value);
    },
    declaredWireToolNames,
    declaredBareWireToolNames,
    recoverableBareCustomWireToolNames,
    declaredNamelessClientCallTypes,
    authorizedBareNamespaceToolAliases,
    normalizeFunctionCompletionJson,
    get undeclaredToolGuardActive(): typeof undeclaredToolGuardActive {
      return undeclaredToolGuardActive;
    },
    set undeclaredToolGuardActive(value: typeof undeclaredToolGuardActive) {
      undeclaredToolGuardActive = value;
    },
    noteInspectedPayload,
    rememberPassthroughResponseChecked,
    upstream,
    connectMs: resolveConnectTimeoutMs(config.connectTimeoutMs, { localUpstream }),
    localUpstream,
    upstreamResponse,
    pool401OutcomeSettled,
    terminalOutcomeRecorded: preOutputRefusals.outcomeRecorded,
  };
}

export type PassthroughExchange = Exclude<Awaited<ReturnType<typeof preparePassthroughExchange>>, Response | PassthroughAdapterHandoff>;
