import { afterEach, beforeEach, expect, test } from "bun:test";
import { createTempHome } from "../helpers/temp-home";
import { parseWorkBuddyCredits, normalizeWorkBuddyCredits } from "../../src/providers/workbuddy-credit-balance";
import { fetchWorkBuddyQuota, workBuddyExpiringCredits } from "../../src/providers/quota/workbuddy";
import { TERMINAL_QUOTA_FAILURE } from "../../src/providers/quota/report-cache";
import { clearAccountQuotaCache, clearProviderQuotaCache, fetchProviderAccountQuotas, providerOAuthAccountQuotaMode, fetchProviderQuotaReports } from "../../src/providers/quota";
import { saveCredential, getAccountSet, setAccountPaused, mergeAccountCredential, getAccountCredential } from "../../src/oauth/store";
import { accountHeadroomPercent } from "../../src/oauth/account-quota-rank";
import { cachedProviderQuotaIsExhausted } from "../../src/combos/resolve";
import { providerDecisionWindows } from "../../src/providers/quota-decision-publication";
import type { OAuthCredentials } from "../../src/oauth/types";
import { buildQuotaSummary, formatQuotaPercent } from "../../gui/src/quota-summary";
import { freshQuotaReportsFromResponse } from "../../gui/src/provider-workspace/report";

const originalFetch = globalThis.fetch;
let home: ReturnType<typeof createTempHome>;
beforeEach(() => { home = createTempHome("ocx-workbuddy-quota-"); clearAccountQuotaCache(); clearProviderQuotaCache(); });
afterEach(() => { globalThis.fetch = originalFetch; clearAccountQuotaCache(); clearProviderQuotaCache(); home.remove(); });
const credentials = (suffix = "a"): OAuthCredentials => ({ access: `fixture-access-${suffix}`, refresh: `fixture-refresh-${suffix}`, expires: Date.now() + 3600_000,
  accountId: `fixture-user-${suffix}`, workbuddy: { uid: `fixture-user-${suffix}`, domain: "international" } });
const amounts = (total = "100", used = "0", remaining = "100") => ({ CycleTotalCapacity: total, CycleUsedCapacity: used, CycleRemainCapacity: remaining, CycleFrozenCapacity: "0" });
const summary = () => ({ Packages: [{ PackageCode: "fixture-base", ...amounts() }, { PackageCode: "fixture-gift", ...amounts("250", "0", "250") }],
  TotalCredits: "350", CreditGroups: [{ Kind: "plan_base", ...amounts() }, { Kind: "benefit", ...amounts("250", "0", "250") }] });

test("decimal package totals preserve the reported remaining balance", () => {
  const packages = Array.from({ length: 5 }, () => amounts("1", "0.065", "0.935"));
  const credits = parseWorkBuddyCredits({ Packages: packages })!;
  expect(credits.total).toBe(5);
  expect(credits.remaining).toBe(4.675);
  expect(credits.used).toBe(0.325);
  const groups = packages.map(row => ({ Kind: "benefit", ...row }));
  expect(parseWorkBuddyCredits({ Packages: packages, CreditGroups: groups })?.groups[0]?.remaining).toBe(4.675);
  expect(parseWorkBuddyCredits({ Packages: [{ CycleTotalCapacity: 0.3, CycleUsedCapacity: 0.2 }] })?.remaining).toBe(0.1);
  expect(parseWorkBuddyCredits({ Packages: Array.from({ length: 512 }, () => amounts("0.1", "0", "0.1")) })?.total).toBe(51.2);
  expect(parseWorkBuddyCredits({ Packages: [{ CycleTotalCapacity: 1e-300, CycleUsedCapacity: 0, CycleRemainCapacity: 5e-301 }] })?.remaining).toBe(5e-301);
});

