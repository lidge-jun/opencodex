import { releaseCodexAuthContextProbeLease } from "../../codex/auth-context";
import { rememberProxyErrorMessage } from "../../lib/client-error-body";
import { markUndeclaredToolGuardRefusal } from "../../lib/errors";
import type { AuxiliaryModelSend } from "../../lib/request-execution-budget";
import { guardResponseBodyInactivity } from "../../lib/response-body-inactivity";
import { isNonReplayableResponse } from "../../lib/upstream-retry";
import { providerApiKeySelectionIsCurrent } from "../../providers/api-key-selection";
import { bridgeSearchReplayScope } from "../../responses/bridge-search-replay-cache";
import { rewriteResponsesIncompleteReasonJson } from "../../responses/incomplete-reason";
import { createMuseToolNameRestoreRewrite, restoreMuseToolNames } from "../../responses/muse-tool-name-alias";
import { createRoutedNamespaceCallRestoreRewrite, restoreRoutedNamespaceCalls } from "../../responses/namespace-tool-compat";
import { createPlaintextV2AgentMessageCallRestoreRewrite, restorePlaintextV2AgentMessageCalls } from "../../responses/plaintext-v2-agent-messages";
import { explicitStallTimeoutMs } from "../../stall-timeout";
import { requiresVisionPreprocessing } from "../../vision";
import { createPassthroughWebSearchBridgeExecutor, type PassthroughWebSearchBridgePlan } from "../../web-search/passthrough-bridge";
import { createGithubCopilotResponsesBlockRewrite } from "../github-copilot-responses-repair";
import { createGrokResponsesControlFrameBlockRewrite, createGrokResponsesTimestampBlockRewrite } from "../grok-responses-control-frame";
import { createGrokResponsesSparseTerminalBlockRewrite } from "../grok-responses-snapshot-repair";
import { createSseInspector } from "../relay";
import { noteRequestSentValueGuard } from "../request-log-terminal-status";
import { createRoutedCustomToolRestoreBlockRewrite } from "../responses-custom-tool-repair";
import { createResponsesFunctionToolRepairBlockRewrite } from "../responses-function-tool-repair";
import { createHostedImageDisplayRewrite, isLocalCodexImageClient } from "../responses-hosted-image-display";
import { createImageGenCallRestoreRewrite, restoreImageGenCalls } from "../responses-image-gen-repair";
import { createResponsesItemIdPayloadRewrite, hasResponsesItemIdRepair } from "../responses-item-id-repair";
import { createResponsesModelPayloadRewrite } from "../responses-model-rewrite";
import { createResponsesPhaseInferenceBlockRewrite, providerInfersMessagePhase } from "../responses-phase-inference";
import { createSelfNamedToolCallNamespaceScrubRewrite, scrubSelfNamedToolCallNamespace } from "../responses-self-named-namespace-scrub";
import { createResponsesSnapshotBlockRewrite, hasResponsesSnapshotRepair } from "../responses-snapshot-repair";
import { relayResponsesSseWithTerminalRepair } from "../responses-terminal-repair";
import { createRoutedToolSearchRestoreBlockRewrite } from "../responses-tool-search-repair";
import { createUndeclaredToolCallGuardBlockRewrite, currentTurnWireToolCatalogBody, normalizeDefaultNamespaceInItem, UNDECLARED_TOOL_CALL_ERROR_CODE } from "../responses-undeclared-tool-guard";
import { composeSseBlockRewrites, composeSsePayloadRewrites, payloadRewriteAsBlockRewrite, type SseBlockRewrite } from "../sse-payload-rewrite";
import { createComboRequiredToolStreamGuard } from "./combo-required-tool-stream";
import { createEstimatedUsagePayloadRewrite } from "./estimated-usage";
import { fetchWithHeaderTimeout } from "./header-timeout";
import { providerFetch } from "./provider-fetch";
import type { NativeTerminalReplayHttpEdits } from "./native-terminal-replay";
import { rewriteNonRetryableFailurePayload } from "./non-replayable-error";
import { checkOutboundBodySize, describeOutboundBodyRefusal } from "./outbound-body-guard";
import type { PassthroughDeliveryDeps, PassthroughDeliveryExchange } from "./passthrough-quota-outcomes";
import { createResponsesFieldBackfillBlockRewrite } from "./responses-field-backfill";
import { createForwardedEvidenceRedaction, createOutboundCredentialMask, createSynthesizedCopyMask, createTerminalErrorRedactionBlockRewrite } from "./terminal-error-redaction";
import { createSentValueGuard } from "../../lib/outbound-credential-registry";

