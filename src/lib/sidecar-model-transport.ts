import type { AdapterRequest } from "../adapters/base";
import type { AdapterEvent, OcxParsedRequest } from "../types";
import { isAnthropicInstanceId } from "../providers/anthropic-instance-id";
import { upstreamErrorCode } from "../server/responses/context-overflow";
import { MODEL_NOT_IN_PLAN_CODE, verifiedPlanRefusalMessage } from "./errors";
import { readBoundedResponseBody } from "./bounded-body";
import { formatClientRetryAfter } from "./client-retry-after";
import {
  prepareSameTarget429Wait,
  isAutomaticReplayBlocked,
  isReplayRefusalCode,
  hasExplicitClientReplayVeto,
  observedReplayRefusalCode,
  replayRefusalBodyVerdict,
  replayRefusalEvent,
  isSameTargetRetryHold,
  SendBudgetExhaustedError,
} from "./upstream-retry";
import { unwrapUpstreamRetryEvidenceError } from "../codex/auth-context";
import { HostedAdvisorSpendRefusal } from "../server/responses/policy-request-scope";
import { isLocalOAuthPoolRefusal } from "../server/responses/core-errors";
import { rateLimitRetryDelayMs } from "../providers/key-failover";
import { RequestPacingQueueOverloadError } from "../providers/request-pacing";
import { isTranslatorBudgetExceededError } from "./translator-budget";
import { withHeartbeats } from "../web-search/progress-stream";
import type { ModelTurn, IterationResponse } from "./sidecar-model";
import { LoopError } from "../server/responses/sidecar-loop-error";
import { createModelSender } from "./sidecar-model-send";

type Sender = ReturnType<typeof createModelSender>;

async function requireSuccessfulHeaders(turn: ModelTurn, prepared: IterationResponse): Promise<void> {
  const { deps, signal } = turn;
  if (prepared.response.ok) return;
  if (deps.thinkingRecovery && prepared.responseAdapter.name === "anthropic") {
    const event = await deps.thinkingRecovery.projectHttpFailure(prepared.response, signal);
    throw new LoopError(event.status ?? prepared.response.status, event.message, event);
  }
  const retryAfter = turn.search && prepared.response.status === 429 && prepared.responseAdapter.name === "google"
    ? formatClientRetryAfter(prepared.response.headers.get("retry-after")) : undefined;
  let body: Awaited<ReturnType<typeof readBoundedResponseBody>> | undefined;
  try {
    body = await readBoundedResponseBody(prepared.response, { signal });
  } catch {
    if (signal.aborted) throw turn.closed();
  }
  let formatted = "";
  const safeText = body?.displaySafe && !body.truncated ? body.text : "";
  const verdict = replayRefusalBodyVerdict(safeText);
  const upstreamCode = verdict.refusalCode ?? observedReplayRefusalCode(prepared.response)
    ?? upstreamErrorCode(safeText);
  if (isReplayRefusalCode(upstreamCode)) {
    const refusal = replayRefusalEvent(upstreamCode, verdict.explicitVeto || hasExplicitClientReplayVeto(prepared.response));
    throw new LoopError(refusal.status, refusal.message, refusal);
  }
  if (safeText.trim() && prepared.responseAdapter.formatErrorBody) {
    try {
      formatted = prepared.responseAdapter.formatErrorBody(
        prepared.response.status,
        prepared.response.headers,
        safeText,
      ).trim();
    } catch { /* formatter hooks are best-effort; unsafe raw text is never the fallback */ }
  }
  const planMessage = safeText ? verifiedPlanRefusalMessage(prepared.response, safeText) : undefined;
  if (planMessage !== undefined) {
    throw new LoopError(400, `Provider error 400: ${planMessage}`,
      { type: "error", status: 400, message: planMessage, errorType: "invalid_request_error", code: MODEL_NOT_IN_PLAN_CODE },
      { upstreamCode: MODEL_NOT_IN_PLAN_CODE, nonReplayable: verdict.explicitVeto || isAutomaticReplayBlocked(prepared.response), verifiedPlanRefusal: true });
  }
  const suffix = formatted ? `: ${formatted.slice(0, 400)}` : "";
  throw new LoopError(prepared.response.status, `Provider error ${prepared.response.status}${suffix}`, undefined,
    { upstreamCode, nonReplayable: verdict.explicitVeto || isAutomaticReplayBlocked(prepared.response), retryAfter });
}

function canRotate(turn: ModelTurn, prepared: IterationResponse): boolean {
  const { parsed, response } = prepared;
  if (isAutomaticReplayBlocked(response)) return false;
  const { status } = response;
  const provider = turn.deps.incomingMeta.providerName;
  if (status === 429 || (parsed._kiroAuthContext && (status === 400 || status === 403))) return true;
  if (turn.search && turn.outputStarted) return false;
  return ((status === 401 || status === 403) && isAnthropicInstanceId(provider))
    || (status === 403 && turn.search && provider === "google-antigravity");
}

function discard(response: Response) {
  try { void response.body?.cancel().catch(() => undefined); } catch { /* already closed */ }
}