test("quoted decimals keep exact total and remaining text bound to the numeric fields", () => {
  const credits = parseWorkBuddyCredits({ Packages: [amounts("0.5", "0", "0.4975"), amounts("0.5", "0", "0.49750000000000005")] })!;
  expect(credits.exact).toEqual({ total: "1", remaining: "0.99500000000000005" });
  expect([credits.total, credits.remaining]).toEqual([1, Number("0.99500000000000005")]);
  expect(normalizeWorkBuddyCredits(JSON.parse(JSON.stringify(credits)))).toEqual(credits);
  const { exact: _exact, ...numericOnly } = credits;
  expect(normalizeWorkBuddyCredits(numericOnly)).toEqual(numericOnly);
  // Unquoted numbers keep their established shortest-decimal meaning; estimates subtract exactly.
  expect(parseWorkBuddyCredits({ Packages: [{ CycleTotalCapacity: 0.3, CycleUsedCapacity: 0.2 }] })?.exact).toEqual({ total: "0.3", remaining: "0.1" });
  expect(parseWorkBuddyCredits({ Packages: [{ ...amounts("1", "0.75"), CycleRemainCapacity: undefined, CycleFrozenCapacity: "0.5" }] })?.exact)
    .toEqual({ total: "1", remaining: "0" });
  const half = "4503599627370495.5", tiny = `0.${"0".repeat(31)}1`;
  expect(parseWorkBuddyCredits({ Packages: [amounts(half, "0", tiny), amounts(half, "0", tiny)] })?.exact)
    .toEqual({ total: String(Number.MAX_SAFE_INTEGER), remaining: `0.${"0".repeat(31)}2` });
});

test("values without a bounded exact form keep only the numeric projection", () => {
  const long = `0.${"1".repeat(33)}`;
  for (const packages of [
    [{ CycleTotalCapacity: 1e-300, CycleUsedCapacity: 0, CycleRemainCapacity: 5e-301 }],
    [{ CycleTotalCapacity: 5e-324, CycleUsedCapacity: 0, CycleRemainCapacity: 5e-324 }],
    [amounts("1", "0", long)],
    [amounts("1", "0", "0.5"), amounts("1", "0", long)],
  ]) {
    const credits = parseWorkBuddyCredits({ Packages: packages });
    expect(credits).toBeDefined();
    expect(credits).not.toHaveProperty("exact");
  }
  expect(parseWorkBuddyCredits({ Packages: [amounts("1", "0", long)] })?.remaining).toBe(Number(long));
});

test("malformed or inconsistent exact metadata rejects the balance", () => {
  const credits = parseWorkBuddyCredits({ Packages: [amounts("0.5", "0", "0.4975"), amounts("0.5", "0", "0.49750000000000005")] })!;
  for (const exact of [
    null, "1", [], { total: "1" }, { total: 1, remaining: "0.99500000000000005" },
    { total: "1", remaining: "0.9" }, { total: "2", remaining: "0.99500000000000005" },
    { total: "1e0", remaining: "0.99500000000000005" }, { total: "-1", remaining: "0.99500000000000005" },
    { total: "1", remaining: ".99500000000000005" }, { total: "1", remaining: "0.99500000000000005", used: "0" },
    { total: `${"0".repeat(16)}1`, remaining: "0.99500000000000005" },
    { total: `1.${"0".repeat(33)}`, remaining: "0.99500000000000005" },
  ]) expect(normalizeWorkBuddyCredits({ ...credits, exact })).toBeUndefined();
});

test("enterprise decimal balance retains half-percent rounding in the dashboard", async () => {
  globalThis.fetch = (async input => Response.json({ code: 0, data: String(input).endsWith("summary")
    ? { Packages: [] } : { limitNum: "1", credit: "0.285" } })) as typeof fetch;
  const credential = credentials();
  credential.workbuddy!.enterpriseId = "fixture-team";
  const report = await fetchWorkBuddyQuota("workbuddy-ai", credential);
  expect(report).toMatchObject({ quota: { workbuddyCredits: { remaining: 0.715 } } });
  const rows = buildQuotaSummary(freshQuotaReportsFromResponse([report]), provider => provider);
  expect(await dashboardShare(rows[0]?.headline.percent)).toBe("72% left");
  expect(rows[0]?.headline.suggestionPercent).toBe(29);
});

async function dashboardShare(percent: number | undefined) {
  const { DICTS, interpolate } = await import("../../gui/src/i18n/translation-context");
  return formatQuotaPercent(percent, (key, vars) => interpolate(DICTS.en[key], vars));
}

test("enterprise fallback keeps exact metadata for quoted meter values", async () => {
  const percent = async (credit: unknown) => {
    globalThis.fetch = (async input => Response.json({ code: 0, data: String(input).endsWith("summary")
      ? { Packages: [] } : { limitNum: "1", credit } })) as typeof fetch;
    const credential = credentials();
    credential.workbuddy!.enterpriseId = "fixture-team";
    const report = await fetchWorkBuddyQuota("workbuddy-ai", credential);
    const wire = JSON.parse(JSON.stringify(report));
    const window = buildQuotaSummary(freshQuotaReportsFromResponse([wire]), p => p)[0]?.headline;
    return [wire.quota.workbuddyCredits.exact, await dashboardShare(window?.percent), window?.suggestionPercent];
  };
  expect(await percent("0.00499999999999995")).toEqual([{ total: "1", remaining: "0.99500000000000005" }, "100% left", 0]);
  expect(await percent("0.005")).toEqual([{ total: "1", remaining: "0.995" }, "100% left", 1]);
  expect(await percent("2")).toEqual([{ total: "1", remaining: "0" }, "0% left", 100]);
  expect(await percent(5e-324)).toEqual([undefined, "100% left", 0]);
});
function stubSummary(value: unknown) {
  globalThis.fetch = (async (input, init) => {
    expect(String(input)).toStartWith("https://www.workbuddy.ai/billing/meter/");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("user-agent")).toBe("WorkBuddy/5.5.6");
    return Response.json({ code: 0, data: String(input).endsWith("summary") ? value : { Accounts: [], TotalCount: 0 } });
  }) as typeof fetch;
}

