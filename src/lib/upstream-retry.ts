/**
 * Retry guard for upstream fetches that die on stale pooled keep-alive sockets.
 *
 * chatgpt.com (Cloudflare) closes idle keep-alive connections server-side; Bun's fetch pool
 * reuses the half-closed socket and a request can fail before response headers arrive.
 * A pre-header rejection does not prove that the origin did not process the request.
 * Mechanically reusable bytes do not make a model POST idempotent: an ambiguous reset
 * becomes a terminal, non-replayable response unless the operation is explicitly safe.
 *
 * Deliberately narrow: timeouts, aborts, ECONNREFUSED/DNS/TLS failures, and HTTP error
 * statuses (returned as Response, never thrown) are NOT retried. A reset after the response
 * head is out of scope here, because the response has already resolved by then; the Responses
 * transport asks the same question at that stage through the shared resend gate.
 *
 * MUST stay a leaf module: imports nothing from server.ts or adapters (kiro-retry imports
 * the shared abort helpers from here).
 */
import type { AdapterEvent } from "../types";
import { clearableDeadline, withPausedResponseHeaderDeadline } from "./abort";
import { isDefiniteContextOverflow } from "./context-overflow-verdict";
import { errorDestinationLabel, errorDestinationText, type ErrorDestinationLabel } from "./error-destination";
import type { FailureDetail } from "./failure-detail";
import { recognizedUpstreamError } from "./recognized-upstream-error";
export { errorDestinationLabel, providerErrorDestinationLabel, errorDestinationText } from "./error-destination";
import { redactSecretString } from "./redact";
import { sseFieldValue } from "./sse-fields";
import { sealTurnReplay, turnReplayRefusal } from "./turn-replay-gate";

/**
 * Responses the origin may already be executing. RFC 9110 §9.2.2 forbids an intermediary
 * from automatically repeating a non-idempotent request; when a post-send transport (the
 * Codex WebSocket relay) settles a gateway status because the origin never acknowledged the
 * turn, the request body must not be sent again by this process — not by the transient-5xx
 * layer below, not by a pool account rotation, not by a combo hop. The status is returned
 * to the caller so the user agent can apply its own retry policy, exactly as it does on the
 * direct path. The WeakSet is the in-process marker; the structured error codes are the
 * marker that survives body re-wrapping (combo failure consumption re-parses the JSON).
 */
const nonReplayableResponses = new WeakSet<Response>();

// Some HTTP 200 responses reveal a terminal failure only as the body is read.
// Share that verdict with delivery wrappers without retaining the source body.
const deferredRefusals = new WeakMap<Response, { refused: boolean }>();

export function trackDeferredReplayRefusal(response: Response): Response {
  if (!deferredRefusals.has(response)) deferredRefusals.set(response, { refused: isNonReplayableResponse(response) });
  return response;
}

export function carryDeferredReplayRefusal(source: Response, wrapped: Response): Response {
  const verdict = deferredRefusals.get(source);
  if (verdict) deferredRefusals.set(wrapped, verdict);
  return wrapped;
}

/** Settling one response as non-replayable also seals its turn (src/lib/turn-replay-gate.ts). */
export function markResponseNonReplayable(response: Response): void {
  nonReplayableResponses.add(response);
  const verdict = deferredRefusals.get(response);
  if (verdict) verdict.refused = true;
  sealTurnReplay("non-replayable");
}

/**
 * A local refusal answered before any upstream dispatch: the response must not be resent, but
 * nothing reached an upstream, so the turn itself is not sealed (a helper request refused here,
 * such as a JEV decision call outside the caller's scope, leaves the turn free to dispatch).
 */
export function markLocalRefusalNonReplayable(response: Response): void {
  nonReplayableResponses.add(response);
  const verdict = deferredRefusals.get(response);
  if (verdict) verdict.refused = true;
}

/**
 * A send whose outcome is unknown: no automatic resend may treat it as retryable, but an
 * operator-granted replacement may still be its one replacement, so the turn is sealed only
 * when that grant refuses (request-resend-gate.ts) or when the failure is consumed as final.
 */
export function markAmbiguousSendNonReplayable(response: Response): void {
  nonReplayableResponses.add(response);
}

/**
 * A server-instructed wait longer than the retry budget: same-target 429 replay loops stop and
 * return the original response, while key rotation and ordinary error delivery are unaffected.
 */
const sameTargetRetryHolds = new WeakSet<Response>();

export function markSameTargetRetryHold(response: Response): void {
  sameTargetRetryHolds.add(response);
}

export function isSameTargetRetryHold(response: Response): boolean {
  return sameTargetRetryHolds.has(response);
}

export function isNonReplayableResponse(response: Response): boolean {
  return nonReplayableResponses.has(response) || deferredRefusals.get(response)?.refused === true;
}

// A local replay veto can require a client directive without rewriting the quota evidence.
const clientReplayVetoes = new WeakSet<Response>();

export function requireClientReplayVeto(response: Response): void {
  markResponseNonReplayable(response);
  clientReplayVetoes.add(response);
}

export function hasClientReplayVeto(response: Response): boolean {
  return clientReplayVetoes.has(response);
}

/** A wire retry directive is independent of who produced the error or its quota provenance. */
export function hasNoRetryDirective(response: Pick<Response, "headers">): boolean {
  return response.headers.get(REPLAY_REFUSAL_NO_RETRY_HEADER) === REPLAY_REFUSAL_NO_RETRY_VALUE;
}

export function hasExplicitClientReplayVeto(response: Response): boolean {
  return hasClientReplayVeto(response) || hasNoRetryDirective(response);
}

// Terminal replacement answers keep their upstream identity until client presentation.
const terminalResetReplacements = new WeakSet<Response>();

export function markTerminalResetReplacement(response: Response): void {
  terminalResetReplacements.add(response);
}

export function isTerminalResetReplacement(response: Response): boolean {
  return terminalResetReplacements.has(response);
}

/** A bounded body read can establish the wire verdict without marking the response synthetic. */
const wireReplayRefusals = new WeakMap<Response, NonNullable<ReturnType<typeof replayRefusalBodyCode>>>();

function recordWireReplayRefusal(response: Response, code: NonNullable<ReturnType<typeof replayRefusalBodyCode>>): void {
  wireReplayRefusals.set(response, code);
  sealTurnReplay("body-veto");
}

/**
 * Send decisions honor either wire verdict and the turn's own replay seal, so a response that a
 * later step rebuilt without its markers still cannot be sent again. Quota ownership still uses
 * the narrower markers.
 */
export function isAutomaticReplayBlocked(response: Response): boolean {
  return isNonReplayableResponse(response) || hasNoRetryDirective(response) || wireReplayRefusals.has(response)
    || turnReplayRefusal() !== undefined;
}

/**
 * The marker for a gateway status this proxy synthesized from an authoritative upstream refusal
 * that ended the turn before any output. Such an attempt is slow only because the upstream
 * queued it; the slow-attempt guard exists for the failed attempt that streamed, so it does
 * not apply. Replay safety stays the caller's decision, exactly as for any other status.
 */
const authoritativePreOutputRefusals = new WeakSet<Response>();

export function markAuthoritativePreOutputRefusal(response: Response): void {
  authoritativePreOutputRefusals.add(response);
}

export function isAuthoritativePreOutputRefusal(response: Response): boolean {
  return authoritativePreOutputRefusals.has(response);
}

/**
 * The narrower marker: responses this proxy synthesized as a replay refusal.
 *
 * {@link isNonReplayableResponse} answers "must not be sent again", which the WebSocket
 * post-send verdicts share. This one answers "the upstream never said this", and that is the
 * question a quota recorder or a `Retry-After` synthesizer has to ask. Both were written for
 * a status that only ever arrived from a provider, so a synthetic 429 reads to them as a
 * credential that rate-limited us and as a wait worth honouring -- one writes a cooldown
 * against a credential that refused nothing, the other instructs the client to send the turn
 * again. A marker rather than a body check, because it has to be answerable before the body
 * is read and cannot be spoofed by an upstream that happens to echo the code.
 *
 * The value is what ended the exchange, when the transport that refused saw it (#7720).
 */
const replayRefusalResponses = new WeakMap<Response, FailureDetail | undefined>();

export function isReplayRefusalResponse(response: Response): boolean {
  return replayRefusalResponses.has(response);
}

/** The observed cause of a refusal this proxy synthesized; undefined means nobody observed one. */
export function replayRefusalDetail(response: Response): FailureDetail | undefined {
  return replayRefusalResponses.get(response);
}

/** Origin never produced a response event; the turn may still be executing. */
export const UPSTREAM_NO_RESPONSE_CODE = "upstream_no_response";
/** Transport closed after the send, before any response event. */
export const UPSTREAM_CLOSED_BEFORE_RESPONSE_CODE = "upstream_closed_before_response";
/**
 * The upstream produced a response this proxy refused to carry (a relay limit rejected the
 * answer itself). The request already ran upstream, so a resend would only duplicate the turn.
 */
