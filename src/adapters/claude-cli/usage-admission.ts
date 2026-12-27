import { isTestHomeGuardArmed } from "../../lib/test-home-guard";
import { detectClaudeCodeTokenAsync } from "../../oauth/local-token-detect";
import { readClaudeCliUsageQuota } from "../../providers/claude-cli-usage";
import {
  activeModelRefusals,
  claudeProfileUsageStatePath,
  claudeUsageStatePath,
  loadClaudeUsageSnapshot,
  readClaudeProfileUsageSnapshots,
  readClaudeUsageSnapshots,
  recordClaudeSignedInIdentity,
  saveClaudeProfileUsageSnapshot,
  saveClaudeUsageSnapshot,
  type ClaudeUsageSnapshot,
} from "../../providers/claude-cli-usage-state";
import type { ProviderQuota, ProviderQuotaWindow } from "../../providers/quota-types";
import type { OcxParsedRequest } from "../../types";
import {
  DEFAULT_CLAUDE_CLI_PROFILE_NAME,
  listClaudeCliProfiles,
  readClaudeCliSettings,
  readClaudeProfileLocalIdentity,
  readDefaultClaudeAccountUuid,
  readNamedProfileCredentialsAsync,
  type ClaudeCliAccountProfile,
} from "./account-profiles";
import {
  claudeModelFamily,
  extractTrailingToolResultCallIds,
  isClaudeProfileCooledDown,
  selectClaudeCliCandidateProfiles,
} from "./account-pool";
import { computeCanonicalClaudeIdentityKey, isClaudeProfileCurrent } from "./profile-identity";
import { acquireClaudeProfileLease } from "./profile-leases";
import { lookupClaudeToolCallOwner } from "./tool-call-owners";

export type ClaudeAdmission = {
  state: "available" | "exhausted" | "unknown";
  checkedAt: number;
  resetAt?: number;
  message?: string;
  /** `"model"` when only a model-scoped window (e.g. Opus) is exhausted while plan windows remain open. */
  scope?: "account" | "model";
  modelFamily?: string;
};
type Identity = { key: string; access: string };
export type AdmissionDeps = {
  now?: () => number;
  /** Resolve the signed-in account. `fresh` bypasses the short in-memory identity cache. */
  identity?: (fresh?: boolean) => Identity | null | Promise<Identity | null>;
  probe?: (token: string) => Promise<ProviderQuota | null>;
  statePath?: string;
  profileStatePath?: string;
  /** Optional multi-account profile scope; defaults to `"default"` OS sign-in. */
  profile?: ClaudeCliAccountProfile;
  /** Override auto quota probing (defaults to `readClaudeCliSettings().autoQuotaProbe`, default true). */
  autoQuotaProbe?: boolean;
  configDir?: string;
  /** When set, records a model-scoped refusal window instead of an account-wide `refusalUntil`. */
  modelFamily?: string;
  /** Account the refused turn was dispatched for. A refusal is dropped when another one is signed in now. */
  dispatchedAccountKey?: string;
};
const CACHE_MS = 60_000;
const inflight = new Map<string, Promise<ClaudeUsageSnapshot | null>>();
const identityCacheByScope = new Map<string, { at: number; value: Promise<Identity | null> }>();
let identityOverride: ((fresh?: boolean) => Identity | null | Promise<Identity | null>) | undefined;
let identityReads = 0;
let recordedIdentityRead = 0;

const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

async function readLocalDefaultIdentity(): Promise<Identity | null> {
  // A test process never reads the operator's real sign-in or spends it on a usage probe;
  // tests that exercise admission inject `deps.identity`.
  if (isTestHomeGuardArmed()) return null;
  const credential = await detectClaudeCodeTokenAsync();
  if (!credential || !nonEmpty(credential.access)) return null;
  const account = readDefaultClaudeAccountUuid();
  const key = computeCanonicalClaudeIdentityKey(account, credential.refresh);
  if (!key) return null;
  return { key, access: credential.access };
}

