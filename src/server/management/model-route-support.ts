






import type { CatalogModel } from "../../codex/catalog";





import { antigravityFamilyDisabled, projectAntigravitySelectedModels } from "../../providers/antigravity-effort-families";










import { encodedModelIdCollides, routedSlug, slugEquals, slugEquivalenceKey } from "../../providers/slug-codec";









import type { CatalogDisposition } from "../../codex/convergence-types";














import { canonicalizeListedReasoningLevels, isListableReasoningLevel } from "../../reasoning-effort";



import type { ModelCapabilities, OcxClaudeCodeConfig, OcxConfig, OcxCustomModel, OcxProviderConfig, ProviderCostOverlay } from "../../types";







import {
  EXPORT_CLIENTS,
  EXPORT_CLIENT_IDS,
  OPENCODE_PROVIDER_ID,
  buildClientConfigText,
  isExportClientId,
  opencodeProxyBaseUrl,
} from "../../clients/config-export";
import type {
  ExportClientId,
  ExportModel,
  OpencodeGeneratedConfig,
  PiGeneratedConfig,
} from "../../clients/config-export";


import { managementInferencePort, type ManagementContext } from "./context";





/**
 * The modalities a declaration may carry. `video` is missing on purpose: the wire carries text
 * and image parts, so advertising it would be a promise no request path can keep.
 */
export type DeclaredInputModality = NonNullable<ModelCapabilities["inputModalities"]>[number];

// A plain string set on purpose: the lookup runs against unvalidated input, and the enum lives in
// the return type below, where the cast is the validator's stated guarantee.
const ALLOWED_INPUT_MODALITIES: ReadonlySet<string> = new Set(["text", "image", "audio"]);

export function readInputModalities(raw: unknown): { values?: DeclaredInputModality[]; error?: string } {
  if (raw === undefined) return {};
  if (!Array.isArray(raw)) return { error: "inputModalities must be an array" };
  // Reject non-strings rather than filtering them out. Dropping them silently accepted a
  // malformed POST and, worse, let a PUT of `[42]` clear the stored modalities while
  // answering 200 — the opposite of the contract this validator exists to state. An empty
  // array stays valid: that is how `ocx models edit --modalities -` clears the field.
  const rejected: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string") return { error: "inputModalities must contain only strings" };
    if (!ALLOWED_INPUT_MODALITIES.has(value)) rejected.push(value);
  }
  if (rejected.length > 0) {
    return { error: `unsupported input modality: ${rejected.join(", ")} (allowed: text, image, audio)` };
  }
  return { values: raw as DeclaredInputModality[] };
}

/**
 * Custom-row reasoning ladder. A provider can add a level at any time, so a
 * well-formed name this version does not know is accepted (#10031). Malformed names and words that
 * switch reasoning instead of grading it, such as `auto`, are refused. An empty array is meaningful (explicit
 * "no reasoning" hides the effort control) and must be preserved, not cleared.
 */
export function readReasoningEfforts(raw: unknown, allowPersistent = false): { values?: string[]; error?: string } {
  if (raw === undefined) return {};
  if (!Array.isArray(raw)) return { error: "reasoningEfforts must be an array" };
  const rejected: string[] = [];
  const values: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string") return { error: "reasoningEfforts must contain only strings" };
    if (!isListableReasoningLevel(value) && !(allowPersistent && value === "persistent")) { rejected.push(value); continue; }
    if (!values.includes(value)) values.push(value);
  }
  if (rejected.length > 0) {
    return { error: `unsupported reasoning effort: ${rejected.join(", ")} (allowed: none, minimal, low, medium, high, xhigh, max, ultra, or another level name the provider uses${allowPersistent ? ", persistent" : ""})` };
  }
  // Canonical order: the catalog writes supported_reasoning_levels in input order and the
  // fallback default picks the first entry, so a caller-chosen order must not leak through.
  return { values: [...canonicalizeListedReasoningLevels(values), ...(values.includes("persistent") ? ["persistent"] : [])] };
}

export function readDefaultReasoningEffort(raw: unknown, efforts: string[] | undefined): { value?: string; error?: string } {
  if (raw === undefined) return {};
  if (raw === null) return { value: undefined };
  if (typeof raw !== "string" || !isListableReasoningLevel(raw)) {
    return { error: "defaultReasoningEffort must be a level name such as none, minimal, low, medium, high, xhigh, max or ultra" };
  }
  if (efforts === undefined || efforts.length === 0) {
    return { error: "defaultReasoningEffort requires a non-empty reasoningEfforts ladder" };
  }
  if (!efforts.includes(raw)) {
    return { error: `defaultReasoningEffort "${raw}" is not in the declared reasoningEfforts ladder` };
  }
  return { value: raw };
}
/**
 * Counts read back off the SERIALIZED document rather than recomputed from the input rows.
 * `modelsWithoutLimits` drives a GUI line claiming "these models ship without limits", so it
 * has to describe the bytes the user actually receives — a parallel reimplementation of the
 * core's "authoritative context window" rule would be free to drift from it silently.
 */
export function summarizeExportedModels(client: ExportClientId, document: unknown): { modelCount: number; modelsWithoutLimits: number } {
  // Each client counts its own document shape. The previous branch assumed
  // "anything that is not OpenCode must be Pi", which silently misread the
  // moment a third client existed.
  return EXPORT_CLIENTS[client].summarize(document);
}

export function arrivalState(
  config: OcxConfig,
  provider: string,
  row: { id: string; disabledByPolicy?: boolean },
  rows: readonly CatalogModel[],
): "enabled" | "auto-disabled" | "disabled" | "not-selected" {
  if ((config.disabledModels ?? []).some(slug => slugEquals(slug, provider, row.id))) {
    return row.disabledByPolicy === false ? "disabled" : "auto-disabled";
  }
  const candidate = rows.find(model => model.provider === provider && model.id === row.id) ?? { provider, id: row.id };
  if (antigravityFamilyDisabled(config, candidate, rows)) return "disabled";
  const selected = config.providers[provider]?.selectedModels ?? [];
  if (selected.length === 0) return "enabled";
  const keys = new Set(projectAntigravitySelectedModels(provider, selected, rows)
    .map(id => slugEquivalenceKey(routedSlug(provider, id))));
  return keys.has(slugEquivalenceKey(routedSlug(provider, row.id))) ? "enabled" : "not-selected";
}

export const MODEL_ID_LIST_ERROR = "models must be an array of model ids";

export function modelIdList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const ids = value.filter((entry): entry is string => typeof entry === "string");
  return ids.length > 0 || value.length === 0 ? ids : null;
}

export interface ModelRouteShared {
  ctx: ManagementContext;
  persistConfig: (config: OcxConfig) => void;
  convergeVisibleCatalogs: () => Promise<{ catalogRefresh: CatalogDisposition; clientIntegrations: unknown }>;
}
