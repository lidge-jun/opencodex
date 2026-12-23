import { isDeepStrictEqual } from "node:util";
import { mutatePersistedConfig, readConfigDiagnostics, validateConfigCandidate, withExpectedConfigGenerationSync } from "../config";
import type { ConfigGeneration } from "../codex/convergence-types";
import { fileBackedConfigPath } from "../config/rebase-provenance";
import { getConfigPath } from "../config/paths";
import { observeModelCacheRevision } from "../codex/model-cache";
import { adoptPersistedModelDiscovery, canRefreshModelChoices } from "../config/live-reconcile";
import type { OcxConfig } from "../types";
import { reconcileSuccessfulModelDiscoveries } from "./new-model-policy";

import { capturePolicySelections } from "./model-policy-choices";

function inventory(config: OcxConfig): unknown {
  const validated = validateConfigCandidate(config);
  if (!validated.ok) return null;
  const providers = Object.fromEntries(Object.entries(validated.config.providers).map(([name, provider]) => [name, {
    ...provider,
    // Initial selection may finish during this discovery, but a re-registration is distinct.
    initialModelSelection: provider.initialModelSelection?.registrationId,
  }]));
  // Compare normalized persisted data, not injected fetch functions. Never log this identity.
  return JSON.parse(JSON.stringify({ providers, combos: validated.config.combos,
    policy: validated.config.modelDiscovery?.newModelPolicy }));
}

type CatalogDiscovery = Pick<OcxConfig, "modelDiscovery" | "disabledModels">
  & { selectedModels: Record<string, string[] | undefined> };
type DiscoverySave = "committed" | "stale" | "failed" | "published";

function sameChoices(a: OcxConfig, b: Pick<OcxConfig, "modelDiscovery" | "disabledModels">): boolean {
  return isDeepStrictEqual(a.disabledModels ?? [], b.disabledModels ?? [])
    && isDeepStrictEqual(a.modelDiscovery ?? {}, b.modelDiscovery ?? {});
}

function saveChoices(live: OcxConfig, updates: CatalogDiscovery, expected: unknown): Exclude<DiscoverySave, "published"> {
  const saved = mutatePersistedConfig(fresh => {
    if (!isDeepStrictEqual(expected, inventory(fresh)) || !sameChoices(live, fresh)) {
      return { changed: false, value: false };
    }
    fresh.modelDiscovery = structuredClone(updates.modelDiscovery);
    fresh.disabledModels = structuredClone(updates.disabledModels);
    for (const [name, selected] of Object.entries(updates.selectedModels)) {
      if (!fresh.providers[name]) return { changed: false, value: false };
      fresh.providers[name].selectedModels = structuredClone(selected);
    }
    return { changed: true, value: true };
  });
  if (saved.status === "unavailable") return saved.reason === "conflict" ? "stale" : "failed";
  return saved.value ? "committed" : "stale";
}

/** A rename survives failure of the later generation bump or transaction commit. */
function recoverChoices(live: OcxConfig, updates: CatalogDiscovery, outcome: "stale" | "failed"): DiscoverySave {
  const disk = readConfigDiagnostics({ passive: true });
  if (disk.source !== "file") return outcome;
  const fresh = disk.config;
  const selectedModels: CatalogDiscovery["selectedModels"] = Object.create(null);
  const providers = { ...live.providers };
  for (const [name, provider] of Object.entries(live.providers)) {
    const selected = fresh.providers[name]?.selectedModels;
    if (!isDeepStrictEqual(selected, provider.selectedModels)) {
      selectedModels[name] = selected;
      providers[name] = { ...provider, selectedModels: selected };
    }
  }
  // Read back selection changes only. A different provider, registration, route or policy needs a fresh load.
  const actual = inventory(fresh);
  if (actual === null || !isDeepStrictEqual(actual, inventory({ ...live, providers }))) return outcome;
  if (outcome === "failed" && sameChoices(fresh, updates)
    && Object.keys(selectedModels).every(name => Object.hasOwn(updates.selectedModels, name))
    && Object.entries(updates.selectedModels).every(([name, list]) =>
      Object.hasOwn(fresh.providers, name) && isDeepStrictEqual(list, fresh.providers[name]?.selectedModels))) {
    adoptPersistedModelDiscovery(live, updates);
    return "published";
  }
  if (outcome === "stale" && canRefreshModelChoices(live)) {
    adoptPersistedModelDiscovery(live, { modelDiscovery: fresh.modelDiscovery,
      disabledModels: fresh.disabledModels, selectedModels });
  }
  return outcome;
}

/** Management and timer refreshes have already published the catalog from this view. */
export function persistCatalogDiscovery(
  live: OcxConfig, updates: CatalogDiscovery, generation: ConfigGeneration,
): DiscoverySave {
  const filePath = fileBackedConfigPath(live);
  if (filePath !== undefined && filePath !== getConfigPath()) return "failed";
  let outcome: Exclude<DiscoverySave, "published">;
  let saved = false;
  try {
    const expected = inventory(live);
    if (expected === null) return "failed";
    const result = withExpectedConfigGenerationSync(generation, () => {
      const write = saveChoices(live, updates, expected);
      saved = write === "committed";
      return write;
    });
    if (result.kind === "matched") outcome = result.value;
    else if (result.kind === "conflict" || (!saved && result.reason === "busy")) outcome = "stale";
    else outcome = "failed";
  } catch {
    outcome = "failed";
  }
  if (outcome === "committed") {
    adoptPersistedModelDiscovery(live, updates);
    return outcome;
  }
  try { return recoverChoices(live, updates, outcome); }
  catch { return outcome; }
}

