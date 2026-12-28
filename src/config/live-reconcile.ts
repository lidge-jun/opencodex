import { observeAccountAutoPauseRevisions, snapshotAutoPauseFingerprints } from "./account-auto-pause-revisions";
import type { OcxConfig, OcxProviderConfig, ProviderCostOverlay } from "../types";
import { configReasoningPinsConfigError } from "./provider-validation";
import { carryPersistedTelemetry } from "./telemetry-carry";
import { adoptPersistedConfigMigrations, projectPersistedConfigMigrations } from "./persisted-projections";
import { RESERVE_CAPABILITY_KEYS } from "./reserve-capability";
import { preservedProviderOwnerConfigs, refreshPreservedDiskOnlyProviders, refreshPreservedProviderOwner, withPreservedDiskOnlyProviders } from "../usage/user-cost-overlays";
import { refreshConfigDerivedRegistries } from "./derived-registries";
import {
  applyConfigObjectChildDeletions,
  clearConfigObjectChildDeletionIntent,
  clearPendingConfigObjectChildDeletions,
  prepareConfigObjectChildDeletionRebase,
  clearPendingConfigTopLevelDeletions,
  clearPendingConfigDeletions,
  clearConfigTopLevelDeletionIntent,
  configHasRebaseProvenance,
  configRebaseDeletionKeys,
  parsedConfigRebaseDeletionKeys,
  hasPendingConfigTopLevelDeletion,
  pendingConfigDeletionKeys,
  CONFIG_REBASE_PROVENANCE_KEY,
  projectConfigRebaseProvenance,
} from "./rebase-provenance";
import { withConfigMutationLockSync, bumpGenerationForCooperatingConfigWrite } from "./mutation-lock";
import { ConfigWritePublishedError, persistConfigUnlocked, publishedConfigOf, readQuietly, readRawConfigJson, rememberPublishedBytes } from "./persist-unlocked";
import { configDiagnosticsFromRaw, openaiBatchConfigError, readConfigDiagnostics, validateConfigCandidate } from "./diagnostics";
import { normalizePersistedClaudeCode } from "./load-degrade";
import { assertReadableConfigEdits, knownConfigBlock, removedConfigBlocks } from "./unknown-config-fields";
import { ConfigUnreadableBlockError, entryId, valueAtPath } from "./unknown-fields";
import { assertConfigSavable } from "./newer-version";
import { reconcileApiKeys } from "./api-key-reconcile";
import { applyClaudeTierEdits, type ClaudeTierEdits } from "../claude/tier-model-edits";
import { withLaterClaudeCodeFields } from "./claude-code-later-fields";
import { captureLiveTopologyBaseline, LIVE_TOPOLOGY_KEYS, projectLiveTopology, withLiveTopologyBaseline } from "./live-topology";

// ---------------------------------------------------------------------------
// Hand-edit protection for the `claudeCode` subtree (devlog 260726_claude_auth_auto/040 H1).
//
// `saveConfig` serializes the WHOLE config object, so ANY service-time save — a model
// visibility toggle, a 429 key rotation on the request path — rewrites `claudeCode`
// from whatever the long-lived server config happens to hold. A user who hand-edits
// `config.json` while the proxy runs then watches their edit vanish for no visible
// reason (issue #488). Enumerating `claudeCode` mutators cannot fix that; the guard has
// to live in ONE save wrapper that every live-config writer goes through.
// ---------------------------------------------------------------------------

/**
 * Baseline keyed on the CONFIG INSTANCE, never a module global: a second `loadConfig()`
 * elsewhere must not refresh the baseline the long-lived server config is judged
 * against, or a later stale save would masquerade as "our own change".
 */
const claudeCodeBaseline = new WeakMap<OcxConfig, unknown>();
/**
 * Full live-config baseline used to rebase unrelated cooperating writes. The
 * Claude subtree and the bound listener fields remain on their dedicated
 * reconciliation paths below.
 */
const liveConfigBaseline = new WeakMap<OcxConfig, OcxConfig>();

// The legacy submission opt-in and the read-only key are alternatives. Treat them as
// one value so disjoint edits cannot create a policy neither writer requested.
const BATCH_ACCESS_KEYS = ["openaiBatch", "openaiBatchAccess"] as const;

function hasPendingBatchPolicy(live: OcxConfig, baseline: OcxConfig): boolean {
  return BATCH_ACCESS_KEYS.some(key => hasPendingConfigTopLevelDeletion(live, key) || !deepEqual(live[key], baseline[key]));
}

function copyBatchPolicy(target: OcxConfig, persisted: OcxConfig): void {
  if (persisted.openaiBatch === undefined) delete target.openaiBatch;
  else target.openaiBatch = structuredClone(persisted.openaiBatch);
  if (persisted.openaiBatchAccess === undefined) delete target.openaiBatchAccess;
  else target.openaiBatchAccess = persisted.openaiBatchAccess;
}

/** Adopt a committed manual selection without advancing unrelated live merge baselines. */
export function adoptPersistedCodexAccountSelection(
  config: OcxConfig,
  persisted: Pick<OcxConfig, "activeCodexAccountId" | "activeCodexAccountPinned">,
): void {
  const keys = ["activeCodexAccountId", "activeCodexAccountPinned"] as const;
  const baseline = liveConfigBaseline.get(config);
  for (const key of keys) {
    config[key] = persisted[key];
    // Retain known absent keys: a later disk-only selection is a new edit, not stale intent.
    if (baseline) baseline[key] = persisted[key];
  }
  clearConfigTopLevelDeletionIntent(config, keys);
  if (baseline) clearConfigTopLevelDeletionIntent(baseline, keys);
}

/** A worker's durable receipt must not look like a pending edit at the next unrelated save. */
export function adoptQuotaActivationBaseline(
  config: OcxConfig, id: string, row: NonNullable<OcxConfig["codexQuotaAutoRefresh"]>[string],
  holds?: NonNullable<OcxConfig["codexQuotaActivationHolds"]>[string],
): void {
  const baseline = liveConfigBaseline.get(config);
  if (!baseline) return;
  baseline.codexQuotaAutoRefresh = { ...baseline.codexQuotaAutoRefresh, [id]: { ...row } };
  if (holds?.weekly || holds?.fiveHour) {
    baseline.codexQuotaActivationHolds = { ...baseline.codexQuotaActivationHolds, [id]: { ...holds } };
  }
}

type ModelCostReplacement = { provider: string; modelId: string; cost: ProviderCostOverlay | null };
const modelCostReplacements = new WeakMap<OcxConfig, ModelCostReplacement>();

/** Explicit pricing PUT owns one whole row, even when its base tuple equals the baseline. */
export function withModelCostRowReplacement(
  config: OcxConfig, provider: string, modelId: string, cost: ProviderCostOverlay | null, save: () => void,
): void {
  const previous = modelCostReplacements.get(config);
  const replacementCost = structuredClone(cost);
  if (replacementCost?.promptLengthPricing?.mode === "automatic") delete replacementCost.promptLengthPricing;
  modelCostReplacements.set(config, { provider, modelId, cost: replacementCost });
  try { save(); }
  finally {
    if (previous) modelCostReplacements.set(config, previous);
    else modelCostReplacements.delete(config);
  }
}

