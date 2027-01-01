/** A request with too many attempts for one ledger row keeps its totals and says what is missing. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeRequestHistoryIndex, queryRequestHistory } from "../../src/routing/history/indexer";
import { computeEntryCost } from "../../src/usage/entry-cost";
import { USAGE_LEDGER_MAX_ROW_BYTES } from "../../src/usage/ledger-layout";
import { appendUsageEntry, readUsageEntries, resetUsageReadCacheForTests, usageLogPath, type PersistedUsageAttempt, type PersistedUsageEntry } from "../../src/usage/log";
import { normalizeUsageEntryForTest } from "../../src/usage/log-normalize";
import { createUsageSummaryAccumulator, usageAttributions } from "../../src/usage/summary";
import { dayCountForAllRange } from "../../src/usage/summary-contract";
import { summarizeUsage } from "../helpers/usage-summary";
import { requestLogEntryFromPersistedUsage } from "../../src/server/request-log";
import { costResult } from "../../src/server/management/request-log-metrics";
import { requestLogDto } from "../../src/server/management/request-log-dto";
import { createJevStatsAccumulator, normalizePersistedJevDecision } from "../../src/usage/jev-stats";
import { aggregateTelemetryEntriesForDay } from "../../src/telemetry/aggregate";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home = "";
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-ledger-row-"));
  process.env.OPENCODEX_HOME = home;
  resetUsageReadCacheForTests();
  closeRequestHistoryIndex();
});

afterEach(() => {
  closeRequestHistoryIndex();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

const NOW = 1_790_000_000_000;
const PAID = { inputTokens: 1_000, outputTokens: 200 };
const attempt = (ordinal: number, overrides: Partial<PersistedUsageAttempt> = {}): PersistedUsageAttempt => ({
  ordinal, provider: "openai", model: "gpt-5.5", adapter: "openai-responses", status: 503, durationMs: 10, sendCount: 1,
  recoveryKinds: [], usageStatus: "unreported", ...overrides,
});
const paid = (ordinal: number, overrides: Partial<PersistedUsageAttempt> = {}) =>
  attempt(ordinal, { status: 200, usageStatus: "reported", usage: PAID, totalTokens: 1_200, ...overrides });

function request(attempts: PersistedUsageAttempt[]): PersistedUsageEntry {
  const measured = attempts.filter(leg => leg.usage).length;
  return {
    requestId: "big", timestamp: NOW, provider: "openai", model: "gpt-5.5", status: 200, durationMs: 50, usageStatus: "reported",
    usage: { inputTokens: PAID.inputTokens * measured, outputTokens: PAID.outputTokens * measured }, totalTokens: 1_200 * measured,
    attempts,
  };
}

function stored(entry: PersistedUsageEntry): PersistedUsageEntry {
  appendUsageEntry(entry);
  expect(statSync(usageLogPath()).size).toBeLessThanOrEqual(USAGE_LEDGER_MAX_ROW_BYTES + 1);
  return readUsageEntries()[0]!;
}
const totals = (entry: PersistedUsageEntry) => summarizeUsage([entry], "all", NOW).summary;

test("a normal row is written as before", () => {
  const row = stored(request([attempt(1), paid(2)]));
  expect([row.attempts!.length, row.droppedAttempts, row.attemptNormalizationDropped]).toEqual([2, undefined, undefined]);
});

test("dropped attempts are counted, and every total stays that of the full request", async () => {
  const attempts = [
    paid(1),
    ...Array.from({ length: 9_000 }, (_, index) => attempt(index + 2, index % 3 === 0 ? { model: "gpt-5.4", sendCount: 2 } : {})),
    paid(9_002),
    attempt(9_003, { provider: "anthropic", model: "claude-opus-4-8", adapter: "anthropic" }),
    paid(9_004),
  ];
  const full = request(attempts);
  expect(JSON.stringify(full).length).toBeGreaterThan(USAGE_LEDGER_MAX_ROW_BYTES);
  const row = stored(full);

  const dropped = row.droppedAttempts!.reduce((sum, group) => sum + group.count, 0);
  expect(dropped).toBeGreaterThan(1_000);
  expect(row.attempts!.length + dropped).toBe(9_004);
  const sends = (legs: readonly PersistedUsageAttempt[]) => legs.reduce((sum, leg) => sum + leg.sendCount, 0);
  expect(sends(row.attempts!) + row.droppedAttempts!.reduce((sum, group) => sum + group.sends, 0)).toBe(sends(attempts));
  expect(row.droppedAttempts!.some(group => group.costUnknown)).toBe(false);
  expect(row.attempts!.filter(leg => leg.usage).map(leg => leg.ordinal)).toEqual([1, 9_002, 9_004]);
  expect(new Set(row.attempts!.map(leg => `${leg.provider}/${leg.model}`)).size).toBe(3);

  expect(computeEntryCost(row).costTotal).toBeGreaterThan(0);
  expect(computeEntryCost(row).costTotal).toBe(computeEntryCost(full).costTotal);
  expect(totals(row)).toEqual(totals(full));
  expect(totals(row).attemptCount).toBe(9_004);
  // Logs and request history say what is missing and give the same cost answer as for the full list.
  const shown = requestLogDto(requestLogEntryFromPersistedUsage(row));
  expect(shown.droppedAttempts).toEqual(row.droppedAttempts);
  expect(costResult(requestLogEntryFromPersistedUsage(row))).toEqual(costResult(requestLogEntryFromPersistedUsage(full)));
  // The model breakdown, and a filter by one model.
  const byModel = (entry: PersistedUsageEntry) => summarizeUsage([entry], "all", NOW).models.map(model => [model.provider, model.model, model.requests, model.totalTokens]);
  expect(byModel(row)).toEqual(byModel(full));
  const filtered = (entry: PersistedUsageEntry) => {
    const accumulator = createUsageSummaryAccumulator({ filter: { provider: "openai", model: "gpt-5.4" } });
    accumulator.add(entry);
    return accumulator.summarize("all", NOW).summary;
  };
  expect(filtered(row)).toEqual(filtered(full));
  expect(filtered(row).attemptCount).toBe(3_000);
  expect((await queryRequestHistory({ fallback: true }, undefined, 10)).rows).toHaveLength(1);
});

test("combo statistics count the dropped attempts too", () => {
  const jevDecision = normalizePersistedJevDecision({ version: 1, comboId: "smart", selected: { provider: "openai", model: "gpt-5.5", effort: "high" }, gate: "apply", latencyMs: 20 })!;
  expect(jevDecision).toBeDefined();
  const attempts = [...Array.from({ length: 9_000 }, (_, index) => attempt(index + 1, index % 2 ? { model: "gpt-5.4" } : {})), paid(9_001)];
  const full: PersistedUsageEntry = { ...request(attempts), provider: "combo", model: "combo/smart", jevDecision };
  const row = stored(full);
  expect(row.droppedAttempts!.length).toBeGreaterThan(0);
  const jev = (entry: PersistedUsageEntry) => {
    const accumulator = createJevStatsAccumulator();
    accumulator.add(entry);
    return accumulator.summarize("all", NOW);
  };
  expect(jev(row)).toEqual(jev(full));
  const day = new Date(NOW).toISOString().slice(0, 10);
  expect(aggregateTelemetryEntriesForDay(day, [row])).toEqual(aggregateTelemetryEntriesForDay(day, [full]));

  // The statistics cut very long names, for dropped attempts as for the others.
  const model = "m".repeat(513);
  const long: PersistedUsageEntry = { ...full, jevDecision: { ...jevDecision, selected: { ...jevDecision.selected, model: model.slice(0, 512) } }, attempts: attempts.map(leg => ({ ...leg, model })) };
  rmSync(usageLogPath());
  resetUsageReadCacheForTests();
  const shortened = stored(long);
  expect(shortened.droppedAttempts!.length).toBeGreaterThan(0);
  expect(jev(shortened)).toEqual(jev(long));
});

test("paid combo attempts keep their tokens in telemetry when they are dropped", () => {
  const full: PersistedUsageEntry = { ...request(Array.from({ length: 9_000 }, (_, index) => paid(index + 1))), provider: "combo", model: "combo/smart" };
  const row = stored(full);
  expect(row.droppedAttempts!.length).toBeGreaterThan(0);
  const day = new Date(NOW).toISOString().slice(0, 10);
  expect(aggregateTelemetryEntriesForDay(day, [row])).toEqual(aggregateTelemetryEntriesForDay(day, [full]));
});

test("a damaged count of dropped attempts does not stop the request history", async () => {
  const row = { requestId: "r", timestamp: NOW, provider: "openai", model: "gpt-5.5", status: 200, durationMs: 1, usageStatus: "unreported", droppedAttempts: {} };
  writeFileSync(usageLogPath(), JSON.stringify(row) + "\n" + JSON.stringify({ ...row, requestId: "next", droppedAttempts: [null, { provider: "a" }] }) + "\n");
  expect((await queryRequestHistory({}, undefined, 10)).rows.map(({ requestId }) => requestId).sort()).toEqual(["next", "r"]);
});

test("if paid attempts have to go, the cost is unknown instead of too low", () => {
  const full = request(Array.from({ length: 9_000 }, (_, index) => paid(index + 1)));
  expect(computeEntryCost(full).isPriced).toBe(true);
  const row = stored(full);
  expect(row.droppedAttempts).toEqual([{ provider: "openai", model: "gpt-5.5", count: 9_000 - row.attempts!.length, sends: 9_000 - row.attempts!.length, costUnknown: true }]);
  // The breakdowns say the same as the total instead of showing the price of what is left.
  for (const mode of ["exact", "row-unique"] as const) {
    const accumulator = createUsageSummaryAccumulator({ mode });
    accumulator.add(row);
    const { summary, models, providers } = accumulator.summarize("all", NOW);
    for (const part of [summary, ...models, ...providers]) expect(part).toMatchObject({ pricedRequests: 0, unpricedRequests: 1 });
  }
  expect(computeEntryCost(row).isPriced).toBe(false);
  const { totalTokens, attemptCount, unpricedRequests } = totals(row);
  expect({ totalTokens, attemptCount, unpricedRequests }).toEqual({ totalTokens: 1_200 * 9_000, attemptCount: 9_000, unpricedRequests: 1 });
});

/** What every filter and breakdown says about one request, without its price. */
const reports = (entry: PersistedUsageEntry) => {
  const views = [{}, { apiKeyId: "key-a" }, { provider: "openai" }, { provider: "openai", model: "gpt-5.4" }, { provider: "anthropic" }].map(filter => {
    const accumulator = createUsageSummaryAccumulator({ filter });
    accumulator.add(entry);
    const { summary, models, providers, accounts } = accumulator.summarize("all", NOW);
    return { filter, summary, models, providers, accounts };
  });
  return JSON.parse(JSON.stringify(views, (key, value) => /cost|price/i.test(key) ? undefined : value));
};

