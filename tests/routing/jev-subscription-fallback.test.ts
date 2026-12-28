import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { jevPacingHistoryWanted, jevQuotaSignalsWanted } from "../../src/combos/jev-quota-activation";
import {
  createJevSubscriptionExhaustionReceipt, jevSubscriptionExhaustionReceiptActive, jevSubscriptionFallback,
  jevSubscriptionTargetAllowed,
} from "../../src/combos/jev-subscription-fallback";
import { activateJevQuotaEvidence, deactivateJevQuotaEvidence } from "../helpers/jev-quota-activation";
import { createTempHome, type TempHome } from "../helpers/temp-home";
import { clearAccountQuota, getAccountQuota, parseUsageQuota, poolWhamPolicyObservation, setAccountQuotaFromParsed } from "../../src/codex/quota";
import { clearCodexUpstreamHealth } from "../../src/codex/routing";
import { clearCachedProviderQuotas } from "../../src/providers/quota-routing-cache";
import { readCodexAccountRecord, saveCodexAccountCredential } from "../../src/codex/account-store";
import { anthropicRoutingFor, clearAllAnthropicAccountPoolState } from "../../src/oauth/anthropic-routing";
import { credentialGeneration, getAccountSet, saveCredential } from "../../src/oauth/store";
import { clearComboTargetCooldowns, coolComboTarget, isComboTargetInCooldown } from "../../src/combos/failover";
import { pickComboTarget, tryPickComboModel } from "../../src/combos/resolve";
import type { CodexAuthContext } from "../../src/codex/auth-context";
import { publishDecisionAccountQuota, publishDecisionQuotaRoster } from "../../src/providers/quota-decision-snapshot";
import { routeConcreteModel } from "../../src/router";
import type { OcxComboConfig, OcxConfig } from "../../src/types";

const OPENAI_MODEL = "gpt-6-astra";
const ANTHROPIC_MODEL = "claude-sonnet-5";
let home: TempHome;
let config: OcxConfig;

function codexConfig(): OcxConfig {
  return {
    port: 0,
    defaultProvider: "openai",
    providers: {
      openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "pool" },
      "openai-apikey": { adapter: "openai-responses", baseUrl: "https://api.openai.com/v1", authMode: "key", apiKey: "fixture" },
    },
    codexAccounts: [],
  };
}

function anthropicConfig(): OcxConfig {
  return {
    port: 0,
    defaultProvider: "anthropic",
    providers: {
      anthropic: { adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "oauth" },
      "anthropic-apikey": { adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "key", apiKey: "fixture" },
    },
    anthropicAccountPool: { enabled: true },
  };
}

function combo(
  targets: OcxComboConfig["targets"],
  extra: Partial<OcxComboConfig> = {},
): OcxComboConfig {
  return { strategy: "jev", jevSubscriptionFallback: true, targets, ...extra };
}

function allowed(
  cfg: OcxConfig,
  spec: OcxComboConfig,
  target: OcxComboConfig["targets"][number],
  extra: Parameters<typeof jevSubscriptionTargetAllowed>[3] = { resolveTarget: routeConcreteModel, paidConsent: true },
): boolean {
  return jevSubscriptionTargetAllowed(cfg, spec, target, extra);
}

beforeEach(() => {
  home = createTempHome("ocx-jev-fallback-");
  config = codexConfig();
});

afterEach(() => {
  clearAllAnthropicAccountPoolState();
  clearComboTargetCooldowns();
  deactivateJevQuotaEvidence();
  clearAccountQuota();
  clearCodexUpstreamHealth();
  clearCachedProviderQuotas();
  home.remove();
});

function seedCodexPool(ids: string[]): void {
  config.codexAccounts = ids.map(id => ({ id, email: `${id}@example.test`, isMain: false }));
  config.codexPool = { poolOnly: true };
  config.activeCodexAccountId = ids[0];
  for (const id of ids) saveCodexAccountCredential(id, {
    accessToken: "fixture-access", refreshToken: "fixture-refresh",
    expiresAt: Date.now() + 60 * 60_000, chatgptAccountId: `workspace-${id}`,
  });
}

