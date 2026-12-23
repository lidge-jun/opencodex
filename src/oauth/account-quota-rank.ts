/**
 * Order failover candidates by what we know about their remaining allowance.
 *
 * Rotation without this walks the roster blind: the account right after the one that just
 * 429'd may itself be spent, so the request burns a second rotation from a budget of three
 * to learn what a cached quota row already knew.
 *
 * Deliberately NOT a scoring function. Percentages from different providers measure
 * different things, and a weight would invite tuning a number nobody can validate. Three
 * categories answer the only question rotation asks — "which of these is most likely to
 * serve the retry" — and within the healthy group a simple headroom sort is enough.
 */
import { getCachedProviderAccountQuota, hasPassiveAccountQuota } from "../providers/quota";
import { kiroAccountEvidence } from "../providers/kiro-usage";
import type { ProviderAccount } from "./types";

/** Antigravity hosts Gemini and Claude windows on one account; ranking must not mix them. */
export type QuotaModelFamily = "gem" | "cla";

export function classifyModelFamilyForQuota(
  provider: string,
  modelId?: string | null,
): QuotaModelFamily | undefined {
  if (provider !== "google-antigravity" || typeof modelId !== "string" || !modelId.trim()) {
    return undefined;
  }
  const id = modelId.toLowerCase();
  // Gemma is not Gemini: a substring/prefix match would poison Gemini ranking.
  if (/(?:^|[^a-z])gemma(?:[^a-z]|$)/.test(id)) return undefined;
  // Catalog ids are gemini-*, never a bare gem- token. Window labels still match Gem via
  // windowMatchesFamily; this classifier is only for request model ids.
  if (/(?:^|[^a-z])gemini(?:[^a-z]|$)/.test(id)) return "gem";
  if (
    /(?:^|[^a-z])claude(?:[^a-z]|$)/.test(id)
    || /(?:^|[^a-z])opus(?:[^a-z]|$)/.test(id)
    || /(?:^|[^a-z])sonnet(?:[^a-z]|$)/.test(id)
    || /(?:^|[^a-z])haiku(?:[^a-z]|$)/.test(id)
    || /(?:^|[^a-z])gpt[-_]oss(?:[^a-z]|$)/.test(id)
  ) return "cla";
  return undefined;
}

function windowMatchesFamily(label: string, family: QuotaModelFamily): boolean {
  const token = label.trim().split(/[\s(/]+/)[0] ?? "";
  if (family === "gem") return /^gem(?:ini)?$/i.test(token);
  return /^cla(?:ude)?$/i.test(token);
}

/** Lower sorts earlier. Unknown sits between measured-healthy and measured-empty. */
const RANK_HEALTHY = 0;
const RANK_UNKNOWN = 1;
const RANK_EXHAUSTED = 2;

interface Ranked {
  id: string;
  bucket: number;
  /** Remaining percentage points, descending within the healthy bucket. */
  headroom: number;
  /** Preserves the caller's ring order for ties. */
  index: number;
}

/**
 * How old a PASSIVELY observed quota may be and still steer routing.
 *
 * A probed row is fresh by construction: it exists only because a probe wrote it, and
 * `fetchAccountQuota` re-probes once `ACCOUNT_QUOTA_TTL_MS` has passed. So no caller has
 * ever needed an explicit age check, and `getCachedProviderAccountQuota` does not apply
 * one.
 *
 * A passive row breaks that invariant — nothing re-probes it, so it can be hours or days
 * old. Routing on such a reading is worse than routing on none: the unranked ring at
 * least rotates, while a stale ranking sends every first attempt to an account that may
 * have been spent since. The bound is longer than the probe TTL (an hour-old reading of
 * a five-hour window is still informative) and far shorter than the six-hour disk
 * horizon, which exists to preserve a value for DISPLAY — where the age is shown to the
 * user and no automatic decision rides on it.
 */
const PASSIVE_HEADROOM_MAX_AGE_MS = 60 * 60_000;

/** Reset stamps arrive in seconds or milliseconds; routing compares milliseconds. */
function resetMs(raw: number | undefined): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  return raw < 1e11 ? raw * 1000 : raw;
}

interface RoutingWindow { percent: number; resetAt?: number }

/**
 * The windows that still describe the account right now, or null when nothing measured it.
 *
 * A window whose reset time has passed has rolled over: its percentage measured an allowance
 * that no longer exists, and counting it would park a refilled account until the next probe.
 */
