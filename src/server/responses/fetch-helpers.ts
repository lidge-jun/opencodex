import { preSend } from "./pre-send";
import { slimOutboundCodexHistory } from "./history-slim";
import type { PhysicalSendRecovery } from "../../lib/request-execution-budget";
import type { NativeResponseControl } from "./native-response-control";
import { codexWsCallerKey, codexWsIncrementalUploadEnabled } from "./codex-ws-incremental";
import { PROVIDER_HEADER_DEADLINE as HEADER_DEADLINE, type ProviderHeaderDeadline as HeaderDeadline } from "../../lib/provider-admission-wait";
import type { CodexWsPreOutputRefusalHold } from "./codex-ws-wire";
import type { Server } from "bun";
import {
  CodexWsCooldownTurn,
  codexWsUpstreamFetch,
  currentBunRuntimeIdentity,
  shouldUseCodexWsUpstream,
  type BunRuntimeGateInput,
} from "./ws-upstream";
import type { OcxProviderConfig } from "../../types";
import type { WsData } from "../ws-bridge";
import {
  requestPacingMaxConcurrentRequests,
  sendTrackingRequestSlot,
  trackProviderRequestSlotBody,
  waitForProviderRequestSlot,
  type ProviderRequestSlot,
} from "../../providers/request-pacing";
import { withUpstreamHttpVersion } from "../../lib/upstream-http-version";
import { providerTlsFetch } from "../../lib/provider-tls-profile";
import { inheritPassiveKeyProof, markPassiveKeyTransparent } from "../../lib/passive-key-fetch-proof";
import type { CodexWsQuotaObserver } from "./codex-ws-metadata";
import { configuredOutboundFetch } from "../../lib/proxy-env";
import { hasUpstreamRewriters, isLoopbackUrl, rewriteUpstream } from "../../plugins/upstream-hooks";
import {
  describeProviderEgressForLog,
  bindProviderSocketRoute,
  markEgressTransparentExecutor,
  providerEgressSendInit,
  providerEgressIsExplicit,
  resolveProviderEgress,
  type PoolAccountRoute,
  type ProviderEgressBinding,
} from "../../lib/provider-egress";
import { redactSecretString } from "../../lib/redact";
import { inheritTlsContextProof, isTlsContextTransparentExecutor, markTlsContextTransparentExecutor } from "../../lib/tls-context-proof";
import { outboundCredentials } from "../../lib/outbound-credential-registry";
import { replayRefusalResponse } from "../../lib/upstream-retry";
import { compressUpstreamRequestBody, isCanonicalCodexResponsesUrl, prepareNanoGptRequestBody, type PreparedUpstreamBody } from "./request-compression";
import { attemptBodyEncoding, sentBodyBytes, wireElapsedMs } from "../../usage/attempt-wire";
import { markAttemptWire } from "./attempt-wire-marks";
import { redeemOutboundTurnState, TURN_STATE_BINDING_INIT, turnStateBinding } from "../turn-state-handles";
import { EXECUTOR_PHYSICAL_SEND_RECEIPT, inheritAdapterSupportExecutor, isPhysicalSendReceiptExecutor, markPhysicalSendReceiptExecutor, registerAdapterSupportExecutor } from "../../lib/executor-physical-send-receipt";
import { assertSendAdmission, assertTurnReplayAdmission } from "./send-admission";
import { currentTurnReplayState } from "../../lib/turn-replay-gate";
import { observeTurnReplayReceipt } from "../../lib/turn-replay-receipt";

export { withUpstreamHttpVersion };

const egressWebsocketDowngradeWarned = new Set<string>();
/** A provider name is configuration-controlled, so the notice set is bounded like any cache. */
const EGRESS_DOWNGRADE_NOTICE_LIMIT = 64;
const pacingWebsocketDowngradeWarned = new Set<string>();
/**
 * Marks an init whose provider egress route an outer physical-send boundary already decided.
 *
 * Own symbol keys survive object spread, so the mark travels through the rebuild a
 * `dispatchOverride` performs, and an unknown symbol on a `RequestInit` is inert at the wire.
 */
const EGRESS_DECIDED = Symbol.for("opencodex.provider-egress.decided");
const UPSTREAM_REWRITTEN = Symbol.for("opencodex.plugins.upstream-rewritten");
// Survives queued credential rebuilds and executor replacement without importing budget owners.
const PHYSICAL_DISPATCH = Symbol.for("opencodex.physical-dispatch");
// Independent of the pre-send receipt: a locally failed WS create does not count as a wire send.
const HTTP_WIRE_SEND = Symbol("http-wire-send");
// Final destination and headers after plugin rewrites and queued rebuilds, for observers that
// must attribute a response to the credential that actually reached the wire.
const PHYSICAL_SEND_OBSERVER = Symbol.for("opencodex.physical-send-observer");
const PHYSICAL_SEND_GUARD = Symbol.for("opencodex.physical-send-guard");
/** Bytes one attempt compressed before its admission checks. The final send takes them once. */
const PREPARED_BODY = Symbol("opencodex.prepared-request-body");
export type PhysicalHeaderGuard = ((headers: Headers) => void) & {
  /** Recheck credential-bound authority with the final headers, after transport rewrites. */
  finalCredentials?: (headers: Headers) => void;
};
export type AccountAutoPauseObserver = ((response: Response) => Promise<Response>) & {
  physical?: (sameDestination: boolean, headers: Headers, destination: string) => void;
};
/** Init fragment that reports the final send of the observer's attempt; empty when nothing observes. */
export function physicalSendObserverInit(observer: AccountAutoPauseObserver | undefined, target: string, onPhysicalSend?: () => void,
  onFinalSend?: (sameDestination: boolean, headers: Headers) => void): Record<symbol, unknown> {
  const physical = observer?.physical;
  let noted = false;
  return physical || onPhysicalSend || onFinalSend ? { [PHYSICAL_SEND_OBSERVER]: (destination: string, headers: Headers) => {
    if (onPhysicalSend && !noted) { onPhysicalSend(); noted = true; }
    physical?.(destination === target, headers, destination);
    onFinalSend?.(destination === target, headers);
  } } : {};
}
export function physicalSendGuardInit(guard: (destination: string, headers: Headers) => void): Record<symbol, unknown> {
  return { [PHYSICAL_SEND_GUARD]: guard };
}
// One WS attempt and its HTTP fallback are one logical physical-send receipt.
const WS_FALLBACK_RECEIPT = Symbol.for("opencodex.ws-fallback-receipt");

