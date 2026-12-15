import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chooseJevPacedTier, forecastJevPacingWindow, jevPacedTierForAccount, JEV_PACING_CEILING_PERCENT,
  type JevPacingCurrentWindow,
} from "../../src/combos/jev-quota-pacing";
import {
  flushJevPacingHistory, JEV_PACING_HISTORY_FILENAME, JEV_PACING_HISTORY_LIMITS, loadJevPacingHistory, noteJevPacingSend,
  jevPacingModelKey, readJevPacingHistory, readJevPacingSeries,
  recordJevPacingWindows, replaceJevPacingRoster, resetJevPacingHistoryForTests, settleJevPacingHistoryPersistenceForTests,
  type JevPacingPoint, type JevPacingTierRank,
} from "../../src/combos/jev-quota-pacing-history";
import { deactivateJevQuotaActivation, reconcileJevQuotaActivation } from "../../src/combos/jev-quota-activation";
import { notifyCodexStoreLoaded, notifyMainRosterChanged, publishDecisionAccountQuota } from "../../src/lib/decision-quota-sink";
import {
  hardenSecretDirAsync, resetHardenedStateForTests, setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests, setPlatformForTests,
} from "../../src/lib/windows-secret-acl";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import type { CodexAccountCredentialRecord, OcxConfig } from "../../src/types";

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 7, 12);

/** Evenly spaced same-period points ending at `end`, rising linearly from `from` to `to` percent. */
function ramp(resetAt: number, end: number, spanMs: number, from: number, to: number, count = 13, tier?: JevPacingTierRank): JevPacingPoint[] {
  return Array.from({ length: count }, (_, index) => ({
    at: end - spanMs + spanMs * index / (count - 1),
    percent: from + (to - from) * index / (count - 1),
    resetAt,
    ...(tier !== undefined && index > 0 ? { tier } : {}),
  }));
}
const reading = (window: string, percent: number, resetAt: number | undefined, observedAt = NOW): JevPacingCurrentWindow =>
  ({ window, percent, observedAt, ...(resetAt !== undefined ? { resetAt } : {}) });