function applyModelCostRowReplacement(config: OcxConfig): void {
  const replacement = modelCostReplacements.get(config);
  if (!replacement) return;
  if (!Object.hasOwn(config.providers, replacement.provider)) throw new Error("pricing provider was removed before persistence");
  const provider = config.providers[replacement.provider]!;
  const costs = Object.assign(Object.create(null) as Record<string, ProviderCostOverlay>, provider.modelCosts ?? {});
  if (replacement.cost === null) delete costs[replacement.modelId];
  else costs[replacement.modelId] = structuredClone(replacement.cost);
  provider.modelCosts = costs;
}

type PriceMultiplierReplacement = { provider: string; multiplier: number | null };
const priceMultiplierReplacements = new WeakMap<OcxConfig, PriceMultiplierReplacement>();

/** Explicit multiplier PUT owns the field, even when it equals the baseline or is already absent. */
export function withPriceMultiplierReplacement(
  config: OcxConfig, provider: string, multiplier: number | null, save: () => void,
): void {
  const previous = priceMultiplierReplacements.get(config);
  priceMultiplierReplacements.set(config, { provider, multiplier });
  try { save(); }
  finally {
    if (previous) priceMultiplierReplacements.set(config, previous);
    else priceMultiplierReplacements.delete(config);
  }
}

function applyPriceMultiplierReplacement(config: OcxConfig): void {
  const replacement = priceMultiplierReplacements.get(config);
  if (!replacement) return;
  if (!Object.hasOwn(config.providers, replacement.provider)) throw new Error("pricing provider was removed before persistence");
  const provider = config.providers[replacement.provider]!;
  if (replacement.multiplier === null) delete provider.priceMultiplier;
  else provider.priceMultiplier = replacement.multiplier;
}

/** Only a retained snapshot whose picker still matches its baseline can absorb a competing disk edit. */
export function canRefreshModelChoices(config: OcxConfig): boolean {
  const base = liveConfigBaseline.get(config);
  return base !== undefined
    && !hasPendingConfigTopLevelDeletion(config, "modelDiscovery")
    && !hasPendingConfigTopLevelDeletion(config, "disabledModels")
    && deepEqual(config.modelDiscovery, base.modelDiscovery)
    && deepEqual(config.disabledModels, base.disabledModels)
    && Object.entries(config.providers).every(([name, provider]) =>
      Object.hasOwn(base.providers, name) && deepEqual(provider.selectedModels, base.providers[name]?.selectedModels));
}

/**
 * Adopt a committed discovery decision and its merge baseline as one synchronous step.
 * Visibility writers assign and save synchronously; any future writer yielding between
 * those steps must preserve pending edits through a three-way merge here.
 */
export function adoptPersistedModelDiscovery(
  config: OcxConfig,
  persisted: Pick<OcxConfig, "modelDiscovery" | "disabledModels">
    & { selectedModels?: Record<string, string[] | undefined> },
): void {
  config.modelDiscovery = structuredClone(persisted.modelDiscovery);
  config.disabledModels = structuredClone(persisted.disabledModels);
  const baseline = liveConfigBaseline.get(config);
  if (baseline) {
    baseline.modelDiscovery = structuredClone(persisted.modelDiscovery);
    baseline.disabledModels = structuredClone(persisted.disabledModels);
  }
  // `admit` (#8236) widens a provider's committed selection. Move live and baseline together so
  // the running catalog shows the arrival and a later save does not read the old list as an edit.
  for (const [name, selected] of Object.entries(persisted.selectedModels ?? {})) {
    const live = config.providers[name];
    if (live) live.selectedModels = structuredClone(selected);
    const base = baseline?.providers[name];
    if (base) base.selectedModels = structuredClone(selected);
  }
}

/** Adopt the committed Advisor subtree without advancing unrelated pending live intent. */
export function adoptPersistedAdvisor(config: OcxConfig, persisted: OcxConfig["advisor"]): void {
  config.advisor = structuredClone(persisted);
  const baseline = liveConfigBaseline.get(config);
  // A known absent key remains rebaseable when a later disk edit adds it back.
  if (baseline) baseline.advisor = structuredClone(persisted);
  clearConfigTopLevelDeletionIntent(config, ["advisor"]);
  if (baseline) clearConfigTopLevelDeletionIntent(baseline, ["advisor"]);
}

/** Rebase only the field read for a conditional recovery write under the config lock. */
export function adoptPersistedCompactionRecovery(config: OcxConfig, persisted: OcxConfig["compactionRecovery"]): void {
  const baseline = liveConfigBaseline.get(config);
  for (const target of baseline ? [config, baseline] : [config]) {
    // Keep a known absent key rebaseable when a cooperating writer adds it back.
    target.compactionRecovery = structuredClone(persisted);
    clearConfigTopLevelDeletionIntent(target, ["compactionRecovery"]);
  }
}

/**
 * Adopt stored combos into the live config and its rebase baseline together. Changing only the
 * live rows would make a later save treat them as pending live edits and overwrite a newer disk edit.
 */
export function adoptPersistedCombos(
  config: OcxConfig,
  persisted: Readonly<Record<string, NonNullable<OcxConfig["combos"]>[string]>>,
  ids: Iterable<string>,
): void {
  const baseline = liveConfigBaseline.get(config);
  for (const id of ids) {
    const stored = Object.hasOwn(persisted, id) ? persisted[id] : undefined;
    for (const target of baseline ? [config, baseline] : [config]) {
      if (stored !== undefined) (target.combos ??= {})[id] = structuredClone(stored);
      else if (target.combos) delete target.combos[id];
    }
  }
}

/** Adopt one persisted-owned subtree without replacing unrelated live management state. */
export function adoptPersistedConfigField(config: OcxConfig, key: keyof OcxConfig, value: unknown): void {
  const record = config as unknown as Record<string, unknown>;
  const baseline = liveConfigBaseline.get(config) as Record<string, unknown> | undefined;
  if (value === undefined) {
    // Keep an explicit absent leaf in both snapshots. This makes a later disk-only addition
    // rebaseable while keeping live and baseline equal, so an unrelated save does not erase it.
    record[key] = undefined;
    if (baseline) baseline[key] = undefined;
  } else {
    record[key] = structuredClone(value);
    if (baseline) baseline[key] = structuredClone(value);
  }
  clearConfigTopLevelDeletionIntent(config, [key]);
}

