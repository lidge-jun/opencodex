import {
  GROK_ACP_DISPLAY_NAME,
  GROK_ACP_IDENTITY_URL,
  GROK_ACP_PROVIDER_ID,
} from "../../adapters/grok-acp/metadata";
import type { ProviderRegistryEntry } from "./types";

/** Seeded catalog metadata for the first-class `Grok Build (ACP)` provider (`grok-acp`). */
export const GROK_ACP_DEFAULT_MODEL = "auto";

export const GROK_ACP_SEED_MODELS = [
  GROK_ACP_DEFAULT_MODEL,
  "grok-4.7",
  "grok-4.6",
  "grok-4.5",
  "grok-build-0.1",
] as const;

export const GROK_ACP_MODEL_CONTEXT_WINDOWS: Readonly<Record<string, number>> = {
  auto: 256_000,
  "grok-4.7": 256_000,
  "grok-4.6": 256_000,
  "grok-4.5": 256_000,
  "grok-build-0.1": 256_000,
};

export const GROK_ACP_REGISTRY_ENTRY: ProviderRegistryEntry = {
  id: GROK_ACP_PROVIDER_ID,
  label: GROK_ACP_DISPLAY_NAME,
  adapter: "grok-acp",
  // Identity URL only: the transport is ACP v1 over stdio (`grok --permission-mode default agent --no-leader stdio`).
  baseUrl: GROK_ACP_IDENTITY_URL,
  authKind: "key",
  keyOptional: true,
  dashboardUrl: GROK_ACP_IDENTITY_URL,
  defaultModel: GROK_ACP_DEFAULT_MODEL,
  models: [...GROK_ACP_SEED_MODELS],
  liveModels: false,
  preserveCustomDestination: true,
  modelContextWindows: { ...GROK_ACP_MODEL_CONTEXT_WINDOWS },
  inputModalities: ["text", "image"],
  note: "Drives the official Grok Build CLI (`grok`) over ACP v1 stdio with isolated multi-profile `GROK_HOME` directories, parked/live session reuse, capture-only client tool hooks, and 0-turn `grok usage --json` quota inspection. Completely separate from `cursor` (Cursor OAuth), `grok-legacy-oauth` (Legacy xAI OAuth), and `xai` (xAI API Key) with zero shared credentials.",
};
