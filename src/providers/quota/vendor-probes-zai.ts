/**
 * Z.ai quota probes.
 *
 * vendor-probes-key.ts re-exports them and still chooses the probe.
 */
import { asRecord, normalizePercent, normalizeResetAt, readQuotaJson, REQUEST_TIMEOUT_MS, toFiniteNumber, QUOTA_JSON_READ_FAILURE } from "../quota-wire";
import { keyReport, report, AUTHORITATIVE_EMPTY_QUOTA, TERMINAL_QUOTA_FAILURE, type ProviderQuotaProbeResult } from "./report-cache";
import type { ProviderQuota } from "../quota-types";
import type { OcxProviderConfig } from "../../types";
import { resolveProviderApiKey } from "../key-store";
import { ZAI_CN_BASE_URL, isCanonicalZaiBaseUrl, quotaFetch, zaiQuotaMonitorHost } from "./vendor-probes-shared";

/**
 * Z.AI GLM Coding Plan `GET /api/monitor/usage/quota/limit` — the coding-plan
 * limits arrive as a `limits` array of `TOKENS_LIMIT` (newer plans call the
 * same rows `CREDIT_LIMIT`) and `TIME_LIMIT` rows. `TOKENS_LIMIT`/`CREDIT_LIMIT`
 * rows carry the window length as `unit`/`number`: unit 3 is hours (number 5 →
 * the rolling five-hour window), unit 6 is weeks (number 1 → the weekly
 * window). Every row's `percentage` is the consumed share (falling
 * back to `currentValue`/`usage` when absent) and `nextResetTime` (unix ms)
 * the window reset.
 *
 * `TIME_LIMIT` rows are deliberately ignored (issue #1168). They are the shared
 * monthly MCP *call* allowance for Web Search / Web Reader / Zread — not a
 * model-token budget — and `ProviderQuota.monthlyPercent` is consumed as a
 * model-capacity signal: `headroomOf()` in `src/oauth/account-quota-rank.ts`
 * takes the MAX across every window, so a user who spent their MCP search
 * allowance would be ranked as having no model capacity left, and the dashboard
 * would draw a full monthly bar for a plan whose model tokens are untouched.
 * A payload carrying only `TIME_LIMIT` rows therefore reports no quota at all,
 * which is the honest answer rather than a fabricated one.
 */
export function parseZaiQuotaLimits(data: Record<string, unknown> | null): ProviderQuota | null {
  const limits = Array.isArray(data?.limits) ? data.limits as unknown[] : null;
  if (!limits) return null;
  const quota: ProviderQuota = { updatedAt: Date.now() };
  let windows = 0;
  for (const raw of limits) {
    const row = asRecord(raw);
    if (!row) continue;
    // Gate on row type before deriving a percentage: an MCP row must not even
    // contribute a parsed value to a model-quota report.
    if (row.type !== "TOKENS_LIMIT" && row.type !== "CREDIT_LIMIT") continue;
    const resetAt = normalizeResetAt(row.nextResetTime);
    let percent = normalizePercent(row.percentage);
    if (percent === undefined) {
      const used = toFiniteNumber(row.currentValue);
      const total = toFiniteNumber(row.usage);
      if (used !== undefined && total !== undefined && total > 0) {
        percent = normalizePercent((used / total) * 100);
      }
    }
    if (percent === undefined) continue;
    const unit = toFiniteNumber(row.unit);
    const number = toFiniteNumber(row.number);
    if (unit === 3 && number === 5) {
      quota.fiveHourPercent = percent;
      if (resetAt !== undefined) quota.fiveHourResetAt = resetAt;
      windows += 1;
    } else if (unit === 6 && number === 1) {
      quota.weeklyPercent = percent;
      if (resetAt !== undefined) quota.weeklyResetAt = resetAt;
      windows += 1;
    }
  }
  return windows > 0 ? quota : null;
}

/**
 * Legacy Z.AI payload shape: percent fields with window identifiers directly on
 * the data object (optionally nested under `quota`). Kept as a fallback so
 * older responses keep rendering when the `limits` array is absent.
 */