export function captureModelDiscoveryBaseline(config: OcxConfig) {
  const identity = inventory(config);
  const disk = readConfigDiagnostics();
  return { identity, persisted: identity !== null && disk.source === "file"
    && isDeepStrictEqual(identity, inventory(disk.config)) };
}

function projectDiscovery(config: OcxConfig, reconcile: (target: OcxConfig) => boolean, choices = config): OcxConfig {
  const providers = Object.fromEntries(Object.entries(config.providers).map(([name, provider]) => [name,
    { ...provider, ...(provider.selectedModels === undefined ? {} : { selectedModels: [...provider.selectedModels] }) }]));
  const projection = { ...config, providers, modelDiscovery: structuredClone(choices.modelDiscovery),
    disabledModels: choices.disabledModels === undefined ? undefined : [...choices.disabledModels] };
  reconcile(projection);
  return projection;
}

/** Apply the request's visibility rules to caller-local rows after a newer observation wins. */
export function projectSupersededModelDiscovery(
  config: OcxConfig,
  baseline: ReturnType<typeof captureModelDiscoveryBaseline>,
  models: Iterable<{ provider: string; id: string; custom?: boolean }>,
  authoritativeProviders: string[],
): OcxConfig | null {
  const filePath = fileBackedConfigPath(config);
  if ((filePath !== undefined && filePath !== getConfigPath())
    || !isDeepStrictEqual(baseline.identity, inventory(config))) return null;
  const disk = baseline.persisted ? readConfigDiagnostics({ passive: true }) : null;
  if (disk && (disk.source !== "file" || !isDeepStrictEqual(baseline.identity, inventory(disk.config)))) return null;
  return projectDiscovery(config, target => reconcileSuccessfulModelDiscoveries({
    config: target, models, authoritativeProviders, now: new Date().toISOString(), mode: "discovery",
  }), disk?.config);
}

/** Publish new-arrival choices before returning discovery rows to any visibility consumer. */
export function finalizeModelDiscovery(
  config: OcxConfig,
  baseline: ReturnType<typeof captureModelDiscoveryBaseline>,
  models: Iterable<{ provider: string; id: string; custom?: boolean }>,
  authoritativeProviders: string[],
  revisions: Map<string, string>,
  /** Read consumers may publish detached policy state; writers require persisted decisions. */
  publishProjection?: (projection: OcxConfig) => void,
  isCurrent: () => boolean = () => true,
): boolean {
  const filePath = fileBackedConfigPath(config);
  const rows = [...models];
  const now = new Date().toISOString();
  const current = () => isCurrent() && (filePath === undefined || filePath === getConfigPath())
    && isDeepStrictEqual(baseline.identity, inventory(config))
    && [...revisions].every(([provider, revision]) => observeModelCacheRevision(provider) === revision);
  if (!current()) return false;
  const reconcile = (target: OcxConfig) => reconcileSuccessfulModelDiscoveries({
    config: target, models: rows, authoritativeProviders, now, mode: "discovery",
  });
  if (!baseline.persisted && filePath === undefined) {
    // Standalone/synthetic callers may project their own config, never overwrite another home.
    reconcile(config);
    return true;
  }
  if (!baseline.persisted && publishProjection) {
    // Drift already existed at admission. Do not add unsaved disables or advance the live
    // merge baseline: a later rebase-save must preserve the operator's on-disk choices. The
    // provider rows are copied too, so an `admit` widens the projection's selection only.
    publishProjection(projectDiscovery(config, reconcile));
    return true;
  }
  // A file-loaded instance remains file-backed after inventory drift. The locked
  // freshness gate below refuses stale rows without creating unsaved live disables.
  let attempted: CatalogDiscovery | undefined;
  try {
    const result = mutatePersistedConfig(fresh => {
      // A rebase can invalidate an earlier tentative choice.
      attempted = undefined;
      if (!current() || !isDeepStrictEqual(baseline.identity, inventory(fresh))) {
        return { changed: false, value: null };
      }
      // Re-evaluate against the latest baseline and manual choices under the mutation lock.
      // A second caller then adopts a first caller's result rather than disabling an ID twice.
      const { changed, selectedModels } = capturePolicySelections(fresh, () => reconcile(fresh));
      const value = { modelDiscovery: fresh.modelDiscovery, disabledModels: fresh.disabledModels, selectedModels };
      if (changed) attempted = value;
      return { changed, value };
    });
    if (result.status === "unavailable" || !result.value) return false;
    adoptPersistedModelDiscovery(config, result.value);
    return true;
  } catch {
    // A post-rename failure is still a failed call. Only a fresh, exact disk
    // match can advance the running selection and its scoped merge baseline.
    try {
      if (attempted && current()) recoverChoices(config, attempted, "failed");
    } catch { /* No reliable readback. Keep the live picker unchanged. */ }
    return false;
  }
}
