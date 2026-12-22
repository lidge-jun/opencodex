import { mutatePersistedConfig } from "../config";
import { adoptQuotaActivationBaseline } from "../config/live-reconcile";
import { idleQuotaStartReserved, matchesIdleQuotaStart, recordIdleQuotaStart, withIdleQuotaStartLock } from "../config/mutation-lock";
import { normalizeResetAt } from "../providers/quota-wire";
import type { OcxConfig } from "../types";
import { poolQuotaHistoryIdentity } from "./account-store";
import { scheduledByAccount, type CodexQuotaAutoRefreshWindows } from "./quota-auto-refresh-state";
import type { ReadonlyQuotaHistorySample } from "./quota-history";
import type { StoredAccountQuota } from "./quota-types";

export type ActivationSetting = NonNullable<OcxConfig["codexQuotaAutoRefresh"]>[string];
export type ActivationWindow = keyof CodexQuotaAutoRefreshWindows;

export const activationWindows = ["fiveHour", "weekly"] as const;
const span = { fiveHour: 18_000_000, weekly: 604_800_000 };
const SKEW = 5_000;
const FRESH = 5 * 60_000;
// Passive account refresh can be six minutes apart. Bound the whole pair, not just the gap.
const PAIR_AGE = 15 * 60_000;
const GAP = 60_000;

/** Use only actual account windows, never a carried display field or another quota family. */
export function activationReading(sample: ReadonlyQuotaHistorySample, key: ActivationWindow) {
  const window = sample.windows.find(w => w.family === "account"
    && w.window === (key === "weekly" ? "weekly" : "short"));
  if (!window?.resetAtMs || (key === "fiveHour" && window.windowSeconds !== 18_000)) return;
  return { reset: window.resetAtMs, used: window.usedPercent };
}

function sliding(sample: ReadonlyQuotaHistorySample, key: ActivationWindow): boolean {
  const row = activationReading(sample, key);
  return sample.source === "wham" && row?.used === 0
    && Math.abs(row.reset - sample.observedAt - span[key]) <= SKEW;
}

/**
 * Classify only consecutive observations of one live credential. A moving zero is
 * evidence for one opt-in start. Matching response headers after use can retire a
 * premature deadline even if intervening traffic has evicted the idle samples.
 */
export function observedActivation(
  rows: readonly ReadonlyQuotaHistorySample[], generation: number, quota: StoredAccountQuota | null,
  setting: ActivationSetting, retained: CodexQuotaAutoRefreshWindows, now: number,
  holds: CodexQuotaAutoRefreshWindows = {},
) {
  const start: CodexQuotaAutoRefreshWindows = {};
  const anchored: CodexQuotaAutoRefreshWindows = {};
  const latest = rows.at(-1);
  const prior = rows.at(-2);
  if (!quota || !latest || !prior || latest.credentialGeneration !== generation
    || prior.credentialGeneration !== generation || latest.observedAt > now
    || now - latest.observedAt > FRESH || latest.observedAt <= prior.observedAt
    || now - prior.observedAt > PAIR_AGE) return { start, anchored };
  for (const key of activationWindows) {
    const due = retained[key];
    const current = activationReading(latest, key);
    const previous = activationReading(prior, key);
    if (!setting[key] || !due || !current || !previous || current.reset <= now
      || current.reset > latest.observedAt + span[key] + SKEW) continue;
    const weekly = key === "weekly";
    if (!weekly && quota.shortWindowSeconds !== 18_000) continue;
    if (normalizeResetAt(weekly ? quota.weeklyResetAt : quota.shortResetAt) !== current.reset
      || (weekly ? quota.weeklyPercent : quota.shortPercent) !== current.used) continue;
    const last = normalizeResetAt(weekly ? setting.lastWeeklyResetAt : setting.lastFiveHourResetAt) ?? 0;
    if (prior.observedAt <= last) continue;
    if ((latest.source === "response-header" || prior.source === "response-header")
      && current.used >= previous.used && current.reset > due && current.reset === previous.reset
      && (current.used > 0 || latest.observedAt - prior.observedAt >= GAP)) {
      anchored[key] = current.reset;
      continue;
    }
    if (due <= now + FRESH || latest.observedAt - prior.observedAt < GAP
      || !sliding(prior, key) || !sliding(latest, key)) continue;
    if ((holds[key] ?? 0) > now) continue;
    start[key] = current.reset;
  }
  return { start, anchored };
}

