import { normalizeRecordedClient, OPENVIKING_USAGE_CLIENTS } from "./client";

/** Closed report categories; an absent historical client is kept distinct. */
const LEGACY_USAGE_APPS = ["codex", "claude_code", "claude_desktop", "grok", "opencode", "aside", "other", "unknown", "unclassified"] as const;
const EXTENDED_USAGE_APPS = [...OPENVIKING_USAGE_CLIENTS] as const;
export const USAGE_APPS = [...LEGACY_USAGE_APPS, ...EXTENDED_USAGE_APPS] as const;

const USAGE_APP_ACCEPT_PREFIX = "application/json; ocx-apps=";
export const USAGE_APP_ACCEPT = USAGE_APP_ACCEPT_PREFIX + EXTENDED_USAGE_APPS.join("|");
const legacyAppNames = new Set<string>(LEGACY_USAGE_APPS);

function advertisedUsageApps(accept: string | null): string[] {
  if (!accept || accept.length > 512 || !accept.startsWith(USAGE_APP_ACCEPT_PREFIX)) return [];
  return accept.slice(USAGE_APP_ACCEPT_PREFIX.length).split("|");
}

/** Forward only the known app names in a usage reader's format advertisement. */
export function relayUsageAppAccept(accept: string | null): string {
  const advertised = advertisedUsageApps(accept);
  const supported = EXTENDED_USAGE_APPS.filter(app => advertised.includes(app));
  return supported.length > 0 ? USAGE_APP_ACCEPT_PREFIX + supported.join("|") : "application/json";
}

/** The app breakdown is optional on the wire. An older reader can still use all other totals. */
export function projectUsageApps<T extends { apps?: readonly UsageAppSummary[] }>(report: T, accept: string | null): T | Omit<T, "apps"> {
  const advertised = advertisedUsageApps(accept);
  if (!report.apps?.some(row => !legacyAppNames.has(row.client) && !advertised.includes(row.client))) return report;
  const { apps: _apps, ...compatibleReport } = report;
  return compatibleReport;
}
export type UsageApp = typeof USAGE_APPS[number];

export function usageApp(client: unknown): UsageApp {
  const normalized = normalizeRecordedClient(client);
  if (normalized === undefined) return "unclassified";
  if (normalized === "codex_cli" || normalized === "codex_desktop" || normalized === "codex_ide") return "codex";
  return normalized;
}

export interface UsageAppSummary {
  client: UsageApp;
  requests: number;
  measuredRequests: number;
  totalTokens: number;
  estimatedCostUsd?: number;
  pricedRequests: number;
  unpricedRequests: number;
  shareRatio: number;
}
