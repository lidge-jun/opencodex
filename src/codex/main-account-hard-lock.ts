import type { OcxConfig } from "../types";
import { MAIN_CODEX_ACCOUNT_ID } from "./account-id";
import { codexAccountUsesCreditsAfterLimit } from "./account-credit-use";
import { codexAccountUsesRemainingQuota } from "./account-use-remaining";
import { isDeclaredReasoningEffort } from "../reasoning-effort";
import { getObservedMainQuotaIdentityKey } from "./main-account-cache";
import { mainHardLockOverrideApplies, type MainHardLockWindowKind, type MainHardLockWindowPeriod } from "./main-account-hard-lock-override";
import { getMainPolicyQuota } from "./quota";
import { hasSpendableCodexCredits, MAIN_ACCOUNT_HARD_LOCK_PERCENT, MAIN_ACCOUNT_HARD_LOCK_SHORT_PERCENT, MAIN_ACCOUNT_HARD_LOCK_MIN_PERCENT } from "./quota-types";

export { MAIN_ACCOUNT_HARD_LOCK_PERCENT };

export type MainHardLockWindowState = "ready" | "blocked" | "unknown" | "reset-passed" | "unlocked";
export type MainHardLockUnlockReason = "override" | "use-remaining" | "credits";

export interface MainAccountHardLockWindowStatus {
  kind: MainHardLockWindowKind;
  period: MainHardLockWindowPeriod;
  state: MainHardLockWindowState;
  threshold: number;
  /** A valid raw reading only. */
  percent?: number;
  /** Unix milliseconds. */
  resetAt?: number;
  unlockedBy?: MainHardLockUnlockReason;
}

export interface MainAccountHardLockStatus {
  enabled: boolean;
  state: "off" | "unknown" | "ready" | "blocked";
  /** Unix milliseconds; absent when a blocking observation has no future reset. */
  resetAt?: number;
  thresholds: { short: number; long: number };
  window?: "short" | "long";
  /** Each governing window's own judgement; empty when the lock is off or nothing was observed. */
  windows: MainAccountHardLockWindowStatus[];
  /** A window's own known reset has passed, so a fresh usage read is wanted. */
  recheck?: true;
}

type PolicyConfig = Pick<OcxConfig, "codexMainAccountHardLock" | "codexMainAccountHardLockThresholds" | "codexMainAccountHardLockFallback" | "codexUseRemainingQuotaAccountIds" | "creditCodexAccountIds">;

/** The reroute destination for requests the lock blocks, when one is configured and readable. */
export interface MainAccountHardLockFallback {
  model: string;
  reasoningEffort?: string;
}

/**
 * The configured fallback, or `undefined` when nothing qualifies. The dashboard row keeps
 * the configured model while its switch is off, so `enabled: false` pauses the reroute
 * without forgetting the destination. A malformed hand edit — blank or padded model,
 * undeclared effort — disables the reroute entirely rather than degrading into a
 * half-applied one: the request path must never guess which part of a broken setting to
 * keep. This is the same disable-don't-widen reading the compaction override takes, and
 * the load/write boundaries report the malformation separately.
 */
export function resolveMainAccountHardLockFallback(config: PolicyConfig | undefined): MainAccountHardLockFallback | undefined {
  const raw = config?.codexMainAccountHardLockFallback;
  if (!raw || raw.enabled === false) return undefined;
  const model = typeof raw.model === "string" ? raw.model : "";
  if (model.length === 0 || model !== model.trim() || /\s/.test(model)) return undefined;
  if (raw.reasoningEffort !== undefined
    && (typeof raw.reasoningEffort !== "string" || !isDeclaredReasoningEffort(raw.reasoningEffort))) return undefined;
  return raw.reasoningEffort !== undefined ? { model, reasoningEffort: raw.reasoningEffort } : { model };
}

export function resolveMainAccountHardLockThresholds(config: PolicyConfig | undefined): { short: number; long: number } {
  const valid = (value: unknown, fallback: number): number => typeof value === "number"
    && Number.isInteger(value) && value >= MAIN_ACCOUNT_HARD_LOCK_MIN_PERCENT && value <= 100 ? value : fallback;
  const long = valid(config?.codexMainAccountHardLockThresholds?.long, MAIN_ACCOUNT_HARD_LOCK_PERCENT);
  const short = valid(config?.codexMainAccountHardLockThresholds?.short, MAIN_ACCOUNT_HARD_LOCK_SHORT_PERCENT);
  return { short: Math.min(short, long), long };
}

