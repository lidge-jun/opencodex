import { CODEX_APP_SERVER_IDENTITY_URL } from "../../adapters/codex-app-server/adapter";
import type { ProviderRegistryEntry } from "./types";

/** Seeded catalog metadata for the standalone `Codex (App Server)` stdio provider. */
export const CODEX_APP_SERVER_DEFAULT_MODEL = "gpt-5.4";

export const CODEX_APP_SERVER_SEED_MODELS = [
  CODEX_APP_SERVER_DEFAULT_MODEL,
  "gpt-5.5",
  "gpt-5.4-mini",
  "gpt-5.3-codex",
  "gpt-5.2-codex",
] as const;

export const CODEX_APP_SERVER_MODEL_CONTEXT_WINDOWS: Readonly<Record<string, number>> = {
  "gpt-5.4": 400_000,
  "gpt-5.5": 1_050_000,
  "gpt-5.4-mini": 400_000,
  "gpt-5.3-codex": 400_000,
  "gpt-5.2-codex": 272_000,
};

export const CODEX_APP_SERVER_REGISTRY_ENTRY: ProviderRegistryEntry = {
  id: "codex-app-server",
  label: "Codex (App Server)",
  adapter: "codex-app-server",
  // Identity URL only: the transport is JSON-RPC over stdio (`codex app-server`).
  baseUrl: CODEX_APP_SERVER_IDENTITY_URL,
  authKind: "key",
  keyOptional: true,
  dashboardUrl: CODEX_APP_SERVER_IDENTITY_URL,
  defaultModel: CODEX_APP_SERVER_DEFAULT_MODEL,
  models: [...CODEX_APP_SERVER_SEED_MODELS],
  liveModels: false,
  preserveCustomDestination: true,
  modelContextWindows: { ...CODEX_APP_SERVER_MODEL_CONTEXT_WINDOWS },
  // The adapter sends inline images natively. Audio depends on the model, so it is accepted but not advertised.
  inputModalities: ["text", "image"],
  reasoningEfforts: ["low", "medium", "high", "xhigh"],
  note: "Drives the official `codex app-server` JSON-RPC stdio transport as a standalone provider completely separate from `openai` (Codex OAuth). Uses isolated named `CODEX_HOME` profiles under `<configDir>/codex-app-server-profiles/<name>` and never reads or mutates `~/.codex` or the `openai` OAuth pool. Enforces the D8 SIWC no-account-rotation guard (manual single-profile selection only, no automatic rotation or pool failover) and supports 0-turn `account/read` + `account/rateLimits/read` quota inspection.",
};
