import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { quotaPoolAccountRef, quotaPoolIdentityPath } from "../../src/quota-pool/identity";
import { evaluateGptTargetQuota, externalQuotaForDestination, loadExternalGptQuotaSnapshot } from "../../src/task-delegation-combo/gpt-quota";
import { makeTempDir, makeConfig, restoreFixture } from "./local-codex-fixture";

async function assertScopedProxyQuotaMergesFreshDiskQuota() {
  try {
    const config = makeConfig("C:\\workspace");
    config.providers.custom = { ...config.providers.openai, authMode: "oauth", models: ["gpt-5", "gpt-6"] };
    const now = Date.now();
    const observedAt = new Date(now).toISOString();
    const window = (usedPercent: number, time: string, scopeModel?: string) => ({
      id: "weekly", kind: "weekly" as const, label: "weekly", usedPercent, source: "measured" as const, observedAt: time, scopeModel,
    });
    const load = (accountTime: string) => loadExternalGptQuotaSnapshot(config, { configDir: "C:\\config", now }, {
      fetchProxyQuotaPool: async () => ({
        schema: "ocx.quota-pool/1", generatedAt: observedAt,
        producer: { version: "test", role: "standalone", homeId: `home_${"a".repeat(32)}` },
        providers: [{ provider: "custom", accounts: [{ provider: "custom", accountRef: "account", state: "available", windows: [window(10, accountTime)] }],
          pooled: { windows: [window(80, observedAt, "gpt-5")] } }],
      }),
      readDiskFile: path => path.endsWith("provider-account-quota-cache.json")
        ? JSON.stringify({ version: 1, rows: { "custom\0account": { updatedAt: now, weeklyPercent: 100 } } })
        : path.endsWith("auth.json") ? JSON.stringify({ custom: { accounts: [{ id: "account" }] } }) : null,
    });
    const stale = await load(new Date(now - 24 * 60 * 60_000).toISOString());
    expect(stale?.custom).toMatchObject({ source: "disk_cache", usedPercent: 100, exhausted: true, scoped: { "gpt-5": { usedPercent: 80 } } });
    expect(evaluateGptTargetQuota(config, { provider: "custom", model: "gpt-6" }, now, undefined, {
      isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "unknown" }), externalSnapshot: stale ?? undefined,
    })).toMatchObject({ available: false });
    const fresh = await load(observedAt);
    expect(fresh?.custom).toMatchObject({ source: "proxy_api", usedPercent: 10, exhausted: false, scoped: { "gpt-5": { usedPercent: 80 } } });
    expect(externalQuotaForDestination(fresh!, "custom", config.providers.custom!, undefined, "custom", "gpt-5"))
      .toMatchObject({ usedPercent: 80, exhausted: false });
  } finally {
    restoreFixture();
  }
}

function assertDoesNotApplyProviderLevelProxyExhaustionWithoutAFixed() {
  try {
    const config = makeConfig("C:\\workspace");
    config.codexAccountNamespaces = { "team-account": "account-1" };
    let fixedAccountId: string | undefined;
    const evaluation = evaluateGptTargetQuota(
      config,
      { provider: "team-account", model: "gpt-6.1-sol" },
      Date.now(),
      undefined,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: (_config, _provider, _model, _now, accountId) => {
          fixedAccountId = accountId;
          return { tier: "unknown" };
        },
        externalSnapshot: {
          openai: { exhausted: true, source: "proxy_api" },
        },
      },
    );

    expect(fixedAccountId).toBe("account-1");
    expect(evaluation).toMatchObject({ available: true, reason: "ok" });
    config.providers.gateway = {
      adapter: "openai-responses", baseUrl: "https://example.invalid/v1", models: ["gpt-6.1-sol"],
      modelAdapters: { "gpt-6.1-sol": "agy-acp" },
    };
    expect(evaluateGptTargetQuota(config, { provider: "gateway", model: "gpt-6.1-sol" }, Date.now()))
      .toMatchObject({ available: false, reason: "provider_unavailable" });
  } finally {
    restoreFixture();
  }
}

