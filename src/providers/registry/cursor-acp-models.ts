import type { ProviderRegistryEntry } from "./types";

/** Seeded catalog metadata for the official Cursor CLI ACP provider (`cursor-agent --disable-auto-update acp`). */
export const CURSOR_ACP_DEFAULT_MODEL = "auto";

export const CURSOR_ACP_SEED_MODELS = [
  CURSOR_ACP_DEFAULT_MODEL,
  "composer-1",
  "claude-4.5-sonnet",
  "claude-4.5-opus",
  "claude-4-sonnet",
  "gpt-5",
  "gpt-5.2-codex",
  "gemini-2.5-pro",
] as const;

export const CURSOR_ACP_MODEL_CONTEXT_WINDOWS: Readonly<Record<string, number>> = {
  auto: 200_000,
  "composer-1": 200_000,
  "claude-4.5-sonnet": 200_000,
  "claude-4.5-opus": 200_000,
  "claude-4-sonnet": 200_000,
  "gpt-5": 272_000,
  "gpt-5.2-codex": 272_000,
  "gemini-2.5-pro": 1_000_000,
};

export const CURSOR_ACP_REGISTRY_ENTRY: ProviderRegistryEntry = {
  id: "cursor-acp",
  label: "Cursor CLI (ACP)",
  adapter: "cursor-acp",
  // Identity URL only: the transport is stdio over `cursor-agent --disable-auto-update acp`.
  baseUrl: "https://cursor.com/cli",
  authKind: "key",
  keyOptional: true,
  dashboardUrl: "https://cursor.com/cli",
  defaultModel: CURSOR_ACP_DEFAULT_MODEL,
  models: [...CURSOR_ACP_SEED_MODELS],
  liveModels: true,
  preserveCustomDestination: true,
  modelContextWindows: { ...CURSOR_ACP_MODEL_CONTEXT_WINDOWS },
  inputModalities: ["text", "image"],
  note: "Drives the official Cursor CLI (`cursor-agent --disable-auto-update acp`) over the Agent Client Protocol with persistent live-session reuse and prefix-guarded `session/resume` for prompt-cache stability. Uses your local `cursor-agent login` sign-in or an optional `CURSOR_API_KEY`; refuses the unified Grok Build binary if it shadows `cursor-agent`. Client tools are relayed through a capture-only MCP bridge with 37-character `call_<32hex>` IDs. The existing Connect/protobuf `cursor` provider remains untouched.",
};
