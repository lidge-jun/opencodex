import {
  GROK_LEGACY_OAUTH_DISPLAY_NAME,
  GROK_LEGACY_OAUTH_ISSUER,
  GROK_LEGACY_OAUTH_PROVIDER_ID,
} from "../grok-legacy-oauth";
import { XAI_GROK_CLI_BASE_URL } from "../xai-transport";
import { XAI_MODELS } from "./model-seeds";
import type { ProviderRegistryEntry } from "./types";

/** Seeded catalog metadata for the standalone `xAI Grok (Legacy OAuth)` provider (`grok-legacy-oauth`). */
export const GROK_LEGACY_OAUTH_DEFAULT_MODEL = "grok-4.7";

export const GROK_LEGACY_OAUTH_REGISTRY_ENTRY: ProviderRegistryEntry = {
  id: GROK_LEGACY_OAUTH_PROVIDER_ID,
  label: GROK_LEGACY_OAUTH_DISPLAY_NAME,
  adapter: "openai-chat",
  baseUrl: XAI_GROK_CLI_BASE_URL,
  authKind: "oauth",
  dashboardPreset: true,
  dashboardUrl: GROK_LEGACY_OAUTH_ISSUER,
  defaultModel: GROK_LEGACY_OAUTH_DEFAULT_MODEL,
  models: [...XAI_MODELS],
  liveModels: true,
  parallelToolCalls: true,
  supportsOpenAiWebSearchToolFields: false,
  supportsResponsesCustomTools: false,
  inputModalities: ["text", "image"],
  note: "Standalone legacy xAI Grok OAuth provider (`https://auth.x.ai` RFC 8628 Device Flow + `cli-chat-proxy.grok.com/v1/billing?format=credits` 0-turn quota probe with Legacy Privacy Mode detection). Owns its own isolated `grok-legacy-oauth` credential slot and never shares credentials with `grok-acp`, `cursor`, or `xai`.",
};
