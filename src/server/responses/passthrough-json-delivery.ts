import { formatErrorResponse } from "../../bridge";
import { readBoundedResponseBody } from "../../lib/bounded-body";
import { markProxyError, rememberProxyErrorMessage } from "../../lib/client-error-body";
import { markUndeclaredToolGuardRefusal } from "../../lib/errors";
import { createSentValueGuard } from "../../lib/outbound-credential-registry";
import { isTranslatorBudgetExceededError } from "../../lib/translator-budget";
import { carryReplayRefusal, hasExplicitClientReplayVeto, projectReplayRefusal, replayRefusalBodyVerdict } from "../../lib/upstream-retry";
import { restoreRoutedCustomCallsInJson } from "../../responses/custom-tool-compat";
import { rewriteResponsesIncompleteReasonJson } from "../../responses/incomplete-reason";
import { restoreMuseToolNamesInJson } from "../../responses/muse-tool-name-alias";
import { restoreRoutedNamespaceCallsInJson } from "../../responses/namespace-tool-compat";
import { PLAINTEXT_V2_AGENT_MESSAGE_RESTORE_OVERFLOW_MESSAGE, restorePlaintextV2AgentMessageCallsInJsonResult } from "../../responses/plaintext-v2-agent-messages";
import { restoreRoutedToolSearchCallsInJson } from "../../responses/tool-search-compat";
import { stripGrokUpstreamEnvelopeEchoFromResponsesJson } from "../grok-upstream-envelope-echo";
import { markPreinspectedJsonResponse } from "../relay";
import { inspectResponseLogJson } from "../request-log";
import { createHostedImageDisplayRewrite, isLocalCodexImageClient } from "../responses-hosted-image-display";
import { restoreImageGenCallsInJson } from "../responses-image-gen-repair";
import { hasResponsesItemIdRepair, repairResponsesJsonItemIds } from "../responses-item-id-repair";
import { responsesJsonToSseStream } from "../responses-json-events";
import { rewriteResponsesModelJson } from "../responses-model-rewrite";
import { scrubSelfNamedToolCallNamespaceInJson } from "../responses-self-named-namespace-scrub";
import { normalizeDefaultNamespaceInJson, UNDECLARED_TOOL_CALL_ERROR_CODE, undeclaredToolCallMessage, undeclaredToolCallNameInResponse } from "../responses-undeclared-tool-guard";
import { UPSTREAM_JSON_BODY_READ_OPTIONS } from "./core-lifetime";
import { ESTIMATED_USAGE_HEADER, estimatedUsageJson } from "./estimated-usage";
import type { NativeTerminalReplayHttpEdits } from "./native-terminal-replay";
import { markProjectedNativeTerminalResponse, rewriteNonRetryableFailurePayload } from "./non-replayable-error";
import type { PassthroughDeliveryDeps } from "./passthrough-quota-outcomes";
import { createSynthesizedCopyMask } from "./terminal-error-redaction";

function projectJsonSourceVeto(
  deps: PassthroughDeliveryDeps,
  upstreamResponse: Response,
  headers: Headers,
  text: string,
): Response | undefined {
  const { options } = deps.requestContext;
  const { route, clientRequestedStream } = deps.requestState;
  const { nativeExchange } = deps;
  let vetoHttp: NativeTerminalReplayHttpEdits | undefined;
  let vetoed: unknown;
  try {
    const terminal = JSON.parse(text) as { status?: unknown };
    const terminalType = terminal.status === "failed" ? "response.failed"
      : terminal.status === "incomplete" ? "response.incomplete" : "response.completed";
    const projected = rewriteNonRetryableFailurePayload(
      JSON.stringify({ type: terminalType, response: terminal }), options.comboAttempt === true,
      createSynthesizedCopyMask(nativeExchange.request.headers, createSentValueGuard(nativeExchange.request.headers)),
      { status: upstreamResponse.status, onProjection: edits => { vetoHttp = edits; } },
      nativeExchange.upstreamResponse, options.inboundWire === "anthropic",
    );
    if (vetoHttp) vetoed = (JSON.parse(projected) as { response?: unknown }).response;
  } catch { /* non-JSON despite content-type: the ordinary path below answers it */ }
  if (!vetoHttp || vetoed === undefined) return undefined;
  const vetoHeaders = new Headers(headers);
  if (vetoHttp.status < 400 && clientRequestedStream === true && options.inboundTransport !== "websocket"
    && route.staticPolicy.model.responsesUpstreamStreaming === false && route.provider.adapter === "openai-responses"
    && vetoed !== null && typeof vetoed === "object" && !Array.isArray(vetoed)) {
    vetoHeaders.set("content-type", "text/event-stream");
    vetoHeaders.set("cache-control", "no-store");
    vetoHttp.applyHeaders(vetoHeaders);
    return markProjectedNativeTerminalResponse(new Response(
      responsesJsonToSseStream(vetoed as Record<string, unknown>), { status: vetoHttp.status, headers: vetoHeaders },
    ), vetoHttp.coded);
  }
  vetoHeaders.set("content-type", "application/json");
  vetoHttp.applyHeaders(vetoHeaders);
  return markPreinspectedJsonResponse(markProjectedNativeTerminalResponse(
    new Response(JSON.stringify(vetoed), { status: vetoHttp.status, headers: vetoHeaders }), vetoHttp.coded,
  ));
}

