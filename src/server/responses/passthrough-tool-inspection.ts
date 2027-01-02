import type { AdapterRequest, ProviderAdapter } from "../../adapters/base";
import type { ResponsesTerminalStatus } from "../../bridge";
import { releaseCodexAuthContextProbeLease } from "../../codex/auth-context";
import { captureCurrentPhysicalSendUsage } from "../../lib/request-execution-budget";
import { transientRetryPolicyFor } from "../../providers/key-failover";
import { isMuseSubscriptionUsagePayload, parseMuseSubscriptionUsage } from "../../providers/muse-subscription-usage";
import { isCanonicalOpenAiForwardProvider, isOpenAiOperatedResponsesDestination } from "../../providers/openai-tiers";
import { hasPassiveAccountQuota, recordPassiveAccountQuota } from "../../providers/quota";
import { isXaiResponsesDestination } from "../../providers/xai-transport";
import { restoreRoutedCustomCalls } from "../../responses/custom-tool-compat";
import { collectFunctionCallRepairSchemas, repairFunctionCallsInJson } from "../../responses/function-call-compat";
import { restoreMuseToolNames } from "../../responses/muse-tool-name-alias";
import { restoreRoutedNamespaceCalls } from "../../responses/namespace-tool-compat";
import { restorePlaintextV2AgentMessageCalls } from "../../responses/plaintext-v2-agent-messages";
import { isBodyNonPersistable, rememberResponseState } from "../../responses/state";
import { recordSessionInspectorAdapterRequest } from "../../session-inspector/request-log-hook";
import { CODE_MODE_EXEC_TOOL_NAME } from "../../types";
import { createTerminalStatusTracker } from "../relay";
import { codexSafetyBufferingFilterOptions } from "../relay-passthrough-headers";
import { recordAdapterReasoning, recordAttemptCredentialSource, sealRequestAttemptIdentity } from "../request-log";
import { failedTerminalUsage } from "../request-log-payload";
import { imageGenToolCallAliases } from "../responses-image-gen-repair";
import { collectSelfNamedNamespaceScrubAuthorization } from "../responses-self-named-namespace-scrub";
import { hasResponsesSnapshotRepair, repairResponsesSnapshotJson } from "../responses-snapshot-repair";
import { collectDeclaredBareCustomWireToolNames, collectDeclaredBareWireToolNames, collectDeclaredNamelessClientCallTypes, collectDeclaredWireToolNames, collectProviderExecutedCallTypes, currentTurnWireToolCatalogBody, hasExplicitEmptyToolCatalog, hasExplicitWireToolCatalog, normalizeDefaultNamespaceInResponse, type ProviderExecutedCallType, undeclaredToolCallName, undeclaredToolCallNameInResponse } from "../responses-undeclared-tool-guard";
import { createAutoPauseRefreshErrorMapper } from "./account-auto-pause-recovery";
import { authorizedBareNamespaceToolAliases as authorizedBareNamespaceAliases } from "./bare-namespace-aliases";
import { attachInheritedConfigurationUpdateReasoning, bindConfigurationUpdateEffortScope, buildPassthroughConfigurationUpdateEffortScope, rememberConfigurationUpdateEffortForLog, rememberInspectedConfigurationUpdateEffort } from "./configuration-update-effort";
import { clientCancelledResponse } from "./core-errors";
import type { ResponsesAdmissionState, ResponsesRequestContext } from "./core-options";
import { bindRouteReasoningReplayScope } from "./core-replay";
import { NativeInjectionReplay } from "./native-injection-replay";
import { nativeResponseControlEligible } from "./native-response-control";
import { NativeSteeringReplay } from "./native-steering-replay";
import { createSteeringSettingsNormalizer } from "./native-steering-policy";
import { outboundToolScope } from "./outbound-request-body";
import { passthroughBuildErrorResponse } from "./passthrough-build-error";
import { parseOutboundRequestBody } from "./passthrough-completion";
import { recoverAutoPausedAccount } from "./passthrough-key-rotation";
import type { PassthroughAdapterHandoff, PassthroughCredentialReplay, PassthroughDispatchEnv, PassthroughRebuildFn, PassthroughRequestState, PassthroughTransportState } from "./passthrough-send-recovery";
import type { PreparedResponsesRequest } from "./request-prepare";
import { transientSendCapFor } from "./request-send-budget";
import type { ResponsesTransport } from "./request-transport";
import type { ResponsesEffects } from "./response-effects";
import { backfillResponsesFieldsJson } from "./responses-field-backfill";

