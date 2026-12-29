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

/** How old a PASSIVELY observed quota may be and still steer routing. */
const PASSIVE_HEADROOM_MAX_AGE_MS = 60 * 60_000;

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

function headroomOf(provider: string, accountId: string, requestedModelId?: string | null, account?: ProviderAccount): number | null {
  const measured = routingWindowsOf(provider, accountId, requestedModelId, account, Date.now());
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
): number | null {
  return headroomOf(provider, accountId, requestedModelId, account);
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

// Rank candidates by soonest reset timestamp first among healthy accounts. Accounts whose quota will
// reset earliest get priority so allowances do not expire unused.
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

export function hasHeadroomEvidence(
  provider: string,
  ids: readonly string[],
  requestedModelId?: string | null,
  accounts?: ReadonlyMap<string, ProviderAccount>,
): boolean {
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
