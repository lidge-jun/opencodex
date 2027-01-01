import { expect, test } from "bun:test";
import { usageResponse } from "../../src/server/management/usage-source-presentation";
import { normalizePersistedUsageRow } from "../../src/usage/log";
import { createUsageSummaryAccumulator, restoreUsageSummaryAccumulator } from "../../src/usage/summary";

for (const scenario of ["priced", "unpriced", "damaged"]) {
  test(`cost coverage with a ${scenario} second attempt`, async () => {
    const attempts = ["gpt-5.5", scenario === "unpriced" ? "unknown-unpriced-model" : "gpt-5.5"].map((model, index) => ({
      ordinal: index + 1, provider: "openai", model, adapter: scenario === "damaged" && index === 1 ? "" : "openai-responses",
      status: 200, durationMs: 20, sendCount: 1, recoveryKinds: [], usageStatus: "reported",
      usage: { inputTokens: 100, outputTokens: 20 }, totalTokens: 120,
    }));
    const row = {
      requestId: "mixed-prices", timestamp: Date.now() - 1000, provider: "openai", model: "gpt-5.5",
      status: 200, durationMs: 40, usageStatus: "reported", attempts,
      usage: { inputTokens: 200, outputTokens: 40 }, totalTokens: 240,
      spend: { sends: 2, settled: 2, unresolved: 0 },
    };
    const entry = normalizePersistedUsageRow(row)!;
    if (scenario === "damaged") expect(entry.attemptNormalizationDropped).toBeTrue();
    const all = createUsageSummaryAccumulator({ mode: "row-unique" });
    const filtered = createUsageSummaryAccumulator({ filter: { provider: "openai" } });
    const pricedOnly = createUsageSummaryAccumulator({ filter: { model: "gpt-5.5" } });
    all.add(entry);
    filtered.add(entry);
    pricedOnly.add(entry);
    const restored = restoreUsageSummaryAccumulator([...all.saveLines()]);
    const knownCost = pricedOnly.summarize("all", Date.now()).summary.estimatedCostUsd;
    expect(knownCost).toBeGreaterThan(0);
    for (const accumulator of [all, restored, filtered, pricedOnly]) {
      const report = {
        ...accumulator.summarize("all", Date.now()), historyTruncated: false, truncatedPrefixBytes: 0,
        entriesTruncated: false, entriesDropped: 0, snapshotWindowStart: null, snapshotWindowEnd: null,
      };
      const body = await usageResponse(report, false, false, null).json();
      expect(body.summary).toMatchObject({ requests: 1, pricedRequests: 1, estimatedCostUsd: knownCost });
      if (accumulator !== pricedOnly) expect(body.summary.settledSends).toBe(2);
      expect(body.costEstimateComplete).toBe(scenario === "priced" || (scenario === "unpriced" && accumulator === pricedOnly));
    }
  });
}
