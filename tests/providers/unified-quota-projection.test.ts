import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import type { OcxConfig } from "../../src/types";
import { oauthAccountLogLabel } from "../../src/codex/account-label";
import { createClaudeCliProfile, selectClaudeCliProfile } from "../../src/adapters/claude-cli/account-profiles";
import { computeCanonicalClaudeIdentityKey } from "../../src/adapters/claude-cli/profile-identity";
import {
  claudeProfileUsageStatePath,
  clearClaudeProfileUsageMemoryForTests,
  recordClaudeSignedInIdentity,
  saveClaudeProfileUsageSnapshot,
  saveClaudeUsageSnapshot,
  claudeUsageStatePath,
} from "../../src/providers/claude-cli-usage-state";
import { clearProviderQuotaCache } from "../../src/providers/quota";
import {
  captureReportOwner,
  setProviderQuotaReportCache,
  type ProviderQuotaReport,
} from "../../src/providers/quota/report-cache";
import {
  deriveServerMuseLimitObservation,
  MUSE_OBSERVATION_SOURCE,
  MUSE_PROVIDER_ID,
} from "../../src/providers/quota-unified/muse-observation";
import {
  normalizeCodexAccountQuotaWindows,
  normalizeProviderQuotaWindows,
  projectUnifiedQuotas,
  UNIFIED_QUOTA_SCHEMA,
} from "../../src/providers/quota-unified/unified-projection";
import { remainingPercentFromFraction, remainingPercentFromUsed, usedPercentFromFraction } from "../../src/providers/quota-unified/types";
import { passiveKeyLimits } from "../../src/providers/quota/passive-key-limits";
import { clearKeyCooldowns, setKeyCooldown } from "../../src/providers/api-key-cooldowns";
import { clearGenericFailoverHealth, rotateGenericOAuthAccountOn429 } from "../../src/oauth/generic-account-failover";
import { credentialGeneration, getAccountSet, markAccountRefreshAttentionIfGeneration, saveCredential } from "../../src/oauth/store";
import { clearAnthropicAccountPoolState, recordAnthropicAccountRefusal } from "../../src/oauth/anthropic-routing";
import { clearCodexUpstreamHealth, recordCodexUpstreamOutcome } from "../../src/codex/routing";
import { createTempHome } from "../helpers/temp-home";
import { getConfigDir } from "../../src/config/paths";

afterEach(() => {
  clearProviderQuotaCache();
  passiveKeyLimits.clear(getConfigDir());
});

function baseConfig(providers: OcxConfig["providers"]): OcxConfig {
  return {
    port: 10100,
    hostname: "127.0.0.1",
    defaultProvider: Object.keys(providers)[0] ?? "openai",
    providers,
  } as OcxConfig;
}