test("if paid attempts have to go, tokens and attempts stay exact for every filter and breakdown", () => {
  const cached = { ...PAID, cachedInputTokens: 600, cacheReadInputTokens: 600, cacheCreationInputTokens: 50, reasoningOutputTokens: 20 };
  const kinds: Array<Partial<PersistedUsageAttempt>> = [
    { accountLogLabel: "main" }, { accountLogLabel: "pool-1", usage: cached }, { model: "gpt-5.4" }, { model: "gpt-5.4", totalTokens: 1_500 },
    { provider: "anthropic", model: "claude-opus-4-8", adapter: "anthropic", usage: { ...cached, estimated: true }, usageStatus: "estimated" },
    { usage: undefined, totalTokens: undefined, usageStatus: "unreported", status: 200 }, { durationMs: 0 },
    { usage: { ...PAID, totalTokens: 1_400 }, totalTokens: 1_400 }, { usage: { ...PAID, cachedInputTokens: 300, cacheCreationInputTokens: 100 } },
  ];
  const attempts = Array.from({ length: 9_000 }, (_, index) => {
    const leg = paid(index + 1, { durationMs: 1_000 + index % 5, ...kinds[index % kinds.length] });
    if (leg.usage === undefined) { delete leg.usage; delete leg.totalTokens; }
    return leg;
  });
  const measured = attempts.filter(leg => leg.usage);
  const sum = (pick: (leg: PersistedUsageAttempt) => number) => measured.reduce((total, leg) => total + pick(leg), 0);
  const full: PersistedUsageEntry = {
    ...request(attempts), apiKeyId: "key-a", usage: { inputTokens: sum(leg => leg.usage!.inputTokens), outputTokens: sum(leg => leg.usage!.outputTokens) },
    totalTokens: sum(leg => leg.totalTokens!),
  };
  const row = stored(full);
  expect(row.droppedAttempts!.some(group => group.costUnknown)).toBe(true);
  expect(row.droppedAttempts!.some(group => group.missing)).toBe(false);
  const compactReports = reports(row);
  const fullReports = reports(full);
  const coverage = (views: typeof compactReports) => views.map((view: { summary: { breakdownRequests: number; nonReadInputRequests: number; nonReadInputTokens: number } }) => {
    const { breakdownRequests, nonReadInputRequests, nonReadInputTokens } = view.summary;
    return { breakdownRequests, nonReadInputRequests, nonReadInputTokens };
  });
  // Folding shares the normalization-loss marker, so the new full-breakdown coverage is conservative.
  expect(coverage(compactReports)).toEqual(Array.from({ length: 5 }, () => ({ breakdownRequests: 0, nonReadInputRequests: 0, nonReadInputTokens: 0 })));
  expect(coverage(fullReports)).toEqual([
    { breakdownRequests: 0, nonReadInputRequests: 0, nonReadInputTokens: 0 },
    { breakdownRequests: 0, nonReadInputRequests: 0, nonReadInputTokens: 0 },
    { breakdownRequests: 0, nonReadInputRequests: 0, nonReadInputTokens: 0 },
    { breakdownRequests: 1, nonReadInputRequests: 0, nonReadInputTokens: 0 },
    { breakdownRequests: 1, nonReadInputRequests: 1, nonReadInputTokens: 400_000 },
  ]);
  const originalFields = (views: typeof compactReports) => views.map((view: { summary: Record<string, unknown> }) => {
    const { breakdownRequests: _breakdown, nonReadInputRequests: _requests, nonReadInputTokens: _tokens, ...summary } = view.summary;
    return { ...view, summary };
  });
  expect(originalFields(compactReports)).toEqual(originalFields(fullReports));
  // One whose speed cannot be measured only ever stands for others like it.
  const durations = new Map(attempts.map(leg => [leg.ordinal, leg.durationMs]));
  for (const leg of row.attempts!) if (leg.merged && durations.get(leg.ordinal) === 0) expect(leg.merged.durationMs).toBe(0);
  // Its tokens belong to many attempts, so a price for them would be made up.
  const folded = row.attempts!.find(leg => leg.merged && leg.usage)!;
  expect(folded.durationMs).toBeLessThan(1_010);
  const shown = requestLogDto(requestLogEntryFromPersistedUsage(row)).attempts!.find(leg => leg.ordinal === folded.ordinal)!;
  expect(shown.displayMetrics.cost.kind).toBe("unavailable");
  for (const filter of [{ apiKeyId: "key-a" }, { provider: "openai", model: "gpt-5.4" }]) {
    const accumulator = createUsageSummaryAccumulator({ filter });
    accumulator.add(row);
    expect(accumulator.summarize("all", NOW).summary.unpricedRequests).toBe(1);
  }
  const accounts = summarizeUsage([row], "all", NOW).accounts!;
  expect(accounts.length).toBeGreaterThan(1);
  for (const account of accounts) expect(account.priceCoverageRatio).toBeLessThan(0.5);
  const day = new Date(NOW).toISOString().slice(0, 10);
  expect(aggregateTelemetryEntriesForDay(day, [row])).toEqual(aggregateTelemetryEntriesForDay(day, [full]));
});