/** Adopt the exact post-publication snapshot after bookkeeping rolled back the in-memory candidate. */
export function adoptPublishedConfigSnapshot(config: OcxConfig, persisted: OcxConfig): void {
  const live = config as unknown as Record<string, unknown>;
  const persistedRecord = persisted as unknown as Record<string, unknown>;
  const pendingTopLevelDeletionKeys = pendingConfigDeletionKeys(config);
  const childDeletions = prepareConfigObjectChildDeletionRebase(config);
  const liveProvidersBefore = live.providers;
  const persistedProvidersBefore = persistedRecord.providers;
  const persistedForAdoption = { ...persistedRecord };
  if (isPlainConfigRecord(liveProvidersBefore) && isPlainConfigRecord(persistedProvidersBefore)) {
    persistedForAdoption.providers = Object.fromEntries(Object.keys(liveProvidersBefore)
      .filter(key => Object.hasOwn(persistedProvidersBefore, key))
      .map(key => [key, persistedProvidersBefore[key]]));
  }
  const trackedBaseline = liveConfigBaseline.get(config);
  const knownAbsentBaselineKeys = trackedBaseline
    ? Object.keys(trackedBaseline).filter(key => (trackedBaseline as unknown as Record<string, unknown>)[key] === undefined
      && !Object.hasOwn(persistedRecord, key))
    : [];
  const baselineSource = trackedBaseline ?? live;
  const baseline = Object.fromEntries(Object.entries(baselineSource).map(([key, value]) => {
    try { return [key, structuredClone(value)]; }
    catch { return [key, value]; }
  }));
  reconcileConfigRecord(live, baseline, persistedForAdoption, LIVE_TOPOLOGY_KEYS);
  for (const key of pendingTopLevelDeletionKeys) delete live[key];
  for (const key of knownAbsentBaselineKeys) {
    if (!Object.hasOwn(live, key) || live[key] === undefined) live[key] = undefined;
  }
  applyConfigObjectChildDeletions(config, childDeletions);
  // Provenance read from the live object may be a historical tombstone loaded
  // from disk. The persisted snapshot is authoritative for that metadata. Only
  // reassert deletion intent that this live instance created after loading.
  if (pendingTopLevelDeletionKeys.size > 0) {
    const persistedDeletions = parsedConfigRebaseDeletionKeys(persisted) ?? new Set<string>();
    live[CONFIG_REBASE_PROVENANCE_KEY] = {
      version: 1,
      deletedTopLevelKeys: [...new Set([...persistedDeletions, ...pendingTopLevelDeletionKeys])].sort(),
    };
  }
  for (const key of pendingTopLevelDeletionKeys) {
    if (!Object.hasOwn(persistedRecord, key)) clearConfigTopLevelDeletionIntent(config, [key as keyof OcxConfig]);
  }
  for (const [key, children] of childDeletions) {
    const persistedParent = persistedRecord[key];
    const confirmed = [...children].filter(child =>
      !isPlainConfigRecord(persistedParent) || !Object.hasOwn(persistedParent, child));
    if (confirmed.length) clearConfigObjectChildDeletionIntent(config, key as keyof OcxConfig, confirmed);
  }
  const persistedProviderNames = new Set(Object.keys(persisted.providers ?? {}));
  const owners = [config, ...preservedProviderOwnerConfigs().filter(owner => owner !== config)];
  const seenOwners = new Set<OcxConfig>();
  for (const owner of owners) {
    if (seenOwners.has(owner)) continue;
    seenOwners.add(owner);
    const ownerBaseline = liveConfigBaseline.get(owner);
    for (const name of Object.keys(owner.providers ?? {})) {
      if (persistedProviderNames.has(name)) continue;
      // A provider added after this owner was armed is still pending live intent.
      // Confirmed disk deletion wins only when the owner knew the row already.
      if (ownerBaseline && !Object.hasOwn(ownerBaseline.providers ?? {}, name)) continue;
      delete owner.providers[name];
      if (ownerBaseline?.providers) delete ownerBaseline.providers[name];
    }
  }
  for (const owner of owners) refreshPreservedProviderOwner(owner, persisted, { adoptedSnapshot: true });
  refreshPreservedDiskOnlyProviders(config, persisted);
  adoptPersistedConfigMigrations(config, persisted);
  captureLiveTopologyBaseline(config);
  if (claudeCodeBaseline.has(config)) claudeCodeBaseline.set(config, structuredClone(persisted.claudeCode));
  const nextBaseline = Object.fromEntries(Object.entries(persistedRecord).map(([key, value]) => {
    try { return [key, structuredClone(value)]; }
    catch { return [key, value]; }
  })) as unknown as OcxConfig;
  for (const key of knownAbsentBaselineKeys) (nextBaseline as unknown as Record<string, unknown>)[key] = undefined;
  if (liveConfigBaseline.has(config)) liveConfigBaseline.set(config, nextBaseline);
  refreshConfigDerivedRegistries(withPreservedDiskOnlyProviders(config));
}

/**
 * Measure later changes against what a save wrote when it reached the file but not its own bookkeeping. This comes before
 * any new read of the file: with that read as the baseline, an edit that somebody else made since looks like a deletion here.
 */
export function adoptPublishedBaseline(config: OcxConfig, error: ConfigWritePublishedError): void {
  try {
    const written = publishedConfigOf(error);
    if (written) adoptPublishedConfigSnapshot(config, written);
  } catch { /* the live config already has the change that was written */ }
}

/** Recover a live config from such a save, and take over what the file holds by now. */
export function adoptPublishedWrite(config: OcxConfig, error: ConfigWritePublishedError): void {
  adoptPublishedBaseline(config, error);
  try {
    const { source, config: persisted } = readConfigDiagnostics();
    if (source === "file") adoptPublishedConfigSnapshot(config, persisted);
  } catch { /* the same */ }
}

/** Adopt the committed telemetry consent subtree without advancing unrelated pending live intent. */
export function adoptPersistedTelemetry(config: OcxConfig, persisted: OcxConfig["telemetry"]): void {
  if (persisted === undefined) delete config.telemetry;
  else config.telemetry = structuredClone(persisted);
  const baseline = liveConfigBaseline.get(config);
  if (baseline) {
    if (persisted === undefined) delete baseline.telemetry;
    else baseline.telemetry = structuredClone(persisted);
  }
  clearConfigTopLevelDeletionIntent(config, ["telemetry"]);
  if (baseline) clearConfigTopLevelDeletionIntent(baseline, ["telemetry"]);
}
/**
 * The live config retains the address of the socket Bun actually opened, while
 * this map retains the operator's desired address for the next process start.
 * Keeping them separate prevents an unrelated live save from restoring a stale
 * externally exposed bind after OAuth adopted a newer loopback disk config.
 */
type PersistedServerBinding = Pick<OcxConfig, "port" | "hostname">;

const persistedLiveServerBinding = new WeakMap<OcxConfig, PersistedServerBinding>();

/**
 * Config instances nobody holds long-term — the catalog auto-refresh tick's
 * per-tick `loadConfig()` snapshot. A detached snapshot cannot express a
 * deliberate deletion and owns no live listener socket, so the live policy's
 * `hostname`/`port` and disk-only-key skips would only discard concurrent hand
 * edits wholesale. Keyed on the instance so the mode cannot leak into the
 * long-lived server config.
 */
const detachedConfigSnapshots = new WeakSet<OcxConfig>();

