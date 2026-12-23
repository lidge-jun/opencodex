import type { AdapterFetchContext, AdapterRequest } from "./base";
import { fetchWithPhysicalSendReceipt } from "../lib/executor-physical-send-receipt";
import type { AttemptRecoveryKind } from "../usage/log";
import { classifyKiroHttpError, safeKiroHttpErrorMessage } from "./kiro-errors";
import { classifyKiroRefusal } from "./kiro-refusal";
import { normalizeUpstreamHttpErrorResponse } from "./upstream-http-error";
import { readBoundedResponseBody } from "../lib/bounded-body";
import { resolveClientRetryAfter } from "../lib/retry-after";
import { parseRetryAfterMs } from "../combos";
import {
  SendBudgetExhaustedError, errorDestinationLabel,
  abortError,
  cancelResponseBodyBestEffort,
  carryReplayRefusal,
  carryReplayRefusalToClient,
  fetchWithAttemptDeadline,
  hasNoRetryDirective,
  hasExplicitClientReplayVeto,
  hasUpstreamReplayRefusal,
  isAutomaticReplayBlocked,
  isConnectionResetError,
  isReplayRefusalProjection,
  observedReplayRefusalCode,
  projectReplayRefusal,
  replayRefusalBodyCode,
  retryBackoffDelayMs,
  sleepWithAbort,
} from "../lib/upstream-retry";
import { releaseProviderRequestSlot, sendTrackingRequestSlot, type ProviderRequestSlot } from "../providers/request-pacing";

const RESET_ATTEMPTS = 3;
const RESET_RETRY_BASE_MS = 150;
const RESET_RETRY_MAX_MS = 1_000;
const THROTTLE_ATTEMPTS = 3;
/**
 * A pooled request still retries its own account once when the throttle is a short burst (#9307).
 * Handing off on the first 429 moved the pool's active account for good on a refusal one quick
 * retry would have absorbed; a longer stated delay is a real limit, and the sibling serves now.
 */
const POOLED_SAME_ACCOUNT_RETRY_MAX_MS = 5_000;
// A throttle round can try both the runtime and legacy endpoint.
export const KIRO_FETCH_SEND_LIMIT = THROTTLE_ATTEMPTS * 2 * RESET_ATTEMPTS;
const CANONICAL_RUNTIME_HOST = /^runtime\.([a-z]{2}(?:-[a-z]+)+-\d)\.kiro\.dev$/i;
const ENDPOINT_ERROR_MARKERS = [
  "unknownoperation",
  "unknown operation",
  "invalidsignature",
  "invalid signature",
  "endpoint not found",
  "unsupported endpoint",
];
const CONNECT_ERROR_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH"]);
type KiroFetchContext = AdapterFetchContext & { allowGatewayRotation?: boolean };

interface KiroThrottleProbe {
  token: symbol;
  promise: Promise<void>;
  release: () => void;
}

let kiroThrottleCooldownUntil = 0;
let kiroThrottleProbe: KiroThrottleProbe | undefined;

function newKiroThrottleProbe(): KiroThrottleProbe {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  const probe = { token: Symbol("kiro-throttle-probe"), promise, release };
  kiroThrottleProbe = probe;
  return probe;
}

function releaseKiroThrottleProbe(token: symbol | undefined): void {
  if (!token || kiroThrottleProbe?.token !== token) return;
  const probe = kiroThrottleProbe;
  kiroThrottleProbe = undefined;
  probe.release();
}

async function waitWithAbort(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return promise;
  if (signal.aborted) throw abortError(signal);
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function waitForKiroCooldown(signal?: AbortSignal): Promise<void> {
  // Re-check after every sleep because another throttled request can extend the shared deadline.
  while (true) {
    const remaining = kiroThrottleCooldownUntil - Date.now();
    if (remaining <= 0) return;
    await sleepWithAbort(remaining, signal);
  }
}

async function enterKiroThrottleGate(signal?: AbortSignal): Promise<symbol | undefined> {
  while (true) {
    const active = kiroThrottleProbe;
    if (active) {
      await waitWithAbort(active.promise, signal);
      continue;
    }
    if (kiroThrottleCooldownUntil <= Date.now()) return undefined;
    const owned = newKiroThrottleProbe();
    try {
      await waitForKiroCooldown(signal);
      return owned.token;
    } catch (error) {
      releaseKiroThrottleProbe(owned.token);
      throw error;
    }
  }
}

function claimKiroThrottleProbe(
  delayMs: number,
  currentToken?: symbol,
): { token?: symbol; wait?: Promise<void> } {
  kiroThrottleCooldownUntil = Math.max(kiroThrottleCooldownUntil, Date.now() + Math.max(0, delayMs));
  if (currentToken && kiroThrottleProbe?.token === currentToken) return { token: currentToken };
  if (!kiroThrottleProbe) return { token: newKiroThrottleProbe().token };
  return { wait: kiroThrottleProbe.promise };
}

/** Stream-level throttles arrive after HTTP 200, so record their cooldown for the next client retry. */
export function noteKiroTransientThrottle(delayMs = 2_000): void {
  kiroThrottleCooldownUntil = Math.max(kiroThrottleCooldownUntil, Date.now() + Math.max(0, delayMs));
}

export function resetKiroThrottleStateForTests(): void {
  const active = kiroThrottleProbe;
  kiroThrottleProbe = undefined;
  kiroThrottleCooldownUntil = 0;
  active?.release();
}

function errorChain(error: unknown): Error[] {
  const chain: Error[] = [];
  let current = error;
  const seen = new Set<unknown>();
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    current = (current as Error & { cause?: unknown }).cause;
  }
  return chain;
}

