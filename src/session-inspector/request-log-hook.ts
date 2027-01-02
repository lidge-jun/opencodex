/**
 * Thin request/response bridge for Session Inspector capture.
 * Keeps `src/server/request-log.ts` and transport dispatchers compact while
 * correlating outbound/inbound prompts and streaming/JSON model responses via `logCtx`.
 */
import { randomUUID } from "node:crypto";
import { carryReplayRefusal } from "../lib/upstream-retry";
import type { AdapterRequest } from "../adapters/base";
import type { OcxParsedRequest } from "../types";
import { isBodyNonPersistable } from "../responses/state/body-policy";
import { inspectorIdentity, type InspectorIdentity } from "./lineage";
import {
  attachSessionTurnResponse,
  captureSessionTurn,
  finalizeSessionTurn,
  isSessionInspectorEnabled,
  shouldRedactSessionInspectorSecrets,
} from "./store";
import {
  extractResponseIdFromJson,
  parseResponseJsonToBlocks,
  SseResponseAccumulator,
  type ResponseCaptureProtocol,
} from "./response-capture";
import type { CapturedTurnUsage } from "./types";

export interface SessionInspectorLogContext {
  provider: string;
  model: string;
  requestedModel?: string;
  client?: string;
  inboundProtocol?: string;
  conversationId?: string;
  firstOutputMs?: number;
  sessionInspectorTurnId?: string;
  sessionInspectorResponseWrapped?: boolean;
}

const MAX_JSON_RESPONSE_CHARS = 8 * 1024 * 1024;

// Keep ingress attribution local to this diagnostic. Never forward agent headers to a provider.
const ingress = new WeakMap<SessionInspectorLogContext, InspectorIdentity>();
const excluded = new WeakSet<SessionInspectorLogContext>();

export function rememberSessionInspectorIngress(
  logCtx: SessionInspectorLogContext, headers: Headers,
  readTurnMetadata?: () => Readonly<Record<string, unknown>> | null | undefined,
  promotedSessionId?: string,
): void {
  if (!isSessionInspectorEnabled() || ingress.has(logCtx)) return;
  ingress.set(logCtx, inspectorIdentity(headers, readTurnMetadata?.(), promotedSessionId));
}

/** Both Responses dispatch paths must carry the original retention policy and replay ID. */
export function recordSessionInspectorAdapterRequest(
  logCtx: SessionInspectorLogContext, parsed: OcxParsedRequest, request: AdapterRequest,
  provider: string, wireFormatHint: string,
): void {
  recordSessionInspectorPayload(logCtx, {
    replayedResponseId: parsed._previousResponseInputExpanded ? parsed.previousResponseId : undefined,
    sourceBody: parsed._rawBody,
    body: request.body,
    headers: request.headers,
    endpointUrl: request.url,
    provider,
    model: parsed.modelId,
    wireFormatHint,
    payloadSource: "outbound",
  });
}

export function recordSessionInspectorPayload(
  logCtx: SessionInspectorLogContext,
  input: {
    body: unknown;
    sourceBody?: unknown;
    replayedResponseId?: string;
    headers?: HeadersInit;
    endpointUrl?: string;
    provider?: string;
    model?: string;
    wireFormatHint?: string;
    payloadSource: "outbound" | "inbound-fallback";
  },
): void {
  if (isBodyNonPersistable(input.body) || isBodyNonPersistable(input.sourceBody)) excluded.add(logCtx);
  if (excluded.has(logCtx) || !isSessionInspectorEnabled()) return;
  const turnId = (logCtx.sessionInspectorTurnId ??= randomUUID());
  captureSessionTurn({
    requestId: turnId,
    ingress: ingress.get(logCtx),
    replayedResponseId: input.replayedResponseId,
    ...(logCtx.conversationId ? { conversationId: logCtx.conversationId } : {}),
    provider: input.provider ?? logCtx.provider,
    model: input.model ?? logCtx.model,
    ...(logCtx.client ? { client: logCtx.client } : {}),
    ...(logCtx.inboundProtocol ? { inboundProtocol: logCtx.inboundProtocol } : {}),
    ...(input.wireFormatHint ? { wireFormatHint: input.wireFormatHint } : {}),
    payloadSource: input.payloadSource,
    ...(input.endpointUrl ? { endpointUrl: input.endpointUrl } : {}),
    ...(input.headers ? { headers: input.headers } : {}),
    body: input.body,
  });
}