export const UPSTREAM_RESPONSE_REFUSED_CODE = "upstream_response_refused";
/**
 * This proxy refused to replay an ambiguous pre-header exchange. The historical "reset" wire
 * name also covers its own response-header deadline after a POST dispatch, before any response.
 * A TimeoutError is still not a connection reset and never gains replay-safe reset retries.
 *
 * Distinct from {@link UPSTREAM_CLOSED_BEFORE_RESPONSE_CODE}, which the Codex WebSocket
 * transport settles as a 502 after the create frame was already sent. Both are ambiguous,
 * but only this one is a refusal this process made before any response existed, so it
 * follows the send-budget precedent and answers 429: the Codex client is configured with
 * `retry_429: false` and `retry_5xx: true` over four attempts, so a 5xx here multiplies
 * the duplicate send the refusal exists to prevent. See
 * structure/transports/responses.md#ambiguous-connection-reset-replay-boundary.
 */
export const UPSTREAM_RESET_REPLAY_REFUSED_CODE = "upstream_reset_replay_refused";
const NON_REPLAYABLE_UPSTREAM_CODES: ReadonlySet<string> = new Set([
  UPSTREAM_NO_RESPONSE_CODE,
  UPSTREAM_CLOSED_BEFORE_RESPONSE_CODE,
  UPSTREAM_RESET_REPLAY_REFUSED_CODE,
  UPSTREAM_RESPONSE_REFUSED_CODE,
]);

export function isNonReplayableUpstreamCode(code: unknown): boolean {
  return typeof code === "string" && NON_REPLAYABLE_UPSTREAM_CODES.has(code);
}

export type ReplayRefusalCode = typeof UPSTREAM_RESET_REPLAY_REFUSED_CODE | typeof UPSTREAM_RESPONSE_REFUSED_CODE;

/**
 * True for the non-replayable codes this proxy owns end to end. The status they carry is
 * a local decision, so a re-wrapping formatter must restate it rather than inherit the
 * caller's upstream-shaped status.
 */
export function isReplayRefusalCode(code: unknown): code is ReplayRefusalCode {
  return code === UPSTREAM_RESET_REPLAY_REFUSED_CODE || code === UPSTREAM_RESPONSE_REFUSED_CODE;
}

const MAX_REPLAY_ENVELOPE_DEPTH = 12;

/** Reads only protocol error carriers and their cause/details branches. */
export function replayRefusalVerdict(payload: unknown): { refusalCode?: ReplayRefusalCode; explicitVeto: boolean } {
  const record = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown> : undefined;
  const root = record(payload);
  const response = record(root?.response);
  let refusalCode: ReplayRefusalCode | undefined;
  let explicitVeto = false;

  function visit(value: unknown, depth: number, inDetails = false): void {
    if (depth > MAX_REPLAY_ENVELOPE_DEPTH) return;
    if (inDetails && Array.isArray(value)) {
      for (const entry of value) visit(entry, depth + 1, true);
      return;
    }
    const carrier = record(value);
    if (!carrier) return;
    if (refusalCode === undefined && isReplayRefusalCode(carrier.code)) refusalCode = carrier.code;
    explicitVeto ||= carrier.retryable === false;
    visit(carrier.cause, depth + 1);
    visit(carrier.details, depth + 1, true);
  }

  visit(root, 0);
  visit(root?.error, 1);
  visit(root?.last_error, 1);
  visit(root?.incomplete_details, 1);
  visit(response, 1);
  visit(response?.error, 2);
  visit(response?.last_error, 2);
  visit(response?.incomplete_details, 2);
  return { ...(refusalCode === undefined ? {} : { refusalCode }), explicitVeto };
}

/** HTTP and translated adapters accept the legacy error.last_error envelope. */
export function replayRefusalProviderErrorVerdict(payload: unknown): ReturnType<typeof replayRefusalVerdict> {
  const verdict = replayRefusalVerdict(payload);
  const legacy = (payload as { error?: { last_error?: unknown } } | null)?.error?.last_error;
  if (legacy === undefined) return verdict;
  const nested = replayRefusalVerdict({ last_error: legacy });
  return { ...nested, ...verdict, explicitVeto: verdict.explicitVeto || nested.explicitVeto };
}

export function replayRefusalBodyVerdict(body: string, requiredStatus?: "failed"): ReturnType<typeof replayRefusalVerdict> {
  try {
    const parsed = JSON.parse(body);
    if (requiredStatus !== undefined && parsed?.status !== requiredStatus) return { explicitVeto: false };
    return replayRefusalProviderErrorVerdict(parsed);
  } catch {
    return { explicitVeto: false };
  }
}

export function replayRefusalBodyCode(body: string, requiredStatus?: "failed") {
  return replayRefusalBodyVerdict(body, requiredStatus).refusalCode;
}

/** Client-facing status for {@link UPSTREAM_RESET_REPLAY_REFUSED_CODE}. */
export const REPLAY_REFUSED_STATUS = 429;
/** Retryable client-facing status for the same refusal, used by the opt-in below. */
export const REPLAY_REFUSED_STATUS_RETRYABLE = 502;

let replayRefusalRetryable = false;

/**
 * Opt in to answering an ambiguous reset refusal with a retryable 502 instead of 429.
 *
 * Codex's client retries 5xx but never 429. The default stays 429 because the request
 * may already have run upstream; an operator who accepts that duplicate-inference risk
 * can make the refusal retryable. The proxy's own send/replay guards are unchanged.
 */
export function setReplayRefusalRetryable(value: boolean): void {
  replayRefusalRetryable = value === true;
}

export function getReplayRefusalRetryable(): boolean {
  return replayRefusalRetryable;
}

export function replayRefusedStatus(code: ReplayRefusalCode = UPSTREAM_RESET_REPLAY_REFUSED_CODE, explicitVeto = false): number {
  return replayRefusalRetryable && code === UPSTREAM_RESET_REPLAY_REFUSED_CODE && !explicitVeto
    ? REPLAY_REFUSED_STATUS_RETRYABLE : REPLAY_REFUSED_STATUS;
}

/**
 * The retry directive every surface attaches to a replay refusal.
 *
 * Dropping `Retry-After` is necessary and not sufficient. The Stainless-generated clients --
 * `openai` and `anthropic` for both Python and Node, which is what most callers of this proxy
 * actually are -- decide from a status table (408, 409, 429 and every 5xx) and compute their own
 * backoff when no wait is named, so a 429 with no header is still resent. `x-should-retry` is
 * the one signal each of them reads BEFORE that table, and `"false"` is the exact string they
 * compare against.
 */
export const REPLAY_REFUSAL_NO_RETRY_HEADER = "x-should-retry";
export const REPLAY_REFUSAL_NO_RETRY_VALUE = "false";

export function replayRefusalNoRetryValue(code?: ReplayRefusalCode, explicitVeto = false): string {
  return replayRefusedStatus(code, explicitVeto) === REPLAY_REFUSED_STATUS_RETRYABLE ? "true" : REPLAY_REFUSAL_NO_RETRY_VALUE;
}

/** Spreadable form for the surfaces that build their headers as an object literal. */
export function replayRefusalClientHeaders(code?: ReplayRefusalCode, explicitVeto = false): Readonly<Record<string, string>> {
  return { [REPLAY_REFUSAL_NO_RETRY_HEADER]: replayRefusalNoRetryValue(code, explicitVeto) };
}

export function withheldReplayDiagnostic(status: number): string {
  return `Provider error ${status}: upstream diagnostic withheld for a non-replayable failure`;
}

export function withheldReplayStatus(message: string, retryable: unknown): number | undefined {
  if (retryable !== false) return undefined;
  const status = Number(/^Provider error ([45]\d{2}):/.exec(message)?.[1]);
  return Number.isFinite(status) && message === withheldReplayDiagnostic(status) ? status : undefined;
}

/** An explicit terminal veto survives diagnostic rewriting at a wire boundary. */
export function terminalReplayVetoStatus(message: string, explicitVeto: boolean, status: unknown): number | undefined {
  if (!explicitVeto) return undefined;
  if (typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599) return status;
  return withheldReplayStatus(message, false) ?? 502;
}

/** The refusal owns both the wait and the explicit client retry directive. */
export function applyReplayRefusalClientHeaders(headers: Headers, code?: ReplayRefusalCode, explicitVeto = false): void {
  headers.delete("retry-after");
  headers.set(REPLAY_REFUSAL_NO_RETRY_HEADER, replayRefusalNoRetryValue(code, explicitVeto));
}

/**
 * Headers for a deterministic contract error that must never be retried.
 *
 * Unlike a replay refusal, this is not an ambiguous transport outcome: another send
 * cannot change the answer, and must not repeat a hosted effect. It therefore keeps
 * the terminal x-should-retry value even when replayRefusalRetryable is enabled.
 */