test("counts the 100 base + 250 gift balance once, with credit groups as a breakdown", () => {
  const result = parseWorkBuddyCredits(summary())!;
  expect(result).toMatchObject({ total: 350, used: 0, remaining: 350, frozen: 0 });
  expect(result.groups.map(g => [g.kind, g.remaining])).toEqual([["plan_base", 100], ["benefit", 250]]);
  expect(JSON.stringify(result)).not.toContain("PackageCode");
});

test("uses precise remaining capacity and frozen credits, and keeps zero distinct from unknown", () => {
  expect(parseWorkBuddyCredits({ Packages: [{ ...amounts("100", "10.25", "84.75"), CycleFrozenCapacity: "5" }] }))
    .toMatchObject({ used: 10.25, remaining: 84.75, frozen: 5 });
  expect(parseWorkBuddyCredits({ Packages: [{ CycleTotalCapacity: 100, CycleUsedCapacity: 25 }] })?.remaining).toBe(75);
  expect(parseWorkBuddyCredits({ Packages: [] })?.remaining).toBe(0);
  for (const value of [{}, { Packages: [{ CycleTotalCapacity: "bad" }] }, { Packages: Array(513).fill(amounts()) }]) expect(parseWorkBuddyCredits(value)).toBeUndefined();
  expect(normalizeWorkBuddyCredits({ total: Infinity, used: 0, remaining: 0, frozen: 0, groups: [] })).toBeUndefined();
});

test("finds the earliest counted gift expiry, excluding daily slices and unrelated packages", () => {
  const now = Date.UTC(2026, 9, 1), at = Date.UTC(2026, 10, 1, 1, 19, 34);
  const rows = [
    { PackageCode: "gift", CapacityType: 1, CycleCapacityRemainPrecise: "250", DeductionEndTime: at },
    { PackageCode: "gift", CapacityType: 1, CycleCapacityRemain: 10, CycleEndTime: "2026-11-01 09:19:34" },
    { PackageCode: "base", CapacityType: 4, CycleCapacityRemain: 100, DeductionEndTime: now + 1 },
    { PackageCode: "other", CapacityType: 1, CycleCapacityRemain: 50, DeductionEndTime: now + 1 },
  ];
  expect(workBuddyExpiringCredits(rows, new Set(["gift", "base"]), now)).toEqual({ amount: 260, at });
});

test("uses account-owned headers and bounded pagination for package expiry", async () => {
  const calls: string[] = [], at = Date.now() + 86400_000;
  globalThis.fetch = (async (input, init) => {
    const url = String(input), headers = new Headers(init?.headers); calls.push(url);
    expect(headers.get("authorization")).toBe("Bearer fixture-access-a");
    expect(headers.get("x-user-id")).toBe("fixture-user-a");
    expect(headers.get("x-tenant-id")).toBe("fixture-team");
    if (url.endsWith("summary")) return Response.json({ code: 0, data: summary() });
    const body = JSON.parse(String(init?.body));
    expect(body.PackageCodes).toEqual(["fixture-base", "fixture-gift"]);
    expect(body.PageSize).toBe(200);
    return Response.json({ code: 0, data: { TotalCount: url.includes("free") ? 1 : 0,
      Accounts: url.includes("free") ? [{ PackageCode: "fixture-gift", CapacityType: 1, CycleCapacityRemainPrecise: "250", DeductionEndTime: at }] : [] } });
  }) as typeof fetch;
  const cred = credentials(); cred.workbuddy!.enterpriseId = "fixture-team";
  const report = await fetchWorkBuddyQuota("workbuddy-ai", cred);
  expect(report).toMatchObject({ quota: { workbuddyCredits: { remaining: 350, expiring: { amount: 250, at } } } });
  expect(calls).toHaveLength(3);
});