/**
 * Strictly isolated identity reader for a named `CLAUDE_CONFIG_DIR` profile.
 * Checks `<profileDir>/.credentials.json` and, on macOS, ONLY the exact suffixed Keychain item.
 * NEVER falls back to the host's default macOS Keychain entry.
 */
async function readNamedProfileIdentity(profile: ClaudeCliAccountProfile): Promise<Identity | null> {
  if (!profile.configDir) return null;
  const credRead = await readNamedProfileCredentialsAsync(profile.configDir);
  if (!credRead || !nonEmpty(credRead.credentials.access)) return null;
  const local = readClaudeProfileLocalIdentity(profile.configDir);
  const key = computeCanonicalClaudeIdentityKey(local.accountUuid, credRead.credentials.refresh);
  if (!key) return null;
  return {
    key,
    access: credRead.credentials.access,
  };
}

/**
 * The signed-in Claude Code account, read through the CLI's own secure storage. Cached briefly so
 * a burst of turns costs one Keychain lookup; an account switch is noticed within the cache window.
 * Every read is recorded for the default profile, newest read wins, so a published quota row can
 * tell it was superseded.
 */
function localIdentity(fresh = false, profile?: ClaudeCliAccountProfile): Promise<Identity | null> {
  const isNamed = Boolean(profile && !profile.isDefault);
  const scope = isNamed
    ? `profile:${profile!.authority}`
    : `default:${process.env.CLAUDE_CONFIG_DIR?.trim() ?? ""}`;
  const now = Date.now();
  const cached = identityCacheByScope.get(scope);
  if (!fresh && cached && now - cached.at < CACHE_MS) return cached.value;

  if (isNamed) {
    const value = Promise.resolve().then(() => readNamedProfileIdentity(profile!)).catch(() => null);
    identityCacheByScope.set(scope, { at: now, value });
    return value;
  }

  const read = ++identityReads;
  const override = identityOverride;
  const value = (override ? Promise.resolve().then(() => override(fresh)) : readLocalDefaultIdentity())
    .catch(() => null)
    .then(identity => {
      if (read > recordedIdentityRead) {
        recordedIdentityRead = read;
        recordClaudeSignedInIdentity(identity?.key ?? null);
      }
      return identity;
    });
  identityCacheByScope.set(scope, { at: now, value });
  return value;
}

/** Test seam for the signed-in account; call with no argument to restore the real sign-in read. */
export function setClaudeIdentityForTests(fn?: (fresh?: boolean) => Identity | null | Promise<Identity | null>): void {
  identityOverride = fn;
  identityCacheByScope.clear();
  recordClaudeSignedInIdentity(null);
}

/**
 * The signed-in account's hashed key, or null when signed out or the sign-in cannot be read. Only
 * the key leaves this module, never the access token. `fresh` bypasses the identity cache.
 */
export async function currentClaudeIdentityKey(
  fresh = false,
  profile?: ClaudeCliAccountProfile,
): Promise<string | null> {
  return (await resolveIdentity({ profile }, fresh))?.key ?? null;
}

/**
 * Fill in the account key of cooled-down profiles whose files do not name the account, as with a
 * macOS Keychain sign-in. Without it, a cooldown would outlive a switch to another account, because an
 * excluded profile never reaches the admission check that reads the sign-in.
 */
export async function withCooledAccountKeys(
  profiles: readonly ClaudeCliAccountProfile[],
  options: { modelId?: string; profileStatePath?: string } = {},
): Promise<ClaudeCliAccountProfile[]> {
  const resolved: ClaudeCliAccountProfile[] = [];
  for (const profile of profiles) {
    const needsKey = profiles.length > 1 && !profile.accountKey
      && isClaudeProfileCooledDown(profile.name, Date.now(), options.profileStatePath, options.modelId);
    const accountKey = needsKey ? await currentClaudeIdentityKey(false, profile) : null;
    resolved.push(accountKey ? { ...profile, accountKey } : profile);
  }
  return resolved;
}

