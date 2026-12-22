import { hasOrdinaryNativeOpenAiRow } from "./control-plane";
import { isCodexControlPlaneModel } from "../control-plane-models";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { atomicWriteFile, expandUserPath, getConfigDir, websocketsEnabled } from "../../config";
import { CODEX_CONFIG_PATH, CODEX_MODELS_CACHE_PATH, DEFAULT_CATALOG_PATH, readRootTomlString, resolveCodexConfigPath } from "../paths";
import { clearModelCache, DEFAULT_MODEL_CACHE_TTL_MS, getFreshCached, getStaleCached, isModelsFetchCoolingDown, markModelsFetchFailure, setCached } from "../model-cache";
import { buildModelsRequest, resolveModelsAuthToken } from "../../oauth";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import { exportDefaultReasoningEffort, exportReasoningEfforts } from "../../clients/config-export/reasoning-metadata";
import { modelInList } from "../../types";
import { canonicalizeListedReasoningLevels, CODEX_REASONING_LEVELS, codexEffortRank, configuredReasoningEfforts, isNewReasoningLevel, keepReasoningLevels, modelRecordValue, type CodexReasoningLevel } from "../../reasoning-effort";
import { getModelMetadata, getModelMetadataCaseInsensitive, listModelMetadata, resolveMetadataProvider } from "../../generated/model-metadata";
import { enrichProviderFromRegistry, shouldCaseFoldMetadataModelId } from "../../providers/derive";
import { getProviderRegistryEntry } from "../../providers/registry";
import { applyProviderContextCap, providerContextCap, resolveUnknownRoutedContextWindow } from "../../providers/context-cap";
import { clampAutoCompactTokenLimit } from "../../providers/auto-compact-budget";
import { routedSlug, slugEquals, slugsEquivalent } from "../../providers/slug-codec";
import { CODEX_GPT5_IDENTITY_LINE } from "../../adapters/identity";
import { filterCursorConfiguredModelsByLiveDiscovery } from "../../adapters/cursor/discovery";
import { fetchCursorUsableModels } from "../../adapters/cursor/live-models";
import { isCanonicalOpenAiForwardProvider, OPENAI_API_PROVIDER_ID, OPENAI_CODEX_PROVIDER_ID } from "../../providers/openai-tiers";
import {
  COMBO_NAMESPACE,
  comboModelId,
  getCombo,
  listComboIds,
  targetKey,
} from "../../combos";
import type { NormalizedComboConfig } from "../../combos/types";
import { providerDestinationResolvedError } from "../../lib/destination-policy";
import { redactSecretString, redactUserPath } from "../../lib/redact";
import upstreamModelsSnapshot from "../data/upstream-models.json";


import { generatedModelMetadata, readCatalog, readCodexCatalogPath } from "./parsing";
import type { CatalogModel, RawEntry } from "./parsing";
import { UPSTREAM_NATIVE_ENTRIES } from "./metadata";
import { nativeModelSupportsPersistent, repairPersistentLevel } from "./persistent-reasoning";
import { applyConfiguredUltraFast, clearComboServiceTiers } from "./configured-tiers";
import { nativeOpenAiCapabilitySourceSlug, SELF_DESCRIBED_NATIVE_OPENAI_MODELS, NATIVE_GPT63_ASTRA_MODEL, NATIVE_RESERVE_MODEL } from "./native-models";
import { isReserveCatalogProjection } from "./reserve";
import { loadBundledCatalogObservation } from "./bundled";
import type { BundledCatalogDeps, ReadonlyRawCatalog } from "./bundled";
import {
  codexVersionSupportsCustomEfforts,
  codexVersionSupportsPersistent,
  formatClampLogLines,
  formatRuntimeLogLine,
  displayCodexRuntimePath,
  persistEffortClamp,
  resolveAndPersistCodexRuntime,
  getCodexRuntimeSnapshot,
  UNCLAMPABLE_REASONING_EFFORTS,
  type EffortClampDiagnostic,
} from "../runtime";