type PassthroughToolRequestState = Pick<
  PreparedResponsesRequest,
  | "route" | "toolBridgeMaps" | "parsed" | "translatorBudget" | "responseStateOptions"
  | "clientRequestedStream" | "inboundWire" | "clientDeclaredEmptyToolCatalog"
>;

type PassthroughToolEffects = Pick<
  ResponsesEffects,
  | "routedMuseToolNameAliases" | "plaintextV2AgentMessageToolNames" | "routedNamespaceToolAliases"
  | "plaintextV2AgentMessageAliasedToolNames" | "notifyResponseComplete"
>;

interface ToolInspectionMutableState {
  outboundRequestScope: Record<string, unknown> | undefined; undeclaredToolGuardActive: boolean;
  inspectionSawUndeclaredTool: boolean; inspectedTerminal: ResponsesTerminalStatus | null;
  inspectedCompletionSeen: boolean; firstTerminalAllowsRecall: boolean;
  recordComboSpend: ReturnType<typeof captureCurrentPhysicalSendUsage>;
}

interface ToolInspectionShared {
  requestContext: Pick<ResponsesRequestContext, "config" | "logCtx" | "options" | "req">;
  requestState: PassthroughToolRequestState;
  transportState: Pick<ResponsesTransport, "genericFailoverAccountId" | "passiveQuotaWriterGeneration">;
  responseEffects: PassthroughToolEffects;
  replayedInputPrefixLength: number; clientToolAuthorizationBody: unknown; clientExplicitWireToolCatalog: boolean;
  clientDeclaredWireToolNames: ReadonlySet<string>; clientDeclaredBareWireToolNames: ReadonlySet<string>;
  clientDeclaredNamelessCallTypes: ReadonlySet<string>; providerExecutedCallTypes: Set<ProviderExecutedCallType>;
  functionRepairSchemas: ReturnType<typeof collectFunctionCallRepairSchemas>;
  routedCustomToolNames: Set<string>; routedCustomToolRepairNames: Set<string>;
  recoverableBareCustomWireToolNames: Set<string>; declaredWireToolNames: Set<string>;
  declaredBareWireToolNames: Set<string>; declaredNamelessClientCallTypes: Set<string>;
  authorizedBareNamespaceToolAliases: ReturnType<typeof authorizedBareNamespaceAliases>;
  rememberPassthroughResponse: ((response: { id?: unknown; output?: unknown; status?: unknown }) => void) | undefined;
  restoreAuthorizedBareNamespaceToolCalls: (value: unknown) => unknown;
  normalizeFunctionCompletionJson: (text: string) => string;
  inspectedTerminalStatus: ReturnType<typeof createTerminalStatusTracker>;
  passiveQuotaObserved: boolean; state: ToolInspectionMutableState;
}

