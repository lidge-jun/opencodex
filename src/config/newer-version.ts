import { OPENAI_PROVIDER_TIER_VERSION } from "../types/wire";
import type { OcxConfig } from "../types";
import { getConfigPath } from "./paths";

/**
 * Version fields that change what the rest of `config.json` means, with the highest value this build
 * understands. A higher number means a later build wrote the file, so this build may neither load it
 * nor write it. The `config` row of `src/state/formats.ts` carries the same number.
 */
export const CONFIG_VERSION_LIMITS: Readonly<Record<string, number>> = Object.freeze({
  openaiProviderTierVersion: OPENAI_PROVIDER_TIER_VERSION,
});

export interface NewerConfigVersion { field: string; found: number; supported: number }

/** The first version field a later build raised, or null. Any other bad value is ordinary invalid config. */
export function newerConfigVersion(raw: unknown): NewerConfigVersion | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  for (const [field, supported] of Object.entries(CONFIG_VERSION_LIMITS)) {
    const found = Object.hasOwn(raw, field) ? (raw as Record<string, unknown>)[field] : undefined;
    if (typeof found === "number" && found > supported) return { field, found, supported };
  }
  return null;
}

export function newerConfigVersionReason({ field, found, supported }: NewerConfigVersion): string {
  return `written by newer version: ${field} is ${found}, and this OpenCodex supports up to ${supported}`;
}

/** The refusal in words. `file` is the path, or only the name for a reader who may not learn where the config is. */
export function newerConfigVersionMessage(newer: NewerConfigVersion, file: string): string {
  return `${file} was ${newerConfigVersionReason(newer)}. The file was not changed. Update OpenCodex to use it.`;
}

/** Refusal to load or write a file from a later build. The file is left exactly as it is. */
export class ConfigNewerVersionError extends Error {
  readonly code = "CONFIG_NEWER_VERSION";
  constructor(readonly newer: NewerConfigVersion, readonly configPath: string) {
    super(newerConfigVersionMessage(newer, configPath));
    this.name = "ConfigNewerVersionError";
  }
}

export function assertConfigNotNewer(raw: unknown, configPath = getConfigPath()): void {
  const newer = newerConfigVersion(raw);
  if (newer) throw new ConfigNewerVersionError(newer, configPath);
}

const running = new Map<string, OcxConfig>();
const newerViews = new WeakMap<OcxConfig, ConfigNewerVersionError>();
let readOnlyViews = 0;

/**
 * A server that already runs keeps its own config when a later build replaces the file under it.
 * Its requests must finish, and only its writes are refused.
 */
export function keepRunningConfig(config: OcxConfig, configPath = getConfigPath()): void {
  running.set(configPath, config);
}

/**
 * A new server starts for this file and has to read it itself. Returns what puts the entry back when
 * that start fails, because another server of this process may still run on it.
 */
export function forgetRunningConfig(configPath: string): () => void {
  const previous = running.get(configPath);
  running.delete(configPath);
  return () => {
    if (previous) running.set(configPath, previous);
    else running.delete(configPath);
  };
}

export function runningConfig(configPath: string): OcxConfig | undefined {
  return running.get(configPath);
}

/** Mark a config that stands in for a file this build may not write. It never becomes savable. */
export function asNewerConfigView(config: OcxConfig, refusal: ConfigNewerVersionError): OcxConfig {
  newerViews.set(config, refusal);
  return config;
}

export function assertConfigSavable(config: OcxConfig): void {
  const refusal = newerViews.get(config);
  if (refusal) throw refusal;
}

/**
 * Let this process read a newer file as far as its own schema understands it. Only for commands that
 * take OpenCodex down or update it: going back to an older build must not leave the newer one's proxy
 * unstoppable. Writes are refused all the same. Returns a function that ends the permission.
 */
export function allowReadOnlyViewOfNewerConfig(): () => void {
  let active = true;
  readOnlyViews += 1;
  return () => {
    if (active) readOnlyViews -= 1;
    active = false;
  };
}

export function readOnlyViewOfNewerConfigAllowed(): boolean {
  return readOnlyViews > 0;
}
