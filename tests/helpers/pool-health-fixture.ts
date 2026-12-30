import { anthropicRoutingFor } from "../../src/oauth/anthropic-routing";
import { getAccountSet, saveCredential, setActiveAccount } from "../../src/oauth/store";
import { policyCandidateHealthEvidence } from "../../src/routing/health";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";

export const OPUS_MODEL = "claude-opus-4-6";
export const SONNET_MODEL = "claude-sonnet-4-6";

export async function seedPoolPair(provider: "xai" | "anthropic", now = Date.now(), expiredCli = false) {
  for (const id of ["a", "b"]) {
    const token = { accountId: `acct-${id}`, access: `tok-${id}`, refresh: `ref-${id}`, expires: now + 3_600_000 };
    await saveCredential(provider, expiredCli && id === "b" ? { ...token, expires: now - 1, source: "local-cli" } : token);
  }
  const [first, second] = getAccountSet(provider)!.accounts;
  if (!first || !second) throw new Error(`Expected two ${provider} accounts`);
  await setActiveAccount(provider, first.id);
  return { a: first.id, b: second.id };
}

export async function seedAnthropicPool(now: number, { expiredCli = false } = {}) {
  const routing = anthropicRoutingFor("anthropic");
  const { a, b } = await seedPoolPair("anthropic", now, expiredCli);
  const rule = { name: "opus", match: "claude-opus-*", accounts: [a], fallback: false };
  const pool = { enabled: true, routes: [rule] };
  const config: OcxConfig = {
    port: 10100, defaultProvider: "anthropic", anthropicAccountPool: pool,
    providers: { anthropic: { adapter: "anthropic", authMode: "oauth", baseUrl: "https://api.anthropic.com", models: [OPUS_MODEL, SONNET_MODEL] } },
  };
  const evidence = (model: string, at = now + 1) => policyCandidateHealthEvidence(config, { provider: "anthropic", model }, at);
  const cool = (id: string, seconds: string) => routing.recordAnthropicAccountRefusal(config, id, 403, seconds, now);
  return { a, b, rule, pool, config, evidence, cool };
}

export function excludedPoolProvidersConfig(): OcxConfig {
  return {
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
}

export function deepseekKeyPool(): OcxProviderConfig {
  return {
    adapter: "openai-chat",
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "sk-key-one-12345678",
    apiKeyPool: [
      { id: "k1", key: "sk-key-one-12345678", label: "Primary" },
      { id: "k2", key: "sk-key-two-87654321", label: "Backup" },
    ],
  };
}