export function buildPassthroughWebSearchBridgeOptions(args: {
  request: PassthroughDeliveryExchange["request"];
  deps: PassthroughDeliveryDeps;
  plan: PassthroughWebSearchBridgePlan;
  auth: Parameters<typeof createPassthroughWebSearchBridgeExecutor>[1]["auth"];
  terminalRepairPolicy: PassthroughDeliveryDeps["requestState"]["route"]["staticPolicy"]["model"]["responsesTerminalRepair"];
  dispatchSidecarSend?: AuxiliaryModelSend;
}) {
  const { deps, request, plan, auth, terminalRepairPolicy, dispatchSidecarSend } = args;
  const { config, logCtx, options } = deps.requestContext;
  const { parsed, route, translatorBudget } = deps.requestState;
  const { nativeExchange, transportState, sidecarState } = deps;
  const { upstream, connectMs } = nativeExchange;
  const { url, method, headers, body } = request;
  const webSearchBridgeBinding = transportState.requestBindings.get(request);
  return {
    plan,
    requestBody: body,
    send: async (continuationBody: string) => {
      const continuation = await fetchWithHeaderTimeout(
        url, { method, headers, body: continuationBody },
        upstream.signal, connectMs, true,
        providerFetch(route.provider, options.codexWsRuntimeIdentity, {
          beforeDispatch: () => {
            if (webSearchBridgeBinding?.kind !== "api-key"
              || !providerApiKeySelectionIsCurrent(config, route.providerName, webSearchBridgeBinding.provider)) {
              throw new Error("API key selection changed during a web-search continuation");
            }
          },
          providerName: route.providerName, modelId: route.modelId,
        }),
        false,
      );
      if (!continuation.ok || !continuation.body) return continuation;
      const continuationStallMs = explicitStallTimeoutMs(config.stallTimeoutSec);
      const guardedContinuation = continuationStallMs > 0
        ? guardResponseBodyInactivity(continuation, upstream.signal, continuationStallMs, { explicitBudget: true }).response
        : continuation;
      if (!terminalRepairPolicy) return guardedContinuation;
      return new Response(
        relayResponsesSseWithTerminalRepair(
          guardedContinuation.body!, upstream, terminalRepairPolicy, translatorBudget, options.responsesTerminalRepairScheduler, logCtx,
        ),
        guardedContinuation,
      );
    },
    execute: createPassthroughWebSearchBridgeExecutor(plan, {
      dispatchSidecarSend,
      providerApiKey: route.provider.apiKey ?? "",
      auth, hostedTool: parsed._webSearch,
      describeImages: requiresVisionPreprocessing(config, route.provider, route.modelId, route.providerName),
      sidecar: config.webSearchSidecar,
    }),
    destinationScope: bridgeSearchReplayScope(parsed._reasoningReplayScope),
    checkOutboundBody: (continuationBody: string) => {
      const result = checkOutboundBodySize(continuationBody, config.maxUpstreamBodyBytes);
      return result.admitted ? undefined : describeOutboundBodyRefusal(result);
    },
    onFinalize: () => releaseCodexAuthContextProbeLease(sidecarState.openAiSidecar?.authContext),
    signal: upstream.signal,
  };
}

