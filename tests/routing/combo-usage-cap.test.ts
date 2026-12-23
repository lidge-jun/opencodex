import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearComboSelectionState,
  clearComboTargetCooldowns,
  comboExclusion,
  pickComboTarget,
} from "../../src/combos";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearAccountQuota, updateAccountQuota } from "../../src/codex/auth-api";
import { clearAnthropicAccountPoolState } from "../../src/oauth/anthropic-routing";
import { clearPoolRotationState } from "../../src/oauth/pool-kernel";
import {
  getAccountSet,
  saveCredential,
  setAccountPaused,
  setActiveAccount,
  setGenericAccountThreshold,
} from "../../src/oauth/store";
import {
  clearAccountQuotaCache,
  setCachedProviderAccountQuotaForTests,
} from "../../src/providers/quota";
import { clearCachedProviderQuotas } from "../../src/providers/quota-routing-cache";
import { providerUsageCapReached } from "../../src/routing/provider-usage-cap";
import { comboDestinationQuotaExhausted } from "../../src/router";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const originalHome = process.env.OPENCODEX_HOME;
let home = "";
const PROVIDER = "google-antigravity";
const AG = {
  adapter: "google",
  baseUrl: "https://daily-cloudcode-pa.googleapis.com",
  authMode: "oauth",
  models: ["gemini-3.8-flash", "claude-sonnet-4-5"],
} as unknown as OcxProviderConfig;
const BACKUP = {
  adapter: "openai-chat",
  baseUrl: "https://backup.example/v1",
  apiKey: "fixture-key",
  models: ["m2"],
} as unknown as OcxProviderConfig;

function config(targetProvider = PROVIDER, model = "gemini-3.8-flash"): OcxConfig {
  return {
    providers: {
      [PROVIDER]: { ...AG, oauthAccountFailover: { autoSwitchThreshold: 80 } },
      backup: BACKUP,
    },
    combos: {
      lane: {
        strategy: "failover",
        targets: [
          { provider: targetProvider, model },
          { provider: "backup", model: "m2" },
        ],
      },
    },
  } as unknown as OcxConfig;
}

async function seedAntigravity(): Promise<string[]> {
  for (const index of [1, 2]) {
    await saveCredential(PROVIDER, {
      access: `ag-access-${index}`, refresh: `ag-refresh-${index}`,
      expires: Date.now() + 3_600_000, accountId: `ag-${index}`,
    } as never);
  }
  const ids = getAccountSet(PROVIDER)!.accounts.map(account => account.id);
  await setActiveAccount(PROVIDER, ids[0]!);
  return ids;
}

function seedWindows(accountId: string, gem: number, cla = 10): void {
  setCachedProviderAccountQuotaForTests(PROVIDER, accountId, {
    updatedAt: Date.now(),
    customWindows: [{ label: "Gem", percent: gem }, { label: "Cla", percent: cla }],
  });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-combo-usage-cap-"));
  process.env.OPENCODEX_HOME = home;
  clearComboSelectionState();
  clearComboTargetCooldowns();
  clearCachedProviderQuotas();
  clearAccountQuotaCache();
  clearAnthropicAccountPoolState();
  clearPoolRotationState();
});

afterEach(() => {
  clearComboSelectionState();
  clearComboTargetCooldowns();
  clearCachedProviderQuotas();
  clearAccountQuotaCache();
  clearAnthropicAccountPoolState();
  clearPoolRotationState();
  if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = originalHome;
  removeTreeWithRetry(home);
});

