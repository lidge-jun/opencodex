/**
 * Server-side Meta Muse 429 rate-limit observation.
 *
 * Replaces browser-side `/api/logs` scraping (`gui/src/muse-limit-observation.ts`) by reading the
 * in-memory request log directly on the proxy for the active, enabled Meta Muse OAuth account.
 * A native Muse report always takes precedence over this fallback observation.
 */
import type { OcxConfig } from "../../types";
import type { ProviderQuotaReport } from "../quota/report-cache";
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
  observedAt: number;
  resetAt: number;
  report: ProviderQuotaReport;
}

/**
 * Derive a rate-limit observation from retained request-log rows for the active Meta Muse
 * OAuth account. Selects by latest request start time (`timestamp`), never finalization order,
 * so a newer successful request supersedes an older 429 even if they finished out of order.
 */
export function deriveServerMuseLimitObservation(
  config: OcxConfig,
  logs: readonly (RequestLogEntry | MuseObservationLogRow)[],
  now = Date.now(),
  accountSet = getAccountSet(MUSE_PROVIDER_ID),
): MuseLimitObservation | null {
  const provider = config.providers[MUSE_PROVIDER_ID];
  if (
    !provider
    || provider.disabled === true
    || provider.authMode !== "oauth"
    || provider.baseUrl !== MUSE_CANONICAL_BASE_URL
  ) {
    return null;
  }
  if (!accountSet || typeof accountSet.activeAccountId !== "string" || !accountSet.activeAccountId) {
    return null;
  }
  const active = accountSet.accounts.find(row => row.id === accountSet.activeAccountId);
  if (!active || active.paused === true || active.needsReauth === true) {
    return null;
  }

  const activeLabel = oauthAccountLogLabel(accountSet.activeAccountId, MUSE_PROVIDER_ID);
  let latest: (RequestLogEntry | MuseObservationLogRow) | undefined;
  let latestTimestamp = -Infinity;

  for (const row of logs) {
    if (!row || row.provider !== MUSE_PROVIDER_ID || row.accountLogLabel !== activeLabel) continue;
    if (typeof row.timestamp !== "number" || !Number.isFinite(row.timestamp)) continue;
    if (row.timestamp >= latestTimestamp) {
      latest = row;
      latestTimestamp = row.timestamp;
    }
  }

  if (!latest) return null;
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

  return { observedAt: latest.timestamp, resetAt, report };
}
