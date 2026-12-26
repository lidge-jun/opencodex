/**
 * Which reasoning ladder a management model row actually uses.
 *
 * model-rows.ts re-exports these. Discovery and export stay there.
 */
import { catalogModelEfforts, nativeReasoningEfforts } from "../../codex/catalog";
import { routedSlug } from "../../providers/slug-codec";
import type { OcxConfig } from "../../types";
import { modelRecordValue, sanitizeCodexReasoningEfforts } from "../../reasoning-effort";
import { SUPPORTED_NATIVE_OPENAI_SLUGS } from "../../codex/catalog/native-models";
import { enrichProviderFromRegistry } from "../../providers/derive";

/**
 * The ladder that actually applies to this model: an explicit declaration wins, then the
 * registry-enriched provider map, then the pinned native OpenAI table for a resold native id,
 * then the catalog's own effort hints.
 *
 * The registry enrichment is not optional. The catalog reads the enriched provider, so a registry
 * declaration (google-antigravity's `gemini-3.8-flash`, for one) IS the model's ladder; reading
 * the saved config alone would report no ladder for a model that has one.
 *
 * The catalog's own hints are the one source that costs a file read per lookup. `catalogLadders`
 * is the batched form of it: a roster projection resolves every routed id once and passes the map
 * down, instead of asking `catalogModelEfforts` per row and re-parsing the same file each time.
 * Omitting it keeps the single-model behaviour for every other caller.
 */
export type CatalogLadderLookup = ReadonlyMap<string, string[]>;

/** Catalog entries for routed rows carry the Codex-facing `provider/model` slug, never the bare id. */
function catalogLadder(ladders: CatalogLadderLookup | undefined, providerName: string, modelId: string): string[] | undefined {
  const slug = routedSlug(providerName, modelId);
  return ladders ? ladders.get(slug) : catalogModelEfforts([slug]).get(slug);
}

export function effectiveModelReasoningEfforts(config: OcxConfig, providerName: string, modelId: string, declaredEfforts?: string[], catalogLadders?: CatalogLadderLookup): string[] | undefined {
  // An empty array is a declaration, not an absence: the operator stored "this model has no
  // reasoning rungs", and falling through to the inherited ladder here would report a ladder the
  // row does not have and hand it back to the editor on the next refresh.
  if (Array.isArray(declaredEfforts)) return declaredEfforts;
  const provider = config.providers[providerName];
  if (provider) {
    const enriched = {
      ...provider,
      ...(provider.modelReasoningEfforts ? { modelReasoningEfforts: { ...provider.modelReasoningEfforts } } : {}),
    };
    enrichProviderFromRegistry(providerName, enriched);
    const raw = modelRecordValue(enriched.modelReasoningEfforts, modelId) ?? enriched.reasoningEfforts;
    // Mirrors `configuredReasoningEfforts`, the reader the wire actually uses: a stored array is a
    // declaration even when it sanitizes down to nothing, and only a missing entry inherits.
    if (Array.isArray(raw)) return sanitizeCodexReasoningEfforts(raw) ?? [];
  }
  // A provider reselling a native OpenAI id inherits that model's pinned ladder.
  if (SUPPORTED_NATIVE_OPENAI_SLUGS.has(modelId)) {
    const native = nativeReasoningEfforts(modelId);
    if (native.length > 0) return native;
  }
  const hits = catalogLadder(catalogLadders, providerName, modelId);
  if (hits && hits.length > 0) return hits;
  return undefined;
}

export function effectiveModelDefaultReasoningEffort(config: OcxConfig, providerName: string, modelId: string, declaredDefault?: string, efforts?: string[]): string | undefined {
  if (declaredDefault) return declaredDefault;
  const provider = config.providers[providerName];
  if (provider) {
    const stored = modelRecordValue(provider.modelDefaultReasoningEfforts, modelId);
    if (stored) return stored;
  }
  if (efforts && efforts.length > 0) {
    // The default is the ladder's own preference order, not its first entry: a model offering
    // low..high defaults to medium, and only a ladder that omits it falls back to low.
    if (efforts.includes("medium")) return "medium";
    if (efforts.includes("low")) return "low";
    return efforts[0];
  }
  return undefined;
}

