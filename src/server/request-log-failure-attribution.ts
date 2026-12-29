import { deriveRequestFailureAttribution } from "../lib/request-failure-attribution";
import { causeForRecoveryKind } from "../lib/request-failure-model";
import type { AttemptRecoveryKind, PersistedUsageAttempt, RequestFailureCause, RequestFailureStage } from "../usage/log";
import type { ResponsesTerminalStatus } from "../bridge";
import { sealedCredentialRefusals } from "./request-log-attempt-recovery";

/** The subset of the log context this derivation may see. Narrow on purpose. */
export interface FinalRequestAttributionFacts {
  readonly status: number;
  readonly terminalStatus?: ResponsesTerminalStatus | undefined;
  readonly closeReason?: "terminal" | "client_cancel" | "non_stream" | "body_stall" | "body_overflow" | undefined;
  readonly transportPhase?: "pre_headers" | "mid_stream" | "terminal_sse" | undefined;
  readonly terminalSource?: "upstream" | "synthetic" | undefined;
  /** A failure cause proved by the transport's in-process verdict. */
  readonly causeHint?: RequestFailureCause | undefined;
  readonly outputObserved: boolean;
  readonly locallyAnswered: boolean;
  readonly attempt?: PersistedUsageAttempt | undefined;
}

export interface StampedAttribution {
  failureStage?: RequestFailureStage;
  failureCause?: RequestFailureCause;
}

/** Derive the attribution for a finished logical request and stamp the attempt that ended it. */
export function attributeFinalRequest(facts: FinalRequestAttributionFacts): StampedAttribution {
  const attribution = deriveRequestFailureAttribution({
    status: facts.status,
    ...(facts.terminalStatus ? { terminalStatus: facts.terminalStatus } : {}),
    ...(facts.closeReason ? { closeReason: facts.closeReason } : {}),
    ...(facts.transportPhase ? { transportPhase: facts.transportPhase } : {}),
    ...(facts.terminalSource ? { terminalSource: facts.terminalSource } : {}),
    ...(facts.causeHint ? { causeHint: facts.causeHint } : {}),
    ...(facts.attempt?.streamAborted === true ? { streamAborted: true } : {}),
    outputObserved: facts.outputObserved,
    // The one fact that can raise a stage above `semantic-output`, and the reason it is counted
    // at the transport rather than at the adapter: an emitted tool call the client never
    // received has committed nothing, and a resend for it is still safe (#3983).
    sideEffectObserved: (facts.attempt?.deliverySummary?.sideEffectEvents ?? 0) > 0,
    locallyAnswered: facts.locallyAnswered,
    recoveryKinds: facts.attempt?.recoveryKinds ?? [],
  });
  if (facts.attempt && !sealedCredentialRefusals.has(facts.attempt)) {
    if (attribution?.stage) facts.attempt.failureStage = attribution.stage;
    else delete facts.attempt.failureStage;
    if (attribution?.cause) facts.attempt.failureCause = attribution.cause;
    else delete facts.attempt.failureCause;
  }
  return {
    ...(attribution?.stage ? { failureStage: attribution.stage } : {}),
    ...(attribution?.cause ? { failureCause: attribution.cause } : {}),
  };
}

/** Attribute an attempt being sealed because a named recovery rejected it. */
export function attributeSealedAttempt(
  attempt: PersistedUsageAttempt,
  recovery: AttemptRecoveryKind | undefined,
): void {
  const attribution = deriveRequestFailureAttribution({
    status: attempt.status,
    outputObserved: attempt.firstOutputMs !== undefined,
    sideEffectObserved: (attempt.deliverySummary?.sideEffectEvents ?? 0) > 0,
    ...(recovery ? { causeHint: causeForRecoveryKind(recovery) } : {}),
  });
  if (attribution?.stage) attempt.failureStage = attribution.stage;
  if (attribution?.cause) attempt.failureCause = attribution.cause;
}

/**
 * Re-derive the pair for the physical attempt alone, from its own status and observations.
 *
 * Used when a native ingress owns the request outcome separately (for example an upstream 200
 * whose native conversion then failed, or a client cancel after the send succeeded): the request
 * row carries the outer outcome while the attempt keeps the exchange it actually had.
 */
export function attributePhysicalAttempt(attempt: PersistedUsageAttempt): void {
  const attribution = deriveRequestFailureAttribution({
    status: attempt.status,
    ...(attempt.streamAborted === true ? { streamAborted: true } : {}),
    outputObserved: attempt.firstOutputMs !== undefined,
    sideEffectObserved: (attempt.deliverySummary?.sideEffectEvents ?? 0) > 0,
    locallyAnswered: false,
    recoveryKinds: attempt.recoveryKinds,
  });
  if (attribution?.stage) attempt.failureStage = attribution.stage;
  else delete attempt.failureStage;
  if (attribution?.cause) attempt.failureCause = attribution.cause;
  else delete attempt.failureCause;
}
