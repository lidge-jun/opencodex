import { randomUUID } from "node:crypto";
import { rememberResponseState } from "../responses/state";
import { markResponseNonReplayable } from "../lib/upstream-retry";
import type { AgyDelegationTaskResult } from "../agy-delegation/types";
import type { AgyDelegationSessionPool } from "./agy-session-pool";
import type { ComboAgyLaneEntry } from "./combo-agy-session-registry";
import { forgetComboAgyLane, rememberComboAgyLane } from "./combo-agy-session-registry";
import type { ComboAgySwitchBoundaryKind } from "./combo-agy-handoff";
import type { WorkspaceAuthResult } from "./combo-agy-contract";
import type { ExecuteComboAgyDelegationParams, ComboAgyDelegationOutcome } from "./combo-agy-contract";
import { encodeResponsesPayload, mapDelegationFailure } from "./combo-agy-response";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export async function finishComboAgyDelegation({ params, result, current, reusingSession, promptAdmitted, pool, auth, selectedModel, boundaryKind }: {
  params: ExecuteComboAgyDelegationParams;
  result: AgyDelegationTaskResult;
  current: ComboAgyLaneEntry | undefined;
  reusingSession: boolean;
  promptAdmitted: boolean;
  pool: AgyDelegationSessionPool;
  auth: WorkspaceAuthResult;
  selectedModel: string;
  boundaryKind: ComboAgySwitchBoundaryKind;
}): Promise<ComboAgyDelegationOutcome> {
  if (result.status !== "completed") {
    if (reusingSession && promptAdmitted && current && current === params.activeSession && !pool.hasSession(current.delegationSessionId)) {
      forgetComboAgyLane(params.lane, params.comboId, params.ownerPrincipal);
    }
    if (result.status === "partial" && result.completion.stopReason === "max_tokens"
      && !result.completion.permissionRefused && !result.diagnostics.cleanupUnconfirmed && !params.abortSignal?.aborted) {
      const responseId = `resp_agy_${randomUUID()}`;
      const response = encodeResponsesPayload({
        id: responseId, model: params.responseModel, text: result.summary, usage: result.usage,
        stream: asRecord(params.body)?.stream === true, incomplete: true, continuationUnavailable: true,
      });
      markResponseNonReplayable(response);
      return { ok: true, incomplete: true, response, responseId, usage: result.usage, boundaryKind: boundaryKind };
    }
    const mapped = mapDelegationFailure(result, params.abortSignal?.aborted === true, promptAdmitted);
    return {
      ok: false,
      retryable: mapped.retryable,
      status: mapped.status,
      errorCode: mapped.errorCode,
      response: mapped.response,
    };
  }

  const responseId = `resp_agy_${randomUUID()}`;
  const stream = asRecord(params.body)?.stream === true;
  // A completed writer must never be retried just because its continuation was superseded.
  const canPublish = reusingSession ? current === params.activeSession : !current;
  const sessionId = params.lane && canPublish ? result.sessionId : undefined;
  const continuationUnavailable = Boolean(params.lane && !sessionId);
  if (params.lane && sessionId) {
    rememberComboAgyLane({
      lane: params.lane,
      comboId: params.comboId,
      provider: params.target.provider,
      model: params.target.model,
      delegationSessionId: sessionId,
      workspacePath: auth.workspacePath,
      ownerPrincipal: params.ownerPrincipal,
      executionMode: auth.executionMode,
      lastResponseId: responseId,
      turn: params.activeSession?.turn,
    });
  } else if (result.sessionId) {
    await pool.closeSession(result.sessionId).catch(() => { /* Completed work must not be replayed on cleanup failure. */ });
  }
  params.onSuccess?.({ model: selectedModel, usage: result.usage, responseId, sessionId: params.lane ? sessionId : undefined });
  const notice = continuationUnavailable
    ? "\n\nThis task completed, but its Antigravity session cannot be continued. Do not repeat completed work."
    : "";
  const response = encodeResponsesPayload({
    id: responseId, model: params.responseModel, text: (result.summary ?? "") + notice,
    usage: result.usage, stream, continuationUnavailable,
    onCompletedPayload: !continuationUnavailable && params.retainResponseState ? payload => {
      try {
        rememberResponseState(params.body, payload, undefined, {
          force: true, replayOwnerKey: params.replayOwnerKey, connectionScope: params.replayConnectionScope,
          clientThreadId: params.clientThreadId,
        });
      } catch {
        // A continuation-cache failure must not turn a completed delegated task into a failed response.
      }
    } : undefined,
  });
  if (continuationUnavailable) markResponseNonReplayable(response);
  return { ok: true, response, responseId, sessionId, usage: result.usage, boundaryKind: boundaryKind };
}
