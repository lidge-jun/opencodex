/**
 * Kiro usage limits — the account-scoped quota read behind the Kiro pool.
 *
 * Kiro's generation traffic goes to `runtime.<region>.kiro.dev`, but the usage numbers
 * live behind a different subdomain and a different AWS JSON-RPC operation:
 * `AmazonCodeWhispererService.GetUsageLimits` on `management.<region>.kiro.dev`. The
 * operation is undocumented, so every field here is best-effort: a shape we do not
 * recognise resolves to `null` ("unknown"), never to a fabricated zero.
 *
 * This module also owns the small amount of state that quota percentages cannot express —
 * whether an account is actually out of allowance, and when its window rolls over — because
 * the pool needs those two answers to decide how long to cool a 429'd account.
 */
import { getValidAccessSnapshotForAccount } from "../oauth";
import { resolveKiroRequestProfile } from "../oauth/kiro";
import { credentialGeneration, getAccountSet } from "../oauth/store";
import type { ProviderAccount } from "../oauth/types";
import { hydrateKiroAccountState, kiroEvidenceIdentity, type KiroPersistedVerdict } from "./kiro-account-state-disk";
import { accountCacheKey, accountQuotaCache } from "./quota/account-cache";
import type { ProviderQuota, ProviderQuotaWindow } from "./quota-types";
import {
  ACCOUNT_QUOTA_TTL_MS,
  asRecord,
  normalizePercent,
  normalizeResetAt,
  QUOTA_JSON_READ_FAILURE,
  readQuotaJson,
  REQUEST_TIMEOUT_MS,
  toFiniteNumber,
} from "./quota-wire";

const AMZ_USAGE_TARGET = "AmazonCodeWhispererService.GetUsageLimits";

/**
 * Regions are interpolated into a hostname, and two of the three candidates below are read
 * out of credential files this process did not write. An allowlist keeps a crafted region
 * from redirecting the request somewhere else entirely.
 */
const REGION_PATTERN = /^[a-z0-9-]{1,32}$/;

/**
 * Which usage bucket represents the plan allowance, in preference order.
 *
 * Selecting by position instead would mean an upstream reordering silently reweights the
 * pool against an unrelated resource, so an unrecognised list resolves to unknown.
 */
const RESOURCE_PRIORITY = ["AGENTIC_REQUEST", "CREDIT"] as const;

export interface KiroUsageContext {
  /** Keys the usage-state row; always the stored account id, never the active account. */
  accountId: string;
  access: string;
  profileArn?: string;
  /** The ARN is the Builder ID service profile, not the account's; it must not pick the region. */
  builderIdFallback?: boolean;
  apiRegion?: string;
  ssoRegion?: string;
}

export interface KiroUsageSnapshot {
  quota: ProviderQuota;
  /** Allowance is spent AND overage is not enabled — not merely "percent hit 100". */
  exhausted: boolean;
  /** Epoch ms when the plan window rolls over, when upstream reports it. */
  nextResetAt?: number;
}

interface KiroUsageStateEntry {
  exhausted: boolean;
  nextResetAt?: number;
  observedAt: number;
  identity: string;
}

/**
 * Exhaustion state, keyed exactly like the per-account quota cache in `quota.ts`.
 *
 * It is written only inside that cache's commit guard and cleared through the same
 * logout/reconcile paths, so a removed account cannot leave a verdict behind for whatever
 * account replaces it.
 */
const usageState = new Map<string, KiroUsageStateEntry>();

function safeRegion(value: string | undefined): string | undefined {
  return value && REGION_PATTERN.test(value) ? value : undefined;
}

/**
 * The profile ARN wins because an enterprise profile can live in a different region from
 * the SSO session that minted the token.
 */
function usageRegion(ctx: KiroUsageContext): string {
  // The Builder ID service profile is Amazon's fixed us-east-1 ARN, not the account's own, so it
  // must not pin the region, as kiro-constants.ts requires for the runtime path.
  const arnRegion = ctx.builderIdFallback ? undefined : ctx.profileArn?.split(":")[3];
  return safeRegion(arnRegion)
    ?? safeRegion(ctx.apiRegion)
    ?? safeRegion(ctx.ssoRegion)
    ?? "us-east-1";
}

export function kiroUsageManagementUrl(region: string): string {
  return `https://management.${region}.kiro.dev/`;
}