function configureNativeControlReplay(args: {
  requestContext: Pick<ResponsesRequestContext, "config" | "options" | "req">;
  requestState: PassthroughToolRequestState;
  passthroughRecordEligible: boolean;
}): void {
  const { config, options, req } = args.requestContext;
  const { parsed, route, responseStateOptions } = args.requestState;
  if (!options.nativeControl || !nativeResponseControlEligible(route.provider, options.nativeControl)
    || options.inboundTransport !== "websocket" || options.comboAttempt) {
    return;
  }
  const body = parsed._rawBody as Record<string, unknown>;
  if (options.nativeControl.kind === "steering") {
    options.nativeControl.normalizeContinuation = createSteeringSettingsNormalizer(parsed, route, config, req.headers);
  }
  const Replay = options.nativeControl.kind === "injection" ? NativeInjectionReplay : NativeSteeringReplay;
  options.nativeControl.replayFactory = () => new Replay(body.input, (input, response) => {
    if (args.passthroughRecordEligible && !isBodyNonPersistable(body)) {
      rememberResponseState({ ...body, input }, response, undefined, responseStateOptions(true));
    }
  });
}

function populateRoutedToolSets(
  request: AdapterRequest,
  requestState: PassthroughToolRequestState,
  routedCustomToolNames: Set<string>,
  routedCustomToolRepairNames: Set<string>,
  routedToolSearchNames: Set<string>,
): void {
  const { route, toolBridgeMaps } = requestState;
  if (!isCanonicalOpenAiForwardProvider(route.provider)) {
    for (const name of request.convertedRoutedCustomToolNames ?? []) {
      if (toolBridgeMaps.freeformToolNames.has(name) || toolBridgeMaps.toolNsMap.get(name)?.freeform === true) {
        routedCustomToolNames.add(name);
      }
    }
    for (const name of request.routedCustomToolRepairNames ?? []) {
      if (toolBridgeMaps.freeformToolNames.has(name) || toolBridgeMaps.toolNsMap.get(name)?.freeform === true) {
        routedCustomToolRepairNames.add(name);
      }
    }
  }
  for (const name of request.convertedRoutedToolSearchNames ?? []) {
    routedToolSearchNames.add(name);
  }
}

function refreshToolGuardState(shared: ToolInspectionShared, builtRequest: AdapterRequest): void {
  const { logCtx, options } = shared.requestContext;
  const { route, toolBridgeMaps, parsed, inboundWire, clientDeclaredEmptyToolCatalog } = shared.requestState;
  const { state } = shared;
  const needsOutboundScope = hasResponsesSnapshotRepair(route.provider.responsesSnapshotRepair) || logCtx.surface === "grok";
  const isXai = isXaiResponsesDestination(route.provider);
  const canonicalForwardUnchangedTools = route.provider.authMode === "forward"
    && isCanonicalOpenAiForwardProvider(route.provider)
    && route.provider.promoteAdditionalTools !== true
    && parsed._plaintextV2AgentMessages !== true;
  const needsOutboundParse = needsOutboundScope || isXai
    || (shared.replayedInputPrefixLength === 0 && !canonicalForwardUnchangedTools);
  const outboundRequestBody = needsOutboundParse ? parseOutboundRequestBody(builtRequest.body) : undefined;
  state.outboundRequestScope = needsOutboundScope ? outboundToolScope(outboundRequestBody) : undefined;
  shared.providerExecutedCallTypes.clear();
  if (isXai) {
    for (const callType of collectProviderExecutedCallTypes(shared.clientToolAuthorizationBody)) shared.providerExecutedCallTypes.add(callType);
    for (const callType of collectProviderExecutedCallTypes({ tools: outboundRequestBody?.tools })) shared.providerExecutedCallTypes.add(callType);
  }
  shared.declaredWireToolNames.clear();
  shared.declaredBareWireToolNames.clear();
  shared.declaredNamelessClientCallTypes.clear();
  if (shared.replayedInputPrefixLength === 0) {
    if (outboundRequestBody) {
      for (const name of collectDeclaredWireToolNames(outboundRequestBody)) shared.declaredWireToolNames.add(name);
      for (const name of collectDeclaredBareWireToolNames(outboundRequestBody)) shared.declaredBareWireToolNames.add(name);
      for (const callType of collectDeclaredNamelessClientCallTypes(outboundRequestBody)) shared.declaredNamelessClientCallTypes.add(callType);
    }
    for (const name of toolBridgeMaps.declaredToolNames) {
      if (name === CODE_MODE_EXEC_TOOL_NAME && !shared.clientDeclaredWireToolNames.has(CODE_MODE_EXEC_TOOL_NAME)) continue;
      shared.declaredWireToolNames.add(name);
    }
  }
  for (const name of shared.clientDeclaredWireToolNames) shared.declaredWireToolNames.add(name);
  for (const name of shared.clientDeclaredBareWireToolNames) shared.declaredBareWireToolNames.add(name);
  for (const callType of shared.clientDeclaredNamelessCallTypes) shared.declaredNamelessClientCallTypes.add(callType);
  state.undeclaredToolGuardActive = (
    inboundWire === "responses"
      ? shared.declaredWireToolNames.size > 0 || shared.clientDeclaredNamelessCallTypes.size > 0 || shared.clientExplicitWireToolCatalog
      : clientDeclaredEmptyToolCatalog || hasExplicitEmptyToolCatalog(shared.clientToolAuthorizationBody)
  ) && route.provider.authMode !== "forward";
  options.nativeControl?.configureToolAuthorization?.(
    state.undeclaredToolGuardActive, shared.declaredWireToolNames, shared.declaredBareWireToolNames,
    shared.declaredNamelessClientCallTypes, shared.providerExecutedCallTypes,
  );
}

