import type { CodexAuthContext } from "../codex/auth-context";
import type { CodexAffinityMove, CodexAffinityReason } from "../codex/routing";
import { isKnownAffinityReason } from "../usage/log-normalize";
import type { RequestLogContext } from "./request-log";

export function noteAffinityMove(
  logCtx: RequestLogContext,
  move: CodexAffinityMove,
  reason: CodexAffinityReason,
): void {
  logCtx.affinity = move;
  logCtx.affinityReason = reason;
  (logCtx.affinityMoveReasons ??= []).push(reason);
}

export function noteCodexSelectionAffinity(logCtx: RequestLogContext, authCtx: CodexAuthContext): void {
  const decision = authCtx.affinityDecision;
  if (!decision) return;
  logCtx.affinity = decision.move;
  logCtx.affinityReason = decision.reason;
}

/** The affinity scope a released binding belonged to: one thread, one model lane. */
export interface AffinityModelLane {
  model: string;
  /** Thread/conversation that owns the binding; omitted when the caller has no thread identity. */
  conversationId?: string;
}

/**
 * Release reasons waiting for the request that can report them (#4546, #4598).
 *
 * Bounded like the routing-side map it mirrors: this is a diagnostic, and an unbounded map keyed
 * by conversation is a leak.
 */
const pendingNoAccountReasons = new Map<string, CodexAffinityReason>();
const MAX_PENDING_NO_ACCOUNT_REASONS = 1024;

function affinityLaneKey(lane: AffinityModelLane): string {
  return `${lane.conversationId ?? ""}\u0000${lane.model}`;
}

export function noteNoAccountAffinityReason(lane: AffinityModelLane, reason: CodexAffinityReason): void {
  if (!isKnownAffinityReason(reason)) return;
  const key = affinityLaneKey(lane);
  if (!pendingNoAccountReasons.has(key) && pendingNoAccountReasons.size >= MAX_PENDING_NO_ACCOUNT_REASONS) {
    const oldest = pendingNoAccountReasons.keys().next();
    if (!oldest.done) pendingNoAccountReasons.delete(oldest.value);
  }
  pendingNoAccountReasons.set(key, reason);
}

export function takeNoAccountAffinityReason(lane: AffinityModelLane): CodexAffinityReason | undefined {
  const key = affinityLaneKey(lane);
  const reason = pendingNoAccountReasons.get(key);
  if (reason !== undefined) pendingNoAccountReasons.delete(key);
  return reason;
}

/** Test-only process-state reset for isolated harnesses. */
export function clearNoAccountAffinityReasonsForTests(): void {
  pendingNoAccountReasons.clear();
}

/** Report a selection that produced no account, on the request that failed because of it. */
export function recordNoAccountAffinityFailure(
  logCtx: RequestLogContext,
  lane: AffinityModelLane,
  reason?: CodexAffinityReason,
): CodexAffinityReason | undefined {
  const resolved = isKnownAffinityReason(reason) ? reason : takeNoAccountAffinityReason(lane);
  if (resolved === undefined) return undefined;
  noteAffinityMove(logCtx, "cleared", resolved);
  logCtx.errorCode ??= "codex_no_account";
  return resolved;
}
