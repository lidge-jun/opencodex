import type { VendorContextInference } from "./vendor-context";
import type { MultiAgentMode, MultiAgentModelMode } from "../../types/multi-agent";
export type { MultiAgentMode } from "../../types/multi-agent";
import { multiAgentModelModeMatcher } from "../../config/multi-agent-surface";
import { retainedNativeInheritanceTemplate } from "./native-template";
export { findSupportedNativeTemplate } from "./native-template";
import { isCodexControlPlaneModel } from "../control-plane-models";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { atomicWriteFile, getConfigDir, loadConfig, ultraFastTierEnabled, websocketsEnabled } from "../../config";
import {
  activeCodexConfigPath,
  activeCodexModelsCachePath,
  isDefaultCatalogPath,
  readCodexCatalogPath,
  readRootTomlString,
} from "../paths";
import { clearModelCache, DEFAULT_MODEL_CACHE_TTL_MS, getFreshCached, getStaleCached, isModelsFetchCoolingDown, markModelsFetchFailure, setCached } from "../model-cache";
import { buildModelsRequest, resolveModelsAuthToken } from "../../oauth";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import { modelInList } from "../../types";
import { CODEX_REASONING_LEVELS, codexEffortRank, configuredReasoningEfforts, modelRecordValue, sanitizeCodexReasoningEfforts } from "../../reasoning-effort";
import { getModelMetadata, getModelMetadataCaseInsensitive, listModelMetadata, resolveMetadataProvider } from "../../generated/model-metadata";
import { enrichProviderFromRegistry, shouldCaseFoldMetadataModelId } from "../../providers/derive";
import { getProviderRegistryEntry } from "../../providers/registry";
import { applyProviderContextCap, providerContextCap } from "../../providers/context-cap";
import { encodeRoutedModelId, routedSlug, slugEquals, slugsEquivalent } from "../../providers/slug-codec";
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
import { redactSecretString } from "../../lib/redact";
import upstreamModelsSnapshot from "../data/upstream-models.json";


import { NATIVE_OPENAI_CONTEXT_OVERRIDES, SUPPORTED_NATIVE_OPENAI_SLUGS, UPSTREAM_NATIVE_ENTRIES, hasNativeOpenAiCapabilityMetadata, nativeMultiAgentVersion, nativeOpenAiAutoCompactTokenLimit, nativeOpenAiConfiguredContextLimit, nativeOpenAiContextWindow, nativeOpenAiMaxInputTokens, type NativeContextLimitsInput } from "./metadata";
import { clampAutoCompactTokenLimit } from "../../providers/auto-compact-budget";
import { trustedAccountBoundNativeCatalogSlug } from "./account-models";
import { CODEX_NATIVE_ALIAS_CATALOG_KIND } from "./kinds";
import { hasComboRoutedOriginMarker, hasOcxRoutedAuthorship } from "./ownership";
import { NATIVE_GPT6_ASTRA_MODEL } from "./native-models";
import { recordOwnedConfigPath } from "../../lib/config-ownership";

export function legacyCatalogBackupPath(): string {
  return join(getConfigDir(), "catalog-backup.json");
}

export function catalogBackupPathFor(catalogPath: string): string {
  const normalized = process.platform === "win32" ? resolve(catalogPath).toLowerCase() : resolve(catalogPath);
  const id = createHash("sha256").update(normalized).digest("hex").slice(0, 16);
  return join(getConfigDir(), `catalog-backup-${id}.json`);
}

/**
 * Active-home path resolution now lives in `../paths`, next to the constants it
 * falls back to. It is re-exported here so existing importers keep working; new
 * code that only needs a path should import from `../paths` directly.
 */
export {
  samePath,
  activeCodexHome,
  activeCodexConfigPath,
  activeDefaultCatalogPath,
  activeCodexModelsCachePath,
  resolveActiveCodexConfigPath,
  isDefaultCatalogPath,
  readCodexCatalogPath,
  readCodexCatalogPathForHome,
} from "../paths";

/** Stable nonsemantic ownership marker for rows projected from config.customModels. */
export const CODEX_CUSTOM_MODEL_CATALOG_KIND = "custom-model-v1";
/** A formerly ambiguous slug was authoritatively observed as an ordinary provider row. */
export const CODEX_PROVIDER_MODEL_CATALOG_KIND = "provider-model-v1";

