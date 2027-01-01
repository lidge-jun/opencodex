import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { evaluateGptTargetQuota, loadExternalGptQuotaSnapshot } from "../../src/task-delegation-combo/gpt-quota";
import { runTaskDelegationCombo } from "../../src/task-delegation-combo/runner";
import { makeTempDir, makeConfig, restoreFixture } from "./local-codex-fixture";

async function assertKeepsTheMainPolicyQuotaForAFixedMainAccount() {
  try {
    const config = makeConfig("C:\\workspace");
    config.codexAccounts = [{ id: "other", label: "Other", authPath: "C:\\other-auth.json" } as never];
    config.codexAccountNamespaces = { "main-account": "@main" };
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir: "C:\\config", now },
      {
        fetchProxyQuotaPool: async () => null,
        readDiskFile: path => path.endsWith("codex-quota-cache.json")
          ? JSON.stringify({
            version: 1,
            quotas: { other: { updatedAt: now, weeklyPercent: 20 }, __main__: { updatedAt: now + 1, weeklyPercent: 10 } },
            mainPolicyQuota: { quota: { updatedAt: now, weeklyPercent: 100 } },
          })
          : null,
      },
    );

    expect(snapshot?.["codexAccount:__main__"]).toMatchObject({ usedPercent: 100, exhausted: true });
    const evaluation = evaluateGptTargetQuota(
      config,
      { provider: "main-account", model: "gpt-6.1-sol" },
      now,
      undefined,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "unknown" }),
        externalSnapshot: snapshot ?? undefined,
      },
    );
    expect(evaluation).toMatchObject({ available: false, reason: "quota_exhausted", usedPercent: 100 });
  } finally {
    restoreFixture();
  }
}

async function assertUsesTheNewerMainPolicyQuotaInBothAccountAnd() {
  try {
    const config = makeConfig("C:\\workspace");
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir: "C:\\config", now },
      {
        fetchProxyQuotaPool: async () => null,
        readDiskFile: path => path.endsWith("codex-quota-cache.json")
          ? JSON.stringify({
            version: 1,
            quotas: { __main__: { updatedAt: now - 60_000, weeklyPercent: 100 } },
            mainPolicyQuota: { quota: { updatedAt: now, weeklyPercent: 10 } },
          })
          : null,
      },
    );

    expect(snapshot?.["codexAccount:__main__"]).toMatchObject({ usedPercent: 10, exhausted: false });
    expect(snapshot?.openai).toMatchObject({ usedPercent: 10, exhausted: false });
  } finally {
    restoreFixture();
  }
}

async function assertKeepsANewerMainAccountQuotaAheadOfAnOlder() {
  try {
    const config = makeConfig("C:\\workspace");
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir: "C:\\config", now },
      {
        fetchProxyQuotaPool: async () => null,
        readDiskFile: path => path.endsWith("codex-quota-cache.json")
          ? JSON.stringify({
            version: 1,
            quotas: { __main__: { updatedAt: now - 60_000, weeklyPercent: 99 } },
            mainPolicyQuota: { quota: { updatedAt: now - 300_000, weeklyPercent: 40 } },
          })
          : null,
      },
    );

    expect(snapshot?.["codexAccount:__main__"]).toMatchObject({ usedPercent: 99, exhausted: false });
    const evaluation = evaluateGptTargetQuota(
      config,
      { provider: "openai", model: "gpt-6.1-sol" },
      now,
      undefined,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "unknown" }),
        externalSnapshot: snapshot ?? undefined,
      },
    );
    expect(evaluation).toMatchObject({ available: false, reason: "quota_threshold_reached", usedPercent: 99 });
  } finally {
    restoreFixture();
  }
}

async function assertIncludesMainPolicyHeadroomInAggregateAlongsideExhaustedPoolAccounts() {
  try {
    const config = makeConfig("C:\\workspace");
    config.codexAccounts = [{ id: "other", label: "Other", authPath: "C:\\other-auth.json" } as never];
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir: "C:\\config", now },
      {
        fetchProxyQuotaPool: async () => null,
        readDiskFile: path => path.endsWith("codex-quota-cache.json")
          ? JSON.stringify({
            version: 1,
            quotas: { other: { updatedAt: now, weeklyPercent: 100 } },
            mainPolicyQuota: { quota: { updatedAt: now, weeklyPercent: 10 } },
          })
          : null,
      },
    );

    expect(snapshot?.openai).toMatchObject({ usedPercent: 10, exhausted: false });
    const evaluation = evaluateGptTargetQuota(
      config,
      { provider: "openai", model: "gpt-6.1-sol" },
      now,
      undefined,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "unknown" }),
        externalSnapshot: snapshot ?? undefined,
      },
    );
    expect(evaluation).toMatchObject({ available: true, reason: "ok", usedPercent: 10 });
  } finally {
    restoreFixture();
  }
}

