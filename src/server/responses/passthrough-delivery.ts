import { formatErrorResponse, type ResponsesTerminalStatus } from "../../bridge";
import { isWin32EagerRewrite, selectEagerPath } from "../../lib/bun-stream-caps";
import { carryProxyError } from "../../lib/client-error-body";
import { clientFacingModelText } from "../../lib/error-destination";
import { hasResponseMediaType } from "../../lib/http-response-semantics";
import { markPacedStream } from "../../lib/paced-stream";
import type { AuxiliaryModelSend } from "../../lib/request-execution-budget";
import { guardResponseBodyInactivity, isResponseBodyInactivityGuarded } from "../../lib/response-body-inactivity";
import { applyTerminalRefusalClientHeaders, hasExplicitClientReplayVeto, isNonReplayableResponse, isReplayRefusalResponse, requireClientReplayVeto } from "../../lib/upstream-retry";
import { stampMetaMusePlanRefusal } from "../../providers/meta-muse-plan-refusal";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { isXaiGrokOAuth } from "../../providers/xai-privacy-mode";
import { isXaiGrokCliResponsesDestination, isXaiResponsesDestination } from "../../providers/xai-transport";
import { explicitStallTimeoutMs, resolveStallTimeoutMs } from "../../stall-timeout";
import { isUsageDebugEnabled } from "../../usage/debug";
import { routeKnownModels } from "../../usage/log";
import { createPassthroughWebSearchBridgeStream, planPassthroughWebSearchBridge, resolvePassthroughWebSearchBridgeAuth } from "../../web-search/passthrough-bridge";
import { createGrokUpstreamEnvelopeEchoBlockRewrite, responsesRequestMayReplayToolOutput } from "../grok-upstream-envelope-echo";
import { sliceChunks, teeWithBoundedInspection } from "../inspection-tee";
import { registerTurn, trackStreamLifetime, unregisterTurn } from "../lifecycle";
import { LINK_PACED_SLICE_BYTES, linkTurnPacesReads } from "../link-turn";
import { consumeForInspection, consumeForResponseLogMetadata, createSseInspector, markEagerRelaySseResponse, markNativePassthroughSseResponse, relaySseWithFailedTail, relayWithAbort } from "../relay";
import { sanitizePassthroughHeaders } from "../relay-passthrough-headers";
import { relaySseEagerBounded } from "../relay-eager";
import { noteUpstreamRequestId } from "../request-log";
import { projectLocalModelRefusalLog } from "../request-log-failure-detail";
import { noteRelaySyntheticTail } from "../request-log-terminal-status";
import { relayResponsesSseWithTerminalRepair } from "../responses-terminal-repair";
import { relaySseWithBlockRewrite, type SseBlockRewrite } from "../sse-payload-rewrite";
import { BUFFERED_RESPONSES_TOTAL_TIMEOUT_MS, bufferedResponsesReadOptions, collectBufferedResponsesSse, type BufferedResponsesSseResult } from "./buffered-sse-json";
import { guardBufferedComboRequiredTool } from "./combo-required-tool-contract";
import { jsonContextOverflowResponse, streamingContextOverflowResponse } from "./context-overflow";
import { liveMainQuotaDispatch } from "./core-codex-account";
import { consumeComboFailure } from "./core-combo-failure";
import { readDisplaySafeErrorText } from "./core-errors";
import { linkAbortSignal } from "./core-lifetime";
import type { ResponsesAdmissionState, ResponsesRequestContext } from "./core-options";
import { ESTIMATED_USAGE_HEADER, estimatesMissingUsage } from "./estimated-usage";
import { estimateInputTokens } from "./input-admission";
import type { NativeTerminalReplayHttpEdits } from "./native-terminal-replay";
import { isNativeControlResponse } from "./native-response-control";
import { projectResponsesUpstreamRefusal } from "./non-replayable-error";
import { createBufferedJsonHelpers } from "./passthrough-buffered-json";
import { bufferedResetSelectionStartedAt } from "./passthrough-completion";
import { formatPassthroughUpstreamError } from "./passthrough-error";
import { deliverPassthroughJsonResponse } from "./passthrough-json-delivery";
import { classifyPlaintextV2SseResponse, replayBufferedSse } from "./passthrough-plaintext-sse";
import { createNativeTerminalReporter, deliverPassthroughNonReplayableOrRedirect, providerKnownModels, recordPassthroughArrivalQuotaAndOutcome, type PassthroughDeliveryDeps, type PassthroughDeliveryEffects, type PassthroughDeliveryExchange, type PassthroughDeliveryRequestState } from "./passthrough-quota-outcomes";
import { buildPassthroughSseRewriteChain, buildPassthroughWebSearchBridgeOptions } from "./passthrough-sse-rewrites";
import { rewriteUpstreamPolicyRefusal } from "./policy-refusal";
import { carryPolicyCandidateRefusal } from "./policy-request-scope";
import { discardResponseBody } from "./recovery-attempt-primitives";
import type { ResponsesSidecarAuth } from "./request-sidecar-auth";
import type { ResponsesTransport } from "./request-transport";
import { attachResponseToolOwnership } from "./response-tool-ownership";
import { createRefusalTextMask } from "./terminal-error-redaction";
import { isCodexWsUpstreamResponse } from "./ws-upstream";

