import { randomUUID } from "node:crypto";
import { fetchBoundLinkRelay, LinkRelayAuthenticationError, LinkRelayAuthTimeoutError } from "./link-relay-transport";
import { linkAuthNegotiation } from "./link-auth-negotiation";
import { homeUnreachableBody } from "./home-unreachable";
import {
  boundedRelayResponseStream,
  filterRelayHeaders,
  headersWithinLimit,
  validateHubRelayRequestHeaders,
} from "./hub-relay";
import type { LinkDiagnosticRecord, LinkDiagnosticSink } from "../link/diagnostics";
import { linkRouteAllowed, UPSTREAM_ACCOUNT_PATH } from "../link/routes";
import { LINK_RELAY_AUTH_FAILED_CODE, LINK_RELAY_RESPONSE_CANCEL_HEADER, LINK_RELAY_PERSISTENT_HEADER, LINK_RELAY_PERSISTENT_PROOF_HEADER } from "../link/relay-auth";
import { isLinkPort } from "../link/ports";
import { resolveInboundBodyLimitBytes } from "../server/request-decompress";
import type { LinkTrafficBook } from "../link/traffic";
import { LINK_REQUEST_ZSTD_FEATURE } from "../link/request-compression";
import { linkHomeAcceptsRequestZstd } from "./link-home-features";
import {
  chooseLinkBody, compressLinkBody, linkRequestCompressible, linkRequestPrepareBudget, readDeclaredBody, type LinkBodyCompressor,
  type PreparedLinkBody,
} from "./link-request-compression";
import type { InboundBodyBudget } from "../server/inbound-body-budget";
import { linkChildRelayWaitObserver } from "./link-websocket-limits";
import {
  REPLAY_REFUSAL_MESSAGE,
  replayRefusalClientHeaders,
  replayRefusedStatus,
  retainReplayRefusal,
  type ReplayRefusalCode,
  UPSTREAM_RESPONSE_REFUSED_CODE,
  UPSTREAM_RESET_REPLAY_REFUSED_CODE,
} from "../lib/upstream-retry";

export interface LinkRelayTarget {
  tunnelPort: number;
  linkId?: string;
  apiKeyId?: string;
  /**
   * The stored link key. The relay sends it in place of every caller credential, so the Home
   * admits the request as this link and serves it with its own accounts.
   */
  admissionKey: string;
}

export interface LinkRelayClock {
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
}

/** A fresh admission verdict plus optional diagnostic evidence; metadata never grants admission. */
export interface LinkAdmissionResult {
  kind: "match" | "mismatch" | "lookup_error" | "deadline" | "stale" | "identity_unknown" | "identity_mismatch" | "unavailable";
  elapsedMs?: number;
  generation?: number;
  state?: string;
  checkId?: string;
}

/**
 * The Child's tunnel as the relay sees it (the client link supervisor implements it). A request
 * waits on it only while the tunnel is being (re)established. Every relayed fetch waits for a
 * fresh bounded asynchronous ownership proof, including after a reconnect or refused retry.
 */
export interface LinkTunnelGate {
  /** Admission and its evidence are returned together; only match permits a fetch. */
  connected(context?: { requestId?: string }): LinkAdmissionResult | Promise<LinkAdmissionResult>;
  /** True while the tunnel is connecting or reconnecting. */
  pending(): boolean;
  /**
   * Resolves true once the tunnel is connected, and false after `timeoutMs`, when `signal` aborts,
   * when the tunnel stops being re-established (failed or stopped), or when too many requests wait.
   */
  waitForConnected(timeoutMs: number, signal?: AbortSignal): Promise<boolean>;
  /**
   * Optional: `listener` runs once, synchronously, when the gate's owner starts stopping, before the
   * tunnel goes away: the supervisor's stop(), or the link ending (its sidecar gone, naming another link,
   * or the connected link id unreadable for several checks in a row) before the runtime recycles. The link
   * WebSocket drains its sockets here.
   */
  onStopping?(listener: () => void): void;
}

/**
 * The gate for a Home-initiated link. The Home runs `ssh -R` and owns the forward, so the Child
 * has no tunnel supervisor and no local SSH process whose socket it could prove. This gate keeps
 * the absence of local process ownership proof for that link only. The data transport still
 * authenticates its physical connection; this gate never holds a reconnect. Child-initiated links keep their
 * supervisor, and a relay with no gate at all still refuses every request.
 */