export function nativeEffortClamp(slug: string, effort: string | undefined): string | null {
  if (!effort) return null;
  if (slug.includes("/")) return null; // routed models map efforts in their adapters
  if (effort === "persistent" || effort === "disabled") {
    if (nativeModelSupportsPersistent(slug)) return effort === "persistent" ? "disabled" : null;
    return nativeEffortClamp(slug, "max") ?? "max";
  }
  // `ultra` is a client-facing catalog choice (max reasoning plus proactive delegation) that
  // codex-rs converts to `max` before any request (core/src/client.rs
  // `reasoning_effort_for_request`). The ChatGPT backend rejects it with HTTP 400 even for a
  // model whose pinned ladder lists it (#7590), so it is never a native wire value: fold it to
  // `max`, then clamp `max` like a direct selection.
  const wire = effort === "ultra" ? "max" : effort;
  const entry = UPSTREAM_NATIVE_ENTRIES.get(slug);
  const levels = Array.isArray(entry?.supported_reasoning_levels)
    ? entry.supported_reasoning_levels as Array<{ effort?: string }>
    : [];
  if (levels.length === 0) {
    if (wire !== "max") return null;
    // No row to read. Discovered and configured natives have one, so this is a model nothing has
    // described yet, or a retired slug a client still asks for. Every GPT-5.6 or newer row
    // upstream ships lists a real max rung, so a newer id keeps it: folding it to xhigh would
    // silently weaken a model released after this build. Older ids (gpt-5.5, gpt-5.4) really
    // stop at xhigh, where the ChatGPT backend error names exactly none..xhigh.
    if (!isGpt56NativeSlug(slug) && !isMaxRungGeneration(slug)) return "xhigh";
    return effort === wire ? null : wire;
  }
  const supported = levels.flatMap(l => typeof l.effort === "string" ? [l.effort] : []);
  if (supported.includes(wire)) return effort === wire ? null : wire;
  const rank = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
  const requestedRank = rank.indexOf(wire);
  if (requestedRank < 0) return null;
  const available = supported.filter(e => rank.includes(e)).sort((a, b) => rank.indexOf(a) - rank.indexOf(b));
  return available.filter(e => rank.indexOf(e) <= requestedRank).at(-1) ?? available[0] ?? null;
}

/** `gpt-<major>[.<minor>]` at 5.6 or later. Unversioned and look-alike ids (gpt-4o, gpt-60b) are not. */
function isMaxRungGeneration(slug: string): boolean {
  const version = /^gpt-(\d{1,2})(?:\.(\d{1,2}))?(?:-|$)/.exec(slug);
  if (!version) return false;
  const major = Number(version[1]);
  return major > 5 || (major === 5 && Number(version[2] ?? 0) >= 6);
}

export function shouldApplyNativeEffortClamp(
  providerName: string,
  provider: OcxProviderConfig,
  requestedModelId: string,
): boolean {
  return !requestedModelId.includes("/")
    && providerName === OPENAI_CODEX_PROVIDER_ID
    && isCanonicalOpenAiForwardProvider(provider);
}

export interface CatalogModelLadder {
  readonly efforts: string[];
  readonly defaultEffort?: string;
}

/** Each slug's reasoning ladder and default as the written Codex catalog offers them. */
export function catalogModelLadders(slugs: readonly string[]): Map<string, CatalogModelLadder> {
  const out = new Map<string, CatalogModelLadder>();
  if (slugs.length === 0) return out;
  const catalog = readCatalog(readCodexCatalogPath());
  if (!catalog) return out;
  for (const entry of catalog.models ?? []) {
    if (typeof entry.slug !== "string") continue;
    // Tolerate raw legacy config slugs (`provider/vendor/model`) against the
    // Codex-facing encoded catalog slug (`provider/vendor-model`).
    const callerSlug = slugs.find(s => slugsEquivalent(s, entry.slug as string));
    if (callerSlug === undefined) continue;
    const levels = Array.isArray(entry.supported_reasoning_levels)
      ? entry.supported_reasoning_levels as Array<{ effort?: string }>
      : [];
    const efforts = levels.flatMap(l => typeof l.effort === "string" ? [l.effort] : []);
    if (efforts.length === 0) continue;
    const defaultEffort = typeof entry.default_reasoning_level === "string" && efforts.includes(entry.default_reasoning_level)
      ? entry.default_reasoning_level
      : undefined;
    out.set(callerSlug, defaultEffort === undefined ? { efforts } : { efforts, defaultEffort });
  }
  return out;
}

export function catalogModelEfforts(slugs: readonly string[]): Map<string, string[]> {
  return new Map([...catalogModelLadders(slugs)].map(([slug, ladder]) => [slug, ladder.efforts]));
}

export function catalogEntryEfforts(entry: RawEntry): string[] {
  const levels = Array.isArray(entry.supported_reasoning_levels)
    ? entry.supported_reasoning_levels as Array<{ effort?: string }>
    : [];
  return levels.flatMap(level => typeof level.effort === "string" ? [level.effort] : []);
}

export const ROUTED_REASONING_LEVELS = [...CODEX_REASONING_LEVELS];