async function assertMatchesAFixedNamespaceToQuotaPoolAccountRefOnlyFor() {
  try {
    const config = makeConfig("C:\\workspace");
    config.codexAccountNamespaces = { "team-account": "account-1" };
    const root = makeTempDir("ocx-gpt-quota-identity-");
    const configDir = join(root, "config");
    mkdirSync(configDir);
    const identity = { homeId: `home_${"a".repeat(32)}`, secret: "b".repeat(64) };
    writeFileSync(quotaPoolIdentityPath(configDir), JSON.stringify({ version: 1, ...identity }));
    const now = Date.now();
    const pool = {
      schema: "ocx.quota-pool/1",
      producer: { version: "test", role: "standalone", homeId: identity.homeId },
      generatedAt: new Date(now).toISOString(),
      providers: [{
        provider: "openai",
        accounts: [
          { provider: "openai", accountRef: quotaPoolAccountRef(identity, "openai", "account-1"), state: "available", windows: [{ id: "weekly", kind: "weekly", label: "weekly", usedPercent: 90, source: "measured", observedAt: new Date(now).toISOString() }] },
          { provider: "openai", accountRef: quotaPoolAccountRef(identity, "openai", "account-2"), state: "available", windows: [{ id: "weekly", kind: "weekly", label: "weekly", usedPercent: 10, source: "measured", observedAt: new Date(now).toISOString() }] },
        ],
        pooled: { windows: [] },
      }],
    } as const;
    const snapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir, now },
      { fetchProxyQuotaPool: async () => pool, readDiskFile: () => null },
    );

    expect(snapshot?.["codexAccount:account-1"]).toMatchObject({ usedPercent: 90, source: "proxy_api" });
    const evaluation = evaluateGptTargetQuota(
      config,
      { provider: "team-account", model: "gpt-6.1-sol" },
      now,
      80,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "unknown" }),
        externalSnapshot: snapshot ?? undefined,
      },
    );
    expect(evaluation).toMatchObject({ available: false, reason: "quota_threshold_reached", usedPercent: 90 });

    const foreignPool = { ...pool, producer: { ...pool.producer, homeId: `home_${"c".repeat(32)}` } };
    const foreignSnapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir, now },
      { fetchProxyQuotaPool: async () => foreignPool, readDiskFile: () => null },
    );
    expect(foreignSnapshot?.["codexAccount:account-1"]).toBeUndefined();
  } finally {
    restoreFixture();
  }
}

async function assertMatchesTheProxyMainAccountQuotaWithoutAConfiguredMain() {
  try {
    const config = makeConfig("C:\\workspace");
    const root = makeTempDir("ocx-gpt-main-quota-no-namespace-");
    const configDir = join(root, "config");
    mkdirSync(configDir);
    const identity = { homeId: `home_${"a".repeat(32)}`, secret: "b".repeat(64) };
    writeFileSync(quotaPoolIdentityPath(configDir), JSON.stringify({ version: 1, ...identity }));
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir, now },
      {
        fetchProxyQuotaPool: async () => ({
          schema: "ocx.quota-pool/1",
          producer: { version: "test", role: "standalone", homeId: identity.homeId },
          generatedAt: new Date(now).toISOString(),
          providers: [{
            provider: "openai",
            accounts: [{ provider: "openai", accountRef: quotaPoolAccountRef(identity, "openai", "__main__"), state: "available", windows: [{ id: "weekly", kind: "weekly", label: "weekly", usedPercent: 97, source: "measured", observedAt: new Date(now).toISOString() }] }],
            pooled: { windows: [] },
          }],
        }),
        readDiskFile: () => null,
      },
    );

    expect(config.codexAccountNamespaces).toBeUndefined();
    expect(snapshot?.["codexAccount:__main__"]).toMatchObject({ usedPercent: 97, source: "proxy_api" });
    expect(evaluateGptTargetQuota(
      config,
      { provider: "openai", model: "gpt-6.1-sol" },
      now,
      undefined,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "unknown" }),
        externalSnapshot: snapshot ?? undefined,
      },
    )).toMatchObject({ available: false, reason: "quota_threshold_reached", usedPercent: 97 });
  } finally {
    restoreFixture();
  }
}