let relayPlatformForTests: NodeJS.Platform | undefined;

/** Internal test contract, not operator configuration: no config key reaches this. */
export function setRelayPlatformForTests(platform: NodeJS.Platform | undefined): void {
  relayPlatformForTests = platform;
}

function deliverNativeControlStream(deps: PassthroughDeliveryDeps, upstreamResponse: Response, headers: Headers): Response {
  const { options } = deps.requestContext;
  options.nativeControl!.relayActive = true;
  deps.responseEffects.commitReasoningReplayServingRoute(deps.nativeExchange.request.headers);
  const body = trackStreamLifetime(upstreamResponse.body!, deps.nativeExchange.upstream, undefined, options.turnAdmissionLease);
  return new Response(body, { status: upstreamResponse.status, headers });
}

async function feedBufferedEffectInspectorChunks(
  rawBytes: Uint8Array,
  effectInspector: ReturnType<typeof createSseInspector>,
  signal: AbortSignal,
): Promise<boolean> {
  for (let offset = 0; offset < rawBytes.byteLength; offset += 64 * 1024) {
    if (signal.aborted) return false;
    effectInspector.feed(rawBytes.subarray(offset, Math.min(rawBytes.byteLength, offset + 64 * 1024)));
    if (offset > 0 && offset % (1024 * 1024) === 0) {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      if (signal.aborted) return false;
    }
  }
  return !signal.aborted;
}