/** Adopt the winning deadlines without enabling anything absent from the live policy. */
export function adoptActivationSchedule(
  config: OcxConfig, id: string, row: ActivationSetting, holds?: CodexQuotaAutoRefreshWindows,
) {
  const live = config.codexQuotaAutoRefresh?.[id];
  if (!live) return;
  const adopted = { ...row };
  adoptQuotaActivationBaseline(config, id, row, holds);
  for (const key of activationWindows) if (row[key] && !live[key]) adopted[key] = false;
  config.codexQuotaAutoRefresh = { ...config.codexQuotaAutoRefresh, [id]: adopted };
  if (holds?.fiveHour || holds?.weekly) {
    config.codexQuotaActivationHolds = { ...config.codexQuotaActivationHolds, [id]: holds };
  }
  scheduledByAccount.set(id, {
    fiveHour: adopted.fiveHour ? normalizeResetAt(row.nextFiveHourResetAt) : undefined,
    weekly: adopted.weekly ? normalizeResetAt(row.nextWeeklyResetAt) : undefined,
  });
}

/**
 * JSON may already be visible when SQLite rejects the insert or COMMIT. Take a fresh
 * lock after rollback. A competing reservation, completion or edit wins per window.
 * This is only for a failed pre-dispatch transaction, never a lost response.
 */
function undoUncommittedStart(
  id: string, scope: string, now: number, early: CodexQuotaAutoRefreshWindows,
  previous: ActivationSetting, previousHolds: CodexQuotaAutoRefreshWindows,
) {
  mutatePersistedConfig(disk => {
    const row = disk.codexQuotaAutoRefresh?.[id];
    const holds = { ...disk.codexQuotaActivationHolds?.[id] };
    if (!row || poolQuotaHistoryIdentity(id) !== scope) return { changed: false, value: null };
    let changed = false;
    for (const key of activationWindows) {
      const saved = key === "weekly" ? "nextWeeklyResetAt" : "nextFiveHourResetAt";
      const last = key === "weekly" ? "lastWeeklyResetAt" : "lastFiveHourResetAt";
      if (!early[key] || row[saved] !== early[key] || (holds[key] !== undefined && holds[key] !== early[key])
        || row[last] !== previous[last] || row[key] !== previous[key]
        || idleQuotaStartReserved(scope, key, now)) continue;
      if (previous[saved] === undefined) delete row[saved];
      else row[saved] = previous[saved];
      if (previousHolds[key] === undefined) delete holds[key];
      else holds[key] = previousHolds[key];
      changed = true;
    }
    if (changed && (holds.weekly || holds.fiveHour)) {
      disk.codexQuotaActivationHolds = { ...disk.codexQuotaActivationHolds, [id]: holds };
    } else if (changed && disk.codexQuotaActivationHolds) {
      delete disk.codexQuotaActivationHolds[id];
      if (!Object.keys(disk.codexQuotaActivationHolds).length) delete disk.codexQuotaActivationHolds;
    }
    return { changed, value: null };
  });
}

