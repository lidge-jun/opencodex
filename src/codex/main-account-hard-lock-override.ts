import { validResetAtToMs } from "./quota-types";

/**
 * Window-scoped unlock of the main-account hard lock ("use until 100% for this window").
 *
 * An unlock lives in process memory only. It ends at the window's reset, when the observed main
 * identity changes, when a different reset is observed for its window, or when OpenCodex restarts,
 * whichever comes first; protection then resumes. Nothing is persisted, so nothing can revive an
 * ended unlock.
 *
 * This is a leaf module: quota ingestion and the main identity cache call into it directly, so the
 * transitions it records are active from process start without any registration.
 */

export type MainHardLockWindowKind = "short" | "long";
export type MainHardLockWindowPeriod = "short" | "weekly" | "monthly";

export interface MainHardLockOverrideEntry {
  window: MainHardLockWindowKind;
  identityKey: string;
  /** Unix ms. Absent when the window's reset was unknown at unlock time. */
  resetAt?: number;
  createdAt: number;
  expiresAt: number;
}

/** One reset observed for a window, straight from an ingestion source. */
export interface MainHardLockResetEvidence {
  /** Absent when the source window declares no duration (unclassified). */
  kind?: MainHardLockWindowKind;
  /** Unix seconds or ms. */
  resetAt: number;
}

type TerminationReason = "identity" | "reset-changed" | "next-window" | "reset-passed" | "resumed" | "replaced";

interface StoredOverride {
  entry: MainHardLockOverrideEntry;
  pinnedResetAt?: number;
  terminated?: TerminationReason;
}

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** A hand-off bound for any single unlock; real ones end at their reset long before this. */
export const MAIN_HARD_LOCK_OVERRIDE_MAX_MS = 31 * DAY_MS;
const MAX_LIVE = 4;
const MAX_TERMINATED = 16;

const overrides = new Map<string, StoredOverride>();

/** Seconds below 1e10, otherwise milliseconds; the same rule the lock uses for reset times. */
export function mainHardLockResetMs(value: number | undefined): number | undefined {
  const milliseconds = validResetAtToMs(value);
  return milliseconds !== undefined && milliseconds > 0 ? milliseconds : undefined;
}

/**
 * The shortest length the window can have, so every bound derived from it ends an unlock early
 * rather than late: 5 h (or the declared short window), 7 days, 28 days for a monthly window.
 */
export function mainHardLockWindowMinLengthMs(period: MainHardLockWindowPeriod, shortWindowSeconds?: number): number {
  if (period === "short") {
    return typeof shortWindowSeconds === "number" && Number.isFinite(shortWindowSeconds) && shortWindowSeconds > 0
      ? shortWindowSeconds * 1000 : 5 * HOUR_MS;
  }
  return period === "weekly" ? 7 * DAY_MS : 28 * DAY_MS;
}

function keyOf(entry: MainHardLockOverrideEntry): string {
  return `${entry.window}:${entry.identityKey}:${entry.createdAt}`;
}

function boundReset(stored: StoredOverride): number | undefined {
  return stored.entry.resetAt ?? stored.pinnedResetAt;
}

function terminate(stored: StoredOverride, reason: TerminationReason): void {
  if (stored.terminated) return;
  stored.terminated = reason;
  const ended = [...overrides.entries()].filter(([, value]) => value.terminated);
  for (const [key] of ended.slice(0, Math.max(0, ended.length - MAX_TERMINATED))) overrides.delete(key);
}

function live(): StoredOverride[] {
  return [...overrides.values()].filter(stored => !stored.terminated);
}

/** Store new unlocks; an existing live unlock for the same identity and window is replaced. */
export function addMainHardLockOverrides(entries: readonly MainHardLockOverrideEntry[]): void {
  for (const entry of entries) {
    for (const stored of live()) {
      if (stored.entry.window === entry.window && stored.entry.identityKey === entry.identityKey) terminate(stored, "replaced");
    }
    overrides.set(keyOf(entry), { entry: { ...entry } });
  }
  const current = live();
  for (const stored of current.slice(0, Math.max(0, current.length - MAX_LIVE))) terminate(stored, "replaced");
}

/** End the unlocks of the given windows now. */
export function resumeMainHardLockOverrides(windows: readonly MainHardLockWindowKind[]): void {
  for (const stored of live()) if (windows.includes(stored.entry.window)) terminate(stored, "resumed");
}

/** Any change of the observed main identity ends every unlock that belongs to another identity. */
export function observeMainHardLockOverrideIdentity(identityKey: string | undefined): void {
  for (const stored of live()) if (stored.entry.identityKey !== identityKey) terminate(stored, "identity");
}

/**
 * Record what one fenced main policy observation says about each window's reset, before any merge
 * can retain an older tuple. A known (or pinned) unlock ends on any different reset for its window;
 * an unlock created with an unknown reset pins the first reset of its own window instance, and ends
 * on a later instance or a passed reset. A reset from a window without a declared duration cannot be
 * attributed: it ends every unknown-reset unlock and every known one bound to a different reset, and
 * never pins.
 */
