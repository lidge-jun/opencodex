import { codexWsIncrementalHasRetainedState, codexWsIncrementalUploadEnabled, prepareIncrementalFrame } from "./codex-ws-incremental";
import { assertSendAdmission, assertTurnReplayAdmission } from "./send-admission";
import type { PhysicalHeaderGuard } from "./fetch-helpers";
import { OPENAI_API_RESPONSES_URL } from "./native-response-control";
import { isInjectionRequest } from "./native-injection-protocol";
import type { NativeResponseControl } from "./native-response-control";
// Upstream WebSocket transport for the ChatGPT Codex backend.
//
// Why this exists: the Codex backend serves the responses_websockets path from
// a measurably faster queue than the plain SSE POST path. Measured 2026-08-12
// KST (same account, same payload, strictly sequential): gpt-5.6-luna TTFT p50
// ~1.0s over WS vs ~3.9s over SSE. Codex CLI itself defaults to the WS
// transport; opencodex previously always POSTed SSE, which is where its extra
// 2-3s of TTFT came from.
//
// The wrapper only swaps the transport. It dials wss:// with the same headers,
// sends the JSON body as a single `response.create` frame, and re-encodes the
// returned event frames as an SSE byte stream, so every downstream consumer
// (passthrough relay, adapter parsers, usage sniffing) is unchanged.

import { codexWsReuseAcrossTurnsEnabled } from "../../config/codex-ws-reuse-setting";
import { compareBunVersions } from "../../lib/bun-stream-caps";
import { processNoProxyExempts, resolveProxyRoute, socks5ProxyFromEnv } from "../../lib/proxy-env";
import { estimateTokens } from "../../lib/token-estimate";
import type { CodexWsQuotaObserver } from "./codex-ws-metadata";
import { CODEX_RESPONSES_HTTP_URL, CODEX_RESPONSES_WS_URL, CODEX_WS_FRAME_HEADERS, prepareCodexHttpInit, prepareCodexWsRequest } from "./codex-ws-request";
import { codexWsExchange } from "./codex-ws-exchange";
import { TURN_STATE_BINDING_INIT } from "../turn-state-handles";
import { CodexWsSession } from "./codex-ws-session";
import { codexWsPool, codexWsReuseIdentity } from "./codex-ws-pool";
import type { AttemptWsFallback } from "../../usage/attempt-wire";
import { markAttemptWire } from "./attempt-wire-marks";
import { codexWsCreateFrameExceedsLimit, type CodexWsPreOutputRefusalHold } from "./codex-ws-wire";
import { isLoopbackUrl, rewriteWebSocketDial } from "../../plugins/upstream-hooks";
import { outboundCredentials } from "../../lib/outbound-credential-registry";
import type { PoolAccountRoute } from "../../lib/provider-egress";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-forward-destination";
import {
  CodexWsCooldownTurn, codexWsCooldown, codexWsCooldownKey,
  type CodexWsCooldownDecision, type CodexWsCooldownOutcome,
} from "./codex-ws-cooldown";
export { CodexWsCooldownTurn } from "./codex-ws-cooldown";
export { CODEX_WS_LIVENESS_PING_INTERVAL_MS, CODEX_WS_RESPONSE_PRELUDE_TIMEOUT_MS, MAX_CODEX_WS_FRAME_BYTES, MAX_CODEX_WS_QUEUE_BYTES,
  MAX_CODEX_WS_CREATE_FRAME_BYTES, CODEX_WS_CREATE_FRAME_LIMIT_BYTES, codexWsCreateFrameExceedsLimit,
  isCodexWsQuotaObservedResponse, isCodexWsUpstreamResponse, isCodexWsPreludeProjection } from "./codex-ws-wire";
export const MIN_BOUNDED_CODEX_WS_BUN_VERSION = "1.4.0";

/**
 * Dial URL for a first-party Responses endpoint. The canonical ChatGPT backend
 * keeps its constant; the api.openai.com Responses endpoint swaps https for wss
 * on the same path. No other upstream may enter the WebSocket lane.
 */
function wsUpstreamUrlFor(httpUrl: string): string {
  if (httpUrl === CODEX_RESPONSES_HTTP_URL) return CODEX_RESPONSES_WS_URL;
  if (httpUrl === OPENAI_API_RESPONSES_URL) return httpUrl.replace(/^http(s?):/, "ws$1:");
  throw new Error("unsupported Codex WebSocket upstream");
}
export type BunRuntimeIdentity = {
  version: string;
  versionWithSha: string;
};