async function assertPoolOnlyCodexAggregateExcludesMainWhilePreservingItsExplicit() {
  try {
    const config = makeConfig("C:\\workspace");
    config.codexPool = { poolOnly: true };
    config.codexAccounts = [{ id: "pool-1", label: "Pool 1", authPath: "C:\\pool-1-auth.json" } as never];
    const now = Date.now();
    for (const includeMain of [true, false]) {
      const snapshot = await loadExternalGptQuotaSnapshot(
        config,
        { configDir: "C:\\config", now },
        {
          fetchProxyQuotaPool: async () => null,
          readDiskFile: path => path.endsWith("codex-quota-cache.json")
            ? JSON.stringify({
              version: 1,
              quotas: {
                ...(includeMain ? { __main__: { updatedAt: now, weeklyPercent: 0 } } : {}),
                "pool-1": { updatedAt: now, weeklyPercent: 100 },
              },
            })
            : null,
        },
      );

      expect(snapshot?.openai).toMatchObject({ usedPercent: 100, exhausted: true });
      expect(snapshot?.["codexAccount:pool-1"]).toMatchObject({ usedPercent: 100, exhausted: true });
      if (includeMain) expect(snapshot?.["codexAccount:__main__"]).toMatchObject({ usedPercent: 0, exhausted: false });
      const evaluation = evaluateGptTargetQuota(
        config,
        { provider: "openai", model: "gpt-6.1-sol" },
        now,
        undefined,
        {
          isDestinationQuotaExhausted: () => false,
          readQuotaSignal: () => ({ tier: "unknown" }),
          externalSnapshot: snapshot ?? undefined,
        },
      );
      expect(evaluation).toMatchObject({ available: false, reason: "quota_exhausted" });
    }
  } finally {
    restoreFixture();
  }
}

function assertDirectCodexQuotaUsesMainAccountEvidenceInsteadOfPooled() {
  try {
    const config = makeConfig("C:\\workspace");
    config.providers.openai.codexAccountMode = "direct";
    const evaluation = evaluateGptTargetQuota(
      config,
      { provider: "openai", model: "gpt-6.1-sol" },
      Date.now(),
      undefined,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "unknown" }),
        externalSnapshot: {
          openai: { usedPercent: 10, exhausted: false, source: "proxy_api" },
          "codexAccount:__main__": { usedPercent: 99, exhausted: false, source: "disk_cache" },
        },
      },
    );

    expect(evaluation).toMatchObject({ available: false, reason: "quota_threshold_reached", usedPercent: 99 });
  } finally {
    restoreFixture();
  }
}

async function assertKeepsTheProviderAggregateUnknownWhenTheUnpausedMainAccount() {
  try {
    const config = makeConfig("C:\\workspace");
    config.codexAccounts = [{ id: "other", label: "Other", authPath: "C:\\other-auth.json" } as never];
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir: "C:\\config", now },
      {
        fetchProxyQuotaPool: async () => null,
        readDiskFile: path => path.endsWith("codex-quota-cache.json")
          ? JSON.stringify({
            version: 1,
            quotas: { other: { updatedAt: now, weeklyPercent: 100 } },
          })
          : null,
      },
    );

    expect(snapshot?.["codexAccount:other"]).toMatchObject({ usedPercent: 100, exhausted: true });
    expect(snapshot?.openai).toBeUndefined();
    const evaluation = evaluateGptTargetQuota(
      config,
      { provider: "openai", model: "gpt-6.1-sol" },
      now,
      undefined,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "unknown" }),
        externalSnapshot: snapshot ?? undefined,
      },
    );
    expect(evaluation).toMatchObject({ available: true, reason: "ok" });
  } finally {
    restoreFixture();
  }
}