export function observeMainHardLockOverrideReading(
  identityKey: string, evidence: readonly MainHardLockResetEvidence[], now: number,
): void {
  for (const item of evidence) {
    const resetAt = mainHardLockResetMs(item.resetAt);
    if (resetAt === undefined) continue;
    for (const stored of live()) {
      if (stored.entry.identityKey !== identityKey) continue;
      const bound = boundReset(stored);
      if (item.kind === undefined) {
        if (bound === undefined || bound !== resetAt) terminate(stored, bound === undefined ? "next-window" : "reset-changed");
        continue;
      }
      if (item.kind !== stored.entry.window) continue;
      if (bound !== undefined) {
        if (resetAt !== bound) terminate(stored, "reset-changed");
      } else if (resetAt <= now) {
        terminate(stored, "reset-passed");
      } else if (resetAt <= stored.entry.expiresAt) {
        stored.pinnedResetAt = resetAt;
      } else {
        terminate(stored, "next-window");
      }
    }
  }
}

function applicable(stored: StoredOverride, kind: MainHardLockWindowKind, identityKey: string | undefined,
  currentResetAt: number | undefined, now: number): boolean {
  const { entry } = stored;
  if (stored.terminated || entry.window !== kind || identityKey === undefined || entry.identityKey !== identityKey) return false;
  if (!(now < entry.expiresAt) || entry.createdAt > now + 60_000) return false;
  const span = entry.expiresAt - entry.createdAt;
  if (!(span > 0 && span <= MAIN_HARD_LOCK_OVERRIDE_MAX_MS)) return false;
  const bound = boundReset(stored);
  // An unlock bound to a reset (known at creation or pinned later) ends at that reset.
  if (bound !== undefined && !(now < bound)) return false;
  // A reading without a reset suspends a bound unlock; an unbound one applies only while no reset is known.
  return bound === undefined ? currentResetAt === undefined : currentResetAt === bound;
}

/** Whether a live unlock covers this window for the current reading. Pure: never records a transition. */
export function mainHardLockOverrideApplies(
  kind: MainHardLockWindowKind, identityKey: string | undefined, currentResetAt: number | undefined, now: number,
): boolean {
  const current = mainHardLockResetMs(currentResetAt);
  return live().some(stored => applicable(stored, kind, identityKey, current, now));
}

export interface ActiveMainHardLockOverride {
  window: MainHardLockWindowKind;
  resetAt?: number;
  expiresAt: number;
  /** The unlock is live but the current reading does not carry its reset. */
  suspended?: true;
}

/** Live unlocks for the observed identity, for settings and the main card. No identity material. */
export function activeMainHardLockOverrides(
  identityKey: string | undefined, currentResets: Partial<Record<MainHardLockWindowKind, number | undefined>>, now: number,
): ActiveMainHardLockOverride[] {
  if (identityKey === undefined) return [];
  return live()
    .filter(stored => stored.entry.identityKey === identityKey && now < stored.entry.expiresAt)
    .map(stored => {
      const bound = boundReset(stored);
      const applies = applicable(stored, stored.entry.window, identityKey, mainHardLockResetMs(currentResets[stored.entry.window]), now);
      return {
        window: stored.entry.window,
        ...(bound !== undefined ? { resetAt: bound } : {}),
        expiresAt: stored.entry.expiresAt,
        ...(!applies ? { suspended: true as const } : {}),
      };
    });
}

export interface MainHardLockUnlockWindowInput {
  kind: MainHardLockWindowKind;
  period: MainHardLockWindowPeriod;
  /** Unix seconds or ms; absent when the reading carries no reset. */
  resetAt?: number;
  /** Whether the reading has this window at all. */
  observed: boolean;
}

/**
 * Build unlock entries for the requested windows from one consistent snapshot. Fails without side
 * effects when the identity is unknown or a requested window has no reading.
 */
export function buildMainHardLockOverrides(
  requested: readonly MainHardLockWindowKind[],
  windows: readonly MainHardLockUnlockWindowInput[],
  identityKey: string | undefined,
  now: number,
  shortWindowSeconds?: number,
): { ok: true; entries: MainHardLockOverrideEntry[] } | { ok: false; status: 409; error: string } {
  if (identityKey === undefined) return { ok: false, status: 409, error: "The main account identity is not known yet; retry after its next usage reading." };
  const entries: MainHardLockOverrideEntry[] = [];
  for (const kind of requested) {
    const window = windows.find(candidate => candidate.kind === kind && candidate.observed);
    if (!window) return { ok: false, status: 409, error: `The main account has no ${kind === "short" ? "5-hour" : "long"} window reading to unlock.` };
    const resetAt = mainHardLockResetMs(window.resetAt);
    if (resetAt !== undefined && resetAt > now) {
      entries.push({ window: kind, identityKey, resetAt, createdAt: now, expiresAt: resetAt });
    } else if (resetAt !== undefined) {
      return { ok: false, status: 409, error: "That window has already reset; protection is rechecking its usage." };
    } else {
      entries.push({ window: kind, identityKey, createdAt: now,
        expiresAt: now + mainHardLockWindowMinLengthMs(window.period, shortWindowSeconds) });
    }
  }
  return { ok: true, entries };
}

/** Test-only: forget every unlock. */
export function resetMainHardLockOverridesForTests(): void {
  overrides.clear();
}