function routingWindowsOf(
  provider: string, accountId: string, requestedModelId: string | null | undefined,
  account: ProviderAccount | undefined, now: number,
): { windows: RoutingWindow[]; updatedAt: number } | null {
  const evidence = provider === "kiro" && account ? kiroAccountEvidence(account) : null;
  const quota = provider === "kiro"
    ? evidence?.quotaPercent === undefined ? null : { monthlyPercent: evidence.quotaPercent, updatedAt: now }
    : getCachedProviderAccountQuota(provider, accountId);
  if (!quota) return null;
  // Null, not a low rank: this must reproduce "no evidence" so a stale roster degrades to
  // the unranked ring rather than to a differently wrong answer.
  if (hasPassiveAccountQuota(provider) && now - quota.updatedAt > PASSIVE_HEADROOM_MAX_AGE_MS) return null;
  const family = classifyModelFamilyForQuota(provider, requestedModelId);
  const custom = (quota.customWindows ?? []).filter(window => window.modelId === undefined
    && (!family || windowMatchesFamily(window.label, family)));
  const raw: { percent?: number; resetAt?: number }[] = family ? custom : [
    { percent: quota.fiveHourPercent, resetAt: "fiveHourResetAt" in quota ? quota.fiveHourResetAt : undefined },
    { percent: quota.weeklyPercent, resetAt: "weeklyResetAt" in quota ? quota.weeklyResetAt : undefined },
    { percent: quota.monthlyPercent, resetAt: "monthlyResetAt" in quota ? quota.monthlyResetAt : undefined },
    ...custom,
  ];
  const windows: RoutingWindow[] = [];
  for (const window of raw) {
    if (typeof window.percent !== "number") continue;
    const resetAt = resetMs(window.resetAt);
    if (resetAt !== undefined && resetAt <= now) continue;
    windows.push({ percent: window.percent, ...(resetAt === undefined ? {} : { resetAt }) });
  }
  return windows.length ? { windows, updatedAt: quota.updatedAt } : null;
}

/**
 * Remaining headroom across every window the provider reports.
 *
* The minimum wins: an account at 5% of its five-hour window is unusable right now even if
* its monthly allowance is barely touched.
*/
function headroomOf(provider: string, accountId: string, requestedModelId?: string | null, account?: ProviderAccount, now = Date.now()): number | null {
  const measured = routingWindowsOf(provider, accountId, requestedModelId, account, now);
  return measured ? 100 - Math.max(...measured.windows.map(window => window.percent)) : null;
}

/**
 * Remaining headroom percent for one account, or null when nothing has measured it.
 *
 * Exported for the generic fill-first threshold, which needs the measurement itself rather
 * than an ordering. Null stays null all the way out: a caller must decide what "unmeasured"
 * means for its own rule instead of being handed a fabricated 0 or 100.
 */
export function accountHeadroomPercent(
  provider: string,
  accountId: string,
  requestedModelId?: string | null,
  account?: ProviderAccount,
  now = Date.now(),
): number | null {
  return headroomOf(provider, accountId, requestedModelId, account, now);
}

/** Unknown usage is not exhaustion; Kiro's explicit overage verdict is authoritative. */
export function isAccountQuotaExhausted(
  provider: string,
  accountId: string,
  requestedModelId?: string | null,
  account?: ProviderAccount,
): boolean {
  if (provider === "kiro") return account ? kiroAccountEvidence(account).exhausted === true : false;
  const headroom = headroomOf(provider, accountId, requestedModelId, account);
  return headroom !== null && headroom <= 0;
}

/**
 * How long a spent reading with no reset time may keep an account out of rotation.
 *
 * Matches the last-good display horizon: past it nothing re-measured the account, and refusing
 * a request on a reading that old would trade a possible 429 for a certain one.
 */
const SPENT_WITHOUT_RESET_MAX_AGE_MS = 30 * 60_000;

/**
 * Hard exclusion for reactive rotation (#9304): may this sibling be skipped outright?
 *
 * Stricter than {@link isAccountQuotaExhausted}, which only orders candidates. A spent window
 * with a future reset is authoritative until that reset; one without a reset time counts only
 * while the reading is fresh, so an account is never skipped forever on evidence nobody renews.
 */
