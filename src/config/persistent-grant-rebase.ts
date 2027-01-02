import type { OcxConfig, OcxProviderConfig } from "../types";
import { deepEqual } from "./config-equality";
import { persistentDestinationKey } from "./provider-persistent";

type ConfigRecord = Record<string, unknown>;
type Reconcile = (live: ConfigRecord, baseline: ConfigRecord, persisted: ConfigRecord, skipped: ReadonlySet<string>) => void;
type Grants = NonNullable<OcxProviderConfig["modelPersistent"]>;
type GrantRow = Pick<OcxProviderConfig, "modelPersistent"> & { destination?: string };

const observedGrantBaselines = new WeakMap<OcxConfig, Map<string, GrantRow | undefined>>();

const grantRow = (provider?: OcxProviderConfig): GrantRow => ({
  destination: persistentDestinationKey(provider), modelPersistent: provider?.modelPersistent,
});

export function observeBaselineGrant(baseline: OcxConfig, name: string, provider?: OcxProviderConfig): void {
  const observed = observedGrantBaselines.get(baseline);
  if (!provider?.modelPersistent && !baseline.providers[name]?.modelPersistent && !observed?.has(name)) return;
  const rows = observed ?? new Map<string, GrantRow | undefined>();
  rows.set(name, provider && structuredClone(grantRow(provider)));
  if (!observed) observedGrantBaselines.set(baseline, rows);
}

export function replaceBaselineProvider(baseline: OcxConfig, name: string, provider?: OcxProviderConfig): void {
  observedGrantBaselines.get(baseline)?.delete(name);
  if (provider) baseline.providers[name] = structuredClone(provider);
  else delete baseline.providers[name];
}

/** Never splice a budget from one writer into the effort of another, or attach an old grant to a new endpoint. */
function mergeGrants(before: GrantRow, live: GrantRow, disk: GrantRow): Grants {
  const liveMoved = before.destination !== live.destination;
  const diskMoved = before.destination !== disk.destination;
  const pendingIds = Object.keys(live.modelPersistent ?? {});
  const storedIds = Object.keys(disk.modelPersistent ?? {});
  const merged: Grants = {};
  const revokedAll = Object.keys(before.modelPersistent ?? {}).length > 0 && !storedIds.length;
  if (revokedAll) return merged;
  for (const id of new Set([...pendingIds, ...storedIds])) {
    const [old, pending, stored] = [before, live, disk].map(row => row.modelPersistent && Object.hasOwn(row.modelPersistent, id)
      ? row.modelPersistent[id] : undefined);
    if (old && (!pending || !stored)) continue;
    const pendingChanged = liveMoved || !deepEqual(old, pending);
    const storedChanged = diskMoved || !deepEqual(old, stored);
    if (pendingChanged && storedChanged && (live.destination !== disk.destination || !deepEqual(pending, stored))) continue;
    const grant = pendingChanged ? pending : stored;
    if (grant) merged[id] = structuredClone(grant);
  }
  return merged;
}

function prepareGrants(config: OcxConfig, baseline: OcxConfig, disk: OcxConfig, agreed?: OcxConfig): Array<() => void> {
  const updates: Array<() => void> = [];
  const observed = observedGrantBaselines.get(baseline);
  for (const name of new Set([...Object.keys(config.providers), ...Object.keys(disk.providers)])) {
    const saved = disk.providers[name];
    const previous = observed?.has(name) ? observed.get(name) : baseline.providers[name];
    if (!config.providers[name]?.modelPersistent && !saved?.modelPersistent && !previous?.modelPersistent) continue;
    const before = observed?.has(name) ? observed.get(name) ?? {} : grantRow(baseline.providers[name]);
    const [live, stored] = [grantRow(config.providers[name]), grantRow(saved)];
    const grants = mergeGrants(before, live, stored);
    const named = Object.keys({ ...live.modelPersistent, ...stored.modelPersistent }).length > 0;
    const expected = before.destination !== live.destination ? live.destination : stored.destination;
    updates.push(() => {
      if (agreed) observeBaselineGrant(agreed, name, saved);
      const row = config.providers[name];
      if (!row || !named) return;
      if (Object.keys(grants).length && expected && expected === persistentDestinationKey(row)) row.modelPersistent = grants;
      else delete row.modelPersistent;
    });
  }
  return updates;
}

export function reconcileWithGrants(config: OcxConfig, baseline: OcxConfig, disk: OcxConfig, skipped: ReadonlySet<string>,
  reconcile: Reconcile, agreed?: OcxConfig): void {
  const updates = prepareGrants(config, agreed ?? baseline, disk, agreed);
  reconcile(config as unknown as ConfigRecord, baseline as unknown as ConfigRecord, disk as unknown as ConfigRecord, skipped);
  for (const apply of updates) apply();
}