/** What the live config was when it last matched the file: the state an unsaved edit is measured against. */
export function liveConfigSavedState(config: OcxConfig): Record<string, unknown> | undefined {
  const armed = liveConfigBaseline.get(config);
  if (!armed) return undefined;
  const state = withLiveTopologyBaseline(config, armed);
  if (claudeCodeBaseline.has(config)) state.claudeCode = claudeCodeBaseline.get(config);
  return state;
}

/**
 * Arm the baseline for a long-lived config. MANDATORY at `startServer`, not lazy on
 * first save — arming lazily would lose exactly the hand edit made before that first
 * save, which is the case the guard exists for.
 */
export function armClaudeCodeBaseline(config: OcxConfig): void {
  liveConfigBaseline.set(config, structuredClone(config));
  claudeCodeBaseline.set(config, structuredClone(config.claudeCode));
  captureLiveTopologyBaseline(config);
}

/**
 * Arm a freshly loaded config instance no long-lived server owns. The save path
 * then reconciles every field — the listener binding and keys that exist only
 * on disk included — against this arming baseline, so a concurrent hand edit is
 * adopted rather than overwritten by the snapshot's stale values.
 */
export function armDetachedConfigBaseline(config: OcxConfig): void {
  armClaudeCodeBaseline(config);
  detachedConfigSnapshots.add(config);
}

/**
 * Adopt one schema-validated provider that was read from the authoritative disk
 * config into a long-lived server config without rebasing any unrelated field.
 * Updating the matching baseline row keeps a later guarded save from treating the
 * adopted provider as an unsaved live edit that should defeat a newer disk change.
 */
export function adoptPersistedProviderIntoLiveConfig(
  config: OcxConfig,
  name: string,
  provider: OcxProviderConfig,
  persistedConfig?: OcxConfig,
): void {
  const pauseBefore = snapshotAutoPauseFingerprints(config);
  config.providers[name] = structuredClone(provider);
  observeAccountAutoPauseRevisions(config, persistedConfig ?? readRawConfigJson() ?? { accountAutoPausePolicyRevisions: null }, pauseBefore);
  const baseline = liveConfigBaseline.get(config);
  if (baseline) baseline.providers[name] = structuredClone(provider);
  if (persistedConfig) refreshPreservedProviderOwner(config, persistedConfig);
}

/** Adopt only the committed next-start preference; preserve unrelated pending live edits. */
export function adoptPersistedDesktopCompatibility(config: OcxConfig, persisted: OcxConfig["desktopCompatibility"]): void {
  const baseline = liveConfigBaseline.get(config);
  const merged = reconcileConfigValue(baseline?.desktopCompatibility ?? MISSING_CONFIG_VALUE,
    config.desktopCompatibility ?? MISSING_CONFIG_VALUE, persisted ?? MISSING_CONFIG_VALUE);
  if (merged === MISSING_CONFIG_VALUE) delete config.desktopCompatibility;
  else config.desktopCompatibility = merged as OcxConfig["desktopCompatibility"];
  if (baseline) {
    if (persisted === undefined) delete baseline.desktopCompatibility;
    else baseline.desktopCompatibility = structuredClone(persisted);
  }
}

/** Test seam only: is this instance armed? */
export function claudeCodeBaselineArmed(config: OcxConfig): boolean {
  return claudeCodeBaseline.has(config);
}

/**
 * Adopt a field-scoped Claude Code write into a long-lived config snapshot.
 *
 * Scoped writers commit against the current file rather than serializing the
 * whole snapshot. Mirror that committed subtree and rebase the hand-edit guard
 * together so a later unrelated save does not mistake the scoped write for an
 * outstanding in-memory mutation.
 *
 * The live subtree may already hold pending mutations a concurrent request
 * assigned but has not saved yet — the Claude settings PUT yields between
 * assigning `config.claudeCode` and saving. Adopt through the same three-way
 * reconcile guarded saves use, so pending live leaves survive, disjoint
 * committed changes merge in, and only the baseline moves wholesale to the
 * committed subtree.
 */
export function adoptPersistedClaudeCode(
  config: OcxConfig,
  persistedClaudeCode: OcxConfig["claudeCode"],
): void {
  const storedBaseline: ConfigMergeValue = claudeCodeBaseline.has(config)
    ? claudeCodeBaseline.get(config)
    : MISSING_CONFIG_VALUE;
  const merged = reconcileConfigValue(
    storedBaseline === undefined ? MISSING_CONFIG_VALUE : storedBaseline,
    config.claudeCode === undefined ? MISSING_CONFIG_VALUE : config.claudeCode,
    persistedClaudeCode === undefined ? MISSING_CONFIG_VALUE : persistedClaudeCode,
  );
  if (merged === MISSING_CONFIG_VALUE) delete config.claudeCode;
  else config.claudeCode = merged as OcxConfig["claudeCode"];
  const baseline = liveConfigBaseline.get(config);
  if (baseline) baseline.claudeCode = structuredClone(persistedClaudeCode);
  if (claudeCodeBaseline.has(config)) {
    claudeCodeBaseline.set(config, structuredClone(persistedClaudeCode));
  }
}

/**
 * Structural compare of parsed subtrees. NOT `JSON.stringify`: key order must not
 * decide whether a user's hand edit survives.
 */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => deepEqual(item, b[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  // `undefined` values and absent keys are the same thing after a JSON round-trip.
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (left[key] === undefined && right[key] === undefined) continue;
    if (!deepEqual(left[key], right[key])) return false;
  }
  return true;
}

const MISSING_CONFIG_VALUE = Symbol("missing-config-value");
type ConfigMergeValue = unknown | typeof MISSING_CONFIG_VALUE;

function isPlainConfigRecord(value: ConfigMergeValue): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function ownConfigValue(record: Record<string, unknown>, key: string): ConfigMergeValue {
  return Object.hasOwn(record, key) ? record[key] : MISSING_CONFIG_VALUE;
}

function cloneConfigValue(value: ConfigMergeValue): ConfigMergeValue {
  return value === MISSING_CONFIG_VALUE ? value : structuredClone(value);
}

type IndexedCustomModels = {
  order: string[];
  byId: Map<string, Record<string, unknown>>;
};

function indexDisabledModels(value: ConfigMergeValue): { order: string[]; members: Set<string> } | null {
  if (value === MISSING_CONFIG_VALUE) return { order: [], members: new Set() };
  if (!Array.isArray(value)) return null;
  const members = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || members.has(item)) return null;
    members.add(item);
  }
  return { order: value as string[], members };
}

/**
 * Merge disabled-model lists by membership instead of treating the array as one
 * opaque leaf: a slug either side deleted stays deleted (deletion wins over the
 * other side's unchanged retention) while slugs added on either side are kept.
 * Discovery only appends, so live additions are its arrivals; a hand edit that
 * hid or un-hid a model mid-refresh survives the discovery save.
 */
function reconcileDisabledModels(
  baseline: ConfigMergeValue,
  live: ConfigMergeValue,
  persisted: ConfigMergeValue,
): ConfigMergeValue | null {
  const baselineSet = indexDisabledModels(baseline);
  const liveSet = indexDisabledModels(live);
  const persistedSet = indexDisabledModels(persisted);
  if (!baselineSet || !liveSet || !persistedSet) return null;
  const order = [...liveSet.order, ...persistedSet.order.filter(id => !liveSet.members.has(id))];
  const merged: string[] = [];
  for (const id of order) {
    if (baselineSet.members.has(id) && (!liveSet.members.has(id) || !persistedSet.members.has(id))) continue;
    merged.push(id);
  }
  return merged;
}