async function* rotateAccounts(turn: ModelTurn, sender: Sender, prepared: IterationResponse) {
  const { deps, signal, usage } = turn;
  while (canRotate(turn, prepared) && deps.on429) {
    const { response, parsed } = prepared;
    const rotated = await deps.on429(response.headers.get("retry-after"), response.headers,
      parsed, response, ...(turn.search ? [usage.preview()] as const : [] as const));
    if (!rotated) break;
    usage.rotate();
    const retain = turn.search && response.status === 403
      && deps.incomingMeta.providerName === "google-antigravity" && rotated.recoveryKind === "oauth-account-403";
    if (!retain) discard(response);
    turn.adapter = rotated.adapter;
    yield { type: "heartbeat" } as const;
    try {
      prepared = await sender.fetchOnce(turn.adapter, rotated.recoveryKind);
    } catch (error) {
      if (!retain || signal.aborted || sender.expired() || isTranslatorBudgetExceededError(error)) throw error;
      break;
    }
    if (retain) discard(response);
  }
  return prepared;
}

function transportError(turn: ModelTurn, sender: Sender, error: unknown, retry: boolean): never {
  if (!retry && isTranslatorBudgetExceededError(error)) throw error;
  if (!retry && error instanceof SendBudgetExhaustedError) {
    if (turn.search) throw error;
    throw new LoopError(429, error.message,
      { type: "error", status: 429, errorType: "rate_limit_error", code: error.code, message: error.message, retryable: false });
  }
  if ((retry || !turn.search) && turn.signal.aborted) throw turn.closed();
  if (sender.expired()) throw sender.timeout();
  if (turn.signal.aborted) throw turn.closed();
  const refusal = unwrapUpstreamRetryEvidenceError(error);
  if (isLocalOAuthPoolRefusal(refusal)) throw refusal;
  if (retry && !turn.search) throw error;
  if (refusal instanceof HostedAdvisorSpendRefusal) throw new LoopError(400, refusal.message, refusal.event());
  if (error instanceof LoopError || error instanceof SendBudgetExhaustedError || isTranslatorBudgetExceededError(error)
    || (!retry && error instanceof RequestPacingQueueOverloadError)) throw error;
  throw new LoopError(502, `Provider unreachable: ${error instanceof Error ? error.message : String(error)}`);
}

export async function* prepareModel(turn: ModelTurn, iterParsed: OcxParsedRequest): AsyncGenerator<AdapterEvent, IterationResponse> {
  const { deps, signal, messages } = turn;
  const { parsed, retryOn429Policy: rateLimitRetryPolicy } = deps;
  const sender = createModelSender(turn, iterParsed);
  const { fetchOnce } = sender;
  try {
    let prepared = await fetchOnce(turn.adapter);
    while (
      prepared.response.status === 429 && !isAutomaticReplayBlocked(prepared.response) && !isSameTargetRetryHold(prepared.response)
      && rateLimitRetryPolicy != null
      && turn.rateLimitRetries < rateLimitRetryPolicy.attempts
    ) {
      turn.rateLimitRetries += 1;
      const retryAfterHeader = prepared.response.headers.get("retry-after");
      sender.clear();
      try {
        yield* prepareSameTarget429Wait({
          body: prepared.response.body,
          signal,
          delayMs: rateLimitRetryDelayMs(rateLimitRetryPolicy, retryAfterHeader, Date.now()),
          heartbeatIntervalMs: turn.retryHeartbeatMs,
        });
      } catch {
        throw turn.closed();
      }
      if (signal.aborted) throw turn.closed();
      sender.reset();
      yield { type: "heartbeat" };
      prepared = await fetchOnce(turn.adapter, "rate-limit-429");
    }
    prepared = yield* rotateAccounts(turn, sender, prepared);
    let imageReplacement: AdapterRequest | undefined;
    if (!isAutomaticReplayBlocked(prepared.response) && deps.imageRecovery && prepared.response.status === 413) {
      sender.clear();
      const recovered = yield* withHeartbeats(deps.imageRecovery(prepared.response, iterParsed, prepared.responseAdapter, signal), signal);
      prepared.response = recovered.response;
      imageReplacement = recovered.request;
      if (recovered.response.ok && imageReplacement) {
        messages.splice(0, messages.length, ...iterParsed.context.messages);
        parsed._anthropicImageOwner = iterParsed._anthropicImageOwner;
      }
    }
    if (!imageReplacement && !isAutomaticReplayBlocked(prepared.response) && await deps.thinkingRecovery?.prepareHttp(prepared.response, prepared.responseAdapter.name, iterParsed)) {
      discard(prepared.response);
      sender.invalidate();
      prepared = await fetchOnce(turn.adapter, "opaque-blob-rejection");
    }
    sender.clear();
    await requireSuccessfulHeaders(turn, prepared);
    return { ...prepared, retryThinking: async () => {
      sender.invalidate();
      sender.reset();
      try {
        const replacement = await fetchOnce(prepared.responseAdapter, "opaque-blob-rejection");
        if (turn.search) {
          sender.clear();
          await requireSuccessfulHeaders(turn, replacement);
        }
        return replacement;
      } catch (error) {
        return transportError(turn, sender, error, true);
      } finally {
        sender.clear();
        deps.onIterationEnd?.();
      }
    } };
  } catch (error) {
    return transportError(turn, sender, error, false);
  } finally {
    sender.clear();
    deps.onIterationEnd?.();
  }
}