export const HOME_INITIATED_LINK_TUNNEL: LinkTunnelGate = {
  connected: () => ({ kind: "match" }),
  pending: () => false,
  waitForConnected: async () => false,
};

export interface LinkRelayDeps {
  diagnostic?: LinkDiagnosticSink;
  /** Trusted complete-send test seam. Production always uses the connection-bound transport. */
  fetchImpl?: typeof fetch;
  clock?: LinkRelayClock;
  /** Time allowed for the Home's response headers; a caller abort still ends the wait sooner. */
  headerTimeoutMs?: number;
  sseIdleTimeoutMs?: number;
  /** Byte cap for the streamed request body and for a non-SSE response body. */
  bodyLimitBytes?: number;
  /** The Child's tunnel; without positive connected proof a request is refused. */
  tunnel?: LinkTunnelGate;
  /** The longest a request waits for a reconnecting tunnel, from its first wait. */
  holdMs?: number;
  now?: () => number;
  /**
   * The route table this relay enforces. Defaults to the data-plane table; only the Child's
   * authenticated management relay passes the read-only management table (#6957).
   */
  routeAllowed?: (url: URL, req: Request) => boolean;
  /** Where the link transport counts the bodies it carries; this process's Child book by default. */
  traffic?: LinkTrafficBook;
  /**
   * Per-body zstd toward the Home (#3023). On by default; it applies only when the Home named
   * `link-request-zstd/1` on its last verified answer and again on the connection carrying the body.
   * Test seams: the compressor and the Home's last answer.
   */
  requestCompression?: { enabled?: boolean; compress?: LinkBodyCompressor; homeAccepts?: (linkId: string) => boolean; budget?: InboundBodyBudget };
}

export const LINK_RELAY_RETRY_AFTER_SECONDS = 1;
export const LINK_RELAY_SSE_IDLE_TIMEOUT_MS = 300_000;
/**
 * The Home may hold a turn (remote compaction, a slow first byte) far past the management
 * relay's 15 s, so the data plane waits for response headers as long as its SSE idle limit.
 */
export const LINK_RELAY_HEADER_TIMEOUT_MS = 300_000;
/** The data-plane default: the same inbound limit a standalone listener admits. */
export const LINK_RELAY_BODY_MAX_BYTES = resolveInboundBodyLimitBytes(undefined);
/**
 * How long a request waits for a tunnel that is connecting or reconnecting (right after the
 * restart into a Child, after sleep, after an ssh exit) before it is answered 503. Codex's own
 * retries cover only a few seconds.
 */
export const LINK_RELAY_HOLD_MS = 15_000;

const defaultClock: LinkRelayClock = {
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
};
const REQUEST_OMITTED_HEADERS = new Set(["content-length", "host", LINK_RELAY_RESPONSE_CANCEL_HEADER, LINK_RELAY_PERSISTENT_HEADER, LINK_RELAY_PERSISTENT_PROOF_HEADER]);
const RESPONSE_OMITTED_HEADERS = new Set(["content-encoding", "content-length"]);
/**
 * Caller credentials never cross the tunnel. The Child's own ChatGPT or Anthropic credential
 * stays on the Child, and the Home sees exactly one admission: the link key.
 */
const CALLER_CREDENTIAL_HEADERS = [
  "authorization", "api-key", "x-api-key", "x-goog-api-key", "x-opencodex-api-key",
  "chatgpt-account-id", "cookie",
] as const;

function jsonError(status: number, error: string, retry = false): Response {
  const headers = retry ? { "Retry-After": String(LINK_RELAY_RETRY_AFTER_SECONDS) } : undefined;
  return Response.json({ error }, { status, headers });
}

/** A retryable 503 for a Home this Child cannot reach (OCX-11 `home_unreachable`). */
function homeUnreachable(target: LinkRelayTarget, error: string): Response {
  // An unanswered recheck cannot lift a prior authenticated refusal and enable local fallback.
  if (target.linkId && target.apiKeyId && linkAuthNegotiation.refused(target.linkId, target.apiKeyId)) {
    return relayAuthenticationFailed("unsupported required link capability");
  }
  return Response.json(homeUnreachableBody(error), {
    status: 503,
    headers: { "Retry-After": String(LINK_RELAY_RETRY_AFTER_SECONDS) },
  });
}

