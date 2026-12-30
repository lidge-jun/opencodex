import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createTempHome, type TempHome } from "../helpers/temp-home";
import { anthropicModelQuotaFor } from "../../src/oauth/anthropic-model-quota";
import { anthropicRatePolicyFor } from "../../src/oauth/anthropic-rate-limit-policy";
import { anthropicRoutingFor } from "../../src/oauth/anthropic-routing";
import { clearGenericFailoverHealth, rotateGenericOAuthAccountOn429 } from "../../src/oauth/generic-account-failover";
import { getAccountSet, saveCredential, setActiveAccount } from "../../src/oauth/store";
import { clearKeyCooldowns, setKeyCooldown } from "../../src/providers/api-key-cooldowns";
import { routeModel } from "../../src/router";
import { closeRequestHistoryIndex } from "../../src/routing/history/indexer";
import { clearHealthHistoryCacheForTests, healthScore, policyCandidateHealthEvidence } from "../../src/routing/health";
import type { OcxConfig } from "../../src/types";
import { BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS } from "../helpers/remove-tree";
describe("routing/health multi-provider live cooldown awareness", () => {
  let home: TempHome;
  const opus = "claude-opus-4-6", sonnet = "claude-sonnet-4-6";
  const routing = () => anthropicRoutingFor("anthropic");
  function expectCooled(evidence: ReturnType<typeof policyCandidateHealthEvidence>, now: number, delay: number) {
    expect(evidence.cooldownUntilMs).toBe(now + delay);
    expect(healthScore(evidence, now + 1)).toBe(0);
  }
  function reset() {
    clearHealthHistoryCacheForTests();
    clearGenericFailoverHealth();
    clearKeyCooldowns();
    routing().clearAnthropicAccountPoolState();
  }
  beforeEach(() => { home = createTempHome("ocx-health-multi-"); });
  beforeEach(reset);
  afterEach(async () => {
    closeRequestHistoryIndex();
    reset();
    await home.removeAfterBackgroundWork();
  }, BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS);
  async function accounts(provider: "anthropic" | "xai", now: number, expired = false) {
    for (const id of ["a", "b"]) {
      const cli = expired && id === "b";
      await saveCredential(provider, { access: `tok-${id}`, refresh: `ref-${id}`, accountId: id,
        expires: cli ? now - 1 : now + 3_600_000, source: cli ? "local-cli" : "oauth" }, { addAccount: true });
    }
    const ids = getAccountSet(provider)!.accounts.map(row => row.id) as [string, string];
    await setActiveAccount(provider, ids[0]);
    return ids;
  }
  async function anthropic(strict = false, expired = false) {
    const now = Date.now();
    const [a, b] = await accounts("anthropic", now, expired);
    const route = { name: "opus", match: "claude-opus-*", accounts: [a], fallback: false };
    const pool = { enabled: true, routes: strict ? [route] : [] };
    const provider: OcxConfig["providers"][string] = { adapter: "anthropic", authMode: "oauth", baseUrl: "https://api.anthropic.com", models: [opus] };
    const config: OcxConfig = { port: 10100, defaultProvider: "anthropic", anthropicAccountPool: pool, providers: { anthropic: provider } };
    const evidence = (model = opus, at = now + 1) => policyCandidateHealthEvidence(config, { provider: "anthropic", model }, at);
    const cool = (id = a, seconds = "45") => expect(routing().recordAnthropicAccountRefusal(config, id, 403, seconds, now)).toBe(true);
    return { now, a, b, config, pool, route, evidence, cool };
  }
  test("reads live cooldowns for Generic OAuth pools only when all usable accounts are cooled", async () => {
    const now = Date.now();
    const [a, b] = await accounts("xai", now);
    const xai = { adapter: "openai-chat", baseUrl: "https://api.x.ai/v1", authMode: "oauth" } as const;
    const config = { port: 0, defaultProvider: "xai", providers: { xai } };
    rotateGenericOAuthAccountOn429(config, "xai", a, "60", now);
    expect(policyCandidateHealthEvidence(config, { provider: "xai", model: "grok-4" }, now + 1).cooldownUntilMs).toBeUndefined();
    rotateGenericOAuthAccountOn429(config, "xai", b, "90", now);
    expectCooled(policyCandidateHealthEvidence(config, { provider: "xai", model: "grok-4" }, now + 1), now, 90_000);
  });
  test("reads live cooldowns for Anthropic OAuth pools", async () => {
    const { now, b, evidence, cool } = await anthropic();
    cool();
    expect(evidence(sonnet).cooldownUntilMs).toBeUndefined();
    cool(b, "60");
    expectCooled(evidence(sonnet), now, 60_000);
  });
  test("limits Anthropic cooldowns to the candidate route and its permitted fallback", async () => {
    const { now, a, b, pool, route, evidence, cool } = await anthropic(true);
    cool();
    expect(evidence(opus).cooldownUntilMs).toBe(now + 45_000);
    expect(evidence(sonnet).cooldownUntilMs).toBeUndefined();
    pool.enabled = false;
    expect(evidence(opus).cooldownUntilMs).toBeUndefined();
    pool.enabled = true;
    route.fallback = true;
    expect(evidence(opus).cooldownUntilMs).toBeUndefined();
    const rejection = { label: "Opus", scope: "model", percent: 100, rejected: true, resetAt: now + 60_000 } as const;
    anthropicModelQuotaFor("anthropic").observeAnthropicFamilyQuota(b, [rejection], now);
    expect(evidence(opus).softAvoidUntilMs).toBe(now + 60_000);
    expect(evidence(opus).cooldownUntilMs).toBeUndefined();
    expect(evidence(sonnet).softAvoidUntilMs).toBeUndefined();
    expect(routing().getEligibleAnthropicAccounts(now + 45_000, opus)).toEqual([a]);
    expect(evidence(opus, now + 45_000).softAvoidUntilMs).toBeUndefined();
  });
  test("policy routing skips a cooled strict model route and reconsiders it when fallback is allowed", async () => {
    const { config, route, cool } = await anthropic(true);
    config.providers.other = { adapter: "openai-chat", apiKey: "synthetic", baseUrl: "https://other.example/v1", models: ["alternate"] };
    config.routingProfiles = { choose: {
      candidates: [{ provider: "anthropic", model: opus }, { provider: "other", model: "alternate" }],
      unknownEvidence: { capability: "penalize", health: "penalize", quota: "penalize", cost: "penalize" },
    } };
    const pick = () => routeModel(config, "policy/choose");
    expect(pick().providerName).toBe("anthropic");
    cool();
    const selected = pick();
    expect(selected.providerName).toBe("other");
    expect(selected.routeDecision!.candidates[0]!.exclusions).toContainEqual({ code: "cooldown" });
    route.fallback = true;
    expect(pick().providerName).toBe("anthropic");
  });
  test("ignores expired background CLI accounts and reevaluates Anthropic pauses at expiry", async () => {
    const { now, a, b, evidence, cool } = await anthropic(false, true);
    expect(routing().getEligibleAnthropicAccounts(now, opus)).toEqual([a]);
    cool();
    anthropicRatePolicyFor("anthropic").pauseAnthropicRateAdmission(a, now + 60_000);
    expect(evidence(opus, now + 1).cooldownUntilMs).toBe(now + 45_000);
    const paused = evidence(opus, now + 45_000);
    expect(paused.cooldownUntilMs).toBeUndefined();
    expect(paused.softAvoidUntilMs).toBe(now + 60_000);
    expect(routing().getEligibleAnthropicAccounts(now + 60_000, opus)).toEqual([a]);
    expect(evidence(opus, now + 60_000).softAvoidUntilMs).toBeUndefined();
    await setActiveAccount("anthropic", b);
    expect(routing().getEligibleAnthropicAccounts(now + 60_000, opus)).toContain(b);
  });
  test("reads live cooldowns for API-key pools", () => {
    const now = Date.now();
    const apiKeyPool = ["one", "two"].map((word, i) => ({ id: `k${i + 1}`, key: `sk-key-${word}-12345678` }));
    const deepseek = { adapter: "openai-chat", baseUrl: "https://api.deepseek.com/v1", apiKey: apiKeyPool[0]!.key, apiKeyPool };
    const config = { port: 0, defaultProvider: "deepseek", providers: { deepseek } } as unknown as OcxConfig;
    setKeyCooldown("deepseek", "k1", now + 30_000);
    expect(policyCandidateHealthEvidence(config, { provider: "deepseek", model: "deepseek-chat" }, now + 1).cooldownUntilMs).toBeUndefined();
    setKeyCooldown("deepseek", "k2", now + 50_000);
    expectCooled(policyCandidateHealthEvidence(config, { provider: "deepseek", model: "deepseek-chat" }, now + 1), now, 50_000);
  });
  test("ignores ACP, subscription-CLI, keyless free, and loopback local providers in live cooldown evidence", () => {
    const now = Date.now();
    const config = { port: 0, defaultProvider: "claude-cli", providers: {
      "antigravity-acp": { adapter: "agy-acp", baseUrl: "https://antigravity.google/docs/cli/acp", authMode: "key", keyOptional: true, apiKey: "unused-12345678" },
      "cursor-acp": { adapter: "cursor-acp", baseUrl: "https://cursor.com/cli", authMode: "key", keyOptional: true, apiKey: "unused-12345678" },
      "mistral-vibe-acp": { adapter: "vibe-acp", baseUrl: "https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides", authMode: "key", keyOptional: true, apiKey: "unused-12345678" },
      "claude-cli": { adapter: "claude-cli", baseUrl: "https://api.anthropic.com", authMode: "key", keyOptional: true, apiKey: "unused-12345678" },
      "step-cli": { adapter: "step-cli", baseUrl: "https://api.stepfun.com/step_plan", authMode: "key", keyOptional: true, apiKey: "unused-12345678" },
      "mimo-free": { adapter: "mimo-free", baseUrl: "https://api.xiaomimimo.com/api/free-ai/openai/chat", authMode: "key", keyOptional: true, apiKey: "unused-12345678" },
      ollama: { adapter: "openai-chat", baseUrl: "http://localhost:11434/v1", authMode: "local", apiKey: "ollama-12345678" },
    } } as unknown as OcxConfig;
    for (const provider of Object.keys(config.providers)) {
      setKeyCooldown(provider, "k1", now + 60_000);
      const evidence = policyCandidateHealthEvidence(config, { provider, model: "test-model" }, now + 1);
      expect(evidence.cooldownUntilMs, `${provider} must not be treated as an api-key pool`).toBeUndefined();
      expect(evidence.softAvoidUntilMs, `${provider} must not be soft-avoided as an api-key pool`).toBeUndefined();
    }
  });
});
