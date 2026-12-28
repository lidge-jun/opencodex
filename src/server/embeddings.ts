import { providerCapabilityError } from "../providers/registry";
import { providerCapabilityRefusal } from "./provider-capability-refusal";
import { rethrowRequestContainerCapacity } from "./request-container-budget";
import { formatErrorResponse } from "../bridge/errors";
import { openAIChatTransport } from "../adapters/openai-chat/wire";
import { resolveComboId } from "../combos/identifiers";
import { providerDestinationResolvedError } from "../lib/destination-policy";
import { isLocalUpstream } from "../lib/local-upstream";
import { signalWithTimeout } from "../lib/abort";
import { createAdmissionGate } from "../lib/admission";
import { readBoundedResponseBody } from "../lib/bounded-body";
import { isDeclaredEmbeddingModel } from "../providers/embedding-models";
import { resolveCurrentProviderApiKeyTransport } from "../providers/api-key-selection";
import { isProviderApiKeyPaused, ProviderApiKeyPausedError } from "../providers/api-key-pause";
import { selectProactiveApiKeyTransport } from "../providers/key-failover";
import { RequestPacingQueueOverloadError } from "../providers/request-pacing";
import { routedProviderConfig } from "../providers/routed-config";
import { resolveConnectTimeoutMs, resolveJsonBodyReadTimeoutMs } from "../stall-timeout";
import type { OcxConfig, OcxProviderConfig, OcxUsage } from "../types";
import { usageClientLogContext } from "../usage/client";
import type { createAdmittedHttpTurn } from "./admitted-http-turn";
import { admissionScopeDenial } from "./admission-model-scope";
import {
  admissionFields,
  isAllowedRequestOrigin,
  resolveResponsesApiAuth,
  withCors,
  type RequestPolicyView,
} from "./auth-cors";
import type { ActiveTurnLease } from "./lifecycle";
import { isDraining, registerTurn, trackStreamLifetime, unregisterTurn } from "./lifecycle";
import { withRequestLogId } from "./index/startup-warnings";
import {
  DecompressedBodyTooLargeError,
  readBoundedJsonRequestBody,
  resolveInboundBodyLimitBytes,
} from "./request-decompress";
import { addFinalRequestLog, nextRequestLogId, type RequestLogContext } from "./request-log";
import { linkAbortSignal } from "./responses/core-lifetime";
import { disableResponsesRequestTimeout, fetchWithHeaderTimeout, providerFetch } from "./responses/fetch-helpers";

const EMBEDDING_RESPONSE_MAX_BYTES = 32 * 1024 * 1024;
// Reserve a full response before dispatch, independent of the provider's Content-Length.
const EMBEDDING_BUFFER_BUDGET = 128 * 1024 * 1024;
// Bound the shared reservation even when local header and inactivity clocks are disabled.
const EMBEDDING_PRE_HANDOFF_TIMEOUT_MS = 10 * 60_000;
const embeddingBuffers = createAdmissionGate("embedding buffers", EMBEDDING_BUFFER_BUDGET / EMBEDDING_RESPONSE_MAX_BYTES);
const MAX_INPUTS = 2048;
const MAX_TOKENS = 8192;
const MAX_INPUT_CHARS = 1_000_000;
const MAX_DIMENSIONS = 8192;
const MAX_USER_CHARS = 256;
const BODY_FIELDS = new Set(["model", "input", "dimensions", "encoding_format", "user"]);
const TRAILING_SLASHES = /\/+$/;
const TRAILING_CHAT_COMPLETIONS = /\/chat\/completions$/;
const TRAILING_EMBEDDINGS = /\/embeddings$/;

const MODEL_NOT_FOUND = "No embedding model matches this request.";
const INVALID_BODY = "The embeddings request body is invalid.";
const DESTINATION_REFUSED = "The embedding provider destination is not allowed.";
const UNSUPPORTED_PROVIDER = "This provider cannot serve embeddings.";
const MISSING_CREDENTIAL = "The embedding provider has no API key.";
const UPSTREAM_ERROR = "The embedding provider returned an error.";
const KEY_PAUSED = "The embedding provider key is paused.";
const PROVIDER_BUSY = "The embedding provider is busy.";

