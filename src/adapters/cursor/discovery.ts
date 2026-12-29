import {
  CANONICAL_EFFORT_SUFFIXES,
  cursorModelEffortLadder,
  cursorWireModelIdWithEffort,
} from "./effort-map";
import { cursorUmbrellaRows, parseCursorVariantId } from "./catalog";
import {
  CURSOR_CONTEXT_1M,
  CURSOR_CONTEXT_200K,
  CURSOR_CONTEXT_256K,
  CURSOR_CONTEXT_262K,
  CURSOR_CONTEXT_272K,
  CURSOR_CONTEXT_500K,
  CURSOR_CONTEXT_GEMINI,
} from "./catalog-capabilities";
import { evictOldestMapEntries, normalizeCursorIdentityScope, touchLruMapEntry } from "./bounded-map";

export interface CursorModelInfo {
  id: string;
  contextWindow?: number;
  supportsReasoningEffort?: boolean;
  inputModalities?: string[];
}

export const CURSOR_DEFAULT_CONTEXT_WINDOW = 128_000;

const CURSOR_DEFAULT_INPUT_MODALITIES = ["text", "image"] as const;
export const CURSOR_OBSERVED_CONTEXT_WINDOW_MAX_ENTRIES = 2_048;

/** Process-local ceilings from `ConversationTokenDetails.maxTokens` on live checkpoints. */
const observedCursorContextWindows = new Map<string, number>();

interface CursorContextWindowOptions {
  identityScope?: string;
  observed?: number;
}

function normalizeObservedWindowKey(modelId: string, identityScope?: string): string {
  return `${normalizeCursorIdentityScope(identityScope)}\0${modelId.trim().toLowerCase()}`;
}

export function recordObservedCursorContextWindow(
  modelId: string,
  maxTokens: number | undefined,
  options: Pick<CursorContextWindowOptions, "identityScope"> = {},
): void {
  if (!modelId.trim()) return;
  if (typeof maxTokens !== "number" || !Number.isFinite(maxTokens) || maxTokens <= 0) return;
  const key = normalizeObservedWindowKey(modelId, options.identityScope);
  touchLruMapEntry(observedCursorContextWindows, key, Math.floor(maxTokens));
  evictOldestMapEntries(observedCursorContextWindows, CURSOR_OBSERVED_CONTEXT_WINDOW_MAX_ENTRIES);
}

export function observedCursorContextWindow(
  modelId: string,
  options: Pick<CursorContextWindowOptions, "identityScope"> = {},
): number | undefined {
  return observedCursorContextWindows.get(normalizeObservedWindowKey(modelId, options.identityScope));
}

export function resetObservedCursorContextWindowsForTests(): void {
  observedCursorContextWindows.clear();
}

function inferCursorContextWindowHeuristic(modelId: string): number {
  const id = modelId.trim().toLowerCase();
  if (id.includes("1m")) return CURSOR_CONTEXT_1M;
  if (id.startsWith("gemini-")) return CURSOR_CONTEXT_1M;
  if (id === "glm-5.3" || id === "glm-5.2") return CURSOR_CONTEXT_1M;
  // Every Fable is a 1M model; catch live spellings the seed does not carry.
  if (id.includes("fable")) return CURSOR_CONTEXT_1M;
  if (id.startsWith("gpt-5.6-")) return CURSOR_CONTEXT_1M;
  if (id.startsWith("gpt-5") || id === "gpt-5-codex") return CURSOR_CONTEXT_272K;
  if (id.startsWith("grok-4.5") || id.startsWith("grok-4.6") || id.startsWith("grok-4.7")) return CURSOR_CONTEXT_500K;
  if (id.startsWith("grok-")) return CURSOR_CONTEXT_256K;
  if (id.includes("claude")) return CURSOR_CONTEXT_200K;
  return CURSOR_DEFAULT_CONTEXT_WINDOW;
}