/**
 * Whether the main-account hard lock applies to this config (#5694).
 *
 * Absent key or `true` means on; only the persisted `false` opt-out turns it off. The
 * `undefined` branch is the trap this resolver cannot close on its own: no config object is
 * "the caller supplied no policy", not "the operator opted out", so a call site holding an
 * optional config must test for one before asking. Sites that hold a config always (a loaded
 * config, a resolved policy) call this directly.
 */
export function isMainAccountHardLockEnabled(config: PolicyConfig | undefined): boolean {
  return config?.codexMainAccountHardLock !== false;
}

function resetTimestamp(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return value < 10_000_000_000 ? value * 1000 : value;
}

type WindowReading = { kind: MainHardLockWindowKind; period: MainHardLockWindowPeriod; percent: number | undefined; resetAt: number | undefined };

/**
 * The windows that govern the lock. The 5h and weekly windows each govern on their own, so either
 * one at its configured threshold blocks even while the other has headroom. Monthly governs only a monthly-only account:
 * supplementary monthly data on a 5h/weekly account never becomes a lock. The list is never empty,
 * so a record with no readings at all classifies as unknown rather than vacuously ready.
 */
function governingWindows(quota: NonNullable<ReturnType<typeof getMainPolicyQuota>>): WindowReading[] {
  const hasShort = quota.shortPercent !== undefined || quota.shortResetAt !== undefined
    || quota.shortWindowSeconds !== undefined;
  const hasWeekly = quota.weeklyPercent !== undefined || quota.weeklyResetAt !== undefined;
  const windows: WindowReading[] = [];
  if (hasShort) windows.push({ kind: "short", period: "short", percent: quota.shortPercent, resetAt: quota.shortResetAt });
  if (hasWeekly) windows.push({ kind: "long", period: "weekly", percent: quota.weeklyPercent, resetAt: quota.weeklyResetAt });
  if (windows.length === 0) windows.push({ kind: "long", period: "monthly", percent: quota.monthlyPercent, resetAt: quota.monthlyResetAt });
  return windows;
}

function validPercent(percent: number | undefined): percent is number {
  // The routing score's unknown sentinel is 101. It is never a raw quota observation.
  return typeof percent === "number" && Number.isFinite(percent) && percent >= 0 && percent <= 100;
}

/** Why a window at its threshold may still admit: an explicit, observed bypass of the local lock only. */
function unlockReason(
  config: PolicyConfig, quota: NonNullable<ReturnType<typeof getMainPolicyQuota>>, window: WindowReading,
  identityKey: string | undefined, now: number,
): MainHardLockUnlockReason | undefined {
  if (mainHardLockOverrideApplies(window.kind, identityKey, window.resetAt, now)) return "override";
  if (codexAccountUsesRemainingQuota(config, MAIN_CODEX_ACCOUNT_ID)) return "use-remaining";
  if (codexAccountUsesCreditsAfterLimit(config, MAIN_CODEX_ACCOUNT_ID) && hasSpendableCodexCredits(quota, now)) return "credits";
  return undefined;
}

/**
 * Observed admission policy, not a reservation of the account's remaining quota. It keeps the main
 * account short of its upstream limit as far as observations allow; concurrent requests between
 * observations can still reach it.
 */