async function resolveIdentity(deps: AdmissionDeps, fresh = false): Promise<Identity | null> {
  try {
    if (deps.identity) return await deps.identity(fresh);
    return await localIdentity(fresh, deps.profile);
  } catch {
    return null;
  }
}
function finite(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value); }
/** Windows that gate this model: the plan windows plus custom windows in scope for its family. */
function applicableWindows(quota: ProviderQuota | undefined, model: string): { percent?: number; resetAt?: number }[] {
  const family = /opus|sonnet|fable|haiku/i.exec(model)?.[0]?.toLowerCase();
  return [
    { percent: quota?.fiveHourPercent, resetAt: quota?.fiveHourResetAt },
    { percent: quota?.weeklyPercent, resetAt: quota?.weeklyResetAt },
    ...(quota?.customWindows ?? []).filter(w => w.scope !== "model" || !family || w.label.toLowerCase() === family),
  ];
}
/** A reset time in the proxy host's own time zone (or the given one), with the zone named. */
export function formatClaudeReset(resetAt: number, timeZone?: string): string {
  return new Intl.DateTimeFormat("en-US", {
    ...(timeZone ? { timeZone } : {}), month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
  }).format(resetAt);
}
function activeModelRefusal(snapshot: ClaudeUsageSnapshot, family: string | undefined, now: number): number | undefined {
  const until = family === undefined ? undefined : snapshot.modelRefusals?.[family];
  return until !== undefined && until > now ? until : undefined;
}
function full(w: { percent?: number }): boolean { return finite(w.percent) && w.percent >= 100; }
function admission(snapshot: ClaudeUsageSnapshot, model: string, now: number): ClaudeAdmission {
  const quota = snapshot.quota;
  const family = claudeModelFamily(model);
  const accountPlanWindows = [
    { percent: quota?.fiveHourPercent, resetAt: quota?.fiveHourResetAt },
    { percent: quota?.weeklyPercent, resetAt: quota?.weeklyResetAt },
    ...(quota?.customWindows ?? []).filter(w => w.scope !== "model"),
  ];
  const modelWindows = (quota?.customWindows ?? []).filter(
    w => w.scope === "model" && (!family || w.label.toLowerCase() === family),
  );
  const accountExhausted = accountPlanWindows.filter(w => full(w) && (!finite(w.resetAt) || w.resetAt > now));
  const modelExhausted = modelWindows.filter(w => full(w) && (!finite(w.resetAt) || w.resetAt > now));
  const extraEnabled = quota?.claudeExtraUsage === "enabled";
  const planExhausted = [...accountExhausted, ...modelExhausted];
  const exhausted = extraEnabled ? [] : [...planExhausted];
  const hasRefusal = finite(snapshot.refusalUntil) && snapshot.refusalUntil > now;
  if (hasRefusal) exhausted.push({ percent: 100, resetAt: snapshot.refusalUntil });
  // The CLI already turned this model away, so paid extra usage does not open it again.
  const modelRefusalUntil = activeModelRefusal(snapshot, family, now);
  if (modelRefusalUntil !== undefined) exhausted.push({ percent: 100, resetAt: modelRefusalUntil });
  if (exhausted.length) {
    const resets = exhausted.map(w => w.resetAt).filter(finite);
    // Unknown reset windows require another read after the short cache, not an invented reset date.
    const resetAt = resets.length === exhausted.length ? Math.max(...resets) : Math.max(snapshot.checkedAt + CACHE_MS, ...resets);
    const accountBlocked = hasRefusal || (!extraEnabled && accountExhausted.length > 0);
    const modelScopedOnly = !accountBlocked && family !== undefined;
    return {
      state: "exhausted",
      checkedAt: snapshot.checkedAt,
      resetAt,
      message: `Claude subscription limits are exhausted. Claude launches are paused until ${formatClaudeReset(resetAt)}, then usage will be checked again.`,
      scope: modelScopedOnly ? "model" : "account",
      ...(modelScopedOnly ? { modelFamily: family } : {}),
    };
  }
  // Extra usage can outlive plan windows; the CLI still enforces the wallet and spend limit.
  return { state: quota && !(extraEnabled && planExhausted.length) ? "available" : "unknown", checkedAt: snapshot.checkedAt };
}

