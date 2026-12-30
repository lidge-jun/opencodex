import {
  type AdapterEvent,
  type OcxParsedRequest,
  namespacedToolName,
  toolChoiceToolPredicate,
} from "../types";
import { produceToolEvents, type ToolLoop, type ToolRound } from "./sidecar-tool-loop";
import { bridgeToResponsesSSE } from "../bridge";
import { guardEmptyToolCatalogStream } from "./empty-tool-catalog";
import { markSidecarContextOverflow, sidecarLoopTerminalEvent } from "../server/responses/context-overflow";
import { markVerifiedModelNotInPlanResponse } from "./errors";
import { SendBudgetExhaustedError } from "./upstream-retry";
import { localOAuthPoolRefusalEvent, localOAuthPoolRefusalResponse } from "../server/responses/core-errors";
import { isTranslatorBudgetExceededError } from "./translator-budget";
import { type SidecarDeps, type ModelTurn, type IterationResponse, assertReplayAllowed } from "./sidecar-model";
import { jsonError, LoopError, loopFailure } from "../server/responses/sidecar-loop-error";
import { prepareModel } from "./sidecar-model-transport";

const SSE_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  "Connection": "keep-alive",
  "X-Accel-Buffering": "no",
};

function refusalContext(deps: SidecarDeps) {
  return { comboAttempt: deps.incomingMeta.comboAttempt, logCtx: deps.proxyErrorContext as { errorCode?: string } | undefined };
}

function firstFailure(deps: SidecarDeps, e: unknown): Response {
  const localRefusal = localOAuthPoolRefusalResponse(e, refusalContext(deps));
  if (localRefusal) return localRefusal;
  if (e instanceof LoopError) {
    const failure = loopFailure(e);
    const event = e.event ?? (failure.nonReplayable ? sidecarLoopTerminalEvent(failure) : undefined);
    const failed = markSidecarContextOverflow(jsonError(e.status, e.message, event), failure);
    if (e.detail?.retryAfter !== undefined) failed.headers.set("Retry-After", e.detail.retryAfter);
    if (failure.verifiedPlanRefusal) markVerifiedModelNotInPlanResponse(failed);
    return failed;
  }
  if (e instanceof SendBudgetExhaustedError) return jsonError(429, e.message,
    { type: "error", message: e.message, errorType: "rate_limit_error", code: e.code, retryable: false });
  throw e;
}

function streamError(turn: ModelTurn, e: unknown): Extract<AdapterEvent, { type: "error" }> {
  const { deps } = turn;
  const local = localOAuthPoolRefusalEvent(e, refusalContext(deps));
  if (local) return local;
  if (isTranslatorBudgetExceededError(e)) return {
    type: "error", status: 502, errorType: "upstream_error", code: e.code,
    message: "upstream translation buffer exceeded the safe limit",
  };
  if (turn.search && e instanceof SendBudgetExhaustedError) return {
    type: "error", status: 429, errorType: "rate_limit_error", code: e.code, message: e.message, retryable: false,
  };
  if (e instanceof LoopError) {
    const terminal = sidecarLoopTerminalEvent(loopFailure(e));
    if (terminal) return terminal;
    if (!turn.search) return { type: "error", message: e.message, status: e.status, ...e.event };
    if (e.event) return e.event;
    if (deps.thinkingRecovery) return { type: "error", status: e.status, errorType: "upstream_error", message: e.message };
  }
  return { type: "error", message: e instanceof Error ? e.message : String(e) };
}

async function* prepare(turn: ModelTurn, parsed: OcxParsedRequest, collect?: ToolLoop<ToolRound>["collect"]) {
  if (collect && turn.adapter.runTurn) return await collect(parsed);
  return yield* prepareModel(turn, parsed);
}

export async function runSidecarToolLoop<Round extends ToolRound>(turn: ModelTurn, loop: ToolLoop<Round>): Promise<Response> {
  const { deps, internalAbort } = turn;
  const { parsed, incomingMeta: { translatorBudget } } = deps;
  let first: IterationResponse | undefined;
  if (!loop.collect || !turn.adapter.runTurn) {
    try {
      const it = prepare(turn, loop.schema(loop.budget.eagerForced ?? false));
      let next = await it.next();
      while (!next.done) next = await it.next();
      first = next.value;
    } catch (error) {
      turn.detach();
      loop.recordFailure?.(error);
      return firstFailure(deps, error);
    }
  }

  const toolNsMap = new Map<string, { namespace: string; name: string; freeform?: true }>();
  const freeform = new Set<string>();
  const toolSearch = new Set<string>();
  const requestedTools = parsed.context.tools ?? [];
  const toolAllowed = toolChoiceToolPredicate(parsed.options.toolChoice, requestedTools);
  for (const t of requestedTools) {
    if (!toolAllowed(t)) continue;
    if (t.namespace) {
      toolNsMap.set(namespacedToolName(t.namespace, t.name), {
        namespace: t.namespace,
        name: t.name,
        ...(t.freeform ? { freeform: true } : {}),
      });
    }
    if (t.freeform) freeform.add(t.name);
    if (t.toolSearch) toolSearch.add(t.name);
  }

  const events = produceToolEvents(loop, first, {
    beforeNext: () => assertReplayAllowed(turn),
    prepare: parsed => prepare(turn, parsed, loop.collect),
    *failure(error) {
      if (turn.search) yield* turn.browser.release();
      loop.recordFailure?.(error);
      turn.usage.take(error instanceof LoopError ? error.event?.usage : undefined);
      yield loop.failure(streamError(turn, error));
    },
    detach: turn.detach,
  });
  const sse = bridgeToResponsesSSE(
    guardEmptyToolCatalogStream(events, deps.clientToolCatalogRestriction, translatorBudget), parsed._responseModelId ?? parsed.modelId, toolNsMap, freeform, toolSearch, () => {
      loop.cancel?.();
      internalAbort.abort("client closed responses stream");
    }, turn.search ? undefined : 2_000,
    {
      translatorBudget, proxyErrorContext: deps.proxyErrorContext,
      replayCacheScope: parsed._reasoningReplayScope,
      ...(deps.clientToolCatalogRestriction ? { ...deps.clientToolCatalogRestriction, enforceDeclaredToolNames: false } : {}),
      ...(deps.forceEmptyResponseId ? { responseId: "" } : {}),
      ...(deps.terminalRefusalAsFailed ? { terminalRefusalAsFailed: true } : {}),
      ...(deps.escapeMemoryCitationTags === false ? { escapeMemoryCitationTags: false } : {}),
      hideThinkingSummary: parsed.options.hideThinkingSummary,
      chatRawReasoningVisible: deps.chatRawReasoningVisible,
      hideRawReasoning: parsed.options.hideRawReasoning,
      rawReasoningAsSummary: parsed.options.rawReasoningAsSummary,
      ...(deps.stallTimeoutSec !== undefined ? { stallTimeoutSec: deps.stallTimeoutSec } : {}),
      ...(deps.onFirstOutput ? { onFirstOutput: deps.onFirstOutput } : {}),
      ...(deps.onUsage ? { onUsage: turn.usage.report } : {}),
      ...(deps.onCompletedResponse ? { onCompletedResponse: deps.onCompletedResponse } : {}),
    },
  );
  return new Response(sse, { headers: SSE_HEADERS });
}
