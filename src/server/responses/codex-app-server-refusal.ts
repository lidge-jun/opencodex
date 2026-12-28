/**
 * HTTP refusals for the Codex (App Server) provider.
 *
 * An adapter error event is delivered inside an already committed response, so a request this
 * provider cannot hold would answer 200 on Responses and a generic 502 on Chat. The input is
 * therefore checked before dispatch, and the response is held until the app-server accepts the
 * turn, so a rejection there keeps its own status and message too.
 */
import { CodexAppServerInputError, buildCodexTurnPlan } from "../../adapters/codex-app-server/input";
import { inputMediaRefusal } from "../../adapters/input-media-guard";
import { markProxyError, rememberProxyErrorMessage } from "../../lib/client-error-body";
import { applyTerminalRefusalClientHeaders, markLocalRefusalNonReplayable, markResponseNonReplayable } from "../../lib/upstream-retry";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../types";
import type { RequestLogContext } from "../request-log";

/** Longest wait for turn acceptance. After it the response is committed and errors go in-stream. */
export const CODEX_APP_SERVER_START_HOLD_MS = 30_000;

interface Refusal {
  status: number;
  type: string;
  code: string;
  message: string;
}

function refusalResponse(refusal: Refusal, logCtx: RequestLogContext): Response {
  const { status, type, code, message } = refusal;
  const response = new Response(JSON.stringify({ error: { type, code, param: null, message } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
  rememberProxyErrorMessage(logCtx, message, { status, type, code });
  applyTerminalRefusalClientHeaders(response.headers);
  return markProxyError(response);
}

/** A 400 for a request the provider cannot represent, or `undefined`. Nothing has been spawned. */
export function codexAppServerInputRefusal(
  parsed: OcxParsedRequest,
  provider: OcxProviderConfig,
  logCtx: RequestLogContext,
): Response | undefined {
  const refuse = (code: string, message: string): Response => {
    const response = refusalResponse({ status: 400, type: "invalid_request_error", code, message }, logCtx);
    markLocalRefusalNonReplayable(response);
    return response;
  };
  const media = inputMediaRefusal(parsed, "codex-app-server", provider);
  if (media) return refuse("unsupported_input_modality", media.message);
  try {
    buildCodexTurnPlan(parsed);
    return undefined;
  } catch (error) {
    if (!(error instanceof CodexAppServerInputError)) throw error;
    return refuse(error.code, error.message);
  }
}

/** Failures of the turn's start. Sign-in, quota and timeout errors keep their in-stream delivery. */
const START_FAILURE_CODES: ReadonlySet<string> = new Set([
  "unsupported_input_modality", "unsupported_capability", "codex_app_server_protocol",
]);

export function isCodexAppServerRefusalCode(code: string | null | undefined): code is string {
  return typeof code === "string" && START_FAILURE_CODES.has(code);
}

/** The HTTP form of an error the adapter reported before any output, or `undefined`. */
export function codexAppServerStartRefusal(
  error: Extract<AdapterEvent, { type: "error" }> | undefined,
  logCtx: RequestLogContext,
): Response | undefined {
  if (!error?.code || error.status === undefined || !isCodexAppServerRefusalCode(error.code)) return undefined;
  const response = refusalResponse({
    status: error.status, type: error.errorType ?? "upstream_error", code: error.code, message: error.message,
  }, logCtx);
  markResponseNonReplayable(response);
  return response;
}
