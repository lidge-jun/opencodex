import { anthropicModelCapabilities } from "./anthropic-model-capabilities";
import { keepReasoningLevels } from "../../reasoning-effort";
import { type ProviderModelsApiItem } from "../../providers/model-discovery";
import type { CatalogModel } from "./parsing";

export type { ProviderModelsApiItem } from "../../providers/model-discovery";

/** GLM-5.2 and its 1M alias: the full five-tier ladder including `max`. */
export function isGlm52ModelId(id: string): boolean {
  const normalized = id.trim().toLowerCase();
  return normalized === "glm-5.2" || normalized === "glm-5.2[1m]";
}
/**
 * GLM-5.3 and its 1M alias. 260814: docs.z.ai/devpack/latest-model folds every incoming
 * effort into three effective tiers (low/minimal/light -> low, medium/high -> high,
 * xhigh/max/ultra -> max), so a boolean capability must not be expanded to five rows.
 */
export function isGlm53ModelId(id: string): boolean {
  const normalized = id.trim().toLowerCase();
  return normalized === "glm-5.3" || normalized === "glm-5.3[1m]";
}

function plainRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
export const MODEL_DISCOVERY_METADATA_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

export function positiveSafeInteger(...values: unknown[]): number | undefined {
  return values.find(value => typeof value === "number" && Number.isSafeInteger(value) && value > 0) as number | undefined;
}

/** Bound inspection of untrusted upstream context ladders. */
const MAX_CONTEXT_WINDOW_RUNGS = 8;

/**
 * The widest rung of a selectable context ladder an upstream published, if it published one.
 *
 * A lane that offers a long-context rung announces the whole ladder and reports its default
 * rung as the effective window. The capacity is the widest rung, not the default one.
 */
function widestContextWindowRung(value: unknown): number | undefined {
  if (!Array.isArray(value)) return undefined;
  let widest: number | undefined;
  for (const rung of value.slice(0, MAX_CONTEXT_WINDOW_RUNGS)) {
    const window = positiveSafeInteger(rung);
    if (window !== undefined && (widest === undefined || window > widest)) widest = window;
  }
  return widest;
}

function normalizedMetadataString(raw: string, maxLength: number): string | undefined {
  if (raw.length > maxLength * 4 || MODEL_DISCOVERY_METADATA_CONTROL_CHARS.test(raw)) return undefined;
  const normalized = raw.trim().toLowerCase().replace(/\s+/g, "-").slice(0, maxLength);
  return normalized || undefined;
}

function normalizedStringList(value: unknown, maxItems = 32, maxLength = 64): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  const maxInspectedItems = Math.max(maxItems * 8, maxItems);
  for (let i = 0; i < value.length && i < maxInspectedItems; i += 1) {
    const raw = value[i];
    if (typeof raw !== "string") continue;
    const normalized = normalizedMetadataString(raw, maxLength);
    if (normalized && !out.includes(normalized)) out.push(normalized);
    if (out.length >= maxItems) break;
  }
  return out.length > 0 ? out : undefined;
}

function modelCapabilities(item: ProviderModelsApiItem): string[] | undefined {
  const metadata = plainRecord(item.metadata);
  const metadataCapabilities = metadata?.capabilities;
  const capabilityRecord = plainRecord(metadataCapabilities)
    ?? plainRecord(item.capabilities)
    ?? plainRecord(item.features);
  const out = new Set<string>();
  for (const list of [item.capabilities, item.features, item.supported_features, metadataCapabilities]) {
    for (const capability of normalizedStringList(list) ?? []) out.add(capability);
  }
  const capabilityFields = capabilityRecord ?? {};
  let inspectedCapabilityFields = 0;
  for (const key in capabilityFields) {
    if (!Object.hasOwn(capabilityFields, key)) continue;
    inspectedCapabilityFields += 1;
    if (inspectedCapabilityFields > 256 || out.size >= 32) break;
    if (capabilityFields[key] === true) {
      const normalized = normalizedMetadataString(key, 64);
      // NanoGPT detailed rows use tool_calling for the canonical tools capability.
      if (normalized) out.add(normalized === "tool_calling" ? "tools" : normalized);
    }
  }
  for (const field of ["supports_tools", "supports_tool_calling", "supports_function_calling"] as const) {
    if (item[field] === true) out.add("tools");
  }
  for (const field of ["supports_reasoning", "reasoning"] as const) {
    if (item[field] === true) out.add("reasoning");
  }
  return out.size > 0 ? [...out].filter(Boolean).slice(0, 32) : undefined;
}