function restorePassthroughJsonBody(deps: PassthroughDeliveryDeps, text: string): { clientJson: string; overflowed: boolean } {
  const { parsed } = deps.requestState;
  const { responseEffects, nativeExchange } = deps;
  const restoredNamespace = restoreRoutedNamespaceCallsInJson(
    scrubSelfNamedToolCallNamespaceInJson(
      restoreMuseToolNamesInJson(restoreImageGenCallsInJson(text, nativeExchange.imageGenCallAliases), responseEffects.routedMuseToolNameAliases),
      nativeExchange.selfNamedNamespaceScrubAuthorization,
    ),
    responseEffects.routedNamespaceToolAliases,
  );
  const restored = restoreRoutedCustomCallsInJson(
    restoreRoutedNamespaceCallsInJson(restoredNamespace, nativeExchange.authorizedBareNamespaceToolAliases),
    nativeExchange.routedCustomToolNames, nativeExchange.routedCustomToolRepairNames, nativeExchange.declaredWireToolNames,
  );
  const normalizedJson = nativeExchange.normalizeFunctionCompletionJson(restoreRoutedToolSearchCallsInJson(restored, nativeExchange.routedToolSearchNames));
  const plaintextRestore = restorePlaintextV2AgentMessageCallsInJsonResult(
    normalizedJson, responseEffects.plaintextV2AgentMessageToolNames, responseEffects.plaintextV2AgentMessageAliasedToolNames,
  );
  const modelRewritten = parsed._responseModelId !== undefined && parsed._responseModelId !== parsed.modelId
    ? rewriteResponsesModelJson(plaintextRestore.value, parsed._responseModelId) : plaintextRestore.value;
  return { clientJson: rewriteResponsesIncompleteReasonJson(modelRewritten), overflowed: plaintextRestore.overflowed };
}

function reframeOrSerializePassthroughJson(args: {
  deps: PassthroughDeliveryDeps;
  upstreamResponse: Response;
  headers: Headers;
  clientJson: string;
  holdSourceVeto: (response: Response) => Response;
}): Response {
  const { deps, upstreamResponse, headers, clientJson, holdSourceVeto } = args;
  const { options } = deps.requestContext;
  const { route, clientRequestedStream, translatorBudget } = deps.requestState;
  if (clientRequestedStream === true && options.inboundTransport !== "websocket"
    && route.staticPolicy.model.responsesUpstreamStreaming === false && route.provider.adapter === "openai-responses") {
    let completed: Record<string, unknown> | undefined;
    try {
      const parsedCompleted = JSON.parse(clientJson) as unknown;
      if (!parsedCompleted || typeof parsedCompleted !== "object" || Array.isArray(parsedCompleted)) {
        throw new TypeError("bounded Responses JSON is not an object");
      }
      let candidate = parsedCompleted as Record<string, unknown>;
      if (hasResponsesItemIdRepair(route.provider.responsesItemIdRepair)) {
        candidate = repairResponsesJsonItemIds(candidate, route.provider.responsesItemIdRepair!, translatorBudget);
      }
      completed = candidate;
    } catch { /* fall through to plain relay */ }
    if (completed) {
      let stream: ReadableStream<Uint8Array>;
      try { stream = responsesJsonToSseStream(completed); }
      catch (error) {
        if (error instanceof RangeError) {
          return holdSourceVeto(formatErrorResponse(502, "upstream_error", "upstream JSON response exceeded the synthesized SSE item limit"));
        }
        throw error;
      }
      const sseHeaders = new Headers(headers);
      sseHeaders.set("content-type", "text/event-stream");
      sseHeaders.set("cache-control", "no-store");
      return new Response(stream, { status: upstreamResponse.status, statusText: upstreamResponse.statusText, headers: sseHeaders });
    }
  }
  let outboundJson = clientJson;
  if (options.inboundTransport === "websocket" && route.staticPolicy.model.responsesUpstreamStreaming === false
    && hasResponsesItemIdRepair(route.provider.responsesItemIdRepair)) {
    try {
      outboundJson = JSON.stringify(repairResponsesJsonItemIds(
        JSON.parse(clientJson) as Record<string, unknown>, route.provider.responsesItemIdRepair!, translatorBudget,
      ));
    } catch { /* keep clientJson */ }
  }
  return new Response(outboundJson, { status: upstreamResponse.status, statusText: upstreamResponse.statusText, headers });
}