export function isAccountSpentForRotation(
  provider: string,
  accountId: string,
  requestedModelId?: string | null,
  account?: ProviderAccount,
  now = Date.now(),
): boolean {
  if (provider === "kiro") return account ? kiroAccountEvidence(account, now).exhausted === true : false;
  const measured = routingWindowsOf(provider, accountId, requestedModelId, account, now);
  const spent = measured?.windows.filter(window => window.percent >= 100) ?? [];
  if (spent.length === 0) return false;
  return spent.some(window => window.resetAt !== undefined)
    || now - measured!.updatedAt <= SPENT_WITHOUT_RESET_MAX_AGE_MS;
}

/**
 * Earliest future reset timestamp (in ms) for the relevant quota window, or null if unknown.
 * Prefers weekly reset when multiple windows exist so expiring allowance is consumed first.
 */
export function accountResetTimestamp(
  provider: string,
  accountId: string,
  requestedModelId?: string | null,
  now = Date.now(),
): number | null {
  const quota = getCachedProviderAccountQuota(provider, accountId);
  if (!quota) return null;
  const family = classifyModelFamilyForQuota(provider, requestedModelId);
  // Model-attributed rows are diagnostics; one must never become the account's reset time.
  const windows = (quota.customWindows ?? []).filter(w => w.modelId === undefined && (!family || windowMatchesFamily(w.label, family)));
  const weekly = windows.find(w => /week/i.test(w.label));
  let rawReset = weekly?.resetAt ?? quota.weeklyResetAt;
  if (rawReset === undefined && provider !== "google-antigravity" && provider !== "anthropic") {
    // Providers without a weekly cadence: prefer an explicitly 5h-labeled window before
    // falling back to first-window order.
    const fiveHour = windows.find(w => /5h|five/i.test(w.label)) ?? windows[0];
    rawReset = fiveHour?.resetAt ?? quota.fiveHourResetAt;
  } else if (rawReset === undefined) {
    rawReset = windows[0]?.resetAt ?? quota.fiveHourResetAt;
  }
  if (typeof rawReset !== "number" || !Number.isFinite(rawReset)) return null;
  const ms = rawReset < 1e11 ? rawReset * 1000 : rawReset;
  return ms > now ? ms : null;
}

/**
 * Rank candidates by soonest reset timestamp first among healthy accounts.
 * Accounts whose quota will reset earliest get priority so allowances do not expire unused.
 *
 * When a passive provider has incomplete quota evidence (some ring members with no
 * cached record), reset timestamps are unreliable: an unknown account converts to
 * Infinity and always loses to a known near-exhausted one. Fall back to headroom
 * order instead of inventing a reset ordering.
 */
export function rankAccountsByResetFirst(
  provider: string,
  ring: readonly string[],
  requestedModelId?: string | null,
  now = Date.now(),
  accounts?: ReadonlyMap<string, ProviderAccount>,
): string[] {
  if (ring.length < 2) return [...ring];
  const ranked = rankAccountsByHeadroom(provider, ring, requestedModelId, accounts);
  const healthy = ranked.filter(id => !isAccountQuotaExhausted(provider, id, requestedModelId, accounts?.get(id)));
  if (healthy.length < 2) return ranked;
  if (
    hasPassiveAccountQuota(provider)
    && !ring.every(id => headroomOf(provider, id, requestedModelId, accounts?.get(id)) !== null)
  ) return ranked;

  const withReset = healthy.map((id, index) => ({
    id,
    resetAt: accountResetTimestamp(provider, id, requestedModelId, now) ?? Number.POSITIVE_INFINITY,
    headroom: headroomOf(provider, id, requestedModelId, accounts?.get(id)) ?? 0,
    index,
  }));

  withReset.sort((a, b) => (a.resetAt - b.resetAt) || (b.headroom - a.headroom) || (a.index - b.index));
  const sortedHealthy = withReset.map(r => r.id);
  const exhausted = ranked.filter(id => isAccountQuotaExhausted(provider, id, requestedModelId, accounts?.get(id)));
  return [...sortedHealthy, ...exhausted];
}

/**
 * Order candidates best-first.
 *
 * Returns the input untouched when no candidate has quota evidence, which keeps every
 * provider without per-account quota on exactly the behaviour it has today.
 */