function indexCustomModels(value: ConfigMergeValue): IndexedCustomModels | null {
  if (!Array.isArray(value)) return null;
  const order: string[] = [];
  const byId = new Map<string, Record<string, unknown>>();
  for (const item of value) {
    if (!isPlainConfigRecord(item) || typeof item.id !== "string" || item.id.length === 0 || byId.has(item.id)) {
      return null;
    }
    order.push(item.id);
    byId.set(item.id, item);
  }
  return { order, byId };
}

/**
 * Merge custom-model rows by their stable id instead of treating the array as
 * one opaque value. A row changed only on disk is adopted, a row changed only
 * in the live config is retained, and disjoint edits to the same row recurse
 * through the normal three-way object merge. A newer persisted row deletion
 * wins over a stale live edit to that row.
 */
function reconcileCustomModels(
  baseline: ConfigMergeValue,
  live: ConfigMergeValue,
  persisted: ConfigMergeValue,
): ConfigMergeValue | null {
  const baselineRows = indexCustomModels(baseline);
  const liveRows = indexCustomModels(live);
  const persistedRows = indexCustomModels(persisted);
  if (!baselineRows || !liveRows || !persistedRows) return null;

  const order = [...liveRows.order, ...persistedRows.order.filter(id => !liveRows.byId.has(id))];
  const merged: Array<Record<string, unknown>> = [];
  for (const id of order) {
    const baselineRow = baselineRows.byId.get(id) ?? MISSING_CONFIG_VALUE;
    const persistedRow = persistedRows.byId.get(id) ?? MISSING_CONFIG_VALUE;
    const row = baselineRow !== MISSING_CONFIG_VALUE && persistedRow === MISSING_CONFIG_VALUE
      ? MISSING_CONFIG_VALUE
      : reconcileConfigValue(
          baselineRow,
          liveRows.byId.get(id) ?? MISSING_CONFIG_VALUE,
          persistedRow,
        );
    if (row !== MISSING_CONFIG_VALUE) merged.push(row as Record<string, unknown>);
  }
  return merged;
}

function reconcileConfigRecord(
  live: Record<string, unknown>,
  baseline: Record<string, unknown>,
  persisted: Record<string, unknown>,
  skippedKeys?: ReadonlySet<string>,
  persistedDeletionsWin = false,
): void {
  const keys = new Set([...Object.keys(baseline), ...Object.keys(live), ...Object.keys(persisted)]);
  for (const key of keys) {
    if (skippedKeys?.has(key)) continue;
    const baselineValue = ownConfigValue(baseline, key);
    const liveValue = ownConfigValue(live, key);
    const persistedValue = ownConfigValue(persisted, key);
    const merged = persistedDeletionsWin
        && baselineValue !== MISSING_CONFIG_VALUE
        && persistedValue === MISSING_CONFIG_VALUE
      ? MISSING_CONFIG_VALUE
      : key === "apiKeys"
        ? reconcileApiKeys(baselineValue === MISSING_CONFIG_VALUE ? undefined : baselineValue,
            liveValue === MISSING_CONFIG_VALUE ? undefined : liveValue,
            persistedValue === MISSING_CONFIG_VALUE ? undefined : persistedValue, reconcileConfigRecord)
          ?? reconcileConfigValue(baselineValue, liveValue, persistedValue)
        : key === "customModels"
        ? reconcileCustomModels(baselineValue, liveValue, persistedValue)
          ?? reconcileConfigValue(baselineValue, liveValue, persistedValue)
        : key === "disabledModels"
          ? reconcileDisabledModels(baselineValue, liveValue, persistedValue)
            ?? reconcileConfigValue(baselineValue, liveValue, persistedValue)
          : reconcileConfigValue(baselineValue, liveValue, persistedValue, key === "providers");
    if (merged === MISSING_CONFIG_VALUE) delete live[key];
    else live[key] = merged;
  }
}

/** Project the provider and selector state that published-snapshot adoption will leave live. */
export function projectPublishedConfigForManagement(config: OcxConfig, persisted: OcxConfig): OcxConfig {
  const projected = structuredClone(config);
  const persistedRecord = persisted as unknown as Record<string, unknown>;
  const persistedForAdoption = { ...persistedRecord };
  if (isPlainConfigRecord(config.providers) && isPlainConfigRecord(persisted.providers)) {
    persistedForAdoption.providers = Object.fromEntries(Object.keys(config.providers)
      .filter(key => Object.hasOwn(persisted.providers, key))
      .map(key => [key, persisted.providers[key]]));
  }
  const baseline = liveConfigBaseline.get(config) ?? config;
  reconcileConfigRecord(
    projected as unknown as Record<string, unknown>,
    baseline as unknown as Record<string, unknown>,
    persistedForAdoption,
    LIVE_TOPOLOGY_KEYS,
  );
  const pendingTopLevelDeletionKeys = pendingConfigDeletionKeys(config);
  for (const key of pendingTopLevelDeletionKeys) delete (projected as unknown as Record<string, unknown>)[key];
  const childDeletions = prepareConfigObjectChildDeletionRebase(config, { materialize: false });
  for (const [key] of childDeletions) {
    const record = projected as unknown as Record<string, unknown>;
    if (!isPlainConfigRecord(record[key])) record[key] = {};
  }
  applyConfigObjectChildDeletions(projected, childDeletions);
  const baselineProviders = (liveConfigBaseline.get(config) ?? config).providers;
  const persistedProviderNames = new Set(Object.keys(persisted.providers ?? {}));
  for (const name of Object.keys(projected.providers ?? {})) {
    if (persistedProviderNames.has(name)) continue;
    if (Object.hasOwn(baselineProviders ?? {}, name)) delete projected.providers[name];
  }
  adoptPersistedCombos(projected, persisted.combos ?? {}, Object.keys(persisted.combos ?? {}));
  return projected;
}

function reconcileConfigValue(
  baseline: ConfigMergeValue,
  live: ConfigMergeValue,
  persisted: ConfigMergeValue,
  persistedChildDeletionsWin = false,
): ConfigMergeValue {
  const liveChanged = !deepEqual(live, baseline);
  const persistedChanged = !deepEqual(persisted, baseline);

  if (!liveChanged) {
    if (live !== MISSING_CONFIG_VALUE && Array.isArray(live) && Array.isArray(persisted)) {
      live.splice(0, live.length, ...structuredClone(persisted));
      return live;
    }
    if (isPlainConfigRecord(live) && isPlainConfigRecord(persisted)) {
      reconcileConfigRecord(
        live,
        isPlainConfigRecord(baseline) ? baseline : {},
        persisted,
      );
      return live;
    }
    return cloneConfigValue(persisted);
  }

  if (!persistedChanged) return live;

  if (isPlainConfigRecord(live)
    && isPlainConfigRecord(persisted)
    && (baseline === MISSING_CONFIG_VALUE || isPlainConfigRecord(baseline))) {
    reconcileConfigRecord(
      live,
      isPlainConfigRecord(baseline) ? baseline : {},
      persisted,
      undefined,
      persistedChildDeletionsWin,
    );
  }
  // Same-leaf conflicts prefer the pending live management mutation.
  return live;
}

