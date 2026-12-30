import type { PersistedUsageEntry } from "../../src/usage/log";
import { createUsageSummaryAccumulator, type UsageRange, type UsageSummary, type UsageSurface } from "../../src/usage/summary";

export function summarizeUsage(
  entries: PersistedUsageEntry[],
  range: UsageRange,
  now: number,
  surface: UsageSurface = "all",
): UsageSummary {
  const accumulator = createUsageSummaryAccumulator();
  for (const entry of entries) accumulator.add(entry);
  return accumulator.summarize(range, now, surface);
}