/**
 * Announce once, per provider, that an explicit egress route moved this provider off the
 * WebSocket fast lane.
 *
 * The WebSocket upstream selects its proxy from the process environment when it dials, so it
 * cannot carry a per-provider route. Serving the turn over HTTP/SSE honours the operator's
 * egress choice, which is the one that has to win — but a transport change the operator did
 * not ask for is exactly the kind of substitution this batch refuses to make silently, so it
 * is stated rather than merely done.
 */
function warnEgressWebsocketDowngradeOnce(providerName: string, egress: string): void {
  if (egressWebsocketDowngradeWarned.has(providerName)) return;
  if (egressWebsocketDowngradeWarned.size >= EGRESS_DOWNGRADE_NOTICE_LIMIT) return;
  egressWebsocketDowngradeWarned.add(providerName);
  console.warn(
    // The name is caller-controlled and can be token-shaped, so it is redacted and JSON-escaped
    // before it reaches a log, exactly as at the management error boundary.
    `[opencodex] provider ${JSON.stringify(redactSecretString(providerName))} declares egress ${egress}; the WebSocket upstream `
    + "selects its proxy from the process environment and cannot carry a per-provider route, "
    + "so these turns are served over HTTP/SSE.",
  );
}

/** Test seam: the downgrade notice is once per provider per process, not once per request. */
export function __resetEgressWebsocketDowngradeNotices(): void {
  egressWebsocketDowngradeWarned.clear();
  pacingWebsocketDowngradeWarned.clear();
}

export function disableResponsesRequestTimeout(req: Request, server: Pick<Server<WsData>, "timeout"> | undefined): boolean {
  if (!server) return false;
  try {
    server.timeout(req, 0);
    return true;
  } catch {
    return false;
  }
}



export function safeHostLabel(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "upstream";
  }
}

/** Canonical origin (scheme + host) for failure-attribution keys: http and
 * https for the same host must not share one ledger entry (#914 review). */
export function safeOriginLabel(url: string): string {
  try {
    return new URL(url).origin.toLowerCase();
  } catch {
    return "upstream";
  }
}

/**
 * Check whether a target host should bypass Bun's keep-alive pool reuse.
 * Configured via the `OCX_FRESH_CONNECTION_HOSTS` environment variable (comma-separated).
 */
export function wantsFreshConnection(
  input: Parameters<typeof globalThis.fetch>[0],
  hostsEnv = process.env.OCX_FRESH_CONNECTION_HOSTS,
): boolean {
  if (!hostsEnv) return false;
  try {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/\.$/, "");
    const targets = hostsEnv
      .split(",")
      .map(h => h.trim().toLowerCase().replace(/^\.+/, "").replace(/\.$/, ""))
      .filter(Boolean);
    for (const target of targets) {
      if (host === target || host.endsWith(`.${target}`)) return true;
    }
  } catch {
    /* unparseable target URL keeps default connection behavior */
  }
  return false;
}



