import { getConfigDir, getConfigPath } from "../../config/paths";
import { mutatePersistedConfig } from "../../config/persisted-mutation";
import { fileBackedConfigPath } from "../../config/rebase-provenance";
import { isDeepStrictEqual } from "node:util";
import type { OcxConfig } from "../../types";
import { catalogModelSlug, type CatalogModel } from "./parsing";
import { rankPickerUsage, type PickerUsageRow } from "./picker-order-policy";

type PickerConfig = Pick<OcxConfig, "modelPickerOrder" | "modelPickerOrderMode"> &
  Partial<Pick<OcxConfig, "providers" | "combos" | "customModels" | "disabledModels">>;
function inventory(value: PickerConfig) {
  return { providers: value.providers, combos: value.combos, customModels: value.customModels, disabledModels: value.disabledModels };
}
export interface RefreshedPickerSnapshot {
  baseline: string[];
  order: string[];
  usage: readonly PickerUsageRow[];
  inventory: ReturnType<typeof inventory>;
  home: string;
}
type UsageLoader = () => Promise<readonly PickerUsageRow[] | null>;
const snapshots = new Map<string, { key: string; promise: Promise<{ order: string[]; usage: PickerUsageRow[] } | null> }>();
const MAX_HOMES = 8;

async function readUsage(): Promise<readonly PickerUsageRow[] | null> {
  // The existing cooperative aggregate is shared with the dashboard and never runs for other modes.
  const { getUsageAggregate } = await import("../../server/management/usage-aggregate-cache");
  const aggregate = await getUsageAggregate();
  return aggregate.usageIncomplete ? null : aggregate.accumulator.summarize("all", Date.now(), "all").models;
}

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** Refresh the usage snapshot only when the visible routed model set changes. */
export async function refreshMostUsedPickerSnapshot(
  config: PickerConfig,
  models: readonly CatalogModel[],
  loadUsage: UsageLoader = readUsage,
): Promise<RefreshedPickerSnapshot | null> {
  if (config.modelPickerOrderMode !== "most-used") return null;
  const baseline = Array.isArray(config.modelPickerOrder) ? [...config.modelPickerOrder] : [];
  if (baseline.some(id => typeof id !== "string" || !id.includes("/"))) return null;
  let initialInventory: ReturnType<typeof inventory>;
  try { initialInventory = structuredClone(inventory(config)); } catch { return null; }
  const identities = models.map(model => ({ provider: model.provider, id: model.id, namespaced: catalogModelSlug(model) }))
    .filter(row => row.namespaced.includes("/"));
  const candidates = [...new Set(identities.map(row => row.namespaced))];
  const candidateSet = new Set(candidates);
  const home = getConfigDir();
  if (baseline.length === candidateSet.size && new Set(baseline).size === candidateSet.size
    && baseline.every(id => candidateSet.has(id))) {
    snapshots.delete(home);
    return null;
  }
  if (candidates.length === 0) return { baseline, order: [], usage: [], inventory: initialInventory, home };
  const key = JSON.stringify([baseline, [...candidates].sort(), identities
    .map(row => [row.provider, row.id, row.namespaced]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))]);
  let slot = snapshots.get(home);
  if (!slot || slot.key !== key) {
    const promise = loadUsage().then(usage => {
      if (usage === null) return null;
      const copied = usage.map(row => ({ provider: row.provider, model: row.model, requests: row.requests }));
      return { order: rankPickerUsage(candidates, copied, identities), usage: copied };
    })
      .catch(() => null);
    slot = { key, promise };
    snapshots.delete(home);
    snapshots.set(home, slot);
    if (snapshots.size > MAX_HOMES) snapshots.delete(snapshots.keys().next().value!);
  }
  const result = await slot.promise;
  if (result === null) {
    if (snapshots.get(home) === slot) snapshots.delete(home);
    return null;
  }
  if (config.modelPickerOrderMode !== "most-used"
    || !sameStrings(config.modelPickerOrder ?? [], baseline) || getConfigDir() !== home
    || !isDeepStrictEqual(inventory(config), initialInventory)) return null;
  return { baseline, order: [...result.order], usage: result.usage.map(row => ({ ...row })), inventory: initialInventory, home };
}

/** Persist a refreshed snapshot only while the model inventory and picker choice still match. */
export function persistMostUsedPickerSnapshot(config: OcxConfig, snapshot: RefreshedPickerSnapshot): void {
  if (config.modelPickerOrderMode !== "most-used"
    || !sameStrings(config.modelPickerOrder ?? [], snapshot.baseline)
    || sameStrings(snapshot.order, snapshot.baseline) || getConfigDir() !== snapshot.home) return;
  try {
    const filePath = fileBackedConfigPath(config);
    if (filePath !== undefined && filePath !== getConfigPath()) return;
    if (!isDeepStrictEqual(inventory(config), snapshot.inventory)) return;
    const result = mutatePersistedConfig(fresh => {
      if (fresh.modelPickerOrderMode !== "most-used"
        || !sameStrings(fresh.modelPickerOrder ?? [], snapshot.baseline)
        || !isDeepStrictEqual(inventory(fresh), snapshot.inventory)) return { changed: false, value: false };
      fresh.modelPickerOrder = [...snapshot.order];
      return { changed: true, value: true };
    });
    if (result.status === "committed" && result.value
      && config.modelPickerOrderMode === "most-used"
      && sameStrings(config.modelPickerOrder ?? [], snapshot.baseline)
      && isDeepStrictEqual(inventory(config), snapshot.inventory)) {
      config.modelPickerOrder = [...snapshot.order];
      snapshots.delete(snapshot.home);
    }
  } catch {
    // The derived order is still usable for this catalog; a later refresh can retry persistence.
  }
}

export function resetPickerSnapshotCacheForTests(): void { snapshots.clear(); }
