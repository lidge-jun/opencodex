import {
  formatCreditDate as formatCreditDateIntl,
  formatCreditDateTime as formatCreditDateTimeIntl,
} from "../intl-formatters";

export function formatCreditDate(iso: string, locale?: string): string {
  return formatCreditDateIntl(iso, locale);
}

export function formatCreditDateTime(iso: string, locale?: string): string {
  return formatCreditDateTimeIntl(iso, locale);
}

export function daysUntil(iso: string): number {
  return Math.max(0, Math.ceil((new Date(iso).getTime() - Date.now()) / 86_400_000));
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

/**
 * The credits that can be chosen: an id, an available (or unreported) status and no past
 * expiry, ordered by expiry with undated and unparseable ones last. Ties keep server order.
 */
export function usableResetCredits(credits: readonly CodexResetCredit[], now = Date.now()): CodexResetCredit[] {
  return credits
    .map((credit, index) => ({ credit, index, expires: expiryTime(credit) }))
    .filter(({ credit, expires }) => typeof credit.id === "string" && credit.id !== ""
      && (credit.status === undefined || credit.status === "available")
      && (expires === null || expires > now))
    .sort((a, b) => (a.expires ?? Infinity) - (b.expires ?? Infinity) || a.index - b.index)
    .map(({ credit }) => credit);
}