export function applyCatalogModelMetadata(entry: RawEntry, model?: CatalogModel, exactCombo = false): void {
  if (!model) return;
  applyClientReasoningCapabilities(entry, model);
  if (model.agyThoughtLevels) {
    entry.opencodex_acp_thought_levels = true;
    if (!model.defaultReasoningEffort) delete entry.default_reasoning_level;
  } else {
    delete entry.opencodex_acp_thought_levels;
  }
  if (model.supportsThinkingToggle === true && model.supportsReasoningEffort === false
    && Array.isArray(entry.supported_reasoning_levels)) {
    entry.supported_reasoning_levels = entry.supported_reasoning_levels.map(level => ({
      ...level, description: level.effort === "none" ? "Thinking off" : "Thinking on",
    }));
  }
  // This marker survives strict catalog normalization and lets sync distinguish a stale
  // bare combo alias from a genuine native model row.
  if (model.provider === COMBO_NAMESPACE) entry.owned_by = model.owned_by ?? COMBO_NAMESPACE;
  // displayName is DISPLAY-ONLY: it relabels the picker row but never touches the routing
  // slug, alias, or provider. deriveEntry already stamped the slug as display_name; a
  // configured displayName overrides just the label. Custom-model inputs reject `/`; combos
  // validate their bounded display label independently. Natives never reach here (no CatalogModel),
  // so genuine upstream marketing names are preserved untouched.
  const displayName = typeof model.displayName === "string" ? model.displayName.trim() : "";
  if (displayName) entry.display_name = displayName;
  const resolvedContext = typeof model.contextWindow === "number" && model.contextWindow > 0
    ? model.contextWindow
    : (model.contextCap !== undefined ? resolveUnknownRoutedContextWindow(model.contextCap) : undefined);
  if (typeof resolvedContext === "number" && resolvedContext > 0) {
    entry.context_window = resolvedContext;
    entry.max_context_window = resolvedContext;
    entry.auto_compact_token_limit = clampAutoCompactTokenLimit(
      resolvedContext,
      model.maxInputTokens,
      model.autoCompactTokenLimit,
    );
  } else if (
    typeof entry.context_window === "number"
    && entry.context_window > 0
    && typeof model.maxInputTokens === "number"
    && model.maxInputTokens > 0
  ) {
    // A conservative routed fallback is not evidence for applying the optional soft policy,
    // but a measured/configured input ceiling is still a hard bound. Compact before that
    // ceiling even when the provider supplied no authoritative context window.
    entry.auto_compact_token_limit = clampAutoCompactTokenLimit(
      entry.context_window,
      model.maxInputTokens,
    );
  }
  if (Array.isArray(model.inputModalities) && model.inputModalities.length > 0) {
    entry.input_modalities = model.inputModalities;
  }
  if (typeof model.supportsVerbosity === "boolean") {
    entry.support_verbosity = model.supportsVerbosity;
  }
  if (typeof model.supportsReasoningSummaries === "boolean") {
    entry.supports_reasoning_summaries = model.supportsReasoningSummaries;
  }
  if (exactCombo) clearComboServiceTiers(entry);
  if (model.supportsServiceTier === true) {
    const eligibleRoutedFlex = model.supportsFlexTier === true
      && model.provider !== COMBO_NAMESPACE && model.nativeAlias !== true;
    const nativeFast = model.codexForwardNativeCapabilityAlias && Array.isArray(entry.service_tiers)
      ? entry.service_tiers.find(tier => tier?.id === "priority")
      : undefined;
    entry.default_service_tier = null;
    entry.service_tiers = [{
      id: "priority",
      name: "Fast",
      description: exactCombo ? "Increased speed and usage" : model.fastTierDescription ?? nativeFast?.description ?? "1.5x speed, increased usage",
    }, ...(eligibleRoutedFlex ? [{
      id: "flex",
      name: "Flex",
      description: "Capacity-dependent processing; availability and latency may vary",
    }] : [])];
    entry.additional_speed_tiers = eligibleRoutedFlex ? ["fast", "flex"] : ["fast"];
  }
  if (exactCombo && model.supportsUltraFastTier === true) {
    entry.default_service_tier = null;
    applyConfiguredUltraFast(entry, undefined, true, false);
  }
  stampCapabilityProvenance(entry, model);
}

/**
 * Record which capability values a real source actually asserted (#1796).
 *
 * `ensureStrictCatalogFields` fills `context_window` and `input_modalities` with
 * compatibility defaults so Codex's strict parser accepts the file, which means
 * an entry ALWAYS carries both and their presence proves nothing. Routing has to
 * tell "the provider said text-only" apart from "nobody said anything", so it
 * reads this block and never the entry itself ("unknown is not zero",
 * src/routing/capability.ts).
 *
 * Two real sources exist and both are consulted here, in the same precedence the
 * writers use (`applyCatalogMetadata` runs first, the model's own fields
 * overwrite it): the `CatalogModel` and the generated jawcode metadata table.
 * Vendor-ID fallback windows are estimates for client budgets, recorded separately rather
 * than promoted to serving-provider assertions.
 * Reading only the model would silently drop every provider whose capabilities
 * live in that table.
 */