test("a total that cannot be complete is marked for every filter", () => {
  // More targets than one row can name, so some leave no attempt behind that could carry their tokens.
  const attempts = Array.from({ length: 6_000 }, (_, index) => paid(index + 1, { provider: "p" + index % 2, model: "model-" + index }));
  const row = stored({ ...request(attempts), apiKeyId: "key-a" });
  const lost = row.droppedAttempts!.filter(group => group.missing);
  expect(lost.length).toBeGreaterThan(100);
  const summary = (filter: Parameters<typeof createUsageSummaryAccumulator>[0] extends infer O ? O extends { filter?: infer F } ? F : never : never) => {
    const accumulator = createUsageSummaryAccumulator({ filter });
    accumulator.add(row);
    return accumulator.summarize("all", NOW).summary;
  };
  for (const filter of [{ apiKeyId: "key-a" }, { provider: lost[0]!.provider }, { provider: lost[0]!.provider, model: lost[0]!.model }]) {
    const { requests, measuredRequests, unreportedRequests, pricedRequests } = summary(filter);
    expect([filter, requests, measuredRequests, unreportedRequests, pricedRequests]).toEqual([filter, 1, 0, 1, 0]);
  }
  // A target that is still whole is not marked, and the request itself keeps its own total.
  const whole = row.attempts!.at(-1)!;
  expect(summary({ provider: whole.provider, model: whole.model })).toMatchObject({ requests: 1, measuredRequests: 1, totalTokens: 1_200 });
  expect(totals(row)).toMatchObject({ requests: 1, measuredRequests: 1, totalTokens: 1_200 * 6_000, attemptCount: 6_000 });
});