export interface PaceAwareFetch {
  waitForPacing?: (signal?: AbortSignal) => Promise<ProviderRequestSlot | undefined>;
  unpacedFetch?: typeof globalThis.fetch;
  fetchWithPacingSlot?: (slot: ProviderRequestSlot | undefined, input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => Promise<Response>;
}

export type ProviderFetch = typeof globalThis.fetch & PaceAwareFetch;

// Retire idle sockets before another POST can land on a silently dropped connection.
// Share the pool across turns, without putting a deadline on an active response.
const upstreamSession = typeof Bun.FetchSession === "function"
  ? new Bun.FetchSession({ keepAlive: { idleTimeout: 30 } })
  : undefined;

/**
 * Apply the physical-send connection policy to whichever fetch actually performs the send.
 *
 * The executor `providerFetch` builds is not the only physical boundary. A `dispatchOverride`
 * that revalidates credentials re-reads `route.provider.fetch` at send time -- reselection can
 * install a different provider transport after this wrapper was constructed -- and then calls
 * that fetch directly instead of the supplied executor. Keeping the policy inside the executor
 * alone therefore left every provider-scoped transport reusing a pooled socket for a host the
 * operator had named in `OCX_FRESH_CONNECTION_HOSTS` (#4992). The policy belongs around the
 * selected fetch so it follows the selection rather than the construction.
 *
 * Idempotent on purpose: an override that hands the send back to the supplied executor passes
 * through here twice, and both passes derive the same headers from the same wire URL.
 */
export function sendWithConnectionPolicy(
  physicalFetch: typeof globalThis.fetch,
  rawInput: Parameters<typeof globalThis.fetch>[0],
  init?: RequestInit,
  egress?: ProviderEgressBinding,
): Promise<Response> {
  let input = rawInput;
  let headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  // Plugin rewrites (src/plugins/upstream-hooks.ts) run here, after the caller chose between
  // the Codex WebSocket and HTTP, and before the connection and egress decisions below so
  // those follow the rewritten destination. Nested passes rewrite once, like the egress mark.
  // A rewrite onto this machine's loopback dials directly: a proxy chosen for the provider
  // (per-provider or HTTP_PROXY) cannot reach a local sidecar. The WebSocket dial does the same.
  const rewriteDone = (init as Record<symbol, unknown> | undefined)?.[UPSTREAM_REWRITTEN] === true;
  let redirectedToLoopback = false;
  if (!rewriteDone) {
    const original = input instanceof Request ? input.url : String(input);
    const target = rewriteUpstream(original, headers, "http");
    headers = target.headers as Headers;
    if (target.url !== original) {
      redirectedToLoopback = isLoopbackUrl(target.url);
      input = input instanceof Request ? new Request(target.url, input) : target.url;
    }
  }
  const fresh = wantsFreshConnection(input);
  if (fresh) {
    headers.set("Connection", "close");
  }
  // Decided here, against the destination this send is actually going to, and around whichever
  // executor was just selected. A `dispatchOverride` that rebuilds a queued request can change
  // both the upstream host and the provider transport after the wrapper was constructed, so a
  // route resolved at construction could be applied to a different host than it was decided for.
  // These calls nest: an override decides with its own binding and then hands the send to the
  // executor `providerFetch` supplied, which is another one of these. The outermost caller holds
  // the reselected provider and the rebuilt destination, so it decides and marks the init; the
  // inner pass honours that mark rather than recomputing from a stale closure.
  const alreadyDecided = (init as Record<symbol, unknown> | undefined)?.[EGRESS_DECIDED] === true;
  const decide = egress !== undefined && !alreadyDecided && !redirectedToLoopback;
  const egressInit = redirectedToLoopback
    ? { proxy: false as const }
    : decide ? providerEgressSendInit(egress, physicalFetch, input) : {};
  // Bun can reset large native Codex string uploads before receiving headers while
  // the identical UTF-8 buffer succeeds. Convert only at the final HTTP send so
  // WebSocket selection still sees the serialized string and no retry is added.
  // Opt-in compression (#7247) takes precedence at the same boundary and also yields bytes. Every
  // retry and HTTP fallback re-enters here with the caller's original string, so each send derives
  // its own coded bytes; `headers` is already this send's private copy.
  const target = input instanceof Request ? input.url : String(input);
  const classicalTlsHosts = process.env.OCX_TLS_CLASSICAL_GROUPS_HOSTS;
  const classicalTls = classicalTlsHosts && wantsFreshConnection(input, classicalTlsHosts)
    && new URL(target).protocol === "https:";
  const requestTls = (init as BunFetchRequestInit | undefined)?.tls;
  if (classicalTls && (init as BunFetchRequestInit | undefined)?.session && !requestTls) {
    return Promise.reject(new Error("Cannot apply classical TLS groups to a FetchSession without explicit request TLS settings"));
  }
  const providerTransport = egress?.provider as { fetch?: unknown; tlsProfile?: unknown } | undefined;
  if (classicalTls && (
    !isTlsContextTransparentExecutor(physicalFetch)
    || (typeof providerTransport?.fetch === "function" && !isTlsContextTransparentExecutor(providerTransport.fetch))
    || providerTransport?.tlsProfile !== undefined
  )) {
    return Promise.reject(new Error("Cannot apply classical TLS groups to a custom provider transport"));
  }
  const body = init?.body;
  const compressed = compressUpstreamRequestBody(target, body, headers, undefined,
    (init as { [PREPARED_BODY]?: PreparedUpstreamBody } | undefined)?.[PREPARED_BODY]);
  if (compressed) {
    headers.set("Content-Encoding", compressed.encoding);
    headers.delete("Content-Length");
  }
  const largeCodexBody = !compressed && typeof body === "string"
    && isCanonicalCodexResponsesUrl(target)
    && Buffer.byteLength(body, "utf8") >= 1024 * 1024;
  const sendInit: RequestInit = {
    ...init,
    ...(compressed ? { body: compressed.body } : largeCodexBody ? { body: Buffer.from(body, "utf8") } : {}),
    headers,
    redirect: "manual",
    ...(fresh ? { keepalive: false } : {}),
    ...(classicalTls ? { tls: { ...(init as BunFetchRequestInit | undefined)?.tls, ecdhCurve: "X25519:P-256:P-384" } } : {}),
    ...egressInit,
    ...(decide || redirectedToLoopback ? { [EGRESS_DECIDED]: true } : {}),
    ...{ [UPSTREAM_REWRITTEN]: true },
  };
  assertSendAdmission();
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  if (method !== "GET" && method !== "HEAD") assertTurnReplayAdmission();
  (init as Record<symbol, ((destination: string, headers: Headers) => void) | undefined> | undefined)?.[PHYSICAL_SEND_GUARD]?.(target, headers);
  // Final headers, after plugin rewrites: an upstream can only echo what it received here, so the
  // request log refuses any diagnostic that repeats one of these values (see request-log-terminal-status).
  outboundCredentials().remember(headers);
  const signal = sendInit.signal ?? (input instanceof Request ? input.signal : undefined);
  if (signal?.aborted) return Promise.reject(signal.reason);
  const dispatchInit = init as Record<symbol, ((body: BodyInit | null | undefined) => void) | undefined> | undefined;
  let build: object | undefined;
  if (preSend) build = preSend.captureDispatch(() => dispatchInit?.[PHYSICAL_DISPATCH]?.(body));
  else dispatchInit?.[PHYSICAL_DISPATCH]?.(body);
  (init as Record<symbol, ((destination: string, headers: Headers) => void) | undefined> | undefined)?.[PHYSICAL_SEND_OBSERVER]?.(target, headers);
  (init as { [HTTP_WIRE_SEND]?: (body: BodyInit | null | undefined) => void } | undefined)?.[HTTP_WIRE_SEND]?.(body);
  // #9434: the bytes and coding this send actually puts on the wire, and its time to headers.
  const requestBytes = sentBodyBytes(sendInit.body);
  const bodyEncoding = attemptBodyEncoding(headers.get("content-encoding"));
  // An override can pass this same rewritten init through a second policy wrapper.
  const confirmSend = preSend && !rewriteDone
    ? preSend.upstream(target, method, headers, sendInit.body ?? (input instanceof Request ? input.body : null), build)
    : undefined;
  const sentAt = performance.now();
  return physicalFetch(input, sendInit).then(response => {
    if (response instanceof Response) {
      confirmSend?.();
      markAttemptWire(response, { transport: "https", responseHeadersMs: wireElapsedMs(sentAt, performance.now()),
        ...(requestBytes !== undefined ? { requestBytes } : {}), ...(bodyEncoding ? { bodyEncoding } : {}) });
    }
    return response;
  });
}

interface CodexWsExecutor { provider: OcxProviderConfig; http: typeof globalThis.fetch }
const codexWsExecutors = new WeakMap<object, CodexWsExecutor>();
const codexWsExecutor = (send: (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => Promise<Response>, binding: CodexWsExecutor) => {
  codexWsExecutors.set(send, binding);
  return send as typeof globalThis.fetch;
};
/**
 * Set for the executor a `dispatchOverride` receives on the WS branch: it must not get HTTP-only
 * send policy. `provider` is the one WS eligibility was checked against; a dispatch-time
 * replacement was not, so it sends through `http` (the same fallback) instead.
 */
export const codexWsExecutorBinding = (execute: unknown): CodexWsExecutor | undefined =>
  typeof execute === "function" ? codexWsExecutors.get(execute) : undefined;

/**
 * Trusted caller key for pooled Codex WS reuse (codexWsCallerKey), taken from data-plane admission
 * and never from the request body. A combo attempt has stripped provisional credentials, so it
 * carries the principal captured at admission, matching request-prepare and core-combo; otherwise
 * `contextPrincipal` resolves it (resolveContextPrincipal).
 */
export function codexWsAdmittedCaller(
  replayPrincipal: Readonly<{ clientPrincipalId: string | undefined }> | undefined,
  contextPrincipal: () => string | undefined,
): string | undefined {
  return codexWsCallerKey(replayPrincipal ? replayPrincipal.clientPrincipalId : contextPrincipal());
}

/** HTTP supplies the JSON before compression. The socket already has the parsed frame tier. */
export type WireSend = { body: BodyInit | null | undefined } | { serviceTier: unknown; model?: unknown };

export interface ProviderFetchOptions {
  /**
   * False keeps the turn-replay receipt to its header verdict. The managed native Messages relay
   * paces upstream reads exactly (its SSE parity goldens count them) and records body vetoes
   * where it parses them, so it opts out of the pass-through body tap.
   */
  turnReplayBodyTap?: boolean;
  /** Shared request-owner admission for another physical send after a proxy delta refusal. */
  captureCodexWsRecovery?: () => PhysicalSendRecovery | undefined;
  /**
   * Observes the body of a Codex WS recovery send after its own permit admitted it. Never books
   * a send: the recovery permit already did. Wired to the replay guard so it judges the full frame
   * that actually left rather than the delta it replaced (#8453).
   */
  onRecoveryPhysicalDispatch?: (body: BodyInit | null | undefined) => void;
  accountAutoPause?: (name: string, provider: OcxProviderConfig, headers: Headers) => AccountAutoPauseObserver | undefined;
  /**
   * Keep this send on HTTP even where the WebSocket upstream would normally be selected.
   *
   * Set by a caller replacing an HTTP stream that already failed: a WS create frame is a
   * different send on a different transport, and the replacement has to be the same kind of
   * exchange the client is already reading.
   */
  httpOnly?: boolean;
  nativeControl?: NativeResponseControl;
  providerName?: string;
  modelId?: string;
  /** One pacing slot was acquired immediately before this fetch wrapper was created. */
  pacingSlotAcquired?: boolean;
  pacingSlot?: ProviderRequestSlot;
  /** A runTurn transport holds one concurrency lease across overlapping physical sends. */
  turnScopedPacing?: boolean;
  /** Captured selected-account observer, attached before the native WS send. */
  onCodexWsQuota?: CodexWsQuotaObserver;
  /** Synchronous admission at actual credential dispatch, after pacing/backoff. */
  beforeDispatch?: PhysicalHeaderGuard;
  /** One-shot receipt after final local HTTP admission, immediately before executor entry. */
  onPhysicalDispatch?: (body?: BodyInit | null) => void;
  /** Observation only. HTTP executor entry or an accepted WS create, including successors and recovery. */
  onWireSend?: (event: WireSend) => void;
  /** Repeatable admission for native successor creates, after pacing and auth checks. */
  onContinuationDispatch?: (frame: { body: Record<string, unknown>; text: string; explicitReasoningOverride?: boolean }) => void;
  /**
   * Opt-in (#6969): let a Codex WebSocket send hold empty lifecycle frames so an authoritative
   * upstream refusal before any output settles as a replayable gateway status. Only a caller that
   * restores the projection afterwards (restoreCodexWsPreOutputRefusal) may set it.
   */
  preOutputRefusalHold?: CodexWsPreOutputRefusalHold;
  /**
   * Trusted admitted caller for a Codex WebSocket send (codexWsCallerKey). Pooled sockets and
   * incremental prefixes are scoped to it; absent means no caller may continue a prefix.
   */
  codexWsCaller?: string;
  /**
   * The pool account serving this request, read at each physical send (and for the WebSocket
   * route decision), so a request that failover moves to another account takes that account's route.
   */
  account?: () => PoolAccountRoute | undefined;
  /** One logical submission's frozen transport decisions, shared by internal retries. */
  codexWsCooldown?: CodexWsCooldownTurn;
  /** Revalidate/rebuild a queued request at its physical send boundary, after pacing. */
  dispatchOverride?: (input: Parameters<typeof globalThis.fetch>[0], init: RequestInit, execute: typeof globalThis.fetch,
    reacquirePacing?: (provider: OcxProviderConfig, modelId?: string) => Promise<void>) => Promise<Response>;
}

/** Compose provider pacing and transport admission; receipts run only at executor entry. */
export function providerFetch(
  provider: OcxProviderConfig,
  runtime: BunRuntimeGateInput = currentBunRuntimeIdentity(),
  options: ProviderFetchOptions = {},
): ProviderFetch {
  const providerName = options.providerName ?? "<unnamed provider>";
  const customExecutor = (provider as OcxProviderConfig & { fetch?: typeof globalThis.fetch }).fetch;
  // The route is applied at the physical send (see `sendWithConnectionPolicy`). This binding is
  // only what that boundary needs to decide it.
  const egressBinding: ProviderEgressBinding = { providerName, provider, ...(options.account ? { account: options.account } : {}) };
  // Resolved per request, not once per wrapper: `providers.<name>.noProxy` is evaluated against
  // the destination, so two requests through the same executor can legitimately take different
  // routes. A malformed value throws and rejects the request rather than degrading to the
  // global proxy or to direct, either of which would read as success at the call site.
  const egressFor = (input: Parameters<typeof globalThis.fetch>[0]) => resolveProviderEgress({
    providerName,
    provider,
    url: typeof input === "string" ? input : input instanceof URL ? input : input.url,
    account: options.account?.(),
  });
  // The built-in executor forwards its init to a transport that honours the proxy option.
  const configuredFetch = markEgressTransparentExecutor(Object.assign(
    (input: Parameters<typeof globalThis.fetch>[0], init?: BunFetchRequestInit) => {
      const outbound = upstreamSession && init?.session === undefined && init?.keepalive !== false
        ? { ...init, session: upstreamSession } : init;
      return configuredOutboundFetch(input, outbound);
    },
    { preconnect: globalThis.fetch.preconnect?.bind(globalThis.fetch) },
  ) as typeof globalThis.fetch);
  markPassiveKeyTransparent(configuredFetch);
  markTlsContextTransparentExecutor(configuredFetch);
  const base = customExecutor ?? configuredFetch;
  const transport = options.providerName ? providerTlsFetch(options.providerName, provider, base) : base;
  const preconnect = (...args: Parameters<typeof globalThis.fetch.preconnect>): void => {
    // A TLS profile owns the handshake; a Bun preconnect would open a differently fingerprinted one.
    if (transport === base) base.preconnect?.(...args);
  };
  // Rebuilt dispatches must use the same physical-send boundary as ordinary HTTP sends.
  // Return the original 3xx so the response owner retains its retry/health/relay contract.
  //
  // Marked transparent because it forwards its init to a transport that honours the proxy
  // option. Leaving it unmarked would make an ordinary configured provider refuse its own route
  // on every overridden path, after the attempt had already been recorded — an override selects
  // `provider.fetch ?? execute`, and `execute` is this wrapper. It still carries the binding, so
  // an override that simply calls it gets the route decided rather than dropped; an override
  // that decided for itself has already marked the init and this pass defers to that decision.
  const dispatch = markEgressTransparentExecutor(Object.assign(
    (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) =>
      sendWithConnectionPolicy(transport, input, init, egressBinding),
    { preconnect },
  ) as typeof globalThis.fetch);
  inheritPassiveKeyProof(dispatch, transport);
  inheritTlsContextProof(dispatch, transport);
  // A post-admission observer cannot refuse a send or authorize replay, even on a socket.
  const observe = options.onWireSend && ((event: WireSend) => {
    try { options.onWireSend!(event); } catch { /* best-effort observation */ }
  });
  // Only turn-state redemption and input slimming preserve the serialized tier by construction.
  // Chain their exact replacements so a later rewrite still has to prove its own tier.
  const httpObservation = (original: RequestInit | undefined, rewritten = original) => {
    if (!observe) return {};
    const prior = (original as { [HTTP_WIRE_SEND]?: (body: BodyInit | null | undefined) => void } | undefined)?.[HTTP_WIRE_SEND];
    if (prior && original === rewritten) return {};
    const before = original?.body, after = rewritten?.body;
    let sent = false;
    return { [HTTP_WIRE_SEND]: (body: BodyInit | null | undefined) => {
      if (sent) return;
      sent = true;
      const evidence = before !== after && body === after ? before : body;
      if (prior) prior(evidence);
      else observe({ body: evidence });
    } };
  };
  const httpFetch = Object.assign(
    async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit,
      reacquirePacing?: (provider: OcxProviderConfig, modelId?: string) => Promise<void>,
      // False only for the HTTP fallback of a WS send the override already wrapped: one logical send.
      override: ProviderFetchOptions["dispatchOverride"] | null = options.dispatchOverride) => {
      // Refuse before any dispatch side effect where that is sound. `beforeDispatch` commits
      // attempt accounting and consumes admission state, so a refusal firing after it would
      // charge an attempt for a send that never happens, and a throwing hook would mask the
      // egress error with an unrelated one.
      //
      // With no override, this input and `base` ARE the final destination and executor, so the
      // full decision can be made now. With an override, only the configured value is checked:
      // the override may rebuild against a different host and select a different transport, and
      // refusing on this destination would reject a request whose real route is fine.
      // The NO_PROXY exemption is asked early only when this URL is final: a plugin rewrite may
      // still move it, and is then decided at the physical send, before its receipt.
      if (override) egressFor(input);
      else providerEgressSendInit(egressBinding, transport, input, { exemption: !hasUpstreamRewriters() });
      // The hook inspects the outgoing headers and refuses the send by throwing; it is not a
      // mutator, and the copy it receives is deliberately not threaded onward. `Connection`
      // is decided inside `dispatch`, which runs after this, so the fresh-connection policy
      // wins regardless of what any caller or hook put in the header.
      const original = init;
      init = slimOutboundCodexHistory(input, init);
      // Compressing a large NanoGPT body has to wait, so it comes before every admission and
      // credential check. Nothing between those checks and the send may wait for it.
      const outgoingHeaders = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      const preparing = prepareNanoGptRequestBody(input instanceof Request ? input.url : String(input), init?.body,
        outgoingHeaders, init?.signal ?? (input instanceof Request ? input.signal : undefined));
      const prepared = preparing && await preparing;
      options.beforeDispatch?.(outgoingHeaders);
      // No proxy option is attached here: a `dispatchOverride` may rebuild this request against
      // a different destination, so the route is decided at the physical send instead.
      const sharedReceipt = (init as Record<symbol, ((body: BodyInit | null | undefined) => void) | undefined> | undefined)?.[WS_FALLBACK_RECEIPT];
      const adapterReceipt = (init as Record<symbol, (() => void) | undefined> | undefined)?.[EXECUTOR_PHYSICAL_SEND_RECEIPT];
      let notified = false;
      const dispatchInit = { ...withUpstreamHttpVersion(input, init, provider), timeout: 0,
        ...httpObservation(original, init),
        ...(prepared && { [PREPARED_BODY]: prepared }),
        ...(options.beforeDispatch?.finalCredentials && physicalSendGuardInit((target, finalHeaders) => {
          (init as Record<symbol, ((destination: string, headers: Headers) => void) | undefined> | undefined)?.[PHYSICAL_SEND_GUARD]?.(target, finalHeaders);
          options.beforeDispatch!.finalCredentials!(finalHeaders);
        })),
        ...(options.onPhysicalDispatch || adapterReceipt || sharedReceipt ? { [PHYSICAL_DISPATCH]: (body: BodyInit | null | undefined) => {
          if (sharedReceipt) sharedReceipt(body);
          else if (!notified) {
            adapterReceipt?.();
            options.onPhysicalDispatch?.(body);
            notified = true;
          }
        } } : {}),
      };
      return override
        ? override(input, dispatchInit, dispatch, reacquirePacing)
        : dispatch(input, dispatchInit);
    },
    { preconnect },
  );
  // ChatGPT Codex backend: streaming turns ride the responses_websockets
  // transport (measured ~3s faster TTFT than the SSE POST queue); everything
  // else keeps the provider's HTTP fetch. See ws-upstream.ts for the details.
  const unobserved = async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit,
    reacquirePacing?: (provider: OcxProviderConfig, modelId?: string) => Promise<void>) => {
    // Turn-state handles are redeemed here, at the send, where the admitted caller, the provider and
    // the outbound account are all settled; a handle bound to anything else is not forwarded.
    const sendHeaders = (sent?: RequestInit) => new Headers(sent?.headers ?? (input instanceof Request ? input.headers : undefined));
    const original = init;
    init = redeemOutboundTurnState(init, turnStateBinding(providerName, sendHeaders(init)));
    if (observe && init && original?.body !== init.body) init = { ...init, ...httpObservation(original, init) };
    const upstreamWebsocket = provider.upstreamWebsocket;
    if (!options.httpOnly && typeof input === "string" && init
      && shouldUseCodexWsUpstream(input, init, runtime, upstreamWebsocket)) {
      const keyedPacing = provider.requestPacing?.enabled
        && (provider.requestPacing.keys || provider.requestPacing.keySelection === "round-robin");
      if (keyedPacing || (options.providerName && requestPacingMaxConcurrentRequests(provider, options.modelId) > 0)) {
        if (!pacingWebsocketDowngradeWarned.has(providerName)
          && pacingWebsocketDowngradeWarned.size < EGRESS_DOWNGRADE_NOTICE_LIMIT) {
          pacingWebsocketDowngradeWarned.add(providerName);
          console.warn(`[opencodex] provider ${JSON.stringify(redactSecretString(providerName))} requires guarded request pacing; serving over HTTP/SSE.`);
        }
        return httpFetch(input, init, reacquirePacing);
      }
      const egress = egressFor(input);
      const explicitWsProxy = codexWsIncrementalUploadEnabled()
        && input === "https://chatgpt.com/backend-api/codex/responses"
        && !(provider as OcxProviderConfig & { fetch?: unknown }).fetch
        && egress.kind === "proxy" && egress.transport === "http" ? egress.proxyUrl : undefined;
      if (providerEgressIsExplicit(egress) && !explicitWsProxy) {
        warnEgressWebsocketDowngradeOnce(providerName, describeProviderEgressForLog(egress));
        return httpFetch(input, init, reacquirePacing);
      }
      // The fallback has to be the same HTTP fetch the non-WS branch would have
      // used, protocol pin included: a WS turn that falls back is serving the
      // request over HTTP, and dropping the provider's `upstreamHttpVersion`
      // there would silently negotiate a transport the operator ruled out.
      let notified = false;
      const recoverPhysicalSend = codexWsIncrementalUploadEnabled() && isCanonicalCodexResponsesUrl(input) && options.codexWsCaller
        ? options.captureCodexWsRecovery?.() : undefined;
      let recoveryDispatch: ((body: BodyInit | null | undefined) => void) | undefined;
      const notifyOnce = (body: BodyInit | null | undefined): void => {
        if (recoveryDispatch) { recoveryDispatch(body); return; }
        if (notified) return;
        (init as Record<symbol, (() => void) | undefined>)[EXECUTOR_PHYSICAL_SEND_RECEIPT]?.();
        options.onPhysicalDispatch?.(body);
        notified = true;
      };
      const cooldownTurn = options.codexWsCooldown ?? new CodexWsCooldownTurn(options.codexWsCaller);
      const fallback = ((url: Parameters<typeof globalThis.fetch>[0], fallbackInit?: RequestInit) =>
        httpFetch(url, { ...fallbackInit, [WS_FALLBACK_RECEIPT]: notifyOnce } as RequestInit, reacquirePacing, null)) as typeof globalThis.fetch;
      // History slimming runs on the final URL and init of every WS send, including an init a
      // dispatchOverride rebuilt, so an override never re-expands the outbound history.
      const finalWsInit = (url: Parameters<typeof globalThis.fetch>[0], wsInit: RequestInit): RequestInit => {
        if (!codexWsIncrementalUploadEnabled()) return wsInit;
        const slimmed = slimOutboundCodexHistory(url, wsInit);
        if (!slimmed || slimmed === wsInit) return wsInit;
        return { ...slimmed, ...httpObservation(wsInit, slimmed) };
      };
      const wsSend = codexWsExecutor((url: Parameters<typeof globalThis.fetch>[0], wsInit?: RequestInit) => codexWsUpstreamFetch(String(url),
        { ...finalWsInit(url, wsInit ?? init), [TURN_STATE_BINDING_INIT]: turnStateBinding(providerName, sendHeaders(wsInit ?? init)) } as RequestInit,
        fallback, runtime, options.onCodexWsQuota, options.beforeDispatch, options.nativeControl,
        async () => { (await waitForPacing(init.signal ?? undefined))?.release(); }, notifyOnce, options.preOutputRefusalHold,
        options.onContinuationDispatch, explicitWsProxy, options.codexWsCaller,
        async (send, estimatedInputTokens) => recoverPhysicalSend ? recoverPhysicalSend(async dispatch => {
          // The recovery frame is a fresh physical start: its own permit (#8149 send ceiling)
          // is claimed first, then the replay guard records the full frame that left (#8453).
          recoveryDispatch = body => { dispatch(); options.onRecoveryPhysicalDispatch?.(body); };
          try { await send(); } finally { recoveryDispatch = undefined; }
        }, estimatedInputTokens) : false, options.providerName, observe && ((serviceTier, model) => observe({ serviceTier, model })),
        provider.upstreamWebsocketCooldown === true ? {
          enabled: true,
          provider,
          account: options.account,
          turn: cooldownTurn,
        } : undefined),
        { provider, http: markEgressTransparentExecutor(fallback) });
      // A WS frame is a physical send like any other, so it runs the same override: that is where a
      // key-auth send is committed to its attempt row and the send budget is rebound to the
      // credential that left. Without it a key-auth WS turn logged `sendCount: 0`.
      // A reselected provider can bypass wsSend and enter the HTTP physical boundary directly.
      // Share the same one-shot notification with that boundary and the WS/HTTP fallback.
      if (!options.dispatchOverride) return wsSend(input, init);
      const dispatchInit = { ...init, ...httpObservation(init), [PHYSICAL_DISPATCH]: notifyOnce };
      return options.dispatchOverride(input, dispatchInit, wsSend, reacquirePacing);
    }
    return httpFetch(input, init, reacquirePacing);
  };
  const unpaced = async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit,
    reacquirePacing?: (provider: OcxProviderConfig, modelId?: string) => Promise<void>) => {
    // Captured before the send: the receipt records its veto on the turn that dispatched it.
    const turnReplay = currentTurnReplayState();
    const observe = options.accountAutoPause?.(providerName, provider,
      new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)));
    const observedInit = observe?.physical
      ? { ...init, ...physicalSendObserverInit(observe, input instanceof Request ? input.url : String(input)) } : init;
    const response = await unobserved(input, observedInit, reacquirePacing);
    // The tap goes on the Response the caller receives, after the auto-pause observer.
    return observeTurnReplayReceipt(observe ? await observe(response) : response, turnReplay, options.turnReplayBodyTap !== false);
  };
  let pacingSlotAcquired = options.pacingSlotAcquired === true;
  const waitForPacing = async (signal?: AbortSignal): Promise<ProviderRequestSlot | undefined> => {
    if (pacingSlotAcquired) {
      pacingSlotAcquired = false;
      if (!options.pacingSlot && requestPacingMaxConcurrentRequests(provider, options.modelId) > 0) {
        throw new Error("A pre-acquired concurrency slot must be passed to providerFetch");
      }
      // Cursor RunSSE and BidiAppend can overlap. The runTurn owner releases this slot when
      // the whole turn finishes; transferring it to RunSSE's body would admit another turn
      // while a BidiAppend from this one is still active.
      if (!options.pacingSlot?.released) return options.turnScopedPacing ? undefined : options.pacingSlot;
    }
    if (options.providerName) {
      return waitForProviderRequestSlot(options.providerName, provider, options.modelId, signal,
        options.turnScopedPacing && options.pacingSlot?.leased && !options.pacingSlot.released
          ? { concurrency: false } : undefined);
    }
    if (requestPacingMaxConcurrentRequests(provider, options.modelId) > 0) {
      throw new Error("A provider name is required for request concurrency pacing");
    }
  };
  const fetchWithPacingSlot = async (slot: ProviderRequestSlot | undefined, input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const reacquirePacing = async (refreshed: OcxProviderConfig, modelId?: string) => {
      if (options.turnScopedPacing) throw new Error("Cannot replace a turn-scoped pacing lease during dispatch");
      if (!options.providerName) throw new Error("Refreshed dispatch requires a named pacing owner");
      slot?.release();
      slot = undefined;
      const deadline = (init as Record<symbol, HeaderDeadline> | undefined)?.[HEADER_DEADLINE];
      deadline?.pause();
      try {
        slot = await waitForProviderRequestSlot(providerName, refreshed, modelId, deadline?.clientSignal ?? init?.signal ?? undefined);
      } finally { deadline?.resume(); }
    };
    try {
      const response = await unpaced(input, init, reacquirePacing);
      return trackProviderRequestSlotBody(slot, response);
    } catch (error) {
      slot?.release();
      throw error;
    }
  };
  const wrapped = async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) =>
    fetchWithPacingSlot(await waitForPacing(init?.signal ?? undefined), input, init);
  // The returned wrapper forwards its init down to `dispatch`, which applies the route at the
  // physical send. Adapters that hand this executor back as `provider.fetch` (Cursor does)
  // therefore still carry a per-provider route instead of being refused as opaque.
  const paceAware = Object.assign(wrapped, {
    preconnect,
    waitForPacing,
    fetchWithPacingSlot,
    unpacedFetch: markPhysicalSendReceiptExecutor(Object.assign(unpaced, { preconnect }) as typeof globalThis.fetch),
  });
  markEgressTransparentExecutor(paceAware as unknown as typeof globalThis.fetch);
  inheritTlsContextProof(paceAware as unknown as typeof globalThis.fetch, transport);
  inheritTlsContextProof(paceAware.unpacedFetch, transport);
  if (customExecutor === undefined && transport === base && !options.dispatchOverride) bindProviderSocketRoute(paceAware, providerName, provider);
  const { onPhysicalDispatch, onWireSend, dispatchOverride, beforeDispatch, accountAutoPause, ...supportOptions } = options;
  if (onPhysicalDispatch || onWireSend || dispatchOverride || beforeDispatch || accountAutoPause) {
    let support: ProviderFetch | undefined;
    const getSupport = () => support ??= providerFetch(provider, runtime, {
      ...supportOptions,
      httpOnly: true,
      // Preparation can borrow a live lease across several sends. Only inference can
      // transfer the attempt's lease to a body; attempt cleanup owns unsent leases.
      turnScopedPacing: options.turnScopedPacing || !!options.pacingSlot,
    });
    registerAdapterSupportExecutor(paceAware as ProviderFetch, getSupport);
    registerAdapterSupportExecutor(paceAware.unpacedFetch, () => getSupport().unpacedFetch ?? getSupport());
  }
  return markPhysicalSendReceiptExecutor(paceAware as ProviderFetch);
}



