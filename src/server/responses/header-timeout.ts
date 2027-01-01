import { PROVIDER_HEADER_DEADLINE as HEADER_DEADLINE, type ProviderHeaderDeadline as HeaderDeadline } from "../../lib/provider-admission-wait";
import type { Server } from "bun";
import type { WsData } from "../ws-bridge";
import { sendTrackingRequestSlot } from "../../providers/request-pacing";
import { replayRefusalResponse } from "../../lib/upstream-retry";
import { wireElapsedMs } from "../../usage/attempt-wire";
import { markAttemptWire } from "./attempt-wire-marks";
import { EXECUTOR_PHYSICAL_SEND_RECEIPT, isPhysicalSendReceiptExecutor } from "../../lib/executor-physical-send-receipt";
import { safeHostLabel } from "./upstream-host";
import type { ProviderFetch } from "./provider-fetch";

export function disableResponsesRequestTimeout(req: Request, server: Pick<Server<WsData>, "timeout"> | undefined): boolean {
  if (!server) return false;
  try {
    server.timeout(req, 0);
    return true;
  } catch {
    return false;
  }
}

export async function fetchWithHeaderTimeout(
  url: string,
  init: Omit<RequestInit, "signal">,
  abortSignal: AbortSignal,
  timeoutMs: number,
  preferIdentityEncoding = false,
  executor: typeof globalThis.fetch = globalThis.fetch,
  // Retained for existing callers; credential-bearing transport no longer opts out.
  _manualRedirect = false,
): Promise<Response> {
  const pacing = executor as ProviderFetch;
  const slot = pacing.waitForPacing ? await pacing.waitForPacing(abortSignal) : undefined;
  const fetchExecutor = pacing.unpacedFetch ?? executor;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new AbortController();
    let ownDeadlineError: DOMException | undefined;
    const deadline: HeaderDeadline = {
      clientSignal: abortSignal,
      pause() { if (timer) clearTimeout(timer); timer = undefined; },
      resume() {
        this.pause();
        // A non-positive budget disables the header deadline: a local upstream (LM Studio, Ollama)
        // can stay silent for minutes during prompt prefill, so the request is bounded only by the
        // caller's own abort signal. See resolveConnectTimeoutMs in src/stall-timeout.ts.
        if (timeoutMs <= 0) return;
        timer = setTimeout(() => {
          if (!timeout.signal.aborted) {
            ownDeadlineError = new DOMException("Timeout elapsed", "TimeoutError");
            timeout.abort(ownDeadlineError);
          }
        }, timeoutMs);
      },
    };
    deadline.resume();
    const headers = new Headers(init.headers);
    // Compressed SSE can be held until the decompressor has a complete block. Streaming calls
    // default to identity for low-latency frame delivery, while an explicit caller choice wins.
    if (preferIdentityEncoding && !headers.has("accept-encoding")) {
      headers.set("accept-encoding", "identity");
    }
    // A receipt executor reports the moment the request leaves (an HTTP send or a WebSocket
    // frame). Until then our own deadline means nothing was sent, so it stays an ordinary timeout,
    // as in fetchWithAttemptDeadline. Any other executor may already have sent when it fires.
    const priorReceipt = (init as Record<symbol, (() => void) | undefined>)[EXECUTOR_PHYSICAL_SEND_RECEIPT];
    let dispatched = !isPhysicalSendReceiptExecutor(pacing.fetchWithPacingSlot ? executor : fetchExecutor);
    const dispatchInit = {
      ...init,
      headers,
      // Never replay provider credentials or request bodies to a redirect destination.
      // Preserve the 3xx for the owner's existing response/health policy.
      redirect: "manual" as const,
      signal: AbortSignal.any([abortSignal, timeout.signal]),
      [HEADER_DEADLINE]: deadline,
      timeout: 0,
      ...(dispatched ? {} : { [EXECUTOR_PHYSICAL_SEND_RECEIPT]: () => { priorReceipt?.(); dispatched = true; } }),
    };
    try {
      const response = pacing.fetchWithPacingSlot
        ? await pacing.fetchWithPacingSlot(slot, url, dispatchInit)
        : await sendTrackingRequestSlot(slot, () => fetchExecutor(url, dispatchInit));
      if (slot?.queuedMs !== undefined && response instanceof Response) {
        markAttemptWire(response, { pacingWaitMs: wireElapsedMs(0, slot.queuedMs) });
      }
      return response;
    } catch (error) {
      // Inspect the caller before outer cleanup can abort its controller. A dispatched POST
      // may already run upstream; our own header deadline must not authorize another send.
      if (abortSignal.aborted) throw abortSignal.reason;
      if (init.method?.toUpperCase() === "POST" && dispatched && ownDeadlineError && timeout.signal.aborted
        && dispatchInit.signal.reason === ownDeadlineError
        && (error === ownDeadlineError || (error instanceof Error && error.cause === ownDeadlineError))) {
        console.warn(`[upstream-retry] no response headers within ${timeoutMs}ms (${safeHostLabel(url)}); request not replaced`);
        return replayRefusalResponse({ code: "header_timeout", value: timeoutMs });
      }
      throw error;
    }
  } finally {
    if (timer) clearTimeout(timer);
    if (!slot?.bodyTracked) slot?.release();
  }
}
