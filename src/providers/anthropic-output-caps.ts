import type { OcxProviderConfig } from "../types";
import { mapFill } from "./resolved-model-policy-merge";
import {
  ANTHROPIC_DEFAULT_MAX_OUTPUT_TOKENS,
  ANTHROPIC_MODEL_MAX_OUTPUT_TOKENS,
  ANTHROPIC_MODELS,
} from "./registry/model-seeds";

/** Every seeded Claude id with its documented synchronous output maximum. */
const CLAUDE_MODEL_OUTPUT_CAPS: Readonly<Record<string, number>> = Object.fromEntries(
  ANTHROPIC_MODELS.map(id => [id, ANTHROPIC_MODEL_MAX_OUTPUT_TOKENS[id] ?? ANTHROPIC_DEFAULT_MAX_OUTPUT_TOKENS]),
);

function isDirectAnthropicDestination(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname === "api.anthropic.com";
  } catch {
    return false;
  }
}

/** Output caps for an Anthropic-adapter row, keyed by the Claude model id rather than the row name. */
export function withAnthropicModelOutputCaps(provider: OcxProviderConfig): OcxProviderConfig {
  if (provider.adapter !== "anthropic" || provider.defaultMaxOutputTokens !== undefined) return provider;
  const [modelMaxOutputTokens] = mapFill(CLAUDE_MODEL_OUTPUT_CAPS, provider.modelMaxOutputTokens);
  return {
    ...provider,
    ...(modelMaxOutputTokens ? { modelMaxOutputTokens } : {}),
    ...(isDirectAnthropicDestination(provider.baseUrl) ? { defaultMaxOutputTokens: ANTHROPIC_DEFAULT_MAX_OUTPUT_TOKENS } : {}),
  };
}