export function kiroManagementHost(ctx: KiroUsageContext): string {
  return kiroUsageManagementUrl(usageRegion(ctx));
}

/** Credit balances are fractional; the integer fields round 695.17 down to 695. */
function preciseNumber(row: Record<string, unknown>, precise: string, whole: string): number | undefined {
  return toFiniteNumber(row[precise]) ?? toFiniteNumber(row[whole]);
}

function selectBreakdown(list: unknown): Record<string, unknown> | null {
  if (!Array.isArray(list)) return null;
  const rows = list.map(asRecord).filter((row): row is Record<string, unknown> => row !== null);
  for (const wanted of RESOURCE_PRIORITY) {
    const match = rows.find(row => String(row.resourceType ?? "").trim().toUpperCase() === wanted);
    if (match) return match;
  }
  return null;
}

/**
 * Bonus pools granted on top of the plan (#9307), e.g. `FIRST_UPGRADE_TRIAL` credits.
 *
 * Only an ACTIVE pool that has not expired counts: a redeemed-but-expired grant can no longer
 * be spent, and counting it would keep a spent account in rotation.
 */
function activeBonusCredits(list: unknown, now: number): { used: number; limit: number; expiresAt?: number } | null {
  if (!Array.isArray(list)) return null;
  let used = 0;
  let limit = 0;
  let expiresAt: number | undefined;
  for (const row of list.map(asRecord)) {
    if (!row || String(row.status ?? "").trim().toUpperCase() !== "ACTIVE") continue;
    const expiry = normalizeResetAt(row.expiresAt);
    if (expiry !== undefined && expiry <= now) continue;
    const rowUsed = preciseNumber(row, "currentUsageWithPrecision", "currentUsage");
    const rowLimit = preciseNumber(row, "usageLimitWithPrecision", "usageLimit");
    if (rowUsed === undefined || rowUsed < 0 || rowLimit === undefined || rowLimit <= 0) continue;
    used += Math.min(rowUsed, rowLimit);
    limit += rowLimit;
    if (expiry !== undefined) expiresAt = Math.min(expiresAt ?? expiry, expiry);
  }
  return limit > 0 ? { used, limit, ...(expiresAt !== undefined ? { expiresAt } : {}) } : null;
}

