import type { OcxUsage } from "../types";

/** Where a row's cache-token detail came from. */
export type CacheTelemetryProvenance = "observed" | "synthesized" | "unknown";

/** Classify one usage record's cache detail. */
export function classifyCacheTelemetryProvenance(
  usage: OcxUsage | undefined,
  options: { wireParsed?: boolean } = {},
): CacheTelemetryProvenance {
  if (!usage) return "unknown";
  const present = [usage.cachedInputTokens, usage.cacheReadInputTokens, usage.cacheCreationInputTokens]
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  if (present.length === 0) return "unknown";
  if (present.some(value => value > 0)) return "observed";
  return options.wireParsed === true ? "synthesized" : "observed";
}

export function cacheTokensFromUsage(usage?: OcxUsage): {
  read: number | undefined;
  creation: number | undefined;
  hasCacheTelemetry: boolean;
} {
  if (!usage) return { read: undefined, creation: undefined, hasCacheTelemetry: false };
  const creation = usage.cacheCreationInputTokens;
  const read = typeof usage.cacheReadInputTokens === "number"
    ? usage.cacheReadInputTokens
    : typeof usage.cachedInputTokens === "number" && typeof creation === "number"
      ? Math.max(0, usage.cachedInputTokens - creation)
      : usage.cachedInputTokens;
  const hasCacheTelemetry = typeof usage.cachedInputTokens === "number"
    || typeof usage.cacheReadInputTokens === "number"
    || typeof usage.cacheCreationInputTokens === "number";
  return { read, creation, hasCacheTelemetry };
}

/** Cache tokens plus the provenance that says whether they may be averaged. */
export function cacheObservationFromUsage(
  usage: OcxUsage | undefined,
  provenance: CacheTelemetryProvenance | undefined,
): { read: number | undefined; creation: number | undefined; provenance: CacheTelemetryProvenance } {
  const { read, creation, hasCacheTelemetry } = cacheTokensFromUsage(usage);
  // A row cannot have observed what it does not carry, so a stored label never opens the
  // denominator for a record with no cache fields in it.
  if (!usage || !hasCacheTelemetry) return { read, creation, provenance: "unknown" };
  return { read, creation, provenance: provenance ?? classifyCacheTelemetryProvenance(usage) };
}
