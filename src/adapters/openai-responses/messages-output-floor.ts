import type { OcxProviderConfig } from "../../types";
import { isOfficialOpenAiResponsesDestination } from "../../providers/openai-tiers-destination";

/** The documented minimum of max_output_tokens on the OpenAI Responses API. */
export const OPENAI_MIN_OUTPUT_TOKENS = 16;

/** Raise a Claude Messages max_tokens that is valid there but too small for the OpenAI API. */
export function openAiMessagesOutputBudget(provider: OcxProviderConfig, budget: unknown): unknown {
  return provider.adapter === "openai-responses" && isOfficialOpenAiResponsesDestination(provider)
    && typeof budget === "number" && Number.isInteger(budget) && budget > 0 && budget < OPENAI_MIN_OUTPUT_TOKENS
    ? OPENAI_MIN_OUTPUT_TOKENS : budget;
}