function parseKiroUsage(body: unknown): KiroUsageSnapshot | null {
  const payload = asRecord(body);
  if (!payload) return null;
  const breakdown = selectBreakdown(payload.usageBreakdownList);
  if (!breakdown) return null;

  const used = preciseNumber(breakdown, "currentUsageWithPrecision", "currentUsage");
  const limit = preciseNumber(breakdown, "usageLimitWithPrecision", "usageLimit");
  if (used === undefined || !Number.isFinite(used) || used < 0
    || limit === undefined || !Number.isFinite(limit) || limit <= 0) return null;

  const now = Date.now();
  const bonus = activeBonusCredits(breakdown.bonuses, now);
  const customWindows: ProviderQuotaWindow[] = [];

  // A trial allowance is a separate pool the account can draw on while it is active.
  const trial = asRecord(breakdown.freeTrialInfo);
  let activeTrial: { used: number; limit: number } | null = null;
  if (trial) {
    const trialUsed = preciseNumber(trial, "currentUsageWithPrecision", "currentUsage");
    const trialLimit = preciseNumber(trial, "usageLimitWithPrecision", "usageLimit");
    if (trialUsed !== undefined && trialUsed >= 0 && trialLimit !== undefined && trialLimit > 0) {
      const trialPercent = normalizePercent((trialUsed / trialLimit) * 100);
      // Like the bonus window below: a spent trial at 100% would park a plan that still has credits.
      if (trialPercent !== undefined && trialPercent < 100) customWindows.push({ label: "Free trial", percent: trialPercent });
      const status = String(trial.freeTrialStatus ?? "ACTIVE").trim().toUpperCase();
      const expiry = normalizeResetAt(trial.freeTrialExpiry);
      if (status === "ACTIVE" && (expiry === undefined || expiry > now))
        activeTrial = { used: Math.min(trialUsed, trialLimit), limit: trialLimit };
    }
  }

  // Routing reads one percentage, so it must describe everything the account can still spend:
  // a spent plan with bonus or trial credits left is not 100% used.
  const extras = [bonus, activeTrial].filter((pool): pool is { used: number; limit: number } => pool !== null);
  const spendable = limit + extras.reduce((sum, pool) => sum + pool.limit, 0);
  const spent = Math.min(used, limit) + extras.reduce((sum, pool) => sum + pool.used, 0);
  const pooled = extras.length ? (spent / spendable) * 100 : (used / limit) * 100;
  const percent = normalizePercent(extras.length && spent < spendable ? Math.min(pooled, 99.99) : pooled);
  if (percent === undefined) return null;

  const nextResetAt = normalizeResetAt(payload.nextDateReset);
  // Shown only while it can still be spent. A bonus is additive to the plan, but every custom
  // window is an independent limit to quota routing, so a spent bonus at 100% would park an
  // account whose plan still has credits.
  if (bonus && bonus.used < bonus.limit) {
    const bonusPercent = normalizePercent(Math.min((bonus.used / bonus.limit) * 100, 99.99));
    if (bonusPercent !== undefined) customWindows.push({ label: "Bonus credits", percent: bonusPercent,
      ...(bonus.expiresAt !== undefined ? { resetAt: bonus.expiresAt } : {}) });
  }

  const quota: ProviderQuota = {
    monthlyPercent: percent,
    kiroCreditPools: {
      total: { used: extras.length ? spent : used, limit: spendable },
      ...(bonus ? { bonus: { used: bonus.used, limit: bonus.limit } } : {}),
      ...(activeTrial ? { trial: { used: activeTrial.used, limit: activeTrial.limit } } : {}),
    },
    kiroCreditsUsed: used,
    kiroCreditsLimit: limit,
    ...(nextResetAt !== undefined ? { monthlyResetAt: nextResetAt } : {}),
    ...(customWindows.length > 0 ? { customWindows } : {}),
    updatedAt: now,
  };

  // Enterprise accounts with overage enabled keep serving past the included limit, so
  // "used >= limit" is not by itself a reason to stop routing to the account.
  const overageStatus = String(asRecord(payload.overageConfiguration)?.overageStatus ?? "")
    .trim().toUpperCase();

  return {
    quota,
    // Spent means every pool the account may draw from is spent: plan, active bonuses and an
    // active free trial. Overage keeps the account serving past all of them.
    exhausted: used >= limit && extras.every(pool => pool.used >= pool.limit) && overageStatus === "DISABLED",
    ...(nextResetAt !== undefined ? { nextResetAt } : {}),
  };
}

/**
 * Read one account's usage. Resolves `null` for any transport, status, or schema failure —
 * the caller renders that as "unavailable" and keeps whatever it knew before.
 *
 * `userInfo` in the response carries an email and a user id. Both are read past and
 * discarded here: nothing identifying an operator's person reaches the cache, the API, or
 * a log line.
 */
