import type { CodexAuthPolicyConfig } from "./auth-context";
import type { OcxConfig } from "../types";
import type { CodexQuotaScope } from "./routing";
import { MAIN_CODEX_ACCOUNT_ID } from "./account-id";
import { computeCodexUsageScore, getCodexQuotaHealthSnapshot, isEffectiveCodexAccountPinned } from "./routing";
import { getEffectiveCodexAutoSwitchThreshold } from "./account-auto-switch";
import { codexAccountUsesCreditsAfterLimit, codexUsageLimitResetAt, isCodexUsageLimitReached } from "./account-credit-use";
import { CODEX_UNKNOWN_USAGE_SCORE, getAccountQuota, getMainPolicyQuota } from "./quota";
import { hasSpendableCodexCredits } from "./quota-types";
import { isMainAccountHardLocked } from "./main-account-hard-lock";
import { authorizationCredential } from "../lib/authorization-scheme";
import { explicitChatGptAccountId, extractEmail } from "../oauth/chatgpt";
import { isMainQuotaBearer, matchesMainQuotaCredential } from "./main-account-cache";
import { isDirectCallerEntitledToUltraFast } from "./model-entitlements";
import { extractChatgptPlanType } from "./plan";
import type { CodexCollisionIdentity } from "./collision-identity";

/**
 * A request-owned bearer cannot inspect the physical main credential for its plan, but cached
 * WHAM usage is still valid routing evidence for the same logical main account. Score it with
 * the conservative unknown-plan rule: an unobserved governing window preserves the pin, while
 * any known weekly/monthly/short value at the threshold releases it through the ordinary Pool
 * path. This keeps the keyring boundary intact instead of reading auth.json just to classify a
 * request that already brought its own credential (#3157).
 */
function requestOwnedMainPinHasQuotaHeadroom(config: OcxConfig): boolean {
  const threshold = getEffectiveCodexAutoSwitchThreshold(config, MAIN_CODEX_ACCOUNT_ID);
  if (threshold <= 0) return true;
  const usage = computeCodexUsageScore(getAccountQuota(MAIN_CODEX_ACCOUNT_ID), undefined, Date.now(), codexAccountUsesCreditsAfterLimit(config, MAIN_CODEX_ACCOUNT_ID));
  return usage >= CODEX_UNKNOWN_USAGE_SCORE || usage < threshold;
}

/**
 * Whether a request carrying its OWN main credential still serves on main because the operator
 * manually pinned it (#3166), split from the surrounding resolution so request preview can ask
 * the identical question (#4850).
 *
 * Exported for exactly one reason: two copies of this fence is how #4850 happened. Final
 * authentication honoured the ownership boundary while request preview, computing its fence from
 * recovery and drain state alone, still handed pool eligibility the default liveness probe and
 * opened the physical `auth.json` twice per spawn. A predicate one caller can forget is a
 * predicate the other caller will eventually disagree with.
 *
 * Read-free by construction, which is what makes it usable on the fenced side. Every input is
 * config, policy, or in-memory runtime state: the pin fields, the paused list, the cached quota
 * score, the main policy quota the hard lock and the credits switch read, and `callerMatchesObservedMain`, which compares HMAC digests against the observed
 * credential record in `main-account-cache.ts`. Nothing here opens a file.
 *
 * `candidate` is the pin before the hard-lock question, because the caller still owes the
 * pending-binding check that only final authentication can fail closed on.
 */
export function requestOwnedMainPinState(
  headers: Headers,
  config: OcxConfig,
  policy: CodexAuthPolicyConfig,
  requestScopedMainCredential: boolean,
  fixedAccountId: string | undefined,
  quotaScope?: CodexQuotaScope,
): { candidate: boolean; preserve: boolean } {
  const candidate = requestScopedMainCredential
    && fixedAccountId === undefined
    && config.activeCodexAccountPinned === MAIN_CODEX_ACCOUNT_ID
    && isEffectiveCodexAccountPinned(config)
    && !policy.pausedCodexAccountIds?.includes(MAIN_CODEX_ACCOUNT_ID)
    && requestOwnedMainPinHasQuotaHeadroom(config);
  return {
    candidate,
    preserve: candidate && !(callerMatchesObservedMain(headers)
      && (isMainAccountHardLocked(policy)
        || mainCreditsHoldResetAt(policy) !== undefined
        || getCodexQuotaHealthSnapshot(MAIN_CODEX_ACCOUNT_ID, quotaScope)?.cooldownUntil)),
  };
}

export function mainCreditsHoldResetAt(
  config: Pick<OcxConfig, "creditCodexAccountIds">,
  now = Date.now(),
): number | undefined {
  const quota = getMainPolicyQuota();
  if (codexAccountUsesCreditsAfterLimit(config, MAIN_CODEX_ACCOUNT_ID)
    && hasSpendableCodexCredits(quota, now)) return undefined;
  return codexUsageLimitResetAt(quota, undefined, now);
}


/** No auth-file I/O: an unsigned claim alone never identifies a caller as stored main. */
export function callerMatchesObservedMain(headers: Headers): boolean {
  const bearer = authorizationCredential(headers);
  if (!bearer) return false;
  const effectiveAccountId = headers.get("chatgpt-account-id")
    ?? explicitChatGptAccountId(bearer);
  // A token without a workspace claim is still the main account's if it is the observed one, and its holds apply.
  return effectiveAccountId === undefined ? isMainQuotaBearer(bearer) : matchesMainQuotaCredential(bearer, effectiveAccountId);
}

/**
 * The workspace account id a request-owned `main` credential materializes under, or
 * `undefined` when the caller's headers carry none. This is the `chatgpt-account-id`
 * `materializeCodexUpstreamAuth` would set for a caller-owned `{ kind: "main" }` context,
 * read here without touching a credential store so a rotation gate can compare workspace
 * scope before a send is ever built.
 */
export function callerCodexWorkspaceAccountId(headers: Headers): string | undefined {
  const explicit = headers.get("chatgpt-account-id");
  if (explicit) return explicit;
  const bearer = authorizationCredential(headers);
  return bearer ? explicitChatGptAccountId(bearer) : undefined;
}

/** Member-plus-workspace collision identity derived from the caller's own headers without store I/O. */
export function callerCodexCollisionIdentity(headers: Headers): CodexCollisionIdentity | undefined {
  const accountId = callerCodexWorkspaceAccountId(headers);
  if (!accountId) return undefined;
  const bearer = authorizationCredential(headers);
  return {
    accountId,
    email: bearer ? extractEmail(undefined, bearer) : undefined,
    plan: bearer ? extractChatgptPlanType(undefined, bearer) : undefined,
  };
}

/** Cache this request's caller-owned tier check without consulting stored-main credentials. */
export function callerOwnedUltraFastEligibility(headers: Headers, config: OcxConfig, modelId: string | undefined, allowed: boolean): () => Promise<boolean> {
  let grant: Promise<boolean> | undefined;
  return () => {
    if (!allowed || !modelId || (config.ultraFastAccountIds && !config.ultraFastAccountIds.includes(MAIN_CODEX_ACCOUNT_ID))) return Promise.resolve(false);
    if (callerMatchesObservedMain(headers)
      && isCodexUsageLimitReached(getMainPolicyQuota(), undefined, Date.now())) return Promise.resolve(false);
    return grant ??= isDirectCallerEntitledToUltraFast(headers, modelId);
  };
}
