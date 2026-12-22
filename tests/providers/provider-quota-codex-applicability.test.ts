import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capturePoolQuotaWriter, readCodexAccountRecord, saveCodexAccountCredential } from "../../src/codex/account-store";
import { captureMainQuotaWriter, clearMainAccountInfoCache, observeMainQuotaCredential } from "../../src/codex/main-account-cache";
import { applyAccountQuotaFromUpstreamHeaders, clearAccountQuota, getAccountQuota, hasCurrentMainShortWindowAbsence, poolQuotaRefreshObservedAt, updateAccountQuota } from "../../src/codex/quota";
import type { WhamUsageResponse } from "../../src/codex/quota-types";
import { listCodexAuthAccountsSnapshot } from "../../src/codex/auth-api/account-list";
import { fetchChatGptForwardQuota } from "../../src/providers/quota/vendor-probes-oauth";
import { handleProviderRuntimeCommand } from "../../src/cli/provider-runtime";
import { getDefaultConfig } from "../../src/config";
import { runPassiveRead } from "../../src/lib/passive-read";
import { clearProviderQuotaCache, fetchProviderQuotaReports } from "../../src/providers/quota";
import { handleManagementAPI } from "../../src/server/management-api";
import { bindStoredCodexPoolRoutingForTests } from "../helpers/codex-pool-routing";
import { ManagementRequest } from "../helpers/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const originalHome = process.env.OPENCODEX_HOME;
const originalCodexHome = process.env.CODEX_HOME;
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-codex-applicability-"));
  process.env.OPENCODEX_HOME = home;
  process.env.CODEX_HOME = join(home, "native");
  mkdirSync(process.env.CODEX_HOME);
  writeFileSync(join(process.env.CODEX_HOME, "auth.json"), JSON.stringify({
    tokens: { access_token: "fixture-main-access", account_id: "main-wham" },
  }));
  clearAccountQuota();
  clearMainAccountInfoCache();
  clearProviderQuotaCache();
  bindStoredCodexPoolRoutingForTests();
  saveCodexAccountCredential("team-seat", {
    accessToken: "fixture-team-access", refreshToken: "fixture-team-refresh",
    expiresAt: Date.now() + 3600_000, chatgptAccountId: "team-wham",
  });
});

afterEach(() => {
  setSystemTime();
  clearAccountQuota();
  clearMainAccountInfoCache();
  clearProviderQuotaCache();
  if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = originalHome;
  if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = originalCodexHome;
  removeTreeWithRetry(home);
});

const mainWeek = { used_percent: 30, limit_window_seconds: 604800 };
const teamWeek = { used_percent: 60, limit_window_seconds: 604800 };
const short = { used_percent: 0, limit_window_seconds: 18000 };
const weeklyOnly = { allowed: true, primary_window: mainWeek, secondary_window: null };
const dual = { allowed: true, primary_window: short, secondary_window: teamWeek };

function configForPool() {
  const config = getDefaultConfig();
  config.defaultProvider = "openai";
  config.providers = { openai: { adapter: "openai-responses", authMode: "forward",
    baseUrl: "https://chatgpt.com/backend-api/codex", codexAccountMode: "pool" } };
  config.codexAccounts = [{ id: "team-seat", email: "team@example.test", plan: "team", isMain: false }];
  return config;
}

function wham(main: WhamUsageResponse["rate_limit"], team: WhamUsageResponse["rate_limit"]) {
  return spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname !== "chatgpt.com" || !url.pathname.endsWith("/wham/usage")) {
      throw new Error("unexpected fixture upstream request");
    }
    const isTeam = new Headers(init?.headers).get("ChatGPT-Account-Id") === "team-wham";
    return Response.json({ plan_type: isTeam ? "team" : "self_serve_business_prolite", rate_limit: isTeam ? team : main });
  });
}

