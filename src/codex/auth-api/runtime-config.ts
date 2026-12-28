import { loadConfig, saveConfigPreservingClaudeCode } from "../../config";
import { readConfigFileSnapshot } from "../../config/diagnostics";
import { adoptPublishedConfigSnapshot } from "../../config/live-reconcile";
import { ConfigWritePublishedError } from "../../config/persist-unlocked";
import { codexPlanValue } from "../plan";
import type { CodexAccount, OcxConfig } from "../../types";
import { isSelectableCodexPoolAccount, isValidCodexAccountId } from "../account-id";

export function configuredPoolAccount(config: OcxConfig, accountId: string): CodexAccount | null {
  if (!isValidCodexAccountId(accountId)) return null;
  return (config.codexAccounts ?? [])
    .find(account => account.id === accountId && isSelectableCodexPoolAccount(account)) ?? null;
}

export function nonEmptyPlan(value: unknown): string | null {
  return codexPlanValue(value) ?? null;
}

export function isRuntimeConfig(config: OcxConfig): boolean {
  return !!config && typeof config === "object" && !!config.providers;
}

export function getRuntimeConfig(config: OcxConfig): OcxConfig {
  return isRuntimeConfig(config) ? config : loadConfig();
}

export function saveRuntimeConfig(sourceConfig: OcxConfig, nextConfig: OcxConfig): void {
  const adopt = () => {
    if (sourceConfig === nextConfig || !isRuntimeConfig(sourceConfig)) return;
    for (const key of Object.keys(sourceConfig) as Array<keyof OcxConfig>) {
      delete sourceConfig[key];
    }
    Object.assign(sourceConfig, nextConfig);
  };
  try {
    saveConfigPreservingClaudeCode(nextConfig);
  } catch (error) {
    // The file already has the change.
    if (error instanceof ConfigWritePublishedError) adopt();
    throw error;
  }
  adopt();
}

/**
 * Take over what a published write left in the file. Without it the next save measures against the state from before
 * that write, and removes whatever another process added since.
 */
export function adoptPublishedRuntimeConfig(sourceConfig: OcxConfig, nextConfig: OcxConfig): void {
  try {
    const { diagnostics } = readConfigFileSnapshot();
    if (diagnostics.source !== "file") return;
    for (const config of new Set([sourceConfig, nextConfig])) {
      if (isRuntimeConfig(config)) adoptPublishedConfigSnapshot(config, diagnostics.config);
    }
  } catch { /* the live config already has the change */ }
}

export async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await mapper(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}
