import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { anthropicModelQuotaFor } from "../../src/oauth/anthropic-model-quota";
import { anthropicRatePolicyFor } from "../../src/oauth/anthropic-rate-limit-policy";
import { anthropicRoutingFor } from "../../src/oauth/anthropic-routing";
import { clearGenericFailoverHealth, rotateGenericOAuthAccountOn429 } from "../../src/oauth/generic-account-failover";
import { setActiveAccount } from "../../src/oauth/store";
import { clearKeyCooldowns, setKeyCooldown } from "../../src/providers/api-key-cooldowns";
import { routeModel } from "../../src/router";
import { clearHealthHistoryCacheForTests, healthScore, policyCandidateHealthEvidence } from "../../src/routing/health";
import { closeRequestHistoryIndex } from "../../src/routing/history/indexer";
import type { OcxConfig } from "../../src/types";
import {
  deepseekKeyPool,
  excludedPoolProvidersConfig,
  OPUS_MODEL as opus,
  seedAnthropicPool as anthropicPool,
  seedPoolPair,
  SONNET_MODEL as sonnet,
} from "../helpers/pool-health-fixture";
import { BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS } from "../helpers/remove-tree";
import { createTempHome, type TempHome } from "../helpers/temp-home";

const routing = anthropicRoutingFor("anthropic");

