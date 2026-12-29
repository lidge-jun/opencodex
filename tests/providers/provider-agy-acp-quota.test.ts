/** The provider quota row for Antigravity CLI (ACP): the selected account's windows, display only. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import parity from "../fixtures/acp-parity/agy-usage-cases.json";
import { clearAgyVersionCacheForTests } from "../../src/adapters/agy-acp/binary";
import { clearAgyUsageCacheForTests } from "../../src/adapters/agy-acp/usage";
import { clearProviderQuotaCache, fetchProviderQuotaReports } from "../../src/providers/quota";
import { isDisplayOnlyQuota } from "../../src/providers/quota-types";
import { remainingPercentFromUsed, type UnifiedAccountQuota } from "../../src/providers/quota-unified/types";
import { agyProviderQuota } from "../../src/providers/quota/agy-acp";
import type { OcxConfig } from "../../src/types";

const quota = (extra: Partial<UnifiedAccountQuota> = {}): UnifiedAccountQuota => ({
  provider: "antigravity-acp", accountId: "default", source: "agy-cli", status: "ok",
  groups: parity.cases[0]!.expected.groups as UnifiedAccountQuota["groups"], updatedAt: 1, checkedAt: 1, stale: false, ...extra,
});

describe("agy provider quota row", () => {
  test("maps remaining shares to used windows that never steer key selection", () => {
    const row = agyProviderQuota(quota())!;
    expect(row.customWindows!.map(window => [window.label, Math.round(window.percent)])).toEqual([
      ["Gem", 13], ["Gem (Weekly)", 8], ["Cla", 100], ["Cla (Weekly)", 0],
    ]);
    expect(row.customWindows![0]!.resetAt).toBe(Date.parse("2026-12-27T10:15:37Z"));
    expect(isDisplayOnlyQuota(row)).toBe(true);
    // Exact IEEE-754 drift fractions (e.g. 1 - 0.92 = 0.07999999999999996) must not drift by 1%.
    const driftFractions = [0.92, 0.86, 0.71, 0.58, 0.29, 0.14, 0.07];
    const driftRow = agyProviderQuota(quota({
      groups: [{ id: "gemini", name: "Gemini", buckets: driftFractions.map((remainingFraction, i) => ({ id: `b-${i}`, window: "5h" as const, remainingFraction })) }],
    }))!;
    expect(driftRow.customWindows!.map(w => w.percent)).toEqual([8, 14, 29, 42, 71, 86, 93]);
    expect(driftRow.customWindows!.map(w => remainingPercentFromUsed(w.percent))).toEqual([92, 86, 71, 58, 29, 14, 7]);
  });
  test("no row without a reading", () => {
    for (const status of ["needs_login", "not_eligible", "unavailable", "error"] as const) {
      expect(agyProviderQuota(quota({ status, groups: [], updatedAt: null }))).toBeNull();
    }
  });
});

// The fake CLI is a shebang script, which Windows cannot spawn without a shell.
describe.skipIf(process.platform === "win32")("quota dispatch", () => {
  const saved: Record<string, string | undefined> = {};
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agy-quota-test-"));
    for (const key of ["OPENCODEX_AGY_BIN", "OPENCODEX_HOME"]) saved[key] = process.env[key];
    process.env.OPENCODEX_AGY_BIN = join(dir, "agy");
    process.env.OPENCODEX_HOME = dir;
    clearProviderQuotaCache(); clearAgyUsageCacheForTests(); clearAgyVersionCacheForTests();
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    clearProviderQuotaCache(); clearAgyUsageCacheForTests(); clearAgyVersionCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  });
  const cli = (usage: string) => {
    writeFileSync(join(dir, "agy"), `#!${process.execPath}\nif (process.argv[2] === "--version") console.log("1.6.4"); else if (process.argv[2] === "help") console.error("  usage  Show account quota usage"); else { ${usage} }\n`);
    chmodSync(join(dir, "agy"), 0o755);
  };
  const config = (row: Record<string, unknown> = {}) => ({ defaultProvider: "test-agy", providers: { "test-agy": { adapter: "agy-acp", baseUrl: "http://localhost", ...row } } }) as unknown as OcxConfig;
  const windows = async (force: boolean, row?: Record<string, unknown>) =>
    (await fetchProviderQuotaReports(config(row), force)).reports.find(item => item.provider === "test-agy")?.quota.customWindows?.map(window => window.label);

  test("the provider report carries the selected account's windows, and a sign-out removes them", async () => {
    cli(`console.log(${JSON.stringify(JSON.stringify(parity.cases[0]!.stdout))})`);
    expect(await windows(true)).toEqual(["Gem", "Gem (Weekly)", "Cla", "Cla (Weekly)"]);
    cli(`console.error("Error: Please sign in to view account usage."); process.exit(1)`);
    expect(await windows(true)).toBeUndefined();
  });

  test("with polling off only a forced read starts the CLI", async () => {
    cli(`console.log(${JSON.stringify(JSON.stringify(parity.cases[0]!.stdout))})`);
    expect(await windows(false, { quotaPolling: false })).toBeUndefined();
    expect(await windows(true, { quotaPolling: false })).toHaveLength(4);
  });
});