async function deliverCanonicalBufferedJson(args: {
  deps: PassthroughDeliveryDeps;
  canonicalBufferedJson: boolean;
  upstreamResponse: Response;
  passthroughSseBody: ReadableStream<Uint8Array>;
  headers: Headers;
  passthroughHeaderOptions: Parameters<typeof sanitizePassthroughHeaders>[1];
  clientBlockRewrite: SseBlockRewrite | undefined;
  githubCopilotRepairEnabled: boolean;
  terminalRecorder: ((status: ResponsesTerminalStatus, httpStatusOverride?: number) => void) | undefined;
  synthesizedCopyMask: (text: string) => string;
  getTerminalReplayHttp: () => NativeTerminalReplayHttpEdits | undefined;
  holdReplayVeto: (response: Response, bodyVeto?: boolean) => Response;
  requiredToolFailure: (text: string) => Promise<Response | undefined>;
}): Promise<Response | undefined> {
  const { deps, canonicalBufferedJson, upstreamResponse, passthroughSseBody, headers, passthroughHeaderOptions, clientBlockRewrite, githubCopilotRepairEnabled, terminalRecorder, synthesizedCopyMask, getTerminalReplayHttp, holdReplayVeto, requiredToolFailure } = args;
  const { logCtx, config, options, req } = deps.requestContext;
  const { translatorBudget } = deps.requestState;
  const { commitReasoningReplayServingRoute } = deps.responseEffects;
  const { nativeExchange } = deps;
  const { upstream, codexSafetyBufferingOptions, noteInspectedPayload, rememberPassthroughResponseChecked } = nativeExchange;

  if (canonicalBufferedJson) {
    const signal = options.abortSignal ?? req.signal;
    const bufferedRead = bufferedResponsesReadOptions(
      resolveStallTimeoutMs(config.stallTimeoutSec, { localUpstream: nativeExchange.localUpstream }),
      BUFFERED_RESPONSES_TOTAL_TIMEOUT_MS,
      bufferedResetSelectionStartedAt(nativeExchange.upstreamResponse) ?? Date.now(),
    );
    const { cancelAfterValidation, reportNativeTerminal, failBufferedTurn, deliverFailedCompletion, mapBufferedReadError, prepareBufferedClientJson, buildBufferedJsonResponse } = createBufferedJsonHelpers({
      deps, upstreamResponse, headers, passthroughHeaderOptions, signal, deadlineAt: bufferedRead.deadlineAt,
      terminalRecorder, synthesizedCopyMask, holdReplayVeto,
    });
    let raw: BufferedResponsesSseResult | undefined = await collectBufferedResponsesSse(
      passthroughSseBody, upstream,
      { signal, terminalBoundary: codexSafetyBufferingOptions, read: bufferedRead, retainTranscript: true, maskCredential: synthesizedCopyMask },
    );
    if (!raw.ok) return mapBufferedReadError(raw, false);
    if (raw.terminal.failedCompletion) return deliverFailedCompletion(raw.terminal.failedCompletion);
    if (!raw.bytes) return failBufferedTurn("upstream SSE transcript was not retained for rewriting");
    let rawBytes: Uint8Array | undefined = raw.bytes;
    raw = undefined;

    let bufferedClientBody: ReadableStream<Uint8Array> | undefined = clientBlockRewrite
      ? relaySseWithBlockRewrite(replayBufferedSse(rawBytes), clientBlockRewrite, translatorBudget)
      : replayBufferedSse(rawBytes);
    const client = await collectBufferedResponsesSse(bufferedClientBody, upstream, {
      signal, maskCredential: synthesizedCopyMask, read: bufferedRead, retainTranscript: false,
    });
    bufferedClientBody = undefined;
    if (!client.ok) return mapBufferedReadError(client, true);
    if (client.terminal.failedCompletion) return deliverFailedCompletion(client.terminal.failedCompletion);
    if (Date.now() >= bufferedRead.deadlineAt) return failBufferedTurn("buffered Responses turn exceeded the safe total deadline");
    if (signal.aborted) return cancelAfterValidation();

    const terminalReplayHttp = getTerminalReplayHttp();
    const prepared = await prepareBufferedClientJson(client.terminal.response, terminalReplayHttp, requiredToolFailure);
    if ("response" in prepared) return prepared.response;
    const effectInspector = createSseInspector({
      onTerminal: reportNativeTerminal, logCtx, onParsedPayload: noteInspectedPayload,
      onFirstOutput: options.onFirstOutput, pinCompletedResponseIdToFirstSeen: githubCopilotRepairEnabled,
    });
    try {
      if (!await feedBufferedEffectInspectorChunks(rawBytes, effectInspector, signal)) return cancelAfterValidation();
      effectInspector.finish();
    } finally {
      effectInspector.dispose();
    }
    if (signal.aborted) return cancelAfterValidation();
    if (!terminalReplayHttp) commitReasoningReplayServingRoute(nativeExchange.request.headers);
    rawBytes = undefined;
    if (!terminalReplayHttp && client.terminal.status === "completed") rememberPassthroughResponseChecked(client.terminal.response);
    return buildBufferedJsonResponse(prepared.clientJson, terminalReplayHttp);
  }
  return undefined;
}

