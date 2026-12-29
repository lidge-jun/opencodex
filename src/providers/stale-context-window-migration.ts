/** Repair context windows that a saved config inherited from a wrong registry seed. */
import { PROVIDER_REGISTRY } from "./registry";
import type { OcxConfig } from "../types";

export interface StaleContextWindow {
  /** Registry provider id whose saved rows may carry the wrong window. */
  provider: string;
  model: string;
  /** The wrong value this migration is allowed to replace, and nothing else. */
  from: number;
  to: number;
}

export interface StaleContextWindowProjection {
  config: OcxConfig;
  changed: boolean;
  warnings: string[];
}

/** Cognition windows corrected against a live `GetCascadeModelConfigs` response. */
export const STALE_CONTEXT_WINDOWS: readonly StaleContextWindow[] = [
  // swe-2 shipped 262_000 (a stale vendor figure) before the measured 850_000 window.
  { provider: "devin", model: "swe-2", from: 262_000, to: 850_000 },
  { provider: "devin", model: "swe-1-7", from: 256_000, to: 262_000 },
  { provider: "devin", model: "swe-1-7-lightning", from: 256_000, to: 202_752 },
  { provider: "devin", model: "gpt-5-6-sol", from: 1_050_000, to: 1_000_000 },
  { provider: "devin", model: "gpt-5-6-luna", from: 1_050_000, to: 1_000_000 },
  { provider: "devin", model: "gpt-5-6-terra", from: 1_050_000, to: 1_000_000 },
  { provider: "devin", model: "claude-opus-4-8", from: 200_000, to: 1_000_000 },
  { provider: "devin", model: "claude-fable-5-1", from: 200_000, to: 1_000_000 },
  { provider: "devin", model: "claude-sonnet-5", from: 200_000, to: 1_000_000 },
  { provider: "devin", model: "kimi-k2-7", from: 256_000, to: 262_144 },
  { provider: "devin", model: "grok-4-5", from: 256_000, to: 500_000 },
];

function providerStillMatchesRegistry(id: string, adapter: unknown): boolean {
  const entry = PROVIDER_REGISTRY.find(row => row.id === id);
  return entry !== undefined && entry.adapter === adapter;
}

/** Pure projection. The caller decides whether to persist. */
export function projectStaleContextWindows(
  config: OcxConfig,
  entries: readonly StaleContextWindow[] = STALE_CONTEXT_WINDOWS,
): StaleContextWindowProjection {
  const warnings: string[] = [];
  const repaired = new Map<string, string[]>();

  for (const entry of entries) {
    const prov = config.providers?.[entry.provider];
    if (!prov) continue;
    if (!providerStillMatchesRegistry(entry.provider, prov.adapter)) continue;
    const windows = prov.modelContextWindows;
    if (!windows || windows[entry.model] !== entry.from) continue;
    windows[entry.model] = entry.to;
    const list = repaired.get(entry.provider) ?? [];
    list.push(`${entry.model} ${entry.from} -> ${entry.to}`);
    repaired.set(entry.provider, list);
  }

  for (const [provider, list] of repaired) {
    warnings.push(
      `corrected ${list.length} context window(s) on "${provider}" that the saved config `
      + `inherited from a wrong registry seed: ${list.join(", ")}.`,
    );
  }

  return { config, changed: repaired.size > 0, warnings };
}

