/**
 * Affinity decisions recorded on a request, including the bounded map of no-account
 * release reasons waiting for the row that can report them.
 */
import type { CodexAuthContext } from "../codex/auth-context";
import type { CodexAffinityMove, CodexAffinityReason } from "../codex/routing";
import { isKnownAffinityReason } from "../usage/log-normalize";
import type { RequestLogContext } from "./request-log";

/**
 * Record an affinity decision so both the row's final answer and the sequence survive. A request
 * that moved for `quota_refusal` and then again for `transient` paid for two discarded prefixes,
 * and the single-valued field can only report the second.
 */
export function noteAffinityMove(
  logCtx: RequestLogContext,
  move: CodexAffinityMove,
  reason: CodexAffinityReason,
): void {
  logCtx.affinity = move;
  logCtx.affinityReason = reason;
  (logCtx.affinityMoveReasons ??= []).push(reason);
}

/**
 * Copy the selection's own affinity decision onto the request log. Both Pool-served kinds carry
 * one: a stored Pool account and the main login rotating as `main-pool` (#4546, #7799). A keyed
 * caller-owned main can also carry one. A move reads as an event with its cause.
 */
export function noteCodexSelectionAffinity(logCtx: RequestLogContext, authCtx: CodexAuthContext): void {
  const decision = authCtx.affinityDecision;
  if (!decision) return;
  logCtx.affinity = decision.move;
  logCtx.affinityReason = decision.reason;
}

/**
 * The affinity scope a released binding belonged to: one thread, one model lane.
 *
 * Both halves are part of the key. A thread holds a separate binding per model lane, so a
 * quota refusal on one lane and a transient streak on another are two releases; keyed by thread
 * alone the second overwrites the first and one of the two rows reports a cause that never
 * happened on it.
 */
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

/** Read and forget one lane's reason. Other lanes on the same thread keep theirs. */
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

/**
 * Report a selection that produced no account, on the request that failed because of it.
 *
 * A no-account resolve reaches no auth context, so until now its cause was handed to whichever
 * later resolve happened to succeed — and a pool that stays exhausted never produces one, leaving
 * the failure permanently unexplained. Attaching the reason to THIS request's own record is what
 * makes the failure self-describing: the row is written, persisted and hydrated like any other,
 * and it survives a restart.
 *
 * Deliberately not a separate synthetic row. `/api/usage` counts one row as one request, so an
 * extra event row would report a request that never existed and skew the very cost totals this
 * work exists to make trustworthy.
 */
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