/**
 * Reconcile an async OAuth disk commit into the shared live config without erasing
 * management mutations that have not saved yet. The baseline is a normalized disk
 * snapshot from immediately before login; disjoint object edits merge recursively,
 * while same-leaf conflicts prefer live state.
 */
export function reconcileLiveConfigFromDisk(config: OcxConfig, persistedBaseline: OcxConfig): void {
  const diagnostics = readConfigDiagnostics();
  if (diagnostics.source === "fallback") {
    throw new Error(`OAuth config reconciliation failed: ${diagnostics.error ?? "invalid config file"}`);
  }
  const pauseBefore = snapshotAutoPauseFingerprints(config);
  const persisted = diagnostics.config;
  const claudeGuardArmed = claudeCodeBaseline.has(config);
  const pendingLiveClaudeMutation = claudeGuardArmed
    && !deepEqual(config.claudeCode, claudeCodeBaseline.get(config));

  persistedLiveServerBinding.set(config, {
    port: persisted.port,
    ...(persisted.hostname !== undefined ? { hostname: persisted.hostname } : {}),
  });

  const childDeletions = prepareConfigObjectChildDeletionRebase(config);
  reconcileConfigRecord(
    config as unknown as Record<string, unknown>,
    persistedBaseline as unknown as Record<string, unknown>,
    persisted as unknown as Record<string, unknown>,
    new Set([...LIVE_TOPOLOGY_KEYS, ...BATCH_ACCESS_KEYS, ...(claudeGuardArmed ? ["claudeCode"] : [])]),
  );
  // OAuth reads an already committed policy. Advance its baseline with the live value.
  const armed = liveConfigBaseline.get(config);
  if (!hasPendingBatchPolicy(config, armed ?? persistedBaseline)) {
    copyBatchPolicy(config, persisted);
    if (armed) copyBatchPolicy(armed, persisted);
  }
  applyConfigObjectChildDeletions(config, childDeletions);
  const agreed = liveConfigBaseline.get(config);
  if (agreed) advanceAgreedBaseline(agreed as unknown as Record<string, unknown>, config as unknown as Record<string, unknown>, persisted as unknown as Record<string, unknown>,
    new Set([...LIVE_TOPOLOGY_KEYS, ...BATCH_ACCESS_KEYS, "claudeCode", CONFIG_REBASE_PROVENANCE_KEY]));

  if (claudeGuardArmed && !pendingLiveClaudeMutation) {
    if (persisted.claudeCode === undefined) delete config.claudeCode;
    else config.claudeCode = structuredClone(persisted.claudeCode);
    claudeCodeBaseline.set(config, structuredClone(config.claudeCode));
  }
  observeAccountAutoPauseRevisions(config, persisted, pauseBefore);
  // The reconciliation may have adopted a providers.<name>.modelCosts edit made
  // by a cooperating process while the OAuth login was pending; keep the overlay
  // registry (and the usage-cache overlay version) in sync with the live config.
  refreshConfigDerivedRegistries(config);
}

/**
 * Read only schema-valid binding fields from the literal file. Missing fields mean
 * their schema defaults; malformed fields keep the last known persisted value.
 */
function readPersistedServerBinding(
  raw: Record<string, unknown>,
  baseline: PersistedServerBinding,
): PersistedServerBinding {
  const port = raw.port === undefined
    ? 10100
    : (typeof raw.port === "number"
        && Number.isInteger(raw.port)
        && raw.port >= 0
        && raw.port <= 65535
      ? raw.port
      : baseline.port);
  const hostname = raw.hostname === undefined
    ? undefined
    : (typeof raw.hostname === "string" ? raw.hostname : baseline.hostname);
  return { port, ...(hostname !== undefined ? { hostname } : {}) };
}

/** Take a refused edit back out of the live config. Left there, it would fail every later save as well. */
function revertLiveEdit(config: OcxConfig, baseline: Record<string, unknown>, path: readonly (string | number)[]): void {
  const parent = valueAtPath(config, path.slice(0, -1));
  if (!parent || typeof parent !== "object") return;
  const key = String(path.at(-1));
  const before = structuredClone(valueAtPath(baseline, path));
  if (Array.isArray(parent)) {
    const index = parent.findIndex(row => entryId(row) === key);
    if (index >= 0) parent.splice(index, 1, ...(before === undefined ? [] : [before]));
  } else if (before === undefined) delete (parent as Record<string, unknown>)[key];
  else (parent as Record<string, unknown>)[key] = before;
}

/**
 * Where live and file agree, also on a value neither has, that is the common ancestor of every later
 * change. An older baseline would make an adopted value look like an edit, or a missing one like a deletion.
 */
function advanceAgreedBaseline(baseline: Record<string, unknown>, live: Record<string, unknown>, disk: Record<string, unknown>, skipped?: ReadonlySet<string>): void {
  const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
  const own = (value: Record<string, unknown>, key: string): unknown => Object.hasOwn(value, key) ? value[key] : undefined;
  for (const key of new Set([...Object.keys(baseline), ...Object.keys(live), ...Object.keys(disk)])) {
    if (skipped?.has(key)) continue;
    const [before, ours, theirs] = [own(baseline, key), own(live, key), own(disk, key)];
    if (deepEqual(ours, theirs)) {
      if (ours === undefined) delete baseline[key];
      else baseline[key] = structuredClone(ours);
    } else if (record(before) && record(ours) && record(theirs)) advanceAgreedBaseline(before, ours, theirs);
    else if (Array.isArray(before) && Array.isArray(ours) && Array.isArray(theirs)) {
      const ids = new Set([...ours, ...theirs].map(entryId));
      baseline[key] = before.filter(row => entryId(row) === undefined || ids.has(entryId(row)));
      for (const row of baseline[key] as unknown[]) {
        const same = (other: unknown): boolean => entryId(other) === entryId(row);
        const [local, saved] = entryId(row) === undefined ? [] : [ours.find(same), theirs.find(same)];
        if (record(row) && record(local) && record(saved)) advanceAgreedBaseline(row, local, saved);
      }
    }
  }
}

/**
 * Call right after a live config took over what a scoped write committed. Without it, the next live
 * save would take the adopted value for a pending edit, and an absent one for a deletion.
 */
export function rebaseAdoptedKeys(config: OcxConfig, keys: readonly (keyof OcxConfig)[]): void {
  const baseline = liveConfigBaseline.get(config) as Record<string, unknown> | undefined;
  if (!baseline) return;
  for (const key of keys) {
    // A known absent key stays present on both sides, so a value someone adds to the file later is adopted.
    if (config[key] === undefined) (config as unknown as Record<string, unknown>)[key] = undefined;
    baseline[key] = structuredClone(config[key]);
  }
}