/** Recheck each window against the same policy snapshot. Only early starts need a reservation. */
export function preparePoolStart(
  config: OcxConfig, id: string, due: CodexQuotaAutoRefreshWindows | null,
  start: CodexQuotaAutoRefreshWindows, now: number,
  authorized: (candidate: OcxConfig) => boolean, expectedScope: string | undefined,
) {
  const expected = config.codexQuotaAutoRefresh?.[id];
  if (!expected) return;
  let undo: (() => void) | undefined;
  try {
    const select = (scope?: string) => mutatePersistedConfig(disk => {
      const current = disk.codexQuotaAutoRefresh?.[id];
      if (!current || !authorized(disk) || (scope && scope !== poolQuotaHistoryIdentity(id))) {
        return { changed: false, value: null };
      }
      const next = { ...current };
      const accepted: CodexQuotaAutoRefreshWindows = {};
      const early: CodexQuotaAutoRefreshWindows = {};
      const previousHolds = disk.codexQuotaActivationHolds?.[id] ?? {};
      const holds = { ...previousHolds };
      const prior: CodexQuotaAutoRefreshWindows = {};
      for (const key of activationWindows) {
        if (!current[key] || !expected[key] || (holds[key] ?? 0) > now) continue;
        const saved = key === "weekly" ? "nextWeeklyResetAt" : "nextFiveHourResetAt";
        const last = key === "weekly" ? "lastWeeklyResetAt" : "lastFiveHourResetAt";
        if (current[saved] !== expected[saved] || current[last] !== expected[last]) continue;
        if (due?.[key] !== undefined) {
          accepted[key] = due[key];
          continue;
        }
        const boundary = start[key];
        if (!boundary) continue;
        // A stale writer may know the schedule but not the hold. The history identity
        // survives token refreshes without carrying a reservation to another owner.
        if (!scope || idleQuotaStartReserved(scope, key, now)) continue;
        // Advance the old deadline in the same durable claim. A crash may leave delivery
        // unknown, never completed. Older schedulers may still prefer a cached reset.
        prior[key] = normalizeResetAt(current[saved]);
        holds[key] = next[saved] = early[key] = boundary;
      }
      const changed = !!(early.weekly || early.fiveHour);
      if (changed) disk.codexQuotaActivationHolds = { ...disk.codexQuotaActivationHolds, [id]: holds };
      disk.codexQuotaAutoRefresh![id] = next;
      return { changed, value: { next, accepted, early, holds, prior, previous: current, previousHolds } };
    });
    // The config writer may run selection twice or rebase it. Only the final
    // published subset can record a claim. Commit SQLite before allowing I/O.
    const outcome = !start.fiveHour && !start.weekly ? select() : withIdleQuotaStartLock(() => {
      const scope = poolQuotaHistoryIdentity(id);
      if (!scope || scope !== expectedScope) return;
      const selected = select(scope);
      if (selected.status !== "committed" || !selected.value) return selected;
      const { early, previous, previousHolds } = selected.value;
      undo = () => undoUncommittedStart(id, scope, now, early, previous, previousHolds);
      for (const key of activationWindows) {
        const boundary = early[key];
        if (boundary) recordIdleQuotaStart(scope, key, boundary, now);
      }
      return selected;
    });
    undo = undefined;
    if (!outcome || outcome.status === "unavailable" || !outcome.value) return;
    adoptActivationSchedule(config, id, outcome.value.next, outcome.value.holds);
    return outcome.value;
  } catch {
    try { undo?.(); } catch { /* If recovery cannot establish ownership, keep the hold. */ }
    return;
  }
}

/** A known refusal preserves regular activation at the original time. Lost responses keep the claim. */
export function restoreRejectedStart(
  config: OcxConfig, id: string, early: CodexQuotaAutoRefreshWindows, prior: CodexQuotaAutoRefreshWindows,
  expectedScope: string | undefined, previous: ActivationSetting, now: number,
) {
  try {
    const result = mutatePersistedConfig(disk => {
      const next = disk.codexQuotaAutoRefresh?.[id];
      const holds = { ...disk.codexQuotaActivationHolds?.[id] };
      if (!next || !expectedScope || poolQuotaHistoryIdentity(id) !== expectedScope) {
        return { changed: false, value: null };
      }
      let changed = false;
      for (const key of activationWindows) {
        const field = key === "weekly" ? "nextWeeklyResetAt" : "nextFiveHourResetAt";
        const original = prior[key];
        const last = key === "weekly" ? "lastWeeklyResetAt" : "lastFiveHourResetAt";
        const boundary = early[key];
        // A legacy save can drop the holds map while preserving the strict schedule.
        // Keep the SQLite veto against replay even after restoring the regular deadline.
        if (!original || !boundary || !next[key] || next[field] !== boundary || next[last] !== previous[last]
          || (holds[key] !== undefined && holds[key] !== boundary)
          || !matchesIdleQuotaStart(expectedScope, key, boundary, now)) continue;
        holds[key] = next[field] = original;
        changed = true;
      }
      if (changed) disk.codexQuotaActivationHolds = { ...disk.codexQuotaActivationHolds, [id]: holds };
      return { changed, value: changed ? { next, holds } : null };
    });
    if (result.status !== "unavailable" && result.value) {
      adoptActivationSchedule(config, id, result.value.next, result.value.holds);
    }
  } catch {
    // An unavailable store cannot safely release a claim.
  }
}