function rememberCheckedResponse(
  shared: ToolInspectionShared,
  response: { id?: unknown; output?: unknown; status?: unknown; model?: unknown },
): void {
  const { state, responseEffects } = shared;
  const { logCtx } = shared.requestContext;
  const { parsed } = shared.requestState;
  if (state.inspectionSawUndeclaredTool) return;
  const restored = restoreRoutedCustomCalls(
    shared.restoreAuthorizedBareNamespaceToolCalls(
      restoreRoutedNamespaceCalls(restoreMuseToolNames(response, responseEffects.routedMuseToolNameAliases).value, responseEffects.routedNamespaceToolAliases).value,
    ),
    shared.routedCustomToolNames, shared.routedCustomToolRepairNames, shared.declaredWireToolNames,
  ).value;
  const normalizedResponse = (shared.functionRepairSchemas.size > 0
    ? JSON.parse(shared.normalizeFunctionCompletionJson(JSON.stringify(restored)))
    : restored) as { id?: unknown; output?: unknown; status?: unknown };
  const plaintextRestore = restorePlaintextV2AgentMessageCalls(normalizedResponse, responseEffects.plaintextV2AgentMessageToolNames, responseEffects.plaintextV2AgentMessageAliasedToolNames);
  if (plaintextRestore.overflowed) return;
  const restoredResponse = plaintextRestore.value as typeof normalizedResponse;
  if (state.undeclaredToolGuardActive && undeclaredToolCallNameInResponse(
    restoredResponse, shared.declaredWireToolNames, shared.declaredNamelessClientCallTypes,
    shared.providerExecutedCallTypes, shared.declaredBareWireToolNames, shared.recoverableBareCustomWireToolNames,
  ) !== undefined) {
    return;
  }
  const normalizedReplayResponse = (state.undeclaredToolGuardActive
    ? normalizeDefaultNamespaceInResponse(restoredResponse, shared.declaredWireToolNames, shared.declaredBareWireToolNames).value
    : restoredResponse) as typeof restoredResponse;
  shared.rememberPassthroughResponse?.(normalizedReplayResponse);
  if (state.inspectedTerminal !== "failed" && (response.status === "completed" || response.status === "incomplete")) {
    rememberConfigurationUpdateEffortForLog(logCtx, response.id);
  }
  const firstCompletion = !state.inspectedCompletionSeen;
  state.inspectedCompletionSeen = true;
  if (firstCompletion && (state.inspectedTerminal === null || state.firstTerminalAllowsRecall) && typeof response.model === "string" && response.model.trim()) {
    responseEffects.notifyResponseComplete({
      status: response.status,
      model: parsed._responseModelId !== undefined && parsed._responseModelId !== parsed.modelId ? parsed._responseModelId : response.model,
    });
  }
}

