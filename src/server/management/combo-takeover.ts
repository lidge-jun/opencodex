/**
 * Takes stored combos over into the live config: after a verified read, a revision conflict or a saved suggestion.
 * A combo must not go to another provider, account or model here than the file says.
 */
import { createHash } from "node:crypto";
import { codexAccountNamespaceAccountId, codexAccountNamespaceForModel } from "../../codex/account-namespace-match";
import { resolveComboTargetProvider } from "../../combos/target-provider";
import { comboConfigIssues, resolveComboId } from "../../combos/types";
import {
  adoptPersistedCombos, adoptPersistedConfigField, adoptPublishedConfigSnapshot, projectPublishedConfigForManagement,
} from "../../config/live-reconcile";
import { clearConfigTopLevelDeletionIntent } from "../../config/rebase-provenance";
import { routeComboTargetModel } from "../../router";
import type { OcxComboConfig, OcxConfig } from "../../types";
import { decisionModelDestination, normalizeDecisionModelSelector, routeDestination } from "./decision-model-validation";
import { isPlainRecord } from "./shared";

export function comboRevision(combo: OcxComboConfig): string {
  const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
    : isPlainRecord(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  return createHash("sha256").update(JSON.stringify(canonical(combo))).digest("hex");
}

/**
 * Nothing reloads the live config when another process edits the file, so the
 * dashboard's refresh after a durable conflict would read the same stale combo and
 * every retry would conflict again. Adopt the stored source and destination combos;
 * the next rebasing save would have adopted these unedited disk values anyway.
 * One disk edit can move a public model id (alias) between combos, so a live row that
 * would share an adopted row's public id is adopted too when its stored value differs;
 * otherwise two combos would advertise the same model and routing would pick the first.
 * Returns the ids whose live combo changes.
 */
function storedComboChanges(config: OcxConfig, stored: Readonly<Record<string, OcxComboConfig>>, ids: readonly string[]): string[] {
  const differs = (comboId: string): boolean => {
    const durable = Object.hasOwn(stored, comboId) ? stored[comboId] : undefined;
    const live = config.combos?.[comboId];
    if (durable === undefined) return live !== undefined;
    return live === undefined || comboRevision(live) !== comboRevision(durable);
  };
  const publicId = (comboId: string, combo: OcxComboConfig): string =>
    (typeof combo.alias === "string" ? combo.alias.trim() : "") || `combo/${comboId}`;
  const adopt = new Set([...new Set(ids)].filter(differs));
  for (let grew = adopt.size > 0; grew;) {
    grew = false;
    const prospective: Record<string, OcxComboConfig> = { ...config.combos };
    for (const comboId of adopt) {
      if (Object.hasOwn(stored, comboId)) prospective[comboId] = stored[comboId]!;
      else delete prospective[comboId];
    }
    const owners = new Map<string, string[]>();
    for (const [comboId, combo] of Object.entries(prospective)) {
      const key = publicId(comboId, combo);
      owners.set(key, [...(owners.get(key) ?? []), comboId]);
    }
    for (const sharing of owners.values()) {
      if (sharing.length < 2 || !sharing.some(comboId => adopt.has(comboId))) continue;
      for (const comboId of sharing) {
        if (adopt.has(comboId) || !differs(comboId)) continue;
        adopt.add(comboId);
        grew = true;
      }
    }
  }
  return [...adopt];
}

export function adoptStoredCombos(config: OcxConfig, stored: Readonly<Record<string, OcxComboConfig>>, ids: readonly string[]): string[] {
  const changed = storedComboChanges(config, stored, ids);
  if (changed.length > 0) adoptPersistedCombos(config, stored, changed);
  return changed;
}

type ComboDependencies = Pick<OcxConfig, "providers" | "combos" | "codexAccountNamespaces">;

/** The rules of config loading. A combo of a disabled provider passes, one of an unknown provider does not. */
function comboRoutable(config: ComboDependencies, id: string, combo: OcxComboConfig): boolean {
  return comboConfigIssues(id, combo, config.providers, {
    combos: config.combos,
    codexAccountNamespaces: config.codexAccountNamespaces,
  }).length === 0;
}

function combosRoutable(config: ComboDependencies): boolean {
  return Object.entries(config.combos ?? {}).every(([id, combo]) => comboRoutable(config, id, combo));
}

/** Where a target really goes. Undefined when a request to it fails before it is sent. */
function targetDestination(config: OcxConfig, target: OcxComboConfig["targets"][number]): string | undefined {
  try { return routeDestination(routeComboTargetModel(config, target)); } catch { return undefined; }
}

/** Whether a combo of the file goes to another provider, account or model here than the file says. A failing target does not. */
function comboRebound(persisted: OcxConfig, config: OcxConfig, id: string): boolean {
  const row = { [id]: persisted.combos![id]! };
  if (row[id]!.targets.some(target => {
    const here = targetDestination(config, target);
    return here !== undefined && here !== targetDestination(persisted, target);
  })) return true;
  return comboNamespaceBindingMismatch(row, persisted.codexAccountNamespaces, config.codexAccountNamespaces)
    || comboPhysicalBindingMismatch(row, persisted, config);
}

function sameStoredCombo(config: OcxConfig, persisted: OcxConfig, id: string): boolean {
  const [live, stored] = [config, persisted].map(({ combos }) => combos && Object.hasOwn(combos, id) ? combos[id] : undefined);
  return !!live && !!stored && comboRevision(live) === comboRevision(stored);
}

function decidingCombo(config: OcxConfig, id: string): string | null {
  const model = config.combos?.[id]?.decisionModel;
  return typeof model === "string" ? resolveComboId(config, normalizeDecisionModelSelector(config, model.trim())) : null;
}

/** Whether a combo does here what it does in the file. The combo that decides for it is part of that. */
export function usedAsStored(config: OcxConfig, persisted: OcxConfig, id: string): boolean {
  const same = (key: string) => sameStoredCombo(config, persisted, key) && !comboRebound(persisted, config, key);
  const deciding = decidingCombo(config, id);
  return same(id) && deciding === decidingCombo(persisted, id) && (deciding === null || same(deciding));
}

/** Whether requests can use the combo, and the one that decides for it, here as far as the file lets them. */
export function usableHere(config: OcxConfig, persisted: OcxConfig, id: string): boolean {
  return [id, decidingCombo(config, id)].every(key => key === null || (comboRoutable(config, key, config.combos![key]!)
    && config.combos![key]!.targets.every(target => targetDestination(config, target) !== undefined || targetDestination(persisted, target) === undefined)));
}

/**
 * Whether these rows of the file can be taken over alone, for themselves and for the combos that they decide for. A row
 * of a provider that is not loaded yet passes. Its requests fail here instead of going elsewhere, and only a row that
 * was taken over can be edited or removed.
 */
function storedRowsPortable(config: OcxConfig, persisted: OcxConfig, ids: readonly string[]): boolean {
  const combos = { ...config.combos };
  for (const id of ids) {
    if (persisted.combos && Object.hasOwn(persisted.combos, id)) combos[id] = persisted.combos[id]!;
    else delete combos[id];
  }
  const next = { ...config, combos };
  return Object.keys(combos).every(id => {
    const affected = [id, decidingCombo(config, id), decidingCombo(next, id)].some(key => key !== null && ids.includes(key));
    return !affected || usedAsStored(next, persisted, id);
  });
}

/**
 * Take over the file as a whole, or nothing of it when a combo could not be routed here afterwards or would go to another
 * provider or account. Returns the ids whose live combo changed, or null.
 */
export function adoptStoredWorkspace(config: OcxConfig, persisted: OcxConfig): string[] | null {
  const stored = persisted.combos ?? {};
  const projected = projectPublishedConfigForManagement(config, persisted);
  // Every write changes the live config and the file in one synchronous turn. A combo that only the live
  // config still has was left behind by a failed recovery, so the file decides.
  const liveOnly = Object.keys(projected.combos ?? {}).filter(id => !Object.hasOwn(stored, id));
  adoptPersistedCombos(projected, stored, liveOnly);
  if (!combosRoutable(persisted) || !combosRoutable(projected)
    || Object.keys(stored).some(id => comboRebound(persisted, projected, id))) return null;
  const changed = [...liveOnly, ...Object.keys(stored).filter(id => !sameStoredCombo(config, persisted, id))];
  clearConfigTopLevelDeletionIntent(config, ["combos"]);
  adoptPublishedConfigSnapshot(config, persisted);
  adoptPersistedCombos(config, stored, [...Object.keys(stored), ...liveOnly]);
  if (persisted.combos === undefined) adoptPersistedConfigField(config, "combos", undefined);
  clearConfigTopLevelDeletionIntent(config, ["combos"]);
  return changed;
}

function comboNamespaceBindingMismatch(
  combos: OcxConfig["combos"],
  expectedNamespaces: OcxConfig["codexAccountNamespaces"],
  actualNamespaces: OcxConfig["codexAccountNamespaces"],
): boolean {
  for (const combo of Object.values(combos ?? {})) {
    for (const target of combo.targets) {
      const expectedAccount = codexAccountNamespaceAccountId(expectedNamespaces, target.provider);
      if (expectedAccount !== codexAccountNamespaceAccountId(actualNamespaces, target.provider)) return true;
    }
    if (typeof combo.decisionModel === "string") {
      const expectedNamespace = codexAccountNamespaceForModel(expectedNamespaces, combo.decisionModel);
      const actualNamespace = codexAccountNamespaceForModel(actualNamespaces, combo.decisionModel);
      if (expectedNamespace !== actualNamespace) return true;
      if (expectedNamespace !== undefined
        && codexAccountNamespaceAccountId(expectedNamespaces, expectedNamespace)
          !== codexAccountNamespaceAccountId(actualNamespaces, expectedNamespace)) return true;
    }
  }
  return false;
}

function comboPhysicalBindingMismatch(combos: OcxConfig["combos"], expected: OcxConfig, actual: OcxConfig): boolean {
  const compareSelector = (selector: string): boolean => {
    // Both sides resolve against the combos of the file, which are the ones to be adopted.
    if (decisionModelDestination(expected, selector) !== decisionModelDestination({ ...actual, combos: expected.combos }, selector)) return true;
    const slash = selector.indexOf("/");
    if (slash <= 0 || selector.slice(0, slash) === "combo") return false;
    const provider = selector.slice(0, slash);
    const expectedResolved = resolveComboTargetProvider(expected, { provider });
    const actualResolved = resolveComboTargetProvider(actual, { provider });
    return expectedResolved.providerName !== actualResolved.providerName
      || expectedResolved.codexAccountId !== actualResolved.codexAccountId;
  };
  for (const combo of Object.values(combos ?? {})) {
    for (const target of combo.targets) {
      const expectedResolved = resolveComboTargetProvider(expected, target);
      const actualResolved = resolveComboTargetProvider(actual, target);
      if (expectedResolved.providerName !== actualResolved.providerName
        || expectedResolved.codexAccountId !== actualResolved.codexAccountId) return true;
    }
    if (typeof combo.decisionModel === "string" && compareSelector(combo.decisionModel)) return true;
  }
  return false;
}

/**
 * Take over these combos of the file, alone if that keeps their meaning and otherwise with the whole file. Returns the
 * ids whose live combo changed, or null when neither is possible.
 */
export function adoptStoredRows(config: OcxConfig, persisted: OcxConfig, ids: readonly string[]): string[] | null {
  const stored = persisted.combos ?? {};
  const concerned = [...new Set([...ids, ...storedComboChanges(config, stored, ids)])];
  return storedRowsPortable(config, persisted, concerned)
    ? adoptStoredCombos(config, stored, ids) : adoptStoredWorkspace(config, persisted);
}