export interface CatalogModel {
  id: string;
  provider: string;
  /** Canonical or configured short alias for the provider segment. */
  providerAlias?: string | null;
  /** Public Codex-facing slug override (used by combo aliases). */
  alias?: string;
  /** Explicit combo takeover of a bare OpenAI-native catalog id. */
  nativeAlias?: boolean;
  /**
   * Display-only Codex catalog `display_name` override. Relabels the picker row ONLY — it never
   * affects the routing slug, alias-collision order, native marketing-name precedence, or provider
   * behavior. When unset, the entry falls back to its Codex-facing slug (the historical behavior).
   * Native upstream entries (e.g. gpt-5.6-sol → "GPT-5.6-Sol") come from the pinned snapshot path
   * which carries no CatalogModel, so a configured displayName can never override a native name.
   */
  displayName?: string;
  /**
   * Display-only Codex catalog `description` override, honored for combo rows only (#7229).
   * Unset keeps the generated "Routed via opencodex → …" text; a set value stamps the row with
   * the ownership marker in ./ownership so removal and template selection still recognize it.
   */
  description?: string;
  owned_by?: string;
  agyThoughtLevels?: import("../../adapters/agy-acp/options").AgyThoughtLevels;
  reasoningEfforts?: string[];
  supportsReasoning?: boolean;
  supportsThinkingToggle?: boolean;
  supportsReasoningEffort?: boolean;
  defaultThinkingEnabled?: boolean;
  /** Exact CCA family evidence, retained through the in-memory discovery cache. */
  antigravityEffortWireModelIds?: Partial<Record<"low" | "medium" | "high", string>>;
  /** Suppress only catalog synthesis of a missing max rung; provider-declared max survives. */
  suppressSyntheticMax?: boolean;
  defaultReasoningEffort?: string;
  contextWindow?: number;
  /** Bundled fallback only; never a serving-provider capability assertion. */
  contextWindowInference?: VendorContextInference;
  maxInputTokens?: number;
  /** Model-scoped output-token ceiling; omitted when no authoritative value is known. */
  maxOutputTokens?: number;
  /** Soft client compaction threshold; hard context/input limits remain authoritative. */
  autoCompactTokenLimit?: number;
  contextCap?: number;
  contextCapped?: boolean;
  inputModalities?: string[];
  /** Provider opted into parallel tool calls (OcxProviderConfig.parallelToolCalls). */
  parallelToolCalls?: boolean;
  /**
   * This routed row is an explicitly configured account-native alias on the canonical ChatGPT
   * forward provider. It may inherit pinned native Codex metadata without changing its wire id.
   */
  codexForwardNativeCapabilityAlias?: boolean;
  /** Whether Codex may send Responses text.verbosity for this routed model. */
  supportsVerbosity?: boolean;
  /** Whether this exact routed model has a verified OpenAI-compatible service tier. */
  supportsServiceTier?: boolean;
  /** Captured eligible service-tier wire explicitly maps ultrafast to ultrafast. */
  supportsUltraFastTier?: boolean;
  /** Explicitly verified exact Flex wire and foreign caller-tier forwarding on this route. */
  supportsFlexTier?: boolean;
  /** Optional provider-specific copy for the advertised Fast tier. */
  fastTierDescription?: string;
  supportsReasoningSummaries?: boolean;
  /**
   * Codex tool calling mode for this routed model.
   * "code_mode_only" (default) sets entry.tool_mode = "code_mode_only".
   * "shell" leaves tool_mode unset so Codex declares top-level shell tools (exec_command).
   */
  codexToolMode?: "code_mode_only" | "shell";
  /** Normalized upstream capability names retained for management/API consumers (#485 follow-up). */
  capabilities?: string[];
  /**
   * This row is listed but cannot currently serve a request (#1711). Today the only value is
   * "no_credit", set when every usable target has positive quota-exhaustion evidence.
   *
   * It is NOT visibility. The row stays `visibility: "list"` on purpose: the issue explicitly
   * rejects hiding, and Codex Desktop only understands "list" and "hide" anyway, so hiding would
   * be the one outcome the reporter asked not to have. An OpenCodex-aware consumer greys the
   * entry; the native picker ignores the field, which is the honest limit of what a custom
   * catalog field can do.
   */
  quotaInactiveReason?: "no_credit";
  /**
   * Discovered per-token cost class for this routed model (#3666). "free" means the provider's
   * own /models row reported a numeric zero for BOTH the prompt and the completion rate;
   * "paid" means at least one rate is above zero. ABSENT means unknown — the provider published
   * no usable pair, or this row never came from a models API at all.
   *
   * Fail closed: a partial, non-numeric, or negative rate leaves the field absent, never "free",
   * because showing a paid model under a Free filter costs the user money while hiding a free
   * one costs a click. This is a management/Dashboard projection only — deriveEntry never
   * serializes it into the Codex catalog, and it never affects routing or visibility.
   */
  pricingStatus?: "free" | "paid";
  /** OpenCodex-only catalog ownership marker; Codex ignores the serialized extension field. */
  catalogKind?: typeof CODEX_CUSTOM_MODEL_CATALOG_KIND | typeof CODEX_PROVIDER_MODEL_CATALOG_KIND;
}

export type RawEntry = Record<string, unknown>;

export type RawCatalog = { models?: RawEntry[]; [k: string]: unknown };

export const JAWCODE_CATALOG_AUGMENT_PROVIDERS = new Set(["opencode-go", "deepseek"]);

export const ROUTED_MODEL_COMPATIBILITY_EXCLUSIONS = new Set([
  // Issue #82: Zen Go /models advertises HY3, but Console Go rejects it as outside the lite list.
  "opencode-go/hy3-preview",
  // Issue #2330: OpenCode Go models absent from current documentation or returning terminal HTTP 400 errors.
  "opencode-go/mimo-v2-omni",
  "opencode-go/mimo-v2-pro",
  /*
   * These third-party exclusions originated in the superseded V4 Pro retirement plan.
   * First-party service continues (api-docs.deepseek.com/updates/); these gateway routes
   * remain excluded pending provider-specific verification. Live discovery can reintroduce
   * a model removed from a static registry, so these exclusions act on the routed catalog.
   */
  "opencode-go/deepseek-v4-pro",
  "command-code/deepseek-deepseek-v4-pro",
  "commandcode/deepseek-deepseek-v4-pro",
  "orcarouter/deepseek-deepseek-v4-pro",
  "cline-pass/cline-pass-deepseek-v4-pro",
  "baseten/deepseek-ai-DeepSeek-V4-Pro",
  "digitalocean/deepseek-v4-pro",
  "qoder/DeepSeek-V4-Pro",
  "codebuddy/deepseek-v4-pro",
]);

export function isRoutedModelCompatibilityExcluded(slug: string): boolean {
  return ROUTED_MODEL_COMPATIBILITY_EXCLUSIONS.has(slug);
}

export const MEDIA_GEN_FAMILIES = [
  "dall-e", "dalle", "imagen", "sora", "veo", "flux", "kling",
  "seedance", "hailuo", "stable-diffusion", "sdxl", "midjourney",
];

export const MEDIA_GEN_ID_RE = new RegExp(
  `(?:^|[/_-])(?:image|video)(?:[/_-]|$)|(?:^|[/_-])(?:${MEDIA_GEN_FAMILIES.join("|")})(?:[/_-]|$|\\d)`,
  "i",
);

export function isMediaGenerationModelId(id: string): boolean {
  return MEDIA_GEN_ID_RE.test(id);
}

/** OpenAI fine-tune IDs have the form ft:<base>:<organization>:<suffix>:<id>. */
function openAiBaseModelId(id: string): string {
  return id.startsWith("ft:") ? id.slice(3).split(":", 1)[0]! : id;
}

/** OpenAI lists dedicated endpoint models alongside models that accept Responses requests. */
export function isOpenAiResponsesCatalogModel(id: string): boolean {
  const base = openAiBaseModelId(id);
  if (!base || isMediaGenerationModelId(base)) return false;
  if (/^(?:text-embedding|(?:text|omni)-moderation|whisper|tts|gpt-(?:audio|realtime|live|transcribe|translate)|csam-classifier)(?:-|$)/i.test(base)) return false;
  if (/^gpt-4o(?:-mini)?-(?:transcribe|tts|audio|realtime|search-preview)(?:-|$)/i.test(base)) return false;
  return !/^(?:(?:text-)?(?:ada|babbage|curie|davinci)|gpt-3[.]5-turbo-instruct|gpt-5-search-api)(?:-|$)/i.test(base);
}

/**
 * Gemini image-capable chat models produce inline images within text responses
 * via the Responses API. Explicit allowlist only — a broad `/gemini/ && /image/`
 * heuristic resurrects standalone media-gen IDs (e.g. gemini-3-pro-image).
 */
const GEMINI_IMAGE_CHAT_MODEL_IDS = new Set([
  "gemini-3.1-flash-image",
  "gemini-2.0-flash-preview-image-generation",
  "gemini-3-pro-image-preview",
]);

function isGeminiImageChatModel(id: string): boolean {
  return GEMINI_IMAGE_CHAT_MODEL_IDS.has(id);
}

