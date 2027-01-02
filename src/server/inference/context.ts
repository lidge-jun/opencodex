import { CODEX_TEXT_GUARDED_BUDGET_POLICY, createRequestExecutionBudget, type RequestExecutionBudget } from "../../lib/request-execution-budget";
import { TRANSIENT_RETRY_MAX_ATTEMPTS, type TransientSendBudget } from "../../lib/upstream-retry";
import { GENERIC_OAUTH_MAX_ACCOUNTS_PER_REQUEST } from "../../oauth/generic-account-failover";
import type { RequestLogContext } from "../request-log";
import { attachRequestSpendTracker } from "../responses/request-spend";
import type { SpendAdmissionPolicy } from "../../lib/spend-reservation-ledger";
import { adoptIngressTurnReplayState } from "../../lib/turn-replay-gate";

// Only ingress owns an expandable policy. Exact caller budgets and combo-derived scopes
// never enter this map, even when their policy happens to equal the default profile.
const oauthExpanded = new WeakSet<TransientSendBudget>();
const ingressPolicies = new WeakMap<TransientSendBudget, {
  maxTotalModelSends: number;
  baseSendAllowance: number;
  finalRecoveryAllowance: number;
}>();

/** A pinned turn forbids every recovery, so its fourth send can only be the verdict on a text revision. This
 * reassigns the unused slot. It never raises the total or touches a caller's own, derived or used-up policy. */
export function useRemainingReviewSlot(budget: RequestExecutionBudget | undefined): void {
  if (!budget || budget.used !== 3 || budget.explicitSendCeiling !== undefined) return;
  const policy = ingressPolicies.get(budget);
  if (!policy || policy.baseSendAllowance !== 3 || policy.finalRecoveryAllowance !== 1
    || policy.maxTotalModelSends !== 4) return;
  policy.finalRecoveryAllowance = 0;
  policy.baseSendAllowance = 4;
}

/**
 * The one construction of an ingress-owned send budget: the default guarded policy, no logical
 * request id, and this request's spend tracker as the send observer. Attaching the tracker
 * parks it on `logCtx`, so callers that inherit a holder must not call this at all.
 */
export function createInferenceSendBudget(
  req: Pick<Request, "headers">,
  logCtx: RequestLogContext,
  capturedPolicy?: SpendAdmissionPolicy,
): RequestExecutionBudget {
  const policy = { ...CODEX_TEXT_GUARDED_BUDGET_POLICY, accountRejectionTraversal: true };
  // The lane's ingress turn (if one is open and unowned) is this budget's replay state.
  const budget = createRequestExecutionBudget(policy, undefined, attachRequestSpendTracker(req, logCtx, undefined, capturedPolicy),
    adoptIngressTurnReplayState());
  ingressPolicies.set(budget, policy);
  return budget;
}

export function expandInferenceOAuthSendBudget(budget: TransientSendBudget | undefined, accounts: number): void {
  const fundedAccounts = Number.isSafeInteger(accounts) && accounts >= 2 ? Math.min(accounts, GENERIC_OAUTH_MAX_ACCOUNTS_PER_REQUEST) : 0;
  expandIngressSendBudget(budget, fundedAccounts * TRANSIENT_RETRY_MAX_ATTEMPTS);
}

/** Fund an explicitly configured standalone ChatGPT retry ladder before any send. */
export function fundChatGptRetryAttempts(budget: TransientSendBudget | undefined, attempts: number): void {
  if (Number.isInteger(attempts) && attempts > TRANSIENT_RETRY_MAX_ATTEMPTS && attempts <= 10) {
    expandIngressSendBudget(budget, attempts);
  }
}

function expandIngressSendBudget(budget: TransientSendBudget | undefined, sends: number): void {
  if (!budget) {
    return;
  }
  const policy = ingressPolicies.get(budget);
  if (!policy || oauthExpanded.has(budget) || budget.used !== 0 || ("physicalStarted" in budget && Number(budget.physicalStarted) > 0)) {
    return;
  }
  oauthExpanded.add(budget);
  policy.baseSendAllowance = Math.max(policy.baseSendAllowance, sends);
  policy.maxTotalModelSends = Math.max(policy.maxTotalModelSends, sends);
}


/** Fund the hosted loop's bounded model sends before its first dispatch. */
export function expandInferenceSearchSendBudget(budget: TransientSendBudget | undefined, baseSends: number): void {
  const policy = budget && ingressPolicies.get(budget);
  if (!policy || baseSends <= policy.baseSendAllowance) return;
  policy.maxTotalModelSends += baseSends - policy.baseSendAllowance;
  policy.baseSendAllowance = baseSends;
}