/**
 * Read-only quota preflight for a `claude-cli` launch. Fails open: any local or upstream failure
 * reports `unknown`, which admits the turn and lets the CLI report its own limit.
 */
export async function checkClaudeUsageAdmission(model = "", deps: AdmissionDeps = {}): Promise<ClaudeAdmission> {
  const now = (deps.now ?? Date.now)();
  try {
    return await checkAdmission(model, deps, now);
  } catch {
    return { state: "unknown", checkedAt: now };
  }
}

async function checkAdmission(model: string, deps: AdmissionDeps, now: number): Promise<ClaudeAdmission> {
  const profileName = deps.profile?.name ?? DEFAULT_CLAUDE_CLI_PROFILE_NAME;
  const isNamed = Boolean(deps.profile && !deps.profile.isDefault);
  // Held across the probe, so its answer is never saved for a later profile with the same name.
  using lease = deps.profile ? acquireClaudeProfileLease(deps.profile) : undefined;
  if (deps.profile && !lease) return { state: "unknown", checkedAt: now };
  const identity = await resolveIdentity(deps);
  if (!identity) return { state: "unknown", checkedAt: now };

  const defaultPath = claudeUsageStatePath(deps.statePath);
  const profilePath = claudeProfileUsageStatePath(deps.profileStatePath);
  const readSnapshots = (): ClaudeUsageSnapshot[] => (
    isNamed
      ? readClaudeProfileUsageSnapshots(profilePath, profileName)
      : readClaudeUsageSnapshots(defaultPath)
  );
  const cached = readSnapshots()
    .filter(s => s.identity === identity.key)
    .sort((a, b) => b.checkedAt - a.checkedAt || (b.refusalUntil ?? 0) - (a.refusalUntil ?? 0))[0];
  if (cached) {
    const status = admission(cached, model, now);
    const family = claudeModelFamily(model);
    if (finite(cached.refusalUntil) && cached.refusalUntil > now) return status;
    if (activeModelRefusal(cached, family, now) !== undefined) return status;
    // Refresh early when a recorded refusal or full in-scope window resets after this reading.
    const crossedReset = [cached.refusalUntil, family && cached.modelRefusals?.[family], ...applicableWindows(cached.quota, model).filter(full).map(w => w.resetAt)]
      .some(reset => finite(reset) && cached.checkedAt < reset && reset <= now);
    if (!crossedReset && now >= cached.checkedAt && now - cached.checkedAt < CACHE_MS) return status;
  }

  // Respect explicit autoQuotaProbe opt-out (default ON).
  const autoProbeEnabled = deps.autoQuotaProbe ?? readClaudeCliSettings(deps.configDir).autoQuotaProbe;
  if (!autoProbeEnabled) {
    // Active refusals were answered above. A full reading this old cannot be renewed here, so it no longer blocks.
    const status = cached && admission(cached, model, now);
    return status && status.state !== "exhausted" ? status : { state: "unknown", checkedAt: cached?.checkedAt ?? now };
  }

  const requestKey = `${isNamed ? profilePath : defaultPath}:${profileName}:${identity.key}`;
  let probe = inflight.get(requestKey);
  if (!probe) {
    probe = (async () => {
      let quota: ProviderQuota | null = null;
      try { quota = await (deps.probe ?? readClaudeCliUsageQuota)(identity.access); } catch { /* Unavailable is unknown. */ }
      // A login change during the probe makes this answer belong to no current account: neither
      // persist it nor admit or refuse with it.
      if ((await resolveIdentity(deps, true))?.key !== identity.key) return null;
      // Merge the newest refusal at commit time. Nothing awaits between this read and the write,
      // so a refusal the CLI reported while the probe was in flight is never overwritten.
      const at = (deps.now ?? Date.now)();
      const recorded = [
        ...readSnapshots(),
        ...(isNamed ? [] : readClaudeProfileUsageSnapshots(profilePath, profileName)),
      ].filter(s => s.identity === identity.key);
      const refusals = recorded
        .map(s => s.refusalUntil)
        .filter((until): until is number => finite(until) && until > at);
      const refusalUntil = refusals.length ? Math.max(...refusals) : undefined;
      const snapshot: ClaudeUsageSnapshot = {
        identity: identity.key,
        checkedAt: at,
        ...(quota ? { quota } : {}),
        ...(refusalUntil ? { refusalUntil } : {}),
        ...activeModelRefusals(recorded, at),
      };
      const accountLevelExhausted = Boolean(
        refusalUntil
        || (quota && quota.claudeExtraUsage !== "enabled" && (
          (finite(quota.fiveHourPercent) && quota.fiveHourPercent >= 100 && (!finite(quota.fiveHourResetAt) || quota.fiveHourResetAt > at))
          || (finite(quota.weeklyPercent) && quota.weeklyPercent >= 100 && (!finite(quota.weeklyResetAt) || quota.weeklyResetAt > at))
        )),
      );
      if (isNamed) {
        saveClaudeProfileUsageSnapshot(profilePath, profileName, {
          ...snapshot,
          status: accountLevelExhausted ? "quota_exhausted" : "ok",
        });
      } else {
        saveClaudeUsageSnapshot(defaultPath, snapshot);
        saveClaudeProfileUsageSnapshot(profilePath, DEFAULT_CLAUDE_CLI_PROFILE_NAME, {
          ...snapshot,
          status: accountLevelExhausted ? "quota_exhausted" : "ok",
        });
      }
      return snapshot;
    })().finally(() => inflight.delete(requestKey));
    inflight.set(requestKey, probe);
  }
  const snapshot = await probe;
  if (!snapshot) return { state: "unknown", checkedAt: (deps.now ?? Date.now)() };
  return admission(snapshot, model, (deps.now ?? Date.now)());
}