export function shouldExposeRoutedModel(model: CatalogModel): boolean {
  if (isRoutedModelCompatibilityExcluded(`${model.provider}/${model.id}`)) return false;
  if (isGeminiImageChatModel(model.id)) return true;
  return !isMediaGenerationModelId(model.provider === OPENAI_API_PROVIDER_ID ? openAiBaseModelId(model.id) : model.id);
}

/**
 * Read the configured auto-review model from the root of Codex's config.toml (issue #1225).
 * Stamped onto catalog entries as `auto_review_model_override` during sync so the auto-review
 * subagent uses the operator's chosen model across catalog regenerations.
 */
export function readConfiguredAutoReviewModel(): string | null {
  try {
    const configPath = activeCodexConfigPath();
    if (existsSync(configPath)) {
      const toml = readFileSync(configPath, "utf-8");
      return readRootTomlString(toml, "auto_review_model");
    }
  } catch { /* ignore */ }
  return null;
}

/**
 * Read the root `model` pin from Codex's config.toml (issue #4646).
 *
 * Codex starts every new session on this id, and nothing in opencodex checks that the id is one
 * the proxy actually exposes: the pin lives in Codex's config, while exposure is decided here by
 * `disabledModels`, provider `selectedModels`, and account entitlements. When the two disagree
 * every turn fails and no surface says why, which is what the `ocx doctor` section added for
 * #4646 reports.
 *
 * Read-only, and deliberately the same shape and the same swallow-and-return-null error policy as
 * `readConfiguredAutoReviewModel` above: a diagnostic must degrade to "unknown" on an unreadable
 * or absent config rather than throw out of the surface that called it.
 */
export function readConfiguredDefaultModel(): string | null {
  try {
    const configPath = activeCodexConfigPath();
    if (existsSync(configPath)) {
      const toml = readFileSync(configPath, "utf-8");
      return readRootTomlString(toml, "model");
    }
  } catch { /* ignore */ }
  return null;
}

export function parseCatalogJson(raw: string): RawCatalog | null {
  try {
    const cat = JSON.parse(raw);
    return (cat && Array.isArray(cat.models)) ? cat : null;
  } catch { return null; }
}

export function readCatalog(path: string): RawCatalog | null {
  try {
    if (!existsSync(path)) return null;
    return parseCatalogJson(readFileSync(path, "utf-8"));
  } catch { return null; }
}

const CATALOG_SNAPSHOT_CACHE_MAX = 4;
type CatalogSnapshot = Readonly<{ models?: readonly Readonly<RawEntry>[]; [key: string]: unknown }>;
const catalogSnapshotCache = new Map<string, { fingerprint: string; catalog: CatalogSnapshot }>();

/**
 * Read a frozen Codex catalog once per unchanged stat fingerprint (bounded to 4 paths).
 */
export function readCatalogSnapshot(path: string): CatalogSnapshot | null {
  try {
    const st = statSync(path, { bigint: true });
    const fingerprint = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
    const cached = catalogSnapshotCache.get(path);
    if (cached && cached.fingerprint === fingerprint) return cached.catalog;
    const catalog = parseCatalogJson(readFileSync(path, "utf-8"));
    if (!catalog) {
      catalogSnapshotCache.delete(path);
      return null;
    }
    const pending: object[] = [catalog];
    while (pending.length > 0) {
      const value = Object.freeze(pending.pop()!);
      for (const field of Object.values(value)) {
        if (field !== null && typeof field === "object") pending.push(field);
      }
    }
    if (!catalogSnapshotCache.has(path) && catalogSnapshotCache.size >= CATALOG_SNAPSHOT_CACHE_MAX) {
      const oldest = catalogSnapshotCache.keys().next().value;
      if (oldest !== undefined) catalogSnapshotCache.delete(oldest);
    }
    catalogSnapshotCache.set(path, { fingerprint, catalog });
    return catalog;
  } catch {
    catalogSnapshotCache.delete(path);
    return null;
  }
}

/** Test-only seam to drop cached parsed catalog snapshots between isolated runs. */
export function resetCatalogSnapshotCacheForTests(): void {
  catalogSnapshotCache.clear();
}

export function findNativeTemplate(catalog: RawCatalog | null): RawEntry | null {
  return catalog?.models?.find(
    m => typeof m.slug === "string"
      && !m.slug.includes("/")
      && "base_instructions" in m
      && m.opencodex_catalog_kind !== CODEX_NATIVE_ALIAS_CATALOG_KIND
      && m.owned_by !== COMBO_NAMESPACE
      && !hasOcxRoutedAuthorship(m),
  ) ?? retainedNativeInheritanceTemplate(catalog);
}

/** Does this row already carry an `ultrafast` tier the operator put there themselves? */
/**
 * Read the opt-in from the live config, ONCE per catalog build.
 *
 * `deriveEntry` and its call sites are pure `RawEntry -> RawEntry` transforms with no
 * config parameter, so the flag is resolved here rather than threaded through all of them.
 * It is memoized because `normalizeRoutedCatalogEntry` runs per entry in a sync loop, and
 * `loadConfig()` chmods the config dir, hardens three secrets, reads the file and runs a
 * full Zod parse — doing that once per catalog row would be a real cost for one boolean.
 * Callers holding a config still pass `opts.ultraFastTier` explicitly, which bypasses this
 * entirely and is what the tests do. A read failure means OFF, matching `.catch(false)`.
 */
let ultraFastOptInCache: { value: boolean; at: number } | null = null;
const ULTRA_FAST_OPT_IN_TTL_MS = 5_000;

function ultraFastTierOptIn(): boolean {
  const now = Date.now();
  if (ultraFastOptInCache && now - ultraFastOptInCache.at < ULTRA_FAST_OPT_IN_TTL_MS) {
    return ultraFastOptInCache.value;
  }
  let value = false;
  try {
    value = ultraFastTierEnabled(loadConfig());
  } catch {
    value = false;
  }
  ultraFastOptInCache = { value, at: now };
  return value;
}

/** Test seam: drop the memoized opt-in so a config change is observed immediately. */
export function resetUltraFastTierOptInCache(): void {
  ultraFastOptInCache = null;
}

function entryDeclaresUltraFast(entry: RawEntry): boolean {
  const tiers = entry.service_tiers;
  const declaredInTiers = Array.isArray(tiers) && tiers.some(tier => (
    !!tier && typeof tier === "object" && "id" in tier
    && String((tier as { id?: unknown }).id).trim().toLowerCase() === "ultrafast"
  ));
  const speeds = entry.additional_speed_tiers;
  const declaredInSpeeds = Array.isArray(speeds) && speeds.some(speed => (
    typeof speed === "string" && speed.trim().toLowerCase() === "ultrafast"
  ));
  return declaredInTiers || declaredInSpeeds;
}

