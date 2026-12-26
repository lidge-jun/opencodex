import type { OcxProviderConfig } from "../types";
import { effectiveAzureOutputBudget } from "./azure";
import { openAiMessagesOutputBudget } from "./openai-responses/messages-output-floor";

/**
 * The output limit that this destination is sent, shared by the spend reservation before dispatch. `translatedInbound`
 * is true for a Claude Messages or Chat Completions request translated to Responses.
 */
export function effectiveOutputBudget(provider: OcxProviderConfig, budget: unknown, translatedInbound: boolean): unknown {
  return effectiveAzureOutputBudget(provider, translatedInbound ? openAiMessagesOutputBudget(provider, budget) : budget);
}