export function getMainAccountHardLockStatus(
  config: PolicyConfig,
  now = Date.now(),
): MainAccountHardLockStatus {
  const thresholds = resolveMainAccountHardLockThresholds(config);
  if (!isMainAccountHardLockEnabled(config)) return { enabled: false, state: "off", thresholds, windows: [] };
  const quota = getMainPolicyQuota();
  if (!quota) return { enabled: true, state: "unknown", thresholds, windows: [] };
  const identityKey = getObservedMainQuotaIdentityKey();
  const windows = governingWindows(quota).map((window): MainAccountHardLockWindowStatus => {
    const threshold = thresholds[window.kind];
    const resetAt = resetTimestamp(window.resetAt);
    const base = {
      kind: window.kind, period: window.period, threshold,
      ...(validPercent(window.percent) ? { percent: window.percent } : {}),
      ...(resetAt !== undefined ? { resetAt } : {}),
    };
    if (!validPercent(window.percent)) return { ...base, state: "unknown" };
    if (window.percent < threshold) return { ...base, state: "ready" };
    // A window's own known reset releases it: the old reading describes a closed window. A missing
    // reset is not a passed one, so it keeps blocking until fresh evidence arrives.
    if (resetAt !== undefined && resetAt <= now) return { ...base, state: "reset-passed" };
    const unlockedBy = unlockReason(config, quota, window, identityKey, now);
    return unlockedBy ? { ...base, state: "unlocked", unlockedBy } : { ...base, state: "blocked" };
  });
  const recheck = windows.some(window => window.state === "reset-passed") ? { recheck: true as const } : {};
  const blocking = windows.filter(window => window.state === "blocked");
  if (blocking.length > 0) {
    // The lock holds until every blocking window reads lower, is released by its own reset, or is
    // authoritatively absent, so the earliest possible unlock is the latest blocking reset. One
    // blocking window without a future reset makes it unknowable.
    const resets = blocking.map(window => window.resetAt);
    const resetAt = resets.every(reset => reset !== undefined && reset > now) ? Math.max(...(resets as number[])) : undefined;
    return { enabled: true, state: "blocked", thresholds, window: blocking[0]!.kind,
      ...(resetAt !== undefined ? { resetAt } : {}), windows, ...recheck };
  }
  // Unknown admits, so an unreadable window never hides a blocking one and never blocks alone.
  if (windows.some(window => window.state === "unknown" || window.state === "reset-passed")) {
    return { enabled: true, state: "unknown", thresholds, windows, ...recheck };
  }
  return { enabled: true, state: "ready", thresholds, windows };
}

export function isMainAccountHardLocked(config: PolicyConfig, now = Date.now()): boolean {
  return getMainAccountHardLockStatus(config, now).state === "blocked";
}

/**
 * Scheduling evidence only: the latest blocking reset even after it has passed, so recovery can
 * notice a revised reset that expired between sweeps. Never an admission or unlock signal.
 */
export function latestMainBlockingResetAt(config: PolicyConfig): number | undefined {
  if (!isMainAccountHardLockEnabled(config)) return undefined;
  const quota = getMainPolicyQuota();
  if (!quota) return undefined;
  const thresholds = resolveMainAccountHardLockThresholds(config);
  const resets = governingWindows(quota)
    .filter(w => validPercent(w.percent) && w.percent >= thresholds[w.kind]).map(w => resetTimestamp(w.resetAt));
  return resets.length > 0 && resets.every(r => r !== undefined) ? Math.max(...(resets as number[])) : undefined;
}

type RecheckHandler = (config: OcxConfig) => void;
let recheckHandler: RecheckHandler | undefined;
const lastRecheckSignalAt = new Map<string, number>();
const RECHECK_SIGNAL_LIMIT = 32;
/** Matches the recovery's base interval: a skipped attempt is offered again after it. */
export const MAIN_HARD_LOCK_RECHECK_SIGNAL_INTERVAL_MS = 60_000;

/** Core-owned slot: the recovery worker registers the reader that serves passed-reset rechecks. */
export function registerMainHardLockRecheckHandler(handler: RecheckHandler): () => void {
  recheckHandler = handler;
  return () => { if (recheckHandler === handler) recheckHandler = undefined; };
}

/**
 * Ask the recovery worker for a fresh read when a window's own reset has passed, at most once per
 * base interval for each passed reset. The recovery decides whether it may read now.
 */
export function signalMainHardLockRecheck(config: OcxConfig, status: MainAccountHardLockStatus, now = Date.now()): void {
  if (!status.recheck || !recheckHandler) return;
  const identity = getObservedMainQuotaIdentityKey() ?? "";
  const keys = status.windows.filter(window => window.state === "reset-passed")
    .map(window => `${identity}:${window.kind}:${window.resetAt ?? ""}`);
  if (!keys.some(key => now - (lastRecheckSignalAt.get(key) ?? -Infinity) >= MAIN_HARD_LOCK_RECHECK_SIGNAL_INTERVAL_MS)) return;
  for (const key of keys) {
    lastRecheckSignalAt.delete(key);
    lastRecheckSignalAt.set(key, now);
  }
  while (lastRecheckSignalAt.size > RECHECK_SIGNAL_LIMIT) lastRecheckSignalAt.delete(lastRecheckSignalAt.keys().next().value!);
  recheckHandler(config);
}

/** Test-only: forget the recheck signal pacing. */
export function resetMainHardLockRecheckSignalsForTests(): void {
  lastRecheckSignalAt.clear();
}