export type BunRuntimeGateInput = string | BunRuntimeIdentity;

export function currentBunRuntimeIdentity(): BunRuntimeIdentity {
  return {
    version: Bun.version,
    versionWithSha: Bun.version_with_sha,
  };
}

function boundedRelayVersion(input: BunRuntimeGateInput): string | null {
  if (typeof input === "string") return input.trim() || null;
  const numericVersion = input.version.trim();
  const numericMatch = /^(\d+\.\d+\.\d+)$/.exec(numericVersion);
  const detailedMatch = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\s+\([0-9a-fA-F]+\)$/.exec(
    input.versionWithSha.trim(),
  );
  if (!numericMatch || !detailedMatch) return null;
  const detailedNumeric = /^(\d+\.\d+\.\d+)/.exec(detailedMatch[1])?.[1];
  return detailedNumeric === numericMatch[1] ? detailedMatch[1] : null;
}

/**
 * Bun 1.3.14 does not propagate a stalled HTTP response socket back to a JS
 * ReadableStream producer on Windows. A real raw-TCP slow-client probe drained
 * the entire upstream despite the eager relay queue; Bun 1.4.0-canary.1 stopped
 * below one MiB. Prereleases still fail closed; release builds before 1.4.0
 * fall back to HTTP SSE.
 */
export function bunSupportsBoundedCodexWsRelay(
  runtime: BunRuntimeGateInput = currentBunRuntimeIdentity(),
): boolean {
  const version = boundedRelayVersion(runtime);
  if (!version) return false;
  if (/^\d+\.\d+\.\d+-/.test(version.trim())) return false;
  const comparison = compareBunVersions(version, MIN_BOUNDED_CODEX_WS_BUN_VERSION);
  return comparison !== null && comparison >= 0;
}

/**
 * Apply plugin rewrites to one Codex WebSocket dial and settle its proxy. `proxy` was resolved
 * for the canonical `wsUrl`. A loopback rewrite dials directly; any other rewrite gets its own
 * route (scheme and `NO_PROXY` may differ). Null means the rewritten destination needs the SSE
 * fallback, exactly as an unusable route for the canonical URL does.
 */
export function planCodexWsDial(
  wsUrl: string,
  headers: Record<string, string>,
  proxy: string | undefined,
  env: Parameters<typeof resolveProxyRoute>[1] = process.env,
): { url: string; headers: Record<string, string>; proxy: string | undefined } | null {
  const rewritten = rewriteWebSocketDial(wsUrl, headers, proxy);
  // Per-turn headers ride in each frame's client_metadata, which was prepared before the rewrite
  // and is authoritative; a pooled socket's upgrade copy is intentionally ignored. A rewriter
  // therefore cannot change them here, and the upgrade keeps the values the frame carries.
  const dialHeaders = { ...rewritten.headers };
  const reuseAcrossTurns = codexWsReuseAcrossTurnsEnabled();
  for (const name of CODEX_WS_FRAME_HEADERS) {
    if (reuseAcrossTurns) delete dialHeaders[name];
    else if (Object.hasOwn(headers, name)) dialHeaders[name] = headers[name]!;
    else delete dialHeaders[name];
  }
  if (reuseAcrossTurns && codexWsIncrementalUploadEnabled()) delete dialHeaders["x-client-request-id"];
  const dial = { ...rewritten, headers: dialHeaders };
  if (dial.url === wsUrl || isLoopbackUrl(dial.url)) return dial;
  let destination: URL;
  try {
    destination = new URL(dial.url);
  } catch {
    return null;
  }
  const route = resolveProxyRoute(destination, env);
  if (route.kind === "fallback") return null;
  return { ...dial, proxy: route.kind === "proxy" ? route.proxy : undefined };
}