export interface EmbeddingsRouteDeps {
  req: Request;
  config: OcxConfig;
  policy: RequestPolicyView;
  requestServer: Parameters<typeof disableResponsesRequestTimeout>[1];
  drainingResponse: (req: Request, policy: RequestPolicyView) => Response;
  runAdmittedHttpTurn: ReturnType<typeof createAdmittedHttpTurn>;
  requestMetricsLogContext: Partial<Pick<RequestLogContext, "requestMetricsRecorder">>;
}

/** OpenAI embeddings URL: chat trailing-slash trim, then /embeddings, with userinfo, query, and hash removed. */
export function openaiEmbeddingsUrl(baseUrl: string): string {
  const parsed = new URL(baseUrl.trim());
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("embedding baseUrl must be http(s)");
  }
  parsed.username = "";
  parsed.password = "";
  parsed.search = "";
  parsed.hash = "";
  const path = parsed.pathname
    .replace(TRAILING_SLASHES, "")
    .replace(TRAILING_CHAT_COMPLETIONS, "")
    .replace(TRAILING_EMBEDDINGS, "");
  parsed.pathname = `${path}/embeddings`;
  return parsed.toString();
}

export async function handleEmbeddingsRoute(deps: EmbeddingsRouteDeps): Promise<Response> {
  const { req, config, policy, requestServer, drainingResponse, runAdmittedHttpTurn, requestMetricsLogContext } = deps;
  disableResponsesRequestTimeout(req, requestServer);
  const admission = resolveResponsesApiAuth(req, policy);
  if (!admission) {
    return withCors(formatErrorResponse(401, "authentication_error", "opencodex API key required"), req, policy);
  }
  if (!isAllowedRequestOrigin(req, policy)) {
    return withCors(formatErrorResponse(403, "origin_rejected", "cross-origin data-plane request blocked"), req, policy);
  }
  if (isDraining()) return drainingResponse(req, policy);

  const start = Date.now();
  const requestId = nextRequestLogId(start);
  const logCtx: RequestLogContext = {
    model: "unknown",
    provider: "unknown",
    ...requestMetricsLogContext,
    ...usageClientLogContext(req.headers),
    ...admissionFields(admission),
  };
  let ownsRequestLog = false;
  const response = await runAdmittedHttpTurn(req, policy, async lease => withCors(
    await serveEmbeddings(req, config, lease, admission, logCtx, requestId, start, () => { ownsRequestLog = true; }),
    req,
    policy,
  ), { requestId, start, logCtx, onLogged: () => { ownsRequestLog = true; } }, { releaseAdmissionOnResponse: true });
  return ownsRequestLog ? withRequestLogId(response, requestId) : response;
}