/**
 * The peer answered but the connection-bound relay authentication failed. That is not a Home
 * outage (an unrecognized protocol needs an upgrade or a re-link), so it must never read as
 * `home_unreachable`, which GOAT's device-local fallback keys on. The status and Retry-After it
 * carried before OCX-11 are kept: a lost bound socket can succeed on a fresh connection.
 */
export { LINK_RELAY_AUTH_FAILED_CODE };

export function relayAuthenticationFailed(error: string): Response {
  return Response.json({ error, code: LINK_RELAY_AUTH_FAILED_CODE }, {
    status: 503,
    headers: { "Retry-After": String(LINK_RELAY_RETRY_AFTER_SECONDS) },
  });
}

/**
 * The fetch seam may already have carried the turn to Home when it failed ambiguously. A
 * `home_unreachable` verdict there is a false "nothing was sent": GOAT's device-local
 * fallback and a combo hop both key on that code, and either would dispatch the same turn
 * to a second target while the first may still be running. The answer restates the
 * replay refusal contract instead — the client status and corresponding retry directive,
 * a non-replayable code that
 * survives JSON re-wrapping, and the in-process markers for relay-internal re-wraps.
 */
function linkReplayRefusal(code: ReplayRefusalCode): Response {
  const response = new Response(JSON.stringify({ error: {
    type: "upstream_error",
    code,
    message: REPLAY_REFUSAL_MESSAGE,
  } }), {
    status: replayRefusedStatus(code),
    headers: { "content-type": "application/json", ...replayRefusalClientHeaders(code) },
  });
  return retainReplayRefusal(response);
}

/** Preserve path/query on a fixed IPv4 loopback origin; throw when the tunnel port is invalid. */
export function linkRelayDestination(url: URL, target: Pick<LinkRelayTarget, "tunnelPort">): string {
  if (!isLinkPort(target.tunnelPort)) {
    throw new RangeError("invalid link tunnel port");
  }
  return `http://127.0.0.1:${target.tunnelPort}${url.pathname}${url.search}`;
}

/**
 * The caller's headers for the framing check. The listener's HTTP parser has already de-chunked
 * the body, and the relay re-frames it from the stream, so a lone `Transfer-Encoding: chunked`
 * with no Content-Length is admitted, as a standalone admits it. Any other Transfer-Encoding, or
 * one next to a Content-Length, stays in the list and is refused as ambiguous framing.
 */
function linkFramingHeaders(source: Headers): Array<[string, string]> {
  const raw = [...source];
  const transferEncoding = source.get("transfer-encoding");
  if (transferEncoding === null || transferEncoding.trim().toLowerCase() !== "chunked" || source.has("content-length")) return raw;
  return raw.filter(([name]) => name.toLowerCase() !== "transfer-encoding");
}

/**
 * The headers sent to the Home: hop-by-hop, Connection-nominated and caller credential headers
 * dropped, then the link key attached. `GET /v1/usage` admits only the dedicated header; every
 * other link route takes the key as a Bearer, the same wire an `env_key` Codex config sent.
 */
export function forwardLinkRequestHeaders(source: Headers, admissionKey: string, pathname: string): Headers {
  const validation = validateHubRelayRequestHeaders(linkFramingHeaders(source));
  if (!validation.ok) return new Headers();
  return linkRequestHeaders(source, admissionKey, pathname, validation.connectionNamed);
}

/** The handshake headers of Codex's own upgrade, which the Home leg replaces with its own (link-ws-transport.ts). */
const UPGRADE_HANDSHAKE_HEADERS = ["connection", "upgrade", "origin", "sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions", "sec-websocket-protocol"];

/**
 * The headers a link WebSocket's upgrade sends to the Home: Codex's headers without its handshake, then
 * the same filter an HTTP request gets (hop-by-hop, Connection-nominated and caller credentials dropped)
 * and the link key as a Bearer. Null when the rest would be refused as malformed or too large.
 */