async function assertIsolatesOpusQuotaFromSonnetAndIgnoresStoredOAuthRows() {
  try {
    const config = makeConfig("C:\\workspace");
    config.providers.anthropic = { ...config.providers.openai, authMode: "key", models: ["claude-opus-4", "claude-sonnet-4"] };
    const now = Date.now();
    const observedAt = new Date(now).toISOString();
    const general = { id: "weekly", kind: "weekly", label: "weekly", usedPercent: 20, source: "measured", observedAt } as const;
    const snapshot = await loadExternalGptQuotaSnapshot(config, { now }, {
      fetchProxyQuotaPool: async () => ({
        schema: "ocx.quota-pool/1", generatedAt: observedAt,
        producer: { version: "test", role: "standalone", homeId: `home_${"a".repeat(32)}` },
        providers: [{
          provider: "anthropic",
          accounts: [{ provider: "anthropic", accountRef: "unused", state: "exhausted", windows: [] }],
          pooled: { windows: [general, { ...general, id: "family:opus", scopeModel: "family:opus", usedPercent: 100, exhausted: true }] },
        }],
      }),
      readDiskFile: () => null,
    });
    const check = (model: string) => evaluateGptTargetQuota(config, { provider: "anthropic", model }, now, undefined, {
      externalSnapshot: snapshot ?? undefined, isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "unknown" }),
    });
    expect(check("claude-sonnet-4")).toMatchObject({ available: true, usedPercent: 20 });
    expect(check("claude-opus-4").available).toBe(false);
  } finally {
    restoreFixture();
  }
}

async function assertFallsBackToCompleteDiskQuotaWhenProxyAccountCoverage() {
  try {
    const config = makeConfig("C:\\workspace");
    config.providers.anthropic = { ...config.providers.openai, adapter: "anthropic", authMode: "oauth", models: ["claude-sonnet-4"] };
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir: "C:\\config", now },
      {
        fetchProxyQuotaPool: async () => ({
          schema: "ocx.quota-pool/1",
          producer: { version: "test", role: "standalone", homeId: `home_${"a".repeat(32)}` },
          generatedAt: new Date(now).toISOString(),
          providers: [{
            provider: "anthropic",
            accounts: [{ provider: "anthropic", accountRef: "live", state: "available", windows: [] }],
            pooled: { windows: [] },
          }],
        }),
        readDiskFile: path => path.endsWith("provider-account-quota-cache.json")
          ? JSON.stringify({ version: 1, rows: { ["anthropic\0live"]: { updatedAt: now, fiveHourPercent: 99 } } })
          : path.endsWith("auth.json")
            ? JSON.stringify({ anthropic: { accounts: [{ id: "live" }] } })
            : null,
      },
    );

    expect(snapshot?.anthropic).toMatchObject({ usedPercent: 99, exhausted: false, source: "disk_cache" });
  } finally {
    restoreFixture();
  }
}

async function assertDoesNotInferProviderExhaustionFromIncompleteOAuthQuotaCoverage() {
  try {
    const config = makeConfig("C:\\workspace");
    config.providers.anthropic = { ...config.providers.openai, adapter: "anthropic", authMode: "oauth", models: ["claude-test"] };
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir: "C:\\config", now },
      {
        fetchProxyQuotaPool: async () => null,
        readDiskFile: path => path.endsWith("provider-account-quota-cache.json")
          ? JSON.stringify({ version: 1, rows: { "anthropic\0sampled": { updatedAt: now, fiveHourPercent: 100 } } })
          : path.endsWith("auth.json")
            ? JSON.stringify({ anthropic: { accounts: [{ id: "sampled" }, { id: "missing" }] } })
            : null,
      },
    );

    expect(snapshot).toBeNull();
    const evaluation = evaluateGptTargetQuota(
      config,
      { provider: "anthropic", model: "claude-test" },
      now,
      undefined,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "unknown" }),
        externalSnapshot: snapshot ?? undefined,
      },
    );
    expect(evaluation).toMatchObject({ available: true, reason: "ok" });
  } finally {
    restoreFixture();
  }
}

async function assertUsesAMainAccountSampleInsteadOfUnrelatedProviderExhaustion() {
  try {
    const config = makeConfig("C:\\workspace");
    config.codexAccountNamespaces = { "main-account": "@main" };
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir: "C:\\config", now },
      {
        fetchProxyQuotaPool: async () => ({
          schema: "ocx.quota-pool/1",
          producer: { version: "test", role: "standalone", homeId: `home_${"a".repeat(32)}` },
          generatedAt: new Date(now).toISOString(),
          providers: [{
            provider: "openai",
            accounts: [{ provider: "openai", accountRef: "unmapped", state: "exhausted", windows: [] }],
            pooled: { windows: [] },
          }],
        }),
        readDiskFile: path => path.endsWith("codex-quota-cache.json")
          ? JSON.stringify({
            version: 1,
            mainPolicyQuota: { quota: { updatedAt: now, weeklyPercent: 20 } },
          })
          : null,
      },
    );

    expect(snapshot?.openai).toMatchObject({ exhausted: true, source: "proxy_api" });
    expect(snapshot?.["codexAccount:__main__"]).toMatchObject({ usedPercent: 20, exhausted: false, source: "disk_cache" });
    const evaluation = evaluateGptTargetQuota(
      config,
      { provider: "main-account", model: "gpt-6.1-sol" },
      now,
      undefined,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "unknown" }),
        externalSnapshot: snapshot ?? undefined,
      },
    );
    expect(evaluation).toMatchObject({ available: true, reason: "ok", usedPercent: 20 });
  } finally {
    restoreFixture();
  }
}