async function deliverPassthroughSseStream(args: {
  deps: PassthroughDeliveryDeps;
  request: PassthroughDeliveryExchange["request"];
  isEventStream: boolean;
  canonicalBufferedJson: boolean;
  grokUpstreamEchoEnabled: boolean;
  estimateUsage: boolean;
  inputEstimate: () => number;
  upstreamResponse: Response;
  headers: Headers;
  passthroughHeaderOptions: Parameters<typeof sanitizePassthroughHeaders>[1];
  terminalRecorder: ((status: ResponsesTerminalStatus, httpStatusOverride?: number) => void) | undefined;
  holdReplayVeto: (response: Response, bodyVeto?: boolean) => Response;
  requiredToolFailure: (text: string) => Promise<Response | undefined>;
  dispatchSidecarSend?: AuxiliaryModelSend;
}): Promise<Response | undefined> {
  const { deps, request, isEventStream, canonicalBufferedJson, grokUpstreamEchoEnabled, estimateUsage, inputEstimate, upstreamResponse, headers, passthroughHeaderOptions, terminalRecorder, holdReplayVeto, requiredToolFailure, dispatchSidecarSend } = args;
  const { logCtx, config, options } = deps.requestContext;
  const { parsed, route, translatorBudget } = deps.requestState;
  const { responseEffects, nativeExchange, sidecarState } = deps;
  const { upstream, codexSafetyBufferingOptions, noteInspectedPayload, rememberPassthroughResponse, rememberPassthroughResponseChecked } = nativeExchange;

  if (isEventStream && upstreamResponse.body) {
    if (!canonicalBufferedJson) responseEffects.commitReasoningReplayServingRoute(nativeExchange.request.headers);
    const terminalRepairPolicy = route.staticPolicy.model.responsesTerminalRepair;
    const webSearchBridgeAuth = resolvePassthroughWebSearchBridgeAuth(route.provider.webSearchBridge?.backend, config, sidecarState.openAiSidecar, route.providerName);
    const webSearchBridgePlan = planPassthroughWebSearchBridge(parsed, route.provider, {
      providerName: route.providerName, isPassthrough: true, stream: parsed.stream === true, auth: webSearchBridgeAuth,
    });
    const nativeSseStallMs = canonicalBufferedJson || isResponseBodyInactivityGuarded(upstreamResponse) ? 0 : explicitStallTimeoutMs(config.stallTimeoutSec);
    const nativeSseBody = nativeSseStallMs > 0
      ? guardResponseBodyInactivity(upstreamResponse, upstream.signal, nativeSseStallMs, { explicitBudget: true }).response.body!
      : upstreamResponse.body;
    let passthroughSseBody = terminalRepairPolicy
      ? relayResponsesSseWithTerminalRepair(nativeSseBody, upstream, terminalRepairPolicy, translatorBudget, options.responsesTerminalRepairScheduler, logCtx)
      : nativeSseBody;
    passthroughSseBody = webSearchBridgePlan
      ? createPassthroughWebSearchBridgeStream({
        firstLeg: passthroughSseBody,
        ...buildPassthroughWebSearchBridgeOptions({ deps, request, plan: webSearchBridgePlan, auth: webSearchBridgeAuth, terminalRepairPolicy, dispatchSidecarSend }),
      })
      : passthroughSseBody;
    const repairConfig = route.provider.responsesItemIdRepair;
    const githubCopilotRepairEnabled = route.providerName === "github-copilot";
    const { clientBlockRewrite, requiredStreamInspector, getTerminalReplayHttp, synthesizedCopyMask, forwardedEvidenceRedaction } = buildPassthroughSseRewriteChain({
      deps, request, upstreamResponse, canonicalBufferedJson, grokUpstreamEchoEnabled, githubCopilotRepairEnabled, repairConfig,
      hasWebSearchBridge: Boolean(webSearchBridgePlan), estimateUsage, inputEstimate,
      buildGrokEchoRewrite: onCompleted => createGrokUpstreamEnvelopeEchoBlockRewrite(
        translatorBudget, onCompleted,
        { collapseCumulativeDeltas: isXaiGrokCliResponsesDestination(route.provider) },
      ),
    });
    if (estimateUsage && !canonicalBufferedJson) headers.set(ESTIMATED_USAGE_HEADER, "when-missing");
    const needsClientRewrite = clientBlockRewrite !== undefined;

    const buffered = await deliverCanonicalBufferedJson({
      deps, canonicalBufferedJson, upstreamResponse, passthroughSseBody, headers, passthroughHeaderOptions,
      clientBlockRewrite, githubCopilotRepairEnabled, terminalRecorder, synthesizedCopyMask, getTerminalReplayHttp, holdReplayVeto, requiredToolFailure,
    });
    if (buffered) return buffered;

    const relayPlatform = relayPlatformForTests ?? process.platform;
    if (linkTurnPacesReads(logCtx)) passthroughSseBody = markPacedStream(sliceChunks(passthroughSseBody, LINK_PACED_SLICE_BYTES));
    const win32EagerRewrite = isWin32EagerRewrite(relayPlatform, needsClientRewrite);
    const eagerPath = selectEagerPath(
      relayPlatform,
      needsClientRewrite,
      config.streamMode ?? "auto",
    );
    const forceCodexWsEagerRelay = isCodexWsUpstreamResponse(upstreamResponse);
    const inlineEagerRewrite = needsClientRewrite && (forceCodexWsEagerRelay || win32EagerRewrite || eagerPath?.useEagerRelay === true);
    const onCompletedResponse = rememberPassthroughResponse && !grokUpstreamEchoEnabled && responseEffects.plaintextV2AgentMessageToolNames.size === 0
      ? rememberPassthroughResponseChecked : undefined;
    const reportNativeTerminal = responseEffects.recordTerminalOutcomes
      ? createNativeTerminalReporter({
        requestContext: deps.requestContext, admissionState: deps.admissionState, requestState: deps.requestState,
        terminalRecorder, recordSubagentQuotaFailure: true,
      })
      : undefined;

    if (forceCodexWsEagerRelay || eagerPath?.useEagerRelay || win32EagerRewrite) {
      return deliverEagerPassthroughSse({
        deps, upstreamResponse, passthroughSseBody, headers, clientBlockRewrite, requiredStreamInspector,
        reportNativeTerminal, onCompletedResponse, githubCopilotRepairEnabled, inlineEagerRewrite,
        synthesizedCopyMask, forwardedEvidenceRedaction,
      });
    }
    return deliverTeePassthroughSse({
      deps, upstreamResponse, passthroughSseBody, headers, clientBlockRewrite, requiredStreamInspector,
      reportNativeTerminal, onCompletedResponse, githubCopilotRepairEnabled, synthesizedCopyMask, forwardedEvidenceRedaction,
    });
  }
  return undefined;
}