function stampCapabilityProvenance(entry: RawEntry, model: CatalogModel): void {
  // Virtual combo rows are synthesized from last-resort defaults (a generic 128k
  // context and a `["text"]` modality), so their values are placeholders rather
  // than assertions. Stamping them would reintroduce the exact false-evidence
  // defect this block exists to prevent.
  if (model.provider === COMBO_NAMESPACE) return;

  const meta = generatedModelMetadata(model.provider, model.id);
  const metaContext = typeof meta?.contextWindow === "number" && meta.contextWindow > 0
    // The generated context is capped before it reaches the entry, so provenance
    // must apply the same cap or routing would advertise a window the cap refused.
    ? applyProviderContextCap(meta.contextWindow, model.contextCap) ?? meta.contextWindow
    : undefined;
  const contextWindow = typeof model.contextWindow === "number" && model.contextWindow > 0
    ? model.contextWindow
    : metaContext;
  const inputModalities = Array.isArray(model.inputModalities) && model.inputModalities.length > 0
    ? model.inputModalities
    : (Array.isArray(meta?.input) && meta.input.length > 0 ? meta.input : undefined);

  entry.opencodex_capability_provenance = {
    provider: model.provider,
    model_id: model.id,
    ...(contextWindow !== undefined && !model.contextWindowInference ? { context_window: contextWindow } : {}),
    ...(model.contextWindowInference ? { inferred_context_window: contextWindow, context_window_inference: { ...model.contextWindowInference } } : {}),
    ...(inputModalities !== undefined ? { input_modalities: [...inputModalities] } : {}),
    ...(Array.isArray(model.capabilities) && model.capabilities.length > 0
      ? { capabilities: [...model.capabilities] }
      : {}),
  };
}

/** Project explicit independent capabilities only at Codex's effort-enum boundary. */
function applyClientReasoningCapabilities(entry: RawEntry, model: CatalogModel): void {
  // Positive effort support can be inferred from a legacy ladder. It does not classify
  // independent controls or opt that model out of the existing max/ultra synthesis.
  if (model.supportsThinkingToggle === undefined && model.supportsReasoningEffort !== false
    && model.supportsReasoning !== false) return;
  // The gate on Codex's version comes later, for all levels at once.
  const efforts = exportReasoningEfforts(model, canonicalizeListedReasoningLevels);
  if (efforts === undefined && model.supportsReasoningEffort === undefined) {
    // A negative toggle declaration says nothing about an unknown effort capability.
    const legacy = catalogEntryEfforts(entry).filter(effort => effort !== "none");
    applyReasoningLevels(entry, legacy, typeof entry.default_reasoning_level === "string" ? entry.default_reasoning_level : undefined, true);
    return;
  }
  const declaredDefault = exportDefaultReasoningEffort(model, canonicalizeListedReasoningLevels);
  applyReasoningLevels(entry, efforts ?? [], declaredDefault, true);
  if (model.supportsThinkingToggle === true && declaredDefault === undefined) {
    delete entry.default_reasoning_level;
  }
}

export function applyReasoningLevels(
  entry: RawEntry,
  effortsOverride?: string[],
  defaultOverride?: string,
  preserveExact = false,
  suppressSyntheticMax = false,
): void {
  let efforts = keepReasoningLevels(effortsOverride) ?? ROUTED_REASONING_LEVELS.map(l => l.effort);
  // Mock top tiers (user decision 260709): reasoning-capable routed models advertise `max`
  // even when the provider ladder stops lower, unless the model opts out of that synthesis.
  // Subagent spawns pass `max` DIRECTLY
  // (no ultra->max client conversion) and codex-rs validates it by catalog membership,
  // so a missing max rung hard-fails spawn_agent effort overrides. The wire stays honest:
  // routed adapters clamp via clampToSupportedCodexEffort and natives via
  // nativeEffortClamp (max -> the model's real top rung). A `none`-only ladder is NOT
  // reasoning-capable, so it must not grow synthetic top rungs.
  if (!preserveExact && efforts.length > 0 && efforts.some(effort => effort !== "none" && effort !== "minimal")) {
    const additions: string[] = [];
    if (!suppressSyntheticMax && !efforts.includes("max")) additions.push("max");
    if (!efforts.includes("ultra")) additions.push("ultra");
    if (additions.length > 0) efforts = keepReasoningLevels([...efforts, ...additions]) ?? efforts;
  }
  const byEffort = new Map(
    (Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels : [])
      .map((l: { effort?: string }) => [l.effort, l]),
  );
  entry.supported_reasoning_levels = efforts.map(effort => {
    const native = byEffort.get(effort);
    if (native) return native;
    // Description lookup uses the FULL ladder so an opt-in effort outside the routed default
    // (e.g. "ultra") still renders its canonical description.
    return CODEX_REASONING_LEVELS.find(l => l.effort === effort) ?? { effort, description: `${effort} reasoning` };
  });
  if (efforts.length === 0) {
    delete entry.default_reasoning_level;
    return;
  }
  entry.default_reasoning_level = defaultOverride && efforts.includes(defaultOverride)
    ? defaultOverride
    : suppressSyntheticMax && defaultOverride === "max"
      ? clampedDefaultEffort(defaultOverride, efforts)
      : efforts.includes("medium") ? "medium" : efforts.includes("high") ? "high"
        // Sentinels never become the implicit default when real rungs are declared.
        : efforts.find(effort => effort !== "none" && effort !== "minimal") ?? efforts[0];
}

