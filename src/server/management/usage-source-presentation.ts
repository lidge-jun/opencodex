import { isPassiveRead } from "../../lib/passive-read";
import { projectUsageApps } from "../../usage/app-breakdown";
import { HAS_UNPRICED_ATTEMPT } from "../../usage/summary-contract";
import type { ParsedUsageSource } from "../../usage/source-filter";
import type { CachedUsageSummary } from "./usage-summary-cache";

function costEstimateComplete(report: CachedUsageSummary, invalidRows: boolean | undefined): boolean {
  const s = report.summary;
  return invalidRows === false && !report.usageIncomplete && !report.historyTruncated
    && !report.entriesTruncated && report.entriesDropped === 0
    && Number.isFinite(s.estimatedCostUsd) && s.estimatedCostUsd >= 0
    && !s[HAS_UNPRICED_ATTEMPT] && s.pricedRequests === s.requests && s.unpricedRequests === 0
    && s.unmeteredRequests === 0 && s.unreportedRequests === 0
    && s.unresolvedSends === 0 && s.sends === s.settledSends;
}

export function usageResponse(body: CachedUsageSummary, invalidRows: boolean | undefined, legacy: boolean, accept: string | null): Response {
  const passive = isPassiveRead();
  // Preserve the legacy Link wire shape without mutating totals shared with the Home dashboard.
  if (passive && legacy) {
    const { nonReadInputTokens, nonReadInputRequests, breakdownRequests, durationMs, durationSamples, ...summary } = body.summary;
    body = { ...body, summary };
  }
  const report = passive ? body : { ...body, costEstimateComplete: costEstimateComplete(body, invalidRows) };
  return Response.json(projectUsageApps(report, accept), { headers: { "cache-control": "no-store" } });
}

export function selectsEverySource(source: ParsedUsageSource): boolean {
  return source.kind === "filtered" && source.filter.client === "all" && source.filter.device.kind === "all";
}

/** Shapes an unfiltered summary for its caller: the all-sources echo, or the legacy shape. */
export function presentUnfilteredUsageSummary<T extends { legacyUnclassifiedRequests?: number }>(summary: T, everySource: boolean) {
  if (everySource) {
    return { ...summary, sourceFilter: { client: "all" as const, device: { kind: "all" as const } }, legacyUnclassifiedRequests: summary.legacyUnclassifiedRequests ?? 0 };
  }
  const { legacyUnclassifiedRequests: _legacy, ...legacyShape } = summary;
  return legacyShape;
}
