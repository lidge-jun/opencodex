import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { anthropicRoutingFor } from "../../src/oauth/anthropic-routing";
import {
  clearGenericFailoverHealth,
  rotateGenericOAuthAccountOn429,
} from "../../src/oauth/generic-account-failover";
import { getAccountSet, saveCredential, setActiveAccount } from "../../src/oauth/store";
import { clearKeyCooldowns, setKeyCooldown } from "../../src/providers/api-key-cooldowns";
import {
  clearHealthHistoryCacheForTests,
  healthScore,
  policyCandidateHealthEvidence,
} from "../../src/routing/health";
import { closeRequestHistoryIndex } from "../../src/routing/history/indexer";
import type { OcxConfig } from "../../src/types";
import { BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS, removeTreeAfterBackgroundWork } from "../helpers/remove-tree";

describe("routing/health multi-provider live cooldown awareness", () => {
  let prevHome: string | undefined;
  let testDir: string;

  beforeEach(() => {
    prevHome = process.env.OPENCODEX_HOME;
    testDir = mkdtempSync(join(tmpdir(), "ocx-health-multi-"));
    process.env.OPENCODEX_HOME = testDir;
    clearHealthHistoryCacheForTests();
    clearGenericFailoverHealth();
    clearKeyCooldowns();
    anthropicRoutingFor("anthropic").clearAnthropicAccountPoolState();
  });

  afterEach(async () => {
    clearHealthHistoryCacheForTests();
    clearGenericFailoverHealth();
    clearKeyCooldowns();
    anthropicRoutingFor("anthropic").clearAnthropicAccountPoolState();
    if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = prevHome;
    // The health lookup opens the index in the test home. Windows removes no file that is open.
    closeRequestHistoryIndex();
    await removeTreeAfterBackgroundWork(testDir);
  }, BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS);

  test("reads live cooldowns for Generic OAuth pools only when all usable accounts are cooled", async () => {
    const now = Date.now();
    await saveCredential("xai", { access: "tok-a", refresh: "ref-a", expires: now + 3_600_000, accountId: "acct-a" } as never, { addAccount: true });
    await saveCredential("xai", { access: "tok-b", refresh: "ref-b", expires: now + 3_600_000, accountId: "acct-b" } as never, { addAccount: true });
    const [a, b] = getAccountSet("xai")!.accounts.map(row => row.id) as [string, string];
    await setActiveAccount("xai", a);

    const config = {
      port: 0,
      defaultProvider: "xai",
      providers: {
        xai: { adapter: "openai-chat", baseUrl: "https://api.x.ai/v1", authMode: "oauth" },
      },
    } as unknown as OcxConfig;

    // Cool only account `a` -> account `b` is still healthy, so policy candidate is NOT cooled.
    rotateGenericOAuthAccountOn429(config, "xai", a, "60", now);
    const partial = policyCandidateHealthEvidence(config, { provider: "xai", model: "grok-4" }, now + 1);
    expect(partial.cooldownUntilMs).toBeUndefined();

    // Cool account `b` too -> every usable account is cooled, so policy candidate scores 0.
    rotateGenericOAuthAccountOn429(config, "xai", b, "90", now);
    const allCooled = policyCandidateHealthEvidence(config, { provider: "xai", model: "grok-4" }, now + 1);
    expect(allCooled.cooldownUntilMs).toBe(now + 90_000);
    expect(healthScore(allCooled, now + 1)).toBe(0);
  });

  test("reads live cooldowns for Anthropic OAuth pools", async () => {
    const now = Date.now();
    await saveCredential("anthropic", { access: "tok-a", refresh: "ref-a", expires: now + 3_600_000, accountId: "acct-a" } as never, { addAccount: true });
    await saveCredential("anthropic", { access: "tok-b", refresh: "ref-b", expires: now + 3_600_000, accountId: "acct-b" } as never, { addAccount: true });
    const [a, b] = getAccountSet("anthropic")!.accounts.map(row => row.id) as [string, string];
    await setActiveAccount("anthropic", a);

    const config = {
      port: 0,
      defaultProvider: "anthropic",
      anthropicAccountPool: { enabled: true },
      providers: {
        anthropic: { adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "oauth" },
      },
    } as unknown as OcxConfig;

    expect(anthropicRoutingFor("anthropic").recordAnthropicAccountRefusal(config, a, 403, "45", now)).toBe(true);
    expect(policyCandidateHealthEvidence(config, { provider: "anthropic", model: "claude-sonnet-4-6" }, now + 1).cooldownUntilMs).toBeUndefined();

    expect(anthropicRoutingFor("anthropic").recordAnthropicAccountRefusal(config, b, 403, "60", now)).toBe(true);
    const evidence = policyCandidateHealthEvidence(config, { provider: "anthropic", model: "claude-sonnet-4-6" }, now + 1);
    expect(evidence.cooldownUntilMs).toBe(now + 60_000);
    expect(healthScore(evidence, now + 1)).toBe(0);
  });

  test("reads live cooldowns for API-key pools", () => {
    const now = Date.now();
    const config = {
      port: 0,
      defaultProvider: "deepseek",
      providers: {
        deepseek: {
          adapter: "openai-chat",
          baseUrl: "https://api.deepseek.com/v1",
          apiKey: "sk-key-one-12345678",
          apiKeyPool: [
            { id: "k1", key: "sk-key-one-12345678" },
            { id: "k2", key: "sk-key-two-87654321" },
          ],
        },
      },
    } as unknown as OcxConfig;

    setKeyCooldown("deepseek", "k1", now + 30_000);
    expect(policyCandidateHealthEvidence(config, { provider: "deepseek", model: "deepseek-chat" }, now + 1).cooldownUntilMs).toBeUndefined();

    setKeyCooldown("deepseek", "k2", now + 50_000);
    const evidence = policyCandidateHealthEvidence(config, { provider: "deepseek", model: "deepseek-chat" }, now + 1);
    expect(evidence.cooldownUntilMs).toBe(now + 50_000);
    expect(healthScore(evidence, now + 1)).toBe(0);
  });

  test("ignores ACP, subscription-CLI, keyless free, and loopback local providers in live cooldown evidence", () => {
    const now = Date.now();
    const config = {
      port: 0,
      defaultProvider: "claude-cli",
      providers: {
        "antigravity-acp": { adapter: "agy-acp", baseUrl: "https://antigravity.google/docs/cli/acp", authMode: "key", keyOptional: true, apiKey: "unused-12345678" },
        "cursor-acp": { adapter: "cursor-acp", baseUrl: "https://cursor.com/cli", authMode: "key", keyOptional: true, apiKey: "unused-12345678" },
        "mistral-vibe-acp": { adapter: "vibe-acp", baseUrl: "https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides", authMode: "key", keyOptional: true, apiKey: "unused-12345678" },
        "claude-cli": { adapter: "claude-cli", baseUrl: "https://api.anthropic.com", authMode: "key", keyOptional: true, apiKey: "unused-12345678" },
        "step-cli": { adapter: "step-cli", baseUrl: "https://api.stepfun.com/step_plan", authMode: "key", keyOptional: true, apiKey: "unused-12345678" },
        "mimo-free": { adapter: "mimo-free", baseUrl: "https://api.xiaomimimo.com/api/free-ai/openai/chat", authMode: "key", keyOptional: true, apiKey: "unused-12345678" },
        ollama: { adapter: "openai-chat", baseUrl: "http://localhost:11434/v1", authMode: "local", apiKey: "ollama-12345678" },
      },
    } as unknown as OcxConfig;

    for (const provider of Object.keys(config.providers)) {
      setKeyCooldown(provider, "k1", now + 60_000);
      const evidence = policyCandidateHealthEvidence(config, { provider, model: "test-model" }, now + 1);
      expect(evidence.cooldownUntilMs, `${provider} must not be treated as an api-key pool`).toBeUndefined();
      expect(evidence.softAvoidUntilMs, `${provider} must not be soft-avoided as an api-key pool`).toBeUndefined();
    }
  });
});
