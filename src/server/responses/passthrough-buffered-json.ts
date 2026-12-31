import { formatErrorResponse, type ResponsesTerminalStatus } from "../../bridge";
import { hasExplicitClientReplayVeto, markResponseNonReplayable, replayRefusalVerdict } from "../../lib/upstream-retry";
import { markPreinspectedJsonResponse } from "../relay";
import { sanitizePassthroughHeaders } from "../relay-passthrough-headers";
import { httpStatusFromTerminalError, inspectResponseLogSsePayloadParsed, recordKeyWireAttemptUsage, usageFromResponsesPayload } from "../request-log";
import { createHostedImageDisplayRewrite, isLocalCodexImageClient } from "../responses-hosted-image-display";
import type { BufferedFailedCompletion, BufferedResponsesSseFailure } from "./buffered-sse-json";
import { clientCancelledResponse } from "./core-errors";
import { projectNativeTerminalReplayVeto, type NativeTerminalReplayHttpEdits } from "./native-terminal-replay";
import { markProjectedNativeTerminalResponse } from "./non-replayable-error";
import { formatPassthroughUpstreamError } from "./passthrough-error";
import { bufferedBareErrorPresentation, bufferedErrorDefaults } from "./passthrough-plaintext-sse";
import { createNativeTerminalReporter, type PassthroughDeliveryDeps } from "./passthrough-quota-outcomes";

interface BufferedJsonHelperArgs {
  deps: PassthroughDeliveryDeps;
  upstreamResponse: Response;
  headers: Headers;
  passthroughHeaderOptions: Parameters<typeof sanitizePassthroughHeaders>[1];
  signal: AbortSignal;
  deadlineAt: number;
  terminalRecorder: ((status: ResponsesTerminalStatus, httpStatusOverride?: number) => void) | undefined;
  synthesizedCopyMask: (text: string) => string;
  holdReplayVeto: (response: Response, bodyVeto?: boolean) => Response;
}

function failBufferedResponsesTurn(args: BufferedJsonHelperArgs, message: string, failure?: BufferedResponsesSseFailure): Response {
  const { deps, headers, terminalRecorder, synthesizedCopyMask, holdReplayVeto } = args;
  const { logCtx, options } = deps.requestContext;
  const { responseEffects, nativeExchange } = deps;
  nativeExchange.upstream.abort(new Error(message));
  const upstreamError = failure?.upstreamError;
  const upstreamRefusalCode = failure?.upstreamRefusalCode;
  const rawPresentation = upstreamError === undefined || failure === undefined ? undefined : bufferedBareErrorPresentation(failure, upstreamError);
  const presentation = rawPresentation === undefined ? undefined : {
    status: rawPresentation.status,
    error: {
      type: synthesizedCopyMask(rawPresentation.error.type),
      code: synthesizedCopyMask(rawPresentation.error.code),
      message: synthesizedCopyMask(rawPresentation.error.message),
    },
  };
  if (upstreamError !== undefined) {
    const error = presentation!.error;
    const terminalPayload = { type: "response.failed", response: { status: "failed", error, last_error: error } };
    logCtx.terminalHttpStatus = presentation!.status;
    nativeExchange.noteInspectedPayload(terminalPayload);
    inspectResponseLogSsePayloadParsed(logCtx, JSON.stringify(terminalPayload), terminalPayload);
  }
  const failureStatus = logCtx.terminalHttpStatus ?? 502;
  if (responseEffects.recordTerminalOutcomes) {
    logCtx.transportPhase = "mid_stream";
    logCtx.terminalSource = "synthetic";
    if (logCtx.activeAttempt) logCtx.activeAttempt.streamAborted = true;
    terminalRecorder?.("failed", failureStatus);
    options.onNativePassthroughTerminal?.("failed");
  }
  if (upstreamError !== undefined) {
    const failureHeaders = new Headers(headers);
    failureHeaders.set("content-type", "application/json");
    failureHeaders.delete("content-length");
    failureHeaders.delete("content-encoding");
    if (upstreamRefusalCode !== undefined) failureHeaders.delete("retry-after");
    return holdReplayVeto(formatPassthroughUpstreamError(
      failureStatus,
      JSON.stringify({ error: presentation!.error, ...(upstreamRefusalCode === undefined ? {} : { retryable: false }) }),
      { headers: failureHeaders, suppressRetryAfter: upstreamRefusalCode !== undefined },
    ));
  }
  return holdReplayVeto(formatErrorResponse(502, "upstream_error", message));
}