/**
 * Whether the saved config really overrides reasoning for this model, decided by VALUE rather
 * than by key presence.
 *
 * The distinction is the whole point: OpenCodex writes the registry ladder (and its default) into
 * the provider config itself, so a bare `hasOwnProperty` test reports every registry-declared
 * model as hand-edited. An entry that resolves to the same ladder and default the model would
 * inherit anyway is not an override, and an editor that pre-fills an "override" checkbox from one
 * claims an edit nobody made.
 */
export function reasoningOverrideFor(config: OcxConfig, providerName: string, modelId: string, catalogLadders?: CatalogLadderLookup): boolean {
  const provider = config.providers[providerName];
  if (!provider) return false;
  const owns = (record: Record<string, unknown> | undefined) =>
    !!record && Object.prototype.hasOwnProperty.call(record, modelId);
  const ownsEfforts = owns(provider.modelReasoningEfforts as Record<string, unknown> | undefined);
  const ownsDefault = owns(provider.modelDefaultReasoningEfforts as Record<string, unknown> | undefined);
  if (!ownsEfforts && !ownsDefault) return false;
  if (ownsEfforts) {
    // `undefined` (nothing known) and `[]` (pinned to no rungs) are different facts, and joining
    // both to "" would report a pinned-empty ladder as no override at all.
    const ladderKey = (values: string[] | undefined) => (values === undefined ? null : values.join(","));
    const effective = effectiveModelReasoningEfforts(config, providerName, modelId, undefined, catalogLadders);
    const inherited = inheritedModelReasoningEfforts(config, providerName, modelId, catalogLadders);
    if (ladderKey(effective) !== ladderKey(inherited)) return true;
  }
  if (ownsDefault) {
    const effective = effectiveModelDefaultReasoningEffort(config, providerName, modelId);
    const inherited = inheritedModelDefaultReasoningEffort(config, providerName, modelId, catalogLadders);
    if (effective !== inherited) return true;
  }
  return false;
}

/** The ladder this model inherits when no per-model override exists. */
export function inheritedModelReasoningEfforts(config: OcxConfig, providerName: string, modelId: string, catalogLadders?: CatalogLadderLookup): string[] | undefined {
  const provider = config.providers[providerName];
  if (!provider) return undefined;
  const record = provider.modelReasoningEfforts;
  if (!record || !Object.prototype.hasOwnProperty.call(record, modelId)) {
    return effectiveModelReasoningEfforts(config, providerName, modelId, undefined, catalogLadders);
  }
  const next = { ...record };
  delete next[modelId];
  const stripped = { ...provider, modelReasoningEfforts: next };
  const view = { ...config, providers: { ...config.providers, [providerName]: stripped } };
  return effectiveModelReasoningEfforts(view, providerName, modelId, undefined, catalogLadders);
}

/** The default this model inherits when no per-model default override exists. */
export function inheritedModelDefaultReasoningEffort(config: OcxConfig, providerName: string, modelId: string, catalogLadders?: CatalogLadderLookup): string | undefined {
  const provider = config.providers[providerName];
  if (!provider) return undefined;
  const record = provider.modelDefaultReasoningEfforts;
  if (!record || !Object.prototype.hasOwnProperty.call(record, modelId)) {
    return effectiveModelDefaultReasoningEffort(
      config, providerName, modelId, undefined, effectiveModelReasoningEfforts(config, providerName, modelId, undefined, catalogLadders),
    );
  }
  const next = { ...record };
  delete next[modelId];
  const stripped = { ...provider, modelDefaultReasoningEfforts: next };
  const view = { ...config, providers: { ...config.providers, [providerName]: stripped } };
  return effectiveModelDefaultReasoningEffort(
    view, providerName, modelId, undefined, effectiveModelReasoningEfforts(view, providerName, modelId, undefined, catalogLadders),
  );
}


/**
 * `/api/models` row → the narrower input the client-config serializers accept.
 *
 * A row's `exportMetadata`, when present, is the authority: custom rows project through it
 * because their own fields are stored overrides (an absent field means "not overridden"),
 * and routed/native rows carry the declared default in it because the row-level
 * `defaultReasoningEffort` is the picker's preference order, whose medium → low → first
 * fallback fabricates a default no source declared.
 */