async function assertPoolOnlyProxyAggregateExcludesMainButRetainsExplicitMain() {
  try {
    const config = makeConfig("C:\\workspace");
    config.codexPool = { poolOnly: true };
    config.codexAccounts = [{ id: "pool-1", label: "Pool 1", authPath: "C:\\pool-1-auth.json" } as never];
    config.codexAccountNamespaces = { "main-account": "@main" };
    const root = makeTempDir("ocx-gpt-pool-only-proxy-");
    const configDir = join(root, "config");
    mkdirSync(configDir);
    const identity = { homeId: `home_${"a".repeat(32)}`, secret: "b".repeat(64) };
    writeFileSync(quotaPoolIdentityPath(configDir), JSON.stringify({ version: 1, ...identity }));
    const now = Date.now();
    const observedAt = new Date(now).toISOString();
    const pool = {
      schema: "ocx.quota-pool/1",
      producer: { version: "test", role: "standalone", homeId: identity.homeId },
      generatedAt: observedAt,
      providers: [{
        provider: "openai",
        accounts: [
          { provider: "openai", accountRef: quotaPoolAccountRef(identity, "openai", "__main__"), state: "available", windows: [{ id: "weekly", kind: "weekly", label: "weekly", usedPercent: 0, source: "measured", observedAt }] },
          { provider: "openai", accountRef: quotaPoolAccountRef(identity, "openai", "pool-1"), state: "exhausted", windows: [{ id: "weekly", kind: "weekly", label: "weekly", usedPercent: 100, source: "measured", observedAt }] },
        ],
        pooled: { windows: [] },
      }],
    } as const;
    const snapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir, now },
      { fetchProxyQuotaPool: async () => pool, readDiskFile: () => null },
    );

    expect(snapshot?.openai).toMatchObject({ exhausted: true, source: "proxy_api" });
    expect(snapshot?.["codexAccount:__main__"]).toMatchObject({ usedPercent: 0, exhausted: false });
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
    const fixedMainEvaluation = evaluateGptTargetQuota(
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
    expect(fixedMainEvaluation).toMatchObject({ available: true, reason: "ok", usedPercent: 0 });
  } finally {
    restoreFixture();
  }
}

async function assertAppliesProxyQuotaToAnExplicitlySelectedMainAccountNamespace() {
  try {
    const config = makeConfig("C:\\workspace");
    config.codexAccounts = [{ id: "other", label: "Other", authPath: "C:\\other-auth.json" } as never];
    config.codexAccountNamespaces = { "main-account": "@main" };
    const root = makeTempDir("ocx-gpt-main-quota-identity-");
    const configDir = join(root, "config");
    mkdirSync(configDir);
    const identity = { homeId: `home_${"a".repeat(32)}`, secret: "b".repeat(64) };
    writeFileSync(quotaPoolIdentityPath(configDir), JSON.stringify({ version: 1, ...identity }));
    const now = Date.now();
    const pool = {
      schema: "ocx.quota-pool/1",
      producer: { version: "test", role: "standalone", homeId: identity.homeId },
      generatedAt: new Date(now).toISOString(),
      providers: [{
        provider: "openai",
        accounts: [
          { provider: "openai", accountRef: quotaPoolAccountRef(identity, "openai", "__main__"), state: "available", windows: [{ id: "weekly", kind: "weekly", label: "weekly", usedPercent: 96, source: "measured", observedAt: new Date(now).toISOString() }] },
          { provider: "openai", accountRef: quotaPoolAccountRef(identity, "openai", "other"), state: "available", windows: [{ id: "weekly", kind: "weekly", label: "weekly", usedPercent: 20, source: "measured", observedAt: new Date(now).toISOString() }] },
        ],
        pooled: { windows: [] },
      }],
    } as const;
    const snapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir, now },
      { fetchProxyQuotaPool: async () => pool, readDiskFile: () => null },
    );

    expect(snapshot?.["codexAccount:__main__"]).toMatchObject({ usedPercent: 96, source: "proxy_api" });
    const evaluation = evaluateGptTargetQuota(
      config,
      { provider: "main-account", model: "gpt-6.1-sol" },
      now,
      95,
      {
        isDestinationQuotaExhausted: () => false,
        readQuotaSignal: () => ({ tier: "unknown" }),
        externalSnapshot: snapshot ?? undefined,
      },
    );
    expect(evaluation).toMatchObject({ available: false, reason: "quota_threshold_reached", usedPercent: 96 });
  } finally {
    restoreFixture();
  }
}

async function assertIgnoresCachedCodexAccountsAbsentFromTheConfiguredAccountList() {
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
            quotas: { "removed-account": { updatedAt: now, weeklyPercent: 100 } },
          })
          : null,
      },
    );

    expect(snapshot).toBeNull();
  } finally {
    restoreFixture();
  }
}