export function forwardLinkUpgradeHeaders(source: Headers, admissionKey: string): Headers | null {
  const connectionNamed = new Set((source.get("connection") ?? "").split(",").map(token => token.trim().toLowerCase()).filter(Boolean));
  const rest = new Headers(source);
  for (const name of UPGRADE_HANDSHAKE_HEADERS) rest.delete(name);
  const validation = validateHubRelayRequestHeaders(linkFramingHeaders(rest));
  if (!validation.ok) return null;
  const headers = linkRequestHeaders(rest, admissionKey, "/v1/responses", new Set([...validation.connectionNamed, ...connectionNamed]));
  return headersWithinLimit(headers) ? headers : null;
}

function linkRequestHeaders(
  source: Headers,
  admissionKey: string,
  pathname: string,
  connectionNamed: ReadonlySet<string>,
): Headers {
  const omitted = new Set<string>([...REQUEST_OMITTED_HEADERS, ...CALLER_CREDENTIAL_HEADERS, ...connectionNamed]);
  const headers = filterRelayHeaders(source, undefined, omitted);
  if (pathname === "/v1/usage" || pathname === UPSTREAM_ACCOUNT_PATH) headers.set("x-opencodex-api-key", admissionKey);
  else headers.set("authorization", `Bearer ${admissionKey}`);
  return headers;
}

/** Drop hop-by-hop and stale length/encoding headers before exposing the decoded response. */
export function sanitizeLinkResponseHeaders(source: Headers): Headers {
  const connectionNamed = new Set((source.get("connection") ?? "")
    .split(",").map(value => value.trim().toLowerCase()).filter(Boolean));
  return filterRelayHeaders(source, undefined, new Set([...RESPONSE_OMITTED_HEADERS, ...connectionNamed]));
}

function isSse(headers: Headers): boolean {
  return headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() === "text/event-stream";
}

function positive(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

/**
 * The caller's body streamed through unchanged while its bytes are counted. Nothing is
 * buffered: each chunk goes to the upstream as it arrives, and crossing `limit` errors the
 * stream, which fails the upstream fetch.
 */
function byteCappedRequestBody(
  body: ReadableStream<Uint8Array>,
  limit: number,
  onOverflow: () => void,
  onCancel: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let bytes = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) {
          controller.close();
          return;
        }
        bytes += next.value.byteLength;
        if (bytes > limit) {
          const error = new RangeError("link relay request body too large");
          onOverflow();
          try { await reader.cancel(error); } catch { /* best effort */ }
          controller.error(error);
          return;
        }
        controller.enqueue(next.value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel(reason) {
      onCancel();
      try { await reader.cancel(reason); } catch { /* best effort */ }
    },
  });
}

/**
 * The connection itself was refused: nothing reached the Home, so the request may be sent again.
 * Any other failure (a reset, a timeout, an error after the body started) may have reached it.
 */
function connectionRefused(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ConnectionRefused" || code === "ECONNREFUSED";
}

function idleBoundedStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  clock: LinkRelayClock,
  idleTimeoutMs: number,
  onIdle: () => void,
  cleanup: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  let closed = false;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
  const clearIdleTimer = () => {
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
  };
  const finish = () => {
    if (finished) return;
    finished = true;
    clearIdleTimer();
    signal.removeEventListener("abort", onAbort);
    cleanup();
    try { reader.releaseLock(); } catch { /* a pending read may still own it */ }
  };
  const close = () => {
    if (closed) return;
    closed = true;
    try { controllerRef?.close(); } catch { /* the consumer may have cancelled */ }
  };
  const cancelUpstream = (reason: unknown, closeResponse: boolean) => {
    if (finished) return;
    clearIdleTimer();
    try {
      void reader.cancel(reason).catch(() => undefined).finally(() => {
        finish();
        if (closeResponse) close();
      });
    } catch {
      finish();
      if (closeResponse) close();
    }
  };
  const onAbort = () => cancelUpstream(signal.reason, true);
  const armIdleTimer = () => {
    clearIdleTimer();
    timer = clock.setTimeout(() => {
      onIdle();
      cancelUpstream(new DOMException("link relay SSE idle timeout", "TimeoutError"), true);
    }, idleTimeoutMs);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      if (signal.aborted) onAbort();
      else armIdleTimer();
    },
    async pull(controller) {
      if (closed) return;
      try {
        const next = await reader.read();
        if (next.done) {
          finish();
          closed = true;
          controller.close();
          return;
        }
        if (next.value.byteLength > 0) armIdleTimer();
        controller.enqueue(next.value);
      } catch (error) {
        finish();
        if (!closed) {
          closed = true;
          controller.error(error);
        }
      }
    },
    async cancel(reason) {
      cancelUpstream(reason, false);
    },
  });
}