function parseZaiQuotaLegacyFields(data: Record<string, unknown> | null): ProviderQuota | null {
  if (!data) return null;
  const quota: ProviderQuota = { updatedAt: Date.now() };
  let windows = 0;
  const percentAt = (key: string): number | undefined => {
    const value = normalizePercent(data[key]);
    if (value !== undefined) return value;
    const nested = asRecord(data.quota);
    return nested ? normalizePercent(nested[key]) : undefined;
  };
  const fiveHour = percentAt("fiveHourPercent") ?? percentAt("fiveHourUsage") ?? percentAt("fiveHourUsed");
  const weekly = percentAt("weeklyPercent") ?? percentAt("weeklyUsage") ?? percentAt("weeklyUsed");
  const monthly = percentAt("monthlyPercent") ?? percentAt("mcpPercent") ?? percentAt("monthlyMCPUsage");
  if (fiveHour !== undefined) {
    quota.fiveHourPercent = fiveHour;
    windows += 1;
  }
  if (weekly !== undefined) {
    quota.weeklyPercent = weekly;
    windows += 1;
  }
  if (monthly !== undefined) {
    quota.monthlyPercent = monthly;
    windows += 1;
  }
  return windows > 0 ? quota : null;
}

/**
 * Fetches the Z.AI GLM Coding Plan quota — on whichever region the provider
 * points at (api.z.ai or open.bigmodel.cn). The `limits` array shape is
 * preferred; older field-name payloads fall back to the legacy parser.
 *
 * Authentication differs by host (issue #1168). `api.z.ai` takes the API key as
 * a Bearer token per Z.AI's API reference; `open.bigmodel.cn` expects the key
 * directly in `Authorization` with no scheme prefix and answers a Bearer header
 * with an auth error, which is why BigModel Coding Plan quota never rendered.
 * The host is already canonicalized by `isCanonicalZaiBaseUrl` above and
 * `redirect: "error"` stays set, so the bare key cannot travel to a lookalike
 * host or follow a redirect off-origin.
 */
export async function fetchZaiQuota(provider: string, config: OcxProviderConfig): Promise<ProviderQuotaProbeResult> {
  const monitorHost = zaiQuotaMonitorHost(config.baseUrl);
  if (!monitorHost) return null;
  const apiKey = resolveProviderApiKey(config.apiKey)?.trim();
  if (!apiKey) return null;
  const authorization = monitorHost === ZAI_CN_BASE_URL ? apiKey : `Bearer ${apiKey}`;
  const response = await quotaFetch(provider, config, `${monitorHost}/api/monitor/usage/quota/limit`, {
    headers: { Accept: "application/json", Authorization: authorization },
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    return response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429
      ? TERMINAL_QUOTA_FAILURE
      : null;
  }
  const body = asRecord(await readQuotaJson(response));
  if (!body || body.success === false) return null;
  const data = asRecord(body.data) ?? body;
  if (Array.isArray(data?.limits)) {
    const quota = parseZaiQuotaLimits(data);
    // A well-formed `limits[]` we fully understood is authoritative even when it yields no
    // model window — for example a plan reporting only the monthly MCP `TIME_LIMIT` row.
    // Returning `null` here would preserve the previous token windows for up to 30 minutes
    // and keep quota-aware routing acting on a report the provider has already superseded.
    return quota
      ? keyReport(provider, "zai:quota-limit", quota, config, apiKey, quota)
      : AUTHORITATIVE_EMPTY_QUOTA;
  }
  const legacy = parseZaiQuotaLegacyFields(data);
  if (!legacy) return null;
  // The legacy monthly figure also carries MCP usage; it is display evidence, not
  // proof that model inference is unavailable. Modern TOKEN_LIMIT rows above are scoped.
  const inferenceQuota = { ...legacy };
  delete inferenceQuota.monthlyPercent;
  delete inferenceQuota.monthlyResetAt;
  return keyReport(provider, "zai:quota-limit", legacy, config, apiKey, inferenceQuota);
}

/**
 * MiniMax Coding Plan `GET /v1/api/openplatform/coding_plan/remains` reports
 * remaining percentages per model/window. Only the `general` model is the
 * Coding Plan quota; video remains are unrelated. Region selects the host.
 */