/**
 * Keep the operator's `ultrafast` and drop everything else.
 *
 * A routed row must not inherit the native template's `priority` tier, which is the whole
 * reason this strip exists. Preserving the supplied tier without this narrowing would
 * smuggle Fast onto third-party providers under an unrelated flag.
 */
function retainOnlyUltraFastTier(entry: RawEntry): void {
  const tiers = entry.service_tiers;
  const keptTiers = Array.isArray(tiers)
    ? tiers.filter(tier => (
      !!tier && typeof tier === "object" && "id" in tier
      && String((tier as { id?: unknown }).id).trim().toLowerCase() === "ultrafast"
    ))
    : [];
  if (keptTiers.length > 0) entry.service_tiers = keptTiers;
  else delete entry.service_tiers;

  const speeds = entry.additional_speed_tiers;
  const keptSpeeds = Array.isArray(speeds)
    ? speeds.filter(speed => typeof speed === "string" && speed.trim().toLowerCase() === "ultrafast")
    : [];
  if (keptSpeeds.length > 0) entry.additional_speed_tiers = keptSpeeds;
  else delete entry.additional_speed_tiers;

  // A default of `priority` on a row that now only offers ultrafast would name a tier the
  // row no longer carries.
  if (String(entry.service_tier ?? "").trim().toLowerCase() !== "ultrafast") delete entry.service_tier;
  if (String(entry.default_service_tier ?? "").trim().toLowerCase() !== "ultrafast") {
    delete entry.default_service_tier;
  }
}

export function normalizeServiceTiers(entry: RawEntry): RawEntry {
  // Repair only the old built-in Astra speed copy on persisted native/account rows.
  // A custom description (and every other field) remains user-owned.
  const nativeSlug = trustedAccountBoundNativeCatalogSlug(entry) ?? entry.slug;
  if (nativeSlug === NATIVE_GPT6_ASTRA_MODEL && Array.isArray(entry.service_tiers)) {
    entry.service_tiers = entry.service_tiers.map(tier =>
      tier && typeof tier === "object" && tier.id === "priority"
        && tier.description === "1.5x speed, increased usage"
        ? { ...tier, description: "2x speed, increased usage" } : tier,
    );
  }
  // Codex stores the user-facing config spelling as "fast", but the catalog/request
  // service tier id is "priority" in current codex-rs. Keep legacy catalogs working.
  if (entry.service_tier === "fast") entry.service_tier = "priority";
  if (Array.isArray(entry.service_tiers)) {
    entry.service_tiers = entry.service_tiers.map(tier => {
      if (tier && typeof tier === "object" && "id" in tier && tier.id === "fast") {
        return { ...tier, id: "priority" };
      }
      return tier;
    });
  }
  return entry;
}

export function ensureAutoCompactTokenLimit(entry: RawEntry): RawEntry {
  if (
    typeof entry.context_window === "number"
    && entry.context_window > 0
    && typeof entry.auto_compact_token_limit !== "number"
  ) {
    entry.auto_compact_token_limit = Math.floor(entry.context_window * 0.9);
  }
  return entry;
}

export function isNativeOpenAiEntry(entry: RawEntry): boolean {
  return typeof entry.slug === "string" && !entry.slug.includes("/");
}

/**
 * Narrow any already-resolved native window by the user levers.
 *
 * Used for the fields the accessors do not own (`max_context_window`, and preserved rows
 * that carry no static override). The advertised maximum may exceed the default window.
 */
function narrowNativeMaxContextWindow(
  slug: string,
  value: number | undefined,
  limits?: NativeContextLimitsInput,
): number | undefined {
  if (typeof value !== "number" || value <= 0) return value;
  return applyProviderContextCap(value, nativeOpenAiConfiguredContextLimit(slug, limits));
}

export function applyNativeOpenAiContextOverride(entry: RawEntry, limits?: NativeContextLimitsInput): void {
  const nativeSlug = trustedAccountBoundNativeCatalogSlug(entry)
    ?? (isNativeOpenAiEntry(entry) ? entry.slug as string : undefined);
  if (!nativeSlug) return;
  const override = NATIVE_OPENAI_CONTEXT_OVERRIDES[nativeSlug];
  // Captured before any override/cap rewrites the row: a retained compaction threshold only
  // describes the window it arrived with.
  const incomingContextWindow = typeof entry.context_window === "number" ? entry.context_window : undefined;
  if (override) {
    // Read the effective values through the accessors rather than re-deriving them from the
    // static table: this function used to apply only the provider cap, so a per-model window
    // the dashboard had already accepted was silently written back at full width here.
    if (typeof override.contextWindow === "number") {
      const contextWindow = nativeOpenAiContextWindow(nativeSlug, limits) ?? override.contextWindow;
      entry.context_window = contextWindow;
    }
    if (typeof override.maxContextWindow === "number") {
      const maxContextWindow = narrowNativeMaxContextWindow(nativeSlug, override.maxContextWindow, limits);
      entry.max_context_window = maxContextWindow;
    }
  }
  // providerContextCaps.openai is a ceiling for native OpenAI rows regardless of where the
  // advertised window came from (#1430): preserved rows without a hardcoded override
  // must stay under the cap too, and auto-compaction follows the capped window.
  // The per-model window narrows the same rows for the same reason.
  const currentContext = typeof entry.context_window === "number" ? entry.context_window : undefined;
  const cappedContext = narrowNativeMaxContextWindow(nativeSlug, currentContext, limits);
  if (cappedContext !== currentContext && typeof cappedContext === "number") {
    entry.context_window = cappedContext;
  }
  const currentMax = typeof entry.max_context_window === "number" ? entry.max_context_window : undefined;
  const cappedMax = narrowNativeMaxContextWindow(nativeSlug, currentMax, limits);
  if (cappedMax !== currentMax) {
    entry.max_context_window = cappedMax;
  }
  const effectiveContext = typeof entry.context_window === "number" && entry.context_window > 0
    ? entry.context_window
    : undefined;
  if (effectiveContext !== undefined) {
    const derivedAutoCompactTokenLimit = nativeOpenAiAutoCompactTokenLimit(nativeSlug, limits);
    // Only trust a retained threshold that still describes THIS window. When sync corrects the
    // window, the old number is an artifact of the old one: a 115_200 limit retained from a
    // 128k row would pin a corrected 272k model to 42% of its real window and compact every
    // long turn early. Lower-is-policy still holds whenever the window is unchanged.
    const retainedDescribesCurrentContext = incomingContextWindow === undefined
      || incomingContextWindow === effectiveContext;
    const retainedAutoCompactTokenLimit = retainedDescribesCurrentContext
      && isNativeOpenAiEntry(entry)
      && typeof entry.auto_compact_token_limit === "number"
      && Number.isSafeInteger(entry.auto_compact_token_limit)
      && entry.auto_compact_token_limit > 0
      ? entry.auto_compact_token_limit
      : undefined;
    // A smaller threshold retained from Codex is policy evidence too. Configuration may
    // lower it further, but catalog sync must never replace it with a larger default.
    const loweringAutoCompactTokenLimit = retainedAutoCompactTokenLimit === undefined
      ? derivedAutoCompactTokenLimit
      : derivedAutoCompactTokenLimit === undefined
        ? retainedAutoCompactTokenLimit
        : Math.min(retainedAutoCompactTokenLimit, derivedAutoCompactTokenLimit);
    entry.auto_compact_token_limit = clampAutoCompactTokenLimit(
      effectiveContext,
      nativeOpenAiMaxInputTokens(nativeSlug, limits) ?? override?.maxInputTokens,
      loweringAutoCompactTokenLimit,
    );
  }
}