test("a filter by a target without any stored attempt counts every one of them, and no sends of others", () => {
  const row = normalizeUsageEntryForTest({
    ...request([paid(9), paid(10)]), spend: { sends: 14, settled: 14, unresolved: 0 },
    droppedAttempts: [
      { provider: "p0", model: "model-a", count: 2, sends: 2, costUnknown: true, missing: 2 },
      { provider: "p0", model: "model-b", count: 3, sends: 3, costUnknown: true, missing: 3 },
    ],
  });
  expect(row.spend).toBeDefined();
  for (const mode of ["exact", "row-unique"] as const) {
    const report = (filter?: { provider: string }) => {
      const accumulator = createUsageSummaryAccumulator({ mode, ...(filter ? { filter } : {}) });
      accumulator.add(row);
      return accumulator.summarize("all", NOW);
    };
    const models = (filter?: { provider: string }) => report(filter).models.map(model => [model.model, model.attemptCount, model.totalTokens]).toSorted();
    expect(models({ provider: "p0" })).toEqual([["model-a", 2, 0], ["model-b", 3, 0]]);
    expect(report({ provider: "p0" }).summary).toMatchObject({ requests: 1, attemptCount: 5, measuredRequests: 0, unreportedRequests: 1 });
    expect(report({ provider: "p0" }).summary.sends ?? 0).toBe(0);
    expect(models()).toEqual([["gpt-5.5", 2, 2_400], ["model-a", 2, 0], ["model-b", 3, 0]]);
    // The spend record is about the whole request, so only the whole request may show it.
    expect(report().summary.sends).toBe(14);
    expect(report({ provider: "openai" }).summary.sends ?? 0).toBe(0);
  }
});