export function applyTerminalRefusalClientHeaders(headers: Headers): void {
  headers.delete("retry-after");
  headers.set(REPLAY_REFUSAL_NO_RETRY_HEADER, REPLAY_REFUSAL_NO_RETRY_VALUE);
}

/**
 * Mark a response that re-wraps a refusal as the same refusal.
 *
 * The verdict has to be a property of the result the surfaces pass around, because the thing it
 * would otherwise be read from is the status, and 429 is exactly what a refusal and a real rate
 * limit have in common. Every formatter between the helper that made the refusal and the client
 * builds a new Response, so each of them restates the verdict rather than dropping it.
 */
export function retainReplayRefusal<T extends Response>(response: T, detail?: FailureDetail): T {
  markResponseNonReplayable(response);
  // Marking a response again never forgets the cause already recorded on it.
  replayRefusalResponses.set(response, detail ?? replayRefusalDetail(response));
  return response;
}

/** Keep the bounded wire observation across wrappers that still need the raw upstream headers. */
export function carryObservedReplayRefusal(source: Response, rewrapped: Response): void {
  const wireCode = wireReplayRefusals.get(source);
  if (wireCode !== undefined) recordWireReplayRefusal(rewrapped, wireCode);
}

/** Carry the verdict from a response onto the one that replaces it. */
export function carryReplayRefusal<T extends Response>(source: Response, rewrapped: T): T {
  carryDeferredReplayRefusal(source, rewrapped);
  if (isTerminalResetReplacement(source)) markTerminalResetReplacement(rewrapped);
  if (sameTargetRetryHolds.has(source)) sameTargetRetryHolds.add(rewrapped);
  if (hasClientReplayVeto(source)) clientReplayVetoes.add(rewrapped);
  carryObservedReplayRefusal(source, rewrapped);
  if (source !== rewrapped && hasNoRetryDirective(source)) applyTerminalRefusalClientHeaders(rewrapped.headers);
  if (isReplayRefusalResponse(source)) return retainReplayRefusal(rewrapped, replayRefusalDetail(source));
  if (isNonReplayableResponse(source)) markResponseNonReplayable(rewrapped);
  return rewrapped;
}

/** Project a local veto only when formatting the client response. */
export function carryReplayRefusalToClient<T extends Response>(source: Response, client: T): T {
  if (hasClientReplayVeto(source)) applyTerminalRefusalClientHeaders(client.headers);
  return carryReplayRefusal(source, client);
}

// 1 initial + 2 retries: the pool may hold more than one stale socket.
export const RESET_RETRY_MAX_ATTEMPTS = 3;
const RESET_RETRY_BASE_DELAY_MS = 150;
const RESET_RETRY_MAX_DELAY_MS = 1_000;

// Transient-5xx status retry layer (pre-stream only; devlog/_plan/260716_claudecode_hardening/010).
/** Total sends one transient-retry helper call may make: 1 initial + 2 retries. */
export const TRANSIENT_RETRY_MAX_ATTEMPTS = 3;

/**
 * Transient sends already spent by one LOGICAL request.
 *
 * A mutable holder rather than a counter local to one call frame, because the thing that has to
 * share it spans frames: a combo parent runs a separate child turn per target, and a per-child
 * counter is what let one logical request reach upstream three times per target (#4546).
 */
export interface TransientSendBudget {
  used: number;
}

export function createTransientSendBudget(): TransientSendBudget {
  return { used: 0 };
}

/**
 * Refusal raised when a logical request has no send left (#4546, REQ-B04/B05).
 *
 * It is deliberately a distinct type rather than a generic `Error`: every call site that
 * catches a helper rejection today launders it into HTTP 502 `upstream_error`, which would
 * report a proxy-side budget decision as an upstream fault and hide the real 401/429 the
 * request already had. Callers must recognise this and return the structured local error
 * instead. It is a backstop, not the policy -- a call site that still holds a reusable
 * upstream response is supposed to check the remainder BEFORE it cancels that body.
 */
export class SendBudgetExhaustedError extends Error {
  readonly code = "request_send_budget_exhausted";
  constructor(label?: ErrorDestinationLabel) {
    super(label !== undefined
      ? `request send budget exhausted before dispatch (${errorDestinationText(label)})`
      : "request send budget exhausted before dispatch");
    this.name = "SendBudgetExhaustedError";
  }
}

/**
 * Configuration refusal for an attempts value that is not a send count.
 *
 * `undefined` means "use the policy default" and `0` means "refuse". A negative, fractional,
 * NaN or infinite value is a programming or configuration error, and silently substituting the
 * default for it is how a broken budget turns back into three free sends.
 */
export class InvalidSendBudgetError extends Error {
  constructor(value: unknown) {
    super(`invalid upstream send budget: ${typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : "invalid"}`);
    this.name = "InvalidSendBudgetError";
  }
}

function normalizeSendAttempts(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 0) throw new InvalidSendBudgetError(value);
  return value;
}
const TRANSIENT_RETRY_BASE_DELAY_MS = 400;
const TRANSIENT_RETRY_MAX_DELAY_MS = 5_000;

let transientRetryBaseDelayMs = TRANSIENT_RETRY_BASE_DELAY_MS;

/**
 * Shortens this proxy's own transient backoff only for tests; null restores it. An upstream's
 * Retry-After and the longer overload waits are not affected.
 */
export function setTransientRetryBaseDelayMsForTests(value: number | null): void {
  transientRetryBaseDelayMs = value ?? TRANSIENT_RETRY_BASE_DELAY_MS;
}
// A failed attempt slower than this is the "slow 502" incident shape (191s observed on
// 2026-07-15): retrying it only duplicates upstream load past client timeouts — return it.
const TRANSIENT_RETRY_SLOW_ATTEMPT_MS = 15_000;

/**
 * Upstream statuses treated as transient: gateway errors and Cloudflare 52x.
 * 500 is included per the OpenAI SDK default (auto-retries >=500; Tier-2 proven in
 * devlog/260716_ocx_claude_sol_502_midstream/02). 507 was observed in the 48h ledger
 * but is deliberately excluded (storage-class, not gateway-transient).
 */
export function isTransientUpstreamStatus(status: number): boolean {
  return status === 500 || status === 502 || status === 503 || status === 504
    || status === 520 || status === 521 || status === 522;
}

export interface RetryBackoffOptions {
  baseDelayMs: number;
  maxDelayMs: number;
  headers?: Headers;
  /** Delay already validated by the caller, including an explicit zero. */
  retryAfterMs?: number;
  /**
   * Treat a provider's `Retry-After` as the earliest legal send rather than something the
   * local maximum may shorten. Opt-in per caller so the change lands on the transient path
   * first instead of silently lengthening every adapter's backoff.
   */
  retryAfterIsLowerBound?: boolean;
  /**
   * The wait deadline a caller applies to an honoured `Retry-After`. The delay itself is
   * never shortened: an instruction longer than the deadline is a reason to END with the
   * upstream answer, not to send early. Kept for callers that still pass it.
   */
  retryAfterCeilingMs?: number;
}

/** One minute, matching the same-target 429 ceiling the key-failover path already uses. */
export const RETRY_AFTER_CEILING_MS = 60_000;

export function abortError(signal?: AbortSignal): unknown {
  return signal?.reason ?? new DOMException("The operation was aborted", "AbortError");
}

export async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) throw abortError(signal);
  await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(abortError(signal));
    };
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Best-effort, bounded cancellation of a response body before a retry backoff.
 *
 * The 429 paths release the unread body before waiting so sockets do not accumulate under a
 * rate-limit storm, but a never-settling `cancel()` promise must not be able to block the
 * abort-aware backoff (client cancel, `maxIntervalMs`, or the cumulative header deadline).
 * Cancellation is started and its rejection observed; the await is bounded by `timeoutMs`
 * and the abort signal. This mirrors the rotation-path guarantee (release is initiated, not
 * awaited forever) while preserving the resource-release intent of the same-target paths.
 */
