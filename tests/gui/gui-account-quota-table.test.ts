import { describe, expect, test } from "bun:test";
import {
  buildQuotaTable, formatCountdown, planDisplayName, SLOW_PROBE_MS, uncoveredWindows, type QuotaTableAccount,
} from "../../gui/src/provider-workspace/account-quota-table";

const NOW = Date.parse("2026-11-13T12:00:00Z");
const HOUR = 3_600_000;

function antigravity(id: string, overrides: Partial<QuotaTableAccount> = {}, windows: Array<[string, number, number?]> = []): QuotaTableAccount {
  return {
    id, label: id, plan: "g1-pro-tier", active: false, paused: false,
    quota: { customWindows: windows.map(([label, percent, resetHours]) => ({ label, percent, ...(resetHours !== undefined ? { resetAt: NOW + resetHours * HOUR } : {}) })) },
    ...overrides,
  };
}

describe("account quota table", () => {
  test("Antigravity windows land in Gemini, Claude & GPT and Argon pools as consumed percent", () => {
    const table = buildQuotaTable([
      antigravity("a", {}, [["Gem", 10, 2], ["Gem (Weekly)", 40, 50], ["Cla", 75, 3], ["Cla (Weekly)", 20, 100], ["Argon", 5, 1]]),
      antigravity("b", {}, [["Gem", 0, 4], ["Cla", 30, 1]]),
    ], NOW);
    expect(table.pools.map(pool => pool.key)).toEqual(["gemini", "claudeGpt", "argon"]);
    const a = table.rows[0]!;
    expect(a.cells.gemini).toEqual({ fiveHour: { used: 10, resetAt: NOW + 2 * HOUR }, weekly: { used: 40, resetAt: NOW + 50 * HOUR } });
    expect(a.cells.claudeGpt?.fiveHour?.used).toBe(75);
    expect(table.rows[1]!.cells.argon).toBeUndefined();
  });

  test("model-attributed rows never become a pool", () => {
    const table = buildQuotaTable([antigravity("a", {}, [["gemini-3-pro · free", 50, 1]])], NOW);
    expect(table.pools).toEqual([]);
  });

  test("Codex and Anthropic five-hour and weekly fields form the scarce subscription pool", () => {
    const table = buildQuotaTable([{
      id: "c", label: "c", plan: "plus", active: true, paused: false,
      quota: { fiveHourPercent: 64, fiveHourResetAt: (NOW + HOUR) / 1000, weeklyPercent: 12, weeklyResetAt: NOW + 72 * HOUR },
    }], NOW);
    expect(table.pools.map(pool => [pool.key, pool.scarce])).toEqual([["subscription", true]]);
    expect(table.rows[0]!.cells.subscription).toEqual({
      fiveHour: { used: 64, resetAt: NOW + HOUR },
      weekly: { used: 12, resetAt: NOW + 72 * HOUR },
    });
  });

  test("under reset-first the scarce pool's next account resets soonest among usable accounts with headroom; Gemini gets no marker", () => {
    const accounts = [
      antigravity("late", {}, [["Gem", 0, 1], ["Cla (Weekly)", 10, 90]]),
      antigravity("soon", {}, [["Gem", 0, 1], ["Cla (Weekly)", 10, 20]]),
      antigravity("empty", {}, [["Cla (Weekly)", 100, 5]]),
      antigravity("paused", { paused: true }, [["Cla (Weekly)", 0, 2]]),
      antigravity("limited", { health: { status: "cooldown", reason: "rate_limit" } }, [["Cla (Weekly)", 0, 3]]),
    ];
    const marked = (strategy?: string) => buildQuotaTable(accounts, NOW, strategy).rows
      .filter(row => row.next.length > 0).map(row => [row.account.id, row.next]);
    expect(marked("reset-first")).toEqual([["soon", ["claudeGpt"]]]);
    // Any other or unknown strategy picks differently, so the table names no account.
    expect(marked("quota")).toEqual([]);
    expect(marked()).toEqual([]);
  });

  test("flags distinguish missing quota from a failed refresh with cached quota", () => {
    const flags = buildQuotaTable([
      antigravity("p", { paused: true, needsReauth: true }),
      antigravity("r", { needsReauth: true }),
      antigravity("q", { health: { status: "cooldown", reason: "quota" } }),
      antigravity("x", { probe: { status: "rate_limited", latencyMs: 300 } }),
      antigravity("s", { probe: { status: "ok", latencyMs: SLOW_PROBE_MS + 1 } }),
      antigravity("u", { quotaUnavailable: true, quota: null }),
      antigravity("w", { quotaUnavailable: true }, [["Gem", 20, 1]]),
      antigravity("h", { probe: { status: "ok", latencyMs: 900 } }),
    ], NOW).rows.map(row => [row.account.id, row.flag, row.probeStatus]);
    expect(flags).toEqual([
      ["p", "paused", undefined], ["r", "reauth", undefined], ["q", "quotaLimited", undefined],
      ["x", "probeFailed", "rate_limited"], ["s", "slow", undefined], ["u", "stale", undefined], ["w", "warning", undefined], ["h", "ok", undefined],
    ]);
  });

  test("an expired access token is routine: not a failed probe, and the row still gets the next marker", () => {
    const table = buildQuotaTable([
      antigravity("e", { probe: { status: "token_expired", latencyMs: 100 } }, [["Cla (Weekly)", 10, 20]]),
    ], NOW, "reset-first");
    const row = table.rows[0]!;
    expect(row.flag).not.toBe("probeFailed");
    expect(row.probeStatus).toBeUndefined();
    expect(row.flag).toBe("ok");
    expect(row.next).toEqual(["claudeGpt"]);
  });

  test("plan names come from the upstream tier field; missing tier stays unknown", () => {
    expect(planDisplayName("g1-pro-tier")).toBe("Pro");
    expect(planDisplayName("free-tier")).toBe("Free");
    expect(planDisplayName("g1-ultra-tier")).toBe("g1-ultra-tier");
    expect(planDisplayName("max_5x", "Max 5x")).toBe("Max 5x");
    expect(planDisplayName(null)).toBeNull();
    expect(planDisplayName("  ")).toBeNull();
  });

  test("a reset already in the past shows no countdown", () => {
    const table = buildQuotaTable([antigravity("a", {}, [["Cla", 10, -1]])], NOW);
    expect(table.rows[0]!.cells.claudeGpt?.fiveHour).toEqual({ used: 10 });
  });

  test("countdown text", () => {
    expect(formatCountdown(NOW + 30_000, NOW)).toBe("30s");
    expect(formatCountdown(NOW - 1, NOW)).toBeNull();
    expect(formatCountdown(NOW + 45 * 60_000, NOW)).toBe("45m");
    expect(formatCountdown(NOW + 3 * HOUR + 12 * 60_000, NOW)).toBe("3h 12m");
    expect(formatCountdown(NOW + 53 * HOUR, NOW)).toBe("2d 5h");
    expect(formatCountdown(NOW + 3 * HOUR, NOW, "de")).toBe("3h");
  });

  test("windows a pool column shows stay out of the detail line; the rest keep their order", () => {
    const windows = [
      { label: "Gem", percent: 10 }, { label: "gemini-3-pro · free", percent: 40 },
      { label: "Cla (Weekly)", percent: 20 }, { label: "Opus (Weekly)", percent: 30 },
    ];
    expect(uncoveredWindows(windows).map(window => window.label)).toEqual(["gemini-3-pro · free", "Opus (Weekly)"]);
    expect(uncoveredWindows(undefined)).toEqual([]);
  });

  test("an account refused upstream reads as banned before paused, and verification before reauth", () => {
    const table = buildQuotaTable([
      antigravity("banned", { paused: true, banned: { message: "ToS", pausedAt: NOW, statusCode: 403 } }, [["Cla", 10, 1]]),
      antigravity("paused", { paused: true }),
      antigravity("verify", { needsReauth: true, verifyRequired: true }),
      antigravity("reauth", { needsReauth: true }),
    ], NOW);
    expect(table.rows.map(row => row.flag)).toEqual(["banned", "paused", "verify", "reauth"]);
  });
});