/**
 * Native slugs entitled to the full GPT-5.6-era ladder (low..ultra, with max restored).
 *
 * The name is historical: membership is about the LADDER, not the model generation. `gpt-6-astra`
 * qualifies because upstream ships it with the same six rungs
 * (`supported_reasoning_levels` low/medium/high/xhigh/max/ultra, #42607). It used to qualify only
 * as a side effect of borrowing Sol's capability source; once it became self-described that
 * accident disappeared, and the sync path's else-branch
 * (`applyReasoningLevels(entry, ["low","medium","high","xhigh"])`) would have truncated the
 * shipped ladder, silently dropping `max` and `ultra`.
 *
 * Membership means "new-ladder native: keep the pinned ladder, never synthesize old-ladder top
 * rungs" — NOT "advertise ultra". Returning false for a self-described row would be worse, not
 * safer: every false branch (`finishUpstreamNativeEntry`, the persisted-row path in
 * build-entries) calls `ensureUltraReasoningLevel`, which would hand `ultra` to `gpt-6-luna`.
 * Whether `ultra` is added is decided separately by `nativeLadderIncludesUltra`.
 *
 * A capability alias of a self-described row qualifies through its source (`gpt-6-astra-minor`
 * borrows `gpt-6-astra`), the same way Daybreak Blue qualifies through `gpt-5.6-sol`.
 */
export function isGpt56NativeSlug(slug: string): boolean {
  if (slug.includes("/")) return false;
  const sourceSlug = nativeOpenAiCapabilitySourceSlug(slug);
  if (SELF_DESCRIBED_NATIVE_OPENAI_MODELS.has(sourceSlug)) return true;
  return sourceSlug.startsWith("gpt-5.6-");
}

/**
 * Whether a new-ladder native may advertise `ultra`.
 *
 * GPT-5.6 keeps its historical behaviour (always advertised; the wire clamp maps it down). A
 * self-described GPT-6 row answers from its OWN pinned ladder, or its source's for an alias:
 * the 2026-09-23 roster probe (`/backend-api/codex/models?client_version=0.155.0`) ships
 * `gpt-6-sol` with low..ultra but `gpt-6-luna` with low..max, and advertising a rung upstream
 * never listed would let a subagent spawn request an effort the model does not have.
 */
export function nativeLadderIncludesUltra(slug: string): boolean {
  const sourceSlug = nativeOpenAiCapabilitySourceSlug(slug);
  if (!SELF_DESCRIBED_NATIVE_OPENAI_MODELS.has(sourceSlug)) return true;
  const levels = UPSTREAM_NATIVE_ENTRIES.get(sourceSlug)?.supported_reasoning_levels;
  return Array.isArray(levels)
    && (levels as Array<{ effort?: string }>).some(level => level?.effort === "ultra");
}

export function ensureGpt56ReasoningLevels(entry: RawEntry): void {
  const levels = Array.isArray(entry.supported_reasoning_levels)
    ? entry.supported_reasoning_levels as Array<Partial<CodexReasoningLevel>>
    : [];
  const out = [...levels];
  // max is a real native rung on the 5.6 family — always restored. ultra is advertised unless
  // the slug's pinned ladder (or its source's) stops short of it, as gpt-6-luna's does.
  const wanted = typeof entry.slug === "string" && !nativeLadderIncludesUltra(entry.slug)
    ? ["max"]
    : ["max", "ultra"];
  for (const effort of wanted) {
    if (out.some(level => level.effort === effort)) continue;
    out.push(CODEX_REASONING_LEVELS.find(level => level.effort === effort)
      ?? { effort, description: `${effort} reasoning` });
  }
  entry.supported_reasoning_levels = out;
}

export function ensureUltraReasoningLevel(entry: RawEntry): void {
  const levels = Array.isArray(entry.supported_reasoning_levels)
    ? entry.supported_reasoning_levels as Array<Partial<CodexReasoningLevel>>
    : [];
  if (levels.length === 0) return;
  const wanted = ["max", "ultra"];
  for (const effort of wanted) {
    if (levels.some(level => level.effort === effort)) continue;
    levels.push(
      CODEX_REASONING_LEVELS.find(level => level.effort === effort)
        ?? { effort, description: `${effort} reasoning` },
    );
  }
  entry.supported_reasoning_levels = levels;
}