function deliverBufferedFailedCompletion(
  args: BufferedJsonHelperArgs,
  cancelAfterValidation: () => Response,
  reportNativeTerminal: ((status: ResponsesTerminalStatus, httpStatusOverride?: number) => void) | undefined,
  { payload, error, bare }: BufferedFailedCompletion,
): Response {
  const { deps, upstreamResponse, headers, passthroughHeaderOptions, signal, deadlineAt, synthesizedCopyMask } = args;
  const { logCtx } = deps.requestContext;
  if (signal.aborted) return cancelAfterValidation();
  if (Date.now() >= deadlineAt) return failBufferedResponsesTurn(args, "buffered Responses turn exceeded the safe total deadline");
  if (bare) logCtx.terminalHttpStatus = bare.terminalStatus;
  deps.nativeExchange.noteInspectedPayload(payload);
  inspectResponseLogSsePayloadParsed(logCtx, JSON.stringify(payload), payload);
  const status = logCtx.terminalHttpStatus ?? httpStatusFromTerminalError(error);
  logCtx.transportPhase = "terminal_sse";
  logCtx.terminalSource = "upstream";
  reportNativeTerminal?.("failed", status);
  const defaults = bufferedErrorDefaults(status);
  const frame = payload as { incomplete_details?: unknown; response?: { incomplete_details?: unknown } };
  const sourceVeto = hasExplicitClientReplayVeto(upstreamResponse);
  const verdict = replayRefusalVerdict(bare?.replayProjection?.fields ?? payload);
  const projection = (!sourceVeto ? bare?.replayProjection : undefined) ?? projectNativeTerminalReplayVeto(
    { ...verdict, explicitVeto: verdict.explicitVeto || sourceVeto }, "buffered", error,
    { root: frame.incomplete_details, response: frame.response?.incomplete_details },
    status, synthesizedCopyMask,
  );
  const clientError = {
    type: synthesizedCopyMask(error.type ?? defaults.type),
    code: synthesizedCopyMask(logCtx.terminalErrorCode ?? error.code ?? defaults.code),
    message: synthesizedCopyMask(error.message ?? "upstream reported a failed completion"),
  };
  const failureHeaders = sanitizePassthroughHeaders(headers, passthroughHeaderOptions);
  failureHeaders.set("content-type", "application/json");
  projection?.http?.applyHeaders(failureHeaders);
  const response = markPreinspectedJsonResponse(projection?.http
    ? markProjectedNativeTerminalResponse(Response.json(projection.fields, { status: projection.http.status, headers: failureHeaders }), projection.http.coded)
    : formatPassthroughUpstreamError(status, JSON.stringify({ error: clientError }), { headers: failureHeaders }));
  markResponseNonReplayable(response);
  return response;
}

async function prepareBufferedClientJsonPayload(
  args: BufferedJsonHelperArgs,
  cancelAfterValidation: () => Response,
  terminalResponse: Record<string, unknown>,
  terminalReplayHttp: NativeTerminalReplayHttpEdits | undefined,
  requiredToolFailure: (text: string) => Promise<Response | undefined>,
): Promise<{ clientJson: string } | { response: Response }> {
  const { deps, signal, holdReplayVeto } = args;
  const { logCtx, options, req } = deps.requestContext;
  const terminalBodyVeto = replayRefusalVerdict(terminalResponse).explicitVeto;
  const requiredFailure = terminalReplayHttp ? undefined : await requiredToolFailure(JSON.stringify(terminalResponse));
  if (requiredFailure) {
    const usage = usageFromResponsesPayload(terminalResponse.usage);
    if (usage && !logCtx.usageFromBridge) {
      if (!recordKeyWireAttemptUsage(logCtx, usage)) {
        logCtx.usage = usage;
        if (logCtx.activeAttempt) logCtx.activeAttempt.usage = usage;
      }
      logCtx.usageWireParsed = true;
    }
    return { response: holdReplayVeto(requiredFailure, terminalBodyVeto) };
  }
  if (signal.aborted) return { response: cancelAfterValidation() };
  let clientJson = JSON.stringify(terminalResponse);
  if (options.comboAttempt && isLocalCodexImageClient(req.headers, options.admission?.kind, options.inboundWire)) {
    const display = createHostedImageDisplayRewrite();
    try { clientJson = display.json(clientJson); }
    catch (error) {
      if (error instanceof RangeError) {
        return { response: holdReplayVeto(formatErrorResponse(502, "upstream_error", "hosted image result exceeds local display limits"), terminalBodyVeto) };
      }
      throw error;
    } finally { display.dispose?.(); }
  }
  return { clientJson };
}

