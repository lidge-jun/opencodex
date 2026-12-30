import { describe, expect, test } from "bun:test";
import { buildQuotaSummary, formatQuotaPercent, quotaSeverity } from "../src/quota-summary";
import { accountQuotaFromReport, freshQuotaReportsFromResponse } from "../src/provider-workspace/report";
import { en } from "../src/i18n/en";
import { interpolate, type TFn } from "../src/i18n/translation-context";
import { parseWorkBuddyCredits } from "../../src/providers/workbuddy-credit-balance";

const now = Date.UTC(2026, 8, 23, 3);
const t: TFn = (key, vars) => interpolate(en[key], vars);
const name = (provider: string) => provider;

describe("quota summary", () => {
  test("unknown Mistral budgets are listed without a fabricated percentage", () => {
    const reports = freshQuotaReportsFromResponse([{ provider: "mistral", updatedAt: now, quota: {
      updatedAt: now, unknownBudgetWindows: [{ label: "API budget (EDU)" }, { label: "Vibe budget (EDU)" }],
    } }], now);
    const row = buildQuotaSummary(reports, name)[0];
    expect(row?.headline.percent).toBeUndefined();
    expect(row?.windows.map(window => window.label)).toEqual(["API budget (EDU)", "Vibe budget (EDU)"]);
  });
  test("severity thresholds are 70% warn and 90% critical", () => {
    expect(quotaSeverity(undefined)).toBe("normal");
    expect(quotaSeverity(69.9)).toBe("normal");
    expect(quotaSeverity(70)).toBe("warn");
    expect(quotaSeverity(89.9)).toBe("warn");
    expect(quotaSeverity(90)).toBe("critical");
  });

  test("displayed percent never crosses a severity threshold the color has not reached", () => {
    expect([formatQuotaPercent(69.6, t), quotaSeverity(69.6)]).toEqual(["31% left", "normal"]);
    expect([formatQuotaPercent(89.6, t), quotaSeverity(89.6)]).toEqual(["11% left", "warn"]);
    expect([formatQuotaPercent(90, t), quotaSeverity(90)]).toEqual(["10% left", "critical"]);
    expect(formatQuotaPercent(undefined, t)).toBe("-");
  });

  test("headline prefers weekly, then monthly, then 5h, then provider windows", () => {
    const reports = freshQuotaReportsFromResponse([
      { provider: "openai", label: "OpenAI", updatedAt: now, quota: { fiveHourPercent: 95, weeklyPercent: 31, weeklyResetAt: now + 3_600_000, updatedAt: now } },
      { provider: "claude", label: "Claude", updatedAt: now, quota: { fiveHourPercent: 12, monthlyPercent: 72, updatedAt: now } },
      { provider: "xai", updatedAt: now, quota: { fiveHourPercent: 40, updatedAt: now } },
      { provider: "gemini", label: "Google", updatedAt: now, quota: { customWindows: [{ label: "Daily", percent: 8 }], updatedAt: now } },
    ], now);
    const rows = buildQuotaSummary(reports, name);
    expect(rows.map(row => [row.label, row.headline.id, row.headline.percent, row.severity])).toEqual([
      ["OpenAI", "quota.weeklyLimit", 31, "normal"],
      ["Claude", "quota.monthlyLimit", 72, "warn"],
      ["xai", "quota.fiveHourLimit", 40, "normal"],
      ["Google", "Daily", 8, "normal"],
    ]);
    // Details keep every window, including the hotter 5h window hidden behind the weekly headline.
    expect(rows[0]!.windows.find(window => window.id === "quota.fiveHourLimit")?.severity).toBe("critical");
    expect(rows[0]!.windows.find(window => window.id === "quota.weeklyLimit")?.resetAt).toBe(now + 3_600_000);
  });

  test("providers without a measured window or with a stale probe are hidden", () => {
    const reports = freshQuotaReportsFromResponse([
      { provider: "empty", updatedAt: now, quota: {} },
      { provider: "stale", updatedAt: now - 60 * 60_000, quota: { weeklyPercent: 50, updatedAt: now } },
      { provider: "credits", updatedAt: now, quota: { creditsUsd: { used: 91, limit: 100, remaining: 9, percent: 91 }, updatedAt: now } },
    ], now);
    const rows = buildQuotaSummary(reports, name);
    expect(rows.map(row => [row.provider, row.headline.id, row.severity])).toEqual([
      ["credits", "quotaSummary.credits", "critical"],
    ]);
  });

  test("WorkBuddy shows remaining credits neutrally, including frozen balance, without a reset", () => {
    const balance = (total: number, used: number, remaining: number, frozen = 0) => ({
      total, used, remaining, frozen, groups: [],
      expiring: { amount: 10, at: now + 3_600_000 },
    });
    const reports = freshQuotaReportsFromResponse([
      { provider: "workbuddy-ai", updatedAt: now, quota: { updatedAt: now, workbuddyCredits: balance(100, 75, 25) } },
      { provider: "frozen", updatedAt: now, quota: { updatedAt: now, workbuddyCredits: balance(100, 0, 0, 100) } },
      { provider: "fractional", updatedAt: now, quota: { updatedAt: now, workbuddyCredits: balance(9, 8.1, 9 - 8.1) } },
      { provider: "below", updatedAt: now, quota: { updatedAt: now, workbuddyCredits: balance(100, 89.4, 10.6) } },
      { provider: "close-below", updatedAt: now, quota: { updatedAt: now, workbuddyCredits: balance(100, 89.99999999999, 10.00000000001) } },
      { provider: "zero-total", updatedAt: now, quota: { updatedAt: now, workbuddyCredits: balance(0, 0, 0) } },
      { provider: "malformed", updatedAt: now, quota: { updatedAt: now, workbuddyCredits: { total: 100, used: 0 } } },
    ], now);
    const rows = buildQuotaSummary(reports, name);
    expect(rows.map(row => [row.provider, row.headline.labelKey, row.headline.percent, row.severity])).toEqual([
      ["workbuddy-ai", "quota.creditsBalance", 75, "normal"],
      ["frozen", "quota.creditsBalance", 100, "normal"],
      ["fractional", "quota.creditsBalance", expect.any(Number), "normal"],
      ["below", "quota.creditsBalance", expect.any(Number), "normal"],
      ["close-below", "quota.creditsBalance", expect.any(Number), "normal"],
    ]);
    // The reported remainder 9 - 8.1 is just over 10% of 9.
    expect(formatQuotaPercent(rows[2]!.headline.percent, t)).toBe("11% left");
    expect(formatQuotaPercent(rows[3]!.headline.percent, t)).toBe("11% left");
    expect(formatQuotaPercent(rows[4]!.headline.percent, t)).toBe("11% left");
    expect(rows[0]!.headline.resetAt).toBeUndefined();
  });

  test("summed decimal WorkBuddy packages display their exact integer percentage", () => {
    const workbuddyCredits = parseWorkBuddyCredits({ Packages: Array.from({ length: 54 }, () => ({
      CycleTotalCapacity: 0.91, CycleUsedCapacity: 0.819, CycleRemainCapacity: 0.091,
    })) });
    expect(workbuddyCredits).toBeDefined();
    const reports = freshQuotaReportsFromResponse([
      { provider: "workbuddy-ai", updatedAt: now, quota: { updatedAt: now, workbuddyCredits } },
    ], now);
    const [row] = buildQuotaSummary(reports, name);
    expect(formatQuotaPercent(row!.headline.percent, t)).toBe("10% left");
  });

  test("summed WorkBuddy packages retain decimal whole-percent boundaries", () => {
    const balance = (remaining: number) => parseWorkBuddyCredits({ Packages: Array.from({ length: 5 }, () => ({
      CycleTotalCapacity: 1, CycleUsedCapacity: 0, CycleRemainCapacity: remaining,
    })) });
    const reports = freshQuotaReportsFromResponse([
      { provider: "tie", updatedAt: now, quota: { updatedAt: now, workbuddyCredits: balance(0.93) } },
      { provider: "below", updatedAt: now, quota: { updatedAt: now, workbuddyCredits: balance(0.93000000001) } },
    ], now);
    expect(buildQuotaSummary(reports, name).map(row => formatQuotaPercent(row.headline.percent, t))).toEqual(["93% left", "94% left"]);
  });

  test("exact WorkBuddy decimals separate a below-integer share from an exact integer after transport", () => {
    const balance = (...remaining: string[]) => JSON.parse(JSON.stringify(parseWorkBuddyCredits({ Packages: remaining.map(value => ({
      CycleTotalCapacity: "0.5", CycleUsedCapacity: "0", CycleRemainCapacity: value,
    })) })));
    const reports = freshQuotaReportsFromResponse([
      { provider: "below", updatedAt: now, quota: { updatedAt: now, workbuddyCredits: balance("0.495", "0.49500000000000005") } },
      { provider: "tie", updatedAt: now, quota: { updatedAt: now, workbuddyCredits: balance("0.495", "0.495") } },
      { provider: "above", updatedAt: now, quota: { updatedAt: now, workbuddyCredits: balance("0.495", "0.49499999999999995") } },
      { provider: "full", updatedAt: now, quota: { updatedAt: now, workbuddyCredits: balance("0.5", "0.5") } },
      { provider: "over-total", updatedAt: now, quota: { updatedAt: now, weeklyPercent: 25, workbuddyCredits: balance("0.5", "0.50000000000000001") } },
    ], now);
    const rows = buildQuotaSummary(reports, name);
    expect(rows.map(row => [row.provider, formatQuotaPercent(row.headline.percent, t)]))
      .toEqual([["below", "100% left"], ["tie", "99% left"], ["above", "99% left"], ["full", "100% left"], ["over-total", "75% left"]]);
    expect(rows[4]!.windows.map(window => window.labelKey)).toEqual(["quota.weeklyLimit"]);
  });

  test("WorkBuddy uses the display floor separately from suggestion ordering", () => {
    const balance = (total: number, remaining: number) => ({ total, used: 0, remaining, frozen: 0, groups: [] });
    const reports = freshQuotaReportsFromResponse([
      { provider: "tie", updatedAt: now, quota: { updatedAt: now, workbuddyCredits: balance(100, 93.5) } },
      { provider: "below", updatedAt: now, quota: { updatedAt: now, workbuddyCredits: balance(100, 93.50000000001) } },
      { provider: "decimal-tie", updatedAt: now, quota: { updatedAt: now, workbuddyCredits: balance(3, 2.955) } },
      { provider: "decimal-below", updatedAt: now, quota: { updatedAt: now, workbuddyCredits: balance(3, 2.9550000000001) } },
      { provider: "tiny", updatedAt: now, quota: { updatedAt: now, workbuddyCredits: balance(1e-300, 5e-301) } },
    ], now);
    const rows = buildQuotaSummary(reports, name);
    expect(rows.map(row => row.headline.suggestionPercent)).toEqual([7, 6, 2, 1, 50]);
    expect(rows.map(row => formatQuotaPercent(row.headline.percent, t)))
      .toEqual(["94% left", "94% left", "99% left", "99% left", "50% left"]);
  });

  test("WorkBuddy checks exhaustion before flooring and preserves the suggestion rank", () => {
    const reports = freshQuotaReportsFromResponse([71.5, 0.50001, 0.5].map(remaining => ({
      provider: String(remaining), updatedAt: now, quota: { updatedAt: now,
        workbuddyCredits: { total: 100, used: 0, remaining, frozen: 0, groups: [] } },
    })), now);
    const windows = buildQuotaSummary(reports, name).map(row => row.headline);
    expect(windows.map(window => formatQuotaPercent(window.percent, t))).toEqual(["72% left", "1% left", "0% left"]);
    expect(windows[0]!.suggestionPercent).toBe(29);
  });

  test("contradictory WorkBuddy balances are omitted without hiding valid quota windows", () => {
    const balance = (remaining: number) => ({ total: 100, used: 2, remaining, frozen: 0, groups: [] });
    const reports = freshQuotaReportsFromResponse([
      { provider: "invalid", updatedAt: now, quota: { updatedAt: now, workbuddyCredits: balance(110) } },
      { provider: "mixed", updatedAt: now, quota: { updatedAt: now, weeklyPercent: 25, workbuddyCredits: balance(110) } },
      { provider: "roundoff", updatedAt: now, quota: { updatedAt: now, workbuddyCredits: balance(100 + 1e-12) } },
    ], now);
    const rows = buildQuotaSummary(reports, name);
    expect(rows.map(row => [row.provider, row.headline.percent])).toEqual([["mixed", 25], ["roundoff", 0]]);
    expect(rows[0]!.windows.map(window => window.labelKey)).toEqual(["quota.weeklyLimit"]);
  });

  test("critical credits override a noncritical headline, but not a critical one", () => {
    const credits = (percent: number) => ({ used: percent, limit: 100, remaining: 100 - percent, percent });
    const reports = freshQuotaReportsFromResponse([
      { provider: "exhausted", updatedAt: now, quota: { weeklyPercent: 7, creditsUsd: credits(100), updatedAt: now } },
      { provider: "threshold", updatedAt: now, quota: { weeklyPercent: 70, creditsUsd: credits(90), updatedAt: now } },
      { provider: "both", updatedAt: now, quota: { weeklyPercent: 95, creditsUsd: credits(100), updatedAt: now } },
      { provider: "normal", updatedAt: now, quota: { weeklyPercent: 7, creditsUsd: credits(50), updatedAt: now } },
    ], now);
    expect(buildQuotaSummary(reports, name).map(row => [row.provider, row.headline.labelKey, row.headline.percent, row.severity])).toEqual([
      ["exhausted", "quotaSummary.credits", 100, "critical"],
      ["threshold", "quotaSummary.credits", 90, "critical"],
      ["both", "quota.weeklyLimit", 95, "critical"],
      ["normal", "quota.weeklyLimit", 7, "normal"],
    ]);
  });

  test("a custom window named like credits remains distinct, with or without actual credits", () => {
    const customWindows = [{ label: "quotaSummary.credits", percent: 95 }];
    const reports = freshQuotaReportsFromResponse([
      { provider: "custom-only", updatedAt: now, quota: { weeklyPercent: 7, customWindows, updatedAt: now } },
      { provider: "with-credits", updatedAt: now, quota: { weeklyPercent: 7, customWindows, creditsUsd: { used: 90, limit: 100, remaining: 10, percent: 90 }, updatedAt: now } },
      { provider: "custom-fallback", updatedAt: now, quota: { customWindows, creditsUsd: { used: 90, limit: 100, remaining: 10, percent: 90 }, updatedAt: now } },
    ], now);
    const [customOnly, withCredits, customFallback] = buildQuotaSummary(reports, name);
    expect([customOnly!.headline.labelKey, customOnly!.headline.percent]).toEqual(["quota.weeklyLimit", 7]);
    expect([withCredits!.headline.labelKey, withCredits!.headline.percent]).toEqual(["quotaSummary.credits", 90]);
    expect([customFallback!.headline.label, customFallback!.headline.percent]).toEqual(["quotaSummary.credits", 95]);
    for (const row of [customOnly!, withCredits!, customFallback!]) {
      expect(new Set(row.windows.map(window => window.id)).size).toBe(row.windows.length);
    }
  });

  test("provider labels that match fixed ids do not take fixed-window precedence", () => {
    const creditsUsd = { used: 100, limit: 100, remaining: 0, percent: 100 };
    const reports = freshQuotaReportsFromResponse([
      { provider: "weekly", updatedAt: now, quota: { monthlyPercent: 7, customWindows: [{ label: "quota.weeklyLimit", percent: 95 }], creditsUsd } },
      { provider: "monthly", updatedAt: now, quota: { fiveHourPercent: 7, customWindows: [{ label: "quota.monthlyLimit", percent: 95 }], creditsUsd } },
      { provider: "five-hour", updatedAt: now, quota: { customWindows: [{ label: "Daily", percent: 7 }, { label: "quota.fiveHourLimit", percent: 95 }], creditsUsd } },
      { provider: "custom-only", updatedAt: now, quota: { customWindows: [{ label: "Daily", percent: 7 }, { label: "quota.weeklyLimit", percent: 95 }] } },
    ], now);
    const rows = buildQuotaSummary(reports, name);
    expect(rows.map(row => [row.provider, row.headline.labelKey, row.headline.label, row.headline.percent])).toEqual([
      ["weekly", "quotaSummary.credits", undefined, 100],
      ["monthly", "quotaSummary.credits", undefined, 100],
      ["five-hour", "quotaSummary.credits", undefined, 100],
      ["custom-only", undefined, "Daily", 7],
    ]);
  });

  test("colliding and suffixed provider labels stay distinct from actual windows and credits", () => {
    const customWindows = [
      { label: "quota.weeklyLimit", percent: 95 },
      { label: "quota.weeklyLimit#1", percent: 96 },
      { label: "quota.weeklyLimit", percent: 97 },
      { label: "quotaSummary.credits", percent: 98 },
      { label: "quotaSummary.credits#1", percent: 99 },
    ];
    const reports = freshQuotaReportsFromResponse([
      { provider: "real-credits", updatedAt: now, quota: { weeklyPercent: 7, customWindows, creditsUsd: { used: 100, limit: 100, remaining: 0, percent: 100 } } },
      { provider: "unlimited", updatedAt: now, quota: { monthlyPercent: 7, customWindows, creditsUsd: { used: 100, limit: 100, remaining: 0, percent: 100, unlimited: true } } },
      { provider: "malformed", updatedAt: now, quota: { monthlyPercent: 7, customWindows, creditsUsd: { percent: NaN } } },
    ], now);
    expect(accountQuotaFromReport(reports.unlimited)?.creditsUsd).toEqual({ used: 100, limit: 100, remaining: 0, percent: 100, unlimited: true });
    const rows = buildQuotaSummary(reports, name);
    expect(rows.map(row => [row.provider, row.headline.labelKey, row.headline.percent])).toEqual([
      ["real-credits", "quotaSummary.credits", 100],
      ["unlimited", "quota.monthlyLimit", 7],
      ["malformed", "quota.monthlyLimit", 7],
    ]);
    for (const row of rows) {
      expect(new Set(row.windows.map(window => window.id)).size).toBe(row.windows.length);
      expect(row.windows.filter(window => window.label !== undefined).map(window => window.label)).toEqual(customWindows.map(window => window.label));
    }
    expect(rows[0]!.windows.filter(window => window.labelKey === "quotaSummary.credits")).toHaveLength(1);
    expect(rows[1]!.windows.some(window => window.labelKey === "quotaSummary.credits")).toBe(false);
    expect(rows[2]!.windows.some(window => window.labelKey === "quotaSummary.credits")).toBe(false);
  });

  test("active full standard windows (5h, weekly, 30-day monthly) take headline precedence while expired resets and vendor custom windows do not", () => {
    const future = now + 3_600_000;
    const past = now - 60_000;
    const reports = freshQuotaReportsFromResponse([
      { provider: "short-full", updatedAt: now, quota: { fiveHourPercent: 100, fiveHourResetAt: future, weeklyPercent: 30, weeklyResetAt: future, updatedAt: now } },
      { provider: "monthly-full", updatedAt: now, quota: { fiveHourPercent: 20, monthlyPercent: 100, monthlyResetAt: future, weeklyPercent: 40, updatedAt: now } },
      { provider: "short-expired", updatedAt: now, quota: { fiveHourPercent: 100, fiveHourResetAt: past, weeklyPercent: 30, weeklyResetAt: future, updatedAt: now } },
      { provider: "weekly-expired", updatedAt: now, quota: { fiveHourPercent: 25, fiveHourResetAt: future, weeklyPercent: 100, weeklyResetAt: past, updatedAt: now } },
      { provider: "vendor-custom", updatedAt: now, quota: { fiveHourPercent: 10, weeklyPercent: 30, customWindows: [{ label: "Opus", percent: 100, resetAt: future }], updatedAt: now } },
    ], now);
    const rows = buildQuotaSummary(reports, name, now);
    expect(rows.map(row => [row.provider, row.headline.labelKey, row.headline.percent, row.severity])).toEqual([
      ["short-full", "quota.fiveHourLimit", 100, "critical"],
      ["monthly-full", "quota.monthlyLimit", 100, "critical"],
      ["short-expired", "quota.weeklyLimit", 30, "normal"],
      ["weekly-expired", "quota.fiveHourLimit", 25, "normal"],
      ["vendor-custom", "quota.weeklyLimit", 30, "normal"],
    ]);
  });

  test("Antigravity OAuth and ACP surface every model family separately so an exhausted sibling is never hidden", () => {
    const future = now + 3_600_000;
    const reports = freshQuotaReportsFromResponse([
      {
        provider: "google-antigravity",
        label: "Antigravity (OAuth)",
        source: "google-antigravity:retrieveUserQuotaSummary",
        updatedAt: now,
        quota: {
          updatedAt: now,
          customWindows: [
            { label: "Gem", percent: 12, resetAt: future },
            { label: "Gem (Weekly)", percent: 28, resetAt: future * 2 },
            { label: "Cla", percent: 100, resetAt: future },
            { label: "Cla (Weekly)", percent: 44, resetAt: future * 2 },
            { label: "gemini-3.5-pro", modelId: "gemini-3.5-pro", percent: 50, resetAt: future },
          ],
        },
      },
      {
        provider: "agy-acp",
        label: "Antigravity (ACP)",
        source: "agy-acp:usage",
        updatedAt: now,
        quota: {
          updatedAt: now,
          customWindows: [
            { label: "Gem", percent: 75, resetAt: future },
            { label: "Cla", percent: 10, resetAt: future },
          ],
        },
      },
    ], now);
    const rows = buildQuotaSummary(reports, name, now);
    // OAuth and ACP remain strictly separate provider rows.
    expect(rows.map(row => row.provider)).toEqual(["google-antigravity", "agy-acp"]);

    const oauth = rows[0]!;
    expect(oauth.showAllWindows).toBe(true);
    expect(oauth.multiFamily).toBe(true);
    expect(oauth.severity).toBe("critical");
    expect(oauth.tier).toBe("exhausted");
    expect(oauth.headline.label).toBe("Cla");
    expect(oauth.headline.percent).toBe(100);
    // Chip windows collapse each family to its worst active bucket and exclude model-diagnostic rows.
    expect(oauth.chipWindows?.map(window => [window.label, window.percent, window.severity])).toEqual([
      ["Gem (Weekly)", 28, "normal"],
      ["Cla", 100, "critical"],
    ]);
    // Popover retains every reported window including the per-model diagnostic row.
    expect(oauth.windows.some(window => window.modelId === "gemini-3.5-pro")).toBe(true);

    const acp = rows[1]!;
    expect(acp.showAllWindows).toBe(true);
    expect(acp.multiFamily).toBe(true);
    expect(acp.severity).toBe("warn");
    expect(acp.tier).toBe("warn");
    expect(acp.chipWindows?.map(window => [window.label, window.percent, window.severity])).toEqual([
      ["Gem", 75, "warn"],
      ["Cla", 10, "normal"],
    ]);
  });

  test("99.5% unified exhaustion cutoff shows zero remaining and clears expired Antigravity exhaustion", () => {
    expect(formatQuotaPercent(99.4, t)).toBe("1% left");
    expect(formatQuotaPercent(99.5, t)).toBe("0% left");
    const past = now - 60_000;
    const future = now + 3_600_000;
    const reports = freshQuotaReportsFromResponse([
      {
        provider: "google-antigravity",
        source: "google-antigravity:retrieveUserQuotaSummary",
        updatedAt: now,
        quota: {
          updatedAt: now,
          customWindows: [
            { label: "Gem", percent: 15, resetAt: future },
            { label: "Cla", percent: 99.6, resetAt: past },
            { label: "Cla (Weekly)", percent: 35, resetAt: future },
          ],
        },
      },
      {
        provider: "agy-acp",
        source: "agy-acp:usage",
        updatedAt: now,
        quota: {
          updatedAt: now,
          customWindows: [
            { label: "Gem", percent: 15, resetAt: future },
            { label: "Cla", percent: 99.5, resetAt: future },
          ],
        },
      },
    ], now);
    const [expiredOauth, activeAcp] = buildQuotaSummary(reports, name, now);
    expect(expiredOauth!.severity).toBe("normal");
    expect(expiredOauth!.tier).toBe("normal");
    expect(expiredOauth!.chipWindows?.map(w => [w.label, w.percent])).toEqual([
      ["Gem", 15],
      ["Cla (Weekly)", 35],
    ]);
    expect(activeAcp!.severity).toBe("critical");
    expect(activeAcp!.tier).toBe("exhausted");
    expect(formatQuotaPercent(activeAcp!.headline.percent, t)).toBe("0% left");
  });

  test("expired non-exhausted Antigravity windows never mask active siblings, and expired-only chips normalize severity", () => {
    const past = now - 60_000;
    const future = now + 3_600_000;
    const reports = freshQuotaReportsFromResponse([
      {
        provider: "google-antigravity",
        source: "google-antigravity:retrieveUserQuotaSummary",
        updatedAt: now,
        quota: {
          updatedAt: now,
          customWindows: [
            { label: "Gem", percent: 12, resetAt: future },
            { label: "Cla", percent: 95, resetAt: past },
            { label: "Cla (Weekly)", percent: 40, resetAt: future },
          ],
        },
      },
      {
        provider: "agy-acp",
        source: "agy-acp:usage",
        updatedAt: now,
        quota: {
          updatedAt: now,
          customWindows: [
            { label: "Gem", percent: 15, resetAt: future },
            { label: "Cla", percent: 100, resetAt: past },
          ],
        },
      },
    ], now);
    const [oauth, acp] = buildQuotaSummary(reports, name, now);
    // Expired 95% Cla 5h yields to active 40% Cla (Weekly).
    expect(oauth!.severity).toBe("normal");
    expect(oauth!.chipWindows?.map(w => [w.label, w.percent, w.severity])).toEqual([
      ["Gem", 12, "normal"],
      ["Cla (Weekly)", 40, "normal"],
    ]);
    // Expired-only Cla 100% normalizes chip severity to normal so chip color agrees with row severity.
    expect(acp!.severity).toBe("normal");
    expect(acp!.chipWindows?.map(w => [w.label, w.severity, w.tier])).toEqual([
      ["Gem", "normal", "normal"],
      ["Cla", "normal", "normal"],
    ]);
  });

  test("when both 5h and Weekly windows of an Antigravity family are exhausted, the later blocking Weekly reset wins (P2 #1)", () => {
    const reset2h = now + 2 * 3_600_000;
    const reset96h = now + 96 * 3_600_000;
    const reports = freshQuotaReportsFromResponse([
      {
        provider: "google-antigravity",
        source: "google-antigravity:retrieveUserQuotaSummary",
        updatedAt: now,
        quota: {
          updatedAt: now,
          customWindows: [
            { label: "Gem", percent: 12, resetAt: reset2h },
            { label: "Cla", percent: 100, resetAt: reset2h },
            { label: "Cla (Weekly)", percent: 100, resetAt: reset96h },
          ],
        },
      },
      {
        provider: "agy-acp",
        source: "agy-acp:usage",
        updatedAt: now,
        quota: {
          updatedAt: now,
          customWindows: [
            { label: "Gem", percent: 12, resetAt: reset2h },
            { label: "Cla", percent: 100, resetAt: reset2h },
            { label: "Cla (Weekly)", percent: 99.6, resetAt: reset96h },
          ],
        },
      },
    ], now);

    const [both100, weekly996] = buildQuotaSummary(reports, name, now);
    expect(both100!.headline.label).toBe("Cla (Weekly)");
    expect(both100!.headline.resetAt).toBe(reset96h);
    expect(both100!.chipWindows?.find(w => w.label?.startsWith("Cla"))?.resetAt).toBe(reset96h);

    expect(weekly996!.headline.label).toBe("Cla (Weekly)");
    expect(weekly996!.headline.resetAt).toBe(reset96h);
    expect(formatQuotaPercent(weekly996!.headline.percent, t)).toBe("0% left");
    expect(weekly996!.chipWindows?.find(w => w.label?.startsWith("Cla"))?.resetAt).toBe(reset96h);
  });

  test("OAuth Argon pool family (carrying representative modelId) surfaces exhaustion like agy-acp while per-model diagnostics stay popover-only (P2 #2)", () => {
    const future = now + 3_600_000;
    const reports = freshQuotaReportsFromResponse([
      {
        provider: "google-antigravity",
        source: "google-antigravity:retrieveUserQuotaSummary",
        updatedAt: now,
        quota: {
          updatedAt: now,
          customWindows: [
            { label: "Gem", percent: 12, resetAt: future },
            { label: "Cla", percent: 24, resetAt: future },
            { label: "Argon", modelId: "gemini-4-argon", percent: 100, resetAt: future },
            { label: "gemini-4-argon · pro", modelId: "gemini-4-argon", percent: 100, resetAt: future },
          ],
        },
      },
      {
        provider: "agy-acp",
        source: "agy-acp:usage",
        updatedAt: now,
        quota: {
          updatedAt: now,
          customWindows: [
            { label: "Gem", percent: 12, resetAt: future },
            { label: "Cla", percent: 24, resetAt: future },
            { label: "Argon", percent: 100, resetAt: future },
          ],
        },
      },
    ], now);

    const [oauth, acp] = buildQuotaSummary(reports, name, now);
    // The named Argon chip reports the family limit independently of shared usage.
    expect(oauth!.severity).toBe("normal");
    expect(oauth!.tier).toBe("normal");
    expect(oauth!.headline.label).toBe("Cla");
    expect(oauth!.headline.percent).toBe(24);
    expect(oauth!.chipWindows?.find(w => w.label === "Argon")?.tier).toBe("exhausted");
    expect(oauth!.chipWindows?.map(w => [w.label, w.percent, w.severity])).toEqual([
      ["Gem", 12, "normal"],
      ["Cla", 24, "normal"],
      ["Argon", 100, "critical"],
    ]);
    // Per-model diagnostic row stays in popover windows only with neutral severity.
    expect(oauth!.windows.find(w => w.label === "gemini-4-argon · pro")?.severity).toBe("normal");
    expect(oauth!.chipWindows?.some(w => w.label === "gemini-4-argon · pro")).toBe(false);

    expect(acp!.severity).toBe("critical");
    expect(acp!.tier).toBe("exhausted");
    expect(acp!.chipWindows?.map(w => [w.label, w.percent, w.severity])).toEqual([
      ["Gem", 12, "normal"],
      ["Cla", 24, "normal"],
      ["Argon", 100, "critical"],
    ]);
  });
});
