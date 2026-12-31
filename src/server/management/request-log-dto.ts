import { isKnownRequestFailureCause, isKnownRequestFailureStage } from "../../usage/log";
import { resendPermission } from "../../lib/request-failure-model";
import type { OcxUsage } from "../../types";
import type { RequestLogEntry } from "../request-log";
import { serviceTierContext } from "../../usage/cost";
import { isRepresentableCreditCount } from "../../usage/credit-billing";
import { costResult, decodeTokPerSecondResult, tokPerSecondResult } from "./request-log-metrics";

export function parseDebugLogQuery(url: URL): { after: number; limit: number } {
  const after = Number(url.searchParams.get("after") ?? url.searchParams.get("since") ?? "0");
  const limit = Number(url.searchParams.get("limit") ?? "500");
  return {
    after: Number.isFinite(after) && after > 0 ? after : 0,
    limit: Number.isFinite(limit) && limit > 0 ? Math.min(limit, 2000) : 500,
  };
}

// INV-RESEND-01: derive permission from current stage and cause tables. Stored rows cannot grant replay.
function resendVerdict(row: { failureStage?: string; failureCause?: string }): { resendPermission?: string } {
  if (!isKnownRequestFailureStage(row.failureStage) || !isKnownRequestFailureCause(row.failureCause)) return {};
  return { resendPermission: resendPermission(row.failureStage, row.failureCause) };
}

/** Keep invalid credit evidence available to cost estimation and omit it from API usage. */
export function publicLogUsage(usage: OcxUsage | undefined): { usage?: OcxUsage } {
  if (usage === undefined) return {};
  const { providerCredits, ...rest } = usage;
  return { usage: isRepresentableCreditCount(providerCredits) ? usage : rest };
}

export function requestLogDto(
  entry: RequestLogEntry,
  { includeDecodeRate = true }: { includeDecodeRate?: boolean } = {},
): Record<string, unknown> {
  const requestTier = serviceTierContext(entry);
  return {
    ...entry,
    ...publicLogUsage(entry.usage),
    ...(entry.attemptNormalizationDropped === true ? { attemptNormalizationDropped: true } : {}),
    ...resendVerdict(entry),
    displayMetrics: {
      tokPerSecond: tokPerSecondResult(entry),
      // The parent uses the REQUEST's own TTFT. A combo parent must not borrow an attempt's,
      // which would measure a window the parent never had.
      ...(includeDecodeRate ? { decodeTokPerSecond: decodeTokPerSecondResult(entry) } : {}),
      cost: costResult(entry),
    },
    ...(entry.attempts?.length
      ? {
        attempts: entry.attempts.map(attempt => ({
          ...attempt,
          ...publicLogUsage(attempt.usage),
          ...resendVerdict(attempt),
          displayMetrics: {
            tokPerSecond: tokPerSecondResult({ ...attempt, durationMs: attempt.durationMs + (attempt.merged?.durationMs ?? 0) }),
            ...(includeDecodeRate ? { decodeTokPerSecond: decodeTokPerSecondResult(attempt.merged ? { ...attempt, usage: undefined } : attempt) } : {}),
            // Attempts carry no time of their own; dated tier prices follow the request's.
            // An attempt without its own tier record gets the tier the request total gives it (estimateComboCost):
            // the request's derived context, never a raw parent scalar that may describe an earlier response.
            cost: costResult({ ...attempt, attempts: undefined, timestamp: entry.timestamp, routeDecision: entry.routeDecision, requestedServiceTier: requestTier.requestedServiceTier, configuredServiceTier: requestTier.configuredServiceTier, responseServiceTier: requestTier.responseServiceTier }),
          },
        })),
      }
      : {}),
  };
}