/** Derive the installed Codex effort vocabulary from the observed bundle and its runtime. */
export function supportedCodexReasoningEffortsFromObservedCatalog(
  catalog: ReadonlyRawCatalog | null,
  version: string | null = null,
): ReadonlySet<string> | null {
  if (!catalog) return null;
  const efforts = new Set<string>();
  for (const model of catalog.models ?? []) {
    if (typeof model.slug !== "string" || model.slug.includes("/")) continue;
    const levels = Array.isArray(model.supported_reasoning_levels) ? model.supported_reasoning_levels : [];
    for (const level of levels) {
      const effort = (level as { effort?: unknown })?.effort;
      if (typeof effort === "string") efforts.add(effort);
    }
    if (typeof model.default_reasoning_level === "string") efforts.add(model.default_reasoning_level);
  }
  if (!efforts.size) return null;
  if (codexVersionSupportsPersistent(version)) efforts.add("persistent");
  return efforts;
}

export function codexSupportedReasoningEfforts(deps: BundledCatalogDeps = {}): ReadonlySet<string> | null {
  const { observedCatalog, observedVersion } = deps.observedCatalog !== undefined ? deps : loadBundledCatalogObservation(deps);
  return supportedCodexReasoningEffortsFromObservedCatalog(observedCatalog ?? null, observedVersion);
}

export function clampedDefaultEffort(original: string, surviving: readonly string[]): string {
  if (surviving.length === 0) return "medium";
  const ranked = [...surviving]
    .map(effort => ({ effort, rank: codexEffortRank(effort) }))
    .sort((a, b) => a.rank - b.rank);
  const originalRank = codexEffortRank(original);
  const atOrBelow = ranked.filter(item => item.rank >= 0 && item.rank <= originalRank);
  return (atOrBelow.at(-1) ?? ranked[0]!).effort;
}

function requiresExactReserveEfforts(entry: RawEntry): boolean {
  return entry.slug === NATIVE_RESERVE_MODEL || isReserveCatalogProjection(entry);
}

export function clampEntryToCodexSupportedEfforts(
  entry: RawEntry,
  supported: ReadonlySet<string> | null,
  version: string | null = null,
): void {
  if (!supported) return;
  // Codex's own reviewer row keeps the known levels it came with. A new one, left over from a newer
  // Codex, would stop an older one from loading the whole file (#10031).
  const controlPlane = isCodexControlPlaneModel(entry.slug);
  if (controlPlane && !namesNewLevel(entry)) return;
  // Codex 0.138.0 and newer read level names they do not know (#10031).
  const usable = (effort: string): boolean => supported.has(effort) || (controlPlane && EVERY_KNOWN_EFFORT.has(effort))
    || (isNewReasoningLevel(effort) && codexVersionSupportsCustomEfforts(version));
  const levels = Array.isArray(entry.supported_reasoning_levels)
    ? entry.supported_reasoning_levels as Array<{ effort?: string }>
    : null;
  if (levels && levels.length > 0) {
    // A rung survives when the observed runtime offers it OR when it is one of the rungs the
    // clamp no longer removes (max/ultra, per the unconditional-emission ruling): CLI versions
    // that genuinely lack them are out of support, and hiding them from current clients costs
    // more than it buys. Hub admission is a different question and stays fail-closed in
    // `catalogEffortCompatibility` below.
    const kept = levels.filter(level => typeof level?.effort === "string"
      && (usable(level.effort) || UNCLAMPABLE_REASONING_EFFORTS.has(level.effort)));
    repairPersistentLevel(entry, supported, kept);
    if (requiresExactReserveEfforts(entry) || entry.opencodex_acp_thought_levels === true) {
      entry.supported_reasoning_levels = kept;
      if (kept.length === 0) {
        // The list-level clamp removes this incompatible row; never invent another ladder.
        delete entry.default_reasoning_level;
      } else if ((entry.opencodex_acp_thought_levels !== true || typeof entry.default_reasoning_level === "string")
        && !kept.some(level => level.effort === entry.default_reasoning_level)) {
        entry.default_reasoning_level = clampedDefaultEffort(
          typeof entry.default_reasoning_level === "string" ? entry.default_reasoning_level : "",
          kept.map(level => level.effort!),
        );
      }
      return;
    }
    entry.supported_reasoning_levels = kept.length > 0
      ? kept
      : CODEX_REASONING_LEVELS
        .filter(level => level.effort === "low" || level.effort === "medium" || level.effort === "high")
        .map(level => ({ ...level }));
  }
  const currentDefault = entry.default_reasoning_level;
  const surviving = (Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels : [])
    .flatMap(level => typeof (level as { effort?: string })?.effort === "string"
      ? [(level as { effort: string }).effort]
      : []);
  // An exempt default survives only when the surviving ladder actually advertises it;
  // otherwise the row would name a default the client cannot select (review: PR #4257).
  if (typeof currentDefault === "string"
    && !usable(currentDefault)) {
    const exemptAndAdvertised = UNCLAMPABLE_REASONING_EFFORTS.has(currentDefault)
      && surviving.includes(currentDefault);
    if (!exemptAndAdvertised) {
      entry.default_reasoning_level = clampedDefaultEffort(currentDefault, surviving);
    }
  }
}

