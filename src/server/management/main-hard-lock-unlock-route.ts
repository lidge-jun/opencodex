import type { OcxConfig } from "../../types";
import { MAIN_CODEX_ACCOUNT_ID } from "../../codex/account-id";
import { codexAccountUsesCreditsAfterLimit } from "../../codex/account-credit-use";
import { forceMainUsageRead } from "../../codex/auth-api/main-hard-lock-refusal-read";
import { clearStaleNonCreditMainRecoveryBackoff } from "../../codex/auth-api/pool-mode-gate";
import { captureMainAccountIdentityGeneration, getObservedMainQuotaIdentityKey } from "../../codex/main-account-cache";
import { getMainAccountHardLockStatus, type MainAccountHardLockStatus } from "../../codex/main-account-hard-lock";
import {
  activeMainHardLockOverrides, addMainHardLockOverrides, buildMainHardLockOverrides, resumeMainHardLockOverrides,
  type ActiveMainHardLockOverride, type MainHardLockWindowKind,
} from "../../codex/main-account-hard-lock-override";
import { getMainPolicyQuota } from "../../codex/quota";
import { hasSpendableCodexCredits } from "../../codex/quota-types";

export const MAIN_HARD_LOCK_UNLOCK_KEY = "codexMainAccountHardLockUnlock";
export const MAIN_HARD_LOCK_RESUME_KEY = "codexMainAccountHardLockResume";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function windowsOf(value: unknown): MainHardLockWindowKind[] | undefined {
  if (value === "short" || value === "long") return [value];
  return value === "both" ? ["short", "long"] : undefined;
}

function resetOf(status: MainAccountHardLockStatus, kind: MainHardLockWindowKind): number | undefined {
  return status.windows.find(window => window.kind === kind)?.resetAt;
}

/** The live unlocks for the observed main identity, without identity material. */
export function mainHardLockOverridesSnapshot(config: OcxConfig, now = Date.now()): ActiveMainHardLockOverride[] {
  const status = getMainAccountHardLockStatus(config, now);
  return activeMainHardLockOverrides(getObservedMainQuotaIdentityKey(),
    { short: resetOf(status, "short"), long: resetOf(status, "long") }, now);
}

interface UnlockSnapshot {
  identityGeneration: number;
  identityKey: string | undefined;
  status: MainAccountHardLockStatus;
}

function snapshot(config: OcxConfig): UnlockSnapshot {
  return {
    identityGeneration: captureMainAccountIdentityGeneration(),
    identityKey: getObservedMainQuotaIdentityKey(),
    status: getMainAccountHardLockStatus(config),
  };
}

function sameIdentity(a: UnlockSnapshot, b: UnlockSnapshot): boolean {
  return a.identityGeneration === b.identityGeneration && a.identityKey === b.identityKey;
}

function result(config: OcxConfig): Response {
  return json({ ok: true, mainAccountHardLock: getMainAccountHardLockStatus(config), mainAccountHardLockOverrides: mainHardLockOverridesSnapshot(config) });
}

/**
 * Settings PUT for "use until 100% for this window" and its undo. The unlock lives in process
 * memory: it ends at the window's reset, on a main identity or reset change, or when OpenCodex
 * restarts. These keys must be sent alone, so no other setting is ever committed by a request that
 * then fails, and they never touch the config file.
 */
export async function handleMainHardLockUnlockRequest(
  body: Record<string, unknown>, config: OcxConfig, signal?: AbortSignal,
  /** Test seam for the one fresh read; production uses the shared refusal-read path. */
  forceRead: typeof forceMainUsageRead = forceMainUsageRead,
): Promise<Response> {
  const unlock = body[MAIN_HARD_LOCK_UNLOCK_KEY];
  const resume = body[MAIN_HARD_LOCK_RESUME_KEY];
  if (Object.keys(body).some(key => key !== MAIN_HARD_LOCK_UNLOCK_KEY && key !== MAIN_HARD_LOCK_RESUME_KEY)
    || (unlock !== undefined && resume !== undefined)) {
    return json({ error: `send ${MAIN_HARD_LOCK_UNLOCK_KEY} or ${MAIN_HARD_LOCK_RESUME_KEY} alone, without other settings` }, 400);
  }
  const windows = windowsOf(unlock ?? resume);
  if (!windows) {
    return json({ error: `${unlock !== undefined ? MAIN_HARD_LOCK_UNLOCK_KEY : MAIN_HARD_LOCK_RESUME_KEY} must be "short", "long" or "both"` }, 400);
  }
  if (resume !== undefined) {
    resumeMainHardLockOverrides(windows);
    return result(config);
  }

  let current = snapshot(config);
  const needsCreditsRefresh = codexAccountUsesCreditsAfterLimit(config, MAIN_CODEX_ACCOUNT_ID)
    && !hasSpendableCodexCredits(getMainPolicyQuota());
  if (windows.some(kind => resetOf(current.status, kind) === undefined) || needsCreditsRefresh) {
    // The unlock binds to a reset instance; learn the reset when it is unknown, and refresh
    // missing or stale credits when opted in on __main__ so reaching 100% can spend them at once.
    // Guards may skip the read (backoff, pause, maintenance), in which case unlock still proceeds.
    try { await forceRead(config, { signal }); } catch (error) {
      if (signal?.aborted) throw error;
    }
    const after = snapshot(config);
    if (!sameIdentity(current, after)) return json({ error: "The main account changed while unlocking; retry." }, 409);
    for (const kind of windows) {
      const before = resetOf(current.status, kind);
      if (before !== undefined && resetOf(after.status, kind) !== before) {
        return json({ error: "Usage changed while unlocking; retry." }, 409);
      }
    }
    current = after;
  }

  const now = Date.now();
  const built = buildMainHardLockOverrides(windows,
    current.status.windows.map(window => ({ kind: window.kind, period: window.period, resetAt: window.resetAt, observed: true })),
    current.identityKey, now, getMainPolicyQuota()?.shortWindowSeconds);
  if (!built.ok) return json({ error: built.error }, built.status);
  // No await between this check and the add: the unlock binds exactly what was checked.
  const final = snapshot(config);
  if (!sameIdentity(current, final) || windows.some(kind => resetOf(final.status, kind) !== resetOf(current.status, kind))) {
    return json({ error: "Usage changed while unlocking; retry." }, 409);
  }
  addMainHardLockOverrides(built.entries);
  if (codexAccountUsesCreditsAfterLimit(config, MAIN_CODEX_ACCOUNT_ID)) clearStaleNonCreditMainRecoveryBackoff();
  return result(config);
}
