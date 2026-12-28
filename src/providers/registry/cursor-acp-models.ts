import { CURSOR_ACP_MIGRATION_METADATA } from "../../adapters/grok-acp/metadata";
import type { ProviderRegistryEntry } from "./types";

/** Seeded catalog metadata for the legacy Cursor CLI ACP provider (`cursor-agent --disable-auto-update acp`). */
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
  deprecated: `${CURSOR_ACP_MIGRATION_METADATA.notes} Credentials are not shared across providers; sign in directly to ${CURSOR_ACP_MIGRATION_METADATA.targetForUnifiedGrokBinary} or ${CURSOR_ACP_MIGRATION_METADATA.targetForCursorOAuth}.`,
  note: `Deprecated: retained for existing saved configs only. Migrate unified Grok Build ACP rows to \`${CURSOR_ACP_MIGRATION_METADATA.targetForUnifiedGrokBinary}\` (Grok Build ACP) or Cursor OAuth rows to \`${CURSOR_ACP_MIGRATION_METADATA.targetForCursorOAuth}\` (Cursor OAuth); credentials are never reused across providers.`,
};