/** Normalize a row for Codex's catalog parser, stripping native eligibility from routed rows unless explicitly preserved. */
export function ensureStrictCatalogFields(
  entry: RawEntry,
  options: { preserveExactInputModalities?: boolean; isRouted?: boolean; preserveNativeAccessPrograms?: boolean } = {},
): RawEntry {
  if (entry.shell_type === "default" || entry.shell_type === "local" || entry.shell_type === "shell_command") {
    entry.shell_type = "unified_exec";
  }
  if (typeof entry.node_repl_disabled !== "boolean") entry.node_repl_disabled = false;
  if (typeof entry.node_repl_auto_review_required !== "boolean") entry.node_repl_auto_review_required = false;
  if (typeof entry.include_plugin_usage_instructions !== "boolean") entry.include_plugin_usage_instructions = false;
  if (typeof entry.include_apps_usage_instructions !== "boolean") entry.include_apps_usage_instructions = true;
  if (typeof entry.supports_reasoning_summaries !== "boolean") entry.supports_reasoning_summaries = false;
  if (typeof entry.default_reasoning_summary !== "string") entry.default_reasoning_summary = "none";
  if (typeof entry.support_verbosity !== "boolean") entry.support_verbosity = true;
  // A row that has declared it does NOT support verbosity must not also ship a default for the
  // control it just disowned: Codex seeds its picker from `default_verbosity`, so leaving the
  // strict-fields fallback in place re-creates the dead toggle the explicit opt-out removed.
  // Scoped to an explicit `false`, so rows that never declare a capability keep the default.
  if (entry.support_verbosity === false) delete entry.default_verbosity;
  else if (typeof entry.default_verbosity !== "string") entry.default_verbosity = "low";
  if (typeof entry.apply_patch_tool_type !== "string") entry.apply_patch_tool_type = "freeform";
  if (!entry.truncation_policy || typeof entry.truncation_policy !== "object" || Array.isArray(entry.truncation_policy)) {
    entry.truncation_policy = { mode: "tokens", limit: 10000 };
  }
  if (typeof entry.supports_parallel_tool_calls !== "boolean") entry.supports_parallel_tool_calls = true;
  if (typeof entry.supports_image_detail_original !== "boolean") entry.supports_image_detail_original = false;
  if (!Array.isArray(entry.experimental_supported_tools)) entry.experimental_supported_tools = [];
  if (!Array.isArray(entry.input_modalities) && !options.preserveExactInputModalities) {
    entry.input_modalities = ["text"];
  }
  // Codex parses `input_modalities` as a closed enum. One out-of-enum value (zenmux advertises
  // "video") makes its config loader reject the entire catalog, which takes down plugins, apps and
  // MCP servers — not just that model. Normalize at the single point every entry passes through,
  // because provider metadata, jawcode metadata and effort sync each write this field.
  if (Array.isArray(entry.input_modalities)) {
    const accepted = entry.input_modalities.filter(value =>
      value === "text" || value === "image" || value === "audio");
    // Never leave it empty: an entry with no modality at all is worse than a text-only one.
    entry.input_modalities = accepted.length > 0 ? accepted : ["text"];
  }
  const contextWindow = typeof entry.context_window === "number" && entry.context_window > 0 ? entry.context_window : 128000;
  entry.context_window = contextWindow;
  if (
    typeof entry.max_context_window !== "number"
    || entry.max_context_window <= 0
    || ((options.isRouted === true || (!isNativeOpenAiEntry(entry)
      && trustedAccountBoundNativeCatalogSlug(entry) === undefined)) && entry.max_context_window > contextWindow)
  ) {
    entry.max_context_window = contextWindow;
  }
  if (typeof entry.effective_context_window_percent !== "number") entry.effective_context_window_percent = 95;
  // Unknown compatibility is not an incompatibility marker. Codex compares hashes only
  // when both turns supply one; a synthetic value forces native/routed switches to compact
  // even below the token limit. Keep authoritative strings and represent unknown as null.
  if (typeof entry.comp_hash !== "string") entry.comp_hash = null;
  // Routed rows must not carry NATIVE eligibility metadata. `deriveEntry` deep-clones a
  // native template and deletes a fixed denylist, so these eligibility fields survive onto rows backed
  // by unrelated provider credentials — advertising ChatGPT plan eligibility for a model
  // that never touches a ChatGPT account (#2813).
  //
  // This lives here rather than only in `normalizeRoutedCatalogEntry` because that runs on
  // freshly derived rows only. Degraded-provider and foreign routed rows are preserved
  // from disk and reach the merge through this function alone, so sanitizing there would
  // leave already-contaminated rows contaminated forever.
  if (options.isRouted === true) {
    entry.supported_in_api = true;
    // Exact Codex-forward aliases still use a ChatGPT credential and may retain their native
    // source metadata. Other routed rows cannot claim that account's access programs.
    if (!options.preserveNativeAccessPrograms) delete entry.available_access_programs;
    delete entry.available_in_plans;
    delete entry.minimal_client_version;
    delete entry.availability_nux;
    delete entry.upgrade;
  }
  return ensureAutoCompactTokenLimit(entry);
}

