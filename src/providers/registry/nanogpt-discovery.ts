import type { ProviderRegistryEntry } from "./types";

export const NANOGPT_REGISTRY_ENTRY: ProviderRegistryEntry = {
  id: "nanogpt",
  label: "NanoGPT",
  baseUrl: "https://nano-gpt.com/api/v1",
  adapter: "openai-chat",
  authKind: "key",
  destinationAliases: [
    { adapter: "openai-chat", baseUrl: "https://api.nano-gpt.com/api/v1" },
    { adapter: "openai-responses", baseUrl: "https://nano-gpt.com/api/v1" },
    { adapter: "openai-responses", baseUrl: "https://api.nano-gpt.com/api/v1" },
  ],
  dashboardUrl: "https://nano-gpt.com/api",
  // Sable's NanoGPT metadata advertises a 1,048,576-token context with a 256,000-token
  // max output cap; reasoning counts inside max_output_tokens. Reserve that output ceiling
  // from the effective input context so Codex compacts before max-effort reasoning consumes
  // the remaining window.
  reserveReasoningOutputHeadroom: true,
  // Detailed discovery includes paused models; preserve the default roster by excluding them.
  // Evidence: https://nano-gpt.com/docs/api-reference/models
  modelDiscovery: {
    path: "models",
    query: { detailed: "true" },
    filter: { noneOf: [{ path: ["available"], equalsAny: [false] }] },
  },
};
