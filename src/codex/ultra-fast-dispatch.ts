import { isCodexUsageLimitReached } from "./account-credit-use";
import { isSelectableCodexPoolAccount } from "./account-id";
import { MAIN_CODEX_ACCOUNT_ID, getMainAccountPlan } from "./main-account";
import { getAccountQuota, getMainPolicyQuota } from "./quota";
import { callerMatchesObservedMain } from "./request-owned-main-pin";
import type { OcxConfig } from "../types";

type UltraFastDispatchContext =
  | { kind: "main"; accountId: null; ultraFast?: true }
  | { kind: "pool" | "main-pool"; accountId: string; ultraFast?: true };

type UltraFastDispatchPolicy = Readonly<Pick<OcxConfig, "codexAccounts" | "ultraFastAccountIds">>;

/** Recheck the mutable Ultra Fast restrictions without changing the selected account or tier. */
export function codexUltraFastDispatchEligible(
  context: UltraFastDispatchContext,
  config: UltraFastDispatchPolicy,
  headers: Headers,
): boolean {
  if (context.ultraFast !== true) return true;
  const accountId = context.kind === "main" ? MAIN_CODEX_ACCOUNT_ID : context.accountId;
  if (config.ultraFastAccountIds && !config.ultraFastAccountIds.includes(accountId)) return false;
  return !codexDispatchQuotaFull(context, config, headers, Date.now());
}

/** Credit permission can keep a full account in rotation. It cannot make Auto accelerate it. */
export function codexDispatchQuotaFull(
  context: UltraFastDispatchContext, config: UltraFastDispatchPolicy, headers: Headers, now: number,
): boolean {
  // Request-owned main quota is relevant only when it belongs to the credential being sent.
  if (context.kind === "main" && !callerMatchesObservedMain(headers)) return false;
  const accountId = context.kind === "main" ? MAIN_CODEX_ACCOUNT_ID : context.accountId;
  const quota = context.kind === "main" ? getMainPolicyQuota() : getAccountQuota(accountId);
  const plan = context.kind === "main" ? undefined : accountId === MAIN_CODEX_ACCOUNT_ID
    ? getMainAccountPlan()
    : config.codexAccounts?.find(account => isSelectableCodexPoolAccount(account) && account.id === accountId)?.plan;
  return isCodexUsageLimitReached(quota, plan, now);
}
