import type { OcxConfig } from "../types";

export const LIVE_TOPOLOGY_KEYS = new Set([
  "hostname", "port", "runtimeRole", "hub", "client", "unauthenticatedLoopbackListener", "codexAuthMethod",
]);
const baselines = new WeakMap<OcxConfig, Record<string, unknown>>();

function snapshot(config: OcxConfig): Record<string, unknown> {
  const record = config as unknown as Record<string, unknown>;
  return Object.fromEntries([...LIVE_TOPOLOGY_KEYS].filter(key => Object.hasOwn(record, key))
    .map(key => [key, structuredClone(record[key])]));
}

/** Track actual active values independently of the desired config last persisted. */
export function captureLiveTopologyBaseline(config: OcxConfig): void {
  baselines.set(config, snapshot(config));
}

/** Replace the listener settings of a baseline with the active values they are compared with. */
export function withLiveTopologyBaseline(config: OcxConfig, baseline: OcxConfig): Record<string, unknown> {
  const merged = { ...baseline } as unknown as Record<string, unknown>;
  for (const key of LIVE_TOPOLOGY_KEYS) delete merged[key];
  return Object.assign(merged, baselines.get(config));
}

/** Merge desired next-start settings without mutating active values. */
export function projectLiveTopology(
  config: OcxConfig, persisted: OcxConfig,
  mergeRecord: (live: Record<string, unknown>, baseline: Record<string, unknown>, disk: Record<string, unknown>, skipped: ReadonlySet<string>) => void,
): OcxConfig {
  const projected = { ...config, ...snapshot(config) } as unknown as Record<string, unknown>;
  const baseline = baselines.get(config) ?? snapshot(config);
  const disk = persisted as unknown as Record<string, unknown>;
  const skipped = new Set([...Object.keys(projected), ...Object.keys(baseline), ...Object.keys(disk)]
    .filter(key => !LIVE_TOPOLOGY_KEYS.has(key)));
  mergeRecord(projected, baseline, disk, skipped);
  return projected as unknown as OcxConfig;
}