type PassthroughSseRelayArgs = {
  deps: PassthroughDeliveryDeps; upstreamResponse: Response; passthroughSseBody: ReadableStream<Uint8Array>;
  headers: Headers; clientBlockRewrite: SseBlockRewrite | undefined;
  requiredStreamInspector: ReturnType<typeof buildPassthroughSseRewriteChain>["requiredStreamInspector"];
  reportNativeTerminal: ((status: ResponsesTerminalStatus, httpStatusOverride?: number) => void) | undefined;
  onCompletedResponse: ((response: { id?: unknown; output?: unknown; status?: unknown; model?: unknown }) => void) | undefined;
  githubCopilotRepairEnabled: boolean; synthesizedCopyMask: (text: string) => string;
  forwardedEvidenceRedaction: ReturnType<typeof buildPassthroughSseRewriteChain>["forwardedEvidenceRedaction"];
};

function deliverEagerPassthroughSse(args: PassthroughSseRelayArgs & { inlineEagerRewrite: boolean }): Response {
  const { deps, upstreamResponse, passthroughSseBody, headers, clientBlockRewrite, requiredStreamInspector, reportNativeTerminal, onCompletedResponse, githubCopilotRepairEnabled, inlineEagerRewrite, synthesizedCopyMask, forwardedEvidenceRedaction } = args;
  const { logCtx, options } = deps.requestContext;
  const { translatorBudget } = deps.requestState;
  const { responseEffects, nativeExchange } = deps;
  const { upstream, codexSafetyBufferingOptions, noteInspectedPayload } = nativeExchange;
  const turnAc = new AbortController();
  linkAbortSignal(upstream, turnAc.signal);
  registerTurn(turnAc, options.turnAdmissionLease);
  const inspector = (requiredStreamInspector?.inspectorFactory ?? createSseInspector)({
    onTerminal: reportNativeTerminal, logCtx, onCompletedResponse,
    onParsedPayload: noteInspectedPayload, onFirstOutput: options.onFirstOutput, pinCompletedResponseIdToFirstSeen: githubCopilotRepairEnabled,
  });
  const eagerBody = relaySseEagerBounded(passthroughSseBody, turnAc, {
    inspectChunk: chunk => inspector.feed(chunk),
    finishInspection: () => inspector.finish(),
    disposeInspection: () => inspector.dispose(),
    sawTerminal: () => inspector.terminalSeen(),
    ...(clientBlockRewrite ? { rewriteBlocks: clientBlockRewrite } : {}),
    onSynthetic: (kind, reason) => {
      if (!reportNativeTerminal) return;
      if (kind === "incomplete") { logCtx.terminalSource = "synthetic"; reportNativeTerminal("incomplete"); }
      else if (reason === "upstream_error") { logCtx.terminalSource = "synthetic"; reportNativeTerminal("failed", logCtx.terminalHttpStatus ?? 502); }
      else {
        logCtx.transportPhase = "mid_stream"; logCtx.terminalSource = "synthetic";
        if (logCtx.activeAttempt) logCtx.activeAttempt.streamAborted = true;
        reportNativeTerminal("failed", 502);
      }
    },
    onClientCancel: () => { responseEffects.responseCompletionCancelled = true; options.onNativePassthroughCancel?.(); },
    onDone: () => unregisterTurn(turnAc),
  }, {
    clientGoneSignal: options.abortSignal, terminalBoundary: codexSafetyBufferingOptions, maskCredential: synthesizedCopyMask,
    redactForwardedEvidence: forwardedEvidenceRedaction,
    onSyntheticTail: (payload, verdict) => noteRelaySyntheticTail(logCtx, payload, verdict),
    ...(inlineEagerRewrite ? { rewriteBudget: translatorBudget } : {}),
    ...(logCtx.upstreamError === undefined ? {} : { upstreamError: logCtx.upstreamError }),
  });
  if (!headers.has("content-type")) headers.set("content-type", "text/event-stream");
  return markEagerRelaySseResponse(markNativePassthroughSseResponse(new Response(eagerBody, { status: upstreamResponse.status, headers })));
}