export interface ObservedCatalogEffortClamp {
  readonly removedEfforts: readonly string[];
  readonly affectedModels: readonly string[];
}

export interface CatalogEffortCompatibility {
  readonly compatible: boolean;
  readonly unsupportedEfforts: readonly string[];
  readonly affectedModels: readonly string[];
}

// These parser-valid sentinels do not appear in native model ladders, so absence from an
// observed bundled catalog is not evidence that the selected Codex runtime rejects them.
const CODEX_PARSER_SENTINEL_EFFORTS = new Set(["none", "minimal"]);

/**
 * Report which reasoning efforts in a catalog the local Codex runtime would reject, without
 * changing anything.
 *
 * The clamp above is mutate-and-continue, which is right when this process owns the file it
 * is about to write. A catalog downloaded from a hub is checked first and never changed silently
 * (#4207). Codex 0.138.0 and newer read any nonempty level name, so only older or unknown versions
 * are held to the observed ladder. `supported` of null means the runtime ladder could not be
 * observed, which is not evidence of incompatibility, so nothing is reported.
 */
export function catalogEffortCompatibility(
  models: readonly RawEntry[],
  supported: ReadonlySet<string> | null,
  version: string | null = null,
): CatalogEffortCompatibility {
  if (!supported) return { compatible: true, unsupportedEfforts: [], affectedModels: [] };
  const unsupported = new Set<string>();
  const affected: string[] = [];
  for (const entry of models) {
    // "persistent" is in the observed ladder whenever this runtime can use it. Older versions only
    // read it as a name, so the custom-level rule does not cover it.
    const accepts = (effort: string): boolean => effort.length > 0 && (supported.has(effort)
      || CODEX_PARSER_SENTINEL_EFFORTS.has(effort)
      || (effort !== "persistent" && codexVersionSupportsCustomEfforts(version)));
    // Codex cannot read a level without a name either, so it counts as an empty one.
    const nameOf = (value: unknown): string => typeof value === "string" ? value : "";
    // The list itself is required: without one, Codex rejects the whole file.
    const listed = Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels as unknown[] : [null];
    const rejected = listed.map(level => nameOf((level as { effort?: unknown } | null)?.effort)).filter(effort => !accepts(effort));
    const fallback = entry.default_reasoning_level != null && !accepts(nameOf(entry.default_reasoning_level))
      ? [nameOf(entry.default_reasoning_level)]
      : [];
    if (rejected.length === 0 && fallback.length === 0) continue;
    for (const effort of [...rejected, ...fallback]) unsupported.add(effort);
    if (typeof entry.slug === "string") affected.push(entry.slug);
  }
  return {
    compatible: unsupported.size === 0,
    unsupportedEfforts: [...unsupported].sort(),
    affectedModels: affected,
  };
}

/** Stands in for the levels of a Codex that could not be asked: only names that are new to OpenCodex are in doubt. */
export const EVERY_KNOWN_EFFORT: ReadonlySet<string> = new Set([...CODEX_REASONING_LEVELS.map(level => level.effort), "none", "minimal", "persistent"]);

export function namesNewLevel(entry: RawEntry): boolean {
  const levels: unknown[] = Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels : [];
  return isNewReasoningLevel(entry.default_reasoning_level)
    || levels.some(level => isNewReasoningLevel((level as { effort?: unknown } | null)?.effort));
}