describe("deriveServerMuseLimitObservation", () => {
  const now = Date.parse("2026-11-01T12:00:00Z");
  const accountId = "muse-acct-1";
  const accountLabel = oauthAccountLogLabel(accountId, MUSE_PROVIDER_ID);
  const config = baseConfig({
    "meta-muse": {
      adapter: "openai-chat",
      authMode: "oauth",
      baseUrl: "https://api.meta.ai/v1",
    },
  });
  const accountSet = {
    activeAccountId: accountId,
    accounts: [{ id: accountId, paused: false, needsReauth: false }],
  };

  test("derives a server-side 429 observation from the latest-started matching log row", () => {
    const resetAt = now + 2 * 60 * 60_000;
    const obs = deriveServerMuseLimitObservation(
      config,
      [
        {
          provider: MUSE_PROVIDER_ID,
          accountLogLabel: accountLabel,
          status: 200,
          timestamp: now - 30_000,
        },
        {
          provider: MUSE_PROVIDER_ID,
          accountLogLabel: accountLabel,
          status: 429,
          errorCode: "rate_limit_exceeded",
          timestamp: now - 5_000,
          rateLimitResetAt: resetAt,
        },
      ],
      now,
      accountSet as never,
    );
    expect(obs).not.toBeNull();
    expect(obs?.observedAt).toBe(now - 5_000);
    expect(obs?.resetAt).toBe(resetAt);
    expect(obs?.report.source).toBe(MUSE_OBSERVATION_SOURCE);
    expect(obs?.report.observed).toBe(true);
    expect(obs?.report.quota.customWindows?.[0]).toEqual({
      label: "Muse Code",
      percent: 100,
      resetAt,
    });
  });

  test("a later-started 200 supersedes an older 429 even when the 429 finalized last", () => {
    const resetAt = now + 3_600_000;
    const obs = deriveServerMuseLimitObservation(
      config,
      [
        {
          provider: MUSE_PROVIDER_ID,
          accountLogLabel: accountLabel,
          status: 200,
          timestamp: now - 2_000,
        },
        {
          provider: MUSE_PROVIDER_ID,
          accountLogLabel: accountLabel,
          status: 429,
          errorCode: "rate_limit_exceeded",
          timestamp: now - 10_000,
          rateLimitResetAt: resetAt,
        },
      ],
      now,
      accountSet as never,
    );
    expect(obs).toBeNull();
  });

  test("rejects disabled, redirected, paused, reauth, expired, and cross-account rows", () => {
    const resetAt = now + 3_600_000;
    const row = {
      provider: MUSE_PROVIDER_ID,
      accountLogLabel: accountLabel,
      status: 429,
      errorCode: "rate_limit_exceeded",
      timestamp: now - 1_000,
      rateLimitResetAt: resetAt,
    };
    expect(
      deriveServerMuseLimitObservation(
        baseConfig({ "meta-muse": { adapter: "openai-chat", authMode: "oauth", baseUrl: "https://api.meta.ai/v1", disabled: true } }),
        [row],
        now,
        accountSet as never,
      ),
    ).toBeNull();
    expect(
      deriveServerMuseLimitObservation(
        baseConfig({ "meta-muse": { adapter: "openai-chat", authMode: "oauth", baseUrl: "https://mirror.example/v1" } }),
        [row],
        now,
        accountSet as never,
      ),
    ).toBeNull();
    expect(
      deriveServerMuseLimitObservation(
        config,
        [row],
        now,
        { activeAccountId: accountId, accounts: [{ id: accountId, paused: true }] } as never,
      ),
    ).toBeNull();
    expect(
      deriveServerMuseLimitObservation(
        config,
        [row],
        now,
        { activeAccountId: accountId, accounts: [{ id: accountId, needsReauth: true }] } as never,
      ),
    ).toBeNull();
    expect(
      deriveServerMuseLimitObservation(
        config,
        [{ ...row, rateLimitResetAt: now - 1 }],
        now,
        accountSet as never,
      ),
    ).toBeNull();
    expect(
      deriveServerMuseLimitObservation(
        config,
        [{ ...row, accountLogLabel: "o000000" }],
        now,
        accountSet as never,
      ),
    ).toBeNull();
  });
});

function seedHeldReports(config: OcxConfig, reports: ProviderQuotaReport[], now: number): void {
  for (const report of reports) {
    const providerCfg = config.providers[report.provider];
    if (providerCfg) captureReportOwner(report.provider, providerCfg)(report);
  }
  setProviderQuotaReportCache({
    key: "test-seed",
    ts: now,
    response: { generatedAt: now, reports },
  });
}