test.each([
  { label: "weekly-only Main", main: weeklyOnly, included: 1, excluded: 0, partial: 0 },
  { label: "applicable but unreadable Main short window", main: { ...dual,
    primary_window: { limit_window_seconds: 18000 }, secondary_window: mainWeek }, included: 1, excluded: 1, partial: 1 },
  { label: "legacy Main without window duration", main: { ...weeklyOnly,
    primary_window: { used_percent: 30 } }, included: 1, excluded: 1, partial: 1 },
  { label: "dual-window Main with measured zero", main: { ...dual, secondary_window: mainWeek },
    included: 2, excluded: 0, partial: 0 },
])("Codex coverage through ocx provider quota --json: $label", async ({ main, included, excluded, partial }) => {
  const config = configForPool();
  const upstream = wham(main, dual);
  try {
    await fetchProviderQuotaReports(config, true);
    expect(upstream).toHaveBeenCalledTimes(2);
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe("/api/provider-quotas");
      expect(url.search).toBe("");
      expect(init?.method ?? "GET").toBe("GET");
      const response = await runPassiveRead(() => handleManagementAPI(new ManagementRequest(url), url, config));
      if (!response) throw new Error("missing management route");
      return response;
    };
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await handleProviderRuntimeCommand("quota", ["--json"], { baseUrl: "http://localhost", fetchImpl })).toBe(0);
      const output = String(log.mock.lastCall?.[0]);
      const openai = JSON.parse(output).reports.find((row: { provider: string }) => row.provider === "openai");
      expect(openai.quota.fiveHourPercent).toBe(0);
      expect(openai.quota.weeklyPercent).toBe(35);
      expect(openai.aggregation).toMatchObject({
        includedAccounts: 2, excludedAccounts: 0, missingQuotaAccounts: 0, staleQuotaAccounts: 0,
        partialWindowAccounts: partial, incomplete: partial > 0,
        fiveHour: { includedAccounts: included, excludedAccounts: excluded, incomplete: excluded > 0 },
        weekly: { includedAccounts: 2, excludedAccounts: 0, incomplete: false },
      });
      expect(output).not.toContain("shortWindowAbsent");
    } finally {
      log.mockRestore();
    }
    expect(upstream).toHaveBeenCalledTimes(2);
  } finally {
    upstream.mockRestore();
  }
});

test.each(["unknown observation", "credential replacement"])("a stored pool seat's proven absence is cleared by %s with unchanged usage", async replacement => {
  const config = configForPool();
  const upstream = wham({ ...dual, secondary_window: mainWeek }, {
    ...weeklyOnly, primary_window: teamWeek,
  });
  try {
    const read = () => fetchProviderQuotaReports(config);
    await fetchProviderQuotaReports(config, true);
    expect((await read()).reports[0]?.aggregation).toMatchObject({
      fiveHour: { includedAccounts: 1, excludedAccounts: 0, incomplete: false },
      partialWindowAccounts: 0, incomplete: false,
    });
    if (replacement === "unknown observation") updateAccountQuota("team-seat", 60);
    else saveCodexAccountCredential("team-seat", {
      accessToken: "fixture-replacement-access", refreshToken: "fixture-replacement-refresh",
      expiresAt: Date.now() + 3600_000, chatgptAccountId: "replacement-wham",
    });
    expect((await read()).reports[0]?.aggregation).toMatchObject({
      fiveHour: { includedAccounts: 1, excludedAccounts: 1, incomplete: true },
      partialWindowAccounts: 1, incomplete: true,
    });
    expect(upstream).toHaveBeenCalledTimes(2);
  } finally {
    upstream.mockRestore();
  }
});