export async function releaseResponseBodyBestEffort(
  body: ReadableStream<Uint8Array> | null,
  signal: AbortSignal | undefined,
  timeoutMs = 1_000,
): Promise<void> {
  if (!body) return;
  if (signal?.aborted) {
    void body.cancel().catch(() => {});
    return;
  }
  const cancel = body.cancel().catch(() => {});
  if (!signal) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([cancel, new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
    } finally {
      clearTimeout(timer);
    }
    return;
  }
  await new Promise<void>(resolve => {
    let timer: ReturnType<typeof setTimeout>;
    /**
     * Abort hook: clear the bounded-body release timer and settle the promise so a
     * never-settling cancel() can never block the abort-aware backoff.
     */
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });
    void cancel.then(() => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

/**
 * Abort-aware sleep that yields an adapter `heartbeat` at least every `heartbeatIntervalMs`.
 * The Responses bridge treats a returned iterator event as upstream liveness and aborts turns
 * that stay silent past the stall budget (default 300s), while a retryOn429 wait may legally
 * reach 600s — so deliberate waits must keep the watchdog fed or a long backoff is killed
 * mid-turn. The final chunk always yields once, which doubles as the post-wait liveness beat.
 */
export async function* sleepWithHeartbeats(
  ms: number,
  signal?: AbortSignal,
  heartbeatIntervalMs = 10_000,
): AsyncGenerator<{ type: "heartbeat" }> {
  if (ms <= 0) return;
  // Guard against a non-positive interval: a zero/negative step would spin the loop forever
  // while sleepWithAbort early-returns without ever observing the abort signal. NaN must be
  // normalized too: Math.max(1, NaN) is NaN, which would abort the wait after one beat.
  const stepMs = Number.isNaN(heartbeatIntervalMs) ? 1 : Math.max(1, heartbeatIntervalMs);
  let remaining = ms;
  while (remaining > 0) {
    const chunk = Math.min(remaining, stepMs);
    await sleepWithAbort(chunk, signal);
    remaining -= chunk;
    yield { type: "heartbeat" };
  }
}

export interface SameTarget429WaitOptions {
  body: ReadableStream<Uint8Array> | null;
  signal?: AbortSignal;
  delayMs: number;
  /**
   * When set, the wait yields adapter heartbeats so bridge stall watchdogs stay fed.
   * Omit for pre-stream recovery paths that have no stall watchdog.
   */
  heartbeatIntervalMs?: number;
}

/**
 * Shared pre-replay prep for opt-in same-target 429 waits:
 * release the unread 429 body, then sleep (optionally with heartbeats).
 * Callers still own attempt budgeting, abort re-checks, and the replay itself.
 */
export async function* prepareSameTarget429Wait(
  options: SameTarget429WaitOptions,
): AsyncGenerator<{ type: "heartbeat" }> {
  await releaseResponseBodyBestEffort(options.body, options.signal);
  if (options.heartbeatIntervalMs === undefined) {
    await sleepWithAbort(options.delayMs, options.signal);
    return;
  }
  yield* sleepWithHeartbeats(options.delayMs, options.signal, options.heartbeatIntervalMs);
}

export function isConnectionResetError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  // Aborts and timeouts are caller decisions / honest failures — never retryable.
  if (err.name === "AbortError" || err.name === "TimeoutError") return false;
  const code = (err as { code?: unknown }).code;
  if (code === "ECONNRESET" || code === "EPIPE") return true;
  const msg = err.message.toLowerCase();
  // Bun reports a retired pooled socket as "The connection was closed."
  // Callers still decide whether that reset may be replayed.
  return msg.includes("socket connection was closed unexpectedly")
    || msg.includes("connection reset by peer")
    || msg.includes("the connection was closed.");
}

export function retryAfterDelayMs(headers: Headers): number | undefined {
  const raw = headers.get("retry-after")?.trim();
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const dateMs = Date.parse(raw);
  if (!Number.isFinite(dateMs)) return undefined;
  return Math.max(0, dateMs - Date.now());
}

export function retryBackoffDelayMs(attempt: number, opts: RetryBackoffOptions): number {
  const retryAfter = opts.retryAfterMs ?? (opts.headers ? retryAfterDelayMs(opts.headers) : undefined);
  const exp = Math.min(opts.baseDelayMs * (2 ** attempt), opts.maxDelayMs);
  const jittered = Math.floor(exp * (0.8 + Math.random() * 0.4));
  if (retryAfter === undefined) return jittered;
  if (opts.retryAfterIsLowerBound !== true) {
    // Historical behaviour, still the default for every caller that has not opted in.
    return Math.min(retryAfter, opts.maxDelayMs);
  }
  // A provider that names a wait is stating when it will serve again; sending earlier is a
  // request we already know will be refused, and refusing it twice is the retry storm the
  // header exists to prevent. The local maximum bounds our OWN exponential backoff and has no
  // business shortening someone else's instruction, so the instruction is returned in full.
  // Whether the request can afford to wait that long is the caller's deadline decision --
  // fetchWithTransientRetry ends with the upstream answer rather than retrying early.
  return Math.max(retryAfter, jittered);
}

export function cancelResponseBodyBestEffort(res: Response): void {
  try {
    const cancellation = res.body?.cancel();
    if (cancellation) void cancellation.catch(() => {});
  } catch {
    // Cancellation is cleanup only; retries must not wait for or fail because of it.
  }
}

/**
 * Whether an answer to a spent operator replacement would invite yet another send.
 *
 * Once the one replacement a request may spend has gone out, the first send may already have run
 * the turn, so nothing this exchange returns may cause a third send. Two parties would send again:
 * the client, whose retry table covers 408, 409, 429 and every 5xx (the Codex client retries 5xx
 * whatever the headers say; see {@link REPLAY_REFUSED_STATUS}), and this proxy, whose credential
 * and quota recovery resends on 401 (token refresh, key and pool rotation) and on 402/429
 * (account rotation). A client that follows a 307 or 308 sends the same POST body again, and a 413
 * is answered as a context overflow the client compacts and resends, so those belong here too.
 * {@link isTransientUpstreamStatus} is only the gateway subset of that set: 429 and 529 escaped
 * it. These statuses settle as the refusal instead.
 */
export function invitesResendAfterReplacement(status: number): boolean {
  return status === 401 || status === 402 || status === 408 || status === 409 || status === 429
    || status === 307 || status === 308 || status === 413 || status >= 500;
}

/**
 * The answer a request keeps once its one operator replacement has gone out.
 *
 * A status that invites another send settles as the refusal. Any other answer keeps its real
 * status: no client retries it, and the caller needs the evidence (a 400 names the request
 * defect). The marker still stops this process from using it as a recovery trigger, such as the
 * opaque-blob rebuild of a 400 or a combo hop on a context overflow, because each of those checks
 * it before sending again.
 */
export async function settleOperatorReplacement(response: Response, signal?: AbortSignal): Promise<Response> {
  if (response.ok) return response;
  if (await hasUpstreamReplayRefusal(response, signal)) {
    markTerminalResetReplacement(response);
    return response;
  }
  if (invitesResendAfterReplacement(response.status)) {
    cancelResponseBodyBestEffort(response);
    return replayRefusalResponse();
  }
  markResponseNonReplayable(response);
  return response;
}

export async function fetchWithAttemptDeadline(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  abortSignal?: AbortSignal,
  preferIdentityEncoding = false,
  executor: typeof globalThis.fetch = globalThis.fetch,
  options?: { wasDispatched: () => boolean },
): Promise<Response> {
  const attemptTimeout = clearableDeadline(timeoutMs, abortSignal);
  const headers = new Headers(init.headers);
  if (preferIdentityEncoding && !headers.has("accept-encoding")) {
    headers.set("accept-encoding", "identity");
  }
  try {
    return await executor(url, {
      ...init,
      headers,
      redirect: "manual",
      signal: attemptTimeout.signal,
    });
  } catch (error) {
    if (abortSignal?.aborted) throw abortError(abortSignal);
    const reason = attemptTimeout.signal.reason;
    if (init.method?.toUpperCase() === "POST" && attemptTimeout.didExpire()
      && (error === reason || (error instanceof Error && error.cause === reason))
      && options?.wasDispatched()) return replayRefusalResponse({ code: "header_timeout", value: timeoutMs });
    throw error;
  } finally {
    // Only the header timer is cleared. The composed signal still contains the parent, so a
    // caller abort after headers continue to cancel consumption of the returned response body.
    attemptTimeout.clear();
  }
}

export interface ResetRetryOptions {
  /**
   * Opt in only when repeating this operation cannot duplicate upstream effects.
   * This permits reset retries, not extra sends: attempts and onSendsConsumed still
   * bound and count every physical send. A string body is not replay-safety proof.
   */
  replaySafe?: boolean;
  abortSignal?: AbortSignal;
  /** Short host/path label for the retry warn log (no secrets/query strings). */
  label?: string;
  /** Client error labels are separate from the operational retry-log label. */
  destination?: ErrorDestinationLabel;
  /** Total upstream sends allowed, including the first one. Not a per-layer retry count. */
  attempts?: number;
  /** Live shared allowance, also forwarded to nested reset retries. */
  remainingSends?: () => number;
  /**
   * Reports how many upstream sends this call actually consumed, so a caller that spans
   * several legs of one request (initial send, then a 429/account-recovery refetch) can
   * keep them on ONE budget instead of handing each leg a fresh one.
   *
   * It lives on the RESET options, not on the transient ones, because every leg that falls
   * back to reset-only retry -- the non-policy adapter initial send, and every
   * `rebuildAndRefetch` recovery kind whose provider has no transient policy -- was not merely
   * uncounted but UNCOUNTABLE: the callback existed on a type those call sites never reach.
   */
  onSendsConsumed?: ((sends: number) => void) & {
    remaining?: () => number;
    beforeSend?: (reserveRetrySpend?: boolean) => boolean;
    close?: () => void;
    execute?: <T>(run: () => Promise<T>, recoveryAdmission?: RetryRecoveryAdmission) => Promise<T>;
  };
  /**
   * Spend one operator-granted replacement for a pre-header reset this helper would otherwise
   * refuse. Absent means no operator policy, which is the fail-closed answer.
   *
   * A callback rather than a count, and the difference is the whole point. A count handed to
   * each leg of a request is a count each leg holds: a rotation leg, a refresh leg and a
   * same-target 429 leg carry the same turn, so three numbers is three replacements of one
   * possibly-executed inference. The callback draws on ONE allowance held by the logical
   * request, which the post-header protocol gate draws on too.
   *
   * It never widens the send budget. A claimed replacement still has to fit inside
   * `attempts`, exactly like every other send this leg makes.
   */
  claimAmbiguousResend?: () => boolean;
  /**
   * Opt-in offline wait (#7958): asked once a send failed before reaching the origin; true means
   * the destination is reachable again and one resend may follow inside `attempts`. See
   * `createOfflineResendWait` in offline-resend.ts, which owns the single-use and pre-connect rules.
   */
  offlineWait?: (error: unknown, signal?: AbortSignal) => Promise<boolean>;
}

export interface TransientRetryOptions extends ResetRetryOptions {
  /** Longer waits only for structured pre-output capacity refusals on an opted-in provider. */
  overloadBackoff?: "extended";
  /** Require a fresh spend reservation for replacement sends when this ladder is enforcing spend. */
  reserveRetrySpend?: () => boolean;
  /** Read the preceding paced response under the receiving path's body policy. */
  readRetryResponseBody?: PacedRetryBodyReader;
  /** This leg starts with a recovery send. Keep the preceding response until admission. */
  retryFrom?: Response;
  /** Test seam: per-attempt slow budget override (defaults to TRANSIENT_RETRY_SLOW_ATTEMPT_MS). */
  slowAttemptMs?: number;
  /**
   * How long this caller can wait on an honoured `Retry-After`, defaulting to
   * {@link RETRY_AFTER_CEILING_MS}. It is a deadline, never a clamp: an instruction inside it
   * is slept in full, and an instruction past it ends the call with the upstream answer and
   * its `Retry-After` intact rather than sending early at a provider that already said it
   * would refuse. A caller with a shorter budget than a minute says so and is not parked past
   * it; a caller that can genuinely wait longer says so and is not cut short.
   */
  retryAfterCeilingMs?: number;
}

export type PacedRetryBodyReader = (response: Response, signal?: AbortSignal) => Promise<Uint8Array<ArrayBuffer>>;

type PacedRetryRetention = (signal?: AbortSignal, readBody?: PacedRetryBodyReader) => Promise<Response>;
const pacedRetryResponses = new WeakMap<Response, PacedRetryRetention>();

/** The pacing owner can materialize its response and return its body lease before a retry. */
export function registerPacedRetryResponse(response: Response, retain: PacedRetryRetention): void {
  pacedRetryResponses.set(response, retain);
}

export function retainPacedRetryResponse(
  response: Response,
  signal?: AbortSignal,
  readBody?: PacedRetryBodyReader,
): Response | Promise<Response> {
  return pacedRetryResponses.get(response)?.(signal, readBody) ?? response;
}

/** `offline-resend` is the single send after an offline wait (#7958), never a reset retry. */
export type UpstreamSendRecovery = "connection-reset" | "transient-5xx" | "offline-resend";
type ReplayableFetch = (recovery?: UpstreamSendRecovery) => Promise<Response>;

/** A nested transport recovery must spend a slot in the retry helper that owns the send. */
export type RetryRecoveryAdmission = {
  canSend: () => boolean;
  claim: (admit: () => boolean) => boolean;
};

function retryRecoveryAdmission(canSend: () => boolean, debit: () => void): RetryRecoveryAdmission {
  return { canSend, claim(admit) {
    if (!canSend() || !admit()) return false;
    debit();
    return true;
  } };
}

/**
 * Rejection thrown by the upstream retry helpers when the terminal attempt
 * rejects after earlier attempts already produced credential-visible evidence:
 * transient 5xx responses, or a connection reset after the request was read.
 *
 * That evidence proves the host and credential path were reached, so the
 * failure must stay account-attributed even though the terminal promise looks
 * like a transport rejection (issue #914 review: mixed 5xx/reset -> rejection
 * must not be downgraded to the account-neutral pre-connection class). The
 * original rejection is preserved as `cause` so its code and message stay
 * inspectable. Extracted from PR #966 (Yuxin-Qiao) with attribution.
 */
export class UpstreamRetryEvidenceError extends Error {
  constructor(
    public readonly transientStatuses: readonly number[],
    cause: unknown,
    /** True when a connection-reset retry already reached the origin. */
    public readonly resetSeen = false,
  ) {
    const kinds: string[] = [];
    if (transientStatuses.length > 0) kinds.push("transient 5xx response(s)");
    if (resetSeen) kinds.push("a credential-visible connection reset");
    super(
      kinds.length > 0
        ? `upstream fetch failed after ${kinds.join(" and ")}`
        : "upstream fetch failed",
      { cause },
    );
    this.name = "UpstreamRetryEvidenceError";
  }
}

/**
 * Opt out of Bun's keep-alive pool after a connection-reset retry or an offline resend.
 *
 * Prefer the Bun fetch extension `keepalive: false` (transport-level) over
 * relying on the hop-by-hop `Connection: close` header alone — Bun has ignored
 * that header in past releases (oven-sh/bun#20492), so a header-only retry can
 * still reuse the same half-closed pooled socket. Still set Connection: close
 * as a belt-and-suspenders signal for intermediaries that honor it.
 *
 * An offline resend (#7958) follows a DNS outage, typically a sleep or a network change, so any
 * socket still pooled for that origin or proxy was opened on the network that went away. Reusing
 * one fails after the body may have left, which turns a provably unsent request into an ambiguous
 * reset; a fresh connection is what the resend needs anyway.
 */
export function applyUpstreamRecoveryInit<T extends RequestInit>(
  init: T,
  recovery?: UpstreamSendRecovery,
): T & { headers: Headers } {
  const headers = new Headers(init.headers);
  if (recovery !== "connection-reset" && recovery !== "offline-resend") {
    return { ...init, headers };
  }
  headers.set("connection", "close");
  return { ...init, headers, keepalive: false };
}

/**
 * The refusal this proxy returns for an ambiguous reset it will not replace. The in-process
 * markers protect in-process recovery and the code survives JSON re-wrapping, so a combo or
 * account-recovery layer downstream cannot read it as a replayable upstream fault. The raw
 * exception is never exposed: it can carry credentials or request data. A caller that saw what
 * ended the exchange passes the closed `detail` for the request-log row; the client body is the same.
 */
export function replayRefusalResponse(detail?: FailureDetail): Response {
  return retainReplayRefusal(projectReplayRefusal(UPSTREAM_RESET_REPLAY_REFUSED_CODE), detail);
}

export const REPLAY_REFUSAL_MESSAGE = "The upstream exchange did not complete reliably. The request may already have been processed; automatic replay was stopped.";

/** The adapter event carries the same client policy as the HTTP projection. */
export function replayRefusalEvent(code: ReplayRefusalCode, explicitVeto = false) {
  const status = replayRefusedStatus(code, explicitVeto);
  return {
    type: "error", errorType: "upstream_error", code, message: REPLAY_REFUSAL_MESSAGE,
    status, retryable: status === REPLAY_REFUSED_STATUS_RETRYABLE,
  } satisfies Extract<AdapterEvent, { type: "error" }>;
}

// Only the constructor below attests to the exact body. Carrying a replay marker does not.
const replayRefusalProjections = new WeakSet<Response>();

export function isReplayRefusalProjection(response: Response): boolean {
  return replayRefusalProjections.has(response);
}

/** Fixed client envelope. A wire code can select this projection without granting provenance. */
export function projectReplayRefusal(code: ReplayRefusalCode, explicitVeto = false): Response {
  const response = Response.json({ error: { type: "upstream_error", code, message: REPLAY_REFUSAL_MESSAGE } }, {
    status: replayRefusedStatus(code, explicitVeto),
    headers: replayRefusalClientHeaders(code, explicitVeto),
  });
  markResponseNonReplayable(response);
  replayRefusalProjections.add(response);
  return response;
}

/**
 * Run `doFetch` within one send budget. Connection-reset-shaped rejections are
 * terminal by default; only an explicitly replay-safe operation receives reset retries
 * with jittered backoff. HTTP responses retain the caller's existing retry policy.
 */
export async function fetchWithResetRetry(
  doFetch: ReplayableFetch,
  opts: ResetRetryOptions = {},
  firstRecovery?: UpstreamSendRecovery,
): Promise<Response> {
  const attempts = normalizeSendAttempts(opts.attempts, RESET_RETRY_MAX_ATTEMPTS);
  const remainingSends = opts.remainingSends ?? opts.onSendsConsumed?.remaining;
  // Zero is zero. The old Math.max(1, ...) floor meant an exhausted budget still bought one
  // more send on every recovery leg, which is most of what made a bounded per-layer retry
  // compose into an unbounded per-request count.
  if (attempts === 0) throw new SendBudgetExhaustedError(opts.destination ?? (opts.label ? errorDestinationLabel(opts.label) : undefined));
  try {
  let lastError: unknown;
  let sawReset = false;
  // True once this leg has spent the request's operator allowance. From that point the leg
  // settles as the refusal or an unambiguous answer: a second send of a possibly-executed turn
  // is already out, and handing the client anything it would retry compounds it.
  let spentOperatorReplacement = false;
  // The recovery the next send reports: the caller's for the first, then whichever path resent it.
  let recovery = firstRecovery;
  let offlineFailure: { error: unknown } | undefined;
  const budgetRefusal = () => recovery === "offline-resend" && offlineFailure
    ? offlineFailure.error
    : new SendBudgetExhaustedError(opts.destination ?? (opts.label ? errorDestinationLabel(opts.label) : undefined));
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (opts.abortSignal?.aborted) throw abortError(opts.abortSignal);
    if (remainingSends && remainingSends() <= 0) throw budgetRefusal();
    // Reported before the await, one physical send at a time: a send that rejects has still
    // been made, and this helper leaves through four exits (return, reset give-up, non-reset
    // rethrow, abort), so a per-send report is the only shape that is correct on all of them.
    if (opts.onSendsConsumed?.beforeSend && !opts.onSendsConsumed.beforeSend()) throw budgetRefusal();
    if (!opts.onSendsConsumed?.beforeSend) opts.onSendsConsumed?.(1);
    try {
      let response: Response;
      try { const sendRecovery = recovery; const run = () => doFetch(sendRecovery);
        response = await (opts.onSendsConsumed?.execute
          ? opts.onSendsConsumed.execute(run, retryRecoveryAdmission(() => attempt + 1 < attempts, () => { attempt++; }))
          : run()); }
      finally { if (opts.onSendsConsumed?.beforeSend) opts.onSendsConsumed(1); }
      return spentOperatorReplacement ? await settleOperatorReplacement(response, opts.abortSignal) : response;
    } catch (err) {
      if (offlineFailure && recovery === "offline-resend" && err instanceof SendBudgetExhaustedError) throw offlineFailure.error;
      if (opts.abortSignal?.aborted) throw err;
      if (!isConnectionResetError(err)) {
        // Whatever ended the leg, an operator replacement already went out, so the first send
        // may have run the turn. Settle it as the refusal instead of throwing into a caller
        // whose transport-failure path answers with a client-retryable 502.
        if (spentOperatorReplacement) return replayRefusalResponse();
        if (err instanceof SendBudgetExhaustedError) throw err;
        // A reset that already reached the origin is credential-visible
        // evidence: keep it attached so the terminal rejection cannot be
        // downgraded to the pre-connection neutral class (#914 review).
        if (sawReset) throw new UpstreamRetryEvidenceError([], err, true);
        // Nothing reached the origin, so one resend after reachability returns cannot repeat an effect.
        // A client that left during the wait gets this failure back, never the abort reason.
        if (attempt + 1 < attempts && (!remainingSends || remainingSends() > 0)
          && opts.offlineWait && await opts.offlineWait(err, opts.abortSignal)
          && !opts.abortSignal?.aborted) {
          offlineFailure = { error: err };
          recovery = "offline-resend";
          continue;
        }
        throw err;
      }
      if (opts.replaySafe === true) {
        // Repeating this operation cannot duplicate anything, so an exhausted budget rethrows
        // and the caller's own error path takes over.
        if (attempt === attempts - 1 || (remainingSends && remainingSends() <= 0)) throw err;
      } else {
        // The stage table refuses an ambiguous pre-header reset. The only thing that overrides
        // it is an operator allowance, and claiming it here is what keeps the grant single --
        // the post-header protocol gate spends the same counter for the same logical request.
        // Return evidence rather than throwing a generic transport error: outer catches
        // otherwise turn it into a replayable 502 and a combo/account recovery resends it.
        if (attempt + 1 >= attempts || (remainingSends && remainingSends() <= 0) || turnReplayRefusal() !== undefined
          || opts.claimAmbiguousResend?.() !== true) {
          return replayRefusalResponse({ code: "connection_reset" });
        }
        spentOperatorReplacement = true;
      }
      sawReset = true;
      lastError = err;
      recovery = "connection-reset";
      console.warn(
        `[upstream-retry] connection reset${opts.label ? ` (${opts.label})` : ""} — ${
          spentOperatorReplacement ? "replacing" : "retrying"
        } (${attempt + 2}/${attempts})`,
      );
      await sleepWithAbort(retryBackoffDelayMs(attempt, {
        baseDelayMs: RESET_RETRY_BASE_DELAY_MS,
        maxDelayMs: RESET_RETRY_MAX_DELAY_MS,
      }), opts.abortSignal);
    }
  }
  throw lastError ?? new Error("upstream fetch failed");
  } finally { opts.onSendsConsumed?.close?.(); }
}

