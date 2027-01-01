/** Same-turn failover across Antigravity accounts. */
import { sleepWithAbort, SendBudgetExhaustedError, TRANSIENT_RETRY_MAX_ATTEMPTS } from "../../lib/upstream-retry";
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

interface AccountTurn {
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
        } else if (event.type !== "heartbeat" || event.replayUnsafe || event.preflightReady) {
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

const startupFailures = new WeakSet<ErrorEvent>();

export function retryableStartupError(event: ErrorEvent): ErrorEvent {
  startupFailures.add(event);
  return event;
}

type Transient = "connection-reset" | "transient-5xx";
const transient = new WeakMap<ErrorEvent, Transient>();

export function retryablePromptError(event: ErrorEvent, kind: Transient): ErrorEvent {
  transient.set(event, kind);
  return event;
}

/** Re-enter the normal physical send gate on the same login. */
export async function retryAgyPrompt(
  attempt: (emit: AccountTurn["emit"], recovery?: Transient) => Promise<void>,
  emit: AccountTurn["emit"],
  admission: {
    allowed: () => boolean;
    loginRefusal: () => ErrorEvent | undefined;
    startup: () => boolean;
    canStart: () => boolean;
    signal?: AbortSignal;
  },
): Promise<void> {
  let previous: ErrorEvent | undefined;
  let prompts = 1;
  for (;;) {
    let started = false;
    let retry: ErrorEvent | undefined;
    let startup: ErrorEvent | undefined;
    try {
      await attempt(event => {
        if (event.type === "error" && startupFailures.has(event) && !started && admission.startup()) {
          startup = event;
          return;
        }
        if (event.type === "error" && transient.has(event)) {
          // Cleanup can outlive the login. Do not hand a retryable failure to the
          // caller when the original login is no longer available.
          const refusal = admission.loginRefusal();
          if (refusal) return emit(refusal);
          if (!started && prompts < TRANSIENT_RETRY_MAX_ATTEMPTS && admission.allowed()) {
            retry = event;
            return;
          }
        }
        if (event.type !== "heartbeat" || event.replayUnsafe || event.preflightReady) started = true;
        emit(event);
      }, previous && transient.get(previous));
    } catch (error) {
      if (previous && error instanceof SendBudgetExhaustedError) return emit(admission.loginRefusal() ?? previous);
      throw error;
    }
    if (startup) {
      try { await sleepWithAbort(1_500, admission.signal); }
      catch (error) { if (admission.signal?.aborted) return; throw error; }
      const refusal = admission.loginRefusal();
      if (refusal) return emit(refusal);
      if (admission.signal?.aborted) return;
      if (!admission.canStart()) return emit(startup);
      continue;
    }
    if (!retry) return;
    prompts++;
    previous = retry;
  }
}