describe("JEV subscription fallback configuration", () => {
  test("both switches require strategy jev and are default off", () => {
    expect(jevQuotaSignalsWanted({ combos: { j: { strategy: "jev", targets: [] } } })).toBe(false);
    const signals = { combos: { j: { strategy: "jev", targets: [], jevSubscriptionFallback: true } } };
    expect(jevQuotaSignalsWanted(signals as unknown as Pick<OcxConfig, "combos">)).toBe(true);
    expect(jevPacingHistoryWanted(signals as unknown as Pick<OcxConfig, "combos">)).toBe(false);
    const pacing = { combos: { j: { strategy: "jev", targets: [], jevQuotaPacing: true } } };
    expect(jevQuotaSignalsWanted(pacing as unknown as Pick<OcxConfig, "combos">)).toBe(true);
    expect(jevPacingHistoryWanted(pacing as unknown as Pick<OcxConfig, "combos">)).toBe(true);
    expect(jevSubscriptionFallback({ strategy: "jev", jevSubscriptionFallback: true })).toBe(true);
    expect(jevSubscriptionFallback({ strategy: "failover", jevSubscriptionFallback: true })).toBe(false);
  });
});

describe("JEV subscription exhaustion gate", () => {
  const subscription = { provider: "openai", model: OPENAI_MODEL };
  const paid = { provider: "openai-apikey", model: OPENAI_MODEL, metered: true };

  test("missing, partial or transient evidence keeps every paid target out", () => {
    seedCodexPool(["a", "b"]);
    const spec = combo([subscription, paid]);
    expect(allowed(config, spec, paid)).toBe(false);
    // Only one account is confirmed exhausted; the usable sibling still blocks paid fallback.
    setAccountQuotaFromParsed("a", { weeklyPercent: 100, weeklyResetAt: Math.floor((Date.now() + 600_000) / 1000) });
    expect(allowed(config, spec, paid)).toBe(false);
    // A transient/cooldown state without a full window never counts.
    clearAccountQuota("a");
    expect(allowed(config, spec, paid)).toBe(false);
    expect(allowed(config, spec, subscription)).toBe(true);
  });

  test("every usable account confirmed exhausted unlocks only with paid consent", () => {
    seedCodexPool(["a", "b"]);
    const reset = Math.floor((Date.now() + 600_000) / 1000);
    setAccountQuotaFromParsed("a", { weeklyPercent: 100, weeklyResetAt: reset });
    setAccountQuotaFromParsed("b", { weeklyPercent: 100, weeklyResetAt: reset });
    const spec = combo([subscription, paid], { allowMeteredTargets: true });
    expect(allowed(config, spec, paid, { resolveTarget: routeConcreteModel, paidConsent: true })).toBe(true);
    expect(allowed(config, spec, paid, { resolveTarget: routeConcreteModel, paidConsent: false })).toBe(false);
    expect(allowed(config, spec, subscription)).toBe(false);
    expect(allowed(config, combo([subscription, paid], { allowMeteredTargets: true, jevSubscriptionFallback: false }), paid)).toBe(false);
    const unmarked = { provider: "openai-apikey", model: OPENAI_MODEL };
    const unmarkedSpec = combo([subscription, unmarked], { allowMeteredTargets: true });
    expect(allowed(config, unmarkedSpec, unmarked, { resolveTarget: routeConcreteModel, paidConsent: false })).toBe(false);
    expect(allowed(config, unmarkedSpec, unmarked, { resolveTarget: routeConcreteModel, paidConsent: true })).toBe(true);
  });

  test("a live short-only projection keeps its observed exhaustion and available-usage freshness", () => {
    seedCodexPool(["a"]);
    const start = Date.now();
    const healthy = { rate_limit: { allowed: true,
      primary_window: { used_percent: 20, reset_at: Math.floor((start + 5 * 3_600_000) / 1000), limit_window_seconds: 18000 },
      secondary_window: null, tertiary_window: null,
    } };
    const parsed = parseUsageQuota(healthy)!;
    setAccountQuotaFromParsed("a", parsed, undefined, undefined, poolWhamPolicyObservation(healthy, parsed));
    expect(getAccountQuota("a")?.shortOnlyObservedAt).toBeNumber();
    setAccountQuotaFromParsed("a", { shortPercent: 100, shortResetAt: Math.floor((start + 600_000) / 1000) });
    expect(getAccountQuota("a")?.shortOnlyObservedAt).toBeNumber();
    const spec = combo([subscription, paid], { allowMeteredTargets: true });
    expect(allowed(config, spec, paid, { resolveTarget: routeConcreteModel, paidConsent: true })).toBe(true);
    expect(allowed(config, spec, subscription, { resolveTarget: routeConcreteModel, paidConsent: true })).toBe(false);
    // A later available reading still cancels the receipt on the projected snapshot.
    const now = Date.now();
    const route = routeConcreteModel(config, `openai/${OPENAI_MODEL}`);
    const generation = readCodexAccountRecord("a")!.generation;
    const auth = { kind: "pool", accountId: "a", generation, writerGeneration: 1,
      accessToken: "fixture-access", chatgptAccountId: "workspace-a" } as CodexAuthContext;
    const receipt = createJevSubscriptionExhaustionReceipt(config, { target: subscription, route, now, auth, retryAfter: "120" });
    expect(receipt).toBeDefined();
    setAccountQuotaFromParsed("a", { shortPercent: 20, shortResetAt: Math.floor((now + 600_000) / 1000) });
    expect(jevSubscriptionExhaustionReceiptActive(config, receipt, route, Date.now())).toBe(false);
  });

  test("stale Codex full readings never unlock paid targets", () => {
    seedCodexPool(["a"]);
    const start = Date.now();
    setAccountQuotaFromParsed("a", { weeklyPercent: 100, weeklyResetAt: Math.floor((start + 2 * 3_600_000) / 1000) });
    const now = Date.now();
    const spec = combo([subscription, paid], { allowMeteredTargets: true });
    expect(allowed(config, spec, paid, { resolveTarget: routeConcreteModel, paidConsent: true, now })).toBe(true);
    expect(allowed(config, spec, paid, { resolveTarget: routeConcreteModel, paidConsent: true, now: now + 31 * 60_000 })).toBe(false);
  });

  test("an exhausted different account or different model never qualifies the paid target", () => {
    seedCodexPool(["current"]);
    setAccountQuotaFromParsed("old", { weeklyPercent: 100, weeklyResetAt: Math.floor((Date.now() + 600_000) / 1000) });
    const spec = combo([subscription, paid]);
    expect(allowed(config, spec, paid)).toBe(false);
    setAccountQuotaFromParsed("current", { weeklyPercent: 100, weeklyResetAt: Math.floor((Date.now() + 600_000) / 1000) });
    const otherModel = combo([{ provider: "openai", model: "gpt-6.1-sol" }, paid]);
    expect(allowed(codexConfig(), otherModel, paid)).toBe(false);
  });

  test("Anthropic fallback routes require exhaustion of ordinary-pool siblings, while strict routes stay scoped", () => {
    config = anthropicConfig();
    config.anthropicAccountPool = {
      enabled: true,
      routes: [{ name: "primary", match: ANTHROPIC_MODEL, accounts: ["a"], fallback: true }],
    };
    activateJevQuotaEvidence({ ...config, combos: { j: { strategy: "jev", targets: [], jevSubscriptionFallback: true } } });
    publishDecisionQuotaRoster("anthropic", [
      { id: "a", generation: "g1", usable: true },
      { id: "b", generation: "g1", usable: true },
    ]);
    const now = Date.now();
    const resetAt = now + 3_600_000;
    publishDecisionAccountQuota("anthropic", "a", "g1", [{ window: "weekly", percent: 100, observedAt: now, resetAt }], false);
    publishDecisionAccountQuota("anthropic", "b", "g1", [{ window: "weekly", percent: 20, observedAt: now, resetAt }], false);
    const subscription = { provider: "anthropic", model: ANTHROPIC_MODEL };
    const paid = { provider: "anthropic-apikey", model: ANTHROPIC_MODEL, metered: true };
    const fallbackSpec = combo([subscription, paid], { allowMeteredTargets: true });
    expect(allowed(config, fallbackSpec, paid, { resolveTarget: routeConcreteModel, paidConsent: true, now })).toBe(false);
    expect(allowed(config, fallbackSpec, subscription, { resolveTarget: routeConcreteModel, paidConsent: true, now })).toBe(true);

    config.anthropicAccountPool.routes = [{ name: "strict", match: ANTHROPIC_MODEL, accounts: ["a"], fallback: false }];
    expect(allowed(config, fallbackSpec, paid, { resolveTarget: routeConcreteModel, paidConsent: true, now })).toBe(true);
  });

  test("Anthropic quota evidence is generation bound and requires every usable account to be full", () => {
    config = anthropicConfig();
    activateJevQuotaEvidence({ ...config, combos: { j: { strategy: "jev", targets: [], jevSubscriptionFallback: true } } });
    publishDecisionQuotaRoster("anthropic", [
      { id: "a", generation: "g1", usable: true },
      { id: "b", generation: "g1", usable: true },
    ]);
    const now = Date.now();
    const resetAt = now + 3_600_000;
    const subscription = { provider: "anthropic", model: ANTHROPIC_MODEL };
    const paid = { provider: "anthropic-apikey", model: ANTHROPIC_MODEL, metered: true };
    const spec = combo([subscription, paid], { allowMeteredTargets: true });
    publishDecisionAccountQuota("anthropic", "a", "g1", [{ window: "weekly", percent: 100, observedAt: now, resetAt }], false);
    expect(allowed(config, spec, paid, { resolveTarget: routeConcreteModel, paidConsent: true, now })).toBe(false);
    publishDecisionAccountQuota("anthropic", "b", "g1", [{ window: "weekly", percent: 100, observedAt: now, resetAt }], false);
    expect(allowed(config, spec, paid, { resolveTarget: routeConcreteModel, paidConsent: true, now })).toBe(true);
    // A stale or reset-expired observation is not current exhaustion.
    expect(allowed(config, spec, paid, { resolveTarget: routeConcreteModel, paidConsent: true, now: now + 31 * 60_000 })).toBe(false);
    expect(allowed(config, spec, paid, { resolveTarget: routeConcreteModel, paidConsent: true, now: resetAt })).toBe(false);
    // Replacing the account generation withdraws the old account's windows.
    publishDecisionAccountQuota("anthropic", "b", "g2", [], false);
    publishDecisionQuotaRoster("anthropic", [
      { id: "a", generation: "g1", usable: true },
      { id: "b", generation: "g2", usable: true },
    ]);
    expect(allowed(config, spec, paid, { resolveTarget: routeConcreteModel, paidConsent: true, now })).toBe(false);
  });

  test("a receipt accepts only capacity readings observed after its confirmed refusal", () => {
    const clock = spyOn(Date, "now");
    try {
      seedCodexPool(["a"]);
      const generation = readCodexAccountRecord("a")!.generation;
      const subscription = { provider: "openai", model: OPENAI_MODEL };
      const paid = { provider: "openai-apikey", model: OPENAI_MODEL, metered: true };
      const spec = combo([subscription, paid], { allowMeteredTargets: true });
      const route = routeConcreteModel(config, `openai/${OPENAI_MODEL}`);
      const observedAt = Date.now() + 1_000;
      clock.mockReturnValue(observedAt);
      setAccountQuotaFromParsed("a", { weeklyPercent: 95, weeklyResetAt: Math.floor((observedAt + 3_600_000) / 1000) });
      const refusedAt = observedAt + 5_000;
      clock.mockReturnValue(refusedAt);
      const auth = { kind: "pool", accountId: "a", generation, writerGeneration: 1,
        accessToken: "fixture-access", chatgptAccountId: "workspace-a" } as CodexAuthContext;
      const receipt = createJevSubscriptionExhaustionReceipt(config, {
        target: subscription, route, now: refusedAt, auth, retryAfter: "120",
      });
      expect(receipt?.createdAt).toBe(refusedAt);
      expect(jevSubscriptionExhaustionReceiptActive(config, receipt, route, refusedAt)).toBe(true);
      expect(allowed(config, spec, paid, { resolveTarget: routeConcreteModel, paidConsent: true, now: refusedAt,
        confirmedExhausted: candidate => jevSubscriptionExhaustionReceiptActive(config, receipt, candidate, refusedAt) })).toBe(true);
      const recoveredAt = refusedAt + 10_000;
      clock.mockReturnValue(recoveredAt);
      setAccountQuotaFromParsed("a", { weeklyPercent: 25, weeklyResetAt: Math.floor((recoveredAt + 3_600_000) / 1000) });
      expect(jevSubscriptionExhaustionReceiptActive(config, receipt, route, recoveredAt)).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  test("an Anthropic receipt ignores capacity readings observed before its confirmed refusal", async () => {
    const clock = spyOn(Date, "now");
    try {
      config = anthropicConfig();
      activateJevQuotaEvidence({ ...config, combos: { j: { strategy: "jev", targets: [], jevSubscriptionFallback: true } } });
      const observedAt = Date.now() + 1_000;
      clock.mockReturnValue(observedAt);
      await saveCredential("anthropic", { access: "fixture-access", refresh: "fixture-refresh",
        expires: observedAt + 3_600_000, source: "oauth", accountId: "fixture-anthropic-account" });
      const account = getAccountSet("anthropic")!.accounts[0]!;
      const generation = credentialGeneration(account.credential);
      publishDecisionQuotaRoster("anthropic", [{ id: account.id, generation, usable: true }]);
      const resetAt = observedAt + 3_600_000;
      publishDecisionAccountQuota("anthropic", account.id, generation, [{ window: "weekly", percent: 95, observedAt, resetAt }], false);
      const subscription = { provider: "anthropic", model: ANTHROPIC_MODEL };
      const paid = { provider: "anthropic-apikey", model: ANTHROPIC_MODEL, metered: true };
      const spec = combo([subscription, paid], { allowMeteredTargets: true });
      const route = routeConcreteModel(config, `anthropic/${ANTHROPIC_MODEL}`);
      const refusedAt = observedAt + 5_000;
      clock.mockReturnValue(refusedAt);
      anthropicRoutingFor("anthropic").recordAnthropicAccountRefusal(config, account.id, 429, "120", refusedAt,
        new Headers({ "anthropic-ratelimit-unified-7d-status": "rejected" }));
      const receipt = createJevSubscriptionExhaustionReceipt(config, {
        target: subscription, route, now: refusedAt, retryAfter: "120",
      });
      expect(receipt?.createdAt).toBe(refusedAt);
      expect(jevSubscriptionExhaustionReceiptActive(config, receipt, route, refusedAt)).toBe(true);
      expect(allowed(config, spec, paid, { resolveTarget: routeConcreteModel, paidConsent: true, now: refusedAt,
        confirmedExhausted: candidate => jevSubscriptionExhaustionReceiptActive(config, receipt, candidate, refusedAt) })).toBe(true);
      const recoveredAt = refusedAt + 10_000;
      clock.mockReturnValue(recoveredAt);
      publishDecisionAccountQuota("anthropic", account.id, generation, [{
        window: "weekly", percent: 25, observedAt: recoveredAt, resetAt: recoveredAt + 3_600_000,
      }], false);
      expect(jevSubscriptionExhaustionReceiptActive(config, receipt, route, recoveredAt)).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  test("an Anthropic receipt requires quota proof for every account, not any health cooldown", async () => {
    config = anthropicConfig();
    const now = Date.now();
    await saveCredential("anthropic", { access: "fixture-a", refresh: "fixture-a-refresh",
      expires: now + 3_600_000, source: "oauth", accountId: "fixture-a" });
    await saveCredential("anthropic", { access: "fixture-b", refresh: "fixture-b-refresh",
      expires: now + 3_600_000, source: "oauth", accountId: "fixture-b" });
    const accounts = getAccountSet("anthropic")!.accounts;
    expect(accounts).toHaveLength(2);
    const [a, b] = accounts;
    const routing = anthropicRoutingFor("anthropic");
    const quotaHeaders = new Headers({ "anthropic-ratelimit-unified-7d-status": "rejected" });
    routing.recordAnthropicAccountRefusal(config, a!.id, 429, "120", now, quotaHeaders);
    routing.recordAnthropicAccountRefusal(config, b!.id, 403, "120", now);
    const subscription = { provider: "anthropic", model: ANTHROPIC_MODEL };
    const route = routeConcreteModel(config, `anthropic/${ANTHROPIC_MODEL}`);
    const receipt = createJevSubscriptionExhaustionReceipt(config, { target: subscription, route, now, retryAfter: "120" });
    expect(receipt?.accounts).toHaveLength(2);
    expect(receipt?.refusedHealthObserved).toBe(true);
    expect(jevSubscriptionExhaustionReceiptActive(config, receipt, route, now)).toBe(false);
    routing.recordAnthropicAccountRefusal(config, b!.id, 429, "120", now, quotaHeaders);
    expect(jevSubscriptionExhaustionReceiptActive(config, receipt, route, now)).toBe(true);
  });

  test("exhaustion-only cooldowns lift only for a recovery-aware enabled JEV fallback predicate", () => {
    const subscription = { provider: "anthropic", model: ANTHROPIC_MODEL };
    config = anthropicConfig();
    config.combos = { j: combo([subscription]) };
    coolComboTarget("j", subscription, { cooldownMs: 60_000, exhaustionOnly: true });
    expect(pickComboTarget(config, "j", { eligible: () => true })).toBeNull();
    expect(isComboTargetInCooldown("j", subscription)).toBe(true);
    expect(() => tryPickComboModel(config, "combo/j", false, undefined, () => true)).toThrow();
    expect(isComboTargetInCooldown("j", subscription)).toBe(true);
    config.combos.j = { ...config.combos.j!, jevSubscriptionFallback: false };
    expect(pickComboTarget(config, "j", {
      eligible: () => true, exhaustionRecoveryEligible: () => true,
    })).toBeNull();
    expect(isComboTargetInCooldown("j", subscription)).toBe(true);
    config.combos.j = { ...config.combos.j!, jevSubscriptionFallback: true };
    expect(pickComboTarget(config, "j", {
      eligible: () => true, exhaustionRecoveryEligible: () => false,
    })).toBeNull();
    expect(isComboTargetInCooldown("j", subscription)).toBe(true);
    expect(pickComboTarget(config, "j", {
      eligible: () => true, exhaustionRecoveryEligible: () => true,
    })?.target).toEqual(expect.objectContaining(subscription));
    expect(isComboTargetInCooldown("j", subscription)).toBe(false);
  });

  test("a bounded exhaustion receipt is invalidated by capacity recovery, roster change or expiry", () => {
    seedCodexPool(["a"]);
    const generation = readCodexAccountRecord("a")!.generation;
    const subscription = { provider: "openai", model: OPENAI_MODEL };
    const paid = { provider: "openai-apikey", model: OPENAI_MODEL, metered: true };
    const spec = combo([subscription, paid], { allowMeteredTargets: true });
    const route = routeConcreteModel(config, `openai/${OPENAI_MODEL}`);
    const now = Date.now();
    const auth = { kind: "pool", accountId: "a", generation, writerGeneration: 1,
      accessToken: "fixture-access", chatgptAccountId: "workspace-a" } as CodexAuthContext;
    const receipt = createJevSubscriptionExhaustionReceipt(config, {
      target: subscription, route, now, auth, retryAfter: "30",
    });
    expect(receipt).toBeDefined();
    const optionsAt = (at: number) => ({ resolveTarget: routeConcreteModel, paidConsent: true, now: at,
      confirmedExhausted: (candidate: ReturnType<typeof routeConcreteModel>) =>
        jevSubscriptionExhaustionReceiptActive(config, receipt, candidate, at) });
    expect(jevSubscriptionExhaustionReceiptActive(config, receipt, route, now)).toBe(true);
    expect(allowed(config, spec, subscription, optionsAt(now))).toBe(false);
    expect(allowed(config, spec, paid, optionsAt(now))).toBe(true);

    // A fresh lower reading after a reset restores capacity and reopens the subscription choice.
    setAccountQuotaFromParsed("a", { weeklyPercent: 25, weeklyResetAt: Math.floor((now + 3_600_000) / 1000) });
    const resetNow = Date.now();
    expect(jevSubscriptionExhaustionReceiptActive(config, receipt, route, resetNow)).toBe(false);
    expect(allowed(config, spec, subscription, optionsAt(resetNow))).toBe(true);
    expect(allowed(config, spec, paid, optionsAt(resetNow))).toBe(false);

    // Expiry bounds the confirmation even when no newer quota arrives.
    clearAccountQuota("a");
    const siblingReceipt = createJevSubscriptionExhaustionReceipt(config, {
      target: subscription, route, now, auth, retryAfter: "30",
    });
    expect(jevSubscriptionExhaustionReceiptActive(config, siblingReceipt, route, now)).toBe(true);
    expect(jevSubscriptionExhaustionReceiptActive(config, siblingReceipt, route, now + 31_000)).toBe(false);
    // A usable sibling joining the pool changes the roster and voids the receipt.
    saveCodexAccountCredential("b", {
      accessToken: "fixture-access", refreshToken: "fixture-refresh",
      expiresAt: now + 300_000, chatgptAccountId: "workspace-b",
    });
    config.codexAccounts.push({ id: "b", email: "b@example.test", isMain: false });
    expect(jevSubscriptionExhaustionReceiptActive(config, siblingReceipt, route, now)).toBe(false);
  });

  test("Codex account namespace targets are evaluated for subscription eligibility and paid fallback", () => {
    seedCodexPool(["a", "b"]);
    config.codexAccountNamespaces = { "team-a": "a", "team-b": "b" };
    const nsA = { provider: "team-a", model: OPENAI_MODEL };
    const nsB = { provider: "team-b", model: OPENAI_MODEL };
    const paidTarget = { provider: "openai-apikey", model: OPENAI_MODEL, metered: true };
    const single = combo([nsA, paidTarget], { allowMeteredTargets: true });

    // Healthy namespace target stays allowed and blocks paid fallback.
    expect(allowed(config, single, nsA)).toBe(true);
    expect(allowed(config, single, paidTarget)).toBe(false);

    // Fresh confirmed exhaustion excludes the namespace target and unlocks consented paid fallback.
    const now = Date.now();
    setAccountQuotaFromParsed("a", { weeklyPercent: 100, weeklyResetAt: Math.floor((now + 600_000) / 1000) });
    expect(allowed(config, single, nsA)).toBe(false);
    expect(allowed(config, single, paidTarget)).toBe(true);
    expect(allowed(config, single, paidTarget, { resolveTarget: routeConcreteModel, paidConsent: false })).toBe(false);

    // Stale exhaustion or a paused account never unlocks paid inference.
    expect(allowed(config, single, paidTarget, {
      resolveTarget: routeConcreteModel, paidConsent: true, now: now + 31 * 60_000,
    })).toBe(false);
    config.pausedCodexAccountIds = ["a"];
    expect(allowed(config, single, paidTarget)).toBe(false);
    delete config.pausedCodexAccountIds;

    // A healthy namespace peer still guards the paid target until every matching peer is exhausted.
    const dual = combo([nsA, nsB, paidTarget], { allowMeteredTargets: true });
    expect(allowed(config, dual, nsA)).toBe(false);
    expect(allowed(config, dual, nsB)).toBe(true);
    expect(allowed(config, dual, paidTarget)).toBe(false);

    setAccountQuotaFromParsed("b", { weeklyPercent: 100, weeklyResetAt: Math.floor((now + 600_000) / 1000) });
    expect(allowed(config, dual, nsB)).toBe(false);
    expect(allowed(config, dual, paidTarget)).toBe(true);

    // Removing the namespace fails closed for both the target and the paid fallback.
    delete config.codexAccountNamespaces["team-a"];
    delete config.codexAccountNamespaces["team-b"];
    expect(allowed(config, single, nsA)).toBe(false);
    expect(allowed(config, single, paidTarget)).toBe(false);
  });

  test("a namespace peer guards paid fallback even when the canonical openai pool is exhausted", () => {
    seedCodexPool(["a", "b"]);
    // Plan-exclude "b" from automatic pool rotation so "openai" only sees "a", while "team-b" targets "b".
    config.codexAccounts![1]!.plan = "plus";
    config.codexPool = { poolOnly: true, excludedPlans: ["plus"] };
    config.codexAccountNamespaces = { "team-b": "b" };
    const poolTarget = { provider: "openai", model: OPENAI_MODEL };
    const nsB = { provider: "team-b", model: OPENAI_MODEL };
    const paidTarget = { provider: "openai-apikey", model: OPENAI_MODEL, metered: true };
    const spec = combo([poolTarget, nsB, paidTarget], { allowMeteredTargets: true });

    const now = Date.now();
    setAccountQuotaFromParsed("a", { weeklyPercent: 100, weeklyResetAt: Math.floor((now + 600_000) / 1000) });
    expect(allowed(config, spec, poolTarget)).toBe(false);
    expect(allowed(config, spec, nsB)).toBe(true);
    expect(allowed(config, spec, paidTarget)).toBe(false);

    setAccountQuotaFromParsed("b", { weeklyPercent: 100, weeklyResetAt: Math.floor((now + 600_000) / 1000) });
    expect(allowed(config, spec, nsB)).toBe(false);
    expect(allowed(config, spec, paidTarget)).toBe(true);
  });

  test("namespace exhaustion receipts stay scoped to their bound account and credential generation", () => {
    seedCodexPool(["a", "b"]);
    config.codexAccountNamespaces = { "team-a": "a", "team-b": "b" };
    const generationA = readCodexAccountRecord("a")!.generation;
    const nsA = { provider: "team-a", model: OPENAI_MODEL };
    const nsB = { provider: "team-b", model: OPENAI_MODEL };
    const paidTarget = { provider: "openai-apikey", model: OPENAI_MODEL, metered: true };
    const routeA = routeConcreteModel(config, `team-a/${OPENAI_MODEL}`);
    const routeB = routeConcreteModel(config, `team-b/${OPENAI_MODEL}`);
    const poolRoute = routeConcreteModel(config, `openai/${OPENAI_MODEL}`);
    const now = Date.now();
    const authA = { kind: "pool", accountId: "a", generation: generationA, writerGeneration: 1,
      accessToken: "fixture-access", chatgptAccountId: "workspace-a", fixedAccount: true } as CodexAuthContext;
    const receiptA = createJevSubscriptionExhaustionReceipt(config, {
      target: nsA, route: routeA, now, auth: authA, retryAfter: "30",
    });
    expect(receiptA).toBeDefined();
    expect(jevSubscriptionExhaustionReceiptActive(config, receiptA, routeA, now)).toBe(true);
    expect(jevSubscriptionExhaustionReceiptActive(config, receiptA, routeB, now)).toBe(false);
    expect(jevSubscriptionExhaustionReceiptActive(config, receiptA, poolRoute, now)).toBe(false);

    const optionsAt = (at: number) => ({
      resolveTarget: routeConcreteModel,
      paidConsent: true,
      now: at,
      confirmedExhausted: (candidate: ReturnType<typeof routeConcreteModel>) =>
        jevSubscriptionExhaustionReceiptActive(config, receiptA, candidate, at),
    });
    expect(allowed(config, combo([nsA, paidTarget], { allowMeteredTargets: true }), nsA, optionsAt(now))).toBe(false);
    expect(allowed(config, combo([nsA, paidTarget], { allowMeteredTargets: true }), paidTarget, optionsAt(now))).toBe(true);
    // Sibling namespace still blocks paid fallback.
    expect(allowed(config, combo([nsA, nsB, paidTarget], { allowMeteredTargets: true }), paidTarget, optionsAt(now))).toBe(false);

    // Re-saving credentials changes generation and invalidates the receipt.
    saveCodexAccountCredential("a", {
      accessToken: "fixture-access-2", refreshToken: "fixture-refresh-2",
      expiresAt: now + 300_000, chatgptAccountId: "workspace-a",
    });
    expect(jevSubscriptionExhaustionReceiptActive(config, receiptA, routeA, now)).toBe(false);
  });
});