export interface MultiAgentModeOptions {
  /** Caller-owned source metadata already defines the default for these projected rows. */
  preserveDefaultMultiAgentVersion?: (entry: RawEntry) => boolean;
  /**
   * When the catalog is in v2 mode, stamp ChatGPT-native rows as v1 instead.
   * Routed parents get v2 (plaintext child tasks). Native Sol/Terra stay on v1
   * so they can still spawn Grok/Claude — ChatGPT encrypts v2 NEW_TASK bodies.
   */
  keepNativeChatGptOnV1?: boolean;
  /**
   * Pristine installed-catalog pins keyed by bare native slug. When provided, the
   * backup — not the bundled snapshot — is authoritative for the rows it contains,
   * and a preserved live/native row outside it keeps the pin it already carries:
   * an absent baseline entry cannot distinguish a stale forced stamp from a
   * legitimate user- or provider-preserved pin, so the non-destructive read wins.
   */
  nativeDefaults?: ReadonlyMap<string, string | null>;
  /**
   * Per-model surfaces (`multiAgentModeByModel`, #8953), applied after the mode so a listed
   * row keeps its own pin under every global mode, the native/routed hybrid included.
   */
  modelModes?: ReadonlyMap<string, MultiAgentModelMode>;
}

/** Catalog rows that run on the ChatGPT backend (encrypt v2 child tasks). */
export function catalogEntryIsNativeChatGpt(entry: RawEntry): boolean {
  const slug = typeof entry.slug === "string" ? entry.slug : "";
  // combo-native-alias-v1 occupies a bare native slug but is routed through
  // OpenCodex. Keep those on v2 unless the row still carries the ChatGPT-forward
  // contract (`use_responses_lite`).
  if (entry.opencodex_catalog_kind === CODEX_NATIVE_ALIAS_CATALOG_KIND) {
    return entry.use_responses_lite === true;
  }
  if (trustedAccountBoundNativeCatalogSlug(entry)) return true;
  const routedNativeSlug = slug.startsWith(`${OPENAI_CODEX_PROVIDER_ID}/`)
    ? slug.slice(OPENAI_CODEX_PROVIDER_ID.length + 1)
    : "";
  if (
    entry.opencodex_catalog_kind === CODEX_CUSTOM_MODEL_CATALOG_KIND
    && entry.use_responses_lite === true
    && hasNativeOpenAiCapabilityMetadata(routedNativeSlug)
  ) return true;
  if (isCodexControlPlaneModel(slug) || UPSTREAM_NATIVE_ENTRIES.has(slug) || SUPPORTED_NATIVE_OPENAI_SLUGS.has(slug)) return true;
  return false;
}

export const ROUTED_CODEX_TOOL_MODE = "code_mode_only";

export function applyRoutedCodexToolMode(
  entry: RawEntry,
  toolMode?: "code_mode_only" | "shell" | string,
): RawEntry {
  if (toolMode === "shell") {
    delete entry.tool_mode;
    return entry;
  }
  entry.tool_mode = ROUTED_CODEX_TOOL_MODE;
  return entry;
}

/**
 * @param v2FeatureEnabled When the native multi_agent_v2 feature is on, "default"
 *   mode stamps unpinned entries as "v2" instead of deleting the key. The native
 *   binary validates spawn_agent models against THIS catalog with its own
 *   `multi_agent_version == Some(V2)` test (codex-rs multi_agents_common.rs), so an
 *   absent pin means a clean refusal at spawn time — exactly the cross-provider
 *   spawns opencodex exists to enable (option B, devlog
 *   260730_codex_rs_upstream_v2_live_handoff/060). Upstream pins are always
 *   preserved: a genuine "v1" pin is a real capability statement and stays excluded.
 *   With the feature off the output is byte-identical to the historical behavior.
 *
 * `keepNativeChatGptOnV1` only applies when `mode === "v2"`. It leaves Sol/Terra
 * (and other ChatGPT-native rows) on v1 so a native parent can still spawn a
 * routed child. See issue #92.
 *
 * `"v2-plaintext"` stamps every row v2, ChatGPT-native rows included -- the mode is
 * the plaintext-delivery opt-in, so no native/routed split applies.
 *
 * `modelModes` then replaces the pin on each row it names. The pre-override value is
 * recorded like any forced stamp, so removing an entry under `"default"` restores the row.
 */
export function applyMultiAgentMode(
  entries: RawEntry[],
  mode: MultiAgentMode,
  v2FeatureEnabled = false,
  options: MultiAgentModeOptions = {},
): RawEntry[] {
  applyGlobalMultiAgentMode(entries, mode, v2FeatureEnabled, options);
  if (options.modelModes === undefined || options.modelModes.size === 0) return entries;
  const modeOf = multiAgentModelModeMatcher(options.modelModes);
  for (const entry of entries) {
    const modelMode = typeof entry.slug === "string" ? modeOf(entry.slug) : undefined;
    if (modelMode === undefined) continue;
    recordMultiAgentOrigin(entry);
    // The plaintext literal is an OpenCodex mode, never a value Codex validates.
    entry.multi_agent_version = modelMode === "v1" ? "v1" : "v2";
  }
  return entries;
}

function applyGlobalMultiAgentMode(
  entries: RawEntry[],
  mode: MultiAgentMode,
  v2FeatureEnabled: boolean,
  options: MultiAgentModeOptions,
): RawEntry[] {
  if (mode === "v2" && options.keepNativeChatGptOnV1 === true) {
    for (const entry of entries) {
      recordMultiAgentOrigin(entry);
      entry.multi_agent_version = catalogEntryIsNativeChatGpt(entry) ? "v1" : "v2";
    }
    return entries;
  }
  if (mode === "default") {
    // Restore upstream defaults: clear any stale forced multi_agent_version and
    // re-apply upstream pins from the snapshot for native entries that have one.
    for (const entry of entries) {
      // A forced mode recorded what this row carried before it was overwritten; returning
      // to default consumes that record whichever branch below decides the row.
      const origin = takeMultiAgentOrigin(entry);
      if (options.preserveDefaultMultiAgentVersion?.(entry)) {
        // A preserved row keeps its own value, which is the one recorded before any stamp.
        if (typeof origin === "string") entry.multi_agent_version = origin;
        else if (origin === null) delete entry.multi_agent_version;
        continue;
      }
      const slug = typeof entry.slug === "string" ? entry.slug : "";
      const nativeAlias = entry.opencodex_catalog_kind === CODEX_NATIVE_ALIAS_CATALOG_KIND;
      const routedNativeSlug = slug.startsWith(`${OPENAI_CODEX_PROVIDER_ID}/`)
        ? slug.slice(OPENAI_CODEX_PROVIDER_ID.length + 1)
        : "";
      const codexForwardCapabilityAlias = entry.opencodex_catalog_kind === CODEX_CUSTOM_MODEL_CATALOG_KIND
        && entry.use_responses_lite === true
        && hasNativeOpenAiCapabilityMetadata(routedNativeSlug)
        ? routedNativeSlug
        : undefined;
      const accountBoundNativeSlug = trustedAccountBoundNativeCatalogSlug(entry);
      const nativeLookupSlug = accountBoundNativeSlug ?? slug;
      // The baseline is built from bare native slugs only, so "absent from the
      // baseline" is not evidence about a routed row — it is guaranteed. Only a
      // native row can carry a pin the baseline legitimately failed to mention;
      // a routed row keeps the documented default-mode normalization.
      const isNativeCatalogEntry = accountBoundNativeSlug !== undefined || !slug.includes("/");
      const hasNativeDefault = !nativeAlias
        && codexForwardCapabilityAlias === undefined
        && options.nativeDefaults?.has(nativeLookupSlug) === true;
      const upstreamPin = nativeAlias
        ? nativeMultiAgentVersion(slug)
        : codexForwardCapabilityAlias
          ? nativeMultiAgentVersion(codexForwardCapabilityAlias)
          : hasNativeDefault
            ? options.nativeDefaults?.get(nativeLookupSlug)
            : options.nativeDefaults === undefined
              ? UPSTREAM_NATIVE_ENTRIES.get(nativeLookupSlug)?.multi_agent_version
              : undefined;
      if (typeof upstreamPin === "string") {
        entry.multi_agent_version = upstreamPin;
      } else if (options.nativeDefaults !== undefined
        && !nativeAlias
        && codexForwardCapabilityAlias === undefined
        && isNativeCatalogEntry
        && !hasNativeDefault
        && typeof entry.multi_agent_version === "string") {
        // The baseline predates this native row, so it cannot say whether the live pin
        // is genuine. With a recorded origin it no longer has to guess: restore what the
        // row carried before the first forced mode (issue 5636). A row without a record
        // (older catalogs) keeps the non-destructive read.
        if (origin === undefined) continue;
        if (typeof origin === "string") {
          entry.multi_agent_version = origin;
          continue;
        }
        if (v2FeatureEnabled) entry.multi_agent_version = "v2";
        else delete entry.multi_agent_version;
      } else if (v2FeatureEnabled) {
        entry.multi_agent_version = "v2";
      } else {
        delete entry.multi_agent_version;
      }
    }
    return entries;
  }
  const forcedVersion = mode === "v2-plaintext" ? "v2" : mode;
  for (const entry of entries) {
    recordMultiAgentOrigin(entry);
    entry.multi_agent_version = forcedVersion;
  }
  return entries;
}