export function shouldUseCodexWsUpstream(
  url: string,
  init?: RequestInit,
  runtime: BunRuntimeGateInput = currentBunRuntimeIdentity(),
  upstreamWebsocketConfigured?: boolean,
): boolean {
  if (!bunSupportsBoundedCodexWsRelay(runtime)) return false;
  if (socks5ProxyFromEnv()) return false;
  if (url === CODEX_RESPONSES_HTTP_URL && upstreamWebsocketConfigured === false) return false;
  // Bun's client WebSocket API delivers only fully assembled messages and has
  // no enforceable inbound payload limit. Keep arbitrary provider endpoints on
  // bounded HTTP/SSE until the client can reject fragmented text and binary
  // messages during ingestion rather than after allocation. The first-party
  // api.openai.com lane still requires the operator opt-in.
  if (url !== CODEX_RESPONSES_HTTP_URL
    && !(upstreamWebsocketConfigured && url === OPENAI_API_RESPONSES_URL)) return false;
  if ((init?.method ?? "GET").toUpperCase() !== "POST") return false;
  const body = init?.body;
  if (typeof body !== "string") return false;
  // Only root-level stream:true selects WS: JSON-mode calls keep the HTTP path
  // because the WS path only speaks the event protocol, and a nested
  // {"metadata":{"stream":true}} must not flip the transport. Parsing (not
  // substring matching) also keeps whitespace-formatted bodies routable.
  try {
    const parsed = JSON.parse(body) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      && (parsed as Record<string, unknown>).stream === true;
  } catch {
    return false;
  }
}

/** #9434: an HTTPS answer to a send that had already taken a socket session names why the socket did not serve it. */
function wsFellBack(response: Promise<Response>, reason: AttemptWsFallback): Promise<Response> {
  return response.then(served => {
    if (served instanceof Response) markAttemptWire(served, { transport: "https", wsFallback: reason });
    return served;
  });
}

export interface CodexWsCooldownOptions {
  enabled: boolean;
  provider: { adapter?: string; authMode?: string; baseUrl?: string; codexAccountMode?: string };
  account?: () => PoolAccountRoute | undefined;
  turn?: CodexWsCooldownTurn;
}

/**
 * Codex's forwarded conversation-window id is the only durable client generation here. It is
 * optional and unauthenticated input, so invalid values simply keep the account-scoped lane.
 */
function codexWsConversationWindow(headers: Record<string, string>): string | undefined {
  const entry = Object.entries(headers).find(([name]) => name.toLowerCase() === "x-codex-window-id");
  if (!entry) return undefined;
  const value = entry[1].trim();
  return value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value) ? value : undefined;
}

/** Only a complete, replayable canonical create may be redirected to HTTP/SSE. */
function viableCompleteCodexHttpBody(init: RequestInit): boolean {
  if (typeof init.body !== "string") return false;
  try {
    const parsed: unknown = JSON.parse(init.body);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const body = parsed as Record<string, unknown>;
    if (body.stream !== true) return false;
    if (body.previous_response_id != null || body.conversation != null || Object.hasOwn(body, "stream_id")
      || Object.hasOwn(body, "generate") || body.background === true) return false;
    return true;
  } catch {
    return false;
  }
}

