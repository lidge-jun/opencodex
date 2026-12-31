import type { OAuthAccountSummary } from "../oauth/login-status";
import { accountPauseDetailsSchema } from "../config/schema/account-auto-pause";
import { isAnthropicOAuthInstance } from "../providers/anthropic-instance";
import { parseQuotaFailureCode, parseQuotaUnknownReason } from "../providers/quota-types";
import type { AccountRow } from "./account-api";
import { projectAccountHealth, projectCircuitState } from "./account-next-actions";

interface OAuthAccountDto extends Pick<OAuthAccountSummary, "id" | "alias" | "email" | "needsReauth" | "needsReauthReason" | "needsReauthCause"> {
  circuitState?: unknown;
  active?: boolean;
  healthLabel?: unknown;
  /** Present only for providers that support operator pause (generic OAuth pools). */
  paused?: boolean;
  pauseDetails?: import("../types/account-auto-pause").AccountPauseDetails;
  autoSwitchThresholdOverride?: number | null;
  autoSelectable?: boolean;
  skipReason?: unknown;
  /** Always sent by the management route; explicitly `null` when the tier is unknown. */
  plan?: string | null;
  quota?: AccountRow["quota"];
  quotaUnavailable?: boolean;
  quotaFailure?: unknown;
  quotaUnknownReason?: unknown;
}

function isKiroSkipReason(value: unknown): value is NonNullable<AccountRow["skipReason"]> {
  return value === "paused" || value === "needs_reauth" || value === "suspended"
    || value === "cooldown" || value === "quota_exhausted";
}

export function projectOAuthRows(name: string, accounts: OAuthAccountDto[], activeId: string | null): AccountRow[] {
  return accounts.map((a, i) => ({
    provider: name,
    type: "oauth" as const,
    id: a.id,
    label: a.alias ?? a.email ?? `Account ${i + 1}`,
    email: a.email,
    active: a.active ?? a.id === activeId,
    needsReauth: a.needsReauth,
    ...projectCircuitState(a.circuitState),
    ...projectAccountHealth(a, name, a.id),
    // Unknown display details are dropped defensively; paused remains authoritative.
    ...(a.paused === true ? { paused: true, pauseDetails: accountPauseDetailsSchema.safeParse(a.pauseDetails).data } : {}),
    ...(isAnthropicOAuthInstance(name) && Object.hasOwn(a, "autoSwitchThresholdOverride") ? { autoSwitchThresholdOverride: a.autoSwitchThresholdOverride } : {}),
    ...(a.needsReauthReason === "verify_account" ? { needsReauthReason: a.needsReauthReason } : {}),
    ...(a.needsReauthReason === "verify_account" && a.needsReauthCause === "tos_violation" ? { needsReauthCause: a.needsReauthCause } : {}),
    ...(name === "kiro" && typeof a.autoSelectable === "boolean"
      ? { autoSelectable: a.autoSelectable } : {}),
    ...(name === "kiro" && a.autoSelectable === false && isKiroSkipReason(a.skipReason)
      ? { skipReason: a.skipReason } : {}),
    // Forward the server's answer verbatim. An absent key means the proxy predates tier
    // reporting while `null` means it checked and found no tier — collapsing either
    // direction would destroy the one distinction this field exists to make.
    ...(Object.hasOwn(a, "plan") ? { plan: a.plan } : {}),
    ...(a.quota !== undefined ? { quota: a.quota } : {}),
    ...(a.quotaUnavailable !== undefined ? { quotaUnavailable: a.quotaUnavailable } : {}),
    ...(a.quotaUnavailable === true && parseQuotaFailureCode(a.quotaFailure)
      ? { quotaFailure: parseQuotaFailureCode(a.quotaFailure) } : {}),
    ...(parseQuotaUnknownReason(a.quotaUnknownReason) ? { quotaUnknownReason: parseQuotaUnknownReason(a.quotaUnknownReason) } : {}),
  }));
}