/**
 * Wrap a provider fetch so `onDispatch` fires immediately before the send, not before pacing.
 *
 * `fetchWithHeaderTimeout` awaits `waitForPacing` and only then calls the executor, so a caller
 * that signals at the call site records a dispatch even when a rejected pacing wait means nothing
 * reached the network. That matters when the signal bounds later recovery: the request would lose
 * its fallback on the strength of a send that never happened.
 *
 * The pacing surface is preserved deliberately. `waitForPacing` and `unpacedFetch` are read off
 * the executor by `fetchWithHeaderTimeout`, so a plain function wrapper would silently drop
 * provider pacing and double-send the slot.
 */
export function storedPoolReplayDispatchNotifier(
  executor: ProviderFetch,
  onDispatch: (() => void) | undefined,
): ProviderFetch {
  if (!onDispatch) return executor;
  let notified = false;
  const notifyOnce = (): void => {
    if (notified) return;
    notified = true;
    onDispatch();
  };
  const notifyWithSlot = (slot: ProviderRequestSlot | undefined): void => {
    try { notifyOnce(); } catch (error) { slot?.release(); throw error; }
  };
  const unpacedSource = executor.unpacedFetch ?? executor;
  const unpaced = Object.assign(
    (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
      notifyOnce();
      return unpacedSource(input, init);
    },
    { preconnect: unpacedSource.preconnect },
  ) as ProviderFetch["unpacedFetch"];
  const wrapped = async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    if (executor.fetchWithPacingSlot) {
      const slot = await executor.waitForPacing?.(init?.signal ?? undefined);
      notifyWithSlot(slot);
      return executor.fetchWithPacingSlot(slot, input, init);
    }
    return sendTrackingRequestSlot(await executor.waitForPacing?.(init?.signal ?? undefined), () => unpaced!(input, init));
  };
  if (unpaced) inheritAdapterSupportExecutor(unpaced, unpacedSource);
  const notifying = Object.assign(wrapped, {
    preconnect: executor.preconnect,
    waitForPacing: executor.waitForPacing,
    unpacedFetch: unpaced,
    ...(executor.fetchWithPacingSlot ? { fetchWithPacingSlot: (slot: ProviderRequestSlot | undefined, input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
      notifyWithSlot(slot);
      return executor.fetchWithPacingSlot!(slot, input, init);
    } } : {}),
  }) as ProviderFetch;
  return inheritAdapterSupportExecutor(notifying, executor);
}

/**
 * Fetch through the header deadline with redirects always manual.
 * @param _manualRedirect Ignored; retained for call compatibility. Even false uses manual.
 */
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
      // Preserve the 3xx for the owner's existing response/health policy (#914, #1471).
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
      // #9434: the queue time of the slot this send held, beside what the send itself measured.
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