/** Select the bounded WS lane or HTTP fallback, forwarding receipts at physical dispatch. */
export async function codexWsUpstreamFetch(
  url: string,
  init: RequestInit,
  sseFallback: typeof globalThis.fetch,
  runtime: BunRuntimeGateInput = currentBunRuntimeIdentity(),
  onQuota?: CodexWsQuotaObserver,
  beforeDispatch?: PhysicalHeaderGuard,
  nativeControl?: NativeResponseControl,
  beforeContinuation?: () => Promise<void>,
  onPhysicalDispatch?: (body: BodyInit | null | undefined) => void,
  /** Opt-in pre-output refusal hold (#6969); see codexWsExchange. */
  preOutputRefusalHold?: CodexWsPreOutputRefusalHold,
  onContinuationDispatch?: (frame: { body: Record<string, unknown>; text: string; explicitReasoningOverride?: boolean }) => void,
  explicitProxy?: string,
  /** Trusted admitted caller (codexWsCallerKey); scopes pooled sockets and incremental prefixes. */
  caller?: string,
  recoverPhysicalSend?: (send: () => Promise<void>, estimatedInputTokens: number) => Promise<boolean>,
  providerName?: string,
  onFrameSent?: (serviceTier: unknown, model?: unknown) => void,
  cooldown?: CodexWsCooldownOptions,
): Promise<Response> {
  const prepared = prepareCodexWsRequest(url, init);
  if (!prepared) return sseFallback(url, prepareCodexHttpInit(url, init));
  init = prepared.httpInit;
  if ((url !== CODEX_RESPONSES_HTTP_URL && url !== OPENAI_API_RESPONSES_URL)
    || !bunSupportsBoundedCodexWsRelay(runtime)) {
    return sseFallback(url, init);
  }
  const signal = init.signal ?? undefined;
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
  }

  const { frameText, headers } = prepared;
  // Never infer backend support from a model name or enable controls on a gateway.
  const control = nativeControl?.kind === "injection"
    ? ((prepared.canonical || url === OPENAI_API_RESPONSES_URL) && isInjectionRequest(JSON.parse(frameText)) ? nativeControl : undefined)
    : prepared.canonical ? nativeControl : undefined;
  if (control?.kind === "injection" && url === OPENAI_API_RESPONSES_URL) {
    const beta = headers["openai-beta"];
    if (!beta?.split(",").some(value => value.trim() === "responses_multi_agent=v1")) {
      headers["openai-beta"] = beta ? `${beta}, responses_multi_agent=v1` : "responses_multi_agent=v1";
    }
  }


  // Decide before dialing. Once the socket is open the caller already holds a
  // streaming Response, so the oversized close can only be surfaced as a stream
  // error — and a resend at that point could double-generate. Measuring the
  // frame we are about to send keeps the whole failure mode unreachable.
  // An oversized frame dials only when some socket already holds an acknowledged prefix that
  // could turn it into a delta; a cold oversized create goes straight to SSE.
  // Without an admitted caller there is no prefix this request may inherit or seed.
  const incrementalEligible = codexWsIncrementalUploadEnabled() && prepared.canonical && !control && caller !== undefined;
  if ((!incrementalEligible || !codexWsIncrementalHasRetainedState()) && codexWsCreateFrameExceedsLimit(frameText)) {
    return sseFallback(url, init);
  }

  const wsUrl = wsUpstreamUrlFor(url);
  // Bun's WebSocket also skips an explicit proxy for a destination the process NO_PROXY exempts.
  // The HTTP path refuses that route rather than dialing around it.
  if (explicitProxy && processNoProxyExempts(new URL(wsUrl))) return sseFallback(url, init);
  const proxyRoute = explicitProxy ? { kind: "proxy" as const, proxy: explicitProxy } : resolveProxyRoute(new URL(wsUrl));
  if (proxyRoute.kind === "fallback") return sseFallback(url, init);
  const proxy = proxyRoute.kind === "proxy" ? proxyRoute.proxy : undefined;
  // A genuine caller `originator` is already in these headers via the forward
  // set. Never fabricate one here: pool/forward traffic must not impersonate
  // Codex CLI, per the metadata-integrity contract. (The backend's fast lane
  // keys on WS + originator, so callers without the tag simply keep their own
  // provenance and scheduling.)

  // A local refusal is not a failed upgrade and must never enter the SSE fallback path.
  try {
    assertSendAdmission();
    assertTurnReplayAdmission();
    beforeDispatch?.(new Headers(headers));
  } catch (error) {
    return Promise.reject(error);
  }
  const cooldownEligible = cooldown?.enabled === true && prepared.canonical && url === CODEX_RESPONSES_HTTP_URL
    && control === undefined
    && isCanonicalOpenAiForwardProvider(cooldown.provider)
    && cooldown.provider.codexAccountMode !== "direct"
    && viableCompleteCodexHttpBody(init);
  let cooldownDecision: CodexWsCooldownDecision | undefined;
  let cooldownSettled = false;
  const settleCooldown = (outcome: CodexWsCooldownOutcome): void => {
    if (cooldownSettled) return;
    cooldownSettled = true;
    if (cooldownDecision) codexWsCooldown.settle(cooldownDecision, outcome);
  };
  let session: CodexWsSession;
  let frameGuard = beforeDispatch;
  try {
    // Steering keeps a private physical connection across successor responses; it
    // must never enter the idle-socket pool or move to a different credential.
    // Plugin rewrite runs per exchange, before the pool lookup. The dialled destination, its
    // headers and its proxy are all part of the reuse identity, so a pooled socket is never
    // reused for a different destination or with stale plugin headers.
    const dial = planCodexWsDial(wsUrl, headers, proxy);
    if (!dial || (explicitProxy && (dial.url !== wsUrl || dial.proxy !== explicitProxy))) return sseFallback(url, init);
    const finalCredentials = beforeDispatch?.finalCredentials;
    if (finalCredentials) {
      const effective = new Headers(dial.headers);
      try { finalCredentials(effective); } catch (error) { return Promise.reject(error); }
      frameGuard = actual => { beforeDispatch?.(actual); finalCredentials(effective); };
    }
    if (cooldownEligible && cooldown) {
      let account: PoolAccountRoute | undefined;
      try { account = cooldown.account?.(); } catch { account = undefined; }
      if (account && typeof account.id === "string" && account.id.trim().length > 0) {
        const window = codexWsConversationWindow(headers);
        const key = codexWsCooldownKey({
          ...(window !== undefined ? { window } : {}),
          account: account.id,
          destination: url,
          egress: JSON.stringify([dial.url, dial.proxy ?? null]),
        });
        const begin = () => codexWsCooldown.begin(key);
        const decision = cooldown.turn ? cooldown.turn.decide(key, begin) : begin();
        if (decision.transport === "https") return Promise.resolve().then(() => sseFallback(url, init));
        cooldownDecision = decision;
      }
    }
    // The final dial headers, after plugin rewrites, are what the WebSocket upstream receives; the
    // per-turn headers planning drops from the upgrade still reach it inside the frame metadata.
    outboundCredentials().remember(headers);
    outboundCredentials().remember(dial.headers);
    const identity = control ? null : codexWsReuseIdentity(url, dial.headers, frameText, dial.proxy, dial.url, caller, providerName);
    const reuseAcrossTurns = identity !== null && codexWsReuseAcrossTurnsEnabled();
    const pooled = identity
      ? reuseAcrossTurns
        ? await codexWsPool.acquireWaiting(identity, dial.url, dial.headers, dial.proxy, signal)
        : codexWsPool.acquire(identity, dial.url, dial.headers, dial.proxy)
      : null;
    if (reuseAcrossTurns && signal?.aborted) {
      pooled?.dispose();
      settleCooldown({ kind: "neutral", closeCode: null, stage: "setup" });
      return Promise.reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    }
    session = pooled ?? new CodexWsSession(dial.url, dial.headers, false, undefined, dial.proxy);
    if (!session.busy && !session.reserve()) {
      session.dispose();
      settleCooldown({ kind: "neutral", closeCode: null, stage: "fallback" });
      return wsFellBack(sseFallback(url, init), "session-unavailable");
    }
  } catch {
    settleCooldown({ kind: "neutral", closeCode: null, stage: "setup" });
    return wsFellBack(sseFallback(url, init), "session-unavailable");
  }
  const incrementalPlan = incrementalEligible ? prepareIncrementalFrame(session, frameText, caller) : undefined;
  const outboundPrepared = incrementalPlan ? { ...prepared, frameText: incrementalPlan.frameText } : prepared;
  if (codexWsCreateFrameExceedsLimit(outboundPrepared.frameText)) {
    session.dispose();
    settleCooldown({ kind: "neutral", closeCode: null, stage: "protocol-refusal" });
    return wsFellBack(sseFallback(url, init), "frame-too-large");
  }
  let exchange: Promise<Response>;
  try {
    exchange = codexWsExchange({
      session, url, init, prepared: outboundPrepared, incrementalPlan, sseFallback, onQuota, beforeDispatch: frameGuard,
      nativeControl: control,
      // The exchange reports the frame that actually leaves: the delta for an incremental send,
      // the full create for its cache-miss recovery (#8453 replay guard).
      beforeContinuation, onPhysicalDispatch, onContinuationDispatch, onFrameSent,
      recoverPhysicalSend: recoverPhysicalSend && (send => recoverPhysicalSend(send, estimateTokens(frameText, prepared.model))),
      preOutputRefusalHold,
      bunVersion: typeof runtime === "string" ? runtime : runtime.version,
      metadataContext: codexWsMetadataContext(init, prepared.model),
      onSettlement: settleCooldown,
      onCooldownActivity: () => {
        if (cooldownDecision) codexWsCooldown.renewProbeLease(cooldownDecision);
      },
    });
  } catch (error) {
    settleCooldown({ kind: "neutral", closeCode: null, stage: "setup" });
    throw error;
  }
  return exchange.catch(error => {
    settleCooldown({ kind: "neutral", closeCode: null, stage: "setup" });
    throw error;
  });
}

/** The binding the provider fetch attached to this send, and the requested model, for relayed metadata. */
function codexWsMetadataContext(init: RequestInit, model: string | undefined): { turnStateBinding?: string; knownModels: string[]; provider: string } {
  const binding = (init as Record<symbol, unknown>)[TURN_STATE_BINDING_INIT];
  // This upstream is the ChatGPT Codex backend, so its bundled model catalog also counts as known.
  return { ...(typeof binding === "string" ? { turnStateBinding: binding } : {}), knownModels: model ? [model] : [], provider: "openai-codex" };
}