describe("JEV quota pacing forecast", () => {
  const weeklyReset = NOW + 3 * DAY;

  test("a zero reserve still requires some unused subscription quota", () => {
    const choose = (percent: number) => chooseJevPacedTier({
      windows: [reading("weekly", percent, weeklyReset)],
      series: { weekly: ramp(weeklyReset, NOW, DAY, percent, percent) },
      permitted: ["fast", "ultrafast"], ceilingPercent: 100, now: NOW,
    });
    expect(choose(99)).toMatchObject({ tier: "ultrafast", reason: "sustainable" });
    expect(choose(100)).toMatchObject({ tier: "standard", reason: "no_sustainable_accelerated_tier" });
  });

  test("picks the fastest permitted tier a light account sustains, and never one outside the permission", () => {
    // 1% over the last day with three days left: 20 + 8 x 3 = 44% even at the Ultrafast planning factor.
    const series = { weekly: ramp(weeklyReset, NOW, DAY, 19, 20) };
    const windows = [reading("weekly", 20, weeklyReset)];
    expect(chooseJevPacedTier({ windows, series, permitted: ["fast", "ultrafast"], now: NOW })).toMatchObject({ tier: "ultrafast", reason: "sustainable" });
    expect(chooseJevPacedTier({ windows, series, permitted: ["fast"], now: NOW }).tier).toBe("fast");
    expect(chooseJevPacedTier({ windows, series, permitted: ["ultrafast"], now: NOW }).tier).toBe("ultrafast");
    expect(chooseJevPacedTier({ windows, series, permitted: [], now: NOW })).toMatchObject({ tier: "standard", reason: "no_permitted_tier" });
  });

  test("a tier is chosen only while its forecast stays under the ceiling", () => {
    // 5% a day, three days left: standard 35%, Fast 20 + 45 = 65%, Ultrafast 20 + 120 = 140%.
    const series = { weekly: ramp(weeklyReset, NOW, DAY, 15, 20) };
    const choice = chooseJevPacedTier({ windows: [reading("weekly", 20, weeklyReset)], series, permitted: ["fast", "ultrafast"], now: NOW });
    expect(choice.tier).toBe("fast");
    expect(choice.forecasts[0]!.projected.standard).toBeCloseTo(35, 5);
    expect(choice.forecasts[0]!.projected.fast).toBeCloseTo(65, 5);
    expect(choice.forecasts[0]!.projected.ultrafast).toBeGreaterThan(JEV_PACING_CEILING_PERCENT);
    // An Ultrafast-only permission cannot fall back to a Fast it was never granted.
    expect(chooseJevPacedTier({ windows: [reading("weekly", 20, weeklyReset)], series, permitted: ["ultrafast"], now: NOW }))
      .toMatchObject({ tier: "standard", reason: "no_sustainable_accelerated_tier" });
  });

  test("an account already burning past its reset stays at standard", () => {
    // 49% used with 5.2 days left after burning about 27% a day.
    const reset = NOW + 5.2 * DAY;
    const series = { weekly: ramp(reset, NOW, 1.8 * DAY, 0.5, 49, 40) };
    expect(chooseJevPacedTier({ windows: [reading("weekly", 49, reset)], series, permitted: ["fast", "ultrafast"], now: NOW }))
      .toMatchObject({ tier: "standard", reason: "no_sustainable_accelerated_tier" });
  });

  test("history that is missing or too short is standard", () => {
    const windows = [reading("weekly", 5, weeklyReset)];
    expect(chooseJevPacedTier({ windows, series: undefined, permitted: ["fast"], now: NOW })).toMatchObject({ tier: "standard", reason: "insufficient_history" });
    // Five hours is under the six-hour weekly minimum.
    expect(chooseJevPacedTier({ windows, series: { weekly: ramp(weeklyReset, NOW, 5 * HOUR, 5, 5) }, permitted: ["fast"], now: NOW }).reason).toBe("insufficient_history");
    // Two points are not a trend, however far apart.
    expect(chooseJevPacedTier({ windows, series: { weekly: ramp(weeklyReset, NOW - HOUR, DAY, 5, 5, 2).slice(0, 1) }, permitted: ["fast"], now: NOW }).reason).toBe("insufficient_history");
    expect(chooseJevPacedTier({ windows: undefined, series: undefined, permitted: ["fast"], now: NOW }).reason).toBe("unknown_account");
    expect(chooseJevPacedTier({ windows: [], series: undefined, permitted: ["fast"], now: NOW }).reason).toBe("no_current_window");
  });

  test("every window must sustain the tier", () => {
    const shortReset = NOW + 4 * HOUR;
    const calmWeekly = ramp(weeklyReset, NOW, DAY, 19, 20);
    const calmShort = ramp(shortReset, NOW, HOUR, 4.9, 5, 7);
    const busyShort = ramp(shortReset, NOW, HOUR, 5, 15, 7); // 10% an hour, four hours left
    const windows = (short: number) => [reading("weekly", 20, weeklyReset), reading("5h", short, shortReset)];
    expect(chooseJevPacedTier({ windows: windows(5), series: { weekly: calmWeekly, "5h": calmShort }, permitted: ["fast", "ultrafast"], now: NOW }).tier).toBe("ultrafast");
    const busy = chooseJevPacedTier({ windows: windows(15), series: { weekly: calmWeekly, "5h": busyShort }, permitted: ["fast", "ultrafast"], now: NOW });
    expect(busy.tier).toBe("standard");
    expect(busy.forecasts.find(row => row.window === "weekly")!.projected.ultrafast).toBeLessThan(JEV_PACING_CEILING_PERCENT);
    // The short window's history alone is missing: the account is unknown, not half-known.
    expect(chooseJevPacedTier({ windows: windows(5), series: { weekly: calmWeekly }, permitted: ["fast"], now: NOW }).reason).toBe("insufficient_history");
  });

  test("a stale, reset-less or vanished window is standard even when another window is fresh and calm", () => {
    const shortReset = NOW + 4 * HOUR;
    const series = { weekly: ramp(weeklyReset, NOW, DAY, 19, 20), "5h": ramp(shortReset, NOW, HOUR, 4.9, 5, 7) };
    const short = reading("5h", 5, shortReset);
    expect(chooseJevPacedTier({ windows: [reading("weekly", 20, weeklyReset, NOW - 31 * MIN), short], series, permitted: ["fast"], now: NOW }))
      .toMatchObject({ tier: "standard", reason: "stale_window" });
    expect(chooseJevPacedTier({ windows: [reading("weekly", 20, undefined), short], series, permitted: ["fast"], now: NOW }).reason).toBe("window_without_reset");
    expect(chooseJevPacedTier({ windows: [reading("weekly", 20, NOW - 1), short], series, permitted: ["fast"], now: NOW }).reason).toBe("window_without_reset");
    // The weekly window was observed in a period that is still running, but the reading no longer lists it.
    expect(chooseJevPacedTier({ windows: [short], series, permitted: ["fast"], now: NOW })).toMatchObject({ tier: "standard", reason: "missing_window" });
    // Once that stored period has ended, the window is simply gone.
    const ended = { ...series, weekly: ramp(NOW - HOUR, NOW - 2 * HOUR, DAY, 19, 20) };
    expect(chooseJevPacedTier({ windows: [short], series: ended, permitted: ["fast"], now: NOW }).tier).toBe("fast");
  });

  test("only the current reset period counts: an older period cannot stand in for missing history", () => {
    const previous = ramp(NOW - 2 * HOUR, NOW - 3 * HOUR, 4 * DAY, 0, 1, 40);
    const current = [{ at: NOW - HOUR, percent: 0, resetAt: weeklyReset }, { at: NOW, percent: 1, resetAt: weeklyReset }];
    const windows = [reading("weekly", 1, weeklyReset)];
    expect(chooseJevPacedTier({ windows, series: { weekly: [...previous, ...current] }, permitted: ["fast"], now: NOW }).reason).toBe("insufficient_history");
    // With enough current-period history the older period is still ignored, not averaged in.
    const enough = ramp(weeklyReset, NOW, 12 * HOUR, 0, 30);
    const forecast = forecastJevPacingWindow("weekly", { percent: 30, resetAt: weeklyReset, observedAt: NOW }, [...previous, ...enough], NOW)!;
    expect(forecast.spanMs).toBe(12 * HOUR);
    expect(forecast.projected.standard).toBeCloseTo(30 + 30 / 12 * 72, 5);
  });

  test("a cached reading still projects from the time it was observed through reset", () => {
    const reset = NOW + 30 * MIN;
    const series = { "5h": ramp(reset, NOW, 30 * MIN, 20, 80, 3, 1) };
    const windows = [reading("5h", 80, reset)];
    for (const elapsed of [0, 29 * MIN]) {
      const choice = chooseJevPacedTier({ windows, series, permitted: ["fast"], now: NOW + elapsed });
      expect(choice.forecasts[0]!.resetsInMs).toBe(30 * MIN - elapsed);
      expect(choice.forecasts[0]!.projected.fast).toBeCloseTo(140, 5);
      expect(choice.tier).toBe("standard");
    }
  });

  test("a reading that drops inside a period restarts the verifiable history", () => {
    const before = ramp(weeklyReset, NOW - 2 * HOUR, DAY, 30, 40);
    const after = ramp(weeklyReset, NOW, HOUR, 10, 10, 4);
    expect(forecastJevPacingWindow("weekly", { percent: 10, resetAt: weeklyReset, observedAt: NOW }, [...before, ...after], NOW)).toBeUndefined();
  });

  test("a recent burst counts even when the long average is calm", () => {
    const shortReset = NOW + 2 * HOUR;
    // Flat for two and a half hours, then 12% in the last half hour: 4.8%/h on average, 24%/h recently.
    const series = [...ramp(shortReset, NOW - 30 * MIN, 2 * HOUR, 10, 10, 9), { at: NOW - 15 * MIN, percent: 16, resetAt: shortReset }, { at: NOW, percent: 22, resetAt: shortReset }];
    const forecast = forecastJevPacingWindow("5h", { percent: 22, resetAt: shortReset, observedAt: NOW }, series, NOW)!;
    expect(forecast.projected.standard).toBeCloseTo(22 + 24 * 2, 5);
    expect(chooseJevPacedTier({ windows: [reading("5h", 22, shortReset)], series: { "5h": series }, permitted: ["fast"], now: NOW }).tier).toBe("standard");
  });

  test("the current reading is part of the history even before a point is stored for it", () => {
    const stored = ramp(weeklyReset, NOW - 10 * MIN, DAY, 19, 20);
    const forecast = forecastJevPacingWindow("weekly", { percent: 26, resetAt: weeklyReset, observedAt: NOW }, stored, NOW)!;
    expect(forecast.usedPercent).toBe(26);
    // 7% over a day and ten minutes on average, but 6% in the latest eighteen hours' worth of points.
    expect(forecast.projected.standard).toBeGreaterThan(26 + 7 * 3 * 0.99);
  });

  test("measured same-tier consumption replaces the planning factor, and the observed rate is never reduced", () => {
    // 10% a day with three days left: 20 + 30 = 50% as observed.
    const windows = [reading("weekly", 20, weeklyReset)];
    const unlabelled = forecastJevPacingWindow("weekly", { percent: 20, resetAt: weeklyReset, observedAt: NOW }, ramp(weeklyReset, NOW, DAY, 10, 20), NOW)!;
    expect(unlabelled.projected.standard).toBeCloseTo(50, 5);
    expect(unlabelled.projected.fast).toBeCloseTo(110, 5);
    expect(chooseJevPacedTier({ windows, series: { weekly: ramp(weeklyReset, NOW, DAY, 10, 20) }, permitted: ["fast", "ultrafast"], now: NOW }).tier).toBe("standard");
    // The same consumption, all of it observed while only Fast was being sent.
    const measured = ramp(weeklyReset, NOW, DAY, 10, 20, 13, 1);
    const fast = forecastJevPacingWindow("weekly", { percent: 20, resetAt: weeklyReset, observedAt: NOW }, measured, NOW)!;
    expect(fast.projected.fast).toBeCloseTo(50, 5);
    expect(fast.projected.standard).toBeCloseTo(50, 5); // not discounted for having been Fast
    expect(fast.projected.ultrafast).toBeCloseTo(20 + 30 * 8, 5); // Fast evidence says nothing about Ultrafast
    expect(chooseJevPacedTier({ windows, series: { weekly: measured }, permitted: ["fast", "ultrafast"], now: NOW }).tier).toBe("fast");
    // Consumption measured at Ultrafast is at least what Fast would have cost.
    const ultra = forecastJevPacingWindow("weekly", { percent: 20, resetAt: weeklyReset, observedAt: NOW }, ramp(weeklyReset, NOW, DAY, 10, 20, 13, 2), NOW)!;
    expect(ultra.projected.fast).toBeCloseTo(50, 5);
    expect(ultra.projected.ultrafast).toBeCloseTo(50, 5);
  });
});

