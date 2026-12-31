import { preSend } from "./pre-send";
import { isLoopbackUrl, rewriteUpstream } from "../../plugins/upstream-hooks";
import { providerEgressSendInit, type ProviderEgressBinding } from "../../lib/provider-egress";
import { isTlsContextTransparentExecutor } from "../../lib/tls-context-proof";
import { outboundCredentials } from "../../lib/outbound-credential-registry";
import { compressUpstreamRequestBody, isCanonicalCodexResponsesUrl, type PreparedUpstreamBody } from "./request-compression";
import { attemptBodyEncoding, sentBodyBytes, wireElapsedMs } from "../../usage/attempt-wire";
import { markAttemptWire } from "./attempt-wire-marks";
import { assertSendAdmission, assertTurnReplayAdmission } from "./send-admission";
import { wantsFreshConnection } from "./upstream-host";

/**
 * Marks an init whose provider egress route an outer physical-send boundary already decided.
 *
 * Own symbol keys survive object spread, so the mark travels through the rebuild a
 * `dispatchOverride` performs, and an unknown symbol on a `RequestInit` is inert at the wire.
 */
const EGRESS_DECIDED = Symbol.for("opencodex.provider-egress.decided");
const UPSTREAM_REWRITTEN = Symbol.for("opencodex.plugins.upstream-rewritten");
// Survives queued credential rebuilds and executor replacement without importing budget owners.
export const PHYSICAL_DISPATCH = Symbol.for("opencodex.physical-dispatch");
// Independent of the pre-send receipt: a locally failed WS create does not count as a wire send.
export const HTTP_WIRE_SEND = Symbol("http-wire-send");
// Final destination and headers after plugin rewrites and queued rebuilds, for observers that
// must attribute a response to the credential that actually reached the wire.
const PHYSICAL_SEND_OBSERVER = Symbol.for("opencodex.physical-send-observer");
export const PHYSICAL_SEND_GUARD = Symbol.for("opencodex.physical-send-guard");
/** Bytes one attempt compressed before its admission checks. The final send takes them once. */
export const PREPARED_BODY = Symbol("opencodex.prepared-request-body");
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

function rewriteHttpTarget(rawInput: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) {
  let input = rawInput;
  let headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  // Choose egress after rewriting. A loopback sidecar must bypass the provider proxy.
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
  return { input, headers, redirectedToLoopback, rewriteDone };
}

function prepareHttpSend(
  physicalFetch: typeof globalThis.fetch,
  rawInput: Parameters<typeof globalThis.fetch>[0],
  init?: RequestInit,
  egress?: ProviderEgressBinding,
) {
  const { input, headers, redirectedToLoopback, rewriteDone } = rewriteHttpTarget(rawInput, init);
  const fresh = wantsFreshConnection(input);
  if (fresh) {
    headers.set("Connection", "close");
  }
  // Decided here, against the destination this send is actually going to, and around whichever
  // executor was just selected.
  const alreadyDecided = (init as Record<symbol, unknown> | undefined)?.[EGRESS_DECIDED] === true;
  const decide = egress !== undefined && !alreadyDecided && !redirectedToLoopback;
  const egressInit = redirectedToLoopback
    ? { proxy: false as const }
    : decide ? providerEgressSendInit(egress, physicalFetch, input) : {};
  const target = input instanceof Request ? input.url : String(input);
  const classicalTlsHosts = process.env.OCX_TLS_CLASSICAL_GROUPS_HOSTS;
  const classicalTls = classicalTlsHosts && wantsFreshConnection(input, classicalTlsHosts)
    && new URL(target).protocol === "https:";
  const requestTls = (init as BunFetchRequestInit | undefined)?.tls;
  if (classicalTls && (init as BunFetchRequestInit | undefined)?.session && !requestTls) {
    return new Error("Cannot apply classical TLS groups to a FetchSession without explicit request TLS settings");
  }
  const providerTransport = egress?.provider as { fetch?: unknown; tlsProfile?: unknown } | undefined;
  if (classicalTls && (
    !isTlsContextTransparentExecutor(physicalFetch)
    || (typeof providerTransport?.fetch === "function" && !isTlsContextTransparentExecutor(providerTransport.fetch))
    || providerTransport?.tlsProfile !== undefined
  )) {
    return new Error("Cannot apply classical TLS groups to a custom provider transport");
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
  return { input, headers, target, body, sendInit, rewriteDone };
}

/** Apply the physical-send connection policy to whichever fetch actually performs the send. */
export function sendWithConnectionPolicy(
  physicalFetch: typeof globalThis.fetch,
  rawInput: Parameters<typeof globalThis.fetch>[0],
  init?: RequestInit,
  egress?: ProviderEgressBinding,
): Promise<Response> {
  const prepared = prepareHttpSend(physicalFetch, rawInput, init, egress);
  if (prepared instanceof Error) return Promise.reject(prepared);
  const { input, headers, target, body, sendInit, rewriteDone } = prepared;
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