/** Infer a conservative context window for a Cursor model id. */
export function inferCursorContextWindow(
  modelId: string,
  options: CursorContextWindowOptions = {},
): number {
  const { observed } = options;
  if (typeof observed === "number" && Number.isFinite(observed) && observed > 0) {
    return Math.floor(observed);
  }
  return observedCursorContextWindow(modelId, options) ?? inferCursorContextWindowHeuristic(modelId);
}

function normalizeInputModalities(input: string[] | undefined): string[] {
  const values = (input ?? [...CURSOR_DEFAULT_INPUT_MODALITIES])
    .map(item => item.trim())
    .filter(Boolean);
  return values.length > 0 ? [...new Set(values)] : [...CURSOR_DEFAULT_INPUT_MODALITIES];
}

export function normalizeCursorModels(models: readonly CursorModelInfo[]): CursorModelInfo[] {
  const byId = new Map<string, CursorModelInfo>();
  for (const model of models) {
    const id = model.id.trim();
    if (!id || byId.has(id)) continue;
    byId.set(id, {
      id,
      contextWindow: typeof model.contextWindow === "number" && model.contextWindow > 0
        ? model.contextWindow
        : inferCursorContextWindow(id),
      supportsReasoningEffort: model.supportsReasoningEffort === true,
      inputModalities: normalizeInputModalities(model.inputModalities),
    });
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

// Strip the `cursor-` wire prefix that some Cursor GetUsableModels responses prepend to model ids (e.g.
// `cursor-grok-4.5-high` instead of `grok-4.5-high`).
function stripCursorWirePrefix(id: string): string {
  return id.startsWith("cursor-") ? id.slice("cursor-".length) : id;
}

/** True when a configured Cursor base model should remain exposed after live GetUsableModels filtering. */
export function isCursorModelAvailableForAccount(modelId: string, liveIds: readonly string[]): boolean {
  // Umbrella matching: a live suffix id counts toward its BASE — any variant dimension
  // (thinking/fast/effort) proves the account can reach the umbrella.
  const parsedTarget = parseCursorVariantId(modelId);
  return liveIds.some(raw => {
    const id = stripCursorWirePrefix(raw);
    if (id === modelId) return true;
    const parsedLive = parseCursorVariantId(id);
    if (parsedLive.known && parsedTarget.known && parsedLive.baseId === parsedTarget.baseId) return true;
    for (const effort of CANONICAL_EFFORT_SUFFIXES) {
      if (
        id === `${modelId}-${effort}` ||
        id === cursorWireModelIdWithEffort(modelId, effort)
      ) return true;
    }
    return false;
  });
}

/** Codex-facing id for Cursor's auto-router. Always kept in the catalog even when live discovery omits it. */
export const CURSOR_AUTO_MODEL_ID = "auto";

/** Cursor Router's public optimization modes (cost -> intelligence Pareto frontier). */
export const CURSOR_ROUTING_LEVELS = ["cost", "balance", "intelligence"] as const;
export type CursorRoutingLevel = typeof CURSOR_ROUTING_LEVELS[number];

/**
 * Codex cannot render Cursor's model-specific parameter control, so expose each optimization mode
 * as a first-class routed model next to the backwards-compatible `cursor/auto` entry.
 */
export const CURSOR_ROUTER_MODEL_IDS = [
  CURSOR_AUTO_MODEL_ID,
  ...CURSOR_ROUTING_LEVELS.map(level => `${CURSOR_AUTO_MODEL_ID}-${level}`),
] as const;

/** Cursor models that cannot see images natively. */
export const CURSOR_NO_VISION_MODELS = [
  ...CURSOR_ROUTER_MODEL_IDS,
  "composer-1",
  "composer-2.5",
  "composer-2.5-fast",
  "glm-5.2",
  "glm-5.3",
] as const;

/** Wire id Cursor Connect expects for the auto-router (GetUsableModels returns `default`, not `auto`). */
export const CURSOR_AUTO_WIRE_MODEL_ID = "default";

export interface CursorWireModelSelection {
  modelId: string;
  routingLevel?: CursorRoutingLevel;
}

/** Resolve a Codex-facing model id into Cursor's wire model plus optional router parameter. */
export function cursorWireModelSelection(modelId: string): CursorWireModelSelection {
  const normalized = modelId.startsWith("cursor/") ? modelId.slice("cursor/".length) : modelId;
  if (normalized === CURSOR_AUTO_MODEL_ID) return { modelId: CURSOR_AUTO_WIRE_MODEL_ID };
  const prefix = `${CURSOR_AUTO_MODEL_ID}-`;
  if (normalized.startsWith(prefix)) {
    const level = normalized.slice(prefix.length);
    if ((CURSOR_ROUTING_LEVELS as readonly string[]).includes(level)) {
      return { modelId: CURSOR_AUTO_WIRE_MODEL_ID, routingLevel: level as CursorRoutingLevel };
    }
  }
  return { modelId: normalized };
}

export function cursorCodexToWireModelId(modelId: string): string {
  return cursorWireModelSelection(modelId).modelId;
}

/** Synthetic ultra/big-context picker marker. */
export const CURSOR_ULTRA_1M_MODEL_IDS: ReadonlySet<string> = new Set([
  "kimi-k3-1m",
]);

const CURSOR_ULTRA_1M_SUFFIX = "-1m";

/** Resolve a synthetic ultra marker id to its wire base, or undefined for ordinary ids. */
export function cursorUltraBaseModelId(modelId: string): string | undefined {
  const normalized = modelId.startsWith("cursor/") ? modelId.slice("cursor/".length) : modelId;
  if (!CURSOR_ULTRA_1M_MODEL_IDS.has(normalized)) return undefined;
  return normalized.slice(0, -CURSOR_ULTRA_1M_SUFFIX.length);
}

/** Cursor-native wire models keep server-side conversation state reliably. */
export function isCursorNativeWireModel(modelId: string): boolean {
  const wire = cursorCodexToWireModelId(modelId).trim().toLowerCase();
  const bare = stripCursorEffortSuffix(wire);
  if (bare === CURSOR_AUTO_WIRE_MODEL_ID || bare === CURSOR_AUTO_MODEL_ID) return true;
  return bare.startsWith("composer-");
}

/** Inverse of {@link isCursorNativeWireModel}. */
export function isCursorExternalWireModel(modelId: string): boolean {
  return !isCursorNativeWireModel(modelId);
}

/**
 * Native composer models whose tool-result continuation must still be sent as a userMessageAction
 * with the plain "Continue:" text instead of a bare resumeAction.
 */
export function cursorNeedsExternalToolContinuation(modelId: string): boolean {
  if (isCursorExternalWireModel(modelId)) return true;
  const wire = cursorCodexToWireModelId(modelId).trim().toLowerCase();
  return wire === "composer-2.5" || wire === "composer-2.5-fast";
}

/**
 * Models whose tool results are replayed as model-visible root text: every external-continuation
 * model, plus the Auto router (wire `default`, any routing level), which still continues with a bare
 * resumeAction.
 */
export function cursorReplaysToolResultInRoot(modelId: string): boolean {
  if (cursorNeedsExternalToolContinuation(modelId)) return true;
  return stripCursorEffortSuffix(cursorCodexToWireModelId(modelId).trim().toLowerCase()) === CURSOR_AUTO_WIRE_MODEL_ID;
}

function stripCursorEffortSuffix(wireModelId: string): string {
  const suffixes = [...CANONICAL_EFFORT_SUFFIXES].sort((a, b) => b.length - a.length);
  for (const suffix of suffixes) {
    const marker = `-${suffix}`;
    if (wireModelId.endsWith(marker)) return wireModelId.slice(0, -marker.length);
  }
  return wireModelId;
}

/** Compare Cursor wire models without effort suffix or the grok cursor- request prefix. */
export function cursorCheckpointModelAffinityId(modelId: string): string {
  const wire = cursorCodexToWireModelId(modelId).trim().toLowerCase();
  const withoutPrefix = wire.startsWith("cursor-") ? wire.slice("cursor-".length) : wire;
  return stripCursorEffortSuffix(withoutPrefix);
}

export function isCursorRouterModelId(modelId: string): boolean {
  return (CURSOR_ROUTER_MODEL_IDS as readonly string[]).includes(modelId);
}

/** Filter the static Cursor seed to models this account can use. */
export function filterCursorConfiguredModelsByLiveDiscovery<T extends { id: string }>(
  configured: readonly T[],
  liveIds: readonly string[],
  maxModeLiveIds: readonly string[] = [],
): T[] {
  return configured.filter(model => {
    if (CURSOR_KNOWN_UNCALLABLE_MODEL_IDS.has(model.id)) return false;
    if (isCursorRouterModelId(model.id)) return true;
    const ultraBase = cursorUltraBaseModelId(model.id);
    return isCursorModelAvailableForAccount(ultraBase ?? model.id, liveIds)
      // Successful discovery is authoritative: synthetic ultra rows additionally require the
      // account-specific Max Mode capability. Discovery failures bypass this filter and retain
      // the static seed under the caller's existing degraded-catalog policy.
      && (ultraBase === undefined || isCursorModelAvailableForAccount(ultraBase, maxModeLiveIds));
  });
}

/**
 * The claude-opus-5 REGULAR wire family is the known case (probes 2026-08-26: 100% not_found while
 * -fast/-thinking succeed) — under the umbrella catalog that quarantine moved to the RESOLVER level:
 * the capability marks the regular VARIANT quarantined, the bare slug routes the healthy thinking
 * variant, and the base row stays in the seed.
 */
export const CURSOR_KNOWN_UNCALLABLE_MODEL_IDS: ReadonlySet<string> = new Set([]);

/** Cursor products that are NOT a dimension of any capability base. */
export const CURSOR_PRODUCT_MODELS: readonly (CursorModelInfo & { displayName: string })[] = [
  { id: "claude-4.5-haiku", displayName: "Claude Haiku 4.5", contextWindow: CURSOR_CONTEXT_200K },
  { id: "composer-1", displayName: "Composer 1", contextWindow: CURSOR_CONTEXT_200K },
  { id: "composer-2.5", displayName: "Composer 2.5", contextWindow: CURSOR_CONTEXT_200K },
  { id: "gemini-2.5-flash", displayName: "Gemini 2.5 Flash", contextWindow: CURSOR_CONTEXT_GEMINI },
  { id: "gemini-3-flash", displayName: "Gemini 3 Flash", contextWindow: CURSOR_CONTEXT_GEMINI },
  { id: "gemini-3-pro", displayName: "Gemini 3 Pro", contextWindow: CURSOR_CONTEXT_GEMINI },
  { id: "gemini-3-pro-image-preview", displayName: "Gemini 3 Pro Image", contextWindow: CURSOR_CONTEXT_200K },
  { id: "gemini-3.1-pro", displayName: "Gemini 3.1 Pro", contextWindow: CURSOR_CONTEXT_GEMINI },
  { id: "gemini-3.5-flash", displayName: "Gemini 3.5 Flash", contextWindow: CURSOR_CONTEXT_200K },
  { id: "gpt-5-codex", displayName: "GPT-5 Codex", contextWindow: CURSOR_CONTEXT_272K },
  { id: "gpt-5-mini", displayName: "GPT-5 Mini", contextWindow: CURSOR_CONTEXT_272K },
  { id: "gpt-5.1-codex", displayName: "GPT-5.1 Codex", contextWindow: CURSOR_CONTEXT_272K },
  { id: "kimi-k2.7-code", displayName: "Kimi K2.7 Code", contextWindow: CURSOR_CONTEXT_262K },
];

/**
 * Real upstream wire ids that LOOK like a dimension of a cataloged base but are served as their own
 * catalog row by Cursor, so they stay rows rather than folding into a base.
 */
export const CURSOR_REAL_ID_EXCEPTIONS: readonly (CursorModelInfo & { displayName: string })[] = [
  { id: "claude-4-sonnet-1m", displayName: "Claude Sonnet 4 (1M)", contextWindow: CURSOR_CONTEXT_1M },
  { id: "gpt-5-fast", displayName: "GPT-5 Fast", contextWindow: CURSOR_CONTEXT_272K },
  { id: "composer-2.5-fast", displayName: "Composer 2.5 Fast", contextWindow: CURSOR_CONTEXT_200K },
];

/** Picker labels for the auto-router rows, which have no capability record. */
const CURSOR_ROUTER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  auto: "Auto",
  "auto-cost": "Auto (Cost)",
  "auto-balance": "Auto (Balanced)",
  "auto-intelligence": "Auto (Intelligence)",
};

/**
 * The published Cursor row set. Windows and effort ladders come from the capability record; the two
 * lists below carry the ids that have no capability record, each with its own label and window.
 */
export const CURSOR_STATIC_MODELS: readonly CursorModelInfo[] = normalizeCursorModels([
  ...CURSOR_ROUTER_MODEL_IDS.map(id => ({ id, contextWindow: CURSOR_CONTEXT_200K, supportsReasoningEffort: false })),
  ...cursorUmbrellaRows().map(row => ({
    id: row.id,
    contextWindow: row.window,
    supportsReasoningEffort: row.efforts.length > 0,
  })),
  ...CURSOR_PRODUCT_MODELS,
  ...CURSOR_REAL_ID_EXCEPTIONS,
]);

/** Picker labels for providers.cursor.modelDisplayNames. */
export function cursorModelDisplayNames(): Record<string, string> {
  const labels: (readonly [string, string])[] = [
    ...CURSOR_ROUTER_MODEL_IDS.map(id => [id, CURSOR_ROUTER_DISPLAY_NAMES[id] ?? id] as const),
    ...cursorUmbrellaRows().map(row => [row.id, row.displayName] as const),
    ...CURSOR_PRODUCT_MODELS.map(model => [model.id, model.displayName] as const),
    ...CURSOR_REAL_ID_EXCEPTIONS.map(model => [model.id, model.displayName] as const),
  ];
  return Object.fromEntries(labels.filter(([, label]) => isCursorBrandedLabel(label)));
}

/** A label Cursor itself brands with its name, e.g. "Cursor Grok 4.6". */
export function isCursorBrandedLabel(label: string): boolean {
  return /^cursor\b/i.test(label.trim());
}

export function cursorModelIds(models: readonly CursorModelInfo[] = CURSOR_STATIC_MODELS): string[] {
  return normalizeCursorModels(models).map(model => model.id);
}

export function cursorModelContextWindows(
  models: readonly CursorModelInfo[] = CURSOR_STATIC_MODELS,
): Record<string, number> {
  return Object.fromEntries(
    normalizeCursorModels(models).map(model => [model.id, model.contextWindow ?? inferCursorContextWindow(model.id)]),
  );
}

export function cursorModelInputModalities(
  models: readonly CursorModelInfo[] = CURSOR_STATIC_MODELS,
): Record<string, string[]> {
  return Object.fromEntries(
    normalizeCursorModels(models).map(model => [model.id, normalizeInputModalities(model.inputModalities)]),
  );
}

export function cursorModelReasoningEfforts(
  models: readonly CursorModelInfo[] = CURSOR_STATIC_MODELS,
): Record<string, string[]> {
  return Object.fromEntries(
    normalizeCursorModels(models).map(model => [
      model.id,
      model.supportsReasoningEffort === true
        ? cursorModelEffortLadder(model.id) ?? []
        : [],
    ]),
  );
}
