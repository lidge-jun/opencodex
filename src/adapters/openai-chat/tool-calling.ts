import type { OcxProviderConfig } from "../../types";
import { declaredModelCapabilities } from "../../providers/declared-model-capabilities";

/**
 * A Chat model served without a tool-call parser (#9556). vLLM-style servers refuse any request that
 * offers tools ("\"auto\" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be
 * set") even when the question needs none, so a client that always advertises optional tools cannot
 * chat with that model at all. An operator records the gap with
 * `modelCapabilities.<id>.toolCalling: false` on the provider. Both Chat builders then send no tool
 * definitions, tool choice or parallel-call flag for that model. A request whose tool choice obliges
 * a tool call is refused before it is sent, because a text answer cannot satisfy it. Other models on
 * the same provider keep native tools.
 */
export function chatToolCallingDisabled(provider: OcxProviderConfig, modelId: string): boolean {
  return declaredModelCapabilities(provider.modelCapabilities, modelId)?.toolCalling === false;
}

/** The client-facing refusal for a mandatory tool choice on a chat-only model. */
export function chatOnlyToolChoiceRefusal(modelId: string): string {
  return `Model ${JSON.stringify(modelId)} is configured as chat-only (modelCapabilities toolCalling: false), so it cannot satisfy a tool_choice that requires a tool call. Use tool_choice "auto" or "none", or choose a model with native tool calling.`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A raw Chat Completions tool_choice that obliges a tool call: required, a named tool, or required allowed_tools. */
export function rawChatToolChoiceRequiresTool(choice: unknown): boolean {
  if (choice === "required") return true;
  if (!isRecord(choice)) return false;
  if (choice.type === "function" || choice.type === "custom") return true;
  return choice.type === "allowed_tools" && isRecord(choice.allowed_tools) && choice.allowed_tools.mode === "required";
}
