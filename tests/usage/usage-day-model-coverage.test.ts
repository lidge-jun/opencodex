import { describe, expect, test } from "bun:test";
import {
  USAGE_SUMMARY_SHAPE_VERSION,
  createUsageSummaryAccumulator,
  projectUsageSummary,
  summarizeUsage,
} from "../../src/usage/summary";
import { normalizePersistedUsageRow, type PersistedUsageEntry } from "../../src/usage/log";
import { usageDisplayTotalTokens } from "../../src/usage/totals";

const NOW = new Date(2026, 5, 28, 12, 0, 0).getTime();

function entry(overrides: Partial<PersistedUsageEntry> & { ts: number }): PersistedUsageEntry {
  const { ts, ...rest } = overrides;
  return {
    requestId: rest.requestId ?? `req-${ts}`,
    timestamp: ts,
    provider: rest.provider ?? "openai",
    model: rest.model ?? "image_gen",
    status: rest.status ?? 200,
    durationMs: rest.durationMs ?? 10,
    usageStatus: rest.usageStatus ?? "unreported",
    ...(rest.surface ? { surface: rest.surface } : {}),
    ...(rest.accountLogLabel ? { accountLogLabel: rest.accountLogLabel } : {}),
    ...(rest.usage ? { usage: rest.usage } : {}),
    ...(rest.totalTokens !== undefined ? { totalTokens: rest.totalTokens } : {}),
    ...(rest.attempts ? { attempts: rest.attempts } : {}),
  };
}

function dayModel(summary: ReturnType<typeof summarizeUsage>, date: string, model = "image_gen") {
  return summary.days.find(day => day.date === date)?.models.find(row => row.model === model);
}

