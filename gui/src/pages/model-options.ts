import type { TFn, TKey } from "../i18n/translation-context";
import type { ProviderDiscoverySummary } from "../models-groups";
import { modelVisible, type ProviderModelMap } from "../model-visibility";
import { formatNamespacedModelId } from "../provider-icons";
import type { SubagentSurfaceMode } from "../subagent-surface";
import type { ShadowCallSourceOption } from "./shadow-call-source";

type StorageLike = Pick<Storage, "getItem" | "setItem">;

export function discoveryFailureLabel(
  t: TFn,
  discovery: Extract<ProviderDiscoverySummary, { status: "failed" }>,
): string {
  switch (discovery.reason) {
    case "http":
      return t("models.discoveryFailedHttp", { status: discovery.httpStatus });
    case "blocked":
      return t("models.discoveryFailedBlocked");
    case "invalid_response":
      return t("models.discoveryFailedInvalidResponse");
    case "response_too_large":
      return t("models.discoveryFailedResponseTooLarge");
    case "network":
      return t("models.discoveryFailedNetwork");
    case "provider":
      return t("models.discoveryFailedProvider");
    default:
      return t("models.discoveryFailedGeneric");
  }
}

export function retainedDiscoveryFailureText(
  t: TFn,
  count: number,
  discovery: Extract<ProviderDiscoverySummary, { status: "failed" }> | undefined,
): string {
  const retained = t("pws.firstResponse.modelsReadyDiscoveryFailed", { count });
  if (discovery?.reason !== "response_too_large") return retained;
  return retained + " — " + discoveryFailureLabel(t, discovery);
}

/** Effective per-1M-token price of a row and where it came from; absent on the row means unknown. */
export interface ModelRowPrice {
  source: "manual" | "official" | "models-dev" | "openrouter";
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  fetchedAt?: string;
  multiplier?: number;
  apiEquivalent?: true;
}

export interface ModelRow {
  provider: string;
  id: string;
  namespaced: string;
  disabled: boolean;
  initialSelectionPending?: boolean;
  native?: boolean;
  custom?: boolean;
  customId?: string;
  displayName?: string;
  displayNameOverride?: string;
  displayNameSource?: "operator" | "provider" | "fallback";
  manualPricing?: boolean;
  price?: ModelRowPrice;
  quotaInactiveReason?: "no_credit";
  pricingStatus?: "free" | "paid";
  inputModalities?: string[];
  contextWindow?: number;
  /** Exact stored context override; absent when the row inherits its effective window. */
  contextWindowDeclared?: number;
  contextCap?: number;
  contextCapped?: boolean;
  reasoningEfforts?: string[];
  /** The level a request inherits when it names none; absent when nothing pins one. */
  defaultReasoningEffort?: string;
  inputModalitiesDeclared?: string[];
  /** True when the config really changes this model's reasoning, decided by value, not by key. */
  reasoningOverridden?: boolean;
}

/** The pricing shape both Free-only consumers read; keeps the helpers usable from either page. */
type PricedRow = { pricingStatus?: "free" | "paid" };

export function modelPricingKnown(rows: readonly PricedRow[]): boolean {
  return rows.some(row => row.pricingStatus !== undefined);
}

export function filterFreeModelRows<T extends PricedRow>(rows: readonly T[], freeOnly: boolean): T[] {
  return freeOnly ? rows.filter(row => row.pricingStatus === "free") : [...rows];
}

export function freeOnlyInForce(freeOnly: boolean, rows: readonly PricedRow[]): boolean {
  return freeOnly && modelPricingKnown(rows);
}

function containsDisplayNameControlCharacter(value: string): boolean {
  return [...value].some(character => {
    const codePoint = character.codePointAt(0)!;
    return codePoint <= 0x1f
      || (codePoint >= 0x7f && codePoint <= 0x9f)
      || codePoint === 0x2028
      || codePoint === 0x2029;
  });
}