/**
 * Provenance for a forced multi-agent stamp: the value the row carried before the first
 * forced v1/v2 pass, or null when it carried none. Repeated forced passes never replace it,
 * so a v1 -> v2 -> default round trip still restores the original. Codex ignores unknown
 * catalog fields, as it does opencodex_catalog_kind.
 */
export const MULTI_AGENT_ORIGIN_FIELD = "opencodex_multi_agent_version_origin";

function recordMultiAgentOrigin(entry: RawEntry): void {
  if (Object.hasOwn(entry, MULTI_AGENT_ORIGIN_FIELD)) return;
  (entry as Record<string, unknown>)[MULTI_AGENT_ORIGIN_FIELD] = typeof entry.multi_agent_version === "string"
    ? entry.multi_agent_version
    : null;
}

/** Remove and return the recorded origin: a string pin, null for "no pin", undefined when unrecorded. */
function takeMultiAgentOrigin(entry: RawEntry): string | null | undefined {
  if (!Object.hasOwn(entry, MULTI_AGENT_ORIGIN_FIELD)) return undefined;
  const raw = (entry as Record<string, unknown>)[MULTI_AGENT_ORIGIN_FIELD];
  delete (entry as Record<string, unknown>)[MULTI_AGENT_ORIGIN_FIELD];
  return typeof raw === "string" ? raw : raw === null ? null : undefined;
}

export function normalizeRoutedCatalogEntry(
  entry: RawEntry,
  parallelToolCalls = false,
  toolMode?: "code_mode_only" | "shell" | string,
  opts?: { ultraFastTier?: boolean },
): RawEntry {
  delete entry.model_messages;
  delete entry.tool_mode;
  applyRoutedCodexToolMode(entry, toolMode);
  delete entry.multi_agent_version;
  delete entry.multi_agent_reasoning_effort;
  delete entry.use_responses_lite;
  // Codex 0.164 sends positional `configuration_update` effort items only for rows declaring this
  // and freezes the request-level effort for the context window. A routed provider never
  // negotiated that contract, so a row cloned from a GPT-6 template must not inherit it.
  delete entry.supports_reasoning_effort_updates;
  delete entry.supports_websockets;
  // Routed rows cloned from native templates must not inherit OpenAI-only experimental context
  // delivery. Codex reads the flag as "this model accepts experimental context history" and drives
  // its context-management cadence from it, so a third-party provider that never negotiated it gets
  // a compact-after-every-step loop instead (observed on a routed DeepSeek row: 1,600+ compactions
  // in a single thread). Nothing re-applies the field from provider metadata during this step, so
  // the row leaves this normalization without it.
  delete entry.supports_experimental_context;
  /*
   * Tier metadata is stripped from routed rows because a row cloned from a native template
   * would otherwise hand a third-party provider OpenAI's tiers.
   *
   * The opt-in carves out exactly one case: an `ultrafast` the OPERATOR put in their own
   * catalog. #3429's reporter added it by hand and watched a regeneration delete it every
   * time. Preserving what they wrote is not the same as advertising a tier — upstream
   * publishes only `priority`, and synthesizing an ultrafast row is what PR #2994 was
   * closed for. So this keeps a supplied tier and still never invents one.
   */
  const keepUltraFast = (opts?.ultraFastTier ?? ultraFastTierOptIn()) && entryDeclaresUltraFast(entry);
  if (!keepUltraFast) {
    delete entry.additional_speed_tiers;
    delete entry.service_tier;
    delete entry.service_tiers;
    delete entry.default_service_tier;
  } else {
    retainOnlyUltraFastTier(entry);
  }
  // Routed rows cloned from native templates must not inherit OpenAI-only summary delivery.
  // Explicit provider/model metadata is re-applied after this normalization step.
  delete entry.supports_reasoning_summaries;
  const isCursorEntry = typeof entry.slug === "string" && entry.slug.startsWith("cursor/");
  // `supports_search_tool` selects Codex's deferred tool-discovery surface; it is not the hosted
  // web-search capability. Routed rows also carry tool_mode=code_mode_only (below), and under code
  // mode DEFERRED MCP tools remain callable through exec's `tools` global / ALL_TOOLS without any
  // tool_search round-trip (upstream codex-rs code_mode suite; live canary 2026-08-13: routed
  // kimi/k3 called tools.mcp__node_repl__js → isError:false). Stamping false here instead forces
  // every MCP declaration into exec.description — a measured 2.7x turn-1 payload regression
  // (96,699 → 258,929 chars; devlog/_plan/260813_tool_catalog_deferral/010). So every routed
  // code-mode row advertises deferred discovery. Cursor still omits hosted web-search metadata below,
  // but disabling this separate exposure bit can inflate `exec` past Cursor's 120 KB wire cap (#1830).
  if (isCursorEntry) {
    delete entry.web_search_tool_type;
  } else {
    entry.web_search_tool_type = "text_and_image";
  }
  entry.supports_search_tool = true;
  // Cursor's transport already serializes overlapping tool calls into atomic Responses tool events.
  // Advertising parallel calls lets Codex send the same native capability bit it sends for OpenAI.
  // Opt-in providers (OcxProviderConfig.parallelToolCalls, e.g. xAI) advertise it too: the
  // openai-chat adapter stops forcing parallel_tool_calls:false and the buffered stream parser
  // assembles multi-call turns (devlog/_plan/260709_parallel_tool_calls).
  entry.supports_parallel_tool_calls = isCursorEntry || parallelToolCalls === true;
  return ensureStrictCatalogFields(entry, { isRouted: true });
}