/** The same for one value inside nested objects that the baseline has as well. */
export function rebaseAdoptedValue(config: OcxConfig, path: readonly string[], value: unknown): void {
  const key = path.at(-1)!;
  const roots = [liveConfigBaseline.get(config), path[0] === "claudeCode" && claudeCodeBaseline.has(config) ? { claudeCode: claudeCodeBaseline.get(config) } : undefined];
  for (const root of roots) {
    const parent = root && valueAtPath(root, path.slice(0, -1));
    if (!parent || typeof parent !== "object") continue;
    if (value === undefined) delete (parent as Record<string, unknown>)[key];
    else (parent as Record<string, unknown>)[key] = structuredClone(value);
    if (path.length === 1 && root !== roots[0]) claudeCodeBaseline.set(config, structuredClone(value));
  }
}

/** The same for one provider row, or for one field of it. */
export function rebaseAdoptedProvider(config: OcxConfig, name: string, field?: keyof OcxProviderConfig): void {
  const baseline = liveConfigBaseline.get(config);
  if (!baseline) return;
  if (field) {
    const [row, live] = [baseline.providers[name] as unknown as Record<string, unknown> | undefined, config.providers[name]];
    if (!row || !live) return;
    if (live[field] === undefined) delete row[field];
    else row[field] = structuredClone(live[field]);
  } else if (config.providers[name]) baseline.providers[name] = structuredClone(config.providers[name]);
  else delete baseline.providers[name];
}

/**
 * The save entry point for every writer holding a LIVE server config, and for a
 * detached snapshot armed through {@link armDetachedConfigBaseline}. The live
 * policy keeps `hostname`/`port` and disk-only keys out of the merge; a detached
 * snapshot has neither hazard, so it rebases every field against its arming
 * baseline instead.
 *
 * Conflict policy, chosen deliberately:
 * - disk changed, we did not → their hand edit wins;
 * - disk changed AND we changed → disjoint fields are merged, while a same-leaf
 *   conflict keeps the live value;
 * - a provider or custom-model row deleted on disk stays deleted even if stale
 *   live state edited that same row;
 * - file missing/unreadable → save what we have, no throw.
 *
 * Custom-model rows are merged by their stable `id`, and `disabledModels` by
 * member, preserving independent edits and deletions across stale whole-config
 * saves.
 *
 * `claudeTierEdits` are the tiers of `claudeCode.tierModels` this save is about. They are applied to
 * the tiers on disk under the lock, so every other tier keeps its disk value. `null` clears every tier,
 * also one that only a later build knows.
 */