let preflightOverride: ((model: string) => Promise<ClaudeAdmission>) | undefined;

/** Test seam for the pre-dispatch check in the Responses executor; call with no argument to restore. */
export function setClaudeUsagePreflightForTests(fn?: (model: string) => Promise<ClaudeAdmission>): void { preflightOverride = fn; }

/**
 * The pre-dispatch check the Responses executor runs before a `claude-cli` turn.
 * Under multi-account strategies (`sticky-cache` / `round-robin` / `least-used`), admits as long
 * as at least one eligible profile is not exhausted; only refuses 429 when ALL candidates are exhausted.
 */
export async function claudeUsagePreflight(model: string, parsed?: OcxParsedRequest): Promise<ClaudeAdmission> {
  if (preflightOverride) return preflightOverride(model);
  const profiles = await withCooledAccountKeys(listClaudeCliProfiles(), { modelId: model });
  // A tool result runs on the account that issued the call, whatever the pool would pick now.
  const toolCallOwner = parsed && lookupClaudeToolCallOwner(extractTrailingToolResultCallIds(parsed));
  const selection = selectClaudeCliCandidateProfiles({
    profiles, modelId: model, advanceCursor: false, ...(toolCallOwner ? { toolCallOwner } : {}),
  });
  // The adapter owns the answer for a missing pinned account; no other account may stand in for it.
  if (selection.unavailableProfile !== undefined) return { state: "unknown", checkedAt: Date.now() };
  if (selection.candidates.length <= 1) {
    const only = selection.candidates[0];
    return checkClaudeUsageAdmission(model, only && !only.isDefault ? { profile: only } : {});
  }
  let earliestExhausted: ClaudeAdmission | undefined;
  for (const candidate of selection.candidates) {
    const result = await checkClaudeUsageAdmission(model, candidate.isDefault ? {} : { profile: candidate });
    if (result.state !== "exhausted") return result;
    if (
      !earliestExhausted
      || (result.resetAt !== undefined && (earliestExhausted.resetAt === undefined || result.resetAt < earliestExhausted.resetAt))
    ) {
      earliestExhausted = result;
    }
  }
  return earliestExhausted ?? { state: "unknown", checkedAt: Date.now() };
}

