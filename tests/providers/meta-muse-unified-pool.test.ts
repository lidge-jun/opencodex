/**
 * Phase 3-Muse-Vibe tests for Meta Muse (MSP 1.4):
 * - Multi-account MSP 1.4 server-side 429 rate-limit observation (`deriveServerMuseLimitObservationsByAccount`)
 * - Cold-start hydrated `projectUnifiedQuotas` (SSE `response.subscription_usage` + multi-account 429 + `extensions.museMsp`)
 * - Unified pool selection (`sticky-cache`, pre-flight 0% skip, D12 zero-output 429 failover, 403 plan refusal non-rotation)
 * - Circuit-breaker state reporting via `unified-pool-contract.ts` (single-account & multi-account, cooldowns + 429 observations)
 * - D0-1 OAuth path preservation (`provider-table.ts` untouched).
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpCleanupError } from "../../src/adapters/acp-core/process";
import { saveConfig } from "../../src/config";
import { oauthAccountLogLabel } from "../../src/codex/account-label";
import { captureConfigGeneration, resetStateStoreSweeperForTests } from "../../src/lib/state-store-sweeper";
import {
  clearGenericAccountCooldown,
  clearGenericFailoverHealth,
  preferredInitialAccount,
  rotateGenericOAuthAccountOn429,
  rotateGenericOAuthAccountOnRefusal,
} from "../../src/oauth/generic-account-failover";
import { clearPoolRotationState } from "../../src/oauth/pool-kernel";
import { OAUTH_PROVIDERS } from "../../src/oauth/provider-table";
import { getAccountSet, markAccountNeedsReauth, saveCredential, setAccountPaused, setActiveAccount } from "../../src/oauth/store";
import {
  collectProviderCircuitStates,
  nonCodexLivePoolHealthEvidence,
} from "../../src/providers/account-pool/unified-pool-contract";
import { isMetaMusePlanRefusal } from "../../src/providers/meta-muse-plan-refusal";
import {
  MUSE_CLI_ACCOUNT_KEY,
  MUSE_CLI_BIN_ENV,
  buildMuseMspEnv,
  getMuseMspCliProbeState,
  isDeniedMuseEnvKey,
  museServeProbeArgs,
  probeMuseMspModels,
  recordMuseMspUsageObservation,
  resetMuseMspUsageObservations,
} from "../../src/providers/muse-msp-runtime";
import {
  MUSE_MSP_WEEKLY_MINS,
  MUSE_RPC_BACKPRESSURED,
  MUSE_RPC_OVERLOADED,
  classifyMuseMspFailure,
  classifyMuseMspRpcError,
  parseMuseMspSubscriptionUsage,
  validateMuseInitializeResult,
} from "../../src/providers/muse-msp-wire";
import { parseMuseSubscriptionUsage, MUSE_SUBSCRIPTION_USAGE_TYPE } from "../../src/providers/muse-subscription-usage";
import {
  clearAccountQuotaCache,
  clearProviderQuotaCache,
  recordPassiveAccountQuota,
  resetProviderQuotaReconcileStateForTests,
} from "../../src/providers/quota";
import {
  captureReportOwner,
  setProviderQuotaReportCache,
} from "../../src/providers/quota/report-cache";
import {
  deriveServerMuseLimitObservation,
  deriveServerMuseLimitObservationsByAccount,
  MUSE_OBSERVATION_SOURCE,
  MUSE_PROVIDER_ID,
} from "../../src/providers/quota-unified/muse-observation";
import { projectUnifiedQuotas } from "../../src/providers/quota-unified/unified-projection";
import { handleManagementAPI } from "../../src/server/management-api";
import { addRequestLog, clearRequestLogsForTests } from "../../src/server/request-log";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let prevHome: string | undefined;
let testDir = "";

function museConfig(extra: Partial<OcxConfig["providers"]["meta-muse"]> = {}): OcxConfig {
  return {
    port: 10100,
    hostname: "127.0.0.1",
    defaultProvider: MUSE_PROVIDER_ID,
    providers: {
      [MUSE_PROVIDER_ID]: {
        adapter: "openai-responses",
        authMode: "oauth",
        baseUrl: "https://api.meta.ai/v1",
        oauthAccountFailover: { enabled: true, strategy: "sticky-cache" },
        ...extra,
      },
    },
  } as OcxConfig;
}

beforeEach(() => {
  prevHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-muse-p3-"));
  process.env.OPENCODEX_HOME = testDir;
  clearGenericFailoverHealth();
  clearPoolRotationState();
  clearAccountQuotaCache();
  clearProviderQuotaCache();
  resetProviderQuotaReconcileStateForTests();
  resetStateStoreSweeperForTests();
  clearRequestLogsForTests();
  resetMuseMspUsageObservations();
});

afterEach(() => {
  clearGenericFailoverHealth();
  clearPoolRotationState();
  clearAccountQuotaCache();
  clearProviderQuotaCache();
  resetProviderQuotaReconcileStateForTests();
  resetStateStoreSweeperForTests();
  clearRequestLogsForTests();
  resetMuseMspUsageObservations();
  if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = prevHome;
  if (testDir) removeTreeWithRetry(testDir);
});

describe("Meta Muse MSP 1.4 multi-account observation & unified projection", () => {
  async function loggedMuseLimit() {
    const config = { ...museConfig(), port: 17391 };
    await saveCredential(MUSE_PROVIDER_ID, { access: "LLM|1|a", refresh: "LLM|1|a", expires: Date.now() + 3_600_000,
      accountId: "muse-a" } as never, { addAccount: true });
    const id = getAccountSet(MUSE_PROVIDER_ID)!.accounts[0]!.id;
    const timestamp = Date.now();
    const resetAt = timestamp + 120_000;
    addRequestLog({
      id: "muse-roster", timestamp, method: "POST", path: "/v1/responses", model: "meta-muse/muse-spark",
      provider: MUSE_PROVIDER_ID, accountLogLabel: oauthAccountLogLabel(id, MUSE_PROVIDER_ID),
      status: 429, errorCode: "rate_limit_exceeded", rateLimitResetAt: resetAt, durationMs: 1, stream: true,
    } as never);
    const baseUrl = "http://127.0.0.1:17391";
    const request = async (req: Request) => {
      const url = new URL(req.url);
      req.headers.set("host", url.host);
      return (await handleManagementAPI(req, url, config, {}, "admin-token", undefined, { trustedLoopback: true }))!;
    };
    const read = async (query = "") => {
      const req = new Request(baseUrl + "/api/oauth/accounts?provider=meta-muse" + query,
        { headers: { "X-OpenCodex-Pool-Circuits": "1" } });
      const res = await request(req);
      expect(res.status).toBe(200);
      return res.json();
    };
    return { id, config, resetAt, read, request, baseUrl };
  }

  test.each(["paused", "reauth"])("log-only Muse cooldown stays inline for a %s account outside the pool", async state => {
    const { id, config, resetAt, read } = await loggedMuseLimit();
    if (state === "paused") await setAccountPaused(MUSE_PROVIDER_ID, id, true);
    else await markAccountNeedsReauth(MUSE_PROVIDER_ID, id, true);
    const roster = await read();
    expect(roster.accounts[0]).toMatchObject({ id, circuitState: "open", ...(state === "paused"
      ? { paused: true, healthLabel: "Rate limited", health: { status: "cooldown", until: new Date(resetAt).toISOString() } }
      : { health: { status: "reauth_required" } }) });
    expect(roster.pool.circuitState).toBe("closed");
    expect(roster.pool.accountCircuitStates).toEqual({});
    expect(collectProviderCircuitStates(config, MUSE_PROVIDER_ID, "generic").accountCircuitStates).toEqual({});
    expect(nonCodexLivePoolHealthEvidence(config, MUSE_PROVIDER_ID)).toBeUndefined();
    expect(clearGenericAccountCooldown(MUSE_PROVIDER_ID, id)).toBe(true);
    expect((await read()).accounts[0].circuitState).toBe("closed");
  });

  test("a log-only Muse 429 agrees across OAuth health, roster circuits and account list until cleared", async () => {
    const { id, config, resetAt, read, request, baseUrl } = await loggedMuseLimit();
    for (const query of ["", "&quota=1"]) {
      const roster = await read(query);
      expect(roster.pool).toMatchObject({ circuitState: "open", accountCircuitStates: { [id]: "open" } });
      expect(roster.accounts[0]).toMatchObject({ id, circuitState: "open", healthLabel: "Rate limited",
        health: { status: "cooldown", scope: "account", until: new Date(resetAt).toISOString() } });
    }
    const { cmdAccount } = await import("../../src/cli/account");
    const stdout = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await cmdAccount(["list", MUSE_PROVIDER_ID, "--json"], { baseUrl, loadConfigImpl: () => config,
        fetchImpl: ((input, init) => request(new Request(input, init))) as typeof fetch })).toBe(0);
      const cli = JSON.parse(String(stdout.mock.calls.at(-1)?.[0]));
      expect(cli.accounts[0]).toMatchObject({ id, circuitState: "open", health: "Rate limited" });
      expect(cli.accounts[0].healthAction).toContain("cooldown");
      expect(cli.pools[0].accountCircuitStates[id]).toBe("open");
    } finally { stdout.mockRestore(); }
    expect(clearGenericAccountCooldown(MUSE_PROVIDER_ID, id)).toBe(true);
    const cleared = await read();
    expect(cleared.accounts[0]).toMatchObject({ id, circuitState: "closed", healthLabel: "Healthy" });
    expect(cleared.pool.accountCircuitStates[id]).toBe("closed");
  });

  test("manual Muse cooldown clear supersedes retained 429s until another request is limited", async () => {
    const config = museConfig();
    const now = Date.now();
    await saveCredential(MUSE_PROVIDER_ID, { access: "LLM|1|a", refresh: "LLM|1|a", expires: now + 3_600_000, accountId: "muse-a" } as never, { addAccount: true });
    const id = getAccountSet(MUSE_PROVIDER_ID)!.accounts[0]!.id;
    const limit = (timestamp: number) => addRequestLog({
      id: String(timestamp), timestamp, method: "POST", path: "/v1/responses", model: "meta-muse/muse-spark",
      provider: MUSE_PROVIDER_ID, accountLogLabel: oauthAccountLogLabel(id, MUSE_PROVIDER_ID),
      status: 429, errorCode: "rate_limit_exceeded", rateLimitResetAt: timestamp + 120_000,
      durationMs: 1, stream: true,
    } as never);
    const started = Date.now();
    limit(started);
    const state = (time: number) => collectProviderCircuitStates(config, MUSE_PROVIDER_ID, "generic", time).circuitState;
    expect(state(started)).toBe("open");
    expect(clearGenericAccountCooldown(MUSE_PROVIDER_ID, "unknown")).toBe(false);
    const url = new URL("http://127.0.0.1:17391/api/oauth/accounts/clear-cooldown");
    const req = new Request(url, { method: "POST", headers: { host: url.host, "content-type": "application/json" },
      body: JSON.stringify({ provider: MUSE_PROVIDER_ID, accountId: id }) });
    const response = await handleManagementAPI(req, url, { ...config, port: 17391 }, {}, "admin-token", undefined, { trustedLoopback: true });
    expect(response?.status).toBe(200);
    expect(await response!.json()).toEqual({ ok: true, cleared: true });
    expect(clearGenericAccountCooldown(MUSE_PROVIDER_ID, id)).toBe(false);
    expect(state(started)).toBe("closed");
    expect(nonCodexLivePoolHealthEvidence(config, MUSE_PROVIDER_ID, started)).toBeUndefined();
    const next = Date.now() + 1;
    limit(next);
    expect(state(next)).toBe("open");
    expect(nonCodexLivePoolHealthEvidence(config, MUSE_PROVIDER_ID, next)?.cooldownUntilMs).toBe(next + 120_000);
  });

  test("a Muse observation cannot predate the current account or override a newer reading", () => {
    const now = Date.now();
    const set = { activeAccountId: "a", accounts: [{ id: "a", addedAt: now - 50 }] };
    const log = { provider: MUSE_PROVIDER_ID, status: 429, errorCode: "rate_limit_exceeded",
      accountLogLabel: oauthAccountLogLabel("a", MUSE_PROVIDER_ID), timestamp: now - 100, rateLimitResetAt: now + 5000 };
    expect(deriveServerMuseLimitObservation(museConfig(), [log], now, set as never)).toBeNull();
    expect(deriveServerMuseLimitObservation(museConfig(), [{ ...log, timestamp: now }], now, set as never)?.resetAt).toBe(now + 5000);
  });

  test("a Muse CLI reset invalidates even an outstanding probe", async () => {
    const binary = join(testDir, "missing");
    const first = probeMuseMspModels({ binary });
    resetMuseMspUsageObservations(testDir);
    await first;
    expect(getMuseMspCliProbeState()).toBeUndefined();
  });

  test("a superseded Muse CLI probe cannot replace newer results", async () => {
    const blocker = Promise.withResolvers<void>();
    const first = probeMuseMspModels({
      binary: process.execPath,
      createWorkspace: async () => { await blocker.promise; throw new Error("old"); },
    });
    const latest = await probeMuseMspModels({ binary: join(testDir, "missing") });
    blocker.resolve();
    await first;
    expect(getMuseMspCliProbeState()?.status).toBe(latest.status);
  });

  test("the Muse CLI quota row is visible without stored OAuth accounts", async () => {
    expect(getAccountSet(MUSE_PROVIDER_ID)).toBeFalsy();
    recordMuseMspUsageObservation(MUSE_CLI_ACCOUNT_KEY, { updatedAt: Date.now(), fiveHourPercent: 37 });
    const snapshot = await projectUnifiedQuotas(museConfig(), { requestLogs: [] });
    expect(snapshot.providers.find(row => row.provider === MUSE_PROVIDER_ID)?.accounts).toMatchObject([
      { accountId: MUSE_CLI_ACCOUNT_KEY, active: false, windows: [{ usedPercent: 37 }] },
    ]);
  });

  test("Muse probes share identical egress but keep inherited and direct requests separate", async () => {
    const binary = join(testDir, "absent");
    const inherited = probeMuseMspModels({ binary });
    const shared = probeMuseMspModels({ binary, provider: {} });
    const direct = probeMuseMspModels({ binary, provider: { proxy: null } });
    await Promise.all([inherited, shared, direct]);
    expect(inherited).toBe(shared);
    expect(inherited).not.toBe(direct);
  });

  test("a failed Muse CLI refresh marks the retained last-good windows unavailable", async () => {
    recordMuseMspUsageObservation(MUSE_CLI_ACCOUNT_KEY, { updatedAt: Date.now(), fiveHourPercent: 37 });
    const probe = await probeMuseMspModels({
      binary: process.execPath,
      runCli: async () => ({ ok: false, exitCode: 1, stdout: "", stderr: "subscription required",
        timedOut: false, aborted: false, overflowed: false, spawnFailed: false }),
    });
    expect(probe.status).toBe("not_eligible");
    const snapshot = await projectUnifiedQuotas(museConfig(), { requestLogs: [] });
    expect(snapshot.providers[0]?.accounts[0]).toMatchObject({
      accountId: MUSE_CLI_ACCOUNT_KEY, quotaUnavailable: true, windows: [{ usedPercent: 37 }],
    });
  });

  test("deriveServerMuseLimitObservationsByAccount tracks every non-paused/non-reauth account independently", () => {
    const now = Date.parse("2026-12-27T12:00:00Z");
    const config = museConfig();
    const accountSet = {
      activeAccountId: "muse-a",
      accounts: [
        { id: "muse-a", paused: false, needsReauth: false },
        { id: "muse-b", paused: false, needsReauth: false },
        { id: "muse-c", paused: true, needsReauth: false },
      ],
    };
    const labelA = oauthAccountLogLabel("muse-a", MUSE_PROVIDER_ID);
    const labelB = oauthAccountLogLabel("muse-b", MUSE_PROVIDER_ID);
    const labelC = oauthAccountLogLabel("muse-c", MUSE_PROVIDER_ID);

    const logs = [
      // Account A: 429 superseded by newer-started 200 (even though 429 appears later in array)
      { provider: MUSE_PROVIDER_ID, accountLogLabel: labelA, status: 200, timestamp: now - 1_000 },
      { provider: MUSE_PROVIDER_ID, accountLogLabel: labelA, status: 429, errorCode: "rate_limit_exceeded", timestamp: now - 5_000, rateLimitResetAt: now + 3_600_000 },
      // Account B (non-active!): live 429 with future reset
      { provider: MUSE_PROVIDER_ID, accountLogLabel: labelB, status: 429, errorCode: "rate_limit_exceeded", timestamp: now - 2_000, rateLimitResetAt: now + 7_200_000 },
      // Account C (paused): must be ignored
      { provider: MUSE_PROVIDER_ID, accountLogLabel: labelC, status: 429, errorCode: "rate_limit_exceeded", timestamp: now - 2_000, rateLimitResetAt: now + 7_200_000 },
    ];

    const byAccount = deriveServerMuseLimitObservationsByAccount(config, logs, now, accountSet as never);
    expect(byAccount.has("muse-a")).toBe(false);
    expect(byAccount.has("muse-c")).toBe(false);
    expect(byAccount.get("muse-b")).toMatchObject({
      accountId: "muse-b",
      observedAt: now - 2_000,
      resetAt: now + 7_200_000,
    });
    // Active-account helper still returns null since active account A recovered with 200
    expect(deriveServerMuseLimitObservation(config, logs, now, accountSet as never)).toBeNull();
  });

  test("projectUnifiedQuotas hydrates disk-persisted SSE quotas and merges multi-account 429 observations + fresher 429 over stale held report", async () => {
    const now = Date.now() + 120_000;
    const config = museConfig();
    await saveCredential(MUSE_PROVIDER_ID, { access: "LLM|1|a", refresh: "LLM|1|a", expires: now + 3_600_000, accountId: "muse-a" } as never, { addAccount: true });
    await saveCredential(MUSE_PROVIDER_ID, { access: "LLM|1|b", refresh: "LLM|1|b", expires: now + 3_600_000, accountId: "muse-b" } as never, { addAccount: true });
    const [acctA, acctB] = getAccountSet(MUSE_PROVIDER_ID)!.accounts.map(r => r.id) as [string, string];
    await setActiveAccount(MUSE_PROVIDER_ID, acctA);

    // Record an older SSE reading alongside newer retained request observations.
    const sseQuota = parseMuseSubscriptionUsage({
      type: MUSE_SUBSCRIPTION_USAGE_TYPE,
      subscription: {
        window: { used_percent: 45, resets_at: Math.floor((now + 3_600_000) / 1000), window_duration_mins: 300 },
        weekly: { used_percent: 20, resets_at: Math.floor((now + 86_400_000) / 1000) },
      },
    })!;
    sseQuota.updatedAt = now - 60_000;
    recordPassiveAccountQuota(MUSE_PROVIDER_ID, acctA, sseQuota, captureConfigGeneration());

    // Seed an older held report for meta-muse; newer 429 on acctA must supersede it
    const staleReport = {
      provider: MUSE_PROVIDER_ID,
      label: "Muse Code",
      source: "meta-muse:key-endpoint",
      observed: true,
      updatedAt: now - 120_000,
      quota: { fiveHourPercent: 45, fiveHourResetAt: now + 3_600_000, updatedAt: now - 120_000 },
    };
    captureReportOwner(MUSE_PROVIDER_ID, config.providers[MUSE_PROVIDER_ID]!)(staleReport);
    setProviderQuotaReportCache({
      key: "muse-stale",
      ts: now - 120_000,
      response: { generatedAt: now - 120_000, reports: [staleReport] },
    });

    const resetA = now + 5_400_000;
    const resetB = now + 9_000_000;
    const logs = [
      {
        provider: MUSE_PROVIDER_ID,
        accountLogLabel: oauthAccountLogLabel(acctA, MUSE_PROVIDER_ID),
        status: 429,
        errorCode: "rate_limit_exceeded",
        timestamp: now - 10_000,
        rateLimitResetAt: resetA,
      },
      {
        provider: MUSE_PROVIDER_ID,
        accountLogLabel: oauthAccountLogLabel(acctB, MUSE_PROVIDER_ID),
        status: 429,
        errorCode: "rate_limit_exceeded",
        timestamp: now - 5_000,
        rateLimitResetAt: resetB,
      },
    ];

    const snapshot = await projectUnifiedQuotas(config, { now: () => now, requestLogs: logs as never });
    const muse = snapshot.providers.find(p => p.provider === MUSE_PROVIDER_ID);
    expect(muse).toBeDefined();
    expect(muse?.source).toBe(MUSE_OBSERVATION_SOURCE);
    expect(muse?.extensions?.museMsp).toEqual({
      observedAt: now - 10_000,
      resetAt: resetA,
      source: MUSE_OBSERVATION_SOURCE,
    });
    const rowA = muse?.accounts.find(a => a.accountId === acctA);
    const rowB = muse?.accounts.find(a => a.accountId === acctB);
    expect(rowA?.windows.some(w => w.rejected === true && w.resetAt === resetA)).toBe(true);
    expect(rowB?.windows.some(w => w.rejected === true && w.resetAt === resetB)).toBe(true);

    // New passive usage can arrive on an earlier stream without refreshing the held report.
    for (const updatedAt of [now - 10_000, now - 1_000]) {
      recordPassiveAccountQuota(MUSE_PROVIDER_ID, acctA, { ...sseQuota, updatedAt, fiveHourPercent: 21 }, captureConfigGeneration());
      const current = (await projectUnifiedQuotas(config, { now: () => now, requestLogs: logs as never })).providers[0]!;
      expect(deriveServerMuseLimitObservation(config, logs, now)).toBeNull();
      expect(current.accounts.find(a => a.accountId === acctA)?.windows.some(w => w.rejected)).toBe(false);
      expect(current.source).not.toBe(MUSE_OBSERVATION_SOURCE);
      expect(current.updatedAt).toBe(updatedAt);
      expect(current.windows.find(w => w.kind === "five_hour")?.usedPercent).toBe(21);
      expect(current.windows.some(w => w.rejected)).toBe(false);
    }
  });
});

describe("Meta Muse unified pool (sticky-cache, pre-flight 0% skip, D12 429, circuit-breaker, D0-1)", () => {
  test("sticky-cache pins healthy active account, pre-flight skips 0%-remaining active to unmeasured sibling, and D12 429 skips spent sibling", async () => {
    const now = Date.now();
    const config = museConfig();
    saveConfig(config);
    await saveCredential(MUSE_PROVIDER_ID, { access: "LLM|1|a", refresh: "LLM|1|a", expires: now + 3_600_000, accountId: "muse-a" } as never, { addAccount: true });
    await saveCredential(MUSE_PROVIDER_ID, { access: "LLM|1|b", refresh: "LLM|1|b", expires: now + 3_600_000, accountId: "muse-b" } as never, { addAccount: true });
    await saveCredential(MUSE_PROVIDER_ID, { access: "LLM|1|c", refresh: "LLM|1|c", expires: now + 3_600_000, accountId: "muse-c" } as never, { addAccount: true });
    const [acctA, acctB, acctC] = getAccountSet(MUSE_PROVIDER_ID)!.accounts.map(r => r.id) as [string, string, string];
    await setActiveAccount(MUSE_PROVIDER_ID, acctA);
    resetProviderQuotaReconcileStateForTests();

    // Healthy active account stays sticky
    expect(preferredInitialAccount(config, MUSE_PROVIDER_ID, now)).toBeNull();

    // Mark active account A at 100% used (0% remaining) with future reset; sticky-cache pre-flight skips A -> B
    recordPassiveAccountQuota(
      MUSE_PROVIDER_ID,
      acctA,
      { fiveHourPercent: 100, fiveHourResetAt: now + 3_600_000, updatedAt: now },
      captureConfigGeneration(),
    );
    expect(preferredInitialAccount(config, MUSE_PROVIDER_ID, now)).toBe(acctB);

    // Also mark B as 100% spent; D12 reactive 429 rotation from A skips spent B -> C
    recordPassiveAccountQuota(
      MUSE_PROVIDER_ID,
      acctB,
      { fiveHourPercent: 100, fiveHourResetAt: now + 3_600_000, updatedAt: now },
      captureConfigGeneration(),
    );
    expect(rotateGenericOAuthAccountOn429(config, MUSE_PROVIDER_ID, acctA, "120", now)).toBe(acctC);

    // 403 plan refusal NEVER rotates or cools
    expect(isMetaMusePlanRefusal(403, {
      error: {
        code: "client_attestation_denied",
        message: "This API key is billed to a Muse Code subscription. Muse Code subscriptions cover requests from the Muse Code client only. Use it in Muse Code, or use a pay-as-you-go API key for other clients.",
      },
    })).toBe(true);
    expect(rotateGenericOAuthAccountOnRefusal(config, MUSE_PROVIDER_ID, acctC, "auth", null, now)).toBeNull();
  });

  test("unified-pool-contract reports live Meta Muse circuit-breaker states from both cooldowns and MSP 1.4 429 observations (single & multi-account)", async () => {
    const now = Date.now() + 5000;
    const config = museConfig();
    await saveCredential(MUSE_PROVIDER_ID, { access: "LLM|1|a", refresh: "LLM|1|a", expires: now + 3_600_000, accountId: "muse-a" } as never, { addAccount: true });
    const [acctA] = getAccountSet(MUSE_PROVIDER_ID)!.accounts.map(r => r.id) as [string];
    await setActiveAccount(MUSE_PROVIDER_ID, acctA);

    // Single-account Muse: initially closed
    expect(collectProviderCircuitStates(config, MUSE_PROVIDER_ID, "generic", now)).toEqual({
      circuitState: "closed",
      accountCircuitStates: { [acctA]: "closed" },
    });
    expect(nonCodexLivePoolHealthEvidence(config, MUSE_PROVIDER_ID, now)).toBeUndefined();

    // Single-account 429 recorded in request log opens circuit + routing health
    const resetA = now + 1_800_000;
    addRequestLog({
      id: "muse-log-1",
      timestamp: now - 1_000,
      method: "POST",
      path: "/v1/responses",
      model: "meta-muse/muse-spark",
      provider: MUSE_PROVIDER_ID,
      accountLogLabel: oauthAccountLogLabel(acctA, MUSE_PROVIDER_ID),
      status: 429,
      errorCode: "rate_limit_exceeded",
      rateLimitResetAt: resetA,
      durationMs: 120,
      stream: true,
    } as never);

    expect(collectProviderCircuitStates(config, MUSE_PROVIDER_ID, "generic", now)).toEqual({
      circuitState: "open",
      accountCircuitStates: { [acctA]: "open" },
    });
    expect(nonCodexLivePoolHealthEvidence(config, MUSE_PROVIDER_ID, now)).toEqual({
      cooldownUntilMs: resetA,
    });

    // Adding a second healthy account B transitions provider aggregate to half-open and restores routing health
    await saveCredential(MUSE_PROVIDER_ID, { access: "LLM|1|b", refresh: "LLM|1|b", expires: now + 3_600_000, accountId: "muse-b" } as never, { addAccount: true });
    const acctB = getAccountSet(MUSE_PROVIDER_ID)!.accounts.find(r => r.id !== acctA)!.id;
    expect(collectProviderCircuitStates(config, MUSE_PROVIDER_ID, "generic", now)).toEqual({
      circuitState: "half-open",
      accountCircuitStates: { [acctA]: "open", [acctB]: "closed" },
    });
    expect(nonCodexLivePoolHealthEvidence(config, MUSE_PROVIDER_ID, now)).toBeUndefined();

    // Cooling B via generic 429 rotation opens both -> provider open
    const next = rotateGenericOAuthAccountOn429(config, MUSE_PROVIDER_ID, acctB, "120", now);
    expect(next).toBe(acctA);
    expect(collectProviderCircuitStates(config, MUSE_PROVIDER_ID, "generic", now)).toEqual({
      circuitState: "open",
      accountCircuitStates: { [acctA]: "open", [acctB]: "open" },
    });
    expect(nonCodexLivePoolHealthEvidence(config, MUSE_PROVIDER_ID, now)?.cooldownUntilMs).toBeGreaterThanOrEqual(resetA);

    // Clear cooldown on B brings provider back to half-open
    expect(clearGenericAccountCooldown(MUSE_PROVIDER_ID, acctB)).toBe(true);
    expect(collectProviderCircuitStates(config, MUSE_PROVIDER_ID, "generic", now)).toEqual({
      circuitState: "half-open",
      accountCircuitStates: { [acctA]: "open", [acctB]: "closed" },
    });
  });

  test("D0-1: existing Meta Muse OAuth provider-table login/import contract remains 100% intact", () => {
    const provider = OAUTH_PROVIDERS[MUSE_PROVIDER_ID];
    expect(provider).toBeDefined();
    expect(typeof provider?.login).toBe("function");
    expect(typeof provider?.refresh).toBe("function");
    expect(provider?.providerConfig?.authMode).toBe("oauth");
    expect(provider?.defaultRefreshPolicy).toBe("disabled");
  });
});

describe("Meta Muse MSP 1.4 wire, env hygiene, isolated CLI probe & newest-observation circuit states", () => {
  const shellLiteral = (value: string): string => "'" + value.replaceAll("'", "'\"'\"'") + "'";

  test.skipIf(process.platform === "win32")("rejoining an inherited Muse probe restores its right to publish after direct egress", async () => {
    const binary = join(testDir, "muse");
    const release = join(testDir, "release");
    writeFileSync(binary, `#!/bin/sh
if [ -n "$HTTPS_PROXY" ]; then
  while [ ! -f ${shellLiteral(release)} ]; do sleep 0.01; done
  echo 'subscription required' >&2
else
  echo 'authentication required' >&2
fi
exit 1
`, { mode: 0o700 });
    const previous = process.env.HTTPS_PROXY;
    process.env.HTTPS_PROXY = "http://proxy.example:3128";
    try {
      const inherited = probeMuseMspModels({ binary });
      const direct = probeMuseMspModels({ binary, provider: { proxy: null } });
      const joined = probeMuseMspModels({ binary });
      const earlier = await direct;
      writeFileSync(release, "");
      const result = await joined;
      expect(joined).toBe(inherited);
      expect(earlier.status).toBe("needs_login");
      expect(result.status).toBe("not_eligible");
      expect(getMuseMspCliProbeState()?.status).toBe("not_eligible");
    } finally {
      if (previous === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = previous;
    }
  });

  test("read-only probe args, case-insensitive META_API_KEY stripping, and MUSE_NO_AUTO_UPDATE=1", () => {
    expect(museServeProbeArgs()).toEqual(["serve", "--disable-shell", "--disable-write", "--no-session-log"]);

    for (const denied of ["META_API_KEY", "meta_api_key", "Meta_Api_Key", "MUSE_API_KEY", "OPENAI_API_KEY", "OPENCODEX_HOME", "OCX_TOKEN"]) {
      expect(isDeniedMuseEnvKey(denied), denied).toBe(true);
    }

    const env = buildMuseMspEnv(
      { tmp: "/tmp/ws/.tmp" },
      undefined,
      {
        PATH: "/usr/bin",
        HOME: "/home/tester",
        meta_api_key: "must-strip-lower",
        META_API_KEY: "must-strip-upper",
        MUSE_API_KEY: "must-not-inherit-host",
        OPENAI_API_KEY: "must-strip-openai",
      },
    );
    expect(env.MUSE_NO_AUTO_UPDATE).toBe("1");
    expect(env.META_API_KEY).toBeUndefined();
    expect(env.meta_api_key).toBeUndefined();
    expect(env.MUSE_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
  });

  test("MSP 1.4 schema validation, error/admission classification, usage projection, clock-skew guard & 2000-unit failure scan", () => {
    expect(validateMuseInitializeResult({ schema: { version: 1, fingerprint: "msp-1.4-abc" } })).toEqual({
      version: 1,
      fingerprint: "msp-1.4-abc",
    });
    expect(validateMuseInitializeResult({ schema: { version: 2, fingerprint: "bad" } })).toBeNull();
    expect(validateMuseInitializeResult({ schema: { version: 1, fingerprint: "" } })).toBeNull();

    expect(classifyMuseMspRpcError({ code: MUSE_RPC_OVERLOADED, message: "busy", data: { kind: "overloaded" } })).toMatchObject({
      nothingAdmitted: true,
      admissionRefusal: false,
      failureClass: "usage_limit",
    });
    expect(classifyMuseMspRpcError({ code: MUSE_RPC_BACKPRESSURED, message: "queue full", data: { kind: "backpressured" } })).toMatchObject({
      nothingAdmitted: true,
      admissionRefusal: true,
      failureClass: "usage_limit",
    });
    expect(classifyMuseMspRpcError({ code: -32602, message: "too big", data: { kind: "inputTooLarge" } })).toMatchObject({
      nothingAdmitted: false,
      admissionRefusal: true,
    });

    const now = Date.parse("2026-12-27T12:00:00Z");
    const usage = parseMuseMspSubscriptionUsage({
      observedAtMs: now,
      tier: "pro",
      window: { usedPercent: 105, windowDurationMins: 299.6, resetsAtMs: now + 3_600_000 },
      weekly: { usedPercent: 42.5, resetsAtMs: now + 86_400_000 },
    }, now);
    expect(usage).not.toBeNull();
    expect(usage?.windowDurationMins).toBe(300);
    expect(usage?.weeklyDurationMins).toBe(MUSE_MSP_WEEKLY_MINS);
    expect(usage?.quota.fiveHourPercent).toBe(100);
    expect(usage?.quota.fiveHourResetAt).toBe(now + 3_600_000);
    expect(usage?.quota.weeklyPercent).toBe(42.5);
    expect(usage?.quota.weeklyResetAt).toBe(now + 86_400_000);

    // Reject negative percents, out-of-range timestamps (> 8.64e15), and far-future clock skew (P2 #16)
    expect(parseMuseMspSubscriptionUsage({
      observedAtMs: 9e15,
      window: { usedPercent: 10, windowDurationMins: 300, resetsAtMs: now + 60_000 },
    }, now)).toBeNull();
    expect(parseMuseMspSubscriptionUsage({
      observedAtMs: now + 60 * 60_000,
      window: { usedPercent: 10, windowDurationMins: 300, resetsAtMs: now + 120 * 60_000 },
    }, now)).toBeNull();
    expect(recordMuseMspUsageObservation("acct-skew", { fiveHourPercent: 100, updatedAt: now + 60 * 60_000 }, now + 60 * 60_000, testDir, now)).toBe(false);
    expect(parseMuseMspSubscriptionUsage({
      observedAtMs: now,
      window: { usedPercent: -5, windowDurationMins: 300, resetsAtMs: now + 60_000 },
    }, now)).toBeNull();

    // Failure classification respects 2000-unit boundary
    expect(classifyMuseMspFailure("Unauthorized: please sign in")).toBe("auth");
    expect(classifyMuseMspFailure("Rate limit exceeded, try again later")).toBe("usage_limit");
    expect(classifyMuseMspFailure("Payment required: insufficient credits")).toBe("billing");
    expect(classifyMuseMspFailure("Model not found: unknown-model")).toBe("model_not_found");
    expect(classifyMuseMspFailure(`${"a".repeat(2050)} unauthorized`)).toBeNull();
  });

  test.skipIf(process.platform === "win32")("0-turn probeMuseMspModels keeps CLI identity isolated from OAuth accounts, captures post-model/list usage, honors provider proxy on refresh, and maps admission/overload RPC errors", async () => {
    const now = Date.now();
    const recordFile = join(testDir, "muse-probe-records.jsonl");
    const fakeScript = join(testDir, "fake-muse.ts");
    const resetMs = now + 3_600_000;
    writeFileSync(fakeScript, `
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(recordFile)}, JSON.stringify({
  args,
  noAutoUpdate: process.env.MUSE_NO_AUTO_UPDATE,
  metaApiKey: process.env.META_API_KEY,
  httpsProxy: process.env.HTTPS_PROXY,
  noProxy: process.env.NO_PROXY,
}) + "\\n");
if (args[0] === "--version") {
  process.stdout.write("muse 1.4.6\\n");
  process.exit(0);
}
const write = (f: unknown) => process.stdout.write(JSON.stringify(f) + "\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let idx: number;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const frame = JSON.parse(buf.slice(0, idx));
    buf = buf.slice(idx + 1);
    if (frame.method === "initialize") {
      // Send an unexpected server request during probe to verify methodNotFound reply
      write({ jsonrpc: "2.0", id: "srv-1", method: "approval/request", params: {} });
      write({ jsonrpc: "2.0", id: frame.id, result: { schema: { version: 1, fingerprint: "msp-1.4.6-fp" } } });
    } else if (frame.id === "srv-1") {
      appendFileSync(${JSON.stringify(recordFile)}, JSON.stringify({ srvReply: frame }) + "\\n");
    } else if (frame.method === "initialized") {
      appendFileSync(${JSON.stringify(recordFile)}, JSON.stringify({ sawInitialized: true }) + "\\n");
    } else if (frame.method === "model/list") {
      write({ jsonrpc: "2.0", id: frame.id, result: { models: [{ id: "muse-spark", label: "Muse Spark" }] } });
      // Emit usage AFTER model/list during drain (P2 #15)
      write({
        jsonrpc: "2.0",
        method: "subscription/usage",
        params: {
          observedAtMs: ${now},
          tier: "pro",
          window: { usedPercent: 100, windowDurationMins: 300, resetsAtMs: ${resetMs} },
          weekly: { usedPercent: 30, resetsAtMs: ${now + 86_400_000} },
        },
      });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`);
    const wrapper = join(testDir, "muse");
    writeFileSync(wrapper, `#!/bin/sh\nexec ${shellLiteral(process.execPath)} ${shellLiteral(fakeScript)} "$@"\n`);
    chmodSync(wrapper, 0o755);

    const config = museConfig({ proxy: "http://proxy.example:3128", noProxy: "internal.example" });
    await saveCredential(MUSE_PROVIDER_ID, { access: "LLM|1|a", refresh: "LLM|1|a", expires: now + 3_600_000, accountId: "muse-a" } as never, { addAccount: true });
    const [acctA] = getAccountSet(MUSE_PROVIDER_ID)!.accounts.map(r => r.id) as [string];
    await setActiveAccount(MUSE_PROVIDER_ID, acctA);

    // P1 #3: projectUnifiedQuotas(refresh: true) propagates provider proxy/noProxy into probeMuseMspModels
    const prevMuseBin = process.env[MUSE_CLI_BIN_ENV];
    process.env[MUSE_CLI_BIN_ENV] = wrapper;
    let snapshot;
    try {
      snapshot = await projectUnifiedQuotas(config, { refresh: true, provider: MUSE_PROVIDER_ID, now: () => now, requestLogs: [] });
    } finally {
      if (prevMuseBin === undefined) delete process.env[MUSE_CLI_BIN_ENV];
      else process.env[MUSE_CLI_BIN_ENV] = prevMuseBin;
    }

    const recs = readFileSync(recordFile, "utf8").trim().split("\n").map(l => JSON.parse(l));
    expect(recs[0]).toMatchObject({ args: ["--version"], noAutoUpdate: "1", httpsProxy: "http://proxy.example:3128/" });
    expect(recs[0].noProxy).toContain("internal.example");
    expect(recs[0].metaApiKey).toBeUndefined();
    expect(recs[1]).toMatchObject({
      args: ["serve", "--disable-shell", "--disable-write", "--no-session-log"],
      noAutoUpdate: "1",
      httpsProxy: "http://proxy.example:3128/",
    });
    expect(recs.some(r => r.sawInitialized === true)).toBe(true);
    expect(recs.some(r => r.srvReply?.error?.code === -32601)).toBe(true);

    // P1 #9: CLI probe quota projects on separate `muse-cli` row and NEVER cools the OAuth account!
    const muse = snapshot.providers.find(p => p.provider === MUSE_PROVIDER_ID);
    expect(muse?.accounts.find(a => a.accountId === MUSE_CLI_ACCOUNT_KEY)?.windows.find(w => w.kind === "five_hour")).toMatchObject({
      usedPercent: 100,
      remainingPercent: 0,
      resetAt: resetMs,
    });
    expect(muse?.accounts.find(a => a.accountId === acctA)?.windows).toEqual([]);
    expect(collectProviderCircuitStates(config, MUSE_PROVIDER_ID, "generic", now)).toEqual({
      circuitState: "closed",
      accountCircuitStates: { [acctA]: "closed" },
    });

    // A successful model list is provisional until the probe process group is gone.
    const failedCleanup = await probeMuseMspModels({
      binary: wrapper, configDir: testDir,
      createWorkspace: async () => ({ dir: testDir, tmp: testDir, remove: async () => {} }),
      runCli: async () => ({ ok: true, exitCode: 0, stdout: "muse 1.4.6", stderr: "",
        timedOut: false, aborted: false, overflowed: false, spawnFailed: false }),
      reap: async () => { throw new AcpCleanupError("sensitive detail"); },
    });
    expect(failedCleanup).toMatchObject({ status: "error", models: [] });
    expect(failedCleanup.detail).toContain("cleanup");
    expect(failedCleanup.detail).not.toContain("sensitive detail");
    expect(getMuseMspCliProbeState()?.status).toBe("error");
    const cliRow = async () => (await projectUnifiedQuotas(config, { requestLogs: [] })).providers
      .find(row => row.provider === MUSE_PROVIDER_ID)?.accounts.find(row => row.accountId === MUSE_CLI_ACCOUNT_KEY);
    expect((await cliRow())?.quotaUnavailable).toBe(true);
    expect((await probeMuseMspModels({ binary: wrapper, configDir: testDir })).status).toBe("ok");
    expect((await cliRow())?.quotaUnavailable).toBeUndefined();

    // Invalid proxy on meta-muse is rejected cleanly without spawning the CLI
    const badProxyRes = await probeMuseMspModels({
      binary: wrapper,
      configDir: testDir,
      provider: { proxy: "ftp://bad proxy" },
    });
    expect(badProxyRes.status).toBe("error");
    expect(badProxyRes.detail).toContain("proxy");

    // P2 #9: overloaded (-32001, nothingAdmitted) maps to status "unavailable"; commandRejected (admissionRefusal) maps to pre-admission refusal error
    const errScript = join(testDir, "fake-muse-err.ts");
    writeFileSync(errScript, `
const args = process.argv.slice(2);
if (args[0] === "--version") { process.stdout.write("muse 1.4.6\\n"); process.exit(0); }
const write = (f: unknown) => process.stdout.write(JSON.stringify(f) + "\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let idx: number;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const frame = JSON.parse(buf.slice(0, idx));
    buf = buf.slice(idx + 1);
    if (frame.method === "initialize") write({ jsonrpc: "2.0", id: frame.id, result: { schema: { version: 1, fingerprint: "fp" } } });
    else if (frame.method === "model/list") {
      if (process.env.NO_PROXY && process.env.NO_PROXY.includes("overload")) {
        write({ jsonrpc: "2.0", id: frame.id, error: { code: -32001, message: "server busy", data: { kind: "overloaded" } } });
      } else {
        write({ jsonrpc: "2.0", id: frame.id, error: { code: -32602, message: "bad", data: { kind: "commandRejected" } } });
      }
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`);
    const errWrapper = join(testDir, "muse-err");
    writeFileSync(errWrapper, `#!/bin/sh\nexec ${shellLiteral(process.execPath)} ${shellLiteral(errScript)} "$@"\n`);
    chmodSync(errWrapper, 0o755);

    const [overloadedRes, refusedRes] = await Promise.all([
      probeMuseMspModels({ binary: errWrapper, configDir: testDir, provider: { noProxy: "overload.local" } }),
      probeMuseMspModels({ binary: errWrapper, configDir: testDir, provider: { noProxy: "refuse.local" } }),
    ]);
    expect(overloadedRes.status).toBe("unavailable");
    expect(overloadedRes.failureClass).toBe("usage_limit");
    expect(refusedRes.status).toBe("error");
    expect(refusedRes.detail).toContain("refused before admission");

    // Newer 200 log row clears an older 429 cooldown on the OAuth account cleanly
    addRequestLog({
      id: "muse-old-429",
      timestamp: now + 1_000,
      method: "POST",
      path: "/v1/responses",
      model: "meta-muse/muse-spark",
      provider: MUSE_PROVIDER_ID,
      accountLogLabel: oauthAccountLogLabel(acctA, MUSE_PROVIDER_ID),
      status: 429,
      errorCode: "rate_limit_exceeded",
      rateLimitResetAt: resetMs,
      durationMs: 90,
      stream: true,
    } as never);
    expect(collectProviderCircuitStates(config, MUSE_PROVIDER_ID, "generic", now + 1_000)).toEqual({
      circuitState: "open",
      accountCircuitStates: { [acctA]: "open" },
    });
    addRequestLog({
      id: "muse-recovery-200",
      timestamp: now + 2_000,
      method: "POST",
      path: "/v1/responses",
      model: "meta-muse/muse-spark",
      provider: MUSE_PROVIDER_ID,
      accountLogLabel: oauthAccountLogLabel(acctA, MUSE_PROVIDER_ID),
      status: 200,
      durationMs: 90,
      stream: true,
    } as never);
    expect(collectProviderCircuitStates(config, MUSE_PROVIDER_ID, "generic", now + 3_000)).toEqual({
      circuitState: "closed",
      accountCircuitStates: { [acctA]: "closed" },
    });
  });
});