/** Bytes of a 5xx body read to look for a context-overflow verdict; the verdict caps its input too. */
const CONTEXT_OVERFLOW_PEEK_BYTES = 16_384;
/** A bounded peek may be inconclusive; absence before this deadline does not authorize a resend. */
const CONTEXT_OVERFLOW_PEEK_MS = 250;
// A hypothetical, negated, or configuration-failure mention does not justify suppressing a retry.
// Inspect the unwrapped provider message, not its JSON spelling or unrelated envelope fields.
const NON_VERDICT_CONTEXT = /(?:\b(?:not|never|no|neither|nor|if|unless|whether)\b|n['\u2019]t\b)[^.!?\n]{0,100}\b(?:context(?:\s+(?:window|length))?|tokens?|(?:input|prompt)\s+is\s+too\s+long)\b|\b(?:context\s+(?:window|length)|token\s+limit|(?:input|prompt)\s+is\s+too\s+long)\b[^.!?\n]{0,40}\?/i;
const CONTEXT_CONFIG_FAILURE = /\b(?:fail(?:ed|ure)?|unable|cannot|error)\b[^.!?\n]{0,100}\b(?:configuration|settings|documentation)\b|\b(?:configuration|settings|documentation)\b[^.!?\n]{0,100}\b(?:fail(?:ed|ure)?|unavailable|missing|error)\b/i;
const CONTEXT_THROUGHPUT = /\bper (?:second|minute|hour|day)\b|\brate limit|\bquota\b|\btpm\b/i;

function retryContextOverflowMessage(message: string): boolean {
  if (CONTEXT_THROUGHPUT.test(message)) return false;
  return message.split(/(?<=[.!?])\s+|[\r\n]+/).some(sentence => {
    if (NON_VERDICT_CONTEXT.test(sentence) || CONTEXT_CONFIG_FAILURE.test(sentence)) return false;
    const withoutGenericThrottle = sentence.replace(/too many tokens/gi, "");
    return isDefiniteContextOverflow(503, withoutGenericThrottle)
      || /\bprompt is too long\b/i.test(sentence);
  });
}

/** Up to `maxBytes` of a clone, distinguishing a complete body from a bounded prefix. */
async function peekBodyText(res: Response, maxBytes: number, deadlineMs: number, signal?: AbortSignal): Promise<{ text: string; complete: boolean }> {
  const reader = res.clone().body?.getReader();
  if (!reader) return { text: "", complete: true };
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  let emptyChunks = 0;
  let complete = false;
  const deadlineAt = performance.now() + deadlineMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop = () => {};
  const timedOut = new Promise<null>(resolve => {
    stop = () => resolve(null);
    timer = setTimeout(stop, deadlineMs);
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
  });
  try {
    while (bytes < maxBytes) {
      if (signal?.aborted || performance.now() >= deadlineAt) break;
      const chunk = await Promise.race([reader.read(), timedOut]);
      if (!chunk) break;
      if (chunk.done) { complete = true; text += decoder.decode(); break; }
      if (chunk.value.byteLength === 0) {
        // A positive delay preserves a real cancellation window even when zero-delay timers run immediately.
        if (++emptyChunks % 64 === 0) await new Promise<void>(resolve => setTimeout(resolve, 1));
        continue;
      }
      emptyChunks = 0;
      const bounded = chunk.value.subarray(0, maxBytes - bytes);
      bytes += bounded.byteLength;
      text += decoder.decode(bounded, { stream: true });
    }
    return { text, complete };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    reader.cancel().catch(() => {});
  }
}

/**
 * Checks the transient response body for a refusal code or definite context-overflow verdict.
 * Peeks a clone within a byte and time bound, leaving the original for quota and error handling.
 * "Too many tokens" alone is not enough here: a 5xx
 * "Too many tokens, please wait" is a throttle that the retry exists for.
 */
async function observeRetryBody(res: Response, signal?: AbortSignal, checkOverflow = true, overloadBackoff?: "extended"): Promise<"overload" | "clear" | "refusal" | "overflow" | "inconclusive"> {
  if ((res.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream")) return "inconclusive";
  try {
    const { text, complete } = await withPausedResponseHeaderDeadline(signal,
      () => peekBodyText(res, CONTEXT_OVERFLOW_PEEK_BYTES, CONTEXT_OVERFLOW_PEEK_MS, signal));
    const { refusalCode, explicitVeto } = replayRefusalBodyVerdict(text);
    if (refusalCode !== undefined) recordWireReplayRefusal(res, refusalCode);
    if (explicitVeto) requireClientReplayVeto(res);
    if (refusalCode !== undefined || explicitVeto) return "refusal";
    if (!complete) return "inconclusive";
    // A gateway may mislabel an SSE error. Match the decoder's CR, LF and CRLF line endings
    // and look for a data field even after comments, blank lines or ignored fields.
    if (text.trimStart().split(/\r\n|\r|\n/).some(line => sseFieldValue(line, "data") !== null)) return "inconclusive";
    if (checkOverflow && text.length > 0 && isDefiniteContextOverflow(res.status, text, retryContextOverflowMessage)) return "overflow";
    if (overloadBackoff === "extended" && text) {
      try {
        const error = JSON.parse(text)?.error;
        if (error?.code === "policy_capacity_unavailable" || (error && recognizedUpstreamError(error)?.httpStatus === 503)) {
          return "overload";
        }
      } catch {
        // A complete, unstructured body is still eligible for ordinary transient retry.
      }
    }
    return "clear";
  } catch {
    return "inconclusive";
  }
}

/** Honor wire vetoes; recovery callers can also require a conclusive body before authorizing a resend. */
export async function hasUpstreamReplayRefusal(
  response: Response, signal?: AbortSignal, options?: { requireCompleteBody?: boolean },
): Promise<boolean> {
  if (isAutomaticReplayBlocked(response)) return true;
  if (response.ok) return false;
  const verdict = await observeRetryBody(response, signal, false);
  if (verdict === "inconclusive" && options?.requireCompleteBody === true) {
    requireClientReplayVeto(response);
    return true;
  }
  return verdict === "refusal";
}

export function observedReplayRefusalCode(response: Response) {
  return wireReplayRefusals.get(response);
}

const OVERLOAD_BACKOFF_MS = [2_000, 5_000, 10_000, 20_000, 40_000] as const;

/**
 * fetchWithResetRetry plus the caller-selected transient-5xx policy, PRE-STREAM only.
 * A received HTTP error follows that policy; an ambiguous reset's non-replayable
 * verdict always stops it. The failed attempt's body is cancelled before the
 * retry; every returned response (ok, non-transient, aborted, slow, exhausted) keeps
 * its body intact. Honors Retry-After via retryBackoffDelayMs.
 *
 * A failed attempt slower than the slow budget is returned as-is (slow-502 shape);
 * `opts.attempts` is ONE total-send budget covering this layer and the inner reset layer
 * together, so it bounds the real number of upstream requests rather than multiplying.
 */
export async function fetchWithTransientRetry(
  doFetch: ReplayableFetch,
  opts: TransientRetryOptions = {},
): Promise<Response> {
  const budget = normalizeSendAttempts(opts.attempts, TRANSIENT_RETRY_MAX_ATTEMPTS);
  const slowAttemptMs = opts.slowAttemptMs ?? TRANSIENT_RETRY_SLOW_ATTEMPT_MS;
  const transientStatuses: number[] = [];
  // `attempts` is ONE total-send budget shared with the inner reset layer, not a per-layer
  // count. Forwarding it into every `fetchWithResetRetry` made the two multiply: with
  // `attempts: 3` the outer loop ran 3 transient rounds and each round independently retried
  // 3 connection resets, so a single call could emit 9 upstream sends — and 10 could emit 100.
  // That was harmless only because no caller passed `attempts`; the provider-level
  // `transientRetryOn5xx` policy is the first one that does, and multiplying load against an
  // already-failing provider is worse than not retrying at all.
  let sent = 0;
  let retainedResponse = opts.retryFrom;
  const adoptReplacement = (response: Response): Response => {
    if (retainedResponse && retainedResponse !== response) cancelResponseBodyBestEffort(retainedResponse);
    retainedResponse = undefined;
    return response;
  };
  let recovered = 0;
  const remainingLocal = () => budget - sent - recovered;
  const recoveryAdmission = retryRecoveryAdmission(() => remainingLocal() > 0, () => { recovered++; });
  const countedFetch: ReplayableFetch = (recovery) => {
    // Incremented BEFORE the await so a rejected send still consumes budget; counting only
    // successes would let a reset storm loop without bound.
    const reserveRetrySpend = retainedResponse !== undefined || sent > 0 && opts.reserveRetrySpend?.() === true;
    if (remaining() <= 0 || opts.onSendsConsumed?.beforeSend?.(reserveRetrySpend) === false) throw new SendBudgetExhaustedError(opts.destination ?? (opts.label ? errorDestinationLabel(opts.label) : undefined));
    sent += 1;
    const run = () => doFetch(recovery);
    return opts.onSendsConsumed?.execute ? opts.onSendsConsumed.execute(run, recoveryAdmission) : run();
  };
  // No floor. A spent budget hands the inner helper 0, which refuses rather than buying one
  // more send -- the loop condition alone was never enough, because every later recovery leg
  // called this helper again and the floor funded each of them.
  const remaining = () => Math.max(0, Math.min(remainingLocal(),
    opts.remainingSends?.() ?? Infinity, opts.onSendsConsumed?.remaining?.() ?? Infinity));
  // The inner reset layer now has its own `onSendsConsumed`, and these are the same physical
  // sends `countedFetch` already counts. Forwarding the reporter down the `remaining()` path
  // would report each of them twice, which is how a four-send cap becomes a two-send cap. One
  // send is counted once, by the outermost layer that owns the budget.
  const innerResetOptions = (): ResetRetryOptions => ({
    ...opts,
    attempts: remaining(),
    remainingSends: remaining,
    onSendsConsumed: undefined,
    // The offline wait belongs to the request's first send only (see below); later legs never wait.
    offlineWait: undefined,
  });
  // Reported in `finally` rather than at each exit: this function returns from five places
  // and throws from one, and a caller sharing the budget across request legs must be told the
  // real count on every one of them.
  try {
  if (budget === 0) throw new SendBudgetExhaustedError(opts.destination ?? (opts.label ? errorDestinationLabel(opts.label) : undefined));
  let attemptStart = Date.now();
  // Time spent waiting for the network to return is not part of the resend's own attempt.
  const offlineWait = opts.offlineWait;
  let res = adoptReplacement(await fetchWithResetRetry(countedFetch, {
    ...innerResetOptions(),
    ...(offlineWait ? { offlineWait: async (error: unknown, signal?: AbortSignal) => {
      const resumed = await offlineWait(error, signal);
      if (resumed) attemptStart = Date.now();
      return resumed;
    } } : {}),
  }));
  let consecutiveOverloads = 0;
  for (let attempt = 0; ; attempt++) {
    // The 5xx ladder does not retry 429 itself, but outer same-key and pool recovery
    // still need the wire verdict, including on the last physical send in this ladder.
    if (res.status === 429) {
      await hasUpstreamReplayRefusal(res, opts.abortSignal, { requireCompleteBody: opts.replaySafe !== true });
      return res;
    }
    // A non-replayable gateway status was settled after the request body had already left
    // for the origin; retrying it here is the automatic resend the marker exists to forbid.
    // An upstream that answers with the exact `x-should-retry: false` verdict has said the same
    // thing about its own failure, so the ladder stops and hands the response back untouched.
    if (!isTransientUpstreamStatus(res.status) || isAutomaticReplayBlocked(res) || opts.abortSignal?.aborted) return res;
    // Later recovery owns its own budget. Give it the verdict even when this ladder has no send left.
    const canRetry = remaining() > 0 && (Date.now() - attemptStart <= slowAttemptMs || isAuthoritativePreOutputRefusal(res));
    const observation = await observeRetryBody(res, opts.abortSignal, true, opts.overloadBackoff);
    if (observation === "refusal" || observation === "overflow") return res;
    if (observation === "inconclusive" && opts.replaySafe !== true) {
      // An unread suffix can carry the refusal. Keep the real response for attribution and
      // require the same no-replay verdict from recovery loops and client delivery.
      requireClientReplayVeto(res);
      return res;
    }
    // Checked before cancelResponseBodyBestEffort so an already-aborted caller never receives
    // a response whose body we just cancelled.
    if (!canRetry || opts.abortSignal?.aborted) return res;
    const instructedDelay = retryAfterDelayMs(res.headers);
    // The deadline is the CALLER'S, not this module's default. Reading the constant directly
    // broke it in both directions: a caller with a 30s budget slept the full 45s an upstream
    // asked for, and a caller that could genuinely wait 120s was handed the error back for a
    // 90s instruction it was willing to honour.
    const waitDeadlineMs = opts.retryAfterCeilingMs ?? RETRY_AFTER_CEILING_MS;
    if (instructedDelay !== undefined && instructedDelay > waitDeadlineMs) {
      // Honouring the stated wait would park this request past the deadline it can commit
      // to, and sleeping only up to the deadline is a send the provider already said it will
      // refuse. End here instead: the caller receives the upstream answer with its
      // Retry-After intact and applies its own policy, exactly as on the direct path.
      return res;
    }
    const overloadBase = observation === "overload"
      ? OVERLOAD_BACKOFF_MS[Math.min(consecutiveOverloads, OVERLOAD_BACKOFF_MS.length - 1)] : undefined;
    consecutiveOverloads = observation === "overload" ? consecutiveOverloads + 1 : 0;
    const delay = retryBackoffDelayMs(overloadBase === undefined ? attempt : 0, {
      baseDelayMs: overloadBase ?? transientRetryBaseDelayMs,
      maxDelayMs: overloadBase ?? TRANSIENT_RETRY_MAX_DELAY_MS,
      retryAfterMs: instructedDelay,
      retryAfterIsLowerBound: true,
    });
    if (overloadBase !== undefined && delay > waitDeadlineMs) return res;
    console.warn(
      `[upstream-retry] transient ${res.status}${opts.label ? ` (${opts.label})` : ""} — retrying (${sent + recovered + 1}/${budget})`,
    );
    // Funded retries can lose spend admission during backoff. Keep the upstream refusal
    // readable until the replacement is admitted.
    if (opts.reserveRetrySpend?.()) {
      retainedResponse = await retainPacedRetryResponse(res, opts.abortSignal, opts.readRetryResponseBody);
    } else cancelResponseBodyBestEffort(res);
    await sleepWithAbort(delay, opts.abortSignal);
    attemptStart = Date.now();
    transientStatuses.push(res.status);
    try {
      res = adoptReplacement(await fetchWithResetRetry(countedFetch, innerResetOptions(), "transient-5xx"));
    } catch (err) {
      // Keep the prior 5xx evidence attached: the origin already responded, so
      // this rejection is not pre-connection and must not classify as neutral.
      // A budget refusal is not upstream evidence of anything and must stay recognisable.
      if (err instanceof SendBudgetExhaustedError) throw err;
      throw new UpstreamRetryEvidenceError(transientStatuses, err);
    }
  }
  } catch (err) {
    if (!(err instanceof SendBudgetExhaustedError) || !retainedResponse) throw err;
    const preceding = retainedResponse;
    retainedResponse = undefined;
    return preceding;
  } finally {
    if (retainedResponse) cancelResponseBodyBestEffort(retainedResponse);
    try { opts.onSendsConsumed?.(sent); } finally { opts.onSendsConsumed?.close?.(); }
  }
}

export type ProtocolSafeRefetch = (signal?: AbortSignal) => Promise<Response>;

/** A Responses SSE stream ended after only uncommitted protocol control frames. */
export class ProtocolPreOutputEof extends Error {
  constructor() {
    super("upstream Responses stream ended before output or a terminal event");
    this.name = "ProtocolPreOutputEof";
  }
}

export interface ProtocolSafeRefetchOptions extends ResetRetryOptions {
  /** The replacement must match the response contract already selected for the client. */
  acceptResponse?: (response: Response) => boolean;
  /** The caller can publish a terminal HTTP refusal or convert it to its stream protocol. */
  acceptTerminalRefusal?: boolean;
  /** Project a provider-specific terminal refusal when the shared replay evidence is absent. */
  projectTerminalRefusal?: (response: Response) => Promise<Response | undefined>;
  /**
   * Spend the logical request's allowance, immediately before the replacement send.
   *
   * Asked here and not earlier so a failure this helper would refuse on its own terms -- a
   * non-reset error, a cancelled caller, a spent send budget -- cannot drain the one
   * replacement a later ambiguous reset was entitled to. False refuses the replacement.
   */
  authorize?: () => boolean;
}

/**
 * Attempt ONE caller-authorized replacement of a reset or pre-output EOF after the response head.
 *
 * The caller owns the proof that nothing was observed -- it comes from protocol inspection,
 * not from this module -- and owns the physical-send budget. What lives here is the part that
 * is easy to get wrong: a replacement is only usable if it is a fresh, unlocked, unread body
 * that matches the contract already promised to the client. A caller that can encode a terminal
 * refusal can also receive that HTTP response with its original evidence intact.
 */
export async function refetchAfterProtocolSafeReset(
  doFetch: ProtocolSafeRefetch,
  err: unknown,
  opts: ProtocolSafeRefetchOptions = {},
): Promise<Response | null> {
  if ((!isConnectionResetError(err) && !(err instanceof ProtocolPreOutputEof))
    || opts.abortSignal?.aborted || opts.attempts === 0) return null;
  const label = opts.label
    ? " (" + redactSecretString(opts.label).replace(/[\r\n\u0000-\u001f\u007f]/g, "").slice(0, 128) + ")"
    : "";
  const failure = err instanceof ProtocolPreOutputEof ? "pre-output stream EOF" : "pre-output stream reset";
  if (opts.authorize && !opts.authorize()) {
    console.warn("[upstream-retry] " + failure + " replacement refused" + label + "; preserving original stream");
    return null;
  }
  let replacement: Response;
  try {
    replacement = await doFetch(opts.abortSignal);
  } catch {
    console.warn("[upstream-retry] protocol-safe refetch failed" + label + "; preserving original stream error");
    return null;
  }
  const body = replacement.body;
  const fresh = !replacement.bodyUsed && !body?.locked;
  if (opts.acceptTerminalRefusal && replacement.status >= 400 && fresh && !opts.abortSignal?.aborted) {
    const terminal = await hasUpstreamReplayRefusal(replacement, opts.abortSignal);
    if (!opts.abortSignal?.aborted) {
      if (terminal) return replacement;
      const refusal = await opts.projectTerminalRefusal?.(replacement);
      if (refusal && !opts.abortSignal?.aborted) return refusal;
    }
  }
  let accepted = !opts.abortSignal?.aborted && replacement.ok && body !== null
    && fresh && !isNonReplayableResponse(replacement);
  try { if (accepted && opts.acceptResponse) accepted = opts.acceptResponse(replacement); }
  catch { accepted = false; }
  if (!accepted || opts.abortSignal?.aborted || body?.locked) {
    cancelResponseBodyBestEffort(replacement);
    console.warn("[upstream-retry] protocol-safe refetch rejected" + label + "; preserving original stream error");
    return null;
  }
  console.warn("[upstream-retry] " + failure + label + "; using one replacement stream");
  return replacement;
}

/**
 * Wrap a streamed body so a reset that arrives before the downstream reader has consumed a single
 * byte swaps in ONE replacement body.
 *
 * The zero-byte gate is the whole reason this wrapper exists: the caller observed nothing, which is
 * the stage where a replacement may even be considered. Every other question -- whether the operator
 * granted one, whether the request is replayable, whether the replacement is a fresh unlocked body
 * that matches the contract already promised to the client -- belongs to
 * {@link refetchAfterProtocolSafeReset}. Delegating rather than re-deciding is what keeps the chat
 * lane from drifting away from the one the Responses stream already uses.
 *
 * Partial output is never masked: once a byte has reached the caller, the original failure stands.
 */
export function wrapWithZeroOutputRefetch(
  body: ReadableStream<Uint8Array>,
  doFetch: ProtocolSafeRefetch,
  // `authorize` is optional on the shared options but required here: a zero-output replacement
  // is always a post-header resend, so every caller must name the gate that weighs it.
  opts: ProtocolSafeRefetchOptions & { authorize: () => boolean },
): ReadableStream<Uint8Array> {
  let reader = body.getReader();
  let bytesRead = 0;
  let retried = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          bytesRead += value.byteLength;
          controller.enqueue(value);
          return;
        } catch (err) {
          if (!retried && bytesRead === 0 && !opts.abortSignal?.aborted) {
            retried = true;
            const replacement = await refetchAfterProtocolSafeReset(doFetch, err, { ...opts, authorize: opts.authorize });
            if (replacement?.body) {
              try { void reader.cancel().catch(() => {}); } catch { /* broken reader; the replacement won */ }
              reader = replacement.body.getReader();
              continue;
            }
          }
          try { controller.error(err); } catch { /* already torn down */ }
          return;
        }
      }
    },
    cancel(reason) {
      try { void reader.cancel(reason).catch(() => {}); } catch { /* already torn down */ }
    },
  });
}