test("a row with tokens but no attempts keeps them, whatever it says is missing", () => {
  // OpenCodex always keeps the last attempt, so only an edited row looks like this.
  const row = normalizeUsageEntryForTest({
    ...request([]), usage: { inputTokens: 100, outputTokens: 50 }, totalTokens: 150,
    droppedAttempts: [{ provider: "anthropic", model: "claude-opus-4-8", count: 1, sends: 1, missing: 1 }],
  });
  expect(usageAttributions(row).map(({ provider, model, usage }) => [provider, model, usage?.inputTokens])).toEqual([["openai", "gpt-5.5", 100]]);
  const { summary, models } = summarizeUsage([row], "all", NOW);
  expect([summary.totalTokens, models.map(model => [model.provider, model.totalTokens])]).toEqual([150, [["openai", 150]]]);
});

test("a stored count that makes no sense is ignored", () => {
  const broken = { ...request([paid(1)]), droppedAttempts: [{ provider: "a", model: "m", count: -1, sends: 0 }, "x", { provider: "a", model: "m", count: 2, sends: 3, extra: "y" }] };
  expect(stored(broken as unknown as PersistedUsageEntry).droppedAttempts).toEqual([{ provider: "a", model: "m", count: 2, sends: 3 }]);
});

test.each(["no output first", "no duration first"] as const)("attempts without a measurable speed do not become one together (%s)", order => {
  const kinds = [{ usage: { inputTokens: 1_000, outputTokens: 0 }, totalTokens: 1_000, durationMs: 100 }, { durationMs: 0 }];
  if (order === "no duration first") kinds.reverse();
  const entry = request(Array.from({ length: 9_000 }, (_, index) => paid(index + 1, kinds[index % 2])));
  const row = stored(entry);
  expect(row.droppedAttempts).toBeDefined();
  const speeds = (value: PersistedUsageEntry) => {
    const { summary, models, providers } = summarizeUsage([value], "all", NOW);
    return [summary, ...models, ...providers].map(({ throughputSamples, throughputOutputTokens, throughputDurationMs }) => [throughputSamples ?? 0, throughputOutputTokens ?? 0, throughputDurationMs ?? 0]);
  };
  expect(speeds(row)).toEqual(speeds(entry));
  expect(speeds(row)[0]).toEqual([0, 0, 0]);
});