export async function fetchKiroUsageSnapshot(ctx: KiroUsageContext): Promise<KiroUsageSnapshot | null> {
  if (!ctx.profileArn) return null;
  const region = usageRegion(ctx);
  const url = new URL(kiroUsageManagementUrl(region));
  url.searchParams.set("origin", "AI_EDITOR");
  url.searchParams.set("isEmailRequired", "true");
  url.searchParams.set("profileArn", ctx.profileArn);

  // The modeled arguments appear in BOTH the query string and the body. That duplication is
  // the observed Kiro CLI contract, not an oversight; we have no way to test which side the
  // service actually reads, so we reproduce both.
  const body: Record<string, unknown> = { origin: "AI_EDITOR", isEmailRequired: true };
  body.profileArn = ctx.profileArn;

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ctx.access}`,
        "content-type": "application/x-amz-json-1.0",
        accept: "application/json",
        "x-amz-target": AMZ_USAGE_TARGET,
        "x-amzn-codewhisperer-optout": "true",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const json = await readQuotaJson(response);
    if (json === QUOTA_JSON_READ_FAILURE) return null;
    return parseKiroUsage(json);
  } catch {
    return null;
  }
}

/**
 * Assemble the probe context from ONE account-scoped snapshot.
 *
 * Reading the bearer and the routing metadata from a single snapshot is what keeps account
 * A's token from being sent with account B's profile ARN — the same pairing class of defect
 * #2841 fixed for Copilot origins.
 */
export async function kiroUsageContextForAccount(accountId: string): Promise<KiroUsageContext> {
  const snapshot = await getValidAccessSnapshotForAccount("kiro", accountId);
  // Builder ID accounts never get an account-scoped ARN, and GetUsageLimits rejects a missing one
  // with 400 "Invalid profileArn". Ask the same resolver the runtime path uses, so the usage probe
  // sends exactly the ARN a generation request would. An account object is always passed, so the
  // accountless env/local-import fallbacks never apply to a pooled account.
  const profile = resolveKiroRequestProfile({
    profileArn: snapshot.kiro?.profileArn,
    authType: snapshot.kiro?.authType,
  });
  return {
    accountId,
    access: snapshot.accessToken,
    ...(profile.profileArn ? { profileArn: profile.profileArn } : {}),
    ...(profile.builderIdFallback ? { builderIdFallback: true } : {}),
    ...(snapshot.kiro?.apiRegion ? { apiRegion: snapshot.kiro.apiRegion } : {}),
    ...(snapshot.kiro?.ssoRegion ? { ssoRegion: snapshot.kiro.ssoRegion } : {}),
  };
}

/** Record exhaustion for a probed account. Called from the quota cache's commit guard. */
export function commitKiroAccountUsageState(key: string, snapshot: KiroUsageSnapshot | null, identity?: string): void {
  if (!snapshot) {
    usageState.delete(key);
    return;
  }
  if (!identity) return;
  usageState.set(key, {
    exhausted: snapshot.exhausted,
    ...(snapshot.nextResetAt !== undefined ? { nextResetAt: snapshot.nextResetAt } : {}),
    observedAt: Date.now(), identity,
  });
}

export function* kiroPersistableVerdicts(now = Date.now()): IterableIterator<[string, KiroPersistedVerdict]> {
  const live = new Map(getAccountSet("kiro")?.accounts.map(account =>
    [accountCacheKey("kiro", account.id), kiroEvidenceIdentity(account)]) ?? []);
  for (const [key, entry] of usageState) {
    if (live.get(key) !== entry.identity || entry.observedAt > now
      || now - entry.observedAt >= ACCOUNT_QUOTA_TTL_MS
      || (entry.nextResetAt !== undefined && entry.nextResetAt <= now)) continue;
    yield [key, { exhausted: entry.exhausted, observedAt: entry.observedAt, identity: entry.identity,
      ...(entry.nextResetAt !== undefined ? { resetAt: entry.nextResetAt } : {}) }];
  }
}

export function hydrateKiroUsageVerdict(key: string, verdict: KiroPersistedVerdict, account: ProviderAccount): void {
  if (usageState.has(key) || verdict.identity !== kiroEvidenceIdentity(account)) return;
  usageState.set(key, { exhausted: verdict.exhausted, observedAt: verdict.observedAt,
    identity: verdict.identity, ...(verdict.resetAt !== undefined ? { nextResetAt: verdict.resetAt } : {}) });
}

/**
 * Is this account known to be out of allowance right now?
 *
 * Returns `null` (unknown) rather than a stale `true`: an expired reading, or one whose
 * reset time has already passed, must degrade to "try it again", never to "keep it parked".
 */
export function getKiroAccountExhaustion(
  key: string,
  account: ProviderAccount,
  now = Date.now(),
): { exhausted: boolean; nextResetAt?: number } | null {
  const entry = usageState.get(key);
  if (!entry || entry.identity !== kiroEvidenceIdentity(account)) return null;
  if (entry.observedAt > now || now - entry.observedAt >= ACCOUNT_QUOTA_TTL_MS) return null;
  if (entry.nextResetAt !== undefined && entry.nextResetAt <= now) return null;
  return {
    exhausted: entry.exhausted,
    ...(entry.nextResetAt !== undefined ? { nextResetAt: entry.nextResetAt } : {}),
  };
}

/** The only Kiro routing evidence read; each half expires on its own clock. */
export function kiroAccountEvidence(account: ProviderAccount, now = Date.now(), opts: { hydrate?: boolean } = {}):
  { quotaPercent?: number; creditsUsed?: number; creditsLimit?: number; exhausted?: boolean; resetAt?: number } {
  // Routing hydrates saved evidence on first use; the metrics scrape passes hydrate:false so a
  // scrape never touches the disk snapshot and simply reports nothing until routing has loaded it.
  if (opts.hydrate !== false) hydrateKiroAccountState();
  const key = accountCacheKey("kiro", account.id);
  const row = accountQuotaCache.get(key);
  const quota = row?.identity === kiroEvidenceIdentity(account) && row.quota
    && typeof row.quota.monthlyPercent === "number" && Number.isFinite(row.quota.monthlyPercent)
    && row.quota.monthlyPercent >= 0 && row.quota.monthlyPercent <= 100
    && row.quota.updatedAt <= now && now - row.quota.updatedAt < ACCOUNT_QUOTA_TTL_MS
    && (row.quota.monthlyResetAt === undefined || (row.quota.monthlyResetAt > now
      && Number.isFinite(new Date(row.quota.monthlyResetAt).getTime()))) ? row.quota : null;
  const verdict = getKiroAccountExhaustion(key, account, now);
  return {
    ...(quota?.monthlyPercent !== undefined ? { quotaPercent: quota.monthlyPercent } : {}),
    ...(typeof quota?.kiroCreditsUsed === "number" && Number.isFinite(quota.kiroCreditsUsed)
      && quota.kiroCreditsUsed >= 0 ? { creditsUsed: quota.kiroCreditsUsed } : {}),
    ...(typeof quota?.kiroCreditsLimit === "number" && Number.isFinite(quota.kiroCreditsLimit)
      && quota.kiroCreditsLimit > 0 ? { creditsLimit: quota.kiroCreditsLimit } : {}),
    ...(verdict ? { exhausted: verdict.exhausted } : {}),
    ...(verdict?.nextResetAt !== undefined ? { resetAt: verdict.nextResetAt }
      : quota?.monthlyResetAt !== undefined ? { resetAt: quota.monthlyResetAt } : {}),
  };
}

/** A confirmed refusal supersedes only older evidence from the same login. */
export function noteKiroMonthlyRefusal(accountId: string, generation: string, observedAt = Date.now()): number {
  hydrateKiroAccountState();
  const live = getAccountSet("kiro")?.accounts.find(row => row.id === accountId);
  if (!live || credentialGeneration(live.credential) !== generation) return 0;
  const key = accountCacheKey("kiro", accountId);
  const identity = kiroEvidenceIdentity(live);
  const old = usageState.get(key);
  if (old?.identity === identity && old.observedAt >= observedAt)
    return Math.max(0, (old.nextResetAt ?? observedAt) - observedAt);
  const resetAt = kiroAccountEvidence(live, observedAt).resetAt;
  const until = Math.min(resetAt ?? observedAt + ACCOUNT_QUOTA_TTL_MS, observedAt + ACCOUNT_QUOTA_TTL_MS);
  usageState.set(key, { identity, exhausted: true, observedAt,
    ...(resetAt !== undefined ? { nextResetAt: resetAt } : {}) });
  return Math.max(0, until - observedAt);
}

/** Completion clears an older verdict only for the credential that actually served. */
export function noteKiroServedSuccess(accountId: string, generation: string, observedAt = Date.now()): boolean {
  hydrateKiroAccountState();
  const live = getAccountSet("kiro")?.accounts.find(row => row.id === accountId);
  if (!live || credentialGeneration(live.credential) !== generation) return false;
  const key = accountCacheKey("kiro", accountId);
  const old = usageState.get(key);
  if (!old || old.identity !== kiroEvidenceIdentity(live) || old.observedAt >= observedAt || !old.exhausted)
    return false;
  usageState.set(key, { ...old, exhausted: false, observedAt });
  return true;
}

/** Drop rows for one provider prefix, or all of them. Mirrors clearAccountQuotaCache. */
export function clearKiroAccountUsageState(prefix?: string): void {
  if (!prefix) {
    usageState.clear();
    return;
  }
  for (const key of [...usageState.keys()]) {
    if (key.startsWith(prefix)) usageState.delete(key);
  }
}

/** Drop rows whose account no longer exists. Mirrors reconcileProviderAccountQuotaRows. */
export function reconcileKiroAccountUsageState(liveKeys: ReadonlySet<string>): number {
  let removed = 0;
  for (const key of [...usageState.keys()]) {
    if (liveKeys.has(key)) continue;
    usageState.delete(key);
    removed += 1;
  }
  return removed;
}
