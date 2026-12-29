/** Server-side Meta Muse (MSP 1.4) 429 rate-limit observation. */
import type { OcxConfig } from "../../types";
import type { ProviderQuotaReport } from "../quota/report-cache";
import { getCachedProviderAccountQuota, hydrateAccountQuotaCache } from "../quota/account-cache";
import { museCooldownClearedAt } from "../../oauth/generic-account-health-store";
import { getAccountSet } from "../../oauth/store";
import { oauthAccountLogLabel } from "../../codex/account-label";
import type { RequestLogEntry } from "../../server/request-log";

export const MUSE_PROVIDER_ID = "meta-muse";
export const MUSE_OBSERVATION_SOURCE = "meta-muse:rate-limit-observation";
const MUSE_CANONICAL_BASE_URL = "https://api.meta.ai/v1";
const MAX_MUSE_RESET_DELAY_MS = 8 * 24 * 60 * 60_000;

export interface MuseObservationLogRow {
  provider?: string;
  accountLogLabel?: string;
  status?: number;
  errorCode?: string;
  timestamp?: number;
  rateLimitResetAt?: number;
}

export interface MuseLimitObservation {
  accountId?: string;
  observedAt: number;
  resetAt: number;
  report: ProviderQuotaReport;
}

function isCanonicalMuseOAuthConfig(config: Partial<OcxConfig> | undefined): boolean {
  const provider = config?.providers?.[MUSE_PROVIDER_ID];
  return Boolean(
    provider
    && provider.disabled !== true
    && provider.authMode === "oauth"
    && provider.baseUrl === MUSE_CANONICAL_BASE_URL,
  );
}

function buildMuseLimitObservation(
  accountId: string,
  latest: RequestLogEntry | MuseObservationLogRow,
  now: number,
): MuseLimitObservation | null {
  if (
    latest.status !== 429
    || latest.errorCode !== "rate_limit_exceeded"
    || typeof latest.timestamp !== "number"
    || !Number.isFinite(latest.timestamp)
    || latest.timestamp > now
  ) {
    return null;
  }

  const resetAt = latest.rateLimitResetAt;
  if (
    typeof resetAt !== "number"
    || !Number.isFinite(resetAt)
    || resetAt <= now
    || resetAt <= latest.timestamp
    || resetAt - latest.timestamp > MAX_MUSE_RESET_DELAY_MS
  ) {
    return null;
  }

  const report: ProviderQuotaReport = {
    provider: MUSE_PROVIDER_ID,
    label: "Muse Code",
    source: MUSE_OBSERVATION_SOURCE,
    observed: true,
    updatedAt: latest.timestamp,
    quota: {
      customWindows: [{ label: "Muse Code", percent: 100, resetAt }],
      updatedAt: latest.timestamp,
    },
  };

  return { accountId, observedAt: latest.timestamp, resetAt, report };
}

/** Derive live 429 observations for eligible Muse accounts. */
export function deriveServerMuseLimitObservationsByAccount(
  config: Partial<OcxConfig> | undefined,
  logs: readonly (RequestLogEntry | MuseObservationLogRow)[],
  now = Date.now(),
  accountSet = getAccountSet(MUSE_PROVIDER_ID),
  options: { includeUnavailable?: boolean } = {},
): Map<string, MuseLimitObservation> {
  if (!isCanonicalMuseOAuthConfig(config)) return new Map();
  return retainedMuseLimitsByAccount(logs, now, accountSet, options);
}

/** Also used when an operator clears a hold, independently of the current provider row. */
export function retainedMuseLimitsByAccount(
  logs: readonly (RequestLogEntry | MuseObservationLogRow)[],
  now: number,
  accountSet = getAccountSet(MUSE_PROVIDER_ID),
  options: { includeUnavailable?: boolean } = {},
): Map<string, MuseLimitObservation> {
  const result = new Map<string, MuseLimitObservation>();
  if (!accountSet || accountSet.accounts.length === 0) return result;

  const byLabel = new Map<string, (typeof accountSet.accounts)[number] | null>();
  for (const account of accountSet.accounts) {
    if (!account || typeof account.id !== "string" || !account.id) continue;
    const label = oauthAccountLogLabel(account.id, MUSE_PROVIDER_ID);
    // A log label that names multiple accounts is not attribution evidence.
    const excluded = !options.includeUnavailable && (account.paused || account.needsReauth);
    byLabel.set(label, excluded || byLabel.has(label) ? null : account);
  }
  if (byLabel.size === 0) return result;

  const latestByLabel = new Map<string, { row: RequestLogEntry | MuseObservationLogRow; ts: number }>();
  for (const row of logs) {
    if (!row || row.provider !== MUSE_PROVIDER_ID || typeof row.accountLogLabel !== "string") continue;
    const account = byLabel.get(row.accountLogLabel);
    if (!account) continue;
    if (typeof row.timestamp !== "number" || !Number.isFinite(row.timestamp)) continue;
    if (row.timestamp < (account.addedAt ?? 0) || row.timestamp <= (museCooldownClearedAt(account.id) ?? -Infinity)) continue;
    const prev = latestByLabel.get(row.accountLogLabel);
    if (!prev || row.timestamp >= prev.ts) {
      latestByLabel.set(row.accountLogLabel, { row, ts: row.timestamp });
    }
  }

  for (const [label, { row }] of latestByLabel) {
    const account = byLabel.get(label);
    if (!account) continue;
    const obs = buildMuseLimitObservation(account.id, row, now);
    if (!obs) continue;
    // Usage may arrive on a still-open stream before it appears in the request log.
    hydrateAccountQuotaCache();
    const reading = getCachedProviderAccountQuota(MUSE_PROVIDER_ID, account.id);
    if (reading && reading.updatedAt >= obs.observedAt) continue;
    result.set(account.id, obs);
  }

  return result;
}

/** Derive a rate-limit observation from retained request-log rows for the active Meta Muse OAuth account. */
export function deriveServerMuseLimitObservation(
  config: OcxConfig,
  logs: readonly (RequestLogEntry | MuseObservationLogRow)[],
  now = Date.now(),
  accountSet = getAccountSet(MUSE_PROVIDER_ID),
): MuseLimitObservation | null {
  if (!isCanonicalMuseOAuthConfig(config)) return null;
  if (!accountSet || typeof accountSet.activeAccountId !== "string" || !accountSet.activeAccountId) {
    return null;
  }
  const active = accountSet.accounts.find(row => row.id === accountSet.activeAccountId);
  if (!active || active.paused === true || active.needsReauth === true) {
    return null;
  }
  const byAccount = deriveServerMuseLimitObservationsByAccount(config, logs, now, accountSet);
  return byAccount.get(active.id) ?? null;
}