/**
 * Test-only (link-websocket-limits.ts): the relayed body passed through unchanged, with the observer told from each
 * chunk handed over until the reader asks again, and when the body ends, errors or is cancelled. A high-water mark of 0
 * means it reads only when the reader does, so the wait it reports is the reader's. `ended` runs from the relay's own
 * cleanup, so a relay that ends underneath a reader holding a chunk (a caller abort, the SSE idle limit) stops being
 * reported as waiting at once and is never reported again. The signal follows the relay's own lifetime: a Home
 * failure the relay has not read yet (its read-ahead chunk is queued and nothing reads the Home) keeps it reported as
 * waiting, as the Home's signal does, because the relay still holds that chunk and its request until its next read, a
 * reader cancel, a caller abort or (SSE) the idle limit ends it. Used only while a test sets an observer.
 */
function waitObservation(observer: (waiting: boolean) => void) {
  let waiting = false;
  let ended = false;
  const tell = (value: boolean): void => {
    if (waiting === value || (value && ended)) return;
    waiting = value;
    try { observer(value); } catch { /* a test observer never breaks the relay */ }
  };
  const end = (): void => { ended = true; tell(false); };
  const stream = (body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> => {
    const reader = body.getReader();
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        tell(false);
        try {
          const next = await reader.read();
          if (next.done) { controller.close(); return; }
          controller.enqueue(next.value);
          tell(true);
        } catch (error) {
          controller.error(error);
        }
      },
      async cancel(reason) {
        tell(false);
        try { await reader.cancel(reason); } catch { /* best effort */ }
      },
    }, { highWaterMark: 0 });
  };
  return { ended: end, stream };
}

/**
 * The fetch seam has no relay-auth answer, so a prepared body is chosen from the Home's last
 * recorded features, as the transport would choose it from this connection's.
 */
function seamInit(init: RequestInit, select: ((features: readonly string[] | null) => { body: Uint8Array<ArrayBuffer>; headers: Record<string, string> }) | undefined,
  linkId: string | undefined): RequestInit {
  if (!select) return init;
  const chosen = select(linkId && linkHomeAcceptsRequestZstd(linkId) ? [LINK_REQUEST_ZSTD_FEATURE] : null);
  const headers = new Headers(init.headers);
  for (const [name, value] of Object.entries(chosen.headers)) headers.set(name, value);
  return { ...init, headers, body: chosen.body };
}

/**
 * Admit an allowlisted route and stream it through the authenticated tunnel with bounded bodies.
 * Owner/auth preflight deadlines share one recovery attempt before data dispatch; an ambiguous
 * post-dispatch failure never earns that recovery. Diagnostic failures cannot change admission.
 */