function noteInspectedResponsePayload(shared: ToolInspectionShared, payload: unknown): void {
  const { state, responseEffects, transportState } = shared;
  const { logCtx } = shared.requestContext;
  const { route } = shared.requestState;
  const terminal = shared.inspectedTerminalStatus(payload);
  const isFirstTerminal = state.inspectedTerminal === null && terminal !== null;
  if (isFirstTerminal) {
    state.inspectedTerminal = terminal;
    const failedUsage = state.recordComboSpend && terminal === "failed" ? failedTerminalUsage(payload) : undefined;
    if (failedUsage) state.recordComboSpend?.(failedUsage);
    if (terminal === "completed" && payload && typeof payload === "object"
      && "response" in payload && payload.response && typeof payload.response === "object"
      && !Array.isArray(payload.response) && "model" in payload.response) {
      state.firstTerminalAllowsRecall = typeof payload.response.model === "string" && payload.response.model.trim().length > 0;
    }
  }
  if (shared.passiveQuotaObserved && isMuseSubscriptionUsagePayload(payload)) {
    const quota = parseMuseSubscriptionUsage(payload);
    const servingAccountId = transportState.genericFailoverAccountId;
    if (quota && servingAccountId) {
      recordPassiveAccountQuota(route.providerName, servingAccountId, quota, transportState.passiveQuotaWriterGeneration);
    }
  }
  if (state.undeclaredToolGuardActive && !state.inspectionSawUndeclaredTool && undeclaredToolCallName(
    shared.restoreAuthorizedBareNamespaceToolCalls(restoreMuseToolNames(payload, responseEffects.routedMuseToolNameAliases).value),
    shared.declaredWireToolNames, shared.declaredNamelessClientCallTypes, shared.providerExecutedCallTypes,
    shared.declaredBareWireToolNames, shared.recoverableBareCustomWireToolNames,
  ) !== undefined) {
    state.inspectionSawUndeclaredTool = true;
  }
  rememberInspectedConfigurationUpdateEffort(logCtx, terminal, isFirstTerminal, state.inspectionSawUndeclaredTool, payload);
  if (responseEffects.plaintextV2AgentMessageToolNames.size === 0 && !shared.rememberPassthroughResponse
    && terminal === "completed" && state.inspectedTerminal === "completed" && payload && typeof payload === "object"
    && "response" in payload && payload.response && typeof payload.response === "object" && !Array.isArray(payload.response)) {
    rememberCheckedResponse(shared, payload.response as Record<string, unknown>);
  }
}