export function modelInputModalities(
  item: ProviderModelsApiItem,
  capabilities: readonly string[] | undefined,
): string[] | undefined {
  const metadata = plainRecord(item.metadata);
  const capabilityRecord = plainRecord(metadata?.capabilities)
    ?? plainRecord(item.capabilities)
    ?? plainRecord(item.features);
  const explicit = normalizedStringList(
    item.input_modalities
      ?? item.modalities
      ?? metadata?.input_modalities
      ?? capabilityRecord?.input_modalities
      ?? plainRecord(item.architecture)?.input_modalities,
    8,
    24,
  )?.filter(value => (
    // Codex parses `input_modalities` as a closed enum of text | image | audio. A provider that
    // advertises anything else (zenmux reports "video") must not reach the catalog: Codex rejects
    // the whole file, so plugins, apps and MCP servers all stop loading over one model's metadata.
    value === "text" || value === "image" || value === "audio"
  ));
  if (explicit && explicit.length > 0) return explicit;
  const architecture = plainRecord(item.architecture);
  const architectureModality = typeof architecture?.modality === "string"
    ? normalizedMetadataString(architecture.modality, 64)
    : undefined;
  if (architectureModality?.includes("->")) {
    const [rawInput = ""] = architectureModality.split("->");
    const inferred = rawInput
      .split("+")
      .filter(value => value === "text" || value === "image" || value === "audio");
    if (inferred.length > 0) return [...new Set(inferred)];
  }
  // GitHub Copilot nests vision support one level down as `capabilities.supports.vision`, so the
  // flat read alone finds nothing and every Copilot model falls through to `["text"]` — Codex then
  // refuses image attachments on models that accept them.
  const nestedSupports = plainRecord(capabilityRecord?.supports);
  const explicitVisionSupport = typeof capabilityRecord?.vision === "boolean"
    ? capabilityRecord.vision
    : typeof nestedSupports?.vision === "boolean"
      ? nestedSupports.vision
      : undefined;
  if (explicitVisionSupport === false) return ["text"];
  if (explicitVisionSupport === true || capabilities?.some(value => (
    value === "vision" || value === "image-input" || value === "image_input"
    // llama.cpp and Ollama-compatible servers report vision as "multimodal" —
    // it is the only image signal those servers emit. Mapped to the
    // closed `text|image` enum rather than passed through: an out-of-enum
    // modality makes Codex reject the entire catalog file.
    || value === "multimodal"
  ))) {
    return ["text", "image"];
  }
  // OpenGateway publishes modalities as { input: [...], output: [...] }, not an array.
  // Append this fallback after all recognized signals so existing providers keep their
  // resolution, and retain Codex's closed enum rather than advertising output modalities.
  const nestedInput = normalizedStringList(plainRecord(item.modalities)?.input, 8, 24)
    ?.map(value => value === "image/jpeg" || value === "image/png" || value === "image/gif" || value === "image/webp"
      ? "image" : value)
    .filter(value => value === "text" || value === "image" || value === "audio");
  return nestedInput && nestedInput.length > 0 ? [...new Set(nestedInput)] : undefined;
}

const DISCOVERED_PRICING_RATE_PATTERN = /^-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?$/;

function discoveredPricingRate(value: unknown): number | undefined {
  const numeric = typeof value === "number"
    ? value
    : typeof value === "string" && DISCOVERED_PRICING_RATE_PATTERN.test(value.trim())
      ? Number(value.trim())
      : undefined;
  if (numeric === undefined || !Number.isFinite(numeric) || numeric < 0) return undefined;
  return numeric;
}