test("all-range history has one bucket per local calendar day, including daylight saving changes", () => {
  const dates = (oldest: Date, now: Date) => {
    const entry = { requestId: "r", timestamp: oldest.getTime(), provider: "openai", model: "gpt-5.5", status: 200, durationMs: 1, usageStatus: "reported", totalTokens: 2 } satisfies PersistedUsageEntry;
    return summarizeUsage([entry], "all", now.getTime()).days.map(row => row.date);
  };
  expect(dates(new Date(2027, 0, 1, 12), new Date(2027, 0, 1, 13))).toEqual(["2027-01-01"]);
  expect(dates(new Date(2027, 0, 1, 23, 59), new Date(2027, 0, 2, 0, 1))).toEqual(["2027-01-01", "2027-01-02"]);
  // Timestamps outside the Date range, as a damaged log row can hold them.
  expect(dayCountForAllRange(-8_640_000_000_000_001, NOW)).toBe(366);
  expect(dayCountForAllRange(8_640_000_000_000_001, NOW)).toBe(1);
  const previousTimeZone = process.env.TZ;
  process.env.TZ = "America/New_York";
  try {
    // The zone must be in effect, or the two checks below would not cross a clock change.
    expect(new Date(2026, 2, 7).getTimezoneOffset() - new Date(2026, 2, 9).getTimezoneOffset()).toBe(60);
    expect(new Date(2026, 9, 31).getTimezoneOffset() - new Date(2026, 10, 2).getTimezoneOffset()).toBe(-60);
    expect(dates(new Date(2026, 2, 7, 23, 59), new Date(2026, 2, 9, 0, 1))).toEqual(["2026-03-07", "2026-03-08", "2026-03-09"]);
    expect(dates(new Date(2026, 9, 31, 23, 59), new Date(2026, 10, 2, 0, 1))).toEqual(["2026-10-31", "2026-11-01", "2026-11-02"]);
  } finally {
    if (previousTimeZone === undefined) delete process.env.TZ;
    else process.env.TZ = previousTimeZone;
  }
});