async function assertProviderDiskQuotaUsesOnlyCurrentUnpausedOAuthAccounts() {
  try {
    const config = makeConfig("C:\\workspace");
    config.providers.anthropic = { ...config.providers.openai, adapter: "anthropic", authMode: "oauth", models: ["claude-sonnet-4"] };
    const now = Date.now();
    const quotaCache = JSON.stringify({
      version: 1,
      rows: {
        "anthropic\0live": { updatedAt: now, fiveHourPercent: 30 },
        "anthropic\0paused": { updatedAt: now, fiveHourPercent: 100 },
        "anthropic\0removed": { updatedAt: now, fiveHourPercent: 100 },
      },
    });
    const authStore = JSON.stringify({
      anthropic: { accounts: [{ id: "live" }, { id: "paused", paused: true }] },
    });
    const snapshot = await loadExternalGptQuotaSnapshot(
      config,
      { configDir: "C:\\config", now },
      {
        fetchProxyQuotaPool: async () => null,
        readDiskFile: path => path.endsWith("provider-account-quota-cache.json")
          ? quotaCache
          : path.endsWith("auth.json") ? authStore : null,
      },
    );

    expect(snapshot).toEqual({
      anthropic: { usedPercent: 30, exhausted: false, source: "disk_cache" },
    });
  } finally {
    restoreFixture();
  }
}

async function assertKeepsTheShortWindowObservationFreshnessSeparateFromWeeklyQuota() {
  try {
    const config = makeConfig("C:\\workspace");
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(config, { configDir: "C:\\config", now }, {
      fetchProxyQuotaPool: async () => null,
      readDiskFile: path => path.endsWith("codex-quota-cache.json")
        ? JSON.stringify({ version: 1, quotas: { __main__: {
          updatedAt: now, shortPercent: 98, shortObservedAt: now - 7 * 60 * 60_000, weeklyPercent: 20,
        } } })
        : null,
    });

    expect(snapshot?.["codexAccount:__main__"]).toMatchObject({ usedPercent: 20, exhausted: false });
  } finally {
    restoreFixture();
  }
}

async function assertDoesNotApplyOAuthDiskQuotaToAKeyAuth() {
  try {
    const config = makeConfig("C:\\workspace");
    config.providers.anthropic = { ...config.providers.openai, authMode: "key", models: ["claude-sonnet-4"] };
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(config, { configDir: "C:\\config", now }, {
      fetchProxyQuotaPool: async () => null,
      readDiskFile: path => path.endsWith("provider-account-quota-cache.json")
        ? JSON.stringify({ version: 1, rows: { "anthropic\0oauth-account": { updatedAt: now, fiveHourPercent: 100 } } })
        : path.endsWith("auth.json") ? JSON.stringify({ anthropic: { accounts: [{ id: "oauth-account" }] } }) : null,
    });

    expect(snapshot).toBeNull();
  } finally {
    restoreFixture();
  }
}

async function assertExcludesPlanIneligibleCodexAccountsFromProxyAggregateQuota() {
  try {
    const config = makeConfig("C:\\workspace");
    config.codexAccounts = [
      { id: "included", plan: "pro", authPath: "C:\\included.json" },
      { id: "excluded", plan: "free", authPath: "C:\\excluded.json" },
    ] as never;
    config.codexPool = { excludedPlans: ["free"] };
    const root = makeTempDir("ocx-gpt-plan-excluded-");
    const configDir = join(root, "config");
    mkdirSync(configDir);
    const identity = { homeId: `home_${"a".repeat(32)}`, secret: "b".repeat(64) };
    writeFileSync(quotaPoolIdentityPath(configDir), JSON.stringify({ version: 1, ...identity }));
    const now = Date.now();
    const observedAt = new Date(now).toISOString();
    const window = (usedPercent: number) => ({ id: "weekly", kind: "weekly", label: "weekly", usedPercent, exhausted: usedPercent >= 100, source: "measured", observedAt });
    const snapshot = await loadExternalGptQuotaSnapshot(config, { configDir, now }, {
      fetchProxyQuotaPool: async () => ({
        schema: "ocx.quota-pool/1", generatedAt: observedAt,
        producer: { version: "test", role: "standalone", homeId: identity.homeId },
        providers: [{ provider: "openai", accounts: [
          { provider: "openai", accountRef: quotaPoolAccountRef(identity, "openai", "included"), state: "exhausted", windows: [] },
          { provider: "openai", accountRef: quotaPoolAccountRef(identity, "openai", "excluded"), state: "available", windows: [window(10)] },
        ], pooled: { windows: [] } }],
      }),
      readDiskFile: () => null,
    });

    expect(snapshot?.openai).toMatchObject({ exhausted: true });
    expect(snapshot?.["codexAccount:included"]).toMatchObject({ exhausted: true, source: "proxy_api" });
    expect(snapshot?.["codexAccount:excluded"]).toMatchObject({ usedPercent: 10, exhausted: false });
    const disk = await loadExternalGptQuotaSnapshot(config, { configDir, now }, {
      fetchProxyQuotaPool: async () => null,
      readDiskFile: path => path.endsWith("codex-quota-cache.json") ? JSON.stringify({
        version: 1, quotas: {
          __main__: { updatedAt: now, weeklyPercent: 100 },
          included: { updatedAt: now, weeklyPercent: 100 },
          excluded: { updatedAt: now, weeklyPercent: 10 },
        },
      }) : null,
    });
    expect(disk?.openai).toMatchObject({ exhausted: true, source: "disk_cache" });
    expect(disk?.["codexAccount:excluded"]).toMatchObject({ usedPercent: 10, exhausted: false });
  } finally {
    restoreFixture();
  }
}

