import { markResponseNonReplayable } from "../lib/upstream-retry";
import { responsesUsage } from "../bridge/internal";
import { markProxyError } from "../lib/client-error-body";
import type { OcxUsage } from "../types";
import type { AgyDelegationTaskResult } from "../agy-delegation/types";
import { agyResponseMessageId } from "./combo-agy-handoff";

export function errorResponse(
  status: number,
  type: string,
  code: string,
  message: string,
  nonReplayable = true,
): Response {
  const response = new Response(JSON.stringify({ error: { type, code, message } }), {
    status,
    headers: { "content-type": "application/json" },
  });
  markProxyError(response);
  if (nonReplayable) markResponseNonReplayable(response);
  return response;
}

export function encodeResponsesPayload(params: {
  id: string;
  model: string;
  text: string;
  usage: OcxUsage | undefined;
  stream: boolean;
  incomplete?: boolean;
  continuationUnavailable?: boolean;
  onCompletedPayload?: (payload: Record<string, unknown>) => void;
}): Response {
  const createdAt = Math.floor(Date.now() / 1000);
  const itemId = agyResponseMessageId(params.id);
  const usageJson = responsesUsage(params.usage);
  const status = params.incomplete ? "incomplete" : "completed";
  const messageItem = {
    id: itemId,
    type: "message",
    role: "assistant",
    status,
    content: [{ type: "output_text", text: params.text, annotations: [] }],
  };
  const completedPayload = {
    id: params.id,
    object: "response",
    created_at: createdAt,
    status,
    ...(params.incomplete ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
    model: params.model,
    output: [messageItem],
    ...(params.continuationUnavailable ? { metadata: { agy_continuation: "unavailable" } } : {}),
    usage: usageJson,
  };
  params.onCompletedPayload?.(completedPayload);

  if (!params.stream) {
    return new Response(JSON.stringify(completedPayload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  let sequenceNumber = 0;
  const sse = (event: string, data: Record<string, unknown>) =>
    `event: ${event}\ndata: ${JSON.stringify({ ...data, sequence_number: sequenceNumber++ })}\n\n`;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(sse("response.created", {
        type: "response.created",
        response: { ...completedPayload, status: "in_progress", incomplete_details: null, output: [] },
      })));
      controller.enqueue(encoder.encode(sse("response.output_item.added", {
        type: "response.output_item.added",
        output_index: 0,
        item: { ...messageItem, status: "in_progress", content: [] },
      })));
      controller.enqueue(encoder.encode(sse("response.content_part.added", {
        type: "response.content_part.added",
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      })));
      if (params.text.length > 0) {
        controller.enqueue(encoder.encode(sse("response.output_text.delta", {
          type: "response.output_text.delta",
          item_id: itemId,
          output_index: 0,
          content_index: 0,
          delta: params.text,
        })));
      }
      controller.enqueue(encoder.encode(sse("response.output_text.done", {
        type: "response.output_text.done",
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        text: params.text,
      })));
      controller.enqueue(encoder.encode(sse("response.content_part.done", {
        type: "response.content_part.done",
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        part: { type: "output_text", text: params.text, annotations: [] },
      })));
      controller.enqueue(encoder.encode(sse("response.output_item.done", {
        type: "response.output_item.done",
        output_index: 0,
        item: messageItem,
      })));
      controller.enqueue(encoder.encode(sse(`response.${status}`, {
        type: `response.${status}`,
        response: completedPayload,
      })));
      controller.close();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  });
}

export function mapDelegationFailure(
  result: AgyDelegationTaskResult,
  aborted: boolean,
  promptAdmitted: boolean,
): { status: number; retryable: boolean; response: Response; errorCode: string } {
  const code = result.diagnostics.code || "agy_delegation_failed";
  const message = result.diagnostics.message || result.summary || "Antigravity task delegation failed.";
  // Built-in tools can have external effects before the first notification reaches the host.
  const doNotRetry = promptAdmitted || result.diagnostics.doNotRetry === true || result.status === "partial"
    || result.diagnostics.retryable === false
    || result.diagnostics.cleanupUnconfirmed === true || result.completion.partialExecution
    || result.observed.toolCallsObserved > 0 || result.changedFiles.length > 0;

  if (aborted || result.status === "cancelled" || code === "agy_acp_cancelled" || code === "cancelled") {
    return {
      status: 499,
      retryable: false,
      errorCode: "client_cancelled",
      response: errorResponse(499, "cancelled", "client_cancelled", "Request cancelled by client."),
    };
  }
  if (
    result.status === "login_required"
    || result.status === "permission_refused"
    || code === "agy_auth_circuit_open"
    || code === "agy_acp_auth_required"
    || code === "agy_access_forbidden"
    || code === "permission_refused"
    || code === "agy_permission_refused"
  ) {
    const status = result.status === "permission_refused" || code === "agy_access_forbidden" || code.includes("permission") ? 403 : 401;
    return {
      status,
      retryable: false,
      errorCode: code,
      response: errorResponse(status, status === 403 ? "permission_error" : "authentication_error", code, message),
    };
  }
  if (
    result.status === "quota_exhausted"
    || code === "agy_cooldown_active"
    || code === "rate_limited"
    || code === "quota_exhausted"
    || code === "agy_acp_quota_exhausted"
  ) {
    return {
      status: 429,
      retryable: !doNotRetry,
      errorCode: code,
      response: errorResponse(429, "rate_limit_error", code, message, doNotRetry),
    };
  }
  if (code === "invalid_task_request") {
    return { status: 400, retryable: false, errorCode: code, response: errorResponse(400, "invalid_request_error", code, message) };
  }
  if (result.status === "busy") {
    const retryable = !doNotRetry;
    return { status: 503, retryable, errorCode: code, response: errorResponse(503, "server_error", code, message, !retryable) };
  }
  if (result.status === "partial") {
    const detail = [message, "Partial execution. Do not replay the task.", result.summary,
      result.changedFiles.length ? `Workspace changes: ${result.changedFiles.join(", ")}` : ""].filter(Boolean).join("\n");
    const denied = result.completion.permissionRefused;
    const status = denied ? 403 : 502;
    return { status, retryable: false, errorCode: code, response: errorResponse(status, denied ? "permission_error" : "upstream_error", code, detail) };
  }
  if (result.status === "timed_out" || code === "timeout" || code === "agy_acp_timeout") {
    return {
      status: 504,
      retryable: !doNotRetry,
      errorCode: code,
      response: errorResponse(504, "timeout_error", code, message, doNotRetry),
    };
  }
  return {
    status: 502,
    retryable: !doNotRetry,
    errorCode: code,
    response: errorResponse(502, "upstream_error", code, message, doNotRetry),
  };
}