export async function relayLinkDataRequest(
  req: Request,
  target: LinkRelayTarget,
  deps: LinkRelayDeps = {},
): Promise<Response> {
  const url = new URL(req.url);
  if (!(deps.routeAllowed ?? linkRouteAllowed)(url, req)) return jsonError(404, "not_found");
  let destination: string;
  try { destination = linkRelayDestination(url, target); } catch { return jsonError(404, "not_found"); }
  const validation = validateHubRelayRequestHeaders(linkFramingHeaders(req.headers));
  if (!validation.ok) return jsonError(400, "link relay request headers refused");

  const bodyLimit = positive(deps.bodyLimitBytes) ?? LINK_RELAY_BODY_MAX_BYTES;
  // The check admits at most one all-digit Content-Length, and Transfer-Encoding only as a lone
  // `chunked` without one; the byte cap below bounds a chunked body instead.
  const declaredLength = req.headers.get("content-length")?.trim() ?? null;
  if (declaredLength !== null && Number(declaredLength) > bodyLimit) {
    return jsonError(413, "link relay request body too large");
  }
  const headers = linkRequestHeaders(req.headers, target.admissionKey, url.pathname, validation.connectionNamed);
  if (!headersWithinLimit(headers)) {
    return jsonError(431, "link relay request headers too large");
  }

  const requestId = randomUUID();
  let admission: LinkAdmissionResult = { kind: "unavailable" };
  let recoveryAttempts = 0;
  const diagnostic = (event: LinkDiagnosticRecord["event"], outcome: LinkDiagnosticRecord["outcome"], elapsedMs?: number) => {
    try { deps.diagnostic?.({ event, outcome, requestId,
      checkId: admission.checkId, generation: admission.generation,
      state: admission.state, elapsedMs: admission.elapsedMs,
      ...(elapsedMs !== undefined ? { elapsedMs } : {}), attempt: recoveryAttempts }); }
    catch { /* diagnostics never alter admission */ }
  };
  const relayAbort = new AbortController();
  const clock = deps.clock ?? defaultClock;
  let headerTimer: ReturnType<typeof setTimeout> | undefined = clock.setTimeout(() => {
    headerTimer = undefined;
    relayAbort.abort(new DOMException("link relay header deadline", "TimeoutError"));
  }, positive(deps.headerTimeoutMs) ?? LINK_RELAY_HEADER_TIMEOUT_MS);
  const stopHeaderDeadline = () => {
    if (headerTimer !== undefined) clock.clearTimeout(headerTimer);
    headerTimer = undefined;
  };
  const onClientAbort = () => relayAbort.abort(req.signal.reason);
  req.signal.addEventListener("abort", onClientAbort, { once: true });
  let releasePrepared = () => {};
  const cleanup = () => {
    releasePrepared();
    stopHeaderDeadline();
    req.signal.removeEventListener("abort", onClientAbort);
  };
  if (req.signal.aborted) onClientAbort();

  // Per-body zstd (#3023): a compressible body for a Home that named the capability is read into
  // one buffer of its declared length (at most LINK_REQUEST_COMPRESSION_MAX_BYTES) and compressed
  // once; every other body streams exactly as before.
  const compression = deps.requestCompression;
  let prepared: PreparedLinkBody | null = null;
  // A shared allowance bounds the bodies held at once; without room now, the body streams unchanged.
  const lease = compression?.enabled !== false && target.linkId && declaredLength !== null && Number(declaredLength) <= bodyLimit
    && linkRequestCompressible(url, req, declaredLength) && (compression?.homeAccepts ?? linkHomeAcceptsRequestZstd)(target.linkId)
    ? await (compression?.budget ?? linkRequestPrepareBudget).acquire(2 * Number(declaredLength), relayAbort.signal, 0).catch(() => null)
    : null;
  releasePrepared = () => { lease?.release(); };
  // The allowance covers the prepared bytes for as long as anything here can still send them: until
  // the Home answered (a refused or timed-out preflight sends them again) and the transport settled
  // the upload. Then the references go with the charge.
  let uploadSettled = false, answered = false;
  const releaseWhenSent = () => {
    if (!uploadSettled || !answered) return;
    prepared = null;
    releasePrepared();
  };
  if (lease) {
    let raw: Uint8Array<ArrayBuffer>;
    try {
      raw = await readDeclaredBody(req.body!, Number(declaredLength), relayAbort.signal);
    } catch {
      cleanup();
      // An aborted caller or the header deadline: the same answer a wait for the tunnel ends with.
      return relayAbort.signal.aborted ? homeUnreachable(target, "link tunnel unavailable") : jsonError(400, "link relay request body unreadable");
    }
    prepared = { raw, zstd: await compressLinkBody(raw, compression?.compress) };
  }
  let bodyOverflow = false;
  let bodyCancelled = false;
  const body = prepared || req.method === "GET" || req.method === "HEAD" || !req.body
    ? null
    : byteCappedRequestBody(req.body, bodyLimit, () => { bodyOverflow = true; }, () => { bodyCancelled = true; });
  // A streamed body keeps the caller's Content-Length, so the Home sees the same framing a
  // buffered body produced instead of a chunked upload.
  if (body && declaredLength !== null) headers.set("content-length", declaredLength);
  if (prepared) headers.set("content-length", String(prepared.raw.byteLength));

  // The hold: only while the tunnel is connecting or reconnecting, and at most `holdMs` from the
  // first wait. A positive connected verdict is required again before every fetch.
  const tunnel = deps.tunnel;
  let holdUntil: number | undefined;
  const holdForTunnel = async (gate: LinkTunnelGate): Promise<boolean> => {
    const clockNow = deps.now ?? Date.now;
    const now = clockNow();
    holdUntil ??= now + (positive(deps.holdMs) ?? LINK_RELAY_HOLD_MS);
    const remaining = holdUntil - now;
    return remaining > 0 && await gate.waitForConnected(remaining, relayAbort.signal);
  };
  const tunnelUnavailable = async (
    reason: LinkDiagnosticRecord["outcome"] = admission.kind === "match" ? "unavailable" : admission.kind,
    message = "link tunnel unavailable",
    elapsedMs?: number,
    dispatched = false,
  ): Promise<Response> => {
    diagnostic("relay_failure", relayAbort.signal.aborted
      ? req.signal.aborted ? "client_abort" : "header_timeout" : reason, elapsedMs);
    cleanup();
    try { await body?.cancel(); } catch { /* best effort */ }
    // dispatched marks the failures that can no longer prove nothing reached Home: a
    // home_unreachable label would authorize a second send of a possibly-running turn,
    // so the ambiguous failure settles as the shared non-replayable refusal instead.
    const response = dispatched
      ? linkReplayRefusal(reason === "transport_error" ? UPSTREAM_RESET_REPLAY_REFUSED_CODE : UPSTREAM_RESPONSE_REFUSED_CODE)
      : reason === "auth_failed" ? relayAuthenticationFailed(message) : homeUnreachable(target, message);
    response.headers.set("x-opencodex-link-request-id", requestId);
    return response;
  };
  // A Home answer the relay refuses to carry (over a relay limit) is already-run work: a
  // retryable 5xx would send the same turn again, so it settles as the non-replayable refusal.
  const relayResponseRefusal = (): Response => {
    const refused = linkReplayRefusal(UPSTREAM_RESPONSE_REFUSED_CODE);
    refused.headers.set("x-opencodex-link-request-id", requestId);
    return refused;
  };
  const retryPreflight = (reason: "deadline" | "auth_timeout", elapsedMs?: number): boolean => {
    if (recoveryAttempts >= 1 || relayAbort.signal.aborted || bodyOverflow || bodyCancelled || body?.locked) return false;
    recoveryAttempts += 1;
    diagnostic("relay_retry", reason, elapsedMs);
    return true;
  };
  const checkConnected = async (): Promise<boolean> => {
    admission = tunnel ? await tunnel.connected({ requestId }) : { kind: "unavailable" };
    return admission.kind === "match";
  };
  const readyForFetch = async (): Promise<boolean> => {
    if (!tunnel || relayAbort.signal.aborted) return false;
    if (await checkConnected()) return !relayAbort.signal.aborted;
    // No fetch or body read has occurred. A deadline proves neither a foreign owner nor a
    // broken SSH process: give this request one fresh proof, without caching or restarting it.
    if (admission.kind === "deadline" && retryPreflight("deadline")) {
      if (await checkConnected()) return !relayAbort.signal.aborted;
    }
    return !relayAbort.signal.aborted && tunnel.pending() && await holdForTunnel(tunnel)
      && await checkConnected() && !relayAbort.signal.aborted;
  };

  let upstream: Response | undefined;
  // Only a method that can carry a turn may settle as an already-dispatched refusal.
  const unsafeMethod = req.method.toUpperCase() !== "GET" && req.method.toUpperCase() !== "HEAD";
  while (!upstream) {
    if (!await readyForFetch()) return await tunnelUnavailable();
    const fetchStartedAt = performance.now();
    let dataRequestStarted = deps.fetchImpl !== undefined;
    try {
      const init: RequestInit & { duplex?: "half" } = {
        method: req.method,
        headers,
        redirect: "manual",
        signal: relayAbort.signal,
        ...(body ? { body, duplex: "half" } : prepared ? { body: prepared.raw } : {}),
      };
      const selectBody = prepared ? (features: readonly string[] | null) => chooseLinkBody(prepared!, features) : undefined;
      upstream = await (deps.fetchImpl
        ? deps.fetchImpl(destination, seamInit(init, selectBody, target.linkId))
        : fetchBoundLinkRelay(target, destination, init, {
          onDataRequestStarted: () => { dataRequestStarted = true; },
          traffic: deps.traffic, ...(selectBody ? { selectBody, onBodySettled: () => { uploadSettled = true; releaseWhenSent(); } } : {}),
        }));
    } catch (error) {
      if (!dataRequestStarted && error instanceof LinkRelayAuthenticationError) {
        return await tunnelUnavailable("auth_failed", error.message);
      }
      if (bodyOverflow) {
        cleanup();
        return jsonError(413, "link relay request body too large");
      }
      if (error instanceof LinkRelayAuthTimeoutError) {
        // The transport certifies that only its credential-free challenge was sent. A new
        // iteration obtains a fresh ownership proof and a new authenticated physical socket.
        const elapsedMs = performance.now() - fetchStartedAt;
        if (retryPreflight("auth_timeout", elapsedMs)) continue;
        return await tunnelUnavailable("auth_timeout", "link tunnel unavailable", elapsedMs);
      }
      // A refused connection or failed credential-free challenge never carried the turn, so home_unreachable stays the honest verdict
      // whether or not this relay can still stream the body again; an untouched body can also go
      // again once the tunnel is back inside the same hold window. Anything else may already
      // have carried the turn: answering home_unreachable would authorize a second send to
      // another target while the first may still be running, so it settles as the replay refusal.
      // GET and HEAD carry no turn, so a failure there keeps the honest home_unreachable verdict.
      if (dataRequestStarted && unsafeMethod && !connectionRefused(error)) return await tunnelUnavailable("transport_error", "link tunnel unavailable", undefined, true);
      const resendable = body === null || (!body.locked && !bodyCancelled);
      if (!resendable || !tunnel || !tunnel.pending() || !await holdForTunnel(tunnel)) return await tunnelUnavailable("transport_error");
    }
  }
  // The fetch seam has no socket to wait for; the transport settles the upload itself.
  answered = true;
  if (deps.fetchImpl) uploadSettled = true;
  releaseWhenSent();
  if (relayAbort.signal.aborted) {
    try { await upstream.body?.cancel(); } catch { /* best effort */ }
    // The dispatch already resolved; the abort only closed the caller-facing exchange. A safe
    // method carried no turn, so it keeps the previous answer.
    return await tunnelUnavailable(undefined, undefined, undefined, unsafeMethod);
  }

  const sse = isSse(upstream.headers);
  const responseHeaders = sanitizeLinkResponseHeaders(upstream.headers);
  if (!headersWithinLimit(responseHeaders)) {
    cleanup();
    try { await upstream.body?.cancel(); } catch { /* best effort */ }
    // The Home answered, so an unsafe turn already ran: a retryable 5xx would send it again.
    return unsafeMethod ? relayResponseRefusal() : jsonError(502, "link relay response headers too large");
  }
  const responseLength = upstream.headers.get("content-length");
  if (!sse && responseLength !== null && (!/^\d+$/.test(responseLength)
    || Number(responseLength) > bodyLimit)) {
    cleanup();
    try { await upstream.body?.cancel(); } catch { /* best effort */ }
    // The Home answered, so an unsafe turn already ran: a retryable 5xx would send it again.
    return unsafeMethod ? relayResponseRefusal() : jsonError(502, "link relay response body too large");
  }
  if (recoveryAttempts > 0 && upstream.ok) diagnostic("relay_recovered", "recovered");
  if (req.method === "HEAD" || !upstream.body) {
    cleanup();
    try { await upstream.body?.cancel(); } catch { /* best effort */ }
    return new Response(null, { status: upstream.status, statusText: upstream.statusText, headers: responseHeaders });
  }

  // The header deadline ends once a response exists. The body owns cleanup after that.
  stopHeaderDeadline();
  const waitObserver = linkChildRelayWaitObserver();
  const observed = waitObserver ? waitObservation(waitObserver) : null;
  const bodyCleanup = observed ? () => { observed.ended(); cleanup(); } : cleanup;
  const responseBody = sse
    ? idleBoundedStream(upstream.body, relayAbort.signal, clock,
      deps.sseIdleTimeoutMs ?? LINK_RELAY_SSE_IDLE_TIMEOUT_MS, () => relayAbort.abort(new DOMException("link relay SSE idle timeout", "TimeoutError")), bodyCleanup)
    : boundedRelayResponseStream(upstream.body, bodyLimit, relayAbort.signal, bodyCleanup);
  return new Response(observed ? observed.stream(responseBody) : responseBody,
    { status: upstream.status, statusText: upstream.statusText, headers: responseHeaders });
}