function deliverTeePassthroughSse(args: PassthroughSseRelayArgs): Response {
  const { deps, upstreamResponse, passthroughSseBody, headers, clientBlockRewrite, requiredStreamInspector, reportNativeTerminal, onCompletedResponse, githubCopilotRepairEnabled, synthesizedCopyMask, forwardedEvidenceRedaction } = args;
  const { logCtx, options } = deps.requestContext;
  const { translatorBudget } = deps.requestState;
  const { responseEffects, nativeExchange } = deps;
  const { upstream, codexSafetyBufferingOptions, noteInspectedPayload } = nativeExchange;
  const turnAc = new AbortController();
  const clientGone = new AbortController();
  const clientGoneSignal = options.abortSignal ? AbortSignal.any([clientGone.signal, options.abortSignal]) : clientGone.signal;
  const [nativeBody, inspectBody] = teeWithBoundedInspection(passthroughSseBody, { clientGoneSignal });
  linkAbortSignal(upstream, turnAc.signal);
  registerTurn(turnAc, options.turnAdmissionLease);
  const inspectionConsumerOptions = {
    ...(requiredStreamInspector ? { inspectorFactory: requiredStreamInspector.inspectorFactory } : {}),
    clientGoneSignal, drainBounds: { ms: 15_000, bytes: 32 * 1024 * 1024 },
    upstream, pinCompletedResponseIdToFirstSeen: githubCopilotRepairEnabled, onParsedPayload: noteInspectedPayload,
  };
  if (reportNativeTerminal) {
    consumeForInspection(
      inspectBody, reportNativeTerminal, turnAc.signal, () => unregisterTurn(turnAc), logCtx,
      () => { responseEffects.responseCompletionCancelled = true; options.onNativePassthroughCancel?.(); },
      onCompletedResponse, options.onFirstOutput, inspectionConsumerOptions,
    );
  } else {
    consumeForResponseLogMetadata(inspectBody, logCtx, turnAc.signal, () => unregisterTurn(turnAc), onCompletedResponse, options.onFirstOutput, inspectionConsumerOptions);
  }
  if (!headers.has("content-type")) headers.set("content-type", "text/event-stream");
  const rewrittenBody = clientBlockRewrite !== undefined
    ? relaySseWithBlockRewrite(nativeBody, clientBlockRewrite, translatorBudget)
    : nativeBody;
  const clientBody = relaySseWithFailedTail(
    rewrittenBody,
    upstream,
    reason => { responseEffects.responseCompletionCancelled = true; clientGone.abort(reason); },
    {
      upstreamError: logCtx.upstreamError, terminalBoundary: codexSafetyBufferingOptions, maskCredential: synthesizedCopyMask,
      redactForwardedEvidence: forwardedEvidenceRedaction,
      onSyntheticTail: (payload, verdict) => noteRelaySyntheticTail(logCtx, payload, verdict)
    },
  );
  return markNativePassthroughSseResponse(new Response(clientBody, { status: upstreamResponse.status, headers }));
}

