import { bindAnthropicRejectionResponse } from "../adapters/anthropic-rejection-memo";
import type { AdapterRequest, ProviderAdapter } from "../adapters/base";
import type { OcxParsedRequest } from "../types";
import type { AttemptRecoveryKind } from "../usage/log";
import { pacingHeaderDeadline } from "../web-search/header-deadline";
import {
  UPSTREAM_RESET_REPLAY_REFUSED_CODE,
  applyUpstreamRecoveryInit,
  fetchWithResetRetry,
  hasUpstreamReplayRefusal,
  replayRefusalEvent,
} from "./upstream-retry";
import { clearableDeadline } from "./abort";
import { releaseProviderRequestSlot, sendTrackingRequestSlot } from "../providers/request-pacing";
import type { ModelTurn, IterationResponse } from "./sidecar-model";
import { LoopError } from "../server/responses/sidecar-loop-error";

type Deadline = ReturnType<typeof pacingHeaderDeadline> | ReturnType<typeof clearableDeadline>;

export function createModelSender(turn: ModelTurn, iterParsed: OcxParsedRequest) {
  const { deps, connectTimeoutMs, signal, search } = turn;
  const newDeadline = () => (search ? pacingHeaderDeadline : clearableDeadline)(connectTimeoutMs, signal);
  let headerDeadline = newDeadline();
  let cachedRequest: AdapterRequest | undefined;
  let cachedAdapter: ProviderAdapter | undefined;
  let postDispatched = false;
  const clear = () => headerDeadline.clear();
  const reset = () => { headerDeadline = newDeadline(); };
  const invalidate = () => { cachedRequest = undefined; cachedAdapter = undefined; };
  const timeout = () => {
    if (search) return new LoopError(504, `Provider response-header timeout after ${connectTimeoutMs}ms during web-search`,
      undefined, undefined, { code: "header_timeout", value: connectTimeoutMs });
    if (!postDispatched) return new LoopError(504, `Provider response-header timeout after ${connectTimeoutMs}ms during image-bridge`);
    const refusal = replayRefusalEvent(UPSTREAM_RESET_REPLAY_REFUSED_CODE);
    return new LoopError(refusal.status, refusal.message, refusal);
  };
  async function fetchOnce(requestAdapter: ProviderAdapter, recovery?: AttemptRecoveryKind): Promise<IterationResponse> {
    turn.errorUsage = undefined;
    postDispatched = false;
    if (!cachedRequest || cachedAdapter !== requestAdapter) {
      const meta = search ? { ...deps.incomingMeta, headers: turn.headers! } : {
        headers: new Headers(turn.headers),
        ...(deps.incomingMeta.providerName ? { providerName: deps.incomingMeta.providerName } : {}),
      };
      cachedRequest = await requestAdapter.buildRequest(iterParsed, {
        ...meta, abortSignal: headerDeadline.signal, translatorBudget: deps.incomingMeta.translatorBudget,
      });
      try { deps.onRequestBuilt?.(cachedRequest); } catch { /* diagnostics are best-effort */ }
      cachedAdapter = requestAdapter;
    }
    const request = cachedRequest;
    let awaitingHeaders = true;
    let physicalSends = 0;
    let candidate: { recovery?: AttemptRecoveryKind } | undefined;
    const dispatched = () => {
      if (search && !candidate) return;
      if (awaitingHeaders) turn.usage.dispatch();
      if (search) {
        const receipt = { ...candidate, ordinal: ++physicalSends };
        candidate = undefined;
        if (requestAdapter.fetchResponse) deps.incomingMeta.onPhysicalSend?.(receipt);
        turn.onPhysicalSend?.(receipt);
      }
    };
    const routed = deps.fetchForRequest?.(request, iterParsed, requestAdapter, recovery, dispatched);
    const executor = routed ?? turn.fetchImpl;
    const note = (kind?: AttemptRecoveryKind) => {
      candidate = kind ? { recovery: kind } : {};
      if (!routed?.reportsPhysicalDispatch) dispatched();
    };
    let response: Response;
    try {
      const send = {
        request, requestAdapter, executor, recovery, note, deadline: () => headerDeadline,
        markPost: () => { if (!search && request.method.toUpperCase() === "POST") postDispatched = true; },
        awaiting: () => awaitingHeaders, reset,
      };
      response = requestAdapter.fetchResponse
        ? await sendAdapter(turn, send)
        : await sendGeneric(turn, send);
    } finally {
      awaitingHeaders = false;
      request.releaseBodyObservation?.();
    }
    if (!search) clear();
    if (!response.ok) await hasUpstreamReplayRefusal(response, search ? headerDeadline.signal : signal,
      { requireCompleteBody: [400, 401, 403, 413, 429].includes(response.status) });
    signal.throwIfAborted();
    bindAnthropicRejectionResponse(request, response);
    return { parsed: iterParsed, response, responseAdapter: requestAdapter,
      resolveAdvisorCall: turn.advisorResolver?.(iterParsed) };
  }
  return { clear, reset, timeout, invalidate, fetchOnce, expired: () => headerDeadline.didExpire() };
}