test.each(["weekly header", "short declared without usage", "WHAM proof due for renewal"])(
  "weekly-only pool seat after %s",
  async change => {
    const config = configForPool();
    const upstream = wham({ ...dual, secondary_window: mainWeek }, {
      ...weeklyOnly, primary_window: teamWeek,
    });
    try {
      const start = Date.now();
      setSystemTime(start);
      await fetchProviderQuotaReports(config, true);
      const record = readCodexAccountRecord("team-seat");
      if (!record?.credential) throw new Error("missing fixture credential");
      const writer = capturePoolQuotaWriter("team-seat", { ...record.credential, generation: record.generation });
      if (!writer) throw new Error("fixture writer not captured");
      const headers = new Headers(change === "short declared without usage" ? {
        "x-codex-primary-window-minutes": "300",
        "x-codex-secondary-window-minutes": "10080",
        "x-codex-secondary-used-percent": "61",
      } : {
        "x-codex-primary-window-minutes": "10080",
        "x-codex-primary-used-percent": "61",
      });
      const apply = () => applyAccountQuotaFromUpstreamHeaders("team-seat", headers, undefined, undefined, { poolWriter: writer, poolResponse: true });
      const renewalDue = change === "WHAM proof due for renewal";
      if (renewalDue) {
        setSystemTime(start + 25 * 60_000);
        apply();
        setSystemTime(start + 31 * 60_000);
      }
      apply();
      const before = upstream.mock.calls.length;
      const report = (await fetchProviderQuotaReports(config)).reports[0];
      const complete = change !== "short declared without usage";
      expect(report?.aggregation).toMatchObject({
        fiveHour: { includedAccounts: 1, excludedAccounts: complete ? 0 : 1, incomplete: !complete },
        weekly: { includedAccounts: 2, excludedAccounts: 0, incomplete: false },
        partialWindowAccounts: complete ? 0 : 1, incomplete: !complete,
      });
      expect(report?.quota.weeklyPercent).toBeCloseTo((5 * 30 + (renewalDue ? 60 : 61)) / 6, 10);
      const calledAccounts = upstream.mock.calls.slice(before)
        .map(([, init]) => new Headers(init?.headers).get("ChatGPT-Account-Id")).sort();
      expect(calledAccounts).toEqual(renewalDue ? ["main-wham", "team-wham"] : []);
      await fetchProviderQuotaReports(config);
      expect(upstream).toHaveBeenCalledTimes(before + calledAccounts.length);
    } finally {
      upstream.mockRestore();
    }
  },
);


test.each([
  { label: "unknown topology", rate: {} },
  { label: "unreadable short window", rate: { allowed: true, primary_window: { limit_window_seconds: 18000 } } },
])("empty WHAM response retracts pool absence: $label", async ({ rate }) => {
  const config = configForPool();
  const first = wham({ ...dual, secondary_window: mainWeek }, { ...weeklyOnly, primary_window: teamWeek });
  try { await fetchProviderQuotaReports(config, true); } finally { first.mockRestore(); }
  const next = wham({ ...dual, secondary_window: mainWeek }, rate);
  try {
    const report = (await fetchProviderQuotaReports(config, true)).reports[0];
    expect(report?.aggregation).toMatchObject({ fiveHour: { includedAccounts: 1, excludedAccounts: 1, incomplete: true } });
  } finally { next.mockRestore(); }
});

test("provider report revalidates a captured pool absence after a short header", async () => {
  const config = configForPool();
  const upstream = wham({ ...dual, secondary_window: mainWeek }, { ...weeklyOnly, primary_window: teamWeek });
  try {
    const snapshot = await listCodexAuthAccountsSnapshot(config, true);
    expect(snapshot.accounts.find(a => a.id === "team-seat")?.quota?.shortWindowAbsent).toBe(true);
    const record = readCodexAccountRecord("team-seat");
    if (!record?.credential) throw new Error("missing fixture credential");
    const writer = capturePoolQuotaWriter("team-seat", { ...record.credential, generation: record.generation });
    if (!writer) throw new Error("missing writer");
    applyAccountQuotaFromUpstreamHeaders("team-seat", new Headers({
      "x-codex-primary-window-minutes": "300", "x-codex-primary-used-percent": "25",
    }), undefined, undefined, { poolWriter: writer, poolResponse: true });
    const result = await fetchChatGptForwardQuota(config, "openai", config.providers!.openai!, false, Promise.resolve(snapshot));
    if (!result || typeof result !== "object" || !("aggregation" in result)) throw new Error("missing report");
    expect(result.aggregation).toMatchObject({ fiveHour: { includedAccounts: 1, excludedAccounts: 1, incomplete: true } });
  } finally { upstream.mockRestore(); }
});

test("provider report revalidates a captured Main absence after a short header", async () => {
  const config = configForPool();
  const upstream = wham(weeklyOnly, dual);
  try {
    const snapshot = await listCodexAuthAccountsSnapshot(config, true);
    expect(snapshot.accounts.find(account => account.isMain)?.quota?.shortWindowAbsent).toBe(true);
    const writer = captureMainQuotaWriter("main-wham");
    expect(writer).toBeDefined();
    applyAccountQuotaFromUpstreamHeaders("__main__", new Headers({
      "x-codex-primary-window-minutes": "300", "x-codex-primary-used-percent": "25",
    }), undefined, writer);
    const result = await fetchChatGptForwardQuota(config, "openai", config.providers!.openai!, false, Promise.resolve(snapshot));
    if (!result || typeof result !== "object" || !("aggregation" in result)) throw new Error("missing report");
    expect(result.aggregation).toMatchObject({ fiveHour: { includedAccounts: 1, excludedAccounts: 1, incomplete: true } });
  } finally {
    upstream.mockRestore();
  }
});