export function rankAccountsByHeadroom(
  provider: string,
  ring: readonly string[],
  requestedModelId?: string | null,
  accounts?: ReadonlyMap<string, ProviderAccount>,
): string[] {
  if (ring.length < 2) return [...ring];

  let sawEvidence = false;
  // Same rule as hasHeadroomEvidence: a passive provider's partial roster must not rank
  // at all. The failover path calls this directly (selectFailoverAccount), so the guard
  // cannot live only in the pre-dispatch predicate.
  if (hasPassiveAccountQuota(provider) && !ring.every(id => headroomOf(provider, id, requestedModelId) !== null)) {
    return [...ring];
  }
  const ranked: Ranked[] = ring.map((id, index) => {
    // A provider-declared exhaustion verdict outranks the percentage: an account may sit at
    // 100% and still be servable when overage is enabled, and the verdict knows that.
    const account = accounts?.get(id);
    const exhaustion = provider === "kiro" && account ? kiroAccountEvidence(account).exhausted : undefined;
    const headroom = headroomOf(provider, id, requestedModelId, account);
    if (exhaustion !== undefined || headroom !== null) sawEvidence = true;

    if (isAccountQuotaExhausted(provider, id, requestedModelId, account)
      || (provider === "kiro" && exhaustion === undefined && headroom !== null && headroom <= 0))
      return { id, bucket: RANK_EXHAUSTED, headroom: 0, index };
    if (headroom === null) return { id, bucket: RANK_UNKNOWN, headroom: 0, index };
    return { id, bucket: RANK_HEALTHY, headroom, index };
  });

  if (!sawEvidence) return [...ring];

  return ranked
    .sort((a, b) => (a.bucket - b.bucket) || (b.headroom - a.headroom) || (a.index - b.index))
    .map(entry => entry.id);
}

/**
 * Do we hold any measurement at all for these accounts?
 *
 * Ranking a single candidate is trivially the identity, which makes it useless as an
 * evidence test: a caller that has already filtered its list down to one account would be
 * told "ranked" when nothing was measured. Pre-dispatch selection asks this first so it
 * can decline to act on a roster it knows nothing about.
 */
export function hasHeadroomEvidence(
  provider: string,
  ids: readonly string[],
  requestedModelId?: string | null,
  accounts?: ReadonlyMap<string, ProviderAccount>,
): boolean {
  // A PASSIVE provider needs evidence for EVERY candidate, not any one of them.
  //
  // A probe fills the whole roster in one pass (fetchProviderAccountQuotas), so "any"
  // and "every" coincide there. An observation arrives one account at a time, so the
  // normal passive state is "one measured, N unknown" -- and RANK_UNKNOWN (1) sorts
  // AFTER RANK_HEALTHY (0), including behind a measured row sitting at 100% with zero
  // headroom. Accepting partial evidence would therefore redirect the first attempt
  // AWAY from an unmeasured account and TOWARD the one account known to be spent, which
  // is the exact inversion of what ranking is for.
  if (hasPassiveAccountQuota(provider)) {
    return ids.length > 0 && ids.every(id => headroomOf(provider, id, requestedModelId) !== null);
  }
  return ids.some(id =>
    headroomOf(provider, id, requestedModelId, accounts?.get(id)) !== null
    || (provider === "kiro" && accounts?.get(id) !== undefined
      && kiroAccountEvidence(accounts.get(id)!).exhausted !== undefined));
}
/**
 * How long to cool an account that just 429'd, when we know its allowance is spent.
 *
 * A monthly-exhausted account retried every minute is pure waste, but an upstream reset
 * date is not something to trust unbounded — the clamp keeps a bogus far-future value from
 * parking an account for weeks, and a near-instant one from being pointless.
 */
const MIN_EXHAUSTED_COOLDOWN_MS = 5 * 60_000;
const MAX_EXHAUSTED_COOLDOWN_MS = 24 * 60 * 60_000;

export function exhaustedCooldownMs(provider: string, accountId: string, now = Date.now(), account?: ProviderAccount): number | null {
  if (provider !== "kiro") return null;
  const evidence = account ? kiroAccountEvidence(account, now) : {};
  if (!evidence.exhausted) return null;
  const untilReset = evidence.resetAt === undefined ? MIN_EXHAUSTED_COOLDOWN_MS : evidence.resetAt - now;
  return Math.min(Math.max(untilReset, MIN_EXHAUSTED_COOLDOWN_MS), MAX_EXHAUSTED_COOLDOWN_MS);
}
