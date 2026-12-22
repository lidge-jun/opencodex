/** A request with too many attempts for one ledger row keeps its totals and says what is missing. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeRequestHistoryIndex, queryRequestHistory } from "../../src/routing/history/indexer";
import { computeEntryCost } from "../../src/usage/entry-cost";
import { USAGE_LEDGER_MAX_ROW_BYTES } from "../../src/usage/ledger-layout";
import { appendUsageEntry, readUsageEntries, resetUsageReadCacheForTests, usageLogPath, type PersistedUsageAttempt, type PersistedUsageEntry } from "../../src/usage/log";
import { createUsageSummaryAccumulator, summarizeUsage } from "../../src/usage/summary";
import { requestLogEntryFromPersistedUsage } from "../../src/server/request-log";
import { costResult, requestLogDto } from "../../src/server/management/shared";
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
  // Every paid attempt and the newest of each target are still there.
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
});

test("if paid attempts have to go, the cost is unknown instead of too low", () => {
  const full = request(Array.from({ length: 9_000 }, (_, index) => paid(index + 1)));
  expect(computeEntryCost(full).isPriced).toBe(true);
  const row = stored(full);
  expect(row.droppedAttempts).toEqual([{ provider: "openai", model: "gpt-5.5", count: 9_000 - row.attempts!.length, sends: 9_000 - row.attempts!.length, costUnknown: true }]);
  expect(computeEntryCost(row).isPriced).toBe(false);
  const { totalTokens, attemptCount, unpricedRequests } = totals(row);
  expect({ totalTokens, attemptCount, unpricedRequests }).toEqual({ totalTokens: 1_200 * 9_000, attemptCount: 9_000, unpricedRequests: 1 });
});

test("a stored count that makes no sense is ignored", () => {
  const broken = { ...request([paid(1)]), droppedAttempts: [{ provider: "a", model: "m", count: -1, sends: 0 }, "x", { provider: "a", model: "m", count: 2, sends: 3, extra: "y" }] };
  expect(stored(broken as unknown as PersistedUsageEntry).droppedAttempts).toEqual([{ provider: "a", model: "m", count: 2, sends: 3 }]);
});
