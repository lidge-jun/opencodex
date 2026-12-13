/**
 * Decide whether a plaintext Codex v2 body is actually an SSE stream.
 *
 * `passthrough-delivery.ts` still owns delivery. This file owns the bounded
 * prefix read and the buffered error presentation used when that prefix is
 * not an event stream.
 */
import { idleDeadline } from "../../lib/abort";
import { httpStatusFromTerminalError } from "../request-log";
import type { BufferedResponsesSseFailure } from "./buffered-sse-json";

const PLAINTEXT_V2_SSE_PREFIX_LIMIT = 4096;

/** Replay retained SSE in small views so the rewrite decoder never receives one 32 MiB chunk. */
export function replayBufferedSse(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(bytes.byteLength, offset + 64 * 1024);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  });
}

const BUFFERED_CONTEXT_ERROR_CODES = new Set([
  "context_length_exceeded", "context_window_exceeded", "input_too_long",
]);
const BUFFERED_QUOTA_ERROR_CODES = new Set([
  "usage_limit_exceeded", "usage_limit_reached", "rate_limit_exceeded", "insufficient_quota",
]);
const BUFFERED_OVERLOAD_ERROR_CODES = new Set(["server_is_overloaded"]);

export function bufferedErrorDefaults(status: number): { type: string; code: string } {
  switch (status) {
    case 400: return { type: "invalid_request_error", code: "invalid_request_error" };
    case 401: return { type: "authentication_error", code: "invalid_api_key" };
    case 403: return { type: "permission_error", code: "permission_denied" };
    case 429: return { type: "rate_limit_error", code: "rate_limit_exceeded" };
    case 499: return { type: "client_closed_request", code: "client_closed_request" };
    case 503: return { type: "server_error", code: "server_is_overloaded" };
    default: return { type: "upstream_error", code: "upstream_server_error" };
  }
}

/** Preserve only explicit, recognized bare-error classes; diagnostic wording never sets status. */
export function bufferedBareErrorPresentation(
  failure: BufferedResponsesSseFailure,
  message: string,
): { status: number; error: { type: string; code: string; message: string } } {
  if (failure.upstreamRefusalCode !== undefined) {
    return {
      status: 400,
      error: { type: "invalid_request_error", code: failure.upstreamRefusalCode, message },
    };
  }
  const explicitCode = failure.upstreamErrorCode;
  const status = explicitCode !== undefined
    ? BUFFERED_CONTEXT_ERROR_CODES.has(explicitCode) ? 400
      : BUFFERED_QUOTA_ERROR_CODES.has(explicitCode) ? 429
        : BUFFERED_OVERLOAD_ERROR_CODES.has(explicitCode) ? 503
        : httpStatusFromTerminalError({ code: explicitCode })
    : httpStatusFromTerminalError({ type: failure.upstreamErrorType });
  const defaults = bufferedErrorDefaults(status);
  if (status === 502) return { status, error: { ...defaults, message } };
  const explicitType = failure.upstreamErrorType;
  const typeMatchesStatus = explicitType !== undefined
    && (httpStatusFromTerminalError({ type: explicitType }) === status
      || (explicitType === "server_error" && status === 503));
  return {
    status,
    error: {
      type: typeMatchesStatus ? explicitType! : defaults.type,
      code: explicitCode ?? defaults.code,
      message,
    },
  };
}

/** Prefix-probe budget: bounds one silent gap and the whole probe alike. */
interface PlaintextV2SseProbeOptions {
  timeoutMs: number;
  signal?: AbortSignal;
}

export function classifyPlaintextV2SsePrefix(prefix: string): "sse" | "unknown" | "more" {
  const lastLineEnd = prefix.lastIndexOf("\n");
  if (lastLineEnd < 0) return "more";
  for (const rawLine of prefix.slice(0, lastLineEnd + 1).split("\n")) {
    const line = rawLine.replace(/\r$/, "").trim();
    if (!line || line.startsWith(":")) continue;
    if (/^(id|retry):/.test(line)) continue;
    if (line.startsWith("event:")) {
      return /^event:\s*(?:response\.[\w.-]+|error)$/.test(line) ? "sse" : "unknown";
    }
    if (line.startsWith("data:")) {
      try {
        const value = JSON.parse(line.slice(5).trim()) as { type?: unknown };
        return typeof value.type === "string" && /^(?:response\.[\w.-]+|error)$/.test(value.type)
          ? "sse" : "unknown";
      } catch {
        return "unknown";
      }
    }
    return "unknown";
  }
  return "more";
}

