// Shared client export model metadata.
import { getModelMetadata, resolveMetadataProvider } from "../../generated/model-metadata";
import { SCHEMA_REQUIRED_OUTPUT_BUDGET } from "./constants";
import { expandFastExportModels } from "./fast-models";
import { sanitizeCodexReasoningEfforts } from "../../reasoning-effort";
import type { ExportContext, OpencodeCatalogModel, ExportModel, ExportClientId, ManagedContribution } from "./contracts";
import { shouldInjectApiAuthHeader } from "../../codex/inject";


/** Validate the supplied catalog window (which may be a labelled vendor estimate). */
export function authoritativeContextWindow(contextWindow: number | undefined): number | undefined {
  if (typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0) {
    const integer = Math.floor(contextWindow);
    return integer > 0 ? integer : undefined;
  }
  return undefined;
}

/** A provider default can raise the required fallback only where it leaves half the window for input. */
export function outputBudgetFor(context: number, model: OpencodeCatalogModel): number {
  const known = knownOutputBudget(context, model);
  if (known !== undefined) return known;
  const requestDefault = authoritativeContextWindow(model.defaultMaxTokens) ?? 0;
  const fallback = Math.max(SCHEMA_REQUIRED_OUTPUT_BUDGET, Math.min(requestDefault, Math.floor(context / 2)));
  return Math.min(fallback, context);
}

/** Known model output limit without the schema stand-in, clamped to context. */
export function knownOutputBudget(context: number | undefined, model: OpencodeCatalogModel): number | undefined {
  const provider = model.provider ?? "";
  const metadata = getModelMetadata(resolveMetadataProvider(provider) ?? provider, model.id ?? model.namespaced);
  const limit = authoritativeContextWindow(model.maxTokens)
    ?? authoritativeContextWindow(metadata?.maxTokens);
  return limit === undefined || context === undefined ? limit : Math.min(limit, context);
}

/** Input limits are optional: unlike output, a missing limit needs no schema fallback. */
export function inputBudgetFor(context: number, model: OpencodeCatalogModel): number | undefined {
  const limit = authoritativeContextWindow(model.maxInputTokens);
  return limit === undefined || context === undefined ? limit : Math.min(limit, context);
}

export function copilotTokenLimits(model: ExportModel, context: number | undefined) {
  const output = knownOutputBudget(context, model);
  const input = authoritativeContextWindow(model.maxInputTokens);
  if (context !== undefined && output === context) return { prompt: undefined, output };
  const remaining = context !== undefined && output !== undefined ? context - output : undefined;
  const prompt = input === undefined ? remaining : Math.min(input, remaining ?? context ?? input);
  return { prompt, output };
}

export function opencodeModelLimit(model: OpencodeCatalogModel, context: number | undefined) {
  if (context === undefined) return undefined;
  const input = inputBudgetFor(context, model);
  return { context, output: outputBudgetFor(context, model), ...(input === undefined ? {} : { input }) };
}

/** Modalities a given client's schema will actually accept. */
const CLIENT_INPUT_MODALITIES: Record<"pi" | "gajae", ReadonlySet<string>> = {
  pi: new Set(["text", "image"]),
  gajae: new Set(["text", "image"]),
};

/** `null` means the model cannot be represented for this client — drop the row. */
export function inputModalitiesForClient(
  client: "pi" | "gajae",
  modalities: readonly string[] | undefined,
): string[] | null {
  const declared = modalities ?? [];
  if (declared.length === 0) return ["text"];
  const accepted = CLIENT_INPUT_MODALITIES[client];
  const kept: string[] = [];
  for (const value of declared) {
    if (accepted.has(value) && !kept.includes(value)) kept.push(value);
  }
  return kept.length > 0 ? kept : null;
}

/** Effort ladder a ZCode surface can offer as picker values, or undefined when the row has nothing selectable. */
export function zcodeSelectableEfforts(efforts: readonly string[] | undefined): string[] | undefined {
  const selectable = sanitizeCodexReasoningEfforts(efforts)?.filter(effort => effort !== "none");
  return selectable && selectable.length > 0 ? selectable : undefined;
}

// Input modalities opencode's model schema accepts (opencode.ai/config.json, both `modalities.input` and
// `modalities.output`).
const OPENCODE_INPUT_MODALITIES: ReadonlySet<string> = new Set(["text", "audio", "image", "video", "pdf"]);

/** Legacy per-model modality fields for one catalog row, or `undefined` when the row declares nothing. */
export function opencodeModelCapabilities(
  modalities: readonly string[] | undefined,
): { attachment: boolean; modalities: { input: string[]; output: string[] } } | undefined {
  const input: string[] = [];
  for (const value of modalities ?? []) {
    if (OPENCODE_INPUT_MODALITIES.has(value) && !input.includes(value)) input.push(value);
  }
  if (input.length === 0) return undefined;
  // `attachment` is what opencode's client gates pasting on; `modalities` refines it into
  // which kinds. Output is always text — nothing in the catalog declares otherwise.
  return { attachment: input.some(value => value !== "text"), modalities: { input, output: ["text"] } };
}

/** Label shared by every client: `"<displayName|id> (<native|provider|routed>)"`. */
export function exportModelLabel(model: OpencodeCatalogModel): string {
  const providerLabel = model.native ? "native" : (model.provider ?? "routed");
  const id = model.id ?? model.namespaced;
  if (model.displayName && model.displayName.length > 0) {
    return `${model.displayName} (${providerLabel})`;
  }
  return `${id} (${providerLabel})`;
}

/**
 * Shared precondition for every serializer: expand hub-approved Fast rows, drop duplicate
 * `namespaced` (first wins, native rows lead `/api/models`) and sort so calls with the same models
 * produce identical bytes.
 */
export function normalizeExportModels(models: readonly ExportModel[]): ExportModel[] {
  return expandFastExportModels(models)
    .sort((a, b) => (a.namespaced < b.namespaced ? -1 : a.namespaced > b.namespaced ? 1 : 0));
}

type ModelProjection<T> = (model: ExportModel, context: number | undefined) => T | undefined;

function projectModels<T>(models: readonly ExportModel[], project: ModelProjection<T>, emit: (entry: T, id: string) => void) {
  for (const model of normalizeExportModels(models)) {
    const entry = project(model, authoritativeContextWindow(model.contextWindow));
    if (entry !== undefined) emit(entry, model.namespaced);
  }
}

export function exportModelRecord<T>(models: readonly ExportModel[], project: ModelProjection<T>): Record<string, T> {
  const entries: Record<string, T> = {};
  projectModels(models, project, (entry, id) => { entries[id] = entry; });
  return entries;
}

export function exportModelList<T>(models: readonly ExportModel[], project: ModelProjection<T>): T[] {
  const entries: T[] = [];
  projectModels(models, project, entry => entries.push(entry));
  return entries;
}

/** Extra headers a non-loopback bind needs, or nothing on loopback. */
export function proxyAdmissionHeaders({ config, keylessInference }: Pick<ExportContext, "config" | "keylessInference">, envRef: string): Record<string, string> | undefined {
  const required = keylessInference === undefined ? shouldInjectApiAuthHeader(config) : !keylessInference;
  return required ? { "x-opencodex-api-key": envRef } : undefined;
}

/** One fragment at `path`, built from this client's own document. */
export function singleFragment(clientId: ExportClientId, path: readonly string[], value: unknown): ManagedContribution {
  return { clientId, fragments: [{ path, value }] };
}
