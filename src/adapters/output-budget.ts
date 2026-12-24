import type { OcxProviderConfig } from "../types";
import { effectiveAzureOutputBudget } from "./azure";
import { openAiMessagesOutputBudget } from "./openai-responses/messages-output-floor";

/** The output limit that this destination is sent, shared by the spend reservation before dispatch. */
export function effectiveOutputBudget(provider: OcxProviderConfig, budget: unknown, messagesInbound: boolean): unknown {
  return effectiveAzureOutputBudget(provider, messagesInbound ? openAiMessagesOutputBudget(provider, budget) : budget);
}