async function serveEmbeddings(
  req: Request,
  config: OcxConfig,
  lease: ActiveTurnLease,
  admission: NonNullable<ReturnType<typeof resolveResponsesApiAuth>>,
  logCtx: RequestLogContext,
  requestId: string,
  start: number,
  onLogged: () => void,
): Promise<Response> {
  const finish = (response: Response): Response => {
    addFinalRequestLog(requestId, start, logCtx, response.status, response.status === 499 ? { closeReason: "client_cancel" } : undefined);
    onLogged();
    return response;
  };
  let body: unknown;
  try {
    body = await readBoundedJsonRequestBody(req, resolveInboundBodyLimitBytes(config.maxInboundBodyBytes));
  } catch (error) {
    if (req.signal.aborted) return finish(formatErrorResponse(499, "client_cancelled", "Client cancelled request"));
    rethrowRequestContainerCapacity(error);
    if (error instanceof DecompressedBodyTooLargeError) {
      return finish(formatErrorResponse(413, "inbound_body_too_large", "The request body exceeds the configured limit."));
    }
    return finish(formatErrorResponse(400, "invalid_request_error", INVALID_BODY));
  }
  const parsed = parseEmbeddingsBody(body);
  if (!parsed) return finish(formatErrorResponse(400, "invalid_request_error", INVALID_BODY));
  logCtx.requestedModel = parsed.model;

  const [selector] = parsed.model.split("/", 1);
  const unsupported = providerCapabilityError(selector, config.providers[selector]);
  if (unsupported) return finish(providerCapabilityRefusal(unsupported));
  const target = resolveEmbeddingTarget(config, parsed.model);
  if (!target.ok) {
    return finish(formatErrorResponse(
      target.status,
      target.status === 404 ? "model_not_found" : "invalid_request_error",
      target.status === 404 ? MODEL_NOT_FOUND : UNSUPPORTED_PROVIDER,
    ));
  }
  logCtx.model = target.modelId;
  logCtx.provider = target.providerName;
  logCtx.providerAdapter = "openai-chat";

  const denied = admissionScopeDenial(config, admission, parsed.model, {
    providerName: target.providerName,
    modelId: target.modelId,
  });
  if (denied) return finish(denied);

  let active: OcxProviderConfig;
  try {
    active = await materializeEmbeddingProvider(config, target.providerName, target.stored, target.modelId, logCtx);
  } catch (error) {
    if (error instanceof ProviderApiKeyPausedError) return finish(formatErrorResponse(403, "permission_error", KEY_PAUSED));
    if (error instanceof RequestPacingQueueOverloadError) {
      return finish(formatErrorResponse(429, "rate_limit_error", PROVIDER_BUSY, { retryAfter: String(error.retryAfterSeconds) }));
    }
    if (error instanceof EmbeddingRouteError) return finish(formatErrorResponse(error.status, "invalid_request_error", error.publicMessage));
    return finish(formatErrorResponse(400, "invalid_request_error", DESTINATION_REFUSED));
  }

  const reservation = embeddingBuffers.tryAcquire();
  if (!reservation) return finish(formatErrorResponse(503, "server_busy", "Embedding response capacity reached.", { retryAfter: "1" }));
  const upstream = new AbortController();
  let handedOff = false;
  const unlink = linkAbortSignal(upstream, req.signal);
  const deadline = signalWithTimeout(EMBEDDING_PRE_HANDOFF_TIMEOUT_MS, upstream.signal);
  try {
    registerTurn(upstream, lease);
    deadline.signal.throwIfAborted();
    const wire = embeddingsWireBody(parsed, target.modelId);
    let transport: ReturnType<typeof openAIChatTransport>;
    let url: string;
    try {
      // Embeddings targets `/embeddings`, outside Command Code's chat/messages/responses session contract.
      transport = openAIChatTransport(active, false);
    } catch {
      return finish(formatErrorResponse(400, "invalid_request_error", MISSING_CREDENTIAL));
    }
    try {
      url = openaiEmbeddingsUrl(active.baseUrl);
    } catch {
      return finish(formatErrorResponse(400, "invalid_request_error", DESTINATION_REFUSED));
    }
    const local = isLocalUpstream(url);
    const response = await fetchWithHeaderTimeout(
      url,
      // Never follow a redirect with the provider credential; a 3xx falls through to the fixed error below.
      { method: "POST", headers: transport.headers, body: JSON.stringify(wire), redirect: "manual" },
      deadline.signal,
      resolveConnectTimeoutMs(config.connectTimeoutMs, { localUpstream: local }),
      false,
      providerFetch(active, undefined, { providerName: target.providerName, modelId: target.modelId }),
    );
    if (response.status < 200 || response.status >= 300) {
      void cancelBody(response);
      return finish(formatErrorResponse(502, "upstream_error", UPSTREAM_ERROR));
    }
    const readMs = resolveJsonBodyReadTimeoutMs(config.stallTimeoutSec, { localUpstream: local }, config.connectTimeoutMs);
    const bounded = await readBoundedResponseBody(response, {
      signal: deadline.signal,
      maxBytes: EMBEDDING_RESPONSE_MAX_BYTES,
      fatalUtf8: true,
      totalTimeoutMs: local ? 0 : readMs,
      inactivityTimeoutMs: readMs,
    });
    if (bounded.truncated || bounded.timedOut || bounded.totalTimedOut || bounded.oversized || !bounded.text) {
      return finish(formatErrorResponse(502, "upstream_error", UPSTREAM_ERROR));
    }
    let payload: unknown;
    try {
      payload = JSON.parse(bounded.text);
    } catch {
      return finish(formatErrorResponse(502, "upstream_error", UPSTREAM_ERROR));
    }
    const usage = usageFromEmbeddings(payload);
    if (usage) logCtx.usage = usage;
    deadline.signal.throwIfAborted();
    // The buffer reservation follows delivery, even after shared admission is returned.
    const stream = trackStreamLifetime(new Response(bounded.text).body!, upstream, reservation.release, lease);
    const result = finish(new Response(stream, {
      status: response.status,
      headers: { "content-type": "application/json" },
    }));
    handedOff = true;
    return result;
  } catch (error) {
    if (req.signal.aborted) {
      return finish(formatErrorResponse(499, "client_cancelled", "Client cancelled request"));
    }
    if (error instanceof EmbeddingRouteError) return finish(formatErrorResponse(error.status, "invalid_request_error", error.publicMessage));
    return finish(formatErrorResponse(502, "upstream_error", UPSTREAM_ERROR));
  } finally {
    deadline.cleanup();
    unlink();
    if (!handedOff) {
      reservation.release();
      unregisterTurn(upstream);
    }
  }
}