export async function deliverPassthroughResponse(
  requestContext: Pick<ResponsesRequestContext, "logCtx" | "config" | "options" | "req">,
  admissionState: ResponsesAdmissionState,
  requestState: PassthroughDeliveryRequestState,
  transportState: Pick<ResponsesTransport, "requestBindings">,
  sidecarState: Pick<ResponsesSidecarAuth, "openAiSidecar">,
  responseEffects: PassthroughDeliveryEffects,
  exchange: PassthroughDeliveryExchange,
  dispatchSidecarSend?: AuxiliaryModelSend,
): Promise<Response> {
  const { request, ...nativeExchange } = exchange;
  const { logCtx, config, options, req } = requestContext;
  const { parsed, route, clientRequestedStream, translatorBudget } = requestState;
  const { upstream, codexSafetyBufferingOptions, providerExecutedCallTypes } = nativeExchange;
  if (options.refusalMask) options.refusalMask.apply = createRefusalTextMask(request);
  const arrivalMainDispatch = liveMainQuotaDispatch(admissionState.authCtx, route.provider, nativeExchange.upstreamResponse);
  const estimateUsage = estimatesMissingUsage(route.provider, options);
  let usageInputEstimate: number | undefined;
  const inputEstimate = (): number => usageInputEstimate ??= estimateInputTokens(parsed, route.modelId, route.provider);
  let upstreamResponse = nativeExchange.upstreamResponse;

  const requiredToolFailure = async (text: string): Promise<Response | undefined> => {
    if (!options.comboAttempt || clientRequestedStream === true || isNonReplayableResponse(upstreamResponse)) return;
    const candidate = attachResponseToolOwnership(new Response(text, { status: upstreamResponse.status, headers: { "content-type": "application/json" } }), providerExecutedCallTypes);
    const verdict = await guardBufferedComboRequiredTool(candidate, parsed._rawBody, route.provider.adapter);
    return verdict.ok ? undefined : verdict;
  };
  const canonicalBufferedJson = clientRequestedStream !== true && isCanonicalOpenAiForwardProvider(route.provider);
  const originalContentType = upstreamResponse.headers.get("content-type");
  if (isUsageDebugEnabled() && originalContentType) logCtx.usageDebugContentType = originalContentType;
  const maybeClassifyPlaintextV2Sse = async (): Promise<Response> => {
    if (responseEffects.plaintextV2AgentMessageToolNames.size === 0 || !upstreamResponse.ok || !upstreamResponse.body
      || !(parsed.stream || canonicalBufferedJson) || hasResponseMediaType(upstreamResponse.headers, "text/event-stream")
      || hasResponseMediaType(upstreamResponse.headers, "application/json") || isCodexWsUpstreamResponse(upstreamResponse)
      || (options.nativeControl && isNativeControlResponse(upstreamResponse))) {
      return upstreamResponse;
    }
    return classifyPlaintextV2SseResponse(upstreamResponse, {
      timeoutMs: resolveStallTimeoutMs(config.stallTimeoutSec, { localUpstream: nativeExchange.localUpstream }),
      signal: options.abortSignal ?? req.signal,
    });
  };
  upstreamResponse = await maybeClassifyPlaintextV2Sse();

  const passthroughHeaderOptions = { ...codexSafetyBufferingOptions, knownModels: [...routeKnownModels(logCtx), ...providerKnownModels(route.provider)], provider: logCtx.provider };
  const headers = sanitizePassthroughHeaders(upstreamResponse.headers, passthroughHeaderOptions);
  if (!upstreamResponse.ok) noteUpstreamRequestId(logCtx, headers);
  const holdReplayVeto = (response: Response, bodyVeto = false): Response => {
    if (bodyVeto || hasExplicitClientReplayVeto(upstreamResponse)) { requireClientReplayVeto(response); applyTerminalRefusalClientHeaders(response.headers); }
    return response;
  };
  const resolvedModel = headers.get("openai-model") ?? undefined;
  if (resolvedModel) {
    logCtx.servedModel = resolvedModel;
    if (!logCtx.preserveResolvedModelFromRoute) logCtx.resolvedModel = resolvedModel;
  }
  const passthroughCt = headers.get("content-type");
  const isEventStream = hasResponseMediaType(headers, "text/event-stream")
    || (responseEffects.plaintextV2AgentMessageToolNames.size === 0 && upstreamResponse.ok && !!upstreamResponse.body && !passthroughCt && (parsed.stream || canonicalBufferedJson));
  const terminalRecorder = await recordPassthroughArrivalQuotaAndOutcome({
    requestContext, admissionState, requestState, nativeExchange, upstreamResponse, isEventStream, arrivalMainDispatch,
  });
  const earlyExit = await deliverPassthroughNonReplayableOrRedirect({ upstreamResponse, requestContext, requestState, upstream, passthroughHeaderOptions });
  if (earlyExit) return earlyExit;

  if (!upstreamResponse.ok) {
    const grokOAuth = isXaiGrokOAuth(route.providerName, route.provider);
    if (options.comboAttempt) {
      const comboCause: Pick<typeof logCtx, "causeHint"> = {};
      const failure = await consumeComboFailure(upstreamResponse, options.abortSignal, undefined, comboCause, false, grokOAuth);
      if (comboCause.causeHint) logCtx.causeHint = comboCause.causeHint;
      options.onConsumedComboFailure?.(failure);
      return failure.response;
    }
    const errorText = await readDisplaySafeErrorText(upstreamResponse, upstream.signal, "");
    const refusal = projectResponsesUpstreamRefusal(upstreamResponse, errorText, grokOAuth ? logCtx : undefined);
    if (refusal) return refusal;
    if (upstreamResponse.status === 413) {
      if (options.clientModelLabel) projectLocalModelRefusalLog(logCtx, options.clientModelLabel);
      return clientRequestedStream ? streamingContextOverflowResponse(clientFacingModelText(options.clientModelLabel), translatorBudget) : jsonContextOverflowResponse();
    }
    const policyRefusal = rewriteUpstreamPolicyRefusal({
      status: upstreamResponse.status, errorText, stream: clientRequestedStream, modelId: clientFacingModelText(options.clientModelLabel),
      destinationIsXai: isXaiResponsesDestination(route.provider), translatorBudget, turnAdmissionLease: options.turnAdmissionLease,
    });
    if (policyRefusal) return policyRefusal;
    stampMetaMusePlanRefusal(logCtx, upstreamResponse.status, errorText);
    return carryPolicyCandidateRefusal(upstreamResponse, carryProxyError(upstreamResponse, formatPassthroughUpstreamError(upstreamResponse.status, errorText, {
      statusText: upstreamResponse.statusText, headers, replayRefusal: isReplayRefusalResponse(upstreamResponse),
    })));
  }

  // The relay keeps these dependencies for the stream lifetime. Retry still owns the original request.
  const deps: PassthroughDeliveryDeps = {
    requestContext, admissionState, requestState, transportState, sidecarState, responseEffects,
    nativeExchange: { ...nativeExchange, request: { headers: request.headers } },
  };
  if (options.nativeControl && isNativeControlResponse(upstreamResponse) && upstreamResponse.body) {
    return deliverNativeControlStream(deps, upstreamResponse, headers);
  }
  const grokUpstreamEchoEnabled = isXaiResponsesDestination(route.provider)
      && responsesRequestMayReplayToolOutput(parsed._rawBody);
  const sseResponse = await deliverPassthroughSseStream({
    deps, request, isEventStream, canonicalBufferedJson, grokUpstreamEchoEnabled, estimateUsage, inputEstimate,
    upstreamResponse, headers, passthroughHeaderOptions, terminalRecorder, holdReplayVeto, requiredToolFailure, dispatchSidecarSend,
  });
  if (sseResponse) return sseResponse;
  if (hasResponseMediaType(headers, "application/json")) {
    return deliverPassthroughJsonResponse({ deps, upstreamResponse, headers, grokUpstreamEchoEnabled, estimateUsage, inputEstimate, holdReplayVeto, requiredToolFailure });
  }
  if (responseEffects.plaintextV2AgentMessageToolNames.size > 0) {
    discardResponseBody(upstreamResponse);
    return holdReplayVeto(formatErrorResponse(502, "upstream_error", "plaintext V2 agent-message response used an unsupported content type"));
  }
  responseEffects.commitReasoningReplayServingRoute(request.headers);
  const body = relayWithAbort(upstreamResponse.body, upstream);
  const turnAc = new AbortController();
  const tracked = body ? trackStreamLifetime(body, turnAc, undefined, options.turnAdmissionLease) : null;
  return new Response(tracked, { status: upstreamResponse.status, headers });
}