test.each(["empty WHAM", "credential replacement"])("captured Main absence is invalidated by %s", async change => {
  const config = configForPool();
  const upstream = wham(weeklyOnly, dual);
  try {
    const snapshot = await listCodexAuthAccountsSnapshot(config, true);
    expect(snapshot.accounts.find(account => account.isMain)?.quota?.shortWindowAbsent).toBe(true);
    if (change === "empty WHAM") {
      upstream.mockRestore();
      const empty = wham({}, dual);
      try { await listCodexAuthAccountsSnapshot(config, true); } finally { empty.mockRestore(); }
      expect(getAccountQuota("__main__")?.shortWindowAbsent).toBeUndefined();
    } else {
      expect(observeMainQuotaCredential("fixture-replaced-main-access", "main-wham")).toBeDefined();
    }
    const result = await fetchChatGptForwardQuota(config, "openai", config.providers!.openai!, false, Promise.resolve(snapshot));
    if (!result || typeof result !== "object" || !("aggregation" in result)) throw new Error("missing report");
    expect(result.aggregation).toMatchObject({ fiveHour: { includedAccounts: 1, excludedAccounts: 1, incomplete: true } });
  } finally { upstream.mockRestore(); }
});

test("Main weekly-only headers carry WHAM absence without renewing its clock", async () => {
  const start = Date.now();
  setSystemTime(start);
  const upstream = wham(weeklyOnly, dual);
  try { await listCodexAuthAccountsSnapshot(configForPool(), true); } finally { upstream.mockRestore(); }
  const writer = captureMainQuotaWriter("main-wham");
  const weeklyHeader = () => applyAccountQuotaFromUpstreamHeaders("__main__", new Headers({
    "x-codex-primary-window-minutes": "10080", "x-codex-primary-used-percent": "35",
  }), undefined, writer);
  setSystemTime(start + 25 * 60_000);
  weeklyHeader();
  expect(getAccountQuota("__main__")?.weeklyPercent).toBe(35);
  expect(hasCurrentMainShortWindowAbsence()).toBe(true);
  setSystemTime(start + 31 * 60_000);
  weeklyHeader();
  expect(hasCurrentMainShortWindowAbsence()).toBe(false);
});

test("headers cannot postpone the topology read owed after an empty pool WHAM", async () => {
  const start = Date.now();
  setSystemTime(start);
  const config = configForPool();
  const read = async (rate: WhamUsageResponse["rate_limit"]) => {
    const upstream = wham(dual, rate);
    try { await listCodexAuthAccountsSnapshot(config, true); } finally { upstream.mockRestore(); }
  };
  await read({ ...weeklyOnly, primary_window: teamWeek });
  await read({});
  const record = readCodexAccountRecord("team-seat");
  if (!record?.credential) throw new Error("missing fixture credential");
  const poolWriter = capturePoolQuotaWriter("team-seat", { ...record.credential, generation: record.generation });
  const refreshAge = () => Date.now() - poolQuotaRefreshObservedAt(getAccountQuota("team-seat")!, record);
  for (const minute of [2, 4, 6]) {
    setSystemTime(start + minute * 60_000);
    applyAccountQuotaFromUpstreamHeaders("team-seat", new Headers({
      "x-codex-primary-window-minutes": "10080", "x-codex-primary-used-percent": "61",
    }), undefined, undefined, { poolWriter, poolResponse: true });
    expect(getAccountQuota("team-seat")?.updatedAt).toBe(Date.now());
  }
  expect(refreshAge()).toBe(6 * 60_000);
  // Another inconclusive read restarts the interval, so it cannot turn into a request per read.
  await read({});
  expect(refreshAge()).toBe(0);
  setSystemTime(Date.now() + 11 * 60_000); // Past the shared usage-read pacing for a second failure.
  await read({ ...weeklyOnly, primary_window: teamWeek });
  expect(getAccountQuota("team-seat")?.shortWindowAbsent).toBe(true);
});