class EmbeddingRouteError extends Error {
  constructor(readonly status: number, readonly publicMessage: string) {
    super(publicMessage);
    this.name = "EmbeddingRouteError";
  }
}

interface ParsedEmbeddingsBody {
  model: string;
  input: string | string[] | number[] | number[][];
  dimensions?: number;
  encodingFormat?: "float" | "base64";
  user?: string;
}

function parseEmbeddingsBody(value: unknown): ParsedEmbeddingsBody | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) if (!BODY_FIELDS.has(key)) return null;
  if (typeof record.model !== "string" || record.model.trim().length === 0) return null;
  const input = parseInput(record.input);
  if (!input) return null;
  let dimensions: number | undefined;
  if (record.dimensions !== undefined) {
    if (typeof record.dimensions !== "number" || !Number.isInteger(record.dimensions) || record.dimensions < 1 || record.dimensions > MAX_DIMENSIONS) {
      return null;
    }
    dimensions = record.dimensions;
  }
  let encodingFormat: "float" | "base64" | undefined;
  if (record.encoding_format !== undefined) {
    if (record.encoding_format !== "float" && record.encoding_format !== "base64") return null;
    encodingFormat = record.encoding_format;
  }
  let user: string | undefined;
  if (record.user !== undefined) {
    if (typeof record.user !== "string" || record.user.length === 0 || record.user.length > MAX_USER_CHARS) return null;
    user = record.user;
  }
  return { model: record.model.trim(), input, dimensions, encodingFormat, user };
}

function parseInput(value: unknown): ParsedEmbeddingsBody["input"] | null {
  if (typeof value === "string") return value.length > 0 && value.length <= MAX_INPUT_CHARS ? value : null;
  if (!Array.isArray(value) || value.length === 0) return null;
  if (value.every(entry => typeof entry === "string")) {
    if (value.length > MAX_INPUTS) return null;
    return value.every(entry => entry.length > 0 && entry.length <= MAX_INPUT_CHARS) ? value as string[] : null;
  }
  if (value.every(isToken)) return value.length <= MAX_TOKENS ? value : null;
  if (value.length > MAX_INPUTS) return null;
  if (value.every(isTokenRow)) return value as number[][];
  return null;
}

