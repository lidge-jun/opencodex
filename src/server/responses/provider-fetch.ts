import { slimOutboundCodexHistory } from "./history-slim";
import type { PhysicalSendRecovery } from "../../lib/request-execution-budget";
import type { NativeResponseControl } from "./native-response-control";
import { codexWsCallerKey, codexWsIncrementalUploadEnabled } from "./codex-ws-incremental";
import { PROVIDER_HEADER_DEADLINE as HEADER_DEADLINE, type ProviderHeaderDeadline as HeaderDeadline } from "../../lib/provider-admission-wait";
import type { CodexWsPreOutputRefusalHold } from "./codex-ws-wire";
import { CodexWsCooldownTurn, codexWsUpstreamFetch, currentBunRuntimeIdentity, shouldUseCodexWsUpstream, type BunRuntimeGateInput } from "./ws-upstream";
import { PRE_PARSED_CODEX_WS_BODY } from "./codex-ws-request";
import type { OcxProviderConfig } from "../../types";
import { requestPacingMaxConcurrentRequests, trackProviderRequestSlotBody, waitForProviderRequestSlot, type ProviderRequestSlot } from "../../providers/request-pacing";
import { withUpstreamHttpVersion } from "../../lib/upstream-http-version";
import { providerTlsFetch } from "../../lib/provider-tls-profile";
import { inheritPassiveKeyProof, markPassiveKeyTransparent } from "../../lib/passive-key-fetch-proof";
import type { CodexWsQuotaObserver } from "./codex-ws-metadata";
import { configuredOutboundFetch } from "../../lib/proxy-env";
import { hasUpstreamRewriters } from "../../plugins/upstream-hooks";
import { describeProviderEgressForLog, bindProviderSocketRoute, markEgressTransparentExecutor, providerEgressSendInit, providerEgressIsExplicit, resolveProviderEgress, type PoolAccountRoute, type ProviderEgressBinding } from "../../lib/provider-egress";
import { redactSecretString } from "../../lib/redact";
import { inheritTlsContextProof, markTlsContextTransparentExecutor } from "../../lib/tls-context-proof";
import { isCanonicalCodexResponsesUrl, prepareNanoGptRequestBody } from "./request-compression";
import { redeemOutboundTurnState, TURN_STATE_BINDING_INIT, turnStateBinding } from "../turn-state-handles";
import { EXECUTOR_PHYSICAL_SEND_RECEIPT, markPhysicalSendReceiptExecutor, registerAdapterSupportExecutor } from "../../lib/executor-physical-send-receipt";
import { currentTurnReplayState } from "../../lib/turn-replay-gate";
import { observeTurnReplayReceipt } from "../../lib/turn-replay-receipt";
import { sendWithConnectionPolicy, PHYSICAL_DISPATCH, HTTP_WIRE_SEND, PHYSICAL_SEND_GUARD, PREPARED_BODY, physicalSendGuardInit, physicalSendObserverInit, type AccountAutoPauseObserver, type PhysicalHeaderGuard } from "./http-send";

const egressWebsocketDowngradeWarned = new Set<string>();
/** A provider name is configuration-controlled, so the notice set is bounded like any cache. */
const EGRESS_DOWNGRADE_NOTICE_LIMIT = 64;
const pacingWebsocketDowngradeWarned = new Set<string>();

const WS_FALLBACK_RECEIPT = Symbol.for("opencodex.ws-fallback-receipt");

// Announce once, per provider, that an explicit egress route moved this provider off the WebSocket
// fast lane.
function warnEgressWebsocketDowngradeOnce(providerName: string, egress: string): void {
  if (egressWebsocketDowngradeWarned.has(providerName)) return;
  if (egressWebsocketDowngradeWarned.size >= EGRESS_DOWNGRADE_NOTICE_LIMIT) return;
  egressWebsocketDowngradeWarned.add(providerName);
  console.warn(
    `[opencodex] provider ${JSON.stringify(redactSecretString(providerName))} declares egress ${egress}; the WebSocket upstream `
    + "selects its proxy from the process environment and cannot carry a per-provider route, "
    + "so these turns are served over HTTP/SSE.",
  );
}