export function createPassthroughToolInspection(args: {
  requestContext: Pick<ResponsesRequestContext, "config" | "logCtx" | "options" | "req">;
  requestState: PassthroughToolRequestState;
  transportState: Pick<ResponsesTransport, "genericFailoverAccountId" | "passiveQuotaWriterGeneration">;
  responseEffects: PassthroughToolEffects;
}) {
  const { requestContext, requestState, transportState, responseEffects } = args;
  const { config, logCtx, options } = requestContext;
  const { route, toolBridgeMaps, parsed, translatorBudget, responseStateOptions } = requestState;
  const codexSafetyBufferingOptions = isCanonicalOpenAiForwardProvider(route.provider) ? codexSafetyBufferingFilterOptions(config) : undefined;
  const imageGenCallAliases = route.provider.authMode === "forward"
    ? new Map<string, { namespace: string; name: string }>()
    : imageGenToolCallAliases(toolBridgeMaps.toolNsMap, parsed._rawBody, translatorBudget);
  const routedCustomToolNames = new Set<string>();
  const routedCustomToolRepairNames = new Set<string>();
  const routedToolSearchNames = new Set<string>();
  const passthroughRecordEligible = parsed._compactionRequest !== true
    && (!parsed.previousResponseId || parsed._previousResponseInputExpanded === true);
  const rememberPassthroughResponse = passthroughRecordEligible
    ? (response: { id?: unknown; output?: unknown; status?: unknown }) => rememberResponseState(parsed._rawBody, response, undefined, responseStateOptions(true))
    : undefined;
  configureNativeControlReplay({ requestContext, requestState, passthroughRecordEligible });
  if (parsed.previousResponseId && !parsed._previousResponseInputExpanded) {
    console.warn(`[responses] previous_response_id ${parsed.previousResponseId} not found in local replay state (model ${parsed.modelId}); forwarding without it — earlier turns may be missing from this request`);
  }
  const replayedInputPrefixLength = parsed._replayPrefixLen ?? 0;
  const clientToolAuthorizationBody = currentTurnWireToolCatalogBody(parsed._rawBody, replayedInputPrefixLength);
  const selfNamedNamespaceScrubAuthorization = collectSelfNamedNamespaceScrubAuthorization(
    clientToolAuthorizationBody, toolBridgeMaps.bareCustomToolNames, toolBridgeMaps.bareFunctionToolNames,
  );
  const clientDeclaredBareCustomWireToolNames = collectDeclaredBareCustomWireToolNames(clientToolAuthorizationBody);
  const authorizedBareNamespaceToolAliases = authorizedBareNamespaceAliases(toolBridgeMaps.toolNsMap);
  const state: ToolInspectionMutableState = {
    outboundRequestScope: undefined, undeclaredToolGuardActive: false, inspectionSawUndeclaredTool: false,
    inspectedTerminal: null, inspectedCompletionSeen: false, firstTerminalAllowsRecall: false, recordComboSpend: undefined,
  };
  const functionRepairSchemas: ReturnType<typeof collectFunctionCallRepairSchemas> = new Map();
  const normalizeFunctionCompletionJson = (text: string): string => {
    const snapshot = hasResponsesSnapshotRepair(route.provider.responsesSnapshotRepair) ? repairResponsesSnapshotJson(text, state.outboundRequestScope) : text;
    return repairFunctionCallsInJson(backfillResponsesFieldsJson(snapshot), functionRepairSchemas);
  };
  const shared: ToolInspectionShared = {
    requestContext, requestState, transportState, responseEffects, replayedInputPrefixLength, clientToolAuthorizationBody,
    clientExplicitWireToolCatalog: hasExplicitWireToolCatalog(clientToolAuthorizationBody),
    clientDeclaredWireToolNames: collectDeclaredWireToolNames(clientToolAuthorizationBody),
    clientDeclaredBareWireToolNames: collectDeclaredBareWireToolNames(clientToolAuthorizationBody),
    clientDeclaredNamelessCallTypes: collectDeclaredNamelessClientCallTypes(clientToolAuthorizationBody),
    providerExecutedCallTypes: new Set<ProviderExecutedCallType>(),
    functionRepairSchemas, routedCustomToolNames, routedCustomToolRepairNames,
    recoverableBareCustomWireToolNames: new Set<string>(),
    declaredWireToolNames: new Set<string>(),
    declaredBareWireToolNames: new Set<string>(),
    declaredNamelessClientCallTypes: new Set<string>(),
    authorizedBareNamespaceToolAliases, rememberPassthroughResponse,
    restoreAuthorizedBareNamespaceToolCalls: value => restoreRoutedNamespaceCalls(value, authorizedBareNamespaceToolAliases).value,
    normalizeFunctionCompletionJson,
    inspectedTerminalStatus: createTerminalStatusTracker(),
    passiveQuotaObserved: hasPassiveAccountQuota(route.providerName) && route.provider.authMode === "oauth",
    state,
  };
  const refreshUndeclaredToolGuard = (builtRequest: AdapterRequest): void => refreshToolGuardState(shared, builtRequest);
  const rememberPassthroughResponseChecked = (response: { id?: unknown; output?: unknown; status?: unknown; model?: unknown }): void =>
    rememberCheckedResponse(shared, response);
  const noteInspectedPayload = (payload: unknown): void => noteInspectedResponsePayload(shared, payload);
  const recordPassthroughReasoning = (outbound: AdapterRequest): void => {
    bindConfigurationUpdateEffortScope(logCtx, buildPassthroughConfigurationUpdateEffortScope({
      openAiOperated: isOpenAiOperatedResponsesDestination(route.provider),
      providerName: route.providerName, admissionPrincipalId: parsed._admissionPrincipalId,
      admission: options.admission, inboundTransport: options.inboundTransport, replayScope: options.replayScope,
      stateOptions: responseStateOptions(), ownThreadId: parsed._codexOwnThreadId, conversationId: logCtx.conversationId,
    }));
    attachInheritedConfigurationUpdateReasoning(logCtx, outbound);
    recordAdapterReasoning(logCtx, outbound);
  };
  const bindInitialBuiltRequest = (request: AdapterRequest): void => {
    if (!isCanonicalOpenAiForwardProvider(route.provider)) {
      for (const [name, schema] of collectFunctionCallRepairSchemas(clientToolAuthorizationBody)) functionRepairSchemas.set(name, schema);
    }
    populateRoutedToolSets(request, requestState, routedCustomToolNames, routedCustomToolRepairNames, routedToolSearchNames);
    for (const name of clientDeclaredBareCustomWireToolNames) {
      if (routedCustomToolNames.has(name)) shared.recoverableBareCustomWireToolNames.add(name);
    }
    refreshUndeclaredToolGuard(request);
  };

  return {
    codexSafetyBufferingOptions, imageGenCallAliases, routedCustomToolNames, routedCustomToolRepairNames, routedToolSearchNames,
    rememberPassthroughResponse, selfNamedNamespaceScrubAuthorization,
    providerExecutedCallTypes: shared.providerExecutedCallTypes,
    functionRepairSchemas,
    declaredWireToolNames: shared.declaredWireToolNames,
    declaredBareWireToolNames: shared.declaredBareWireToolNames,
    recoverableBareCustomWireToolNames: shared.recoverableBareCustomWireToolNames,
    declaredNamelessClientCallTypes: shared.declaredNamelessClientCallTypes,
    authorizedBareNamespaceToolAliases, normalizeFunctionCompletionJson, clientToolAuthorizationBody,
    refreshUndeclaredToolGuard, noteInspectedPayload, rememberPassthroughResponseChecked, recordPassthroughReasoning,
    bindInitialBuiltRequest,
    setRecordComboSpend: (fn: ReturnType<typeof captureCurrentPhysicalSendUsage>) => { state.recordComboSpend = fn; },
    getOutboundRequestScope: () => state.outboundRequestScope,
    setOutboundRequestScope: (value: Record<string, unknown> | undefined) => { state.outboundRequestScope = outboundToolScope(value); },
    getUndeclaredToolGuardActive: () => state.undeclaredToolGuardActive,
    setUndeclaredToolGuardActive: (value: boolean) => { state.undeclaredToolGuardActive = value; },
  };
}

