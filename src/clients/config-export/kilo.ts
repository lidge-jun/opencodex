import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, win32 } from "node:path";
import type { ExportContext, OpencodeLaunchEnv } from "./contracts";
import {
  KILO_API_KEY_ENV_REF,
  KILO_CONFIG_SCHEMA,
  OPENCODE_PROVIDER_BLOCK_DEFAULT_CONFIG,
  OPENCODE_PROVIDER_ID,
} from "./constants";
import {
  opencodeModelLimit,
  exportModelLabel,
  exportModelRecord,
  opencodeModelCapabilities,
  proxyAdmissionHeaders,
} from "./model-metadata";
import { legacyReasoningMetadata, type LegacyEffortVariant } from "./reasoning-metadata";
import { providerExport } from "./provider-exports";

export const KILO_CONFIG_CANDIDATES = [
  "kilo.jsonc",
  "kilo.json",
  "opencode.jsonc",
  "opencode.json",
  "config.json",
] as const;

export interface KiloModelEntry {
  name: string;
  limit?: { context: number; input?: number; output: number };
  attachment?: boolean;
  modalities?: { input: string[]; output: string[] };
  tool_call?: boolean;
  reasoning?: boolean;
  interleaved?: { field: "reasoning_content" };
  options?: { reasoningEffort: string };
  variants?: Record<string, LegacyEffortVariant>;
}

export interface KiloProviderBlock {
  npm: string;
  name: string;
  options: {
    baseURL: string;
    apiKey?: string;
    headers?: Record<string, string>;
  };
  models: Record<string, KiloModelEntry>;
}

export interface KiloGeneratedConfig {
  $schema: string;
  provider: Record<string, KiloProviderBlock>;
}

function windowsPath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
}

export function kiloHomeDir(env: OpencodeLaunchEnv = process.env, home: string = homedir()): string {
  const override = env.XDG_CONFIG_HOME || undefined;
  const pathJoin = windowsPath(override ?? home) ? win32.join : join;
  const xdg = override ?? pathJoin(home, ".config");
  return pathJoin(xdg, "kilo");
}

export function kiloCandidatePath(dir: string, name: string): string {
  return (windowsPath(dir) ? win32.join : join)(dir, name);
}

export function kiloConfigPath(env: OpencodeLaunchEnv = process.env, home: string = homedir()): string {
  const dir = kiloHomeDir(env, home);
  for (const name of KILO_CONFIG_CANDIDATES) {
    const path = kiloCandidatePath(dir, name);
    if (existsSync(path)) return path;
  }
  return kiloCandidatePath(dir, "kilo.jsonc");
}

function kiloProviderBlock(ctx: ExportContext): KiloProviderBlock {
  const config = ctx.config ?? OPENCODE_PROVIDER_BLOCK_DEFAULT_CONFIG;
  const models = exportModelRecord<KiloModelEntry>(ctx.models, (model, context) => {
    const entry: KiloModelEntry = { name: exportModelLabel(model), ...legacyReasoningMetadata(model) };
    const limit = opencodeModelLimit(model, context);
    if (limit) entry.limit = limit;
    if (typeof model.supportsTools === "boolean") entry.tool_call = model.supportsTools;
    const capabilities = opencodeModelCapabilities(model.inputModalities);
    if (capabilities) Object.assign(entry, capabilities);
    return entry;
  });
  const headers = proxyAdmissionHeaders(config, KILO_API_KEY_ENV_REF);
  return {
    npm: "@ai-sdk/openai-compatible",
    name: "OpenCodex",
    options: headers ? { baseURL: ctx.baseUrl, headers } : { baseURL: ctx.baseUrl, apiKey: KILO_API_KEY_ENV_REF },
    models,
  };
}

export function buildKiloClientConfig(ctx: ExportContext): KiloGeneratedConfig {
  return {
    $schema: KILO_CONFIG_SCHEMA,
    provider: { [OPENCODE_PROVIDER_ID]: kiloProviderBlock(ctx) },
  };
}

export const { summarize: summarizeKilo, buildContribution: buildKiloContribution } =
  providerExport("kilo", buildKiloClientConfig);
