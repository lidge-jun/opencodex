import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { jevPacingHistoryWanted, jevQuotaSignalsWanted } from "../../src/combos/jev-quota-activation";
import { jevSubscriptionFallback, jevSubscriptionTargetAllowed } from "../../src/combos/jev-subscription-fallback";
import { activateJevQuotaEvidence, deactivateJevQuotaEvidence } from "../helpers/jev-quota-activation";
import { createTempHome, type TempHome } from "../helpers/temp-home";
import { clearAccountQuota, setAccountQuotaFromParsed } from "../../src/codex/quota";
import { clearCodexUpstreamHealth } from "../../src/codex/routing";
import { clearCachedProviderQuotas } from "../../src/providers/quota-routing-cache";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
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
    expiresAt: Date.now() + 300_000, chatgptAccountId: `workspace-${id}`,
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

  test("an exhausted different account or different model never qualifies the paid target", () => {
    seedCodexPool(["current"]);
    setAccountQuotaFromParsed("old", { weeklyPercent: 100, weeklyResetAt: Math.floor((Date.now() + 600_000) / 1000) });
    const spec = combo([subscription, paid]);
    expect(allowed(config, spec, paid)).toBe(false);
    setAccountQuotaFromParsed("current", { weeklyPercent: 100, weeklyResetAt: Math.floor((Date.now() + 600_000) / 1000) });
    const otherModel = combo([{ provider: "openai", model: "gpt-6.1-sol" }, paid]);
    expect(allowed(codexConfig(), otherModel, paid)).toBe(false);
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
});