/**
 * Confirm an unlabeled successful body is Responses SSE before alias restoration.
 *
 * The probe waits at most `timeoutMs` for a first recognized event, then hands the body to the
 * client with no deadline of its own: a stall in the prefix is a probe failure, and a stall after
 * it belongs to the delivered stream.
 */
export async function classifyPlaintextV2SseResponse(
  response: Response,
  probe: PlaintextV2SseProbeOptions,
): Promise<Response> {
  if (!response.body) return response;
  const reader = response.body.getReader();
  // A non-conforming stream can throw synchronously from cancel(); neither that nor a
  // rejected cancel may escape past the probe's own deadline.
  const cancelReader = (reason?: unknown): void => {
    try {
      void reader.cancel(reason).catch(() => undefined);
    } catch {
      // Some stream implementations throw synchronously from cancel().
    }
  };
  const unrecognized = (): Response => new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  const { timeoutMs, signal } = probe;
  const stalled = new DOMException("Plaintext V2 SSE prefix probe stalled", "TimeoutError");
  let rejectProbe: ((reason: unknown) => void) | undefined;
  const failed = new Promise<never>((_resolve, reject) => { rejectProbe = reject; });
  // The race below always observes this rejection; this covers a deadline that fires after the
  // race already settled with a chunk, which would otherwise be an unhandled rejection.
  void failed.catch(() => undefined);
  const inactivity = idleDeadline(timeoutMs, () => rejectProbe?.(stalled));
  // A drip-fed body can restart the inactivity window forever, so the probe also carries one
  // total budget that starts when the probe begins.
  const totalTimer = timeoutMs > 0 ? setTimeout(() => rejectProbe?.(stalled), timeoutMs) : undefined;
  const onAbort = (): void => rejectProbe?.(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  const decoder = new TextDecoder();
  const buffered: Uint8Array[] = [];
  let prefix = "";
  let inspectedBytes = 0;
  try {
    while (inspectedBytes < PLAINTEXT_V2_SSE_PREFIX_LIMIT) {
      if (signal?.aborted) throw signal.reason;
      // Armed for every read, so a chunk that arrives restarts the window at the next iteration.
      inactivity.reset();
      const read = reader.read();
      // Observe a late read rejection when the deadline or the client wins the race.
      void read.catch(() => undefined);
      const next = await Promise.race([read, failed]);
      if (signal?.aborted) throw signal.reason;
      if (next.done) break;
      buffered.push(next.value);
      const inspected = next.value.subarray(0, PLAINTEXT_V2_SSE_PREFIX_LIMIT - inspectedBytes);
      inspectedBytes += inspected.byteLength;
      prefix += decoder.decode(inspected, { stream: true });
      const kind = classifyPlaintextV2SsePrefix(prefix);
      if (kind === "sse") {
        let bufferedIndex = 0;
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (bufferedIndex < buffered.length) {
              controller.enqueue(buffered[bufferedIndex++]!);
              return;
            }
            try {
              const result = await reader.read();
              if (result.done) controller.close();
              else controller.enqueue(result.value);
            } catch (error) {
              controller.error(error);
            }
          },
          cancel(reason) { return reader.cancel(reason); },
        });
        const headers = new Headers(response.headers);
        headers.set("content-type", "text/event-stream");
        return new Response(body, { status: response.status, statusText: response.statusText, headers });
      }
      if (kind === "unknown") break;
    }
  } catch (error) {
    // Timeout, client abort, or a failed read fails closed through the unrecognized-body exit,
    // which the caller already answers as the unsupported-content-type 502.
    cancelReader(error);
    return unrecognized();
  } finally {
    inactivity.cancel();
    if (totalTimer !== undefined) clearTimeout(totalTimer);
    signal?.removeEventListener("abort", onAbort);
  }
  cancelReader();
  return unrecognized();
}