describe("JEV quota pacing history", () => {
  let home = "";
  const previousHome = process.env.OPENCODEX_HOME;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ocx-jev-pacing-"));
    process.env.OPENCODEX_HOME = home;
    resetJevPacingHistoryForTests();
  });
  afterEach(async () => {
    deactivateJevQuotaActivation();
    await settleJevPacingHistoryPersistenceForTests();
    resetJevPacingHistoryForTests();
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    removeTreeWithRetry(home);
  });
  const reset = NOW + 3 * DAY;
  const weekly = (percent: number, observedAt: number, resetAt = reset) => [{ window: "weekly" as const, percent, observedAt, resetAt }];

  const astra62 = "gpt-6.2-astra", astra63 = "gpt-6.3-astra";
  const end = NOW + 8 * HOUR;
  function modelHistory(intervals: { model?: string; tier: JevPacingTierRank; delta: number; other?: string }[]) {
    replaceJevPacingRoster("codex", [{ id: "a", lineage: "lineage-a", generation: 1 }]);
    let at = NOW - 3 * intervals.length * HOUR;
    let used = 60 - intervals.reduce((sum, row) => sum + row.delta, 0);
    const sample = () => recordJevPacingWindows("codex", "a", 1, weekly(used, at, end), at);
    recordJevPacingWindows("codex", "a", 1, weekly(used, at - HOUR, end), at - HOUR);
    sample();
    for (const { model, tier, delta, other } of intervals) {
      noteJevPacingSend("codex", "a", tier, at + HOUR, { generation: 1 }, model);
      if (other) noteJevPacingSend("codex", "a", tier, at + 2 * HOUR, { generation: 1 }, other);
      used += delta;
      at += 3 * HOUR;
      sample();
    }
    return (modelId: string) => chooseJevPacedTier({ now: NOW, modelId, windows: weekly(60, NOW, end),
      series: readJevPacingSeries("codex", "a"), permitted: ["fast"] });
  }

  test.each([
    [astra63, 0, "fast", 92], [astra63, 1, "fast", 76],
    [astra62, 0, "standard", 108], [astra62, 1, "fast", 76],
    [astra63 + "-custom", 0, "standard", 108],
  ] as const)("uses %s tier %i only for the matching model across reload", async (model, tier, expected, fast) => {
    const choose = modelHistory(Array.from({ length: 3 }, () => ({ model, tier, delta: 6 })));
    const check = () => {
      const same = choose(model);
      expect(same.tier).toBe(expected);
      expect(same.forecasts[0]!.projected).toMatchObject({ standard: 76, fast });
      expect(choose(model === astra63 ? astra62 : astra63)).toMatchObject({ tier: "standard", reason: "insufficient_history" });
    };
    check();
    flushJevPacingHistory();
    await settleJevPacingHistoryPersistenceForTests();
    expect(readFileSync(join(home, JEV_PACING_HISTORY_FILENAME), "utf8")).not.toContain(model);
    loadJevPacingHistory(NOW);
    check();
  });

  test("separated matching intervals count without diluting a costlier model on a quiet account", () => {
    const choose = modelHistory([
      { model: astra62, tier: 0, delta: 9 }, { model: astra63, tier: 1, delta: 0.6 },
      { model: astra62, tier: 0, delta: 9 }, { model: astra63, tier: 1, delta: 0.6 },
    ]);
    expect(choose(astra62).forecasts[0]!.projected.fast).toBeCloseTo(132);
    expect(choose(astra62).tier).toBe("standard");
    expect(choose(astra63).forecasts[0]!.projected.fast).toBeGreaterThanOrEqual(choose(astra63).forecasts[0]!.projected.standard);
  });

  function weeklyChoice(modelId: string, samples: [hoursAgo: number, percent: number, model?: string][]) {
    const resetAt = NOW + 3 * DAY;
    const points: JevPacingPoint[] = samples.map(([hoursAgo, percent, model]) => ({
      at: NOW - hoursAgo * HOUR, percent, resetAt,
      ...(model ? { tier: 0 as const, modelKey: jevPacingModelKey(model) } : {}),
    }));
    return chooseJevPacedTier({ now: NOW, modelId, permitted: ["fast"], series: { weekly: points },
      windows: weekly(points.at(-1)!.percent, NOW, resetAt) });
  }

  test("unchanged readings without sends add no usage to the model forecast", () => {
    // 4 points over a day at Standard, then 3 days left at twice the rate for Fast.
    const choice = weeklyChoice(astra63, [[24, 36], [20, 38, astra63], [16, 40, astra63], [10, 40], [4, 40], [0, 40]]);
    expect(choice.tier).toBe("fast");
    expect(choice.forecasts[0]!.projected).toMatchObject({ standard: 52, fast: 64 });
    const quiet = weeklyChoice(astra63, [[32, 36], [28, 38, astra63], [24, 40, astra63], [18, 40], [0, 40]]);
    expect(quiet.tier).toBe("fast");
    expect(quiet.forecasts[0]!.projected.fast).toBeCloseTo(58);
  });

  test("older matching activity does not authorize Fast when recent consumption is all on another model", () => {
    const older: [number, number, string?][] = [[95, 17.45], [92, 17.6, astra62], [89, 17.75, astra62],
      [72, 22, astra63], [48, 28, astra63], [24, 34, astra63]];
    expect(weeklyChoice(astra62, [...older, [0, 40, astra63]]))
      .toMatchObject({ tier: "standard", reason: "insufficient_history" });
    // The label on the first point of the recent slice describes the preceding interval.
    const anchor: [number, number, string] = [18, 34.3, astra62];
    expect(weeklyChoice(astra62, [...older, anchor, [0, 38.8, astra63]]).reason).toBe("insufficient_history");
    expect(weeklyChoice(astra62, [...older, anchor, [3, 38.05, astra63], [0, 38.05, astra62]]).reason).toBe("insufficient_history");
    expect(weeklyChoice(astra62, [...older, anchor, [3, 38.05, astra63], [0, 38.2, astra62]]).tier).toBe("fast");
  });

  test("mixed, unscoped and unverified sends cannot complete a model's minimum span", () => {
    const choose = modelHistory([
      { model: astra63, tier: 1, delta: 1 }, { model: astra63, other: astra62, tier: 1, delta: 1 },
      { tier: 1, delta: 1 }, { model: astra63, other: " ", tier: 1, delta: 1 },
    ]);
    for (const model of [astra62, astra63]) {
      expect(choose(model)).toMatchObject({ tier: "standard", reason: "insufficient_history" });
    }
  });

  test("a matching weekly trend cannot cover a short window with legacy or other-model Fast labels", () => {
    modelHistory([{ model: astra63, tier: 0, delta: 6 }, { model: astra63, tier: 0, delta: 6 }]);
    const resetAt = NOW + HOUR;
    const choose = (model?: string, minutes = 30) => {
      const short = ramp(resetAt, NOW, minutes * MIN, 10, 12, 3, 1)
        .map(point => ({ ...point, modelKey: jevPacingModelKey(model) }));
      return chooseJevPacedTier({ now: NOW, modelId: astra63, permitted: ["fast"],
        windows: [...weekly(60, NOW, end), reading("5h", 12, resetAt)],
        series: { ...readJevPacingSeries("codex", "a"), "5h": short } });
    };
    for (const result of [choose(), choose(astra62), choose(astra63, 29)]) {
      expect(result).toMatchObject({ tier: "standard", reason: "insufficient_history" });
    }
    expect(choose(astra63)).toMatchObject({ tier: "fast", reason: "sustainable" });
  });

  test("a roster withdrawal persists on the next debounce even without another sample", async () => {
    const account = { id: "a", lineage: "lineage-a", generation: 1 };
    replaceJevPacingRoster("codex", [account]);
    recordJevPacingWindows("codex", "a", 1, weekly(10, NOW), NOW);
    flushJevPacingHistory();
    const firstWrite = settleJevPacingHistoryPersistenceForTests();
    await firstWrite;
    const accounts = () => Object.keys(JSON.parse(readFileSync(join(home, JEV_PACING_HISTORY_FILENAME), "utf8")).accounts);
    expect(accounts()).toHaveLength(1);
    jest.useFakeTimers();
    try {
      replaceJevPacingRoster("codex", [{ ...account, generation: 2 }]);
      jest.advanceTimersByTime(JEV_PACING_HISTORY_LIMITS.flushDelayMs);
      expect(settleJevPacingHistoryPersistenceForTests()).toBe(firstWrite);
      replaceJevPacingRoster("codex", []);
      jest.advanceTimersByTime(JEV_PACING_HISTORY_LIMITS.flushDelayMs);
    } finally { jest.useRealTimers(); }
    await settleJevPacingHistoryPersistenceForTests();
    expect(accounts()).toEqual([]);
  });

  test("switching config roots flushes pending history only to its original directory", async () => {
    const other = mkdtempSync(join(home, "other-"));
    const config = { autoSpeed: { enabled: true } } as OcxConfig;
    const activate = (dir: string) => {
      process.env.OPENCODEX_HOME = dir;
      reconcileJevQuotaActivation(config);
      notifyMainRosterChanged(() => ({ generation: 1, usable: true, lineage: "main-lineage" }));
    };
    const now = Date.now();
    activate(home);
    publishDecisionAccountQuota("codex-main", "__main__", 1, weekly(17, now, now + DAY), false);
    activate(other);
    await settleJevPacingHistoryPersistenceForTests();
    expect(existsSync(join(other, JEV_PACING_HISTORY_FILENAME))).toBe(false);
    expect(readJevPacingSeries("codex-main", "__main__")).toBeUndefined();
    expect(existsSync(join(home, JEV_PACING_HISTORY_FILENAME))).toBe(true);
    publishDecisionAccountQuota("codex-main", "__main__", 1, weekly(83, now, now + DAY), false);
    activate(home);
    await settleJevPacingHistoryPersistenceForTests();
    expect(readJevPacingSeries("codex-main", "__main__")?.weekly?.at(-1)?.percent).toBe(17);
    activate(other);
    expect(readJevPacingSeries("codex-main", "__main__")?.weekly?.at(-1)?.percent).toBe(83);
  });

  test("a root reactivated during ACL admission reads its latest pending snapshot", async () => {
    const other = mkdtempSync(join(home, "other-"));
    const account = { id: "a", lineage: "account-a", generation: 1 };
    const open = (dir: string) => {
      process.env.OPENCODEX_HOME = dir;
      loadJevPacingHistory(NOW);
      replaceJevPacingRoster("codex", [account]);
    };
    const record = (percent: number, minutesAgo: number) =>
      recordJevPacingWindows("codex", "a", 1, weekly(percent, NOW - minutesAgo * MIN), NOW);
    const current = () => readJevPacingSeries("codex", "a")?.weekly?.at(-1)?.percent;
    open(home);
    record(10, 60);
    flushJevPacingHistory();
    await settleJevPacingHistoryPersistenceForTests();
    const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const ok = { success: true, exitCode: 0, timedOut: false, stdout: "" };
    resetHardenedStateForTests();
    setPlatformForTests("win32");
    setIcaclsRunnerForTests(() => ok);
    setAsyncIcaclsRunnerForTests(async () => { started.resolve(); await resume.promise; return ok; });
    const blocked = hardenSecretDirAsync(home, { required: true });
    try {
      await started.promise;
      record(30, 40);
      open(other);
      expect(current()).toBeUndefined();
      open(home);
      expect(current()).toBe(30);
      record(50, 20);
      open(other);
      open(home);
      expect(current()).toBe(50);
      record(70, 0);
    } finally {
      resume.resolve();
      try { await blocked; await settleJevPacingHistoryPersistenceForTests(); }
      finally {
        setAsyncIcaclsRunnerForTests(null);
        setIcaclsRunnerForTests(null);
        setPlatformForTests(null);
        resetHardenedStateForTests();
      }
    }
    expect(current()).toBe(70);
    expect(JSON.parse(readFileSync(join(home, JEV_PACING_HISTORY_FILENAME), "utf8"))
      .accounts["codex\0a"].series.weekly.at(-1).percent).toBe(50);
    replaceJevPacingRoster("codex", [{ ...account, lineage: "different" }]);
    expect(current()).toBeUndefined();
  });

  test("only a usable window can evict a full roster's oldest account", () => {
    const rows = Array.from({ length: JEV_PACING_HISTORY_LIMITS.accounts + 1 }, (_, i) =>
      ({ id: String(i), lineage: `account-${i}`, generation: 1 }));
    replaceJevPacingRoster("codex", rows);
    for (const [i, row] of rows.slice(0, -1).entries()) {
      recordJevPacingWindows("codex", row.id, 1, weekly(10, NOW - HOUR + i), NOW);
    }
    const next = rows.at(-1)!.id;
    noteJevPacingSend("codex", next, 1, NOW);
    recordJevPacingWindows("codex", next, 1, [reading("weekly", 15, undefined)], NOW);
    recordJevPacingWindows("codex", next, 1, weekly(15, NOW, NOW - 1), NOW);
    recordJevPacingWindows("codex", next, 1, weekly(15, NOW, NOW), NOW);
    recordJevPacingWindows("codex", next, 1, weekly(15, NOW - 2 * MIN, NOW - MIN), NOW);
    expect(readJevPacingSeries("codex", "0")?.weekly).toHaveLength(1);
    expect(readJevPacingSeries("codex", next)).toBeUndefined();
    recordJevPacingWindows("codex", next, 1, weekly(15, NOW), NOW);
    expect(readJevPacingSeries("codex", "0")).toBeUndefined();
    expect(readJevPacingSeries("codex", next)?.weekly).toHaveLength(1);
  });

  test("a resetless drop breaks only its own trend, including after a restart", async () => {
    replaceJevPacingRoster("codex", [{ id: "a", lineage: "lineage-a", generation: 1 }]);
    const record = (row: JevPacingCurrentWindow) => recordJevPacingWindows("codex", "a", 1, [row], NOW);
    const series = () => readJevPacingSeries("codex", "a");
    for (const hours of [8, 4]) record(reading("weekly", 40, reset, NOW - hours * HOUR));
    record(reading("5h", 10, NOW + HOUR));
    record(reading("weekly", 35, undefined, NOW - 5 * HOUR));
    record(reading("weekly", 40, undefined, NOW - HOUR));
    expect(series()?.weekly).toHaveLength(2);
    flushJevPacingHistory();
    await settleJevPacingHistoryPersistenceForTests();
    record(reading("weekly", 35, undefined, NOW - 20 * MIN));
    flushJevPacingHistory();
    await settleJevPacingHistoryPersistenceForTests();
    loadJevPacingHistory(NOW);
    expect(series()?.["5h"]).toHaveLength(1);
    record(reading("weekly", 41, reset));
    expect(series()?.weekly).toEqual([{ at: NOW, percent: 41, resetAt: reset }]);
    expect(chooseJevPacedTier({ windows: weekly(41, NOW), series: { weekly: series()?.weekly }, permitted: ["fast"], now: NOW }))
      .toMatchObject({ tier: "standard", reason: "insufficient_history" });
  });

  for (const dropAgo of [15, 20]) test(`a resetless drop ${dropAgo} minutes ago preserves a missing window until reset`, async () => {
    const now = Date.now(), weeklyReset = now + 10 * MIN, shortReset = now + HOUR;
    const account = { provider: "codex-main" as const, id: "__main__" };
    reconcileJevQuotaActivation({ port: 0, defaultProvider: "openai", providers: {}, autoSpeed: { enabled: true } });
    notifyMainRosterChanged(() => ({ generation: 1, usable: true, lineage: "main-lineage" }));
    const publish = (row: Parameters<typeof publishDecisionAccountQuota>[3][number], partial = true) =>
      publishDecisionAccountQuota(account.provider, account.id, 1, [row], partial);
    const choose = (at = now) => jevPacedTierForAccount(account, ["fast"], at);
    const series = () => readJevPacingSeries(account.provider, account.id);
    for (const ago of [480, 240, 20]) publish({ window: "weekly", percent: 40, resetAt: weeklyReset, observedAt: now - ago * MIN });
    for (const ago of [120, 60]) publish({ window: "5h", percent: 10, resetAt: shortReset, observedAt: now - ago * MIN });
    publish({ window: "weekly", percent: 35, observedAt: now - dropAgo * MIN });
    expect(series()?.weekly).toBeUndefined();
    publish({ window: "5h", percent: 10, resetAt: shortReset, observedAt: now }, false);
    expect(choose()).toMatchObject({ tier: "standard", reason: "missing_window" });
    flushJevPacingHistory();
    await settleJevPacingHistoryPersistenceForTests();
    loadJevPacingHistory(now);
    expect(series()?.weekly).toBeUndefined();
    expect(choose()).toMatchObject({ tier: "standard", reason: "missing_window" });
    expect(choose(weeklyReset).tier).toBe("fast");
    // A delayed pre-break point cannot re-anchor the window, even after the snapshot omitted it.
    publish({ window: "weekly", percent: 40, resetAt: weeklyReset, observedAt: now - 25 * MIN });
    expect(series()?.weekly).toBeUndefined();
    publish({ window: "weekly", percent: 46, resetAt: weeklyReset, observedAt: now });
    expect(series()?.weekly).toEqual([{ at: now, percent: 46, resetAt: weeklyReset }]);
    expect(choose()).toMatchObject({ tier: "standard", reason: "insufficient_history" });
  });

  test.each([5, 20])("a same-millisecond conflict at %i percent restarts only the affected trend", percent => {
    replaceJevPacingRoster("codex", [{ id: "a", lineage: "lineage-a", generation: 1 }]);
    for (const ago of [8, 4, 0, 0]) recordJevPacingWindows("codex", "a", 1, weekly(10, NOW - ago * HOUR), NOW);
    const series = () => readJevPacingSeries("codex", "a");
    const decide = (used: number, now = NOW) =>
      chooseJevPacedTier({ windows: weekly(used, now), series: { weekly: series()?.weekly }, permitted: ["fast"], now });
    expect(series()?.weekly).toHaveLength(3);
    expect(decide(10).tier).toBe("fast");
    expect(decide(percent)).toMatchObject({ tier: "standard", reason: "insufficient_history" });
    const short = reading("5h", 7, NOW + HOUR);
    recordJevPacingWindows("codex", "a", 1, [short], NOW);
    noteJevPacingSend("codex", "a", 1, NOW - MIN);
    recordJevPacingWindows("codex", "a", 1, weekly(percent, NOW), NOW);
    expect(series()?.weekly).toEqual([{ at: NOW, percent, resetAt: reset }]);
    expect(series()?.["5h"]).toEqual([{ at: NOW, percent: 7, resetAt: NOW + HOUR }]);
    const next = NOW + 10 * MIN;
    recordJevPacingWindows("codex", "a", 1, weekly(21, next), next);
    expect(decide(21, next)).toMatchObject({ tier: "standard", reason: "insufficient_history" });
    expect(series()?.weekly).toHaveLength(2);
  });

  test("a late window crossing a pruned send cannot be labelled Fast-only", () => {
    const at = (minute: number) => NOW + minute * MIN;
    replaceJevPacingRoster("codex", [{ id: "a", lineage: "lineage-a", generation: 1 }]);
    noteJevPacingSend("codex", "a", 0, at(0));
    noteJevPacingSend("codex", "a", 0, at(60));
    recordJevPacingWindows("codex", "a", 1, [reading("5h", 10, at(300), at(100))], at(100));
    noteJevPacingSend("codex", "a", 1, at(115));
    recordJevPacingWindows("codex", "a", 1, weekly(10, at(65)), at(115));
    recordJevPacingWindows("codex", "a", 1, weekly(11, at(130)), at(130));
    expect(readJevPacingSeries("codex", "a")?.weekly?.map(point => point.tier)).toEqual([undefined, undefined]);
    noteJevPacingSend("codex", "a", 1, at(145));
    recordJevPacingWindows("codex", "a", 1, weekly(12, at(160)), at(160));
    expect(readJevPacingSeries("codex", "a")?.weekly?.at(-1)?.tier).toBe(1);
  });

  test.each([
    { earlier: 0, overflow: false, tier: 0 },
    { earlier: 1, overflow: false, tier: 1 },
    { earlier: 0, overflow: true, tier: undefined },
    { earlier: 1, overflow: true, tier: 1 },
  ])("the 15-minute carry includes its boundary after pruning ($earlier ms earlier, overflow $overflow)", ({ earlier, overflow, tier }) => {
    replaceJevPacingRoster("codex", [{ id: "a", lineage: "lineage-a", generation: 1 }]);
    const from = NOW - 4 * HOUR, end = NOW + DAY;
    const record = (at: number, percent: number) => recordJevPacingWindows("codex", "a", 1, weekly(percent, at, end), at);
    record(NOW - 8 * HOUR, 10);
    noteJevPacingSend("codex", "a", 0, from - 15 * MIN - earlier);
    record(from, 10);
    for (let i = 0; i < (overflow ? JEV_PACING_HISTORY_LIMITS.sends : 1); i++) {
      noteJevPacingSend("codex", "a", 1, from + 30_000);
    }
    record(from + MIN, 15);
    record(from + 2 * MIN, 20); // Replace the thinned tail after pruning its send list.
    record(NOW, 20);
    const series = readJevPacingSeries("codex", "a");
    expect(series?.weekly?.at(-2)?.tier).toBe(tier);
    const choice = chooseJevPacedTier({ windows: weekly(20, NOW, end), series, permitted: ["fast"], now: NOW });
    expect(choice.forecasts[0]?.projected.fast).toBeCloseTo(earlier ? 50 : 110, 5);
    expect(choice.tier).toBe(earlier ? "fast" : "standard");
  });

  test("accounts are isolated, and a sample needs a registered account at the listed generation", () => {
    replaceJevPacingRoster("codex", [{ id: "a", lineage: "lineage-a", generation: 1 }, { id: "b", lineage: "lineage-b", generation: 7 }]);
    recordJevPacingWindows("codex", "a", 1, weekly(10, NOW - HOUR), NOW);
    recordJevPacingWindows("codex", "a", 2, weekly(90, NOW - 30 * MIN), NOW); // a credential the roster does not list
    recordJevPacingWindows("codex", "c", 1, weekly(50, NOW - HOUR), NOW); // never registered
    recordJevPacingWindows("codex-main", "a", 1, weekly(70, NOW - HOUR), NOW); // another provider's id space
    recordJevPacingWindows("codex", "b", 7, weekly(30, NOW - HOUR), NOW);
    expect(readJevPacingSeries("codex", "a")?.weekly).toEqual([{ at: NOW - HOUR, percent: 10, resetAt: reset }]);
    expect(readJevPacingSeries("codex", "b")?.weekly).toEqual([{ at: NOW - HOUR, percent: 30, resetAt: reset }]);
    expect(readJevPacingSeries("codex", "c")).toBeUndefined();
    expect(readJevPacingSeries("codex-main", "a")).toBeUndefined();
  });

  test("history survives a credential refresh of the same account and never crosses to a different one", () => {
    replaceJevPacingRoster("codex", [{ id: "a", lineage: "lineage-a", generation: 1 }]);
    recordJevPacingWindows("codex", "a", 1, weekly(10, NOW - HOUR), NOW);
    replaceJevPacingRoster("codex", [{ id: "a", lineage: "lineage-a", generation: 2 }]);
    recordJevPacingWindows("codex", "a", 2, weekly(11, NOW - 30 * MIN), NOW);
    expect(readJevPacingSeries("codex", "a")?.weekly).toHaveLength(2);
    // The same id now names another ChatGPT account.
    replaceJevPacingRoster("codex", [{ id: "a", lineage: "lineage-other", generation: 3 }]);
    expect(readJevPacingSeries("codex", "a")).toBeUndefined();
    recordJevPacingWindows("codex", "a", 3, weekly(80, NOW - MIN), NOW);
    expect(readJevPacingSeries("codex", "a")?.weekly).toEqual([{ at: NOW - MIN, percent: 80, resetAt: reset }]);
    // An account without a lineage, or one that left the roster, has no history at all.
    replaceJevPacingRoster("codex", [{ id: "a", generation: 3 }]);
    expect(readJevPacingSeries("codex", "a")).toBeUndefined();
  });

  test("a drop inside the thinning interval restarts only the affected history before forecasting", () => {
    replaceJevPacingRoster("codex", [{ id: "a", lineage: "lineage-a", generation: 1 }]);
    const resetAt = NOW + HOUR;
    const short = { window: "5h", percent: 12, observedAt: NOW - 2 * MIN, resetAt: NOW - MIN };
    recordJevPacingWindows("codex", "a", 1, [short, ...weekly(22, NOW - 8 * HOUR - 2 * MIN, resetAt)], NOW);
    recordJevPacingWindows("codex", "a", 1, weekly(30, NOW - 2 * MIN, resetAt), NOW);
    recordJevPacingWindows("codex", "a", 1, weekly(40, NOW - MIN, resetAt), NOW);
    const windows = weekly(35, NOW, resetAt);
    recordJevPacingWindows("codex", "a", 1, windows, NOW);
    const series = readJevPacingSeries("codex", "a")!;
    expect(chooseJevPacedTier({ windows, series, permitted: ["fast"], now: NOW }))
      .toMatchObject({ tier: "standard", reason: "insufficient_history" });
    expect(series.weekly).toEqual([{ at: NOW, percent: 35, resetAt }]);
    expect(series["5h"]).toEqual([{ at: short.observedAt, percent: 12, resetAt: short.resetAt }]);
  });

  test("more frequent readings cannot discard sends since another window's first point", () => {
    replaceJevPacingRoster("codex", [{ id: "a", lineage: "lineage-a", generation: 1 }]);
    noteJevPacingSend("codex", "a", 0, NOW - 3 * HOUR);
    recordJevPacingWindows("codex", "a", 1, weekly(10, NOW - 2 * HOUR), NOW);
    noteJevPacingSend("codex", "a", 0, NOW - 100 * MIN);
    for (const ago of [90, 60, 30]) {
      recordJevPacingWindows("codex", "a", 1, [{ window: "5h", observedAt: NOW - ago * MIN, percent: 20, resetAt: NOW + HOUR }], NOW);
    }
    noteJevPacingSend("codex", "a", 1, NOW - 10 * MIN);
    recordJevPacingWindows("codex", "a", 1, weekly(20, NOW), NOW);
    expect(readJevPacingSeries("codex", "a")!.weekly!.at(-1)?.tier).toBe(0);
  });

  test("readings are thinned to one point per resolution step plus the newest", () => {
    replaceJevPacingRoster("codex-main", [{ id: "__main__", lineage: "main", generation: 1 }]);
    for (let minute = 60; minute >= 0; minute--) recordJevPacingWindows("codex-main", "__main__", 1, weekly(60 - minute, NOW - minute * MIN), NOW);
    const points = readJevPacingSeries("codex-main", "__main__")!.weekly!;
    expect(points.length).toBeLessThanOrEqual(8);
    expect(points[0]).toMatchObject({ at: NOW - HOUR, percent: 0 });
    expect(points.at(-1)).toMatchObject({ at: NOW, percent: 60 });
    // Out-of-order and reset-less readings are not history.
    recordJevPacingWindows("codex-main", "__main__", 1, weekly(5, NOW - 30 * MIN), NOW);
    recordJevPacingWindows("codex-main", "__main__", 1, [{ window: "weekly", percent: 61, observedAt: NOW }], NOW);
    expect(readJevPacingSeries("codex-main", "__main__")!.weekly!.at(-1)).toMatchObject({ at: NOW, percent: 60 });
  });

  test("an interval is labelled with the slowest tier sent while it accumulated, or left unlabelled", () => {
    replaceJevPacingRoster("codex", [{ id: "a", lineage: "lineage-a", generation: 1 }]);
    const at = (hours: number) => NOW - 10 * HOUR + hours * HOUR;
    noteJevPacingSend("codex", "a", 0, at(0) - HOUR); // creates the bucket well before the first interval
    recordJevPacingWindows("codex", "a", 1, weekly(1, at(0)), NOW);
    noteJevPacingSend("codex", "a", 1, at(0.5));
    recordJevPacingWindows("codex", "a", 1, weekly(2, at(1)), NOW); // only Fast
    noteJevPacingSend("codex", "a", 2, at(1.5));
    noteJevPacingSend("codex", "a", 1, at(1.6));
    recordJevPacingWindows("codex", "a", 1, weekly(3, at(2)), NOW); // Ultrafast and Fast: Fast
    recordJevPacingWindows("codex", "a", 1, weekly(4, at(3)), NOW); // no send: not this proxy's traffic
    noteJevPacingSend("codex", "a", 2, at(3.5));
    noteJevPacingSend("codex", "a", 0, at(3.9));
    recordJevPacingWindows("codex", "a", 1, weekly(5, at(4)), NOW); // a standard send in the interval
    noteJevPacingSend("codex", "a", 2, at(4.1)); // within the carry of the standard send above
    recordJevPacingWindows("codex", "a", 1, weekly(6, at(4.2)), NOW);
    noteJevPacingSend("codex", "a", 2, at(5));
    noteJevPacingSend("codex", "a", null, at(5.1));
    recordJevPacingWindows("codex", "a", 1, weekly(7, at(5.5)), NOW); // a send whose tier is unknown
    expect(readJevPacingSeries("codex", "a")!.weekly!.map(point => point.tier)).toEqual([undefined, 1, 1, undefined, 0, 0, undefined]);
  });

  test("a stale send without a lineage invalidates only the affected interval and its carry", () => {
    const at = (minutesAgo: number) => NOW - minutesAgo * MIN;
    replaceJevPacingRoster("codex", [{ id: "a", lineage: "lineage-a", generation: 1 }]);
    recordJevPacingWindows("codex", "a", 1, weekly(10, at(130)), at(130));
    recordJevPacingWindows("codex", "a", 1, weekly(11, at(100)), at(100));
    replaceJevPacingRoster("codex", [{ id: "a", lineage: "lineage-a", generation: 2 }]);
    noteJevPacingSend("codex", "a", 1, at(85), { generation: 2 });
    noteJevPacingSend("codex", "a", 0, at(55), { generation: 1 });
    for (const ago of [50, 30, 10]) noteJevPacingSend("codex", "a", 1, at(ago), { generation: 2 });
    // The delayed first reading predates the send. The next two intervals include it.
    for (const [index, ago] of [70, 45, 25, 0].entries()) {
      recordJevPacingWindows("codex", "a", 2, weekly(12 + index, at(ago)), NOW);
    }
    expect(readJevPacingSeries("codex", "a")!.weekly!.slice(-4).map(point => point.tier))
      .toEqual([1, undefined, undefined, 1]);
  });

  test("a monthly deadline outlives its rate samples, but not the reset or account", async () => {
    const account = { id: "a", lineage: "lineage-a", generation: 1 };
    const resetAt = NOW + 30 * DAY;
    const history = () => readJevPacingHistory("codex", "a");
    replaceJevPacingRoster("codex", [account]);
    recordJevPacingWindows("codex", "a", 1, [{ window: "monthly", observedAt: NOW, percent: 45, resetAt }], NOW);
    flushJevPacingHistory();
    await settleJevPacingHistoryPersistenceForTests();
    loadJevPacingHistory(NOW + 9 * DAY);
    expect(history()?.series.monthly).toBeUndefined();
    expect(history()?.periods.monthly).toEqual({ at: NOW, resetAt });
    loadJevPacingHistory(resetAt);
    expect(history()?.periods.monthly).toBeUndefined();
    loadJevPacingHistory(NOW + 9 * DAY);
    replaceJevPacingRoster("codex", [{ ...account, lineage: "other-account" }]);
    expect(history()).toBeUndefined();
  });

  test("version 1 samples supply missing period metadata and invalid deadlines are ignored", () => {
    const original = { at: NOW, percent: 10, resetAt: reset };
    const old = { at: NOW - 9 * DAY, percent: 25, resetAt: NOW + 10 * DAY };
    const account = { lineage: "lineage-a", series: { weekly: [original], monthly: [old] } };
    const path = join(home, JEV_PACING_HISTORY_FILENAME);
    replaceJevPacingRoster("codex", [{ id: "a", lineage: account.lineage, generation: 1 }]);
    for (const periods of [undefined, { monthly: { at: NOW, resetAt: NOW + 365 * DAY }, "5h": { at: NOW + 1, resetAt: reset } }]) {
      writeFileSync(path, JSON.stringify({ version: 1, accounts: { ["codex\0a"]: { ...account, periods } } }));
      loadJevPacingHistory(NOW);
      expect(readJevPacingHistory("codex", "a")).toEqual({
        series: { weekly: [original] },
        periods: { weekly: { at: NOW, resetAt: reset }, monthly: { at: old.at, resetAt: old.resetAt } },
      });
    }
  });

  test("a full roster persists within the loader's UTF-8 limit and keeps recent samples after restart", async () => {
    const { accounts, bytes, resolutionMs, ageMs } = JEV_PACING_HISTORY_LIMITS;
    const rows = Array.from({ length: accounts }, (_, i) => ({ id: `账号-${i}`, lineage: `lineage-${i}`, generation: 1 }));
    replaceJevPacingRoster("codex", rows);
    const count = ageMs / resolutionMs;
    for (let i = count - 1; i >= 0; i--) {
      const at = NOW - i * resolutionMs;
      const windows = [...weekly(10, at), { window: "5h", percent: 5, observedAt: at, resetAt: NOW + HOUR }];
      for (const row of rows) {
        noteJevPacingSend("codex", row.id, 1, at - MIN, { generation: 1 }, astra63);
        recordJevPacingWindows("codex", row.id, 1, windows, at);
      }
    }
    flushJevPacingHistory();
    await settleJevPacingHistoryPersistenceForTests();
    expect(readFileSync(join(home, JEV_PACING_HISTORY_FILENAME)).byteLength).toBeLessThanOrEqual(bytes);
    expect(readJevPacingSeries("codex", rows[0]!.id)!.weekly).toHaveLength(count);
    resetJevPacingHistoryForTests();
    loadJevPacingHistory(NOW);
    replaceJevPacingRoster("codex", rows);
    for (const row of rows) {
      const history = readJevPacingHistory("codex", row.id);
      for (const name of ["5h", "weekly"] as const) {
        expect(history?.series[name]?.at(-1)?.at).toBe(NOW);
        expect(history?.series[name]?.at(-1)?.modelKey).toBe(jevPacingModelKey(astra63));
        expect(history?.series[name]?.at(-3)?.at).toBe(NOW - 2 * resolutionMs);
        expect(history?.periods[name]).toEqual({ at: NOW, resetAt: name === "5h" ? NOW + HOUR : reset });
      }
    }
  });

  test("history persists across a restart for the same account only", async () => {
    replaceJevPacingRoster("codex-main", [{ id: "__main__", lineage: "main-lineage", generation: 1 }]);
    recordJevPacingWindows("codex-main", "__main__", 1, weekly(10, NOW - HOUR), NOW);
    recordJevPacingWindows("codex-main", "__main__", 1, weekly(12, NOW - 30 * MIN), NOW);
    flushJevPacingHistory();
    await settleJevPacingHistoryPersistenceForTests();
    const path = join(home, JEV_PACING_HISTORY_FILENAME);
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf8")).not.toContain("accessToken");
    resetJevPacingHistoryForTests();
    loadJevPacingHistory(NOW, true);
    replaceJevPacingRoster("codex-main", []); // activation runs before an owned main observation
    expect(readJevPacingSeries("codex-main", "__main__")).toBeUndefined(); // not until the account is registered again
    replaceJevPacingRoster("codex-main", [{ id: "__main__", lineage: "main-lineage", generation: 9 }]);
    expect(readJevPacingSeries("codex-main", "__main__")?.weekly).toHaveLength(2);
    replaceJevPacingRoster("codex-main", []); // a real withdrawal after identity binding still retires history
    replaceJevPacingRoster("codex-main", [{ id: "__main__", lineage: "main-lineage", generation: 10 }]);
    expect(readJevPacingSeries("codex-main", "__main__")).toBeUndefined();
    resetJevPacingHistoryForTests();
    loadJevPacingHistory(NOW, true);
    replaceJevPacingRoster("codex-main", []); // activation runs before an owned main observation
    replaceJevPacingRoster("codex-main", [{ id: "__main__", lineage: "another-login", generation: 9 }]);
    expect(readJevPacingSeries("codex-main", "__main__")).toBeUndefined();
    // Points past the retention age are dropped at the disk boundary.
    resetJevPacingHistoryForTests();
    loadJevPacingHistory(NOW + 9 * DAY);
    replaceJevPacingRoster("codex-main", [{ id: "__main__", lineage: "main-lineage", generation: 9 }]);
    expect(readJevPacingSeries("codex-main", "__main__")?.weekly).toBeUndefined();
  });

  test("Auto speed feeds main and Pool history from the live quota publications", () => {
    const pacing = { port: 0, defaultProvider: "openai", providers: {},
      autoSpeed: { enabled: true }, combos: { auto: { strategy: "jev", decisionQuotaSignals: true, targets: [{ provider: "openai", model: "m", speedTiers: ["fast"] }] } } } as unknown as OcxConfig;
    const now = Date.now();
    const liveReset = now + 3 * DAY;
    const publish = (provider: string, id: string, generation: number, percentAt: (hoursAgo: number) => number) => {
      for (const hoursAgo of [8, 6, 4, 2, 0]) {
        publishDecisionAccountQuota(provider, id, generation, [{ window: "weekly", percent: percentAt(hoursAgo), observedAt: now - hoursAgo * HOUR - 1000, resetAt: liveReset }], false);
      }
    };
    const pool = { generation: 4, quotaHistoryIdentity: crypto.randomUUID(),
      credential: { accessToken: "fixture-access", refreshToken: "fixture-refresh", chatgptAccountId: "fixture-account" } } as unknown as CodexAccountCredentialRecord;

    // Signals alone do not collect pacing history.
    reconcileJevQuotaActivation({ ...pacing, autoSpeed: undefined } as OcxConfig);
    notifyMainRosterChanged(() => ({ generation: 1, usable: true, lineage: "main-lineage" }));
    publish("codex-main", "__main__", 1, () => 10);
    expect(jevPacedTierForAccount({ provider: "codex-main", id: "__main__" }, ["fast"])).toMatchObject({ tier: "standard", reason: "insufficient_history" });

    reconcileJevQuotaActivation(pacing);
    notifyMainRosterChanged(() => ({ generation: 1, usable: true, lineage: "main-lineage" }));
    notifyCodexStoreLoaded({ "pool-1": pool, "pool-2": { ...pool, quotaHistoryIdentity: crypto.randomUUID() } });
    publish("codex-main", "__main__", 1, () => 10); // calm main
    publish("codex", "pool-1", 4, hoursAgo => 60 - hoursAgo * 5); // a Pool account burning 5% an hour
    expect(jevPacedTierForAccount({ provider: "codex-main", id: "__main__" }, ["fast"])).toMatchObject({ tier: "fast", reason: "sustainable" });
    expect(jevPacedTierForAccount({ provider: "codex", id: "pool-1" }, ["fast"])).toMatchObject({ tier: "standard", reason: "no_sustainable_accelerated_tier" });
    expect(jevPacedTierForAccount({ provider: "codex", id: "pool-2" }, ["fast"])).toMatchObject({ tier: "standard", reason: "no_current_window" });
    expect(jevPacedTierForAccount(undefined, ["fast"]).reason).toBe("unknown_account");

    // An unusable account is unknown, and turning pacing off forgets the history.
    notifyMainRosterChanged(() => ({ generation: 1, usable: false, lineage: "main-lineage" }));
    expect(jevPacedTierForAccount({ provider: "codex-main", id: "__main__" }, ["fast"]).reason).toBe("account_unusable");
    reconcileJevQuotaActivation({ ...pacing, autoSpeed: undefined, combos: {} });
    expect(readJevPacingSeries("codex-main", "__main__")).toBeUndefined();
  });
});