// Only a complete pair of zero prices with no unsupported charges proves a model is free.
// Ignore id suffixes and local cost estimates.
export function discoveredPricingStatus(item: ProviderModelsApiItem, providerName?: string): "free" | "paid" | "unknown" {
  const flat = [item.pricing, plainRecord(item.metadata)?.pricing]
    .filter(value => value !== undefined)
    .map(discoveredFlatPricingStatus);
  const text = plainRecord(item.cost)?.text;
  const go = text === undefined ? undefined : discoveredGoTextPricingStatus(text);
  if (go === "paid" || flat.includes("paid")) return "paid";
  if (go === "unknown" || flat.includes("unknown")) return "unknown";
  if (flat.length > 0) return "free";
  // The standalone classifier accepts either schema. Catalog rows know which provider published it.
  return go === "free" && (providerName === undefined || providerName === "opencode-go") ? "free" : "unknown";
}

function discoveredFlatPricingStatus(value: unknown): "free" | "paid" | "unknown" {
  const pricing = plainRecord(value);
  if (!pricing) return "unknown";
  const rates = Object.entries(pricing)
    .filter(([key, value]) => !(
      (key === "currency" && typeof value === "string" && /^[A-Z]{3}$/.test(value)) ||
      (key === "unit" && typeof value === "string" && (value === "per_token" || value === "per_million_tokens"))
    ))
    .map(([, value]) => discoveredPricingRate(value));
  if (rates.some(rate => rate !== undefined && rate > 0)) return "paid";
  if (rates.some(rate => rate === undefined)) return "unknown";
  const prompt = discoveredPricingRate(pricing.prompt ?? pricing.input);
  const completion = discoveredPricingRate(pricing.completion ?? pricing.output);
  if (prompt === undefined || completion === undefined) return "unknown";
  return "free";
}

/**
 * OpenCode Go publishes `cost.text` instead of a flat `pricing` object. Input and output
 * prices are required. A present cache rate counts too, so a zero generation price cannot hide
 * a paid cache. An incomplete or non-numeric cost is unknown, never free.
 */
function discoveredGoTextPricingStatus(value: unknown): "free" | "paid" | "unknown" {
  const text = plainRecord(value);
  if (!text) return "unknown";
  const rates: Array<number | undefined> = [];
  // Unknown fields can describe additional charges. Keep looking for known positive rates.
  if (Object.keys(text).some(key => key !== "input" && key !== "output")) rates.push(undefined);
  for (const side of [plainRecord(text.input), plainRecord(text.output)]) {
    rates.push(discoveredPricingRate(side?.price));
    if (!side) continue;
    if (Object.keys(side).some(key => key !== "price" && key !== "cache")) rates.push(undefined);
    if (!("cache" in side)) continue;
    const cache = plainRecord(side.cache);
    if (!cache || Object.keys(cache).length === 0) rates.push(undefined);
    for (const [key, rate] of Object.entries(cache ?? {})) {
      rates.push(key === "read" || key === "write" ? discoveredPricingRate(rate) : undefined);
    }
  }
  if (rates.some(rate => rate !== undefined && rate > 0)) return "paid";
  return rates.includes(undefined) ? "unknown" : "free";
}

function discoveredTokenLimits(
  providerName: string,
  item: ProviderModelsApiItem,
  metadata: Record<string, unknown> | undefined,
  capabilityRecord: Record<string, unknown> | undefined,
  anthropic: ReturnType<typeof anthropicModelCapabilities>,
) {
  const limits = plainRecord(metadata?.limits);
  const capabilityLimits = plainRecord(plainRecord(item.capabilities)?.limits);
  // Go publishes its live limits under a singular limit object.
  const goLimits = providerName === "opencode-go" ? plainRecord(item.limit) : undefined;
  const contextWindow =
    positiveSafeInteger(
      limits?.max_context_length,
      // GitHub Copilot reports the live context window here instead of in the metadata or top-level
      // fields used by other OpenAI-compatible catalogs.
      capabilityLimits?.max_context_window_tokens,
      metadata?.context_length,
      item.context_length,
      item.context_size,
      item.max_model_len,
      item.max_context_length,
      // Prefer the served llama.cpp window to its training maximum.
      plainRecord(item.meta)?.n_ctx,
      plainRecord(item.meta)?.n_ctx_train,
      capabilityRecord?.context_length,
      // Grok reports the default separately from its widest selectable window.
      widestContextWindowRung(item.context_windows),
      item.context_window,
      goLimits?.context,
    );
  const maxInputTokens = positiveSafeInteger(limits?.max_input_tokens, item.max_input_tokens);
  const maxOutputTokens = positiveSafeInteger(
    capabilityRecord?.max_output_tokens,
    limits?.max_output_tokens,
    metadata?.max_output_tokens,
    item.max_output_tokens,
    goLimits?.output,
    anthropic?.maxOutputTokens,
  );
  return { contextWindow, maxInputTokens, maxOutputTokens };
}

