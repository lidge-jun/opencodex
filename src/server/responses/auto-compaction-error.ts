import { markProxyError } from "../../lib/client-error-body";
import { carryReplayRefusal, isReplayRefusalResponse, markResponseNonReplayable, trackDeferredReplayRefusal } from "../../lib/upstream-retry";
import { readBoundedResponseBytes } from "../../lib/bounded-body";
import { createTranslatorBudget } from "../../lib/translator-budget";
import { payloadRewriteAsBlockRewrite, relaySseWithBlockRewrite } from "../sse-payload-rewrite";
import { isEagerRelaySseResponse, isNativePassthroughSseResponse, markEagerRelaySseResponse, markNativePassthroughSseResponse } from "../relay";
import { AUTO_COMPACTION_GPT6_LUNA_MODEL, AUTO_COMPACTION_MANUAL_REQUIRED_CODE, type AutoCompactionAbortInfo } from "./gpt-compaction-routing";

export function wrapAutoCompactionGpt6LunaErrorResponse(
  override: { autoGptFallback?: boolean; autoCompactionAbort?: AutoCompactionAbortInfo } | null | undefined,
  response: Response,
): Response {
  if (!override?.autoGptFallback || override.autoCompactionAbort || response.status === 499 || isReplayRefusalResponse(response)) {
    return response;
  }
  if (response.ok) {
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (!contentType.includes("text/event-stream")) {
      if (!contentType.includes("json") || !response.body) return response;
      const message = `Automatic compaction via ${AUTO_COMPACTION_GPT6_LUNA_MODEL} failed and will not fall back to another model or Antigravity. Run /compact manually to compact this conversation.`;
      const abort = new AbortController();
      let wrapped: Response | undefined;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const budget = createTranslatorBudget();
          try {
            let result;
            try {
              result = await readBoundedResponseBytes(response, {
                maxBytes: budget.availableTurnBytes(),
                signal: abort.signal,
              });
            } catch {
              // A transport failure before any JSON bytes are delivered needs the same manual recovery as an oversized body.
            }
            if (abort.signal.aborted) return;
            if (!result || result.oversized) {
              if (wrapped) {
                markProxyError(wrapped);
                markResponseNonReplayable(wrapped);
              }
              controller.enqueue(new TextEncoder().encode(JSON.stringify({
                status: "failed",
                error: { type: "service_unavailable_error", code: AUTO_COMPACTION_MANUAL_REQUIRED_CODE, message },
              })));
              controller.close();
              return;
            }
            const original = result.bytes;
            budget.chargeRetained(original.byteLength, { kind: "retained_collectors" });
            let output = original;
            try {
              const payload = JSON.parse(new TextDecoder().decode(original));
              if (payload && typeof payload === "object") {
                const failure = {
                  type: "service_unavailable_error",
                  code: AUTO_COMPACTION_MANUAL_REQUIRED_CODE,
                  message,
                };
                let failed = payload.status === "failed" || payload.status === "incomplete"
                  || (payload.error !== undefined && payload.error !== null);
                if (failed) {
                  payload.error = failure;
                  payload.last_error = failure;
                }
                if (payload.response && typeof payload.response === "object") {
                  const nested = payload.response;
                  if (nested.status === "failed" || nested.status === "incomplete"
                    || (nested.error !== undefined && nested.error !== null)) {
                    failed = true;
                    nested.error = failure;
                    nested.last_error = failure;
                  }
                }
                if (failed) {
                  output = new TextEncoder().encode(JSON.stringify(payload));
                  if (wrapped) {
                    markProxyError(wrapped);
                    markResponseNonReplayable(wrapped);
                  }
                }
              }
            } catch {
              // Successful or non-JSON bodies retain their original bytes.
            }
            controller.enqueue(output);
            controller.close();
          } catch (error) {
            controller.error(error);
          } finally {
            budget.dispose();
          }
        },
        cancel(reason) {
          abort.abort(reason);
          if (!response.bodyUsed) return response.body?.cancel(reason);
        },
      });
      const headers = new Headers(response.headers);
      headers.delete("content-length");
      wrapped = new Response(body, { status: response.status, statusText: response.statusText, headers });
      return carryReplayRefusal(response, trackDeferredReplayRefusal(wrapped));
    }
    if (!response.body) return response;
    const message = `Automatic compaction via ${AUTO_COMPACTION_GPT6_LUNA_MODEL} failed and will not fall back to another model or Antigravity. Run /compact manually to compact this conversation.`;
    let wrapped: Response | undefined;
    const rewrite = payloadRewriteAsBlockRewrite(data => {
      let payload;
      try {
        payload = JSON.parse(data);
      } catch {
        return data;
      }
      if (payload?.type === "error") {
        payload.code = AUTO_COMPACTION_MANUAL_REQUIRED_CODE;
        payload.message = message;
        if (payload.error && typeof payload.error === "object") {
          payload.error = { ...payload.error, code: payload.code, message };
        }
      } else if ((payload?.type === "response.failed" || payload?.type === "response.incomplete")
        && payload.response && typeof payload.response === "object") {
        payload.response.error = { ...payload.response.error, type: "service_unavailable_error", code: AUTO_COMPACTION_MANUAL_REQUIRED_CODE, message };
      } else return data;
      if (wrapped) {
        markProxyError(wrapped);
        markResponseNonReplayable(wrapped);
      }
      return JSON.stringify(payload);
    });
    const budget = createTranslatorBudget();
    rewrite.dispose = () => budget.dispose();
    rewrite.onReadError = () => {
      if (wrapped) {
        markProxyError(wrapped);
        markResponseNonReplayable(wrapped);
      }
      return `event: error\ndata: ${JSON.stringify({ type: "error", code: AUTO_COMPACTION_MANUAL_REQUIRED_CODE, message })}\n\n`;
    };
    const body = relaySseWithBlockRewrite(response.body, rewrite, budget);
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    wrapped = new Response(body, { status: response.status, statusText: response.statusText, headers });
    if (isNativePassthroughSseResponse(response)) markNativePassthroughSseResponse(wrapped);
    if (isEagerRelaySseResponse(response)) markEagerRelaySseResponse(wrapped);
    return carryReplayRefusal(response, trackDeferredReplayRefusal(wrapped));
  }
  try {
    void response.body?.cancel().catch(() => undefined);
  } catch { /* ignore */ }
  const status = response.status >= 400 && response.status < 600 ? response.status : 502;
  const errorType = status === 429 ? "rate_limit_error" : "service_unavailable_error";
  const retryAfter = response.headers.get("retry-after");
  const message = `Automatic compaction via ${AUTO_COMPACTION_GPT6_LUNA_MODEL} failed (HTTP ${status}) and will not fall back to another model or Antigravity. Run /compact manually to compact this conversation.`;
  const wrapped = new Response(JSON.stringify({
    error: {
      type: errorType,
      code: AUTO_COMPACTION_MANUAL_REQUIRED_CODE,
      message,
    },
  }), {
    status,
    headers: { "content-type": "application/json", ...(retryAfter !== null && { "retry-after": retryAfter }) },
  });
  markProxyError(wrapped);
  markResponseNonReplayable(wrapped);
  return carryReplayRefusal(response, wrapped);
}