describe("daily model token coverage", () => {
  test("validates total-only values with the shared safe-integer bound", () => {
    expect(usageDisplayTotalTokens(undefined, 0)).toBe(0);
    expect(usageDisplayTotalTokens(undefined, 12)).toBe(12);
    expect(usageDisplayTotalTokens(undefined)).toBeUndefined();
    for (const invalid of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(usageDisplayTotalTokens(undefined, invalid)).toBeUndefined();
    }
  });

  test("distinguishes unknown, measured zero, and mixed subtotals", () => {
    const unknown = summarizeUsage([
      entry({ ts: NOW, requestId: "unknown", usageStatus: "unreported" }),
    ], "today", NOW);
    expect(dayModel(unknown, "2026-06-28")).toMatchObject({
      requests: 1,
      attemptCount: 1,
      measuredAttempts: 0,
      totalTokens: 0,
    });

    const zero = summarizeUsage([
      entry({
        ts: NOW,
        requestId: "zero",
        usageStatus: "reported",
        usage: { inputTokens: 0, outputTokens: 0 },
        totalTokens: 0,
      }),
    ], "today", NOW);
    expect(dayModel(zero, "2026-06-28")).toMatchObject({
      requests: 1,
      attemptCount: 1,
      measuredAttempts: 1,
      totalTokens: 0,
    });

    const mixed = summarizeUsage([
      entry({ ts: NOW - 2, requestId: "total-only", usageStatus: "reported", totalTokens: 12 }),
      entry({ ts: NOW - 1, requestId: "unreported", usageStatus: "unreported" }),
      entry({
        ts: NOW,
        requestId: "measured-zero",
        usageStatus: "reported",
        usage: { inputTokens: 0, outputTokens: 0 },
        totalTokens: 0,
      }),
    ], "today", NOW);
    expect(dayModel(mixed, "2026-06-28")).toMatchObject({
      requests: 3,
      attemptCount: 3,
      measuredAttempts: 2,
      totalTokens: 12,
    });
    expect(mixed.summary).toMatchObject({
      requests: 3,
      attemptCount: 3,
      measuredRequests: 2,
      reportedRequests: 2,
      unreportedRequests: 1,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 12,
    });
    expect(mixed.days.find(day => day.date === "2026-06-28")).toMatchObject({
      requests: 3,
      measuredRequests: 2,
      reportedRequests: 2,
      totalTokens: 12,
    });
    expect(mixed.models[0]).toMatchObject({
      provider: "openai",
      model: "image_gen",
      requests: 3,
      attemptCount: 3,
      measuredAttempts: 2,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 12,
    });
    expect(mixed.providers[0]).toMatchObject({
      provider: "openai",
      requests: 3,
      attemptCount: 3,
      measuredAttempts: 2,
      totalTokens: 12,
    });
  });

  test("keeps numeric sums for unreported rows without counting them as measured", () => {
    const summary = summarizeUsage([
      entry({
        ts: NOW - 1,
        requestId: "unreported-usage",
        provider: "openai",
        accountLogLabel: "pabcdef",
        usageStatus: "unreported",
        usage: { inputTokens: 5, outputTokens: 5 },
        totalTokens: 10,
      }),
      entry({
        ts: NOW,
        requestId: "unreported-total",
        provider: "openai",
        accountLogLabel: "pabcdef",
        usageStatus: "unreported",
        totalTokens: 7,
      }),
    ], "today", NOW);
    expect(dayModel(summary, "2026-06-28")).toMatchObject({
      requests: 2,
      attemptCount: 2,
      measuredAttempts: 0,
      totalTokens: 17,
      inputTokens: 5,
      outputTokens: 5,
    });
    expect(summary.summary).toMatchObject({
      requests: 2,
      attemptCount: 2,
      measuredRequests: 0,
      totalTokens: 17,
      inputTokens: 5,
      outputTokens: 5,
    });
    expect(summary.models[0]).toMatchObject({
      requests: 2,
      attemptCount: 2,
      measuredAttempts: 0,
      totalTokens: 17,
      inputTokens: 5,
      outputTokens: 5,
    });
    expect(summary.accounts[0]).toMatchObject({
      accountLogLabel: "pabcdef",
      requests: 2,
      attemptCount: 2,
      measuredAttempts: 0,
      unmeteredAttempts: 2,
      totalTokens: 17,
      usageCoverageRatio: 0,
    });
  });

  test("classifies measured total-only rows as unpriced without fabricating input/output or cost", () => {
    const summary = summarizeUsage([
      entry({
        ts: NOW - 1,
        requestId: "total-only-12",
        provider: "no-such-provider",
        model: "no-such-model",
        accountLogLabel: "pabcdef",
        usageStatus: "reported",
        totalTokens: 12,
      }),
      entry({
        ts: NOW,
        requestId: "total-only-zero",
        provider: "no-such-provider",
        model: "no-such-model",
        accountLogLabel: "pabcdef",
        usageStatus: "reported",
        totalTokens: 0,
      }),
    ], "today", NOW);
    expect(dayModel(summary, "2026-06-28", "no-such-model")).toMatchObject({
      requests: 2,
      attemptCount: 2,
      measuredAttempts: 2,
      totalTokens: 12,
      inputTokens: 0,
      outputTokens: 0,
    });
    expect(dayModel(summary, "2026-06-28", "no-such-model")?.estimatedCostUsd).toBeUndefined();
    expect(summary.days.find(day => day.date === "2026-06-28")).toMatchObject({
      requests: 2,
      measuredRequests: 2,
      reportedRequests: 2,
      totalTokens: 12,
    });
    expect(summary.summary).toMatchObject({
      requests: 2,
      attemptCount: 2,
      measuredRequests: 2,
      reportedRequests: 2,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 12,
      estimatedCostUsd: 0,
      pricedRequests: 0,
      unpricedRequests: 2,
      unmeteredRequests: 0,
    });
    expect(summary.models[0]).toMatchObject({
      provider: "no-such-provider",
      model: "no-such-model",
      requests: 2,
      attemptCount: 2,
      measuredAttempts: 2,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 12,
      pricedRequests: 0,
      unpricedRequests: 2,
    });
    expect(summary.models[0]?.estimatedCostUsd).toBeUndefined();
    expect(summary.providers[0]).toMatchObject({
      provider: "no-such-provider",
      requests: 2,
      attemptCount: 2,
      measuredAttempts: 2,
      totalTokens: 12,
      pricedRequests: 0,
      unpricedRequests: 2,
    });
    expect(summary.providers[0]?.estimatedCostUsd).toBeUndefined();
    expect(summary.accounts[0]).toMatchObject({
      accountLogLabel: "pabcdef",
      requests: 2,
      attemptCount: 2,
      measuredAttempts: 2,
      reportedAttempts: 2,
      unmeteredAttempts: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 12,
      pricedAttempts: 0,
      unpricedAttempts: 2,
      usageCoverageRatio: 1,
      priceCoverageRatio: 0,
    });
    expect(summary.accounts[0]?.estimatedCostUsd).toBeUndefined();
  });

  test("classifies mixed total-only attempts as unpriced and invalid totals as unmetered", () => {
    const attempt = (
      ordinal: number,
      overrides: Partial<NonNullable<PersistedUsageEntry["attempts"]>[number]> = {},
    ) => ({
      ordinal,
      provider: "openai",
      model: "image_gen",
      adapter: "openai-responses",
      status: 200,
      durationMs: 10,
      sendCount: 1,
      recoveryKinds: [],
      usageStatus: "reported" as const,
      ...overrides,
    });
    const mixed = summarizeUsage([
      entry({
        ts: NOW,
        requestId: "mixed-total-only-attempt",
        usageStatus: "unreported",
        attempts: [
          attempt(1, { totalTokens: 10 }),
          attempt(2, { status: 503, usageStatus: "unreported" }),
        ],
      }),
    ], "today", NOW);
    expect(mixed.models[0]).toMatchObject({
      requests: 1,
      attemptCount: 2,
      measuredRequests: 1,
      measuredAttempts: 1,
      measuredTotalTokens: 10,
      totalTokens: 10,
    });
    expect(mixed.summary).toMatchObject({
      requests: 1,
      attemptCount: 2,
      pricedRequests: 0,
      unpricedRequests: 1,
      unmeteredRequests: 0,
    });
    expect(mixed.apps[0]).toMatchObject({
      requests: 1,
      measuredRequests: 0,
      pricedRequests: 0,
      unpricedRequests: 1,
    });

    const malformed = summarizeUsage([
      entry({
        ts: NOW,
        requestId: "mixed-invalid-total-attempt",
        usageStatus: "unreported",
        attempts: [
          attempt(1, { totalTokens: -1 }),
          attempt(2, { status: 503, usageStatus: "unreported" }),
        ],
      }),
    ], "today", NOW);
    expect(malformed.summary).toMatchObject({
      requests: 1,
      attemptCount: 2,
      measuredRequests: 0,
      pricedRequests: 0,
      unpricedRequests: 0,
      unmeteredRequests: 1,
    });
  });

  test("counts estimated totals and skips a measured status with no defined total", () => {
    const summary = summarizeUsage([
      entry({
        ts: NOW - 1,
        requestId: "estimated",
        usageStatus: "estimated",
        usage: { inputTokens: 9, outputTokens: 4, estimated: true },
        totalTokens: 13,
      }),
      entry({ ts: NOW, requestId: "missing-total", usageStatus: "reported" }),
    ], "today", NOW);
    expect(dayModel(summary, "2026-06-28")).toMatchObject({
      requests: 2,
      attemptCount: 2,
      measuredAttempts: 1,
      totalTokens: 13,
    });
  });

  test("reports a measured subtotal separately from recorded unreported attributions", () => {
    const summary = summarizeUsage([
      entry({
        ts: NOW - 2,
        requestId: "measured",
        provider: "openai",
        model: "image_gen",
        accountLogLabel: "pabcdef",
        usageStatus: "reported",
        usage: { inputTokens: 10, outputTokens: 5 },
        totalTokens: 15,
      }),
      entry({
        ts: NOW - 1,
        requestId: "unreported-count",
        provider: "openai",
        model: "image_gen",
        accountLogLabel: "pabcdef",
        usageStatus: "unreported",
        totalTokens: 7,
      }),
    ], "today", NOW);
    expect(dayModel(summary, "2026-06-28", "image_gen")).toMatchObject({
      requests: 2,
      measuredAttempts: 1,
      measuredTotalTokens: 15,
      totalTokens: 22,
    });
    expect(summary.models[0]).toMatchObject({
      attemptCount: 2,
      measuredAttempts: 1,
      measuredTotalTokens: 15,
      totalTokens: 22,
    });
    expect(summary.providers[0]).toMatchObject({
      attemptCount: 2,
      measuredAttempts: 1,
      measuredTotalTokens: 15,
      totalTokens: 22,
    });
  });

  test("excludes malformed historical total-only values while retaining request counts", () => {
    const cases: Array<[number, string]> = [
      [-1, "negative"],
      [1.5, "fraction"],
      [Number.MAX_SAFE_INTEGER + 1, "unsafe"],
    ];
    for (const [value, label] of cases) {
      const normalized = normalizePersistedUsageRow({
        requestId: `invalid-${label}`,
        timestamp: NOW,
        provider: `provider-${label}`,
        model: `invalid-${label}`,
        status: 200,
        durationMs: 10,
        accountLogLabel: "pabcdef",
        usageStatus: "reported",
        totalTokens: value,
      })!;
      expect(normalized.totalTokens).toBe(value);
      const summary = summarizeUsage([
        entry({
          ts: NOW - 1,
          requestId: `valid-${label}`,
          provider: `provider-${label}`,
          model: `valid-${label}`,
          accountLogLabel: "pabcdef",
          usageStatus: "reported",
          totalTokens: 10,
        }),
        normalized,
      ], "today", NOW);

      expect(summary.summary).toMatchObject({
        requests: 2,
        attemptCount: 2,
        measuredRequests: 1,
        reportedRequests: 2,
        totalTokens: 10,
      });
      expect(summary.days.find(day => day.date === "2026-06-28")).toMatchObject({
        requests: 2,
        measuredRequests: 1,
        reportedRequests: 2,
        totalTokens: 10,
      });
      expect(summary.models.find(row => row.model === `valid-${label}`)).toMatchObject({
        requests: 1,
        attemptCount: 1,
        measuredAttempts: 1,
        totalTokens: 10,
      });
      expect(summary.models.find(row => row.model === `invalid-${label}`)).toMatchObject({
        requests: 1,
        attemptCount: 1,
        measuredAttempts: 0,
        measuredRequests: 0,
        reportedRequests: 1,
        totalTokens: 0,
      });
      expect(summary.providers.find(row => row.provider === `provider-${label}`)).toMatchObject({
        requests: 2,
        attemptCount: 2,
        measuredAttempts: 1,
        measuredRequests: 1,
        reportedRequests: 2,
        totalTokens: 10,
      });
      expect(summary.accounts[0]).toMatchObject({
        requests: 2,
        attemptCount: 2,
        measuredAttempts: 1,
        unmeteredAttempts: 1,
        totalTokens: 10,
      });
    }
  });

  test("keeps a valid measured attempt beside a malformed one in row-unique breakdowns", () => {
    const validAttempt = {
      ordinal: 1 as const,
      provider: "openai",
      model: "shared-image",
      adapter: "openai-responses",
      status: 200,
      durationMs: 10,
      sendCount: 1,
      recoveryKinds: [],
      usageStatus: "reported" as const,
      usage: { inputTokens: 8, outputTokens: 2 },
      totalTokens: 10,
    };
    const invalidAttempt = {
      ...validAttempt,
      ordinal: 2 as const,
      usage: undefined,
      totalTokens: -1,
    };
    const summary = createUsageSummaryAccumulator({ mode: "row-unique" });
    summary.add(entry({
      ts: NOW, requestId: "row-unique-malformed", provider: "combo", model: "combo/shared-image",
      accountLogLabel: "pabcdef", usageStatus: "reported", attempts: [validAttempt, invalidAttempt],
    }));
    const result = summary.summarize("today", NOW);
    expect(result.models[0]).toMatchObject({
      provider: "openai", model: "shared-image", requests: 1, attemptCount: 2,
      measuredRequests: 1, reportedRequests: 1, totalTokens: 10,
    });
    expect(result.providers[0]).toMatchObject({
      provider: "openai", requests: 1, attemptCount: 2,
      measuredRequests: 1, reportedRequests: 1, totalTokens: 10,
    });
  });

  test("counts retried attempts without inflating the logical request count", () => {
    const summary = summarizeUsage([
      entry({
        ts: NOW,
        requestId: "retry-request",
        usageStatus: "unreported",
        totalTokens: 0,
        attempts: [
          {
            ordinal: 1,
            provider: "openai",
            model: "image_gen",
            adapter: "openai-responses",
            status: 503,
            durationMs: 5,
            sendCount: 1,
            recoveryKinds: [],
            usageStatus: "unreported",
          },
          {
            ordinal: 2,
            provider: "openai",
            model: "image_gen",
            adapter: "openai-responses",
            status: 200,
            durationMs: 7,
            sendCount: 1,
            recoveryKinds: [],
            usageStatus: "reported",
            usage: { inputTokens: 0, outputTokens: 0 },
            totalTokens: 0,
          },
        ],
      }),
    ], "today", NOW);
    expect(dayModel(summary, "2026-06-28")).toMatchObject({
      requests: 1,
      attemptCount: 2,
      measuredAttempts: 1,
      totalTokens: 0,
    });
    expect(summary.models[0]).toMatchObject({
      requests: 1,
      attemptCount: 2,
      measuredAttempts: 1,
      totalTokens: 0,
    });
  });

  test("merges coverage across days, surfaces, clones, and filtered projections", () => {
    const entries: PersistedUsageEntry[] = [
      entry({ ts: NOW - 86_400_000, requestId: "day-1", usageStatus: "reported", totalTokens: 12 }),
      entry({
        ts: NOW - 2,
        requestId: "day-2-zero",
        usageStatus: "reported",
        usage: { inputTokens: 0, outputTokens: 0 },
        totalTokens: 0,
      }),
      entry({ ts: NOW - 1, requestId: "day-2-missing", usageStatus: "unreported" }),
      entry({
        ts: NOW - 1,
        requestId: "claude-surface",
        surface: "claude",
        usageStatus: "reported",
        usage: { inputTokens: 3, outputTokens: 1 },
        totalTokens: 4,
      }),
    ];
    const accumulator = createUsageSummaryAccumulator();
    for (const row of entries) accumulator.add(row);
    const clone = accumulator.clone();
    clone.add(entry({
      ts: NOW,
      requestId: "clone-only",
      usageStatus: "reported",
      usage: { inputTokens: 0, outputTokens: 0 },
      totalTokens: 0,
    }));
    const [summary, cloned] = [accumulator.summarize("all", NOW), clone.summarize("all", NOW)];
    expect(dayModel(summary, "2026-06-27")).toMatchObject({
      attemptCount: 1,
      measuredAttempts: 1,
      totalTokens: 12,
    });
    expect(dayModel(summary, "2026-06-28")).toMatchObject({
      attemptCount: 3,
      measuredAttempts: 2,
      totalTokens: 4,
    });
    expect(summary.summary).toMatchObject({
      requests: 4,
      attemptCount: 4,
      measuredRequests: 3,
      reportedRequests: 3,
      unreportedRequests: 1,
      totalTokens: 16,
    });
    expect(summary.models[0]).toMatchObject({
      requests: 4,
      attemptCount: 4,
      measuredAttempts: 3,
      totalTokens: 16,
    });
    expect(summary.providers[0]).toMatchObject({
      requests: 4,
      attemptCount: 4,
      measuredAttempts: 3,
      totalTokens: 16,
    });
    expect(cloned.models[0]).toMatchObject({
      requests: 5,
      attemptCount: 5,
      measuredAttempts: 4,
      totalTokens: 16,
    });

    const projected = projectUsageSummary(summary, { provider: "openai" }, entries);
    expect(projected.models[0]).toMatchObject({
      requests: 4,
      attemptCount: 4,
      measuredAttempts: 3,
      totalTokens: 16,
    });
    expect(USAGE_SUMMARY_SHAPE_VERSION).toBe(2);
  });
});
