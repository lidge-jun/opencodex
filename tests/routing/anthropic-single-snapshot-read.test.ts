import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultConfig, saveConfig } from "../../src/config";
import {
  anthropicPoolCooldownError,
  clearAllAnthropicAccountPoolState,
  forgetAnthropicFailoverQuorum,
  getEligibleAnthropicAccounts,
  hasAnthropicFailoverQuorum,
  pickAlternateAnthropicAccount,
  recordAnthropicAccount429,
  resolveAnthropicAccountForSession,
} from "../../src/oauth/anthropic-routing";
import { observeAnthropicFamilyQuota } from "../../src/oauth/anthropic-model-quota";
import { getAccountSet, mergeAccountCredential, saveCredential, setAccountPaused } from "../../src/oauth/store";
import type { ProviderAccount } from "../../src/oauth/types";
import { setCachedProviderAccountQuotaForTests } from "../../src/providers/quota/account-cache";
import { removeTreeAfterBackgroundWork } from "../helpers/remove-tree";

const originalHome = process.env.OPENCODEX_HOME;
let home: string;
let readSpy: ReturnType<typeof spyOn> | undefined;
let quotaAccounts: string[] = [];

function authJsonReads(): number {
  const target = join(home, "auth.json");
  return (readSpy?.mock.calls ?? []).filter(([filePath]) => String(filePath) === target).length;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-anthropic-single-read-"));
  process.env.OPENCODEX_HOME = home;
  clearAllAnthropicAccountPoolState();
  forgetAnthropicFailoverQuorum();
  readSpy = spyOn(fs, "readFileSync");
});

afterEach(async () => {
  readSpy?.mockRestore();
  readSpy = undefined;
  clearAllAnthropicAccountPoolState();
  forgetAnthropicFailoverQuorum();
  for (const accountId of quotaAccounts) setCachedProviderAccountQuotaForTests("anthropic", accountId, null);
  quotaAccounts = [];
  if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = originalHome;
  await removeTreeAfterBackgroundWork(home);
});

function seedTenAccounts(now: number): string[] {
  const accounts = Array.from({ length: 10 }, (_, i): ProviderAccount => ({
    id: `fixture-account-${i}`,
    credential: {
      access: `synthetic-access-${i}`,
      refresh: `synthetic-refresh-${i}`,
      expires: i === 8 ? now - 60_000 : now + 3_600_000,
      source: i >= 8 ? "local-cli" : "oauth",
    },
  }));
  // An existing roster without a manual selection revision exercises the normal strategies.
  fs.writeFileSync(join(home, "auth.json"), JSON.stringify({ anthropic: { activeAccountId: accounts[9]!.id, accounts } }));
  return accounts.map(account => account.id);
}

describe("Anthropic routing single-snapshot auth.json reads", () => {
  test("reads auth.json once per routing call even with 10 accounts including local-cli slots", () => {
    const now = Date.now();
    const accountIds = seedTenAccounts(now);

    const config = getDefaultConfig();
    config.providers = {
      ...config.providers,
      anthropic: {
        adapter: "anthropic",
        baseUrl: "https://api.anthropic.com",
        authMode: "oauth",
        defaultModel: "claude-sonnet-4-6",
      },
    };
    config.anthropicAccountPool = { enabled: true, strategy: "round-robin" };
    saveConfig(config);

    // 1. getEligibleAnthropicAccounts reads auth.json once
    let before = authJsonReads();
    const eligible = getEligibleAnthropicAccounts(now, "claude-sonnet-4-6");
    expect(eligible).toEqual(accountIds.filter((_, index) => index !== 8));
    expect(authJsonReads() - before).toBe(1);

    quotaAccounts = eligible;
    for (const [index, accountId] of quotaAccounts.entries()) {
      setCachedProviderAccountQuotaForTests("anthropic", accountId, { fiveHourPercent: index * 10, updatedAt: now });
    }
    for (const strategy of ["round-robin", "fill-first", "reset-near-weighted", "quota"] as const) {
      config.anthropicAccountPool.strategy = strategy;
      before = authJsonReads();
      const selection = resolveAnthropicAccountForSession(`session-${strategy}`, config, now, null, "claude-sonnet-4-6");
      expect(eligible).toContain(selection.accountId!);
      expect(selection.reason).not.toBe("manual");
      expect({ strategy, reads: authJsonReads() - before }).toEqual({ strategy, reads: 1 });

      before = authJsonReads();
      expect(pickAlternateAnthropicAccount(config, selection.accountId!, now, null, "claude-sonnet-4-6")).toBeTruthy();
      expect(authJsonReads() - before).toBe(1);
    }

    // 3. hasAnthropicFailoverQuorum reads auth.json once on cache miss
    forgetAnthropicFailoverQuorum();
    before = authJsonReads();
    expect(hasAnthropicFailoverQuorum(now + 10_000)).toBe(true);
    expect(authJsonReads() - before).toBe(1);

    // 4. anthropicPoolCooldownError reads auth.json once across all accounts
    const quotaHeaders = new Headers({ "anthropic-ratelimit-unified-status": "rejected" });
    for (const accountId of accountIds) {
      recordAnthropicAccount429(config, accountId, "60", now, quotaHeaders);
    }
    before = authJsonReads();
    const cooldownErr = anthropicPoolCooldownError(now, null, "claude-sonnet-4-6");
    expect(cooldownErr.retryAfterSeconds).toBeGreaterThan(0);
    expect(authJsonReads() - before).toBe(1);
  });

  test("family cooldown uses one credential snapshot and sees a later refresh and pause", async () => {
    const now = Date.now();
    const model = "claude-sonnet-4-6";
    await saveCredential("anthropic", {
      access: "synthetic-first", refresh: "synthetic-refresh", expires: now + 3_600_000, source: "oauth",
    });
    const account = getAccountSet("anthropic")!.accounts[0]!;
    observeAnthropicFamilyQuota(account.id, [{
      label: "Sonnet", scope: "model", percent: 100, rejected: true, resetAt: now + 60_000,
    }], now);

    let before = authJsonReads();
    expect(getEligibleAnthropicAccounts(now, model)).toEqual([]);
    expect(authJsonReads() - before).toBe(1);
    before = authJsonReads();
    expect(anthropicPoolCooldownError(now, null, model).retryAfterSeconds).toBe(60);
    expect(authJsonReads() - before).toBe(1);

    await mergeAccountCredential("anthropic", account.id, { ...account.credential, access: "synthetic-refreshed" });
    expect(getEligibleAnthropicAccounts(now, model)).toEqual([account.id]);
    await setAccountPaused("anthropic", account.id, true);
    expect(getEligibleAnthropicAccounts(now, model)).toEqual([]);
  });
});
