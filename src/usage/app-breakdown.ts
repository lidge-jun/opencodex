import { normalizeRecordedClient, normalizeUsageClientName, OPENVIKING_USAGE_CLIENTS } from "./client";

/** Closed report categories; an absent historical client is kept distinct. */
const LEGACY_USAGE_APPS = ["codex", "claude_code", "claude_desktop", "grok", "opencode", "aside", "other", "unknown", "unclassified"] as const;
const EXTENDED_USAGE_APPS = ["antigravity", "agy", "hermes", "t3code", "goat", "orca", ...OPENVIKING_USAGE_CLIENTS] as const;
export const USAGE_APPS = [...LEGACY_USAGE_APPS, ...EXTENDED_USAGE_APPS] as const;

const USAGE_APP_ACCEPT_PREFIX = "application/json; ocx-apps=";
export const USAGE_APP_ACCEPT = USAGE_APP_ACCEPT_PREFIX + EXTENDED_USAGE_APPS.join("|");
const legacyAppNames = new Set<string>(LEGACY_USAGE_APPS);

function advertisedUsageApps(accept: string | null): string[] {
  if (!accept || accept.length > 512) return [];

  // Consume quoted values whole so embedded commas and semicolons stay inside their parameter.
  const ranges = /(?:^|,)\s*((?:[^",]|"(?:[^"\\]|\\.)*")+)(?=,|$)/gy;
  const parameters = /;\s*([^=;\s]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;,\s"]+))\s*(?=;|$)/gy;
  for (const [, range] of accept.matchAll(ranges)) {
    if (!range) continue;
    const parameterStart = range.indexOf(";");
    if (parameterStart === -1 || range.slice(0, parameterStart).trim().toLowerCase() !== "application/json") continue;
    for (const [, name, quoted, token] of range.slice(parameterStart).matchAll(parameters)) {
      if (name?.toLowerCase() !== "ocx-apps") continue;
      const labels = (quoted?.replace(/\\(.)/g, "$1") ?? token ?? "").split("|");
      return EXTENDED_USAGE_APPS.filter(app => labels.includes(app));
    }
  }
  return [];
}

/** Forward only the known app names in a usage reader's format advertisement. */
export function relayUsageAppAccept(accept: string | null): string {
  const supported = advertisedUsageApps(accept);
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

/** The wire a row predating client attribution arrived on; the only identity such a row has. */
export const USAGE_LEGACY_WIRES = ["responses", "chat", "messages", "claude", "claude-desktop", "grok"] as const;
export type UsageLegacyWire = typeof USAGE_LEGACY_WIRES[number];

export function usageApp(client: unknown): UsageApp {
  const normalized = normalizeRecordedClient(client);
  if (normalized === undefined) return "unclassified";
  if (normalized === "codex_cli" || normalized === "codex_desktop" || normalized === "codex_ide") return "codex";
  return normalized;
}

/** One apps row: the closed category plus the detail that names it more precisely, when known. */
export type UsageAppIdentity = { client: UsageApp; name?: string; legacyWire?: UsageLegacyWire };

export function usageAppIdentity(entry: { client?: unknown; clientName?: unknown; surface?: unknown; inboundProtocol?: unknown }): UsageAppIdentity {
  const client = usageApp(entry.client);
  if (client === "unknown") {
    const name = normalizeUsageClientName(entry.clientName);
    return name ? { client, name } : { client };
  }
  if (client !== "unclassified") return { client };
  const wire = typeof entry.surface === "string" ? entry.surface : entry.inboundProtocol;
  return (USAGE_LEGACY_WIRES as readonly unknown[]).includes(wire) ? { client, legacyWire: wire as UsageLegacyWire } : { client };
}

/** Distinct names one report keeps before folding the rest into the plain unknown row. */
export const MAX_USAGE_APP_NAMES = 24;

export function usageAppKey(identity: UsageAppIdentity): string {
  return identity.name ? `${identity.client}\0n:${identity.name}`
    : identity.legacyWire ? `${identity.client}\0w:${identity.legacyWire}` : identity.client;
}

export function usageAppFromKey(key: string): UsageAppIdentity {
  const [client, detail] = key.split("\0") as [UsageApp, string | undefined];
  if (detail?.startsWith("n:")) return { client, name: detail.slice(2) };
  if (detail?.startsWith("w:")) return { client, legacyWire: detail.slice(2) as UsageLegacyWire };
  return { client };
}

export interface UsageAppSummary extends UsageAppIdentity {
  requests: number;
  measuredRequests: number;
  totalTokens: number;
  estimatedCostUsd?: number;
  pricedRequests: number;
  unpricedRequests: number;
  shareRatio: number;
}

/** Per-partition key budget: every closed category and legacy wire, plus the named clients. */
export const MAX_PARTITION_APP_KEYS = USAGE_APPS.length + USAGE_LEGACY_WIRES.length + MAX_USAGE_APP_NAMES;

type AppTotals = { requests: number; measuredRequests: number; totalTokens: number; estimatedCostUsd: number; pricedRequests: number; unpricedRequests: number; unmeteredRequests: number };

/** Report rows, biggest first; named clients past `MAX_USAGE_APP_NAMES` fold into plain unknown. */
export function foldUsageAppRows(apps: ReadonlyMap<string, AppTotals>, totalTokens: number): UsageAppSummary[] {
  const merged = new Map<string, AppTotals>();
  let names = 0;
  for (const [key, app] of [...apps].sort(([, a], [, b]) => b.totalTokens - a.totalTokens)) {
    const identity = usageAppFromKey(key);
    const target = identity.name && ++names > MAX_USAGE_APP_NAMES ? identity.client : key;
    const into = merged.get(target);
    merged.set(target, into ? {
      requests: into.requests + app.requests, measuredRequests: into.measuredRequests + app.measuredRequests,
      totalTokens: into.totalTokens + app.totalTokens, estimatedCostUsd: into.estimatedCostUsd + app.estimatedCostUsd,
      pricedRequests: into.pricedRequests + app.pricedRequests, unpricedRequests: into.unpricedRequests + app.unpricedRequests,
      unmeteredRequests: into.unmeteredRequests + app.unmeteredRequests,
    } : app);
  }
  return [...merged].map(([key, app]) => ({
    ...usageAppFromKey(key), requests: app.requests, measuredRequests: app.measuredRequests, totalTokens: app.totalTokens,
    ...(app.pricedRequests ? { estimatedCostUsd: app.estimatedCostUsd } : {}), pricedRequests: app.pricedRequests,
    unpricedRequests: app.unpricedRequests + app.unmeteredRequests,
    shareRatio: totalTokens === 0 ? 0 : Math.min(1, app.totalTokens / totalTokens),
  }));
}
