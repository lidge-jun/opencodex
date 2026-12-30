/** The provider quota row for Antigravity CLI (ACP): the selected account's windows, for display only. */
import { readAgyExecutable, resolveAgyBinary } from "../../adapters/agy-acp/binary";
import { agyCatalogSelection } from "../../adapters/agy-acp/profiles";
import { readAgyAccountQuota } from "../../adapters/agy-acp/usage";
import { getConfigDir } from "../../config/paths";
import type { OcxProviderConfig } from "../../types";
import { markDisplayOnlyQuota, type ProviderQuota, type ProviderQuotaWindow } from "../quota-types";
import { usedPercentFromFraction, type UnifiedAccountQuota } from "../quota-unified/types";
import { accountReportCurrent, report, TERMINAL_QUOTA_FAILURE } from "./report-cache";

const FAMILY_LABELS: Readonly<Record<string, string>> = { gemini: "Gem", "3p": "Cla" };

export function agyProviderQuota(quota: UnifiedAccountQuota): ProviderQuota | null {
  if (quota.status !== "ok" || quota.updatedAt === null) return null;
  const customWindows: ProviderQuotaWindow[] = quota.groups.flatMap(group => group.buckets.map(bucket => ({
    label: `${Object.hasOwn(FAMILY_LABELS, group.id) ? FAMILY_LABELS[group.id] : group.name}${bucket.window === "weekly" ? " (Weekly)" : ""}`,
    percent: usedPercentFromFraction(bucket.remainingFraction),
    ...(bucket.resetAt === undefined ? {} : { resetAt: bucket.resetAt }),
  })));
  return customWindows.length ? markDisplayOnlyQuota({ customWindows, updatedAt: quota.updatedAt }) : null;
}

export async function fetchAgyAcpQuota(name: string, provider: OcxProviderConfig, forceRefresh = false) {
  const configDir = getConfigDir(), selection = agyCatalogSelection(configDir);
  const binary = resolveAgyBinary(), identity = binary && readAgyExecutable(binary)?.identity;
  if (!selection || !identity) return null;
  const current = () => agyCatalogSelection(configDir)?.authority === selection.authority && readAgyExecutable(binary)?.identity === identity;
  const quota = await readAgyAccountQuota({ providerName: name, account: selection.name, provider, configDir }, forceRefresh);
  if (!current()) return null;
  // A signed-out or ineligible account has no quota to show, so an earlier row must not outlive it.
  if (quota.status === "needs_login" || quota.status === "not_eligible") return TERMINAL_QUOTA_FAILURE;
  const windows = agyProviderQuota(quota);
  const row = windows && report(name, "agy-acp:usage", windows);
  if (row) accountReportCurrent.set(row, current);
  return row;
}