// Claude CLI reset clock formats:
// - <=24h: "resets 3pm (Europe/Paris)" or "resets 3:30pm (...)"
// - >24h:  "resets Oct 12, 3pm (America/New_York)", "resets Oct 12 at 3:30pm (UTC)",
//          "resets Jan 1, 2027, 12am (UTC)", or date-only "resets Oct 15 (UTC)".
const CLAUDE_RESET_TIME = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)/i;
const CLAUDE_RESET_DATE_TIME =
  /resets?\s+(?:on\s+)?(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{1,2})(?:,\s*(\d{4}))?(?:(?:,?\s+at\s+|,\s+|\s+)(\d{1,2})(?::(\d{2}))?\s*(am|pm))?\s*\(([^)]+)\)/i;
const CLAUDE_LIMIT_WORDING =
  /hit.*limit|reached.*limit|usage limit|rate limit|out of (?:extra usage|usage credits)|org is out of usage|spend(?:ing)? (?:cap|limit)|monthly spend/i;
const MONTH_INDEX: Readonly<Record<string, number>> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};
const MAX_DATE_RESET_HORIZON_MS = 35 * 24 * 60 * 60_000;

/**
 * Whether text carries the reset-clock wording the refusal parser honors. The check is lexical
 * only — no "limit" keyword and no clock resolution against the current time — because the phrase
 * matters wherever it appears: a caller-controlled model id can carry the clock while the CLI's
 * own error wording supplies the limit keyword around it.
 */
export function containsClaudeResetClock(text: string): boolean {
  return CLAUDE_RESET_TIME.test(text) || CLAUDE_RESET_DATE_TIME.test(text);
}

function resolveZonedEpoch(
  timeZone: string,
  year: number,
  monthIndex: number,
  day: number,
  hours: number,
  minute: number,
): number | undefined {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
  const parts = (time: number) => Object.fromEntries(
    formatter.formatToParts(time).filter(p => p.type !== "literal").map(p => [p.type, Number(p.value)]),
  );
  const target = Date.UTC(year, monthIndex, day, hours, minute);
  let epoch = target;
  for (let i = 0; i < 3; i++) {
    const p = parts(epoch);
    epoch += target - Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!);
  }
  return Number.isFinite(epoch) ? epoch : undefined;
}