/** Mirror the server display-name contract for immediate form feedback. */
export function modelDisplayNameValidationKey(value: string): TKey | null {
  const trimmed = value.trim();
  if (!trimmed) return "models.displayNameRequired";
  if (trimmed.length > 128) return "models.displayNameTooLong";
  if (trimmed.includes("/")) return "models.displayNameNoSlash";
  if (containsDisplayNameControlCharacter(trimmed)) return "models.displayNameNoControl";
  return null;
}

export const REASONING_EFFORT_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** The levels a form offers: the known ones, then any other level the model lists or the user stored. */
export function reasoningLevelChoices(
  advertised: readonly string[] | undefined, stored: readonly string[], ticked: readonly string[] = stored,
): { level: string; checked: boolean }[] {
  const listed = (advertised ?? []).filter(level => level !== "ultra");
  const selected = new Set(ticked);
  return [...new Set([...REASONING_EFFORT_LEVELS, ...listed, ...stored])].map(level => ({ level, checked: selected.has(level) }));
}

/** A level without a translation is shown by the name the provider gave it. */
export function reasoningLevelLabel(level: string, t: TFn): string {
  const translated = level === "ultra" || REASONING_EFFORT_LEVELS.some(known => known === level);
  return translated ? t(`models.reasoningEffort.${level}` as TKey) : level;
}

export interface ProviderContextCapsResponse {
  cap?: number;
  value?: number;
  caps?: Record<string, number>;
  values?: Record<string, number>;
}

export interface V2Status {
  enabled: boolean;
  agentsMaxThreadsConflict: boolean;
  maxConcurrentThreadsPerSession?: number | null;
  multiAgentMode?: SubagentSurfaceMode;
  keepNativeChatGptOnV1?: boolean;
  /** Response-only; absent on a runtime older than the v1-default advisory. */
  multiAgentSurfaceAdvisory?: unknown;
  /** Response-only; absent on a runtime older than the 'v2-plaintext' mode. */
  supportsPlaintextV2Mode?: boolean;
  plaintextAgentMessagesEnabled?: boolean;
}

export function normalizeV2Status(data: V2Status): V2Status {
  return {
    enabled: data.enabled,
    agentsMaxThreadsConflict: data.agentsMaxThreadsConflict === true,
    maxConcurrentThreadsPerSession: typeof data.maxConcurrentThreadsPerSession === "number" ? data.maxConcurrentThreadsPerSession : null,
    multiAgentMode: data.multiAgentMode === "v1" || data.multiAgentMode === "v2" || data.multiAgentMode === "v2-plaintext"
      ? data.multiAgentMode
      : "default",
    keepNativeChatGptOnV1: data.keepNativeChatGptOnV1 === true,
    multiAgentSurfaceAdvisory: data.multiAgentSurfaceAdvisory,
    supportsPlaintextV2Mode: data.supportsPlaintextV2Mode === true,
    plaintextAgentMessagesEnabled: data.plaintextAgentMessagesEnabled === true,
  };
}

export interface ShadowCallData {
  enabled: boolean;
  model: string;
  /** Source models the runtime actually intercepts. Older runtimes omit it. */
  sourceModels?: string[];
  /** Runtime-owned source inventory; older runtimes omit it. */
  sourceModelOptions?: ShadowCallSourceOption[];
  /** Provider id → helper model for helper calls that follow their chat (#9096); `null` clears it on save. */
  followConversation?: Record<string, string> | null;
}

export function shadowCallSaveErrorKey(code: unknown): TKey {
  if (code === "shadow_call_target_invalid") return "models.shadowCallTargetInvalid";
  if (code === "shadow_call_source_invalid") return "models.shadowCallSourceInvalid";
  if (code === "shadow_call_follow_invalid") return "models.shadowCallFollowInvalid";
  return "models.shadowCallSaveFailed";
}

/** The global auto-review (approval reviewer) override the Models settings panel writes. */
export interface AutoReviewData {
  enabled: boolean;
  model: string;
}