export function saveConfigPreservingClaudeCode(
  config: OcxConfig, claudeTierEdits?: ClaudeTierEdits | null, applyRebasedPoolEdit?: () => void,
): void {
  const pinError = configReasoningPinsConfigError(config);
  if (pinError) throw new Error(pinError);
  assertConfigSavable(config);
  let published = false;
  let written: string | undefined;
  // Decided before the merge below adopts anything: what this writer deleted, and what it ever held.
  const deleted = pendingConfigDeletionKeys(config);
  const armedBaseline = liveConfigBaseline.get(config);
  const writerBaseline = armedBaseline && withLiveTopologyBaseline(config, armedBaseline);
  let removed: Set<string> | undefined;
  const held = armedBaseline && new Set([...Object.keys(armedBaseline), ...Object.keys(config)]);
  const persist = (candidate: OcxConfig): void => {
    const batchError = openaiBatchConfigError(candidate);
    if (batchError) throw new Error(batchError);
    if (modelCostReplacements.has(config)) {
      const validation = validateConfigCandidate(candidate);
      if (!validation.ok) throw new Error(validation.error);
    }
    const changed = persistConfigUnlocked(candidate, { deleted, held, removed, editsChecked: writerBaseline !== undefined, onPublished: bytes => { written = bytes; } });
    published = true;
      if (changed) bumpGenerationForCooperatingConfigWrite();
  };
  const save = () => withConfigMutationLockSync(() => {
    const childDeletions = prepareConfigObjectChildDeletionRebase(config);
    const bindingBaseline = persistedLiveServerBinding.get(config);
    // One authoritative pre-write read feeds both the live-config reconciliation and
    // custom-model deletion migration. A second read could observe different bytes.
    const onDisk = readRawConfigJson(true);
    // Before the merge, which drops what the file no longer holds in readable form. A value equal to the
    // baseline is untouched, as in the merge itself.
    if (writerBaseline && onDisk) {
      removed = removedConfigBlocks(onDisk, writerBaseline, config as unknown as Record<string, unknown>);
      assertReadableConfigEdits(onDisk, config, readQuietly, (path, value) => !Bun.deepEquals(value, valueAtPath(writerBaseline, path)));
    }
    const pauseBefore = snapshotAutoPauseFingerprints(config);
    const baseline = liveConfigBaseline.get(config);
    let diskDeletedKeys = new Set<string>();
    let persistedSnapshot: OcxConfig | undefined;
    let batchFromDisk: OcxConfig | undefined;
    if (baseline && onDisk !== undefined) {
      const persistedDiagnostics = configDiagnosticsFromRaw(JSON.stringify(onDisk));
      if (persistedDiagnostics.source === "file") {
        persistedSnapshot = persistedDiagnostics.config;
        // Capture authoritative disk deletions before reconciliation can restore a key.
        // Live instances retain actual socket identity; detached discovery snapshots
        // own no socket and also merge listener fields and disk-only sections.
        const detached = detachedConfigSnapshots.has(config);
        diskDeletedKeys = configRebaseDeletionKeys(persistedDiagnostics.config);
        // Preserve explicit pending live edits; stale retention is not an edit.
        if (!detached) for (const key of diskDeletedKeys) {
          if (!LIVE_TOPOLOGY_KEYS.has(key) && !deepEqual(
            ownConfigValue(config as unknown as Record<string, unknown>, key),
            ownConfigValue(baseline as unknown as Record<string, unknown>, key))) diskDeletedKeys.delete(key);
        }
        const skipped = detached
          ? new Set(["claudeCode"])
          : new Set([...LIVE_TOPOLOGY_KEYS, "claudeCode", CONFIG_REBASE_PROVENANCE_KEY]);
        for (const key of BATCH_ACCESS_KEYS) skipped.add(key);
        // Account and provider transactions can restore the entire live object on failure.
        // Stage this policy on the projection so neither it nor its baseline advances alone.
        if (!hasPendingBatchPolicy(config, baseline)) batchFromDisk = persistedDiagnostics.config;
        const deletedKeys = new Set([...diskDeletedKeys, ...configRebaseDeletionKeys(config)]);
        if (!detached) {
          const provenanceExists = configHasRebaseProvenance(config) || configHasRebaseProvenance(persistedDiagnostics.config);
          // Without provenance, disk-only keys remain subject to the legacy whole-
          // config write: adopting them could resurrect a deliberate live deletion
          // absent from its baseline (#1462). Provenance makes that intent explicit.
          const rebaseableKeys = new Set([
            ...Object.keys(baseline as unknown as Record<string, unknown>),
            ...Object.keys(config as unknown as Record<string, unknown>),
            ...(provenanceExists
              ? Object.keys(persistedDiagnostics.config as unknown as Record<string, unknown>)
              : []),
            // An absent Reserve value reads as off, so a disk-only value is never left behind.
            ...RESERVE_CAPABILITY_KEYS,
            // The CLI can enable recovery while the server still has no recovery section.
            "compactionRecovery",
            // A later build may have added an engine preference since startup.
            "engine",
            // A cooperating worker can reserve the first idle window after server startup.
            "codexQuotaActivationHolds",
            // The CLI can opt in to Antigravity task delegation while the server still has no agyDelegation section.
            "agyDelegation",
          ]);
          for (const key of Object.keys(persistedDiagnostics.config as unknown as Record<string, unknown>)) {
            if (!rebaseableKeys.has(key)) skipped.add(key);
          }
        }
        reconcileConfigRecord(
          config as unknown as Record<string, unknown>,
          baseline as unknown as Record<string, unknown>,
          persistedDiagnostics.config as unknown as Record<string, unknown>,
          skipped,
        );
        for (const key of deletedKeys) {
          if (batchFromDisk && (key === "openaiBatch" || key === "openaiBatchAccess")) continue;
          if (!detached && LIVE_TOPOLOGY_KEYS.has(key)) continue;
          delete (config as unknown as Record<string, unknown>)[key];
        }
      }
    }
    observeAccountAutoPauseRevisions(config, onDisk ?? config, pauseBefore);
    applyConfigObjectChildDeletions(config, childDeletions);
    // Recursive three-way merging preserves sibling rows; explicit PUT/reset
    // replaces only its model after merging, including absent policy fields.
    applyModelCostRowReplacement(config);
    applyPriceMultiplierReplacement(config);
    // A pool PUT owns only its supplied fields. Apply it after the merge so a null
    // clears even a disk-only value and an omitted sibling keeps its latest value.
    if (applyRebasedPoolEdit) {
      // Only a field restored by this edit supersedes a disk deletion. In particular,
      // live listener bindings retained during reconciliation must stay disk-deleted.
      const absent = [...diskDeletedKeys].filter(key => !Object.hasOwn(config, key));
      applyRebasedPoolEdit();
      for (const key of absent) if (Object.hasOwn(config, key)) diskDeletedKeys.delete(key);
    }
    if (claudeCodeBaseline.has(config)) {
      if (onDisk !== undefined) {
        const baseline = claudeCodeBaseline.get(config);
        const persistedClaudeCode = normalizePersistedClaudeCode(knownConfigBlock(onDisk, "claudeCode"));
        const diskChanged = !deepEqual(persistedClaudeCode, baseline);
        const weChanged = !deepEqual(config.claudeCode, baseline);
        if (diskChanged && !weChanged) {
          config.claudeCode = persistedClaudeCode;
        } else if (diskChanged) {
          config.claudeCode = withLaterClaudeCodeFields(config.claudeCode, baseline, persistedClaudeCode, reconcileConfigRecord);
        }
      }
    }
    if (claudeTierEdits === null) {
      if (config.claudeCode) {
        config.claudeCode = { ...config.claudeCode };
        delete config.claudeCode.tierModels;
      }
    } else if (claudeTierEdits && onDisk !== undefined) {
      const tierModels = applyClaudeTierEdits(normalizePersistedClaudeCode(knownConfigBlock(onDisk, "claudeCode"))?.tierModels, claudeTierEdits);
      config.claudeCode = { ...config.claudeCode, tierModels };
      if (!tierModels) delete config.claudeCode.tierModels;
    }
    const desired = persistedSnapshot && !detachedConfigSnapshots.has(config)
      ? projectLiveTopology(config, persistedSnapshot, reconcileConfigRecord) : config;
    const durableProjection = { ...desired, configRebaseProvenance: projectConfigRebaseProvenance(config).configRebaseProvenance };
    if (batchFromDisk) copyBatchPolicy(durableProjection, batchFromDisk);
    for (const key of diskDeletedKeys) {
      delete (durableProjection as unknown as Record<string, unknown>)[key];
    }
    if (diskDeletedKeys.size) durableProjection.configRebaseProvenance = { version: 1,
      deletedTopLevelKeys: [...new Set([...configRebaseDeletionKeys(durableProjection), ...diskDeletedKeys])].sort() };
    const provenanceProjection = projectConfigRebaseProvenance(durableProjection);
    const projectedConfig = projectPersistedConfigMigrations(
      onDisk,
      durableProjection,
    );
    if (provenanceProjection.configRebaseProvenance === undefined) delete projectedConfig.configRebaseProvenance;
    else projectedConfig.configRebaseProvenance = provenanceProjection.configRebaseProvenance;
    // Telemetry consent is owned by the file (see carryPersistedTelemetry).
    const telemetry = carryPersistedTelemetry(projectedConfig, onDisk as Record<string, unknown> | undefined);
    if (telemetry.carried) adoptPersistedTelemetry(config, telemetry.value);
    const persistedBinding = (bindingBaseline || diskDeletedKeys.has("hostname")) && onDisk
      ? readPersistedServerBinding(onDisk, bindingBaseline ?? { port: config.port, hostname: config.hostname })
      : bindingBaseline;
    if (persistedBinding) {
      const persistedConfig: OcxConfig = { ...projectedConfig, port: persistedBinding.port };
      if (persistedBinding.hostname === undefined) delete persistedConfig.hostname;
      else persistedConfig.hostname = persistedBinding.hostname;
      persist(persistedConfig);
      persistedLiveServerBinding.set(config, persistedBinding);
    } else {
      persist(projectedConfig);
    }
    adoptPersistedConfigMigrations(config, projectedConfig);
    captureLiveTopologyBaseline(config);
    if (claudeCodeBaseline.has(config)) {
      claudeCodeBaseline.set(config, structuredClone(config.claudeCode));
    }
    if (liveConfigBaseline.has(config)) {
      if (batchFromDisk) copyBatchPolicy(config, projectedConfig);
      if (projectedConfig.configRebaseProvenance === undefined) delete config.configRebaseProvenance;
      else config.configRebaseProvenance = structuredClone(projectedConfig.configRebaseProvenance);
      liveConfigBaseline.set(config, structuredClone(projectedConfig));
    }
    clearPendingConfigObjectChildDeletions(config);
    clearPendingConfigTopLevelDeletions(config);
  });
  try {
    save();
  } catch (error) {
    if (!published && writerBaseline && error instanceof ConfigUnreadableBlockError) revertLiveEdit(config, writerBaseline, error.path);
    // Generation/baseline updates and the lock's COMMIT run after publication.
    // They may fail, but the file replacement cannot be undone by a live rollback.
    const failure = published && !(error instanceof ConfigWritePublishedError) ? new ConfigWritePublishedError(error) : error;
    if (failure instanceof ConfigWritePublishedError && written !== undefined) rememberPublishedBytes(failure, written);
    throw failure;
  }
}