test("a failed detail read keeps the balance; invalid summary is unknown; 401 clears stale evidence", async () => {
  globalThis.fetch = (async input => String(input).endsWith("summary") ? Response.json({ code: 0, data: summary() }) : new Response("", { status: 500 })) as typeof fetch;
  expect(await fetchWorkBuddyQuota("workbuddy-ai", credentials())).toMatchObject({ quota: { workbuddyCredits: { remaining: 350 } } });
  stubSummary({ Packages: [{}] });
  expect(await fetchWorkBuddyQuota("workbuddy-ai", credentials())).toBeNull();
  globalThis.fetch = (async () => new Response("", { status: 401 })) as typeof fetch;
  expect(await fetchWorkBuddyQuota("workbuddy-ai", credentials())).toBe(TERMINAL_QUOTA_FAILURE);
});

test("enterprise meter fills the balance without treating it as personal credit", async () => {
  globalThis.fetch = (async (input, init) => {
    expect(new Headers(init?.headers).get("x-enterprise-id")).toBe("fixture-team");
    return Response.json({ code: 0, data: String(input).endsWith("summary") ? { Packages: [] } : { limitNum: "1000", credit: "12.5" } });
  }) as typeof fetch;
  const cred = credentials(); cred.workbuddy!.enterpriseId = "fixture-team";
  expect(await fetchWorkBuddyQuota("workbuddy-ai", cred)).toMatchObject({ quota: { workbuddyCredits: { total: 1000, used: 12.5, remaining: 987.5 } } });
});

test("the registered quota path is account-isolated, cached, refreshable, and display-only at zero", async () => {
  await saveCredential("workbuddy-ai", credentials()); await saveCredential("workbuddy-ai", credentials("b"));
  let reads = 0;
  globalThis.fetch = (async (_input, init) => {
    reads++;
    const a = new Headers(init?.headers).get("authorization")!.endsWith("a");
    return Response.json({ code: 0, data: { Packages: [amounts(a ? "350" : "500", a ? "350" : "500", "0")] } });
  }) as typeof fetch;
  expect(providerOAuthAccountQuotaMode("workbuddy-ai")).toBe("probe");
  const rows = await fetchProviderAccountQuotas("workbuddy-ai");
  expect(rows.map(row => row.quota?.workbuddyCredits?.total).sort()).toEqual([350, 500]);
  await fetchProviderAccountQuotas("workbuddy-ai"); expect(reads).toBe(2);
  await fetchProviderAccountQuotas("workbuddy-ai", true); expect(reads).toBe(4);
  for (const row of rows) {
    expect(accountHeadroomPercent("workbuddy-ai", row.accountId)).toBeNull();
    expect(cachedProviderQuotaIsExhausted(row.quota, Date.now(), "free-model")).toBe(false);
    expect(providerDecisionWindows(row.quota!)).toEqual([]);
  }
  const id = getAccountSet("workbuddy-ai")!.activeAccountId;
  const cred = getAccountCredential("workbuddy-ai", id)!;
  await mergeAccountCredential("workbuddy-ai", id, { ...cred, workbuddy: { ...cred.workbuddy!, enterpriseId: "fixture-team" } });
  await fetchProviderAccountQuotas("workbuddy-ai"); expect(reads).toBe(5);
  await setAccountPaused("workbuddy-ai", id, true);
  await fetchProviderAccountQuotas("workbuddy-ai", true); expect(reads).toBe(6);
});

test("Overview reports use the selected account and failed refresh preserves stale data until a 401", async () => {
  await saveCredential("workbuddy-ai", credentials());
  stubSummary(summary());
  const config = { port: 10100, defaultProvider: "workbuddy-ai", providers: { "workbuddy-ai": {
    adapter: "workbuddy-ai", baseUrl: "https://www.workbuddy.ai/v2", authMode: "oauth" as const,
  } } };
  const report = await fetchProviderQuotaReports(config, true);
  expect(report.reports[0]?.quota.workbuddyCredits?.remaining).toBe(350);
  await fetchProviderAccountQuotas("workbuddy-ai", true);
  stubSummary({ Packages: [{}] });
  const stale = await fetchProviderAccountQuotas("workbuddy-ai", true);
  expect(stale[0]).toMatchObject({ unavailable: true, quota: { workbuddyCredits: { remaining: 350 } } });
  globalThis.fetch = (async () => new Response("", { status: 401 })) as typeof fetch;
  expect((await fetchProviderAccountQuotas("workbuddy-ai", true))[0]).toMatchObject({ unavailable: true, quota: null });
});