function assertIgnoresAProviderPercentageForAFixedAccountWithUnknown() {
  try {
    const config = makeConfig("C:\\workspace");
    config.codexAccountNamespaces = { "team-account": "account-1" };
    const evaluation = evaluateGptTargetQuota(
      config,
      { provider: "team-account", model: "gpt-6.1-sol" },
      Date.now(),
      undefined,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "unknown" }),
        externalSnapshot: {
          openai: { usedPercent: 99, exhausted: false, source: "proxy_api" },
        },
      },
    );

    expect(evaluation).toMatchObject({ available: true, reason: "ok" });
  } finally {
    restoreFixture();
  }
}

function assertUsesAHealthyFixedAccountSnapshotDespiteExhaustedPoolAccounts() {
  try {
    const config = makeConfig("C:\\workspace");
    config.codexPool = { poolOnly: true };
    config.codexAccountNamespaces = { "team-account": "@main" };
    const evaluation = evaluateGptTargetQuota(
      config,
      { provider: "team-account", model: "gpt-6.1-sol" },
      Date.now(),
      undefined,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "unknown" }),
        externalSnapshot: {
          "codexAccount:__main__": { usedPercent: 20, exhausted: false, source: "proxy_api" },
          openai: { exhausted: true, source: "proxy_api" },
        },
      },
    );

    expect(evaluation).toMatchObject({ available: true, reason: "ok", usedPercent: 20 });
  } finally {
    restoreFixture();
  }
}

async function assertPassesTheConfiguredDefaultTimeoutBudgetToGPTWhenRequest() {
  try {
    const root = makeTempDir("ocx-tdc-default-timeout-");
    const workspace = join(root, "workspace");
    const configDir = join(root, "config");
    mkdirSync(workspace);
    mkdirSync(configDir);
    const config = makeConfig(workspace);
    config.agyDelegation!.defaultTimeoutMs = 45_000;
    let timeoutBudgetMs: number | undefined;

    const result = await runTaskDelegationCombo(
      { task: "check", workspace },
      { config, configDir },
      {
        now: () => 1_000,
        quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy" }) },
        runGptTask: async params => {
          timeoutBudgetMs = params.timeoutBudgetMs;
          return { status: "completed", summary: "done", durationMs: 1 };
        },
      },
    );

    expect(result.status).toBe("completed");
    expect(timeoutBudgetMs).toBe(45_000);
  } finally {
    restoreFixture();
  }
}

export async function assertGptAccountRouting() {
  await assertKeepsTheMainPolicyQuotaForAFixedMainAccount();
  await assertUsesTheNewerMainPolicyQuotaInBothAccountAnd();
  await assertKeepsANewerMainAccountQuotaAheadOfAnOlder();
  await assertIncludesMainPolicyHeadroomInAggregateAlongsideExhaustedPoolAccounts();
  await assertPoolOnlyCodexAggregateExcludesMainWhilePreservingItsExplicit();
  assertDirectCodexQuotaUsesMainAccountEvidenceInsteadOfPooled();
  await assertKeepsTheProviderAggregateUnknownWhenTheUnpausedMainAccount();
  await assertIsolatesOpusQuotaFromSonnetAndIgnoresStoredOAuthRows();
  await assertFallsBackToCompleteDiskQuotaWhenProxyAccountCoverage();
  await assertDoesNotInferProviderExhaustionFromIncompleteOAuthQuotaCoverage();
  await assertUsesAMainAccountSampleInsteadOfUnrelatedProviderExhaustion();
  assertIgnoresAProviderPercentageForAFixedAccountWithUnknown();
  assertUsesAHealthyFixedAccountSnapshotDespiteExhaustedPoolAccounts();
  await assertPassesTheConfiguredDefaultTimeoutBudgetToGPTWhenRequest();
}