interface Send {
  request: AdapterRequest;
  requestAdapter: ProviderAdapter;
  executor: typeof globalThis.fetch;
  recovery?: AttemptRecoveryKind;
  note: (kind?: AttemptRecoveryKind) => void;
  deadline: () => Deadline;
  reset: () => void;
  markPost: () => void;
  awaiting: () => boolean;
}

async function pacedMediaSend(turn: ModelTurn, send: Send, run: () => Promise<Response>): Promise<Response> {
  send.deadline().clear();
  const slot = (await turn.waitForRequestSlot?.(turn.signal)) || undefined;
  send.reset();
  try {
    return await sendTrackingRequestSlot(slot, run);
  } finally {
    releaseProviderRequestSlot(slot);
  }
}

function sendAdapter(turn: ModelTurn, send: Send) {
  const { deps } = turn;
  const run = () => {
    const deadline = send.deadline();
    return send.requestAdapter.fetchResponse!(send.request, {
      abortSignal: deadline.signal, timeoutMs: turn.connectTimeoutMs, returnRawErrors: true, stream: true,
      executor: "pacedFetch" in deadline ? deadline.pacedFetch(send.executor) : send.executor,
      sendBudget: deps.incomingMeta.sendBudget,
      onPhysicalSend: receipt => {
        send.markPost();
        if (send.awaiting() && receipt.ordinal === 1) deps.onAttemptSend?.(send.recovery);
        send.note(receipt.recovery ?? send.recovery);
        if (!turn.search) deps.incomingMeta.onPhysicalSend?.(receipt);
      },
      onRecoveryWithheld: deps.incomingMeta.onRecoveryWithheld,
    });
  };
  return turn.search ? run() : pacedMediaSend(turn, send, run);
}

function sendGeneric(turn: ModelTurn, send: Send) {
  const { request } = send;
  return fetchWithResetRetry(retryRecovery => {
    const note = () => {
      const recovery = retryRecovery ?? send.recovery;
      turn.deps.onAttemptSend?.(recovery);
      send.note(recovery);
    };
    const run = () => {
      const deadline = send.deadline();
      const executor = "pacedFetch" in deadline ? deadline.pacedFetch(send.executor, note) : send.executor;
      if (!turn.search) note();
      const headers = new Headers(request.headers);
      if (!headers.has("accept-encoding")) headers.set("accept-encoding", "identity");
      send.markPost();
      return executor(request.url, applyUpstreamRecoveryInit({
        method: request.method, redirect: "manual", headers, body: request.body, signal: deadline.signal,
      }, retryRecovery));
    };
    return turn.search ? run() : pacedMediaSend(turn, send, run);
  }, { replaySafe: true, abortSignal: send.deadline().signal, label: `${turn.kind}-loop` });
}