/** Resolve reasoning-summary support from the active Codex catalog for wire sanitization. */
export function catalogModelSupportsReasoningSummaries(modelId: string): boolean | undefined {
  if (typeof modelId !== "string" || modelId.length === 0) return undefined;
  const catalog = readCatalog(readCodexCatalogPath()) ?? readCatalog(activeCodexModelsCachePath());
  const models = catalog?.models ?? [];
  const exact = models.find(entry => entry.slug === modelId || entry.id === modelId);
  if (typeof exact?.supports_reasoning_summaries === "boolean") {
    return exact.supports_reasoning_summaries;
  }
  const encodedModelId = encodeRoutedModelId(modelId);
  const matches = models.filter(entry => (
    typeof entry.slug === "string"
    && entry.slug.includes("/")
    && entry.slug.slice(entry.slug.indexOf("/") + 1) === encodedModelId
    && typeof entry.supports_reasoning_summaries === "boolean"
  ));
  const values = new Set(matches.map(entry => entry.supports_reasoning_summaries as boolean));
  return values.size === 1 ? values.values().next().value : undefined;
}

/**
 * Resolve the generated jawcode metadata row for a provider/model pair.
 *
 * Exported because it is the SECOND source of real capability assertions:
 * `applyCatalogMetadata` writes context/modalities from it without ever
 * touching a `CatalogModel`, so the routing-evidence provenance stamp in
 * `applyCatalogModelMetadata` has to consult the same table. Both callers share
 * this one lookup rather than duplicating the resolve/case-fold rules, which is
 * what keeps the serialized entry and its provenance from drifting apart.
 */
export function generatedModelMetadata(provider: string, modelId: string) {
  const jawcodeProvider = resolveMetadataProvider(provider);
  if (!jawcodeProvider) return undefined;
  return getModelMetadata(jawcodeProvider, modelId)
    ?? (shouldCaseFoldMetadataModelId(provider) ? getModelMetadataCaseInsensitive(jawcodeProvider, modelId) : undefined);
}

export function applyCatalogMetadata(entry: RawEntry, provider: string, modelId: string, contextCap?: number): void {
  const meta = generatedModelMetadata(provider, modelId);
  if (!meta) return;
  if (typeof meta.contextWindow === "number" && meta.contextWindow > 0) {
    const contextWindow = applyProviderContextCap(meta.contextWindow, contextCap) ?? meta.contextWindow;
    entry.context_window = contextWindow;
    entry.max_context_window = contextWindow;
    entry.auto_compact_token_limit = Math.floor(contextWindow * 0.9);
  }
  if (Array.isArray(meta.input) && meta.input.length > 0) {
    entry.input_modalities = meta.input;
  }
}

export function catalogModelSlug(model: CatalogModel): string {
  return model.alias ?? routedSlug(model.provider, model.id);
}

export function filterSupportedNativeSlugs(models: RawEntry[]): string[] {
  return models
    .filter(m => typeof m.slug === "string" && !(m.slug as string).includes("/") && m.visibility === "list" && SUPPORTED_NATIVE_OPENAI_SLUGS.has(m.slug as string))
    .map(m => m.slug as string);
}

export function readCatalogBackup(catalogPath: string): RawCatalog | null {
  return readCatalog(catalogBackupPathFor(catalogPath))
    ?? (isDefaultCatalogPath(catalogPath) ? readCatalog(legacyCatalogBackupPath()) : null);
}

export function catalogHasRoutedEntries(catalog: RawCatalog | null): boolean {
  return (catalog?.models ?? []).some(m => typeof m.slug === "string"
    && (m.slug.includes("/")
      || m.opencodex_catalog_kind === CODEX_NATIVE_ALIAS_CATALOG_KIND
      || hasComboRoutedOriginMarker(m)));
}

export function writePristineCatalogBackup(backupPath: string, catalogPath: string, catalog: RawCatalog): void {
  // An existing name is not evidence of ownership; keep pre-ledger/user backups unclaimed.
  if (existsSync(backupPath)) return;
  const onDisk = readCatalog(catalogPath);
  if (onDisk && !catalogHasRoutedEntries(onDisk)) {
    copyFileSync(catalogPath, backupPath);
    recordOwnedConfigPath(getConfigDir(), backupPath);
    return;
  }
  if (!catalogHasRoutedEntries(catalog)) {
    atomicWriteFile(backupPath, JSON.stringify(catalog, null, 2) + "\n");
    recordOwnedConfigPath(getConfigDir(), backupPath);
  }
}

export function ensureCatalogBackup(catalogPath: string, catalog: RawCatalog): void {
  const dir = getConfigDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writePristineCatalogBackup(catalogBackupPathFor(catalogPath), catalogPath, catalog);
  if (isDefaultCatalogPath(catalogPath)) writePristineCatalogBackup(legacyCatalogBackupPath(), catalogPath, catalog);
}

export function readNativeBaseline(catalogPath: string): Map<string, number> {
  const backup = readCatalogBackup(catalogPath);
  const out = new Map<string, number>();
  for (const e of backup?.models ?? []) {
    if (typeof e.slug === "string" && !e.slug.includes("/") && typeof e.priority === "number") {
      out.set(e.slug, e.priority);
    }
  }
  return out;
}

/**
 * Extract the pristine baseline's per-slug multi-agent pins. A bare native row that
 * carried no pin maps to null so "baseline says unpinned" stays distinguishable
 * from "baseline never contained this row".
 */
export function nativeMultiAgentDefaults(
  models: readonly Readonly<Record<string, unknown>>[] | null | undefined,
): Map<string, string | null> {
  const out = new Map<string, string | null>();
  for (const entry of models ?? []) {
    if (typeof entry.slug !== "string" || entry.slug.includes("/")) continue;
    out.set(entry.slug, typeof entry.multi_agent_version === "string" ? entry.multi_agent_version : null);
  }
  return out;
}