/** Parse Claude's explicit next-clock or calendar-date reset, including its IANA timezone. */
export function parseClaudeReset(message: string, now = Date.now()): number | undefined {
  if (!CLAUDE_LIMIT_WORDING.test(message)) return;
  const dateMatch = CLAUDE_RESET_DATE_TIME.exec(message);
  if (dateMatch) {
    const monthIndex = MONTH_INDEX[dateMatch[1]!.toLowerCase().slice(0, 3)];
    const day = Number(dateMatch[2]);
    const explicitYear = dateMatch[3] ? Number(dateMatch[3]) : undefined;
    const rawHour = dateMatch[4] ? Number(dateMatch[4]) : undefined;
    const minute = dateMatch[5] ? Number(dateMatch[5]) : 0;
    const meridiem = dateMatch[6]?.toLowerCase();
    const timeZone = dateMatch[7]!;
    if (monthIndex === undefined || day < 1 || day > 31 || minute > 59) return;
    let hours = 0;
    if (rawHour !== undefined) {
      if (rawHour < 1 || rawHour > 12 || !meridiem) return;
      hours = rawHour % 12 + (meridiem === "pm" ? 12 : 0);
    }
    try {
      const nowFormatter = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric" });
      const currentYear = Number(nowFormatter.formatToParts(now).find(p => p.type === "year")?.value);
      if (!Number.isFinite(currentYear)) return;
      const years = explicitYear !== undefined ? [explicitYear] : [currentYear, currentYear + 1];
      for (const year of years) {
        // Reject impossible calendar dates like Feb 30 by checking Date.UTC rollover.
        const probe = new Date(Date.UTC(year, monthIndex, day));
        if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== monthIndex || probe.getUTCDate() !== day) continue;
        const epoch = resolveZonedEpoch(timeZone, year, monthIndex, day, hours, minute);
        if (epoch !== undefined && epoch > now && epoch - now <= MAX_DATE_RESET_HORIZON_MS) return epoch;
      }
    } catch { /* An invalid or unsupported timezone never establishes a cooldown. */ }
    return;
  }
  const match = CLAUDE_RESET_TIME.exec(message);
  if (!match) return;
  const hour = Number(match[1]); const minute = Number(match[2] ?? 0);
  if (hour < 1 || hour > 12 || minute > 59) return;
  const hours = hour % 12 + (match[3]!.toLowerCase() === "pm" ? 12 : 0);
  try {
    const timeZone = match[4]!;
    const formatter = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
    const date = Object.fromEntries(formatter.formatToParts(now).filter(p => p.type !== "literal").map(p => [p.type, Number(p.value)]));
    for (let dayOffset = 0; dayOffset < 2; dayOffset++) {
      const epoch = resolveZonedEpoch(timeZone, date.year!, date.month! - 1, date.day! + dayOffset, hours, minute);
      if (epoch !== undefined && epoch > now && epoch - now <= 26 * 60 * 60_000) return epoch;
    }
  } catch { /* An invalid or unsupported timezone never establishes a cooldown. */ }
}

function mergeModelScopedRefusalWindow(
  baseQuota: ProviderQuota | undefined,
  modelFamily: string,
  until: number,
  now: number,
): ProviderQuota {
  const label = modelFamily.charAt(0).toUpperCase() + modelFamily.slice(1).toLowerCase();
  const existing = baseQuota?.customWindows ?? [];
  const nextWindows: ProviderQuotaWindow[] = existing.filter(
    w => !(w.scope === "model" && w.label.toLowerCase() === modelFamily.toLowerCase()),
  );
  nextWindows.push({ label, scope: "model", percent: 100, resetAt: until });
  return {
    ...(baseQuota ?? {}),
    customWindows: nextWindows,
    updatedAt: now,
  };
}

/**
 * Remember a limit the CLI itself reported ("You've hit your limit · resets 3pm (Europe/Paris)" or
 * a structured `rate_limit_event` reset epoch) so later launches are refused locally until that
 * reset. Only a valid future reset records anything. When `deps.modelFamily` is set, records ONLY
 * that model-scoped window so sibling model families remain available.
 */