export function catalogHintsFromModelsApiItem(providerName: string, item: ProviderModelsApiItem): Partial<CatalogModel> {
  const metadata = plainRecord(item.metadata);
  const capabilityRecord = plainRecord(metadata?.capabilities) ?? plainRecord(item.capabilities);
  const reasoningCapabilities: Partial<CatalogModel> = {};
  for (const [wire, field] of [
    ["supports_reasoning", "supportsReasoning"],
    ["supports_thinking_toggle", "supportsThinkingToggle"],
    ["supports_reasoning_effort", "supportsReasoningEffort"],
    ["default_thinking_enabled", "defaultThinkingEnabled"],
  ] as const) {
    if (typeof capabilityRecord?.[wire] === "boolean") reasoningCapabilities[field] = capabilityRecord[wire];
  }
  const anthropic = anthropicModelCapabilities(item);
  const { contextWindow, maxInputTokens, maxOutputTokens } = discoveredTokenLimits(
    providerName, item, metadata, capabilityRecord, anthropic,
  );
  // Some OpenAI-compatible catalogs expose the selectable ladder under
  // `reasoning_parameters.efforts` instead of the older `reasoning_efforts` key.
  // Treat both as model metadata: otherwise a valid upstream capability disappears
  // before client exporters (including omp) can advertise it.
  const reasoningParameters = plainRecord(item.reasoning_parameters)
    ?? plainRecord(metadata?.reasoning_parameters)
    ?? plainRecord(capabilityRecord?.reasoning_parameters);
  const rawReasoningEfforts = capabilityRecord?.reasoning_effort
    ?? item.reasoning_efforts
    ?? reasoningParameters?.efforts
    ?? anthropic?.efforts;
  // One character more than a level name can have, so that a longer one is dropped and not cut to fit.
  const listedReasoningEfforts = normalizedStringList(rawReasoningEfforts, 16, 33);
  const reasoningEfforts = reasoningCapabilities.supportsReasoning === false || reasoningCapabilities.supportsReasoningEffort === false ? []
    : listedReasoningEfforts
    ? keepReasoningLevels(listedReasoningEfforts)
    : typeof rawReasoningEfforts === "boolean"
      ? (rawReasoningEfforts
        ? ((providerName === "neuralwatt" || providerName === "zai") && isGlm53ModelId(item.id)
          ? ["low", "high", "max"]
          : (providerName === "neuralwatt" || providerName === "zai") && isGlm52ModelId(item.id)
            ? ["low", "medium", "high", "xhigh", "max"]
            : ["low", "medium", "high", "xhigh"])
        : [])
      : undefined;
  const capabilities = modelCapabilities(item);
  const inputModalities = modelInputModalities(item, capabilities) ?? anthropic?.inputModalities;
  const pricingStatus = discoveredPricingStatus(item, providerName);
  return {
    ...(contextWindow && contextWindow > 0 ? { contextWindow } : {}),
    ...(maxInputTokens && maxInputTokens > 0 ? { maxInputTokens } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...reasoningCapabilities,
    ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
    ...(inputModalities ? { inputModalities } : {}),
    ...(capabilities ? { capabilities } : {}),
    // Omitted when the classification is "unknown", following this function's existing
    // contract that an unknown property is absent rather than present-and-empty. Callers
    // that need to tell "provider published no prices" from "this build does not classify"
    // call discoveredPricingStatus directly.
    ...(pricingStatus !== "unknown" ? { pricingStatus } : {}),
  };
}

export function boundedOwnedBy(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) return undefined;
  if (MODEL_DISCOVERY_METADATA_CONTROL_CHARS.test(value)) return undefined;
  return value;
}
