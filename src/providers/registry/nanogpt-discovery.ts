import type { ProviderRegistryEntry } from "./types";

export const NANOGPT_REGISTRY_ENTRY: ProviderRegistryEntry = {
  id: "nanogpt",
  label: "NanoGPT",
  baseUrl: "https://nano-gpt.com/api/v1",
  adapter: "openai-chat",
  authKind: "key",
  dashboardUrl: "https://nano-gpt.com/api",
  // Detailed discovery includes paused models; preserve the default roster by excluding them.
  // Evidence: https://nano-gpt.com/docs/api-reference/models
  modelDiscovery: {
    path: "models",
    query: { detailed: "true" },
    filter: { noneOf: [{ path: ["available"], equalsAny: [false] }] },
  },
};
