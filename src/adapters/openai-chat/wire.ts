import { modelIdWithoutBracketSuffix } from "../../lib/model-suffix";
import {
  applyCommandCodeProviderSessionHeader,
  type CommandCodeProviderSessionInput,
} from "../../providers/command-code-session";
import { agentRouterDefaultHeaders } from "../agentrouter";
import { openaiChatCompletionsUrl } from "../openai-chat-url";
import type { OcxProviderConfig } from "../../types";
import { resolveProviderHeaders } from "../../providers/provider-header-resolve";

// Providers may opt into stripping one trailing "[...]" group from the wire model id.
// Z.AI needs this because its OpenAI path rejects glm-5.2[1m] with 400 code 1211;
// unflagged OpenAI-compatible providers and the Anthropic adapter keep ids verbatim.
export function stripBracketedModelSuffix(modelId: string): string {
  return modelIdWithoutBracketSuffix(modelId, modelId.trimEnd().length);
}

export function openAIChatTransport(
  provider: OcxProviderConfig,
  commandCodeSession?: CommandCodeProviderSessionInput | false,
): {
  url: string;
  headers: Record<string, string>;
  hasCredential: boolean;
} {
  const hasCredential = typeof provider.apiKey === "string" && provider.apiKey.trim().length > 0;
  if ((provider.authMode === "key" || provider.authMode === "oauth") && !provider.keyOptional && !hasCredential) {
    throw new Error(`${provider.adapter} requires a non-empty credential (authMode: ${provider.authMode})`);
  }
  const providerHeaders = resolveProviderHeaders(provider.headers);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...agentRouterDefaultHeaders(provider.baseUrl, providerHeaders),
  };
  if (hasCredential) headers.Authorization = `Bearer ${provider.apiKey}`;
  for (const name of Object.keys(providerHeaders)) {
    for (const existing of Object.keys(headers)) {
      if (existing.toLowerCase() === name.toLowerCase() && existing !== name) delete headers[existing];
    }
  }
  Object.assign(headers, providerHeaders);
  // A configured relative path wins, mirroring how the Responses adapter honours
  // `responsesPath`. An upstream can serve both wires under different prefixes, and a
  // per-model wire override only swaps the adapter, so without this the opted-in Chat
  // request would be sent to the Responses base with `/chat/completions` appended.
  const url = provider.chatCompletionsPath === undefined
    ? openaiChatCompletionsUrl(provider.baseUrl)
    : `${provider.baseUrl.replace(/\/$/, "")}${provider.chatCompletionsPath}`;
  if (commandCodeSession !== false) {
    applyCommandCodeProviderSessionHeader(headers, url, commandCodeSession);
  }
  return { url, headers, hasCredential };
}

export function isNativeOpenAIChatTarget(provider: OcxProviderConfig): boolean {
  try {
    return new URL(provider.baseUrl).hostname === "api.openai.com";
  } catch {
    return false;
  }
}

/** Native Mistral thinking uses content chunks, independently of the hosted model family. */
export function isMistralChatTarget(provider: OcxProviderConfig): boolean {
  try {
    return new URL(provider.baseUrl).hostname === "api.mistral.ai";
  } catch {
    return false;
  }
}
