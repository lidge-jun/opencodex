/**
 * What one Antigravity CLI account card shows, derived from the management response.
 * Pure: the caller passes the clock, so the same response always gives the same card.
 */
import type { AccountPoolStrategy } from "../../../../src/providers/account-pool/selector";
import type { QuotaWindowKind, UnifiedAccountQuota } from "../../../../src/providers/quota-unified/types";
import type { TKey } from "../../i18n/shared";

export type AgyAccount = {
  name: string;
  quota: UnifiedAccountQuota;
  /** The server is still reading a newer quota. */
  checking?: boolean;
  cooldownUntil?: number;
};
export type AgyAccountList = {
  names: string[];
  selected: string;
  canOpenTerminal: boolean;
  /** The provider row whose settings apply. */
  provider: string;
  strategy: AccountPoolStrategy;
  /** Accounts the next turn starts on. Absent when each conversation chooses. */
  current?: string[];
  accounts: AgyAccount[];
};

export type AgyHealth = "active" | "needs_login" | "not_eligible" | "cooldown" | "exhausted" | "checking" | "stale" | "unread";

export const AGY_HEALTH_LABELS: Record<AgyHealth, { label: TKey; tone: "green" | "amber" | "muted" }> = {
  active: { label: "prov.accountActive", tone: "green" },
  needs_login: { label: "agyAccounts.statusNeedsLogin", tone: "amber" },
  not_eligible: { label: "agyAccounts.statusNotEligible", tone: "amber" },
  cooldown: { label: "agyAccounts.statusCooldown", tone: "amber" },
  exhausted: { label: "acctTable.flag.quotaExhausted", tone: "amber" },
  checking: { label: "agyAccounts.statusChecking", tone: "muted" },
  stale: { label: "agyAccounts.statusStale", tone: "muted" },
  unread: { label: "acctTable.flag.stale", tone: "muted" },
};

/** A signed-out or refused account cannot serve at all, so those states win over a cooldown. */
export function agyAccountHealth({ quota, checking, cooldownUntil }: AgyAccount, now: number): AgyHealth {
  if (quota.status === "needs_login" || quota.status === "not_eligible") return quota.status;
  if (cooldownUntil !== undefined && cooldownUntil > now) return "cooldown";
  if (quota.groups.length > 0) {
    // Between two reads the last good one still stands. After a failed read it does not.
    const renewing = checking === true && quota.checkedAt === quota.updatedAt;
    if (quota.status !== "ok" || (quota.stale && !renewing)) return "stale";
    return quota.groups.every(group => group.buckets.some(bucket =>
      bucket.remainingFraction <= 0 && !(bucket.resetAt !== undefined && bucket.resetAt <= now))) ? "exhausted" : "active";
  }
  return quota.detail === "checking" ? "checking" : "unread";
}

/** The one line that explains a state the pill cannot. The caller fills in the cooldown time. */
export function agyAccountNote({ name, quota }: AgyAccount, health: AgyHealth): TKey | null {
  if (health === "needs_login") return name === "default" ? "agyAccounts.noteDefaultNeedsLogin" : "agyAccounts.noteNeedsLogin";
  if (health === "not_eligible") return "agyAccounts.noteNotEligible";
  if (health === "cooldown") return "agyAccounts.noteCooldown";
  if (health !== "stale" && health !== "unread") return null;
  if (quota.detail === "cli_missing") return "agyAccounts.noteCliMissing";
  if (quota.detail === "cli_outdated") return "agyAccounts.noteCliOutdated";
  if (quota.detail === "polling_off") return "agyAccounts.notePollingOff";
  return quota.status === "ok" ? null : "agyAccounts.noteFailed";
}

/** The windows the CLI reports. Any other window keeps its own name. */
export const QUOTA_WINDOW_LABELS: Partial<Record<QuotaWindowKind, TKey>> = {
  "5h": "quota.fiveHourLimit",
  weekly: "quota.weeklyLimit",
};

/** Whole percent left. A sliver of quota shows as 1% and a nearly full window as 99%, never 0 or 100. */
export function remainingPercent(fraction: number): number {
  const percent = Math.max(0, Math.min(1, fraction)) * 100;
  if (percent <= 0 || percent >= 100) return percent;
  return Math.max(1, Math.min(99, Math.round(percent)));
}

/** An account that cannot serve is not offered, and choosing changes nothing while every conversation picks its own. */
export function canUseAccount(list: AgyAccountList, { name, quota }: AgyAccount): boolean {
  if (!list.current || quota.status === "needs_login" || quota.status === "not_eligible") return false;
  return name !== list.selected || list.current.some(account => account !== name);
}