export async function buildInitialPassthroughRequest(args: {
  requestContext: Pick<ResponsesRequestContext, "logCtx">;
  admissionState: ResponsesAdmissionState;
  requestState: Pick<PassthroughRequestState, "parsed" | "route" | "selectedForwardHeaders" | "translatorBudget">;
  transportState: Pick<PassthroughTransportState, "adapter">;
}): Promise<Awaited<ReturnType<ResponsesTransport["adapter"]["buildRequest"]>> | Response> {
  const { parsed, route, selectedForwardHeaders, translatorBudget } = args.requestState;
  try {
    const built = await args.transportState.adapter.buildRequest(parsed, {
      headers: selectedForwardHeaders, providerName: route.providerName, translatorBudget,
    });
    recordSessionInspectorAdapterRequest(args.requestContext.logCtx, parsed, built, route.providerName, args.transportState.adapter.name);
    return built;
  } catch (error) {
    releaseCodexAuthContextProbeLease(args.admissionState.authCtx);
    const refusal = passthroughBuildErrorResponse(error, route.codexAccountNamespace);
    if (refusal) return refusal;
    throw error;
  }
}

export function createPassthroughHandoffHelpers(args: {
  requestContext: Pick<ResponsesRequestContext, "logCtx">;
  requestState: Pick<PassthroughRequestState, "parsed" | "route">;
  transportState: Pick<PassthroughTransportState, "replayOAuthCredentialSnapshot" | "deferPhysicalAttribution" | "credentialReplayHandoff" | "adapter" | "activeAdapter" | "runTurnAdapter" | "invalidateSameTargetRequest">;
  upstream: AbortController;
  cleanupUpstreamAbort: () => void;
}) {
  const { logCtx } = args.requestContext;
  const { parsed, route } = args.requestState;
  const { transportState } = args;
  const bindRefreshedAdapter = (refreshedAdapter: ProviderAdapter, publishAttempt = true) => {
    bindRouteReasoningReplayScope({
      parsed, providerName: route.providerName, provider: route.provider, adapterName: refreshedAdapter.name,
      oauthCredentialSnapshot: transportState.replayOAuthCredentialSnapshot,
    });
    if (!publishAttempt) return;
    if (!transportState.deferPhysicalAttribution) {
      logCtx.providerAdapter = refreshedAdapter.name;
      sealRequestAttemptIdentity(logCtx.activeAttempt, logCtx.provider, refreshedAdapter.name, logCtx.accountLogLabel);
    }
    recordAttemptCredentialSource(logCtx.activeAttempt, route.providerName, route.provider, refreshedAdapter.name);
  };
  const handoffToChat = (refreshedAdapter: ProviderAdapter, replay?: PassthroughCredentialReplay): PassthroughAdapterHandoff => {
    transportState.credentialReplayHandoff = replay;
    args.cleanupUpstreamAbort();
    args.upstream.abort();
    transportState.adapter = transportState.activeAdapter = transportState.runTurnAdapter = refreshedAdapter;
    transportState.invalidateSameTargetRequest();
    return { kind: "adapter-handoff" };
  };
  return { bindRefreshedAdapter, handoffToChat };
}