function endpointConnectFailure(error: unknown): boolean {
  return errorChain(error).some(item => {
    if (item.name === "AbortError" || item.name === "TimeoutError") return false;
    const code = (item as Error & { code?: unknown }).code;
    if (typeof code === "string" && CONNECT_ERROR_CODES.has(code)) return true;
    const message = item.message.toLowerCase();
    return message.includes("dns")
      || message.includes("name resolution")
      || message.includes("failed to lookup address")
      || message.includes("connection refused")
      || message.includes("failed to connect")
      || message.includes("connect error");
  });
}

function legacyUrl(requestUrl: string): string | undefined {
  let url: URL;
  try { url = new URL(requestUrl); } catch { return undefined; }
  const match = CANONICAL_RUNTIME_HOST.exec(url.hostname);
  if (!match || url.pathname !== "/" || url.search || url.hash) return undefined;
  url.hostname = `q.${match[1]}.amazonaws.com`;
  return url.toString();
}

async function fetchWithResetRecovery(
  request: AdapterRequest,
  url: string,
  ctx: AdapterFetchContext,
  timeoutMs: number,
  notePhysicalSend: (reset: boolean) => void,
): Promise<Response> {
  let lastError: unknown;
  let destination = url;
  let destinationRebased = false;
  for (let attempt = 0; attempt < RESET_ATTEMPTS; attempt++) {
    if (ctx.abortSignal?.aborted) throw abortError(ctx.abortSignal);
    const executor = (ctx.executor ?? globalThis.fetch) as typeof globalThis.fetch & {
      waitForPacing?: (signal?: AbortSignal) => Promise<ProviderRequestSlot | void>;
      unpacedFetch?: typeof globalThis.fetch;
    };
    const slot = (await executor.waitForPacing?.(ctx.abortSignal)) || undefined;
    try {
      if (ctx.abortSignal?.aborted) throw abortError(ctx.abortSignal);
      // Every physical send is admitted, not just the adapter entry. Kiro nests a throttle loop
      // over this ladder and can run the ladder twice per throttle round, so counting one entry
      // as one send hid up to eighteen upstream requests from the per-request cap (#4546).
      const decision = ctx.sendBudget?.reserveDispatch({
        sendClass: "transient", targetKey: destination, rebasedTarget: destinationRebased,
      });
      destinationRebased = false;
      if (decision && !decision.allowed) {
        throw new SendBudgetExhaustedError(errorDestinationLabel(destination));
      }
      // Reported after admission and before dispatch, so a refused send is never counted and an
      // admitted one is counted exactly once whichever way the fetch below settles.
      const permit = decision?.allowed ? decision.permit : undefined;
      const requestUrl = request.url;
      let dispatched = false;
      try {
        const headers = new Headers(request.headers);
        const recovered = attempt > 0;
        if (recovered) headers.set("connection", "close");
        const response = await sendTrackingRequestSlot(slot, () => fetchWithAttemptDeadline(destination, {
          method: request.method,
          headers,
          body: request.body,
          ...(recovered ? { keepalive: false } : {}),
        }, timeoutMs, ctx.abortSignal, ctx.stream, (async (input, init) => {
          try {
            const run = () => fetchWithPhysicalSendReceipt(executor.unpacedFetch ?? executor, input, init, () => {
              if (permit && !permit.use()) throw new SendBudgetExhaustedError(errorDestinationLabel(destination));
              dispatched = true;
              notePhysicalSend(attempt > 0);
            });
            return await (permit?.execute ? permit.execute(run) : run());
          } catch (error) {
            if (ctx.abortSignal?.aborted) throw abortError(ctx.abortSignal);
            const signal = init?.signal;
            if (signal?.aborted && signal.reason instanceof Error && signal.reason.name === "TimeoutError") {
              throw signal.reason;
            }
            throw error;
          }
        }) as typeof globalThis.fetch, { wasDispatched: () => dispatched }));
        await hasUpstreamReplayRefusal(response, ctx.abortSignal, { requireCompleteBody: true });
        if (ctx.abortSignal?.aborted) throw abortError(ctx.abortSignal);
        return response;
      } catch (error) {
        if (ctx.abortSignal?.aborted || !isConnectionResetError(error) || attempt === RESET_ATTEMPTS - 1) throw error;
        lastError = error;
        if (request.url !== requestUrl) {
          destination = request.url;
          // The rebuild retargeted this request; that move is authorized work, not a
          // failover transition, so the endpoint fallback still owns the budget's one hop.
          destinationRebased = true;
        }
        await sleepWithAbort(retryBackoffDelayMs(attempt, {
          baseDelayMs: RESET_RETRY_BASE_MS,
          maxDelayMs: RESET_RETRY_MAX_MS,
        }), ctx.abortSignal);
      } finally { permit?.release(); }
    } finally {
      releaseProviderRequestSlot(slot);
    }
  }
  throw lastError ?? new Error("Kiro fetch failed");
}