function buildPassthroughPayloadRewrites(args: {
  deps: PassthroughDeliveryDeps;
  upstreamResponse: Response;
  canonicalBufferedJson: boolean;
  repairConfig: PassthroughDeliveryDeps["requestState"]["route"]["provider"]["responsesItemIdRepair"];
  synthesizedCopyMask: (text: string) => string;
  setTerminalReplayHttp: (edits: NativeTerminalReplayHttpEdits) => void;
}) {
  const { deps, upstreamResponse, canonicalBufferedJson, repairConfig, synthesizedCopyMask, setTerminalReplayHttp } = args;
  const { options } = deps.requestContext;
  const { parsed, translatorBudget } = deps.requestState;
  const { responseEffects, nativeExchange } = deps;
  const { imageGenCallAliases, selfNamedNamespaceScrubAuthorization, authorizedBareNamespaceToolAliases } = nativeExchange;
  const responseModelRewrite = parsed._responseModelId !== undefined && parsed._responseModelId !== parsed.modelId
    ? createResponsesModelPayloadRewrite(parsed._responseModelId) : undefined;
  return [
    (payload: string) => rewriteNonRetryableFailurePayload(payload, options.comboAttempt === true, synthesizedCopyMask,
      canonicalBufferedJson ? { status: upstreamResponse.status, onProjection: setTerminalReplayHttp } : undefined,
      nativeExchange.upstreamResponse, options.inboundWire === "anthropic"),
    rewriteResponsesIncompleteReasonJson,
    createImageGenCallRestoreRewrite(imageGenCallAliases),
    createSelfNamedToolCallNamespaceScrubRewrite(selfNamedNamespaceScrubAuthorization),
    responseEffects.routedMuseToolNameAliases.size > 0 ? createMuseToolNameRestoreRewrite(responseEffects.routedMuseToolNameAliases) : undefined,
    responseEffects.routedNamespaceToolAliases.size > 0 ? createRoutedNamespaceCallRestoreRewrite(responseEffects.routedNamespaceToolAliases) : undefined,
    authorizedBareNamespaceToolAliases.size > 0 ? createRoutedNamespaceCallRestoreRewrite(authorizedBareNamespaceToolAliases) : undefined,
    hasResponsesItemIdRepair(repairConfig) ? createResponsesItemIdPayloadRewrite(repairConfig!, translatorBudget) : undefined,
    responseModelRewrite,
  ].filter((rewrite): rewrite is NonNullable<typeof rewrite> => rewrite !== undefined);
}

function createRequiredToolItemNormalizer(deps: PassthroughDeliveryDeps) {
  const { responseEffects, nativeExchange } = deps;
  const { imageGenCallAliases, selfNamedNamespaceScrubAuthorization, authorizedBareNamespaceToolAliases, declaredWireToolNames, declaredBareWireToolNames } = nativeExchange;
  return (item: unknown) => {
    item = restoreImageGenCalls(item, imageGenCallAliases).value;
    item = scrubSelfNamedToolCallNamespace(item, selfNamedNamespaceScrubAuthorization).value;
    item = restoreMuseToolNames(item, responseEffects.routedMuseToolNameAliases).value;
    item = restoreRoutedNamespaceCalls(item, responseEffects.routedNamespaceToolAliases).value;
    item = restoreRoutedNamespaceCalls(item, authorizedBareNamespaceToolAliases).value;
    if (responseEffects.plaintextV2AgentMessageToolNames.size > 0) {
      item = restorePlaintextV2AgentMessageCalls(item, responseEffects.plaintextV2AgentMessageToolNames, responseEffects.plaintextV2AgentMessageAliasedToolNames).value;
    }
    return normalizeDefaultNamespaceInItem(item, declaredWireToolNames, declaredBareWireToolNames).value;
  };
}

