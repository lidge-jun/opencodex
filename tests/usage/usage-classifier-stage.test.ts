import { describe, expect, test } from "bun:test";
import { normalizePersistedUsageRow, type PersistedUsageEntry } from "../../src/usage/log";
import { createUsageSummaryAccumulator, projectUsageSummary, summarizeUsage } from "../../src/usage/summary";

const NOW = Date.UTC(2026, 11, 24, 12);
function row(id: string, extra: Partial<PersistedUsageEntry> = {}): PersistedUsageEntry {
  return { requestId: id, timestamp: NOW - 1_000, provider: "openai", model: "same-model",
    resolvedModel: "physical-model", status: 200, durationMs: 40, usageStatus: "reported",
    usage: { inputTokens: 1_000, cacheReadInputTokens: 800, outputTokens: 20 },
    cacheProvenance: "observed", ...extra };
}

describe("classifier stage period totals", () => {
  test("separates same-model stages from unattributed calls before projection", () => {
    const rows = [row("ordinary"), row("one", { classifierStage: "stage1" }),
      row("two", { classifierStage: "stage2" }), row("old", { classifierStage: "stage1", timestamp: NOW - 10 * 86_400_000 })];
    for (const [classifierStage, requests] of [["all", 2], ["stage1", 1], ["stage2", 1]] as const) {
      const accumulator = createUsageSummaryAccumulator({ filter: { classifierStage } });
      rows.forEach(value => accumulator.add(value));
      const report = accumulator.summarize("7d", NOW);
      expect(report.summary).toMatchObject({ requests, inputTokens: requests * 1_000,
        cacheReadInputTokens: requests * 800, nonReadInputTokens: requests * 200,
        nonReadInputRequests: requests, outputTokens: requests * 20, totalTokens: requests * 1_020,
        durationMs: requests * 40, durationSamples: requests });
      expect(report.filter).toMatchObject({ classifierStage, matched: true });
      expect(report.models[0]?.resolvedModel).toBe("physical-model");
    }
    const base = summarizeUsage(rows, "7d", NOW);
    expect(base.summary.requests).toBe(3);
    expect(projectUsageSummary(base, { classifierStage: "stage2" }, rows).summary.requests).toBe(1);
  });

  test("stage-only selection preserves request-level estimates when attempts have no usage", () => {
    const estimated = normalizePersistedUsageRow(row("estimated", {
      classifierStage: "stage1", client: "claude_code", usageStatus: "estimated", cacheProvenance: "unknown",
      usage: { inputTokens: 321, outputTokens: 0, estimated: true }, totalTokens: 321,
      attempts: [{ ordinal: 1, provider: "openai", model: "same-model", adapter: "openai-responses",
        status: 502, durationMs: 40, sendCount: 1, recoveryKinds: [], usageStatus: "unreported" }],
    }))!;
    const baseline = summarizeUsage([estimated], "7d", NOW);
    expect(baseline.summary).toMatchObject({ requests: 1, estimatedRequests: 1, inputTokens: 321, totalTokens: 321 });
    for (const classifierStage of ["stage1", "all"] as const) for (const client of [undefined, "all", "claude_code"] as const) {
      const accumulator = createUsageSummaryAccumulator({ filter: { classifierStage,
        ...(client ? { sourceFilter: { client, device: { kind: "all" } } } : {}) } });
      accumulator.add(estimated);
      const report = accumulator.summarize("7d", NOW);
      expect(report.summary).toEqual(baseline.summary);
      expect(report.days).toEqual(baseline.days);
      expect(report.models).toEqual(baseline.models);
      expect(report.summary).toMatchObject({ nonReadInputRequests: 0, nonReadInputTokens: 0 });
    }
  });

  test("partial retry cannot claim full cache-read coverage despite a measured parent", () => {
    const attempt = { ordinal: 1, provider: "openai", model: "same-model", adapter: "openai-responses",
      status: 200, durationMs: 10, sendCount: 1, recoveryKinds: [], usageStatus: "reported" as const,
      usage: { inputTokens: 100, outputTokens: 2, cacheReadInputTokens: 80 }, cacheProvenance: "observed" as const };
    const value = row("partial-cache", { classifierStage: "stage1", attempts: [attempt,
      { ...attempt, ordinal: 2, usage: undefined, usageStatus: "unreported" }],
      usage: { inputTokens: 100, outputTokens: 2, cacheReadInputTokens: 80 } });
    for (const filter of [undefined, { classifierStage: "all" as const }]) {
      const accumulator = createUsageSummaryAccumulator({ filter });
      accumulator.add(value);
      expect(accumulator.summarize("7d", NOW).summary).toMatchObject({ requests: 1,
        nonReadInputRequests: 0, nonReadInputTokens: 0, breakdownRequests: 0, durationSamples: 1 });
    }
  });

  test("composes stage with provider, model, key, surface and exact window", () => {
    const accumulator = createUsageSummaryAccumulator({
      filter: { classifierStage: "all", provider: "openai", model: "same-model", apiKeyId: "key-A" },
      window: { since: NOW - 2_000, until: NOW },
    });
    [row("match", { classifierStage: "stage1", apiKeyId: "key-A", surface: "claude" }),
      row("key", { classifierStage: "stage1", apiKeyId: "key-B", surface: "claude" }),
      row("provider", { classifierStage: "stage1", apiKeyId: "key-A", provider: "other", surface: "claude" }),
      row("model", { classifierStage: "stage2", apiKeyId: "key-A", model: "other", surface: "claude" }),
      row("window", { classifierStage: "stage1", apiKeyId: "key-A", timestamp: NOW - 2_001, surface: "claude" }),
      row("surface", { classifierStage: "stage2", apiKeyId: "key-A" }),
      row("ordinary", { apiKeyId: "key-A", surface: "claude" }),
    ].forEach(value => accumulator.add(value));
    expect(accumulator.summarize("7d", NOW, "claude").summary).toMatchObject({ requests: 1, totalTokens: 1_020 });
  });

  test("preserves missing usage, observed zero, synthesized cache and writes", () => {
    const accumulator = createUsageSummaryAccumulator({ filter: { classifierStage: "stage1" } });
    [row("missing", { classifierStage: "stage1", usageStatus: "unreported", usage: undefined, cacheProvenance: undefined }),
      row("zero", { classifierStage: "stage1", usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0 } }),
      row("synthesized", { classifierStage: "stage1", cacheProvenance: "synthesized", usage: { inputTokens: 100, outputTokens: 2, cacheReadInputTokens: 0 } }),
      row("writes", { classifierStage: "stage1", usage: { inputTokens: 1_000, outputTokens: 20, cacheReadInputTokens: 800, cacheCreationInputTokens: 100 } }),
    ].forEach(value => accumulator.add(value));
    const { summary } = accumulator.summarize("7d", NOW);
    expect(summary).toMatchObject({ requests: 4, measuredRequests: 3, unreportedRequests: 1,
      coverageRatio: 0.75, nonReadInputTokens: 200, nonReadInputRequests: 2,
      cacheObservedRequests: 2, cacheSynthesizedRequests: 1, cacheUnknownRequests: 1,
      inputTokens: 1_100, outputTokens: 22, totalTokens: 1_122, cacheCreationInputTokens: 100 });
  });

  test("counts retry tokens once and logical latency once across clones", () => {
    const accumulator = createUsageSummaryAccumulator({ filter: { classifierStage: "stage2" }, mode: "row-unique" });
    const attempt = { ordinal: 1, provider: "openai", model: "same-model", adapter: "openai-responses",
      status: 200, durationMs: 10, sendCount: 1, recoveryKinds: [], usageStatus: "reported" as const,
      usage: { inputTokens: 100, outputTokens: 2, cacheReadInputTokens: 80 }, cacheProvenance: "observed" as const };
    accumulator.add(row("retry", { classifierStage: "stage2", durationMs: 50,
      usage: { inputTokens: 200, outputTokens: 4, cacheReadInputTokens: 160 },
      attempts: [attempt, { ...attempt, ordinal: 2 }] }));
    const clone = accumulator.clone();
    clone.add(row("another", { classifierStage: "stage1" }));
    expect(clone.summarize("7d", NOW).summary).toMatchObject({ requests: 1, attemptCount: 2,
      inputTokens: 200, outputTokens: 4, totalTokens: 204, nonReadInputTokens: 40,
      nonReadInputRequests: 1, durationMs: 50, durationSamples: 1 });
    expect(clone.summarize("7d", NOW)).toEqual(accumulator.summarize("7d", NOW));
  });

  test("normalization loss cannot claim full non-read coverage after stage projection", () => {
    const normalized = normalizePersistedUsageRow({ ...row("damaged", { classifierStage: "stage1" }),
      attempts: [{ ordinal: 1, provider: "openai", model: "same-model", adapter: "openai-responses",
        status: 200, durationMs: 10, sendCount: 1, recoveryKinds: [], usageStatus: "reported",
        usage: { inputTokens: 100, outputTokens: 2, cacheReadInputTokens: 80 }, cacheProvenance: "observed" },
        { ordinal: 2, provider: "openai", model: "same-model", durationMs: "malformed" }],
    });
    expect(normalized).toBeDefined();
    expect(normalized!.attempts).toHaveLength(1);
    expect(normalized!.attemptNormalizationDropped).toBe(true);
    expect(Object.prototype.propertyIsEnumerable.call(normalized, "attemptNormalizationDropped")).toBe(false);
    for (const filter of [undefined, { classifierStage: "stage1" as const },
      { classifierStage: "all" as const, model: "same-model" }]) {
      const accumulator = createUsageSummaryAccumulator({ filter });
      accumulator.add(normalized!);
      expect(accumulator.summarize("7d", NOW).summary).toMatchObject({ requests: 1,
        breakdownRequests: 0, nonReadInputTokens: 0, nonReadInputRequests: 0, durationMs: 40, durationSamples: 1 });
    }
  });

  test("breakdown coverage distinguishes total-only, partial retries and measured zero independently of cache", () => {
    const attempt = { ordinal: 1, provider: "openai", model: "same-model", adapter: "openai-responses",
      status: 200, durationMs: 10, sendCount: 1, recoveryKinds: [], usageStatus: "reported" as const,
      usage: { inputTokens: 10, outputTokens: 2 } };
    const accumulator = createUsageSummaryAccumulator({ filter: { classifierStage: "all" } });
    const rows = [
      row("total", { usage: undefined, totalTokens: 12 }),
      row("total-zero", { usage: undefined, totalTokens: 0 }),
      row("zero", { usage: { inputTokens: 0, outputTokens: 0 }, cacheProvenance: "unknown" }),
      row("synth", { cacheProvenance: "synthesized" }),
      row("partial", { attempts: [attempt, { ...attempt, ordinal: 2, usage: undefined, totalTokens: 5 }] }),
      row("complete", { attempts: [attempt, { ...attempt, ordinal: 2 }] }),
      row("unreported", { usageStatus: "unreported" }),
    ];
    rows.forEach((value, index) => accumulator.add({ ...value, classifierStage: "stage1", timestamp: NOW - index * 86_400_000 }));
    const summary = accumulator.summarize("7d", NOW).summary;
    expect(summary).toMatchObject({ requests: 7, measuredRequests: 6, breakdownRequests: 3, durationMs: 280, durationSamples: 7 });
    const partial = createUsageSummaryAccumulator({ filter: { classifierStage: "all" } });
    partial.add({ ...rows[4]!, classifierStage: "stage1" });
    expect(partial.summarize("7d", NOW).summary).toMatchObject({ breakdownRequests: 0, durationMs: 40, durationSamples: 1 });
    expect(accumulator.clone().summarize("7d", NOW).summary).toEqual(summary);
    const projected = createUsageSummaryAccumulator({ filter: { classifierStage: "stage1", model: "same-model" } });
    projected.add({ ...rows[4]!, classifierStage: "stage1", attempts: [attempt,
      { ...attempt, ordinal: 2, model: "other", usage: undefined, totalTokens: 5 }] });
    expect(projected.summarize("7d", NOW).summary.breakdownRequests).toBe(1);
  });

  test("invalid duration is unavailable, while observed zero is a sample", () => {
    const accumulator = createUsageSummaryAccumulator({ filter: { classifierStage: "all" } });
    accumulator.add(row("invalid", { classifierStage: "stage1", durationMs: Number.NaN }));
    expect(accumulator.summarize("7d", NOW).summary).toMatchObject({ durationMs: 0, durationSamples: 0 });
    accumulator.add(row("zero", { classifierStage: "stage2", durationMs: 0 }));
    expect(accumulator.summarize("7d", NOW).summary).toMatchObject({ durationMs: 0, durationSamples: 1 });
  });
});