export async function deliverPassthroughJsonResponse(args: {
  deps: PassthroughDeliveryDeps;
  upstreamResponse: Response;
  headers: Headers;
  grokUpstreamEchoEnabled: boolean;
  estimateUsage: boolean;
  inputEstimate: () => number;
  holdReplayVeto: (response: Response, bodyVeto?: boolean) => Response;
  requiredToolFailure: (text: string) => Promise<Response | undefined>;
}): Promise<Response> {
  const { deps, upstreamResponse, headers, grokUpstreamEchoEnabled, estimateUsage, inputEstimate, holdReplayVeto, requiredToolFailure } = args;
  const { logCtx, options, req } = deps.requestContext;
  const { route } = deps.requestState;
  const { responseEffects, nativeExchange } = deps;
  const bounded = await readBoundedResponseBody(upstreamResponse, UPSTREAM_JSON_BODY_READ_OPTIONS);
  if (bounded.oversized) return carryReplayRefusal(upstreamResponse, formatErrorResponse(502, "upstream_error", "upstream JSON response exceeded the safe body limit"));
  if (bounded.truncated) return carryReplayRefusal(upstreamResponse, formatErrorResponse(502, "upstream_error", "upstream JSON response stalled before completing"));
  const text = bounded.text;
  inspectResponseLogJson(logCtx, text);
  const { refusalCode, explicitVeto } = replayRefusalBodyVerdict(text);
  if (refusalCode) return carryReplayRefusal(upstreamResponse, projectReplayRefusal(refusalCode, explicitVeto || hasExplicitClientReplayVeto(upstreamResponse)));
  const holdSourceVeto = (response: Response): Response => holdReplayVeto(response, explicitVeto);
  if (explicitVeto || hasExplicitClientReplayVeto(upstreamResponse)) {
    const projected = projectJsonSourceVeto(deps, upstreamResponse, headers, text);
    if (projected) return projected;
  }
  const restored = restorePassthroughJsonBody(deps, text);
  if (restored.overflowed) return holdSourceVeto(formatErrorResponse(502, "upstream_error", PLAINTEXT_V2_AGENT_MESSAGE_RESTORE_OVERFLOW_MESSAGE));
  let clientJson = restored.clientJson;
  if (grokUpstreamEchoEnabled) {
    try { clientJson = stripGrokUpstreamEnvelopeEchoFromResponsesJson(clientJson); }
    catch (error) {
      if (!isTranslatorBudgetExceededError(error)) throw error;
      return holdSourceVeto(markProxyError(formatErrorResponse(502, "upstream_error", "upstream translation buffer exceeded the safe limit", { code: "translation_buffer_limit", classified: true })));
    }
  }
  if (nativeExchange.undeclaredToolGuardActive) {
    let undeclared: string | undefined;
    try {
      undeclared = undeclaredToolCallNameInResponse(
        JSON.parse(clientJson), nativeExchange.declaredWireToolNames, nativeExchange.declaredNamelessClientCallTypes,
        nativeExchange.providerExecutedCallTypes, nativeExchange.declaredBareWireToolNames, nativeExchange.recoverableBareCustomWireToolNames,
      );
    } catch { /* non-JSON */ }
    if (undeclared !== undefined) {
      markUndeclaredToolGuardRefusal(logCtx);
      rememberProxyErrorMessage(logCtx, undeclaredToolCallMessage(), { status: 502, type: "upstream_error", code: UNDECLARED_TOOL_CALL_ERROR_CODE });
      return holdSourceVeto(markProxyError(formatErrorResponse(502, "upstream_error", undeclaredToolCallMessage(), { code: UNDECLARED_TOOL_CALL_ERROR_CODE })));
    }
  }
  if (nativeExchange.declaredWireToolNames.size > 0) {
    clientJson = normalizeDefaultNamespaceInJson(clientJson, nativeExchange.declaredWireToolNames, nativeExchange.declaredBareWireToolNames);
  }
  const requiredFailure = await requiredToolFailure(clientJson);
  if (requiredFailure) return holdSourceVeto(requiredFailure);
  responseEffects.commitReasoningReplayServingRoute(nativeExchange.request.headers);
  try {
    nativeExchange.rememberPassthroughResponseChecked(JSON.parse(grokUpstreamEchoEnabled ? clientJson : text) as { id?: unknown; output?: unknown; status?: unknown; model?: unknown });
  } catch { /* non-JSON despite content-type; recording is best-effort */ }
  if (isLocalCodexImageClient(req.headers, options.admission?.kind, options.inboundWire)) {
    const imageDisplay = createHostedImageDisplayRewrite();
    try { clientJson = imageDisplay.json(clientJson); }
    catch (error) {
      if (error instanceof RangeError) return holdSourceVeto(formatErrorResponse(502, "upstream_error", "hosted image result exceeds local display limits"));
      throw error;
    } finally { imageDisplay.dispose?.(); }
  }
  if (estimateUsage && upstreamResponse.ok) {
    const estimated = estimatedUsageJson(clientJson, inputEstimate(), route.modelId);
    if (estimated !== undefined) {
      clientJson = estimated;
      headers.set(ESTIMATED_USAGE_HEADER, "true");
      logCtx.clientResponseUsage = "estimated";
    }
  }
  return reframeOrSerializePassthroughJson({ deps, upstreamResponse, headers, clientJson, holdSourceVeto });
}