export async function recordClaudeUsageRefusal(
  message: string,
  deps: AdmissionDeps = {},
  structuredResetAtMs?: number,
): Promise<void> {
  const now = (deps.now ?? Date.now)();
  const parsedReset = parseClaudeReset(message, now);
  const validStructured = finite(structuredResetAtMs)
    && structuredResetAtMs > now
    && structuredResetAtMs - now <= MAX_DATE_RESET_HORIZON_MS
    ? structuredResetAtMs
    : undefined;
  const until = parsedReset !== undefined && validStructured !== undefined
    ? Math.max(parsedReset, validStructured)
    : (parsedReset ?? validStructured);
  if (!until) return;

  const profileName = deps.profile?.name ?? DEFAULT_CLAUDE_CLI_PROFILE_NAME;
  const isNamed = Boolean(deps.profile && !deps.profile.isDefault);
  // Read the sign-in again when the dispatching account is known: the cached one may predate a switch.
  const identity = await resolveIdentity(deps, deps.dispatchedAccountKey !== undefined);
  if (!identity || (deps.dispatchedAccountKey ?? identity.key) !== identity.key) return;
  // The turn may have ended while the sign-in was read, and its profile may have been removed since.
  if (deps.profile && !isClaudeProfileCurrent(deps.profile)) return;

  if (deps.modelFamily) {
    const refusal = { modelRefusals: { [deps.modelFamily.toLowerCase()]: until } };
    const profilePath = claudeProfileUsageStatePath(deps.profileStatePath);
    const oldProfile = readClaudeProfileUsageSnapshots(profilePath, profileName)[0];
    const sameProfile = oldProfile?.identity === identity.key ? oldProfile : undefined;
    const quota = mergeModelScopedRefusalWindow(sameProfile?.quota, deps.modelFamily, until, now);
    saveClaudeProfileUsageSnapshot(profilePath, profileName, {
      identity: identity.key,
      checkedAt: now,
      status: sameProfile?.status ?? "ok",
      quota,
      ...(sameProfile?.refusalUntil && sameProfile.refusalUntil > now ? { refusalUntil: sameProfile.refusalUntil } : {}),
      ...activeModelRefusals([sameProfile, refusal], now),
    });
    if (!isNamed && (deps.profileStatePath === undefined || deps.statePath !== undefined)) {
      const path = claudeUsageStatePath(deps.statePath);
      const old = loadClaudeUsageSnapshot(path);
      const same = old?.identity === identity.key ? old : undefined;
      saveClaudeUsageSnapshot(path, {
        identity: identity.key,
        checkedAt: now,
        quota: mergeModelScopedRefusalWindow(same?.quota, deps.modelFamily, until, now),
        ...(same?.refusalUntil && same.refusalUntil > now ? { refusalUntil: same.refusalUntil } : {}),
        ...activeModelRefusals([same, refusal], now),
      });
    }
    return;
  }

  if (isNamed) {
    const profilePath = claudeProfileUsageStatePath(deps.profileStatePath);
    const old = readClaudeProfileUsageSnapshots(profilePath, profileName)[0];
    const same = old?.identity === identity.key ? old : undefined;
    saveClaudeProfileUsageSnapshot(profilePath, profileName, {
      identity: identity.key,
      checkedAt: now,
      status: "quota_exhausted",
      ...(same?.quota ? { quota: same.quota } : {}),
      refusalUntil: Math.max(until, same?.refusalUntil ?? 0),
      ...activeModelRefusals([same], now),
    });
    return;
  }

  const path = claudeUsageStatePath(deps.statePath);
  const old = loadClaudeUsageSnapshot(path);
  const same = old?.identity === identity.key ? old : undefined;
  const refusalUntil = Math.max(until, same?.refusalUntil ?? 0);
  if (deps.profileStatePath === undefined || deps.statePath !== undefined) {
    saveClaudeUsageSnapshot(path, {
      identity: identity.key,
      checkedAt: now,
      ...(same?.quota ? { quota: same.quota } : {}),
      refusalUntil,
      ...activeModelRefusals([same], now),
    });
  }
  saveClaudeProfileUsageSnapshot(claudeProfileUsageStatePath(deps.profileStatePath), DEFAULT_CLAUDE_CLI_PROFILE_NAME, {
    identity: identity.key,
    checkedAt: now,
    status: "quota_exhausted",
    ...(same?.quota ? { quota: same.quota } : {}),
    refusalUntil,
    ...activeModelRefusals([same], now),
  });
}