export function finalizeSessionInspectorLog(
  logCtx: SessionInspectorLogContext,
  input: {
    isCombo: boolean;
    status: number;
    durationMs: number;
    usage?: CapturedTurnUsage;
  },
): void {
  if (!logCtx.sessionInspectorTurnId) return;
  finalizeSessionTurn({
    requestId: logCtx.sessionInspectorTurnId,
    ...(logCtx.conversationId ? { conversationId: logCtx.conversationId } : {}),
    provider: input.isCombo ? "combo" : logCtx.provider,
    model: input.isCombo ? (logCtx.requestedModel ?? logCtx.model) : logCtx.model,
    ...(logCtx.client ? { client: logCtx.client } : {}),
    status: input.status,
    durationMs: input.durationMs,
    ...(logCtx.firstOutputMs !== undefined ? { firstOutputMs: logCtx.firstOutputMs } : {}),
    ...(input.usage ? { usage: input.usage } : {}),
  });
}

/**
 * Tap a client-facing LLM HTTP Response (SSE stream or JSON) to capture the model's
 * thinking, assistant text, and tool calls onto the turn recorded in `logCtx`.
 *
 * Returns `response` untouched in O(1) whenever Session Inspector is disabled or no turn
 * was captured for this request.
 */
export function wrapSessionInspectorResponse(
  logCtx: SessionInspectorLogContext,
  response: Response,
  protocol: ResponseCaptureProtocol,
): Response {
  const turnId = logCtx.sessionInspectorTurnId;
  if (
    !turnId
    || logCtx.sessionInspectorResponseWrapped
    || !isSessionInspectorEnabled()
    || response.status < 200
    || response.status >= 300
    || !response.body
    || response.body.locked
    || response.bodyUsed
  ) {
    return response;
  }

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  const json = contentType.includes("application/json");
  if (!json && !contentType.includes("text/event-stream")) return response;
  const redact = shouldRedactSessionInspectorSecrets();
  logCtx.sessionInspectorResponseWrapped = true;

  // In Bun cloning a Response after reading .body can leave a later middleware's
  // new Response(response.body) empty. Forward each chunk once, with backpressure.
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const sse = json ? undefined : new SseResponseAccumulator(protocol);
  let raw = "";
  let finished = false;

  function consume(chunk: Uint8Array) {
    if (finished) return;
    const text = decoder.decode(chunk, { stream: true });
    if (sse) sse.push(text);
    else if (raw.length + text.length <= MAX_JSON_RESPONSE_CHARS) raw += text;
    else {
      raw = "";
      finished = true;
    }
  }

  const flushAccumulated = () => {
    if (finished) return;
    finished = true;
    try {
      const tail = decoder.decode();
      if (sse) {
        if (tail) sse.push(tail);
        attachSessionTurnResponse(turnId, sse.finish(redact), sse.getUpstreamResponseId());
      } else {
        const parsed = JSON.parse(raw + tail);
        attachSessionTurnResponse(turnId, parseResponseJsonToBlocks(parsed, protocol, redact),
          extractResponseIdFromJson(parsed, protocol));
      }
    } catch { /* malformed or partial payloads must not disrupt delivery */ }
  };

  const tapped = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          flushAccumulated();
          controller.close();
          return;
        }
        if (value && value.byteLength > 0) {
          controller.enqueue(value);
          try {
            consume(value);
          } catch { /* diagnostics only */ }
        }
      } catch (err) {
        flushAccumulated();
        controller.error(err);
      }
    },
    cancel(reason) {
      flushAccumulated();
      return reader.cancel(reason);
    },
  });

  return carryReplayRefusal(response, new Response(tapped, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  }));
}