interface PaceAwareFetch {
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
  pacingSlotAcquired?: boolean;
  pacingSlot?: ProviderRequestSlot;
  /** A runTurn transport holds one concurrency lease across overlapping physical sends. */
  turnScopedPacing?: boolean;
  /** Captured selected-account observer, attached before the native WS send. */
  onCodexWsQuota?: CodexWsQuotaObserver;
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
  codexWsCaller?: string;
  account?: () => PoolAccountRoute | undefined;
  codexWsCooldown?: CodexWsCooldownTurn;
  /** Revalidate/rebuild a queued request at its physical send boundary, after pacing. */
  dispatchOverride?: (input: Parameters<typeof globalThis.fetch>[0], init: RequestInit, execute: typeof globalThis.fetch,
    reacquirePacing?: (provider: OcxProviderConfig, modelId?: string) => Promise<void>) => Promise<Response>;
}

function providerTransport(provider: OcxProviderConfig, options: ProviderFetchOptions) {
  const providerName = options.providerName ?? "<unnamed provider>";
  const customExecutor = (provider as OcxProviderConfig & { fetch?: typeof globalThis.fetch }).fetch;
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
  const dispatch = markEgressTransparentExecutor(Object.assign(
    (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) =>
      sendWithConnectionPolicy(transport, input, init, egressBinding),
    { preconnect },
  ) as typeof globalThis.fetch);
  inheritPassiveKeyProof(dispatch, transport);
  inheritTlsContextProof(dispatch, transport);
  return { providerName, customExecutor, base, transport, egressBinding, egressFor, preconnect, dispatch };
}

function attachPreParsedWsInit(
  resolvedWsInit: RequestInit,
  originalBody: BodyInit | null | undefined,
  parsedWsBody: Record<string, unknown> | undefined,
  binding: string | undefined,
): RequestInit {
  return {
    ...resolvedWsInit,
    [TURN_STATE_BINDING_INIT]: binding,
    ...(parsedWsBody && resolvedWsInit.body === originalBody ? { [PRE_PARSED_CODEX_WS_BODY]: parsedWsBody } : {}),
  } as RequestInit;
}

/** Compose provider pacing and transport admission; receipts run only at executor entry. */
export function providerFetch(
  provider: OcxProviderConfig,
  runtime: BunRuntimeGateInput = currentBunRuntimeIdentity(),
  options: ProviderFetchOptions = {},
): ProviderFetch {
  const { providerName, customExecutor, base, transport, egressBinding, egressFor, preconnect, dispatch } = providerTransport(provider, options);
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
      // Refuse before any dispatch side effect where that is sound.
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
    let parsedWsBody: Record<string, unknown> | undefined;
    if (!options.httpOnly && typeof input === "string" && init
      && shouldUseCodexWsUpstream(input, init, runtime, upstreamWebsocket, parsed => { parsedWsBody = parsed; })) {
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
      const consumeParsed = () => { const value = parsedWsBody; parsedWsBody = undefined; return value; };
      const wsSend = codexWsExecutor((url: Parameters<typeof globalThis.fetch>[0], wsInit?: RequestInit) => codexWsUpstreamFetch(String(url),
        attachPreParsedWsInit(finalWsInit(url, wsInit ?? init), init.body, consumeParsed(), turnStateBinding(providerName, sendHeaders(wsInit ?? init))),
        fallback, runtime, options.onCodexWsQuota, options.beforeDispatch, options.nativeControl,
        async () => { (await waitForPacing(init.signal ?? undefined))?.release(); }, notifyOnce, options.preOutputRefusalHold,
        options.onContinuationDispatch, explicitWsProxy, options.codexWsCaller,
        async (send, estimatedInputTokens) => recoverPhysicalSend ? recoverPhysicalSend(async dispatch => {
          // The recovery frame is a fresh physical start: its own permit (#8149 send ceiling)
          // is claimed first, then the replay guard records the full frame that left (#8453).
          recoveryDispatch = body => { dispatch(); options.onRecoveryPhysicalDispatch?.(body); };
          try { await send(); } finally { recoveryDispatch = undefined; }
        }, estimatedInputTokens) : false, options.providerName, observe && ((serviceTier, model) => observe({ serviceTier, model })),
        provider.upstreamWebsocketCooldown === true ? { enabled: true, provider, account: options.account, turn: cooldownTurn } : undefined),
        { provider, http: markEgressTransparentExecutor(fallback) });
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
