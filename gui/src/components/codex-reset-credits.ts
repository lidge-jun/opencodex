import { formatRemainingTime } from "../intl-formatters";

const URGENT_WITHIN_MS = 7 * 86_400_000;

export function creditExpiry(iso: string, locale?: string, now = Date.now()): { remaining: string | null; urgent: boolean } | null {
  const expires = Date.parse(iso);
  if (Number.isNaN(expires)) return null;
  return { remaining: formatRemainingTime(expires, locale, now), urgent: expires - now <= URGENT_WITHIN_MS };
}

/** One row of GET /api/codex-auth/reset-credits. `id` is opaque and present only on newer proxies. */
export type CodexResetCredit = {
  id?: string;
  title?: string;
  status?: string;
  reset_type?: string;
  granted_at: string;
  expires_at: string | null;
};

/** The expiry as a time, or null when the credit has none or it does not parse. */
export function expiryTime(credit: CodexResetCredit): number | null {
  const time = credit.expires_at === null ? Number.NaN : Date.parse(credit.expires_at);
  return Number.isNaN(time) ? null : time;
}

export function usableResetCredits(credits: readonly CodexResetCredit[], now = Date.now()): CodexResetCredit[] {
  return credits
    .map((credit, index) => ({ credit, index, expires: expiryTime(credit) }))
    .filter(({ credit, expires }) => typeof credit.id === "string" && credit.id !== ""
      && (credit.status === undefined || credit.status === "available")
      && (expires === null || expires > now))
    .sort((a, b) => (a.expires ?? Infinity) - (b.expires ?? Infinity) || a.index - b.index)
    .map(({ credit }) => credit);
}