describe("projectUnifiedQuotas", () => {
  test("normalizes provider and codex windows with symmetric remaining percentages and Antigravity families", () => {
    const now = Date.parse("2026-11-01T12:00:00Z");
    const agWindows = normalizeProviderQuotaWindows(
      {
        customWindows: [
          { label: "Gem", percent: 25, resetAt: now + 3_600_000 },
          { label: "Cla (Weekly)", percent: 80, resetAt: now + 86_400_000 },
        ],
        updatedAt: now,
      },
      { antigravity: true },
    );
    expect(agWindows).toHaveLength(2);
    expect(agWindows[0]).toMatchObject({ group: "gemini", usedPercent: 25, remainingPercent: 75 });
    expect(agWindows[1]).toMatchObject({ group: "claude_gpt", usedPercent: 80, remainingPercent: 20 });

    const codexWindows = normalizeCodexAccountQuotaWindows({
      shortPercent: 12.5,
      shortResetAt: Math.floor((now + 3_600_000) / 1000),
      weeklyPercent: 60,
      weeklyResetAt: now + 86_400_000,
      updatedAt: now,
    });
    expect(codexWindows).toHaveLength(2);
    expect(codexWindows[0]).toMatchObject({
      kind: "five_hour",
      usedPercent: 12.5,
      remainingPercent: 88,
      resetAt: Math.floor((now + 3_600_000) / 1000) * 1000,
    });
    expect(codexWindows[1]).toMatchObject({
      kind: "weekly",
      usedPercent: 60,
      remainingPercent: 40,
    });
    const boundaryWindows = normalizeProviderQuotaWindows({
      customWindows: [
        { label: "Ok", percent: 69.9 },
        { label: "Warn", percent: 70 },
        { label: "WarnHigh", percent: 89.9 },
        { label: "Critical", percent: 90 },
        { label: "Almost", percent: 99.4 },
        { label: "Exhausted", percent: 99.5 },
        { label: "Over", percent: 99.6 },
      ],
      updatedAt: now,
    });
    expect(boundaryWindows.map(w => [w.label, w.usedPercent, w.remainingPercent])).toEqual([
      ["Ok", 69.9, 31],
      ["Warn", 70, 30],
      ["WarnHigh", 89.9, 11],
      ["Critical", 90, 10],
      ["Almost", 99.4, 1],
      ["Exhausted", 99.5, 0],
      ["Over", 99.6, 0],
    ]);
    expect([0, 0.005, 0.005000001, 0.005000000000000001, 0.8, 0.93, 1].map(remainingPercentFromFraction)).toEqual([0, 0, 1, 1, 80, 93, 100]);
    expect([0, 0.004999999999999999, 0.005, 0.005000000000000001, 0.92, 1].map(f => remainingPercentFromUsed(usedPercentFromFraction(f)))).toEqual([0, 0, 0, 1, 92, 100]);
  });

  test("projects separate providers independently and builds typed provider extension slots", async () => {
    const now = Date.parse("2026-11-01T12:00:00Z");
    const config = baseConfig({
      openai: {
        adapter: "openai-responses",
        authMode: "forward",
        baseUrl: "https://chatgpt.com/backend-api/codex",
      },
      "openai-apikey": {
        adapter: "openai-responses",
        authMode: "key",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-test-openai",
      },
      anthropic: {
        adapter: "anthropic",
        authMode: "oauth",
        baseUrl: "https://api.anthropic.com",
      },
      "claude-cli": {
        adapter: "claude-cli",
        baseUrl: "http://127.0.0.1:0",
      },
      "google-antigravity": {
        adapter: "google-antigravity",
        authMode: "oauth",
        baseUrl: "https://cloudcode-pa.googleapis.com",
      },
      xai: {
        adapter: "openai-responses",
        authMode: "key",
        baseUrl: "https://api.x.ai/v1",
        apiKey: "xai-test-key",
      },
    });

    seedHeldReports(config, [
      {
        provider: "openai-apikey",
        label: "OpenAI API",
        source: "openai:credits",
        updatedAt: now,
        quota: {
          creditsUsd: { used: 20, limit: 100, remaining: 80, percent: 20 },
          updatedAt: now,
        },
      },
      {
        provider: "xai",
        label: "xAI Grok",
        source: "xai:credits",
        updatedAt: now,
        quota: {
          creditsUsd: { used: 35, limit: 50, remaining: 15, percent: 70 },
          updatedAt: now,
        },
      },
      {
        provider: "google-antigravity",
        label: "Antigravity",
        source: "antigravity:probe",
        updatedAt: now,
        quota: {
          customWindows: [
            { label: "Gemini 3 Pro", percent: 30, resetAt: now + 3_600_000 },
            { label: "Claude / GPT", percent: 92, resetAt: now + 7_200_000 },
          ],
          updatedAt: now,
        },
      },
    ], now);

    const snapshot = await projectUnifiedQuotas(config, {
      now: () => now,
      requestLogs: [],
      codexSnapshot: async () => ({
        accounts: [
          {
            id: "codex-main",
            active: true,
            paused: false,
            needsReauth: false,
            plan: "plus",
            logLabel: "main",
            quota: {
              shortPercent: 40,
              shortResetAt: now + 3_600_000,
              weeklyPercent: 55,
              weeklyResetAt: now + 86_400_000,
              updatedAt: now,
            },
          },
        ],
      } as never),
    });

    expect(snapshot.schema).toBe(UNIFIED_QUOTA_SCHEMA);
    expect(snapshot.generatedAt).toBe(now);

    const byId = new Map(snapshot.providers.map(p => [p.provider, p]));
    // Separate providers must remain completely distinct entries.
    expect(byId.has("openai")).toBe(true);
    expect(byId.has("openai-apikey")).toBe(true);
    expect(byId.get("openai")?.provider).toBe("openai");
    expect(byId.get("openai-apikey")?.provider).toBe("openai-apikey");

    // Codex accounts projected cleanly without raw credentials.
    expect(byId.get("openai")?.accounts).toHaveLength(1);
    expect(byId.get("openai")?.accounts[0]?.windows).toHaveLength(2);

    // Typed provider extensions populated accurately without cross-provider leaks.
    expect(byId.get("openai-apikey")?.extensions?.openaiPrepaidBalance).toMatchObject({ status: "available", remaining: 80, updatedAt: now });
    expect(byId.get("openai-apikey")?.extensions?.codexWindows).toBeUndefined();
    expect(byId.get("xai")?.extensions?.grokCredits?.remaining).toBe(15);
    expect(byId.get("xai")?.extensions?.openaiPrepaidBalance).toBeUndefined();
    expect(byId.get("xai")?.extensions?.codexWindows).toBeUndefined();
    expect(byId.get("google-antigravity")?.extensions?.antigravityGroups?.map(g => g.id)).toEqual([
      "gemini",
      "claude_gpt",
    ]);
  });

  test("filters by provider id when requested", async () => {
    const now = Date.parse("2026-11-01T12:00:00Z");
    const config = baseConfig({
      xai: { adapter: "openai-responses", authMode: "key", baseUrl: "https://api.x.ai/v1", apiKey: "xai-key" },
      "openai-apikey": { adapter: "openai-responses", authMode: "key", baseUrl: "https://api.openai.com/v1", apiKey: "sk-key" },
    });
    seedHeldReports(config, [
      {
        provider: "xai",
        label: "xAI",
        updatedAt: now,
        quota: { creditsUsd: { used: 10, limit: 50, remaining: 40, percent: 20 }, updatedAt: now },
      },
      {
        provider: "openai-apikey",
        label: "OpenAI API",
        updatedAt: now,
        quota: { creditsUsd: { used: 5, limit: 20, remaining: 15, percent: 25 }, updatedAt: now },
      },
    ], now);

    const filtered = await projectUnifiedQuotas(config, { provider: "xai", now: () => now, requestLogs: [] });
    expect(filtered.providers.map(p => p.provider)).toEqual(["xai"]);
  });

  test("never leaks raw Claude CLI credential identity digest on the wire", async () => {
    const now = Date.parse("2026-11-01T12:00:00Z");
    const rawDigest = "a".repeat(64);
    const dir = mkdtempSync(join(tmpdir(), "ocx-unified-claude-cli-"));
    const statePath = join(dir, "claude-cli-usage.json");
    try {
      writeFileSync(statePath, JSON.stringify({
        identity: rawDigest,
        checkedAt: now - 1000,
        quota: { fiveHourPercent: 25, updatedAt: now - 1000 },
      }));
      recordClaudeSignedInIdentity(rawDigest);
      const config = baseConfig({
        "claude-cli": { adapter: "claude-cli", baseUrl: "http://127.0.0.1:0" },
      });
      const snapshot = await projectUnifiedQuotas(config, {
        now: () => now,
        requestLogs: [],
        claudeUsageStatePath: statePath,
      });
      const serialized = JSON.stringify(snapshot);
      expect(serialized).not.toContain(rawDigest);
      const acct = snapshot.providers.find(p => p.provider === "claude-cli")?.accounts[0];
      expect(acct?.accountId).toBe(`claude-cli:${oauthAccountLogLabel(rawDigest, "claude-cli")}`);
    } finally {
      recordClaudeSignedInIdentity(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("every named Claude CLI profile has a row, while its reading is of the signed-in account", async () => {
  const configDir = getConfigDir();
  const files = ["claude-cli-profiles", "claude-cli-settings.json", "claude-cli-profile-quotas.json", "claude-usage-admission.json"];
  const cleanUp = () => {
    recordClaudeSignedInIdentity(null);
    clearClaudeProfileUsageMemoryForTests();
    for (const file of files) rmSync(join(configDir, file), { recursive: true, force: true });
  };
  cleanUp();
  try {
    const now = Date.now();
    const reading = (account: string, fiveHourPercent: number) => (
      { identity: computeCanonicalClaudeIdentityKey(account)!, checkedAt: now, quota: { fiveHourPercent, updatedAt: now } }
    );
    const profile = await createClaudeCliProfile({ label: "Work" }, { configDir });
    const signIn = (account: string) => writeFileSync(
      join(profile.configDir!, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: account } }), { mode: 0o600 },
    );
    signIn("acct-work");
    saveClaudeProfileUsageSnapshot(claudeProfileUsageStatePath(), profile.name, { ...reading("acct-work", 60), status: "ok" });
    saveClaudeUsageSnapshot(claudeUsageStatePath(), reading("acct-default", 20));
    recordClaudeSignedInIdentity(reading("acct-default", 20).identity);
    const config = baseConfig({ "claude-cli": { adapter: "claude-cli", baseUrl: "http://127.0.0.1:0" } });
    const rows = async () => (await projectUnifiedQuotas(config, { requestLogs: [] })).providers[0]!.accounts
      .map(account => [account.label, account.active, account.windows[0]?.usedPercent]);

    expect(await rows()).toEqual([["claude-cli", true, 20], ["Work", false, 60]]);
    selectClaudeCliProfile(profile.name, { configDir });
    expect(await rows()).toEqual([["claude-cli", false, 20], ["Work", true, 60]]);
    expect(JSON.stringify(await projectUnifiedQuotas(config, { requestLogs: [] }))).not.toContain(reading("acct-work", 60).identity);

    saveClaudeProfileUsageSnapshot(claudeProfileUsageStatePath(), profile.name, {
      ...reading("acct-work", 5), status: "ok", modelRefusals: { opus: now + 3_600_000, sonnet: now - 1 },
    });
    const windows = (await projectUnifiedQuotas(config, { requestLogs: [] })).providers[0]!.accounts[1]!.windows;
    expect(windows.filter(window => window.rejected)).toMatchObject([{ label: "Claude CLI Opus limit", scope: "model", usedPercent: 100, resetAt: now + 3_600_000 }]);

    // A model limit of the default sign-in stays out of the provider-wide windows, which stand for the whole account.
    const opus = { label: "Opus", scope: "model" as const, percent: 100, resetAt: now + 3_600_000 };
    const fable = { label: "Fable", scope: "model" as const, percent: 30 };
    saveClaudeUsageSnapshot(claudeUsageStatePath(), {
      ...reading("acct-default", 20), quota: { fiveHourPercent: 20, customWindows: [opus, { ...opus, label: "Claude Opus 5" }, fable], updatedAt: now }, modelRefusals: { opus: now + 3_600_000 },
    });
    const provider = (await projectUnifiedQuotas(config, { requestLogs: [] })).providers[0]!;
    expect(provider.windows.map(window => window.label)).toEqual(["5h", "Fable"]);
    expect(provider.accounts[0]!.windows.map(window => window.label)).toEqual(["5h", "Opus", "Claude Opus 5", "Fable", "Claude CLI Opus limit"]);
    saveClaudeUsageSnapshot(claudeUsageStatePath(), reading("acct-default", 20));

    signIn("acct-other");
    expect(await rows()).toEqual([["claude-cli", false, 20]]);
  } finally {
    cleanUp();
  }
});

describe("circuit and sign-in state in the projection", () => {
  const report = (provider: string, now: number): ProviderQuotaReport =>
    ({ provider, label: provider, updatedAt: now, quota: { weeklyPercent: 10, updatedAt: now } });

  test("an Anthropic API key pool reports its key cooldowns, and a Codex provider outside pool mode reports none", async () => {
    const now = Date.now();
    const config = baseConfig({
      anthropic: { adapter: "anthropic", authMode: "key", baseUrl: "https://api.anthropic.com", apiKeyPool: [{ id: "k1", key: "one" }, { id: "k2", key: "two" }] },
      openai: { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex", codexAccountMode: "direct" },
    } as unknown as OcxConfig["providers"]);
    seedHeldReports(config, [report("anthropic", now), report("openai", now)], now);
    const circuits = async () => Object.fromEntries((await projectUnifiedQuotas(config)).providers.map(row => [row.provider, row.circuitState]));
    try {
      expect(await circuits()).toEqual({ anthropic: "closed", openai: undefined });
      setKeyCooldown("anthropic", "k1", now + 60_000);
      expect((await circuits()).anthropic).toBe("half-open");
      setKeyCooldown("anthropic", "k2", now + 60_000);
      expect((await circuits()).anthropic).toBe("open");
    } finally { clearKeyCooldowns(); }
  });

  test("an OAuth account in cooldown is open and its sibling closed", async () => {
    const home = createTempHome("ocx-unified-circuit-");
    clearGenericFailoverHealth();
    try {
      for (const id of ["a", "b"]) {
        await saveCredential("xai", { access: id, refresh: id, expires: Date.now() + 3_600_000, accountId: id } as never, { addAccount: true });
      }
      const [cooled] = getAccountSet("xai")!.accounts.map(row => row.id);
      const config = { ...baseConfig({ xai: { adapter: "openai-chat", authMode: "oauth", baseUrl: "https://api.x.ai/v1" } }), oauthAccountFailover: { enabled: true } } as OcxConfig;
      await rotateGenericOAuthAccountOn429(config, "xai", cooled!, "60");
      const [xai] = (await projectUnifiedQuotas(config)).providers;
      expect(xai!.circuitState).toBe("half-open");
      expect(xai!.accounts.map(row => [row.accountId === cooled, row.circuitState]).sort()).toEqual([[false, "closed"], [true, "open"]]);
    } finally { clearGenericFailoverHealth(); home.remove(); }
  });

  test("a cooled Codex pool account is open and the main account closed", async () => {
    const now = Date.now();
    const config = { ...baseConfig({
      openai: { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex", codexAccountMode: "pool" },
    } as unknown as OcxConfig["providers"]), codexAccounts: [{ id: "pool-a", email: "a@example.test", plan: "plus", isMain: false }] } as OcxConfig;
    const account = (id: string, isMain: boolean) => ({ id, isMain, paused: false, needsReauth: false, quota: { weeklyPercent: 10, updatedAt: now } });
    const codexSnapshot = (async () => ({ accounts: [account("__main__", true), account("pool-a", false)] })) as never;
    clearCodexUpstreamHealth();
    try {
      recordCodexUpstreamOutcome(config, "pool-a", 429, { now, retryAfter: "3600" });
      const [openai] = (await projectUnifiedQuotas(config, { codexSnapshot })).providers;
      expect(openai!.circuitState).toBe("half-open");
      expect(openai!.accounts.map(row => [row.accountId, row.circuitState])).toEqual([["__main__", "closed"], ["pool-a", "open"]]);
    } finally { clearCodexUpstreamHealth(); }
  });

  test("a cooled Anthropic OAuth account is open and its sibling closed", async () => {
    const home = createTempHome("ocx-unified-anthropic-");
    clearAnthropicAccountPoolState();
    try {
      for (const id of ["a", "b"]) {
        await saveCredential("anthropic", { access: id, refresh: id, expires: Date.now() + 3_600_000, accountId: id } as never, { addAccount: true });
      }
      const cooled = getAccountSet("anthropic")!.accounts[0]!.id;
      const config = { ...baseConfig({ anthropic: { adapter: "anthropic", authMode: "oauth", baseUrl: "https://api.anthropic.com" } }),
        anthropicAccountPool: { enabled: true } } as OcxConfig;
      expect(recordAnthropicAccountRefusal(config, cooled, 403, "600")).toBe(true);
      const [anthropic] = (await projectUnifiedQuotas(config)).providers;
      expect(anthropic!.circuitState).toBe("half-open");
      expect(anthropic!.accounts.map(row => [row.accountId === cooled, row.circuitState]).sort()).toEqual([[false, "closed"], [true, "open"]]);
    } finally { clearAnthropicAccountPoolState(); home.remove(); }
  });

  test("an OAuth account without an alias carries its masked email and never the full address", async () => {
    const home = createTempHome("ocx-unified-label-");
    try {
      await saveCredential("anthropic", { access: "a", refresh: "a", expires: Date.now() + 3_600_000, accountId: "a", email: "person@example.test" } as never);
      const config = baseConfig({ anthropic: { adapter: "anthropic", authMode: "oauth", baseUrl: "https://api.anthropic.com" } });
      const snapshot = await projectUnifiedQuotas(config);
      const [account] = snapshot.providers[0]!.accounts;
      expect(account!.label).toBe(oauthAccountLogLabel(account!.accountId, "anthropic"));
      expect(account!.maskedLabel).toBe("p***n@example.test");
      expect(JSON.stringify(snapshot)).not.toContain("person@example.test");
    } finally { home.remove(); }
  });

  test("an expired Kiro login whose refresh was refused needs a new sign-in, as in the account diagnostics", async () => {
    const home = createTempHome("ocx-unified-kiro-");
    try {
      await saveCredential("kiro", { access: "a", refresh: "r", expires: Date.now() - 1000, accountId: "k" } as never);
      const account = getAccountSet("kiro")!.accounts[0]!;
      const config = baseConfig({ kiro: { adapter: "kiro", authMode: "oauth", baseUrl: "https://kiro.example.test" } } as unknown as OcxConfig["providers"]);
      const needsReauth = async () => (await projectUnifiedQuotas(config)).providers[0]!.accounts[0]!.needsReauth;
      expect(await needsReauth()).toBe(false);
      expect(await markAccountRefreshAttentionIfGeneration("kiro", account.id, credentialGeneration(account.credential))).toBe(true);
      expect(await needsReauth()).toBe(true);
    } finally { home.remove(); }
  });
});