describe("routing/health multi-provider live cooldown awareness", () => {
  let home: TempHome;
  let now: number;
  function clearHealth() {
    clearHealthHistoryCacheForTests();
    clearGenericFailoverHealth();
    clearKeyCooldowns();
    routing.clearAnthropicAccountPoolState();
  }
  beforeEach(() => {
    home = createTempHome("ocx-health-multi-");
    now = Date.now();
    clearHealth();
  });
  afterEach(async () => {
    closeRequestHistoryIndex();
    clearHealth();
    await home.removeAfterBackgroundWork();
  }, BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS);

  test("reads live cooldowns for Generic OAuth pools only when all usable accounts are cooled", async () => {
    const { a, b } = await seedPoolPair("xai", now);
    const xai = { adapter: "openai-chat", baseUrl: "https://api.x.ai/v1", authMode: "oauth" } as const;
    const config: OcxConfig = { port: 0, defaultProvider: "xai", providers: { xai } };
    const read = () => policyCandidateHealthEvidence(config, { provider: "xai", model: "grok-4" }, now + 1);
    rotateGenericOAuthAccountOn429(config, "xai", a, "60", now);
    expect(read().cooldownUntilMs).toBeUndefined();
    rotateGenericOAuthAccountOn429(config, "xai", b, "90", now);
    const allCooled = read();
    expect(allCooled.cooldownUntilMs).toBe(now + 90_000);
    expect(healthScore(allCooled, now + 1)).toBe(0);
  });

  test("reads live cooldowns for Anthropic OAuth pools", async () => {
    const { a, b, cool, evidence } = await anthropicPool(now);
    expect(cool(a, "45")).toBe(true);
    expect(evidence(sonnet).cooldownUntilMs).toBeUndefined();
    expect(cool(b, "60")).toBe(true);
    const allCooled = evidence(sonnet);
    expect(allCooled.cooldownUntilMs).toBe(now + 60_000);
    expect(healthScore(allCooled, now + 1)).toBe(0);
  });

  test("limits Anthropic cooldowns to the candidate route and its permitted fallback", async () => {
    const { a, b, cool, evidence, pool, rule } = await anthropicPool(now);
    expect(cool(a, "45")).toBe(true);
    expect(evidence(opus).cooldownUntilMs).toBe(now + 45_000);
    expect(evidence(sonnet).cooldownUntilMs).toBeUndefined();
    pool.enabled = false;
    expect(evidence(opus).cooldownUntilMs).toBeUndefined();
    pool.enabled = true;
    rule.fallback = true;
    expect(evidence(opus).cooldownUntilMs).toBeUndefined();
    anthropicModelQuotaFor("anthropic").observeAnthropicFamilyQuota(b, [
      { label: "Opus", scope: "model", percent: 100, rejected: true, resetAt: now + 60_000 },
    ], now);
    expect(evidence(opus).softAvoidUntilMs).toBe(now + 60_000);
    expect(evidence(opus).cooldownUntilMs).toBeUndefined();
    expect(evidence(sonnet).softAvoidUntilMs).toBeUndefined();
    expect(routing.getEligibleAnthropicAccounts(now + 45_000, opus)).toEqual([a]);
    expect(evidence(opus, now + 45_000).softAvoidUntilMs).toBeUndefined();
  });

  test("policy routing skips a cooled strict model route and reconsiders it when fallback is allowed", async () => {
    const { a, cool, rule, config } = await anthropicPool(now);
    config.providers.other = { adapter: "openai-chat", apiKey: "synthetic", baseUrl: "https://other.example/v1", models: ["alternate"] };
    config.routingProfiles = {
      choose: {
        candidates: [{ provider: "anthropic", model: opus }, { provider: "other", model: "alternate" }],
        unknownEvidence: { capability: "penalize", health: "penalize", quota: "penalize", cost: "penalize" },
      },
    };
    const pick = () => routeModel(config, "policy/choose");
    expect(pick().providerName).toBe("anthropic");
    expect(cool(a, "45")).toBe(true);
    const selected = pick();
    expect(selected.providerName).toBe("other");
    expect(selected.routeDecision!.candidates[0]!.exclusions).toContainEqual({ code: "cooldown" });
    rule.fallback = true;
    expect(pick().providerName).toBe("anthropic");
  });

  test("resolves Anthropic model aliases before route matching and family-quota checks", async () => {
    const { a, b, cool, evidence, pool, config } = await anthropicPool(now);
    config.providers.anthropic!.modelAliases = { [sonnet]: "sonnet" };
    pool.routes = [
      { name: "sonnet", match: "claude-sonnet-*", accounts: [b], fallback: false },
      { name: "catchall", match: "*", accounts: [a], fallback: false },
    ];
    config.routingProfiles = { choose: { candidates: [{ provider: "anthropic", model: "sonnet" }] } };
    expect(cool(a, "45")).toBe(true);
    expect(evidence("sonnet").cooldownUntilMs).toBeUndefined();
    expect(routeModel(config, "policy/choose")).toMatchObject({ providerName: "anthropic", modelId: sonnet });
    anthropicModelQuotaFor("anthropic").observeAnthropicFamilyQuota(b, [
      { label: "Sonnet", scope: "model", percent: 100, rejected: true, resetAt: now + 60_000 },
    ], now);
    expect(evidence("sonnet").softAvoidUntilMs).toBe(now + 60_000);
    expect(evidence("sonnet").cooldownUntilMs).toBeUndefined();
  });

  test("ignores expired background CLI accounts and reevaluates Anthropic pauses at expiry", async () => {
    const { a, b, cool, evidence, pool } = await anthropicPool(now, { expiredCli: true });
    pool.routes = [];
    expect(routing.getEligibleAnthropicAccounts(now, opus)).toEqual([a]);
    expect(cool(a, "45")).toBe(true);
    expect(healthScore(evidence(opus), now + 1)).toBe(0);
    await setActiveAccount("anthropic", b);
    const active = evidence(opus);
    expect(active.cooldownUntilMs).toBeUndefined();
    expect(healthScore(active, now + 1)).toBeNull();
    await setActiveAccount("anthropic", a);
    anthropicRatePolicyFor("anthropic").pauseAnthropicRateAdmission(a, now + 60_000);
    expect(evidence(opus).cooldownUntilMs).toBe(now + 45_000);
    const paused = evidence(opus, now + 45_000);
    expect(paused.cooldownUntilMs).toBeUndefined();
    expect(paused.softAvoidUntilMs).toBe(now + 60_000);
    expect(routing.getEligibleAnthropicAccounts(now + 60_000, opus)).toEqual([a]);
    expect(evidence(opus, now + 60_000).softAvoidUntilMs).toBeUndefined();
    await setActiveAccount("anthropic", b);
    expect(routing.getEligibleAnthropicAccounts(now + 60_000, opus)).toContain(b);
  });

  test("reads live cooldowns for API-key pools", () => {
    const config: OcxConfig = { port: 0, defaultProvider: "deepseek", providers: { deepseek: deepseekKeyPool() } };
    const read = () => policyCandidateHealthEvidence(config, { provider: "deepseek", model: "deepseek-chat" }, now + 1);
    setKeyCooldown("deepseek", "k1", now + 30_000);
    expect(read().cooldownUntilMs).toBeUndefined();
    setKeyCooldown("deepseek", "k2", now + 50_000);
    const evidence = read();
    expect(evidence.cooldownUntilMs).toBe(now + 50_000);
    expect(healthScore(evidence, now + 1)).toBe(0);
  });

  test("ignores ACP, subscription-CLI, keyless free, and loopback local providers in live cooldown evidence", () => {
    const config = excludedPoolProvidersConfig();

    for (const provider of Object.keys(config.providers)) {
      setKeyCooldown(provider, "k1", now + 60_000);
      const evidence = policyCandidateHealthEvidence(config, { provider, model: "test-model" }, now + 1);
      expect(evidence.cooldownUntilMs, `${provider} must not be treated as an api-key pool`).toBeUndefined();
      expect(evidence.softAvoidUntilMs, `${provider} must not be soft-avoided as an api-key pool`).toBeUndefined();
    }
  });
});