/** Apply an already-observed runtime ladder without probing, logging, or writing diagnostics. */
export function clampCatalogModelsToObservedCodexSupport(
  models: RawEntry[],
  supported: ReadonlySet<string> | null,
  version: string | null = null,
): ObservedCatalogEffortClamp {
  // Without an observation only new names are in question: a Codex older than 0.138.0 cannot load a
  // catalog that has one, so an unknown version gets none (#10031). Everything else stays as it is.
  if (!supported && (codexVersionSupportsCustomEfforts(version) || !models.some(namesNewLevel))) return { removedEfforts: [], affectedModels: [] };

  const removed = new Set<string>();
  const affected: string[] = [];
  let omittedRow = false;
  for (let index = 0; index < models.length;) {
    const entry = models[index]!;
    if (!supported && !namesNewLevel(entry)) { index += 1; continue; }
    const hadLadder = Array.isArray(entry.supported_reasoning_levels) && entry.supported_reasoning_levels.length > 0;
    const before = new Set(
      (Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels : [])
        .flatMap(level => typeof (level as { effort?: string })?.effort === "string"
          ? [(level as { effort: string }).effort]
          : []),
    );
    const beforeDefault = typeof entry.default_reasoning_level === "string"
      ? entry.default_reasoning_level
      : null;
    clampEntryToCodexSupportedEfforts(entry, supported ?? EVERY_KNOWN_EFFORT, version);
    const after = new Set(
      (Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels : [])
        .flatMap(level => typeof (level as { effort?: string })?.effort === "string"
          ? [(level as { effort: string }).effort]
          : []),
    );
    const afterDefault = typeof entry.default_reasoning_level === "string"
      ? entry.default_reasoning_level
      : null;
    const lost = [...before].filter(effort => !after.has(effort));
    const defaultClamped = Boolean(beforeDefault && beforeDefault !== afterDefault);
    const omitted = requiresExactReserveEfforts(entry) && hadLadder && after.size === 0;
    if (lost.length > 0 || defaultClamped || omitted) {
      for (const effort of lost) removed.add(effort);
      // An orphaned exempt default (ultra with no ultra rung in the ladder) is repaired for
      // coherence, but nothing was removed from the offering — do not name it in the diagnostic.
      if (defaultClamped && beforeDefault && !UNCLAMPABLE_REASONING_EFFORTS.has(beforeDefault)) {
        removed.add(beforeDefault);
      }
      if (typeof entry.slug === "string") affected.push(entry.slug);
    }
    omittedRow ||= omitted;
    if (omitted) models.splice(index, 1);
    else index += 1;
  }

  // Only Reserve rows are currently omitted above; ordinary natives keep a fallback ladder.
  // Also repair a persisted orphan so a removed Reserve can never leave a reviewer behind.
  if ((supported || omittedRow) && !hasOrdinaryNativeOpenAiRow(models)) {
    for (let index = models.length - 1; index >= 0; index -= 1) {
      if (isCodexControlPlaneModel(models[index]!.slug)) models.splice(index, 1);
    }
  }

  return {
    removedEfforts: [...removed].sort(),
    affectedModels: affected,
  };
}

export function clampCatalogModelsToCodexSupport(models: RawEntry[], deps: BundledCatalogDeps = {}): RawEntry[] {
  const observation = deps.observedCatalog !== undefined ? deps : loadBundledCatalogObservation(deps);
  const supported = codexSupportedReasoningEfforts(observation);
  if (!supported) {
    if (!deps.commandCandidates) persistEffortClamp(null, { configDir: deps.configDir });
    clampCatalogModelsToObservedCodexSupport(models, null, observation.observedVersion ?? null);
    return models;
  }
  const clamp = clampCatalogModelsToObservedCodexSupport(models, supported, observation.observedVersion ?? null);

  let runtimePath = "codex";
  let runtimeVersion: string | null = null;
  if (deps.observedCatalog !== undefined && !deps.commandCandidates) {
    const snapshot = getCodexRuntimeSnapshot();
    runtimePath = snapshot.runtime.command;
    runtimeVersion = deps.observedVersion !== undefined ? deps.observedVersion : snapshot.runtime.version;
  } else if (!deps.commandCandidates) {
    try {
      const resolved = resolveAndPersistCodexRuntime({
        execFileSync: deps.execFileSync,
        configDir: deps.configDir,
        env: deps.env,
        platform: deps.platform,
        existsSync: deps.existsSync,
        readFileSync: deps.readFileSync,
        now: deps.now,
        discoverAlternatives: deps.discoverAlternatives,
      });
      runtimePath = resolved.runtime.command;
      runtimeVersion = resolved.runtime.version;
      process.stderr.write(`${formatRuntimeLogLine(resolved.runtime)}\n`);
      if (resolved.persistError) {
        console.warn(`[opencodex] Codex runtime selection could not be persisted; a later sync may pick a different binary.`);
      }
      if (
        resolved.replacedConfigured
        && resolved.replacedConfigured.from.command !== resolved.runtime.command
      ) {
        console.warn(`[opencodex] Preferred Codex runtime is unavailable.`);
        console.warn(
          `[opencodex] Falling back from ${displayCodexRuntimePath(resolved.replacedConfigured.from.command)} to ${displayCodexRuntimePath(runtimePath)}.`,
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const redacted = redactUserPath(redactSecretString(message)).slice(0, 200);
      console.warn(`[opencodex] Codex runtime resolve failed during catalog clamp: ${redacted}`);
    }
  }

  if (clamp.removedEfforts.length > 0) {
    const diagnostic: EffortClampDiagnostic = {
      runtimePath,
      runtimeVersion,
      removedEfforts: [...clamp.removedEfforts],
      affectedModels: [...clamp.affectedModels],
    };
    const changed = deps.commandCandidates ? true : persistEffortClamp(diagnostic, { configDir: deps.configDir });
    if (changed) for (const line of formatClampLogLines(diagnostic)) console.warn(line);
    deps.onEffortClamp?.(diagnostic);
  } else if (!deps.commandCandidates) {
    persistEffortClamp(null, { configDir: deps.configDir });
  }

  return models;
}
