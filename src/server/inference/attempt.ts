import type { OcxUsage } from "../../types";
import type { PersistedUsageAttempt } from "../../usage/log";
import {
  beginRequestAttempt,
  finishRequestAttempt,
  sealRequestAttemptIdentity,
  type RequestLogContext,
} from "../request-log";

export interface InferenceAttemptTarget {
  provider: string;
  model: string;
  adapter: string;
}

export interface InferenceAttempt {
  readonly attempt: PersistedUsageAttempt;
  /** Epoch ms the attempt became active; the duration `finish` records is measured from it. */
  readonly startedAt: number;
  /** Stamp the attempt's provider/adapter identity and, before its first send, its account. */
  seal(accountLabel?: string): void;
  finish(status: number, usage?: OcxUsage): PersistedUsageAttempt;
}

export function beginInferenceAttempt(
  logCtx: RequestLogContext,
  target: InferenceAttemptTarget,
): InferenceAttempt {
  const attempt = beginRequestAttempt(
    (logCtx.attempts?.length ?? 0) + 1,
    target.provider,
    target.model,
    target.adapter,
  );
  logCtx.activeAttempt = attempt;
  const startedAt = Date.now();
  logCtx.activeAttemptStartedAt = startedAt;
  (logCtx.attempts ??= []).push(attempt);
  return {
    attempt,
    startedAt,
    seal: accountLabel => sealRequestAttemptIdentity(attempt, target.provider, target.adapter, accountLabel),
    finish: (status, usage) => finishRequestAttempt(attempt, status, Date.now() - startedAt, usage),
  };
}