export const CAP_OPTIONS = Array.from({ length: 18 }, (_, i) => 100_000 + i * 50_000); // 100k … 950k
export const CAP_OPTION_SET = new Set(CAP_OPTIONS);
const NATIVE_GPT56_DEFAULT_WINDOW = 272_000;
const NATIVE_GPT56_OPT_IN_WINDOW = 872_000;
export const NATIVE_CAP_OPTIONS = [NATIVE_GPT56_DEFAULT_WINDOW, 500_000, NATIVE_GPT56_OPT_IN_WINDOW];
export const NATIVE_CAP_OPTION_SET = new Set(NATIVE_CAP_OPTIONS);
export const CUSTOM_OPTION = "custom";
export const THREAD_OPTIONS = [4, 8, 16, 32, 64, 128, 256, 500, 1000];
export const THREAD_OPTION_SET = new Set(THREAD_OPTIONS);

export function threadLimitToChildCount(limit: number, v2Enabled: boolean): number {
  return v2Enabled ? Math.max(0, limit - 1) : limit;
}

export function childCountToThreadLimit(children: number, v2Enabled: boolean): number {
  return v2Enabled ? children + 1 : children;
}

export const PAGE = 60; // rows rendered per provider before a "show more"

const COLLAPSED_KEY_V2 = "ocx-models-collapsed:v2";

export function fmtK(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return String(n);
  if (n % 1000 !== 0) return n.toLocaleString();
  // Past a million "1050k" stops reading as a size. Trailing zeros are dropped so
  // 1,000,000 renders as "1M" rather than "1.00M".
  // eslint-disable-next-line local-i18n/no-hardcoded-ui-strings -- unit suffix, not prose
  if (n >= 1_000_000) return Number((n / 1_000_000).toFixed(2)) + "M";
  return `${n / 1000}k`;
}

export function collectDisabledNamespaced(rows: ModelRow[]): Set<string> {
  const next = new Set<string>();
  for (const m of rows) {
    if (m.disabled) next.add(m.namespaced);
  }
  return next;
}

export function activeModelOptions(
  models: ModelRow[],
  disabled: Set<string>,
  selected: ProviderModelMap,
  t?: TFn,
): { value: string; label: string }[] {
  const options: { value: string; label: string }[] = [];
  for (const m of models) {
    const blocked = disabled.has(m.id) || disabled.has(m.namespaced);
    if (modelVisible(selected, m.provider, m.id, m.native === true, blocked)) {
      // Friendly label (display-name provider prefix) while the raw route stays the value.
      options.push({ value: m.namespaced, label: t ? formatNamespacedModelId(m.namespaced, t) : m.namespaced });
    }
  }
  return options;
}

export function routedModelOptions(
  visible: readonly { value: string; label: string }[],
  models: readonly ModelRow[],
  saved?: string,
): { value: string; label: string }[] {
  const native = new Set(models.filter(model => model.native === true).map(model => model.namespaced));
  const options = visible.filter(option => !native.has(option.value));
  if (saved && !options.some(option => option.value === saved)) {
    options.push({ value: saved, label: visible.find(option => option.value === saved)?.label ?? saved });
  }
  return options;
}

/** `null` = no preference yet → caller should default to all groups collapsed. */
export function readCollapsedProviders(storage: StorageLike = localStorage): Set<string> | null {
  try {
    // v2 only — older keys defaulted to "all open".
    const saved = storage.getItem(COLLAPSED_KEY_V2);
    if (saved === null) return null;
    const parsed = JSON.parse(saved) as unknown;
    return Array.isArray(parsed)
      ? new Set(parsed.filter((value): value is string => typeof value === "string"))
      : null;
  } catch {
    return null;
  }
}

export function writeCollapsedProviders(collapsed: Set<string>, storage: StorageLike = localStorage): void {
  try {
    storage.setItem(COLLAPSED_KEY_V2, JSON.stringify([...collapsed]));
  } catch {
    /* quota / private-mode */
  }
}

export function parseContextWindowDraft(raw: string): number | null | undefined {
  const normalized = raw.replace(/[_,\s]/g, "");
  if (!normalized) return null;
  const value = Number(normalized);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** #2465 per-provider model-preset view, as `GET /api/model-presets` returns it. */
export interface ModelPresetView {
  mode: "preset" | "all" | "custom";
  appliedVersion?: number;
  availableVersion: number;
  presetIds: string[];
  presetCount: number;
  totalCount: number;
  fallback?: string;
}