async function assertPreservesProxyExhaustionWhenOpenAIAccountWindowsAreOmitted() {
  try {
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(makeConfig("C:\\workspace"), { configDir: "C:\\config", now }, {
      fetchProxyQuotaPool: async () => JSON.parse(JSON.stringify({
        schema: "ocx.quota-pool/1", generatedAt: new Date(now).toISOString(),
        producer: { version: "test", role: "standalone", homeId: "home_" + "a".repeat(32) },
        providers: [{ provider: "openai", accounts: [{ provider: "openai", accountRef: "old", state: "exhausted" }], pooled: { windows: [] } }],
      })),
      readDiskFile: () => null,
    });
    expect(snapshot?.openai).toMatchObject({ exhausted: true, source: "proxy_api" });
  } finally {
    restoreFixture();
  }
}

async function assertIgnoresStaleOpenAIExhaustionWhenANewerDiskQuotaIs() {
  try {
    const config = makeConfig("C:\\workspace");
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(config, { configDir: "C:\\config", now }, {
      fetchProxyQuotaPool: async () => ({
        schema: "ocx.quota-pool/1", generatedAt: new Date(now).toISOString(),
        producer: { version: "test", role: "standalone", homeId: "home_" + "a".repeat(32) },
        providers: [{ provider: "openai", accounts: [{ provider: "openai", accountRef: "old", state: "exhausted", windows: [
          { id: "weekly", kind: "weekly", label: "weekly", usedPercent: 100, exhausted: true, source: "measured", observedAt: new Date(now - 7 * 60 * 60_000).toISOString() },
        ] }], pooled: { windows: [] } }],
      }),
      readDiskFile: path => path.endsWith("codex-quota-cache.json")
        ? JSON.stringify({ version: 1, quotas: { __main__: { updatedAt: now, weeklyPercent: 20 } } }) : null,
    });
    expect(snapshot?.openai).toMatchObject({ usedPercent: 20, exhausted: false, source: "disk_cache" });
  } finally {
    restoreFixture();
  }
}

async function assertIgnoresStaleExhaustedAccountStateAndFallsBackToFresh() {
  try {
    const config = makeConfig("C:\\workspace");
    config.providers.anthropic = { ...config.providers.openai, authMode: "oauth", models: ["claude-sonnet-4"] };
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(config, { configDir: "C:\\config", now }, {
      fetchProxyQuotaPool: async () => ({
        schema: "ocx.quota-pool/1", generatedAt: new Date(now).toISOString(),
        producer: { version: "test", role: "standalone", homeId: `home_${"a".repeat(32)}` },
        providers: [{ provider: "anthropic", accounts: [{ provider: "anthropic", accountRef: "stale", state: "exhausted", windows: [
          { id: "5h", kind: "burst_5h", label: "5-hour", usedPercent: 100, exhausted: true, source: "measured", observedAt: new Date(now - 7 * 60 * 60_000).toISOString() },
        ] }], pooled: { windows: [] } }],
      }),
      readDiskFile: path => path.endsWith("provider-account-quota-cache.json")
        ? JSON.stringify({ version: 1, rows: { "anthropic\0live": { updatedAt: now, fiveHourPercent: 20 } } })
        : path.endsWith("auth.json") ? JSON.stringify({ anthropic: { accounts: [{ id: "live" }] } }) : null,
    });

    expect(snapshot?.anthropic).toMatchObject({ usedPercent: 20, exhausted: false, source: "disk_cache" });
  } finally {
    restoreFixture();
  }
}