describe("combo lanes skip a provider account pool at its usage cap", () => {
  test("once every usable Antigravity account reaches the cap, the lane moves to the next provider", async () => {
    const [first, second] = await seedAntigravity();
    seedWindows(first!, 85);
    seedWindows(second!, 82);
    const cfg = config();
    expect(providerUsageCapReached(cfg, PROVIDER, "gemini-3.8-flash", Date.now())).toBe(true);
    expect(comboDestinationQuotaExhausted(cfg, { provider: PROVIDER, model: "gemini-3.8-flash" }, Date.now())).toBe(true);
    expect(pickComboTarget(cfg, "lane")?.target).toMatchObject({ provider: "backup", model: "m2" });
    expect(comboExclusion(cfg, "lane").reasons).toContain("quota exhausted");

    seedWindows(second!, 20);
    expect(providerUsageCapReached(cfg, PROVIDER, "gemini-3.8-flash", Date.now())).toBe(false);
    expect(pickComboTarget(cfg, "lane")?.target).toMatchObject({ provider: PROVIDER, model: "gemini-3.8-flash" });
  });

  test("per-account overrides and model families decide whether the target is capped", async () => {
    const [first, second] = await seedAntigravity();
    await setAccountPaused(PROVIDER, second!, true);
    seedWindows(first!, 70, 95);
    await setGenericAccountThreshold(PROVIDER, first!, 60);
    const cfg = config();
    expect(providerUsageCapReached(cfg, PROVIDER, "gemini-3.8-flash", Date.now())).toBe(true);
    expect(pickComboTarget(cfg, "lane")?.target.provider).toBe("backup");

    await setGenericAccountThreshold(PROVIDER, first!, 90);
    expect(providerUsageCapReached(cfg, PROVIDER, "gemini-3.8-flash", Date.now())).toBe(false);
    expect(pickComboTarget(cfg, "lane")?.target.provider).toBe(PROVIDER);

    // The Claude family window is above 80 while Gemini is below its 90 override.
    expect(providerUsageCapReached(cfg, PROVIDER, "claude-sonnet-4-5", Date.now())).toBe(true);
    await setGenericAccountThreshold(PROVIDER, first!, null);
  });

  test("paused or unmeasured accounts do not keep a capped provider target selectable", async () => {
    const [first, second] = await seedAntigravity();
    seedWindows(first!, 90);
    seedWindows(second!, 10);
    await setAccountPaused(PROVIDER, second!, true);
    const cfg = config();
    expect(providerUsageCapReached(cfg, PROVIDER, "gemini-3.8-flash", Date.now())).toBe(true);

    await setAccountPaused(PROVIDER, second!, false);
    clearAccountQuotaCache(PROVIDER);
    seedWindows(first!, 90);
    expect(providerUsageCapReached(cfg, PROVIDER, "gemini-3.8-flash", Date.now())).toBe(false);
  });

  test("the Anthropic account pool participates in the same cap check", async () => {
    await saveCredential("anthropic", {
      access: "synthetic-access", refresh: "synthetic-refresh",
      expires: Date.now() + 3_600_000, accountId: "anthropic-1",
    } as never);
    const account = getAccountSet("anthropic")!.accounts[0]!;
    setCachedProviderAccountQuotaForTests("anthropic", account.id, {
      fiveHourPercent: 90, weeklyPercent: 10, updatedAt: Date.now(),
    });
    const cfg = {
      providers: {
        anthropic: { adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "oauth" },
        backup: BACKUP,
      },
      anthropicAccountPool: { enabled: true, autoSwitchThreshold: 80 },
      combos: { lane: { strategy: "failover", targets: [
        { provider: "anthropic", model: "claude-opus-4-6" },
        { provider: "backup", model: "m2" },
      ] } },
    } as unknown as OcxConfig;
    expect(providerUsageCapReached(cfg, "anthropic", "claude-opus-4-6", Date.now())).toBe(true);
    expect(pickComboTarget(cfg, "lane")?.target.provider).toBe("backup");
    cfg.anthropicAccountPool = { enabled: true, autoSwitchThreshold: 95 };
    expect(pickComboTarget(cfg, "lane")?.target.provider).toBe("anthropic");
  });

  test("the Codex pool uses each account's effective threshold in the same check", () => {
    const previousCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = home;
    try {
      for (const id of ["a", "b"]) {
        saveCodexAccountCredential(id, {
          accessToken: `access-${id}`, refreshToken: `refresh-${id}`,
          expiresAt: Date.now() + 300_000, chatgptAccountId: `chatgpt-${id}`,
        });
      }
      clearAccountQuota();
      updateAccountQuota("a", 90);
      updateAccountQuota("b", 85);
      const cfg = {
        providers: {
          openai: {
            adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex",
            authMode: "forward", codexAccountMode: "pool",
          },
          backup: BACKUP,
        },
        codexPool: { poolOnly: true },
        autoSwitchThreshold: 80,
        codexAccounts: [{ id: "a", isMain: false }, { id: "b", isMain: false }],
        combos: { lane: { strategy: "failover", targets: [
          { provider: "openai", model: "gpt-6.1-sol" },
          { provider: "backup", model: "m2" },
        ] } },
      } as unknown as OcxConfig;
      expect(providerUsageCapReached(cfg, "openai", "gpt-6.1-sol", Date.now())).toBe(true);
      expect(pickComboTarget(cfg, "lane")?.target.provider).toBe("backup");

      cfg.codexAccountAutoSwitchThresholds = { b: 90 };
      expect(providerUsageCapReached(cfg, "openai", "gpt-6.1-sol", Date.now())).toBe(false);
      expect(pickComboTarget(cfg, "lane")?.target.provider).toBe("openai");

      updateAccountQuota("b", 95);
      expect(providerUsageCapReached(cfg, "openai", "gpt-6.1-sol", Date.now())).toBe(true);
    } finally {
      clearAccountQuota();
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
    }
  });

  test("a capped fixed Codex account is excluded from a namespace target while unknown usage stays usable", () => {
    const previousCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = home;
    try {
      for (const id of ["a", "b"]) {
        saveCodexAccountCredential(id, {
          accessToken: `access-${id}`, refreshToken: `refresh-${id}`,
          expiresAt: Date.now() + 300_000, chatgptAccountId: `chatgpt-${id}`,
        });
      }
      clearAccountQuota();
      updateAccountQuota("a", 90);
      const cfg = {
        providers: {
          openai: {
            adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex",
            authMode: "forward", codexAccountMode: "pool",
          },
          backup: BACKUP,
        },
        codexPool: { poolOnly: true },
        autoSwitchThreshold: 80,
        codexAccounts: [{ id: "a", isMain: false }, { id: "b", isMain: false }],
        codexAccountNamespaces: { "team-a": "a", "team-b": "b" },
        combos: {
          capped: { strategy: "failover", targets: [
            { provider: "team-a", model: "gpt-6.1-sol" },
            { provider: "backup", model: "m2" },
          ] },
          unknown: { strategy: "failover", targets: [
            { provider: "team-b", model: "gpt-6.1-sol" },
            { provider: "backup", model: "m2" },
          ] },
        },
      } as unknown as OcxConfig;
      const now = Date.now();
      expect(providerUsageCapReached(cfg, "openai", "gpt-6.1-sol", now)).toBe(false);
      expect(comboDestinationQuotaExhausted(cfg, { provider: "team-a", model: "gpt-6.1-sol" }, now)).toBe(true);
      expect(pickComboTarget(cfg, "capped")?.target.provider).toBe("backup");
      expect(comboExclusion(cfg, "capped").reasons).toContain("quota exhausted");
      expect(pickComboTarget(cfg, "unknown")?.target.provider).toBe("team-b");

      updateAccountQuota("b", 90);
      expect(providerUsageCapReached(cfg, "openai", "gpt-6.1-sol", now)).toBe(true);
      expect(comboDestinationQuotaExhausted(cfg, { provider: "team-b", model: "gpt-6.1-sol" }, now)).toBe(true);
      clearComboSelectionState();
      expect(pickComboTarget(cfg, "unknown")?.target.provider).toBe("backup");
    } finally {
      clearAccountQuota();
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
    }
  });
});