function mapBufferedResponsesReadError(
  args: BufferedJsonHelperArgs,
  cancelAfterValidation: () => Response,
  failure: BufferedResponsesSseFailure,
  rewritten: boolean,
): Response {
  if (failure.kind === "aborted" || args.signal.aborted) return cancelAfterValidation();
  const prefix = rewritten ? "rewritten" : "upstream";
  const message = failure.kind === "oversized"
    ? `${prefix} SSE response exceeded the safe body limit`
    : failure.kind === "timeout"
      ? `${prefix} SSE response stalled before completing`
      : rewritten
        ? "rewritten SSE response did not contain one valid terminal response"
        : failure.kind === "malformed" || failure.kind === "missing_terminal"
          ? "upstream SSE response ended without one valid terminal response"
          : "upstream SSE response failed before a valid terminal response";
  return failBufferedResponsesTurn(args, message, failure);
}

export function createBufferedJsonHelpers(args: BufferedJsonHelperArgs) {
  const { deps, upstreamResponse, headers, passthroughHeaderOptions, signal, terminalRecorder } = args;
  const { options } = deps.requestContext;
  const { responseEffects } = deps;
  const cancelAfterValidation = (): Response => {
    responseEffects.responseCompletionCancelled = true;
    options.onNativePassthroughCancel?.();
    return clientCancelledResponse();
  };
  const reportNativeTerminal = responseEffects.recordTerminalOutcomes
    ? createNativeTerminalReporter({
      requestContext: deps.requestContext, admissionState: deps.admissionState, requestState: deps.requestState,
      terminalRecorder, recordSubagentQuotaFailure: true, abortSignal: signal,
    })
    : undefined;
  return {
    cancelAfterValidation,
    reportNativeTerminal,
    failBufferedTurn: (message: string, failure?: BufferedResponsesSseFailure) => failBufferedResponsesTurn(args, message, failure),
    deliverFailedCompletion: (completion: BufferedFailedCompletion) => deliverBufferedFailedCompletion(args, cancelAfterValidation, reportNativeTerminal, completion),
    mapBufferedReadError: (failure: BufferedResponsesSseFailure, rewritten: boolean) => mapBufferedResponsesReadError(args, cancelAfterValidation, failure, rewritten),
    prepareBufferedClientJson: (
      terminalResponse: Record<string, unknown>,
      terminalReplayHttp: NativeTerminalReplayHttpEdits | undefined,
      requiredToolFailure: (text: string) => Promise<Response | undefined>,
    ) => prepareBufferedClientJsonPayload(args, cancelAfterValidation, terminalResponse, terminalReplayHttp, requiredToolFailure),
    buildBufferedJsonResponse: (clientJson: string, terminalReplayHttp: NativeTerminalReplayHttpEdits | undefined): Response => {
      const jsonHeaders = sanitizePassthroughHeaders(headers, passthroughHeaderOptions);
      jsonHeaders.set("content-type", "application/json");
      terminalReplayHttp?.applyHeaders(jsonHeaders);
      const snapshot = new Response(clientJson, {
        status: terminalReplayHttp?.status ?? upstreamResponse.status,
        statusText: terminalReplayHttp === undefined ? upstreamResponse.statusText : undefined,
        headers: jsonHeaders,
      });
      if (terminalReplayHttp) markProjectedNativeTerminalResponse(snapshot, terminalReplayHttp.coded);
      return markPreinspectedJsonResponse(snapshot);
    },
  };
}