export async function runPassthroughAutoPauseRecovery(
  env: PassthroughDispatchEnv,
  upstreamResponse: Response,
  rebuildAndRefetch: PassthroughRebuildFn,
): Promise<{ kind: "break" | "continue"; response: Response } | { kind: "return"; response: Response | PassthroughAdapterHandoff }> {
  const { requestContext, requestState, transportState, sendBudgetState, upstream } = env;
  const recovered = await recoverAutoPausedAccount({
    requestKey: transportState, reserve: sendBudgetState.reserveCredentialHop,
    remaining: transientSendCapFor(transientRetryPolicyFor(requestState.route.provider)?.attempts, sendBudgetState.targetSendsUsed),
    mapRefreshError: createAutoPauseRefreshErrorMapper(upstreamResponse, upstream, env.cleanupUpstreamAbort, transportState.copilotRefusalResponse, () => (requestContext.options.abortSignal ?? requestContext.req.signal).aborted, clientCancelledResponse),
    refresh: () => transportState.recoverAutoPausedSelection(requestState.parsed),
    refetch: () => rebuildAndRefetch("oauth-account-429"),
    setPermit: permit => { sendBudgetState.pendingHopPermit = permit; },
  });
  if (!recovered) return { kind: "break", response: upstreamResponse };
  if ("failed" in recovered) return { kind: "return", response: recovered.failed };
  return { kind: "continue", response: recovered };
}