function isToken(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
}

function isTokenRow(value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0 && value.length <= MAX_TOKENS && value.every(isToken);
}

function embeddingsWireBody(parsed: ParsedEmbeddingsBody, nativeModelId: string): Record<string, unknown> {
  return {
    model: nativeModelId,
    input: parsed.input,
    ...(parsed.dimensions !== undefined ? { dimensions: parsed.dimensions } : {}),
    ...(parsed.encodingFormat !== undefined ? { encoding_format: parsed.encodingFormat } : {}),
    ...(parsed.user !== undefined ? { user: parsed.user } : {}),
  };
}

type EmbeddingTarget =
  | { ok: true; providerName: string; modelId: string; stored: OcxProviderConfig }
  | { ok: false; status: 400 | 404 };

function resolveEmbeddingTarget(config: OcxConfig, requested: string): EmbeddingTarget {
  if (resolveComboId(config, requested)) return { ok: false, status: 404 };
  const slash = requested.indexOf("/");
  if (slash <= 0 || slash === requested.length - 1) return { ok: false, status: 404 };
  const providerName = requested.slice(0, slash);
  const modelId = requested.slice(slash + 1).trim();
  if (!modelId || !Object.hasOwn(config.providers, providerName)) return { ok: false, status: 404 };
  const stored = config.providers[providerName]!;
  if (stored.disabled === true || !isDeclaredEmbeddingModel(stored, modelId)) return { ok: false, status: 404 };
  if (stored.adapter !== "openai-chat") return { ok: false, status: 400 };
  if (stored.authMode === "oauth" || stored.authMode === "forward") return { ok: false, status: 400 };
  return { ok: true, providerName, modelId, stored };
}

async function materializeEmbeddingProvider(
  config: OcxConfig,
  providerName: string,
  stored: OcxProviderConfig,
  modelId: string,
  logCtx: RequestLogContext,
): Promise<OcxProviderConfig> {
  let routed: OcxProviderConfig;
  try {
    const storedDestination = await providerDestinationResolvedError(providerName, stored);
    if (storedDestination) throw new EmbeddingRouteError(400, DESTINATION_REFUSED);
    routed = routedProviderConfig(providerName, stored);
  } catch {
    throw new EmbeddingRouteError(400, DESTINATION_REFUSED);
  }
  if (routed.adapter !== "openai-chat" || routed.authMode === "oauth" || routed.authMode === "forward") {
    throw new EmbeddingRouteError(400, UNSUPPORTED_PROVIDER);
  }
  const proactive = selectProactiveApiKeyTransport(config, providerName, routed, undefined, Date.now(), { model: modelId, log: logCtx });
  const selected = proactive ?? routed;
  if (isProviderApiKeyPaused(selected) || isProviderApiKeyPaused(config.providers[providerName])) {
    throw new ProviderApiKeyPausedError();
  }
  const current = resolveCurrentProviderApiKeyTransport(config, providerName, selected);
  if (!current) throw new EmbeddingRouteError(400, MISSING_CREDENTIAL);
  const destinationError = await providerDestinationResolvedError(providerName, current);
  if (destinationError) throw new EmbeddingRouteError(400, DESTINATION_REFUSED);
  return current;
}

function usageFromEmbeddings(payload: unknown): OcxUsage | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const usage = (payload as { usage?: unknown }).usage;
  if (!usage || typeof usage !== "object") return undefined;
  const prompt = (usage as { prompt_tokens?: unknown }).prompt_tokens;
  const total = (usage as { total_tokens?: unknown }).total_tokens;
  if (!isTokenCount(prompt) || !isTokenCount(total)) return undefined;
  return { inputTokens: prompt, outputTokens: 0, totalTokens: total };
}

function isTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

async function cancelBody(response: Response): Promise<void> {
  if (!response.body) return;
  try { await response.body.cancel(); } catch { /* already closed */ }
}