async function assertNormalizesSecondsBasedProviderResetTimestampsBeforeComparingThem() {
  try {
    const config = makeConfig("C:\\workspace");
    config.providers.anthropic = { ...config.providers.openai, authMode: "oauth", models: ["claude-sonnet-4"] };
    const now = Date.now();
    const snapshot = await loadExternalGptQuotaSnapshot(config, { configDir: "C:\\config", now }, {
      fetchProxyQuotaPool: async () => null,
      readDiskFile: path => path.endsWith("provider-account-quota-cache.json")
        ? JSON.stringify({ version: 1, rows: { "anthropic\0live": {
          updatedAt: now, fiveHourPercent: 100, fiveHourResetAt: Math.floor((now + 3_600_000) / 1000),
        } } })
        : path.endsWith("auth.json") ? JSON.stringify({ anthropic: { accounts: [{ id: "live" }] } }) : null,
    });
    const evaluation = evaluateGptTargetQuota(config, { provider: "anthropic", model: "claude-sonnet-4" }, now, undefined, {
      isDestinationQuotaExhausted: () => false,
      readQuotaSignal: () => ({ tier: "unknown" }),
      externalSnapshot: snapshot ?? undefined,
    });

    expect(evaluation).toMatchObject({ available: false, reason: "quota_exhausted", usedPercent: 100 });
  } finally {
    restoreFixture();
  }
}

export async function assertGptQuotaSources() {
  await assertScopedProxyQuotaMergesFreshDiskQuota();
  const config = makeConfig("C:\\workspace");
  const cancel = new AbortController();
  const pending = loadExternalGptQuotaSnapshot(config, { signal: cancel.signal }, {
    fetchProxyQuotaPool: () => new Promise(() => {}),
    readDiskFile: () => null,
  });
  cancel.abort();
  expect(await pending).toBeNull();
  const scoped = externalQuotaForDestination({
    custom: { source: "proxy_api", exhausted: false, usedPercent: 10, scoped: {
      "gpt-5-codex": { exhausted: false, usedPercent: 20 },
      "family:gpt": { exhausted: false, usedPercent: 70 },
      "family:codex": { exhausted: true, usedPercent: 100 },
    } },
  }, "custom", config.providers.openai, undefined, "custom", "gpt-5-codex");
  expect(scoped).toMatchObject({ exhausted: true, usedPercent: 100 });
  const highestUsage = externalQuotaForDestination({
    custom: { source: "proxy_api", exhausted: false, scoped: {
      "gpt-5-codex": { exhausted: false, usedPercent: 20 },
      "family:gpt": { exhausted: false, usedPercent: 70 },
      "family:codex": { exhausted: false, usedPercent: 90 },
    } },
  }, "custom", config.providers.openai, undefined, "custom", "gpt-5-codex");
  expect(highestUsage).toMatchObject({ exhausted: false, usedPercent: 90 });
  assertDoesNotApplyProviderLevelProxyExhaustionWithoutAFixed();
  await assertMatchesAFixedNamespaceToQuotaPoolAccountRefOnlyFor();
  await assertMatchesTheProxyMainAccountQuotaWithoutAConfiguredMain();
  await assertPoolOnlyProxyAggregateExcludesMainButRetainsExplicitMain();
  await assertAppliesProxyQuotaToAnExplicitlySelectedMainAccountNamespace();
  await assertIgnoresCachedCodexAccountsAbsentFromTheConfiguredAccountList();
  await assertProviderDiskQuotaUsesOnlyCurrentUnpausedOAuthAccounts();
  await assertKeepsTheShortWindowObservationFreshnessSeparateFromWeeklyQuota();
  await assertDoesNotApplyOAuthDiskQuotaToAKeyAuth();
  await assertExcludesPlanIneligibleCodexAccountsFromProxyAggregateQuota();
  await assertPreservesProxyExhaustionWhenOpenAIAccountWindowsAreOmitted();
  await assertIgnoresStaleOpenAIExhaustionWhenANewerDiskQuotaIs();
  await assertIgnoresStaleExhaustedAccountStateAndFallsBackToFresh();
  await assertNormalizesSecondsBasedProviderResetTimestampsBeforeComparingThem();
}