async function inspectEndpointHttpFailure(
  response: Response,
  signal?: AbortSignal,
): Promise<{ response: Response; fallback: boolean }> {
  if (response.status === 404 || response.status === 405) return { response, fallback: true };
  if (response.status !== 400 && response.status !== 403) return { response, fallback: false };

  const body = await readBoundedResponseBody(response, { signal });
  const headers = new Headers(response.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  const rebuilt = new Response(body.displaySafe ? body.text : "", {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
  const text = body.displaySafe ? body.text.toLowerCase() : "";
  return { response: rebuilt, fallback: ENDPOINT_ERROR_MARKERS.some(marker => text.includes(marker)) };
}

export async function normalizeFinalKiroHttpError(res: Response, signal?: AbortSignal): Promise<Response> {
  if (isReplayRefusalProjection(res)) return res;
  let refusalCode = observedReplayRefusalCode(res);
  if (refusalCode !== undefined) {
    cancelResponseBodyBestEffort(res);
    return carryReplayRefusal(res, projectReplayRefusal(refusalCode, hasExplicitClientReplayVeto(res)));
  }
  const normalized = await normalizeUpstreamHttpErrorResponse(res, {
    signal,
    formatMessage: payloadText => {
      // The wire directive settled replay at headers. The bounded display read can still
      // recover the exact public code from the final response.
      if (hasNoRetryDirective(res)) refusalCode = replayRefusalBodyCode(payloadText);
      return safeKiroHttpErrorMessage(res.status, res.headers, payloadText);
    },
  });
  if (refusalCode !== undefined) {
    cancelResponseBodyBestEffort(normalized);
    return carryReplayRefusal(res, projectReplayRefusal(refusalCode, hasExplicitClientReplayVeto(res)));
  }
  return carryReplayRefusalToClient(res, normalized);
}

async function inspectKiroThrottle(
  response: Response,
  signal?: AbortSignal,
): Promise<{ response: Response; transient: boolean; delayMs: number } | undefined> {
  if (response.status !== 429 || isAutomaticReplayBlocked(response)) return undefined;
  const body = await readBoundedResponseBody(response, { signal });
  const headers = new Headers(response.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  const payloadText = body.displaySafe ? body.text : "";
  const rebuilt = new Response(payloadText, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
  const failure = classifyKiroHttpError(response.status, headers, payloadText);
  const retryAfter = resolveClientRetryAfter({
    status: response.status,
    message: failure.message,
    upstreamRetryAfter: headers.get("retry-after"),
  });
  const delayMs = retryAfter === "0" ? 0 : parseRetryAfterMs(retryAfter) ?? 2_000;
  return {
    response: rebuilt,
    // A spent monthly or overage allowance can arrive as a 429 the generic classifier calls a rate
    // limit; replaying it on the same account cannot succeed.
    transient: failure.retryable && failure.code === "rate_limit_exceeded"
      && classifyKiroRefusal(response.status, payloadText).kind === "rate",
    delayMs,
  };
}

async function fetchKiroAttempt(
  request: AdapterRequest,
  ctx: KiroFetchContext,
  timeoutMs: number,
  notePhysicalSend: (reset: boolean) => void,
): Promise<Response> {
  const plannedUrl = request.url;
  let response: Response;
  try {
    response = await fetchWithResetRecovery(request, plannedUrl, ctx, timeoutMs, notePhysicalSend);
  } catch (error) {
    // The legacy host must mirror the CURRENT destination: a reset rebuild retargets the
    // request, and falling back to the original region would send its new credentials there.
    const currentLegacy = legacyUrl(request.url);
    if (!currentLegacy || !endpointConnectFailure(error)) throw error;
    return fetchWithResetRecovery(request, currentLegacy, ctx, timeoutMs, notePhysicalSend);
  }

  if (isAutomaticReplayBlocked(response)) return response;
  if (!response.ok && (response.status === 502 || response.status === 503 || response.status === 504)) {
    const baseUrl = response.url || request.url || plannedUrl;
    const alternate = ctx.allowGatewayRotation === false ? undefined : legacyUrl(baseUrl);
    if (alternate) {
      cancelResponseBodyBestEffort(response);
      return fetchWithResetRecovery(request, alternate, ctx, timeoutMs, notePhysicalSend);
    }
  }
  const currentLegacy = legacyUrl(request.url);
  if (currentLegacy && !response.ok) {
    const inspected = await inspectEndpointHttpFailure(response, ctx.abortSignal);
    response = inspected.response;
    if (inspected.fallback) {
      cancelResponseBodyBestEffort(response);
      response = await fetchWithResetRecovery(request, currentLegacy, ctx, timeoutMs, notePhysicalSend);
    }
  }
  return response;
}

/**
 * Kiro owns replay-safe reset recovery, one endpoint fallback, and bounded process-wide transient
 * throttle recovery. The shared probe starts only after a 429, so healthy parallel traffic remains
 * parallel while a throttled account cannot burn every caller's independent retry budget (#532).
 */
export async function fetchKiroWithRetry(request: AdapterRequest, ctx: KiroFetchContext = {}): Promise<Response> {
  const timeoutMs = ctx.timeoutMs ?? 200_000;
  let probeToken: symbol | undefined;
  // One ordinal sequence for the whole call, across the throttle loop, the endpoint fallback
  // and the reset ladder nested inside it. The caller records ordinal 1 itself, so this is what
  // turns "one adapter call" back into the physical count the request actually made.
  let physicalSends = 0;
  let throttleRound = 0;
  const notePhysicalSend = (reset: boolean): void => {
    physicalSends += 1;
    const recovery: AttemptRecoveryKind | undefined = reset
      ? "connection-reset"
      : throttleRound > 0 ? "rate-limit-429" : undefined;
    ctx.onPhysicalSend?.({ ordinal: physicalSends, ...(recovery ? { recovery } : {}) });
  };
  try {
    for (let attempt = 0; attempt < THROTTLE_ATTEMPTS; attempt++) {
      throttleRound = attempt;
      if (!probeToken) probeToken = await enterKiroThrottleGate(ctx.abortSignal);
      else await waitForKiroCooldown(ctx.abortSignal);

      const response = await fetchKiroAttempt(request, ctx, timeoutMs, notePhysicalSend);
      const throttle = await inspectKiroThrottle(response, ctx.abortSignal);
      if (throttle && ctx.kiroPreferAccountFailover) {
        releaseKiroThrottleProbe(probeToken);
        probeToken = undefined;
        // Waited out here, not through the process-wide gate: siblings serving other accounts
        // must not queue behind one account's burst.
        if (throttle.transient && attempt === 0 && throttle.delayMs <= POOLED_SAME_ACCOUNT_RETRY_MAX_MS) {
          cancelResponseBodyBestEffort(throttle.response);
          await sleepWithAbort(throttle.delayMs, ctx.abortSignal);
          continue;
        }
        return throttle.response;
      }
      if (!throttle || !throttle.transient) {
        releaseKiroThrottleProbe(probeToken);
        const finalResponse = throttle?.response ?? response;
        return ctx.returnRawErrors
          ? finalResponse
          : normalizeFinalKiroHttpError(finalResponse, ctx.abortSignal);
      }

      const claim = claimKiroThrottleProbe(throttle.delayMs, probeToken);
      if (!claim.token) {
        cancelResponseBodyBestEffort(throttle.response);
        await waitWithAbort(claim.wait!, ctx.abortSignal);
        probeToken = undefined;
        continue;
      }
      probeToken = claim.token;
      if (attempt === THROTTLE_ATTEMPTS - 1) {
        releaseKiroThrottleProbe(probeToken);
        return ctx.returnRawErrors
          ? throttle.response
          : normalizeFinalKiroHttpError(throttle.response, ctx.abortSignal);
      }
      cancelResponseBodyBestEffort(throttle.response);
    }
    throw new Error("Kiro throttle retry loop exhausted without a response");
  } catch (error) {
    releaseKiroThrottleProbe(probeToken);
    if (ctx.abortSignal?.aborted) throw abortError(ctx.abortSignal);
    if (error instanceof Error && error.name === "TimeoutError") {
      return new Response("Kiro upstream gateway timeout", { status: 504 });
    }
    throw error;
  }
}
