import type { ProviderRegistryEntry } from "../../src/providers/registry/types";

/**
 * Owner decision 2026-12-22: a preset may default to a current-generation GPT model (GPT-6.2 Sol,
 * GPT-6.3 Astra, GPT-6.1 Terra included) when the preset lists that id AND the provider is verified
 * to serve it. A preemptive seed nobody has verified must not become a default, so every preset
 * defaulting to one of these ids has to appear here with the evidence that it serves it.
 */
export const VERIFIED_CURRENT_GEN_DEFAULTS: Readonly<Record<string, string>> = {
  // https://www.cometapi.com/access-gpt-6-2-sol-api/ and the contributor's live /v1/responses run (#9980).
  cometapi: "gpt-6.2-sol",
  // https://developers.openai.com/api/docs/models/gpt-6.2-sol.md
  "openai-apikey": "gpt-6.2-sol",
  // https://api.tokenlab.sh/v1/models
  tokenlab: "gpt-6.2-sol",
  // https://api.orcarouter.ai/v1/models?capability=chat
  orcarouter: "openai/gpt-6.2-sol",
  // https://api.orcarouter.ai/v1/models?capability=chat
  "orcarouter-oauth": "openai/gpt-6.2-sol",
  // https://api.aimlapi.com/v1/models
  aimlapi: "openai/gpt-6.2-sol",
  // https://bizrouter.ai/api/web/models/ (Responses API)
  bizrouter: "openai/gpt-6.2-sol",
};

/** Every way a registry violates the current-generation default rule for ids matching `pattern`. */
export function currentGenDefaultViolations(
  entries: readonly Pick<ProviderRegistryEntry, "id" | "defaultModel" | "models">[],
  pattern: RegExp,
  verified: Readonly<Record<string, string>> = VERIFIED_CURRENT_GEN_DEFAULTS,
): string[] {
  const violations: string[] = [];
  for (const entry of entries) {
    const model = entry.defaultModel;
    if (!model || !pattern.test(model)) continue;
    if (!(entry.models ?? []).includes(model)) violations.push(`${entry.id}: default ${model} is not in its model list`);
    if (verified[entry.id] !== model) violations.push(`${entry.id}: default ${model} is not a verified current-generation default`);
  }
  return violations;
}
