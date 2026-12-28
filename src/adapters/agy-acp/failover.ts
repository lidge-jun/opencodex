/**
 * Same-turn failover across Antigravity accounts.
 *
 * A quota or sign-in refusal moves the turn to another account only while the client has seen no output,
 * so an answer is never repeated or mixed. Each account is tried once, and every further prompt spends
 * the request's own send budget, so the loop always ends.
 */
import { SendBudgetExhaustedError } from "../../lib/upstream-retry";
import type { PoolDecision } from "../../providers/account-pool/selector";
import type { AdapterEvent } from "../../types";
import type { AttemptRecoveryKind } from "../../usage/telemetry-contract";
import { AGY_ACP_QUOTA_EXHAUSTED_CODE } from "./quota-banner";

type ErrorEvent = Extract<AdapterEvent, { type: "error" }>;
export type PoolRefusal = Extract<PoolDecision, { ok: false }>;

/** Reset time the CLI reported with a quota refusal, kept beside the event because clients get fixed text. */
const quotaResets = new WeakMap<ErrorEvent, number>();
export function rememberQuotaReset(event: ErrorEvent, resetAt: string | undefined): ErrorEvent {
  const time = resetAt === undefined ? NaN : Date.parse(resetAt);
  if (Number.isFinite(time)) quotaResets.set(event, time);
  return event;
}

export interface AccountTurn {
  emit: (event: AdapterEvent) => void;
  signal?: AbortSignal;
  choose: (tried: readonly string[]) => PoolDecision;
  /** Run the turn on one account. `recovery` says why an earlier account did not serve it. */
  attempt: (account: string, recovery: AttemptRecoveryKind | undefined, emit: (event: AdapterEvent) => void) => Promise<void>;
  refused: (account: string, resetAt: number | undefined) => void;
  signedOut: (account: string) => void;
  served: (account: string) => void;
  /** No account could be chosen and none was tried. */
  unavailable: (refusal: PoolRefusal) => ErrorEvent;
  /** The send budget stopped a move to another account. */
  withheld?: () => void;
}

const isQuota = (event: ErrorEvent | undefined): boolean => event?.code === AGY_ACP_QUOTA_EXHAUSTED_CODE;

export async function runAcrossAccounts(turn: AccountTurn): Promise<void> {
  const tried: string[] = [];
  /** What the client gets when no account is left. A quota refusal says more than a later sign-in refusal. */
  let last: ErrorEvent | undefined;
  for (;;) {
    const choice = turn.choose(tried);
    if (!choice.ok) return turn.emit(last ?? turn.unavailable(choice));
    let started = false;
    let refusal: ErrorEvent | undefined;
    try {
      await turn.attempt(choice.id, last && (isQuota(last) ? "rate-limit-429" : "oauth-401"), event => {
        if (event.type === "error" && (isQuota(event) || event.code === "agy_login_required")) {
          refusal = event;
          if (!started) return;
        } else if (event.type === "done") {
          turn.served(choice.id);
        } else if (event.type !== "heartbeat") {
          started = true;
        }
        turn.emit(event);
      });
    } catch (error) {
      if (!last || !(error instanceof SendBudgetExhaustedError)) throw error;
      turn.withheld?.();
      return turn.emit(last);
    }
    if (!refusal) return;
    if (isQuota(refusal)) turn.refused(choice.id, quotaResets.get(refusal));
    else turn.signedOut(choice.id);
    if (started || turn.signal?.aborted) return;
    if (isQuota(refusal) || !isQuota(last)) last = refusal;
    tried.push(choice.id);
  }
}