export function buildPassthroughSseRewriteChain(args: {
  request: PassthroughDeliveryExchange["request"];
  deps: PassthroughDeliveryDeps;
  upstreamResponse: Response;
  canonicalBufferedJson: boolean;
  grokUpstreamEchoEnabled: boolean;
  githubCopilotRepairEnabled: boolean;
  repairConfig: PassthroughDeliveryDeps["requestState"]["route"]["provider"]["responsesItemIdRepair"];
  hasWebSearchBridge: boolean;
  estimateUsage: boolean;
  inputEstimate: () => number;
  buildGrokEchoRewrite: (onCompleted: ((response: Record<string, unknown>) => void) | undefined) => SseBlockRewrite | undefined;
}) {
  const { deps, upstreamResponse, canonicalBufferedJson, grokUpstreamEchoEnabled, githubCopilotRepairEnabled, repairConfig } = args;
  const { logCtx, options, req } = deps.requestContext;
  const { parsed, route, clientRequestedStream, translatorBudget } = deps.requestState;
  const { responseEffects, nativeExchange } = deps;
  const {
    rememberPassthroughResponseChecked, routedCustomToolNames, routedCustomToolRepairNames,
    declaredWireToolNames, routedToolSearchNames, functionRepairSchemas, declaredNamelessClientCallTypes,
    providerExecutedCallTypes, declaredBareWireToolNames, recoverableBareCustomWireToolNames, rememberPassthroughResponse,
  } = nativeExchange;

  const grokClientCompatibilityEnabled = logCtx.surface === "grok";
  const snapshotRepairEnabled = hasResponsesSnapshotRepair(route.provider.responsesSnapshotRepair);
  const repeatsSentValue = createSentValueGuard(nativeExchange.request.headers);
  noteRequestSentValueGuard(logCtx, repeatsSentValue);
  const synthesizedCopyMask = createSynthesizedCopyMask(nativeExchange.request.headers, repeatsSentValue);
  let terminalReplayHttp: NativeTerminalReplayHttpEdits | undefined;
  const payloadRewrites = buildPassthroughPayloadRewrites({
    deps, upstreamResponse, canonicalBufferedJson, repairConfig, synthesizedCopyMask,
    setTerminalReplayHttp: edits => { terminalReplayHttp = edits; },
  });

  const plaintextInspector = !canonicalBufferedJson && !grokUpstreamEchoEnabled && responseEffects.plaintextV2AgentMessageToolNames.size > 0
    ? createSseInspector({ onCompletedResponse: rememberPassthroughResponseChecked }) : undefined;
  const plaintextEncoder = plaintextInspector ? new TextEncoder() : undefined;
  const rememberPlaintextBlock = plaintextInspector
    ? Object.assign((block: string): readonly string[] => {
      plaintextInspector.feed(plaintextEncoder!.encode(`${block}\n\n`));
      return [block];
    }, { dispose: () => plaintextInspector.dispose() })
    : undefined;
  const maskCredential = createOutboundCredentialMask(nativeExchange.request.headers);
  const forwardedEvidenceRedaction = createForwardedEvidenceRedaction(nativeExchange.request.headers, maskCredential);
  const requiredStreamGuard = options.comboAttempt && clientRequestedStream === true
    && (options.inboundWire === undefined || options.inboundWire === "responses")
    && route.provider.adapter === "openai-responses" && !isNonReplayableResponse(upstreamResponse)
    ? createComboRequiredToolStreamGuard(parsed._rawBody, providerExecutedCallTypes,
      { replayUnsafe: args.hasWebSearchBridge }, createRequiredToolItemNormalizer(deps), args.request)
    : undefined;

  const blockRewrites = [
    payloadRewrites.length > 0 ? payloadRewriteAsBlockRewrite(composeSsePayloadRewrites(...payloadRewrites)) : undefined,
    routedCustomToolNames.size > 0 || routedCustomToolRepairNames.size > 0
      ? createRoutedCustomToolRestoreBlockRewrite(routedCustomToolNames, translatorBudget, routedCustomToolRepairNames, declaredWireToolNames) : undefined,
    routedToolSearchNames.size > 0 ? createRoutedToolSearchRestoreBlockRewrite(routedToolSearchNames, translatorBudget) : undefined,
    githubCopilotRepairEnabled ? createGithubCopilotResponsesBlockRewrite(translatorBudget) : undefined,
    grokClientCompatibilityEnabled ? createGrokResponsesControlFrameBlockRewrite() : undefined,
    grokClientCompatibilityEnabled ? createGrokResponsesTimestampBlockRewrite() : undefined,
    grokClientCompatibilityEnabled ? createGrokResponsesSparseTerminalBlockRewrite(translatorBudget, nativeExchange.outboundRequestBody, {
      clientToolAuthorizationBody: currentTurnWireToolCatalogBody(parsed._rawBody, parsed._replayPrefixLen ?? 0),
      routedNamespaceToolAliases: responseEffects.routedNamespaceToolAliases,
      routedMuseToolNameAliases: responseEffects.routedMuseToolNameAliases,
      convertedRoutedCustomToolNames: routedCustomToolNames,
    }) : undefined,
    snapshotRepairEnabled ? createResponsesSnapshotBlockRewrite(nativeExchange.outboundRequestBody, translatorBudget) : undefined,
    providerInfersMessagePhase(route.provider) ? createResponsesPhaseInferenceBlockRewrite(translatorBudget) : undefined,
    responseEffects.plaintextV2AgentMessageToolNames.size > 0
      ? payloadRewriteAsBlockRewrite(createPlaintextV2AgentMessageCallRestoreRewrite(
        responseEffects.plaintextV2AgentMessageToolNames, responseEffects.plaintextV2AgentMessageAliasedToolNames,
      )) : undefined,
    createResponsesFieldBackfillBlockRewrite(),
    functionRepairSchemas.size > 0 ? createResponsesFunctionToolRepairBlockRewrite(functionRepairSchemas, translatorBudget) : undefined,
    nativeExchange.undeclaredToolGuardActive || declaredWireToolNames.size > 0
      ? createUndeclaredToolCallGuardBlockRewrite(
        declaredWireToolNames, declaredNamelessClientCallTypes, providerExecutedCallTypes, declaredBareWireToolNames, recoverableBareCustomWireToolNames,
        {
          refuseUndeclared: nativeExchange.undeclaredToolGuardActive,
          onRefusal: message => {
            markUndeclaredToolGuardRefusal(logCtx);
            rememberProxyErrorMessage(logCtx, message, { status: 502, type: "upstream_error", code: UNDECLARED_TOOL_CALL_ERROR_CODE });
          },
        },
      ) : undefined,
    grokUpstreamEchoEnabled ? args.buildGrokEchoRewrite(rememberPassthroughResponse ? response => {
      if (requiredStreamGuard) requiredStreamGuard.rememberCompleted(response, rememberPassthroughResponseChecked);
      else rememberPassthroughResponseChecked(response);
    } : undefined) : undefined,
    requiredStreamGuard?.blockRewrite,
    createTerminalErrorRedactionBlockRewrite(nativeExchange.request.headers, maskCredential),
    rememberPlaintextBlock,
    (!canonicalBufferedJson || !options.comboAttempt) && isLocalCodexImageClient(req.headers, options.admission?.kind, options.inboundWire)
      ? createHostedImageDisplayRewrite() : undefined,
    args.estimateUsage && !canonicalBufferedJson
      ? payloadRewriteAsBlockRewrite(createEstimatedUsagePayloadRewrite(args.inputEstimate, route.modelId)) : undefined,
  ].filter((rewrite): rewrite is NonNullable<typeof rewrite> => rewrite !== undefined);

  return {
    clientBlockRewrite: blockRewrites.length > 0 ? composeSseBlockRewrites(...blockRewrites) : undefined,
    requiredStreamInspector: requiredStreamGuard,
    getTerminalReplayHttp: () => terminalReplayHttp,
    synthesizedCopyMask,
    forwardedEvidenceRedaction,
  };
}
