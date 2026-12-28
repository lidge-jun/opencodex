/**
 * Anthropic-flavor /v1/models entries in the official ModelInfo shape
 * (anthropic-sdk-typescript@9e46760 src/resources/models.ts — devlog 131).
 *
 * Why full ModelInfo: Claude Desktop 3P discovery is the only channel that can
 * carry per-model capabilities (effort ladder / thinking types); the static
 * inferenceModels schema has no capability fields. Claude Code CLI 2.1.207 strips
 * unknown fields, so the richer shape is backward-safe (audit 133 R1#4).
 *
 * Honesty rules (audit 133 R2#1/R2#2/R3#2/R4#1):
 *  - native ladders start from the injected catalog but advertise ONLY rungs that
 *    survive nativeEffortClamp as identity (`(clamp(r) ?? r) === r`), ultra excluded;
 *  - routed ladders use the adapter-reported CatalogModel.reasoningEfforts only —
 *    no ladder means effort.supported:false, never a guess;
 *  - created_at is a fixed constant; max_input_tokens is authoritative-or-null;
 *    max_tokens is always null (no authoritative output limit exists proxy-side).
 */
import { orderForModelPicker, catalogModelEfforts, nativeEffortClamp, nativeOpenAiContextWindow, nativeOpenAiMaxInputTokens, type CatalogModel, type NativeContextLimitsInput } from "../codex/catalog";
import { claudeCodeAlias, claudeCodeNativeAlias } from "./alias";
import { cursorFastIdFor } from "../adapters/cursor/catalog";
import { desktop3pAlias } from "./desktop-3p";
import { AUTO_CONTEXT_OFF, shouldMarkOneMillion, UNPAIRED_AUTO_CONTEXT, type AutoContextMode } from "./context-windows";
import { isAnthropicClaudeRoute } from "./long-context";
import { configuredRoutedModelLabel } from "../codex/catalog/model-hints";
import { nativeModelSupportsPersistent } from "../codex/catalog/persistent-reasoning";
import { persistentSelectorId } from "./persistent-mode";
import type { OcxConfig } from "../types";

const MODEL_INFO_CREATED_AT = "2026-01-01T00:00:00Z";
const ANTHROPIC_EFFORT_RUNGS = new Set(["low", "medium", "high", "xhigh", "max"]);
const ONE_MILLION = 1_000_000;

interface CapabilitySupport { supported: boolean }

function cap(supported: boolean): CapabilitySupport {
  return { supported };
}

function effortCapability(ladder: readonly string[]) {
  const rungs = new Set(ladder.filter(r => ANTHROPIC_EFFORT_RUNGS.has(r)));
  const supported = rungs.size > 0;
  return {
    supported,
    low: cap(rungs.has("low")),
    medium: cap(rungs.has("medium")),
    high: cap(rungs.has("high")),
    max: cap(rungs.has("max")),
    xhigh: supported ? cap(rungs.has("xhigh")) : null,
  };
}

function modelCapabilities(
  ladder: readonly string[],
  imageInput: boolean,
  thinkingCapabilities?: Pick<CatalogModel, "supportsReasoning" | "supportsThinkingToggle" | "supportsReasoningEffort">,
) {
  const reasoningSupported = thinkingCapabilities?.supportsReasoning !== false;
  const discoveredEffort = effortCapability(ladder);
  const effort = reasoningSupported && thinkingCapabilities?.supportsReasoningEffort !== false
    ? discoveredEffort
    : effortCapability([]);
  // Keep the old ladder projection only while the relevant axis is unknown. An explicit
  // toggle proves `enabled`; a usable effort rung proves `adaptive`; neither implies the other.
  // This lets clients select MiMo's enabled-only switch without inventing effort.
  const adaptive = effort.supported;
  const enabled = reasoningSupported && (thinkingCapabilities?.supportsThinkingToggle === true
    || (thinkingCapabilities?.supportsThinkingToggle === undefined && effort.supported));
  const thinkingSupported = thinkingCapabilities?.supportsReasoning ?? (adaptive || enabled);
  return {
    batch: cap(false),
    citations: cap(false),
    code_execution: cap(false),
    context_management: {
      supported: false,
      clear_thinking_20251015: null,
      clear_tool_uses_20250919: null,
      compact_20260112: null,
    },
    effort,
    image_input: cap(imageInput),
    pdf_input: cap(false),
    structured_outputs: cap(false),
    thinking: thinkingSupported
      ? { supported: true, types: { adaptive: cap(adaptive), enabled: cap(enabled) } }
      : { supported: false, types: { adaptive: cap(false), enabled: cap(false) } },
  };
}

/** Native ladder: catalog rungs that the native effort clamp passes through as identity. */
export function nativeEffectiveLadder(slug: string): string[] {
  const ladder = catalogModelEfforts([slug]).get(slug) ?? [];
  return ladder.filter(r => r !== "ultra" && (nativeEffortClamp(slug, r) ?? r) === r);
}

export interface AnthropicModelInfo {
  id: string;
  display_name: string;
  type: "model";
  created_at: string;
  capabilities: ReturnType<typeof modelCapabilities>;
  max_input_tokens: number | null;
  max_tokens: null;
  /**
   * Claude Code (>= 2.1.257) shows this under the picker row instead of the generic
   * "From gateway". Readable (CLI) rows only; Desktop 3P rows keep the ModelInfo shape.
   */
  description?: string;
}

function modelInfo(
  id: string,
  displayName: string,
  ladder: readonly string[],
  imageInput: boolean,
  contextWindow?: number,
  description?: string,
  thinkingCapabilities?: Pick<CatalogModel, "supportsReasoning" | "supportsThinkingToggle" | "supportsReasoningEffort">,
): AnthropicModelInfo {
  return {
    id,
    display_name: displayName,
    type: "model",
    created_at: MODEL_INFO_CREATED_AT,
    capabilities: modelCapabilities(ladder, imageInput, thinkingCapabilities),
    max_input_tokens: typeof contextWindow === "number" && contextWindow > 0 ? contextWindow : null,
    max_tokens: null,
    ...(description === undefined ? {} : { description }),
  };
}

/**
 * Routed-row label resolver for `buildAnthropicModelInfos`: `customModels[].displayName` first,
 * then the provider's `modelDisplayNames` entry. `CatalogModel.displayName` is not used because
 * it also carries Codex-only alias and catalog-metadata names.
 */
export function configuredRoutedDisplayName(config: Pick<OcxConfig, "providers" | "customModels">) {
  return (model: Pick<CatalogModel, "provider" | "id">) => configuredRoutedModelLabel(config, model.provider, model.id);
}

/**
 * Which id family the discovery list carries (devlog 050): Claude Code (CLI)
 * gets readable `ocx-claude-*` ids; Claude Desktop keeps its profile's
 * `claude-fable-5-p<code>` ids (legacy no-profile callers use hash aliases). Both families
 * decode in resolveInboundModel regardless of the style served here.
 */
export type AnthropicIdStyle = "desktop3p" | "readable";

/** Build discovery rows; a Desktop resolver can return undefined to withhold an unbound ID. */
export function buildAnthropicModelInfos(
  nativeSlugs: readonly string[],
  routedModels: readonly CatalogModel[],
  auto: AutoContextMode = AUTO_CONTEXT_OFF,
  idStyle: AnthropicIdStyle = "desktop3p",
  aliasForRoute: (provider: string, modelId: string) => string | undefined = desktop3pAlias,
  nativeContextCap?: NativeContextLimitsInput,
  fastMode?: boolean,
  // Presence is the feature gate: the caller passes undefined when `fastRows` is off, so a
  // default install publishes nothing. The predicate answers ELIGIBILITY, not enablement.
  fastRows?: (model: CatalogModel | { provider: string; id: string }) => boolean,
  ordering?: { modelPickerOrder?: readonly string[]; modelPickerOrderMode?: OcxConfig["modelPickerOrderMode"]; featured?: readonly string[] },
  // Operator label for a routed row (`providers.<p>.modelDisplayNames`); undefined keeps the
  // raw-id label. Native rows never consult it, so a configured name cannot rename a native.
  routedDisplayName?: (model: CatalogModel) => string | undefined,
  // Judged per base selector: the Fast row and the plain row can each lose their Persistent id to a real one.
  persistentEligible?: (baseId: string) => boolean,
): AnthropicModelInfo[] {
  const out: AnthropicModelInfo[] = [];
  const seen = new Set<string>();
  // Every id the loops below will really emit, computed BEFORE either runs. `seen` alone is
  // not enough: it grows as they run, so whether a synthetic id collided with a real one
  // would depend on iteration order. With both `foo` and a real `foo--fast` in the roster,
  // the synthetic id for `foo` IS the real model's id, and whichever ran first would win it.
  const realDiscoveryIds = new Set<string>([
    ...nativeSlugs.map(slug => (
      idStyle === "readable" ? claudeCodeNativeAlias(slug) : aliasForRoute("native", slug)
    )),
    ...routedModels.map(m => {
      // The same asymmetry the routed loop applies: readable uses the LISTED id, so a
      // fastMode-rewritten Cursor row is counted under the id it is really published as,
      // while Desktop 3P hashes the RAW id.
      const listed = fastMode === true && m.provider === "cursor" && idStyle === "readable"
        ? cursorFastIdFor(m.id) ?? m.id
        : m.id;
      return idStyle === "readable"
        ? claudeCodeAlias(m.provider, listed)
        : aliasForRoute(m.provider, m.id);
    }),
  ].filter((id): id is string => typeof id === "string" && id.length > 0));
  // [1m] picker variant (devlog 260712 B1; widened in devlog/_plan/261009_claude_1m_default/020):
  // Claude Code accounts exactly 1M for ids carrying the marker (2.1.207 binary: /\[1m\]/i -> 1e6,
  // compaction preserved). A discovery client may lack CLAUDE_CODE_AUTO_COMPACT_WINDOW, so the
  // rule is the fixed unpaired one (long-context.ts), not the configurable launch compact window:
  // a custom 350k window must not re-admit a 372k route (#854). The server's auto mode only turns
  // widening off (autoContext: false / maxContextTokens), falling back to >= 1M. Base and Fast
  // rows stay unmarked: this list is a choice list. Guards (audit R1#11): same dedupe set, never
  // double-suffix.
  const variantMode = auto.enabled ? UNPAIRED_AUTO_CONTEXT : AUTO_CONTEXT_OFF;
  const push1mVariant = (
    base: AnthropicModelInfo,
    contextWindow: number | undefined,
    maxInputTokens?: number,
    selectorId?: string,
    mode: AutoContextMode = variantMode,
  ) => {
    // A window >= 1M always earns the row; a long window earns it under the unpaired rule,
    // because an overflow is answered as `prompt is too long`, which Claude Code compacts on.
    if (!shouldMarkOneMillion(contextWindow, mode)) return;
    if (base.id.includes("[1m]")) return;
    const id = selectorId ?? `${base.id}[1m]`;
    if (seen.has(id)) return;
    seen.add(id);
    // The marker fixes Claude Code's accounting at 1e6, but a model may accept less input
    // than that — a routed GPT-5.6 row runs a 1,050,000 window while refusing past 922,000
    // (measured — see devlog/_plan/260817_native_gpt56_1m_context/001_measurement_evidence.md).
    // Advertising the flat 1e6 there would invite mid-session context_length_exceeded, so the
    // variant reports whichever of the two is smaller.
    // A long window under 1M must not be advertised as 1e6 input either.
    const ceiling = typeof maxInputTokens === "number" && maxInputTokens > 0 ? maxInputTokens : contextWindow;
    const advertised = typeof ceiling === "number" && ceiling > 0 ? Math.min(ONE_MILLION, ceiling) : ONE_MILLION;
    out.push({ ...base, id, display_name: `${base.display_name} · 1M`, max_input_tokens: advertised });
  };
  /**
   * Publish a Fast sibling beside a row, following `push1mVariant` rather than the
   * `fastMode` rewrite below: `fastMode` is a global switch with no per-request choice, so
   * it REPLACES the listed id, while a selector has to leave the default pickable beside it.
   *
   * Because it only ADDS a row, it is safe for the Desktop 3P hashed style too — the
   * exclusion `fastMode` needs exists because rewriting a hash strands a saved selection.
   */
  const pushFastVariant = (base: AnthropicModelInfo) => {
    const id = `${base.id}--fast`;
    // A real model always wins its own id, whatever the iteration order.
    if (realDiscoveryIds.has(id) || seen.has(id)) return;
    seen.add(id);
    const fast = {
      ...base,
      id,
      display_name: `${base.display_name} · Fast`,
      // Fast picks a different tier/variant, so the picker line says so like the name does.
      ...(base.description === undefined ? {} : { description: `${base.description} · Fast` }),
    };
    out.push(fast);
    return fast;
  };
  const pushPersistentVariant = (base: AnthropicModelInfo) => {
    const id = persistentSelectorId(base.id);
    if (realDiscoveryIds.has(id) || seen.has(id)) return;
    seen.add(id);
    const persistent = {
      ...base,
      id,
      display_name: `${base.display_name} · Persistent`,
      ...(base.description === undefined ? {} : { description: `${base.description} · Persistent` }),
    };
    out.push(persistent);
    return persistent;
  };
  for (const slug of nativeSlugs) {
    const id = idStyle === "readable" ? claudeCodeNativeAlias(slug) : aliasForRoute("native", slug);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const nativeWindow = nativeOpenAiContextWindow(slug, nativeContextCap);
    const nativeMaxInput = nativeOpenAiMaxInputTokens(slug, nativeContextCap);
    // max_input_tokens is an INPUT limit, so it follows the measured input ceiling rather
    // than the total window whenever the model publishes one.
    const description = idStyle === "readable" ? `Routed by OpenCodex to native ${slug}` : undefined;
    const info = modelInfo(id, `${slug} (native)`, nativeEffectiveLadder(slug), true, nativeMaxInput ?? nativeWindow, description);
    out.push(info);
    push1mVariant(info, nativeWindow, nativeMaxInput);
    // Natives too, not only routed rows: gpt-5.6-sol is the flagship Fast model, and
    // omitting it would leave this surface without the model the feature exists for.
    let fast: AnthropicModelInfo | undefined;
    if (fastRows?.({ provider: "native", id: slug }) === true) {
      fast = pushFastVariant(info);
      if (fast) push1mVariant(fast, nativeWindow, nativeMaxInput);
    }
    // Readable only: the Claude ingress decodes the marker on readable ids, while a Desktop 3P
    // hash is registered per id and has no Persistent sibling to resolve.
    if (idStyle === "readable" && nativeModelSupportsPersistent(slug)) {
      for (const base of fast ? [info, fast] : [info]) {
        if (persistentEligible?.(base.id) === false) continue;
        const persistent = pushPersistentVariant(base);
        if (persistent) push1mVariant(persistent, nativeWindow, nativeMaxInput);
      }
    }
  }
  const nativeEnd = out.length;
  const routedGroups = new Map<CatalogModel, AnthropicModelInfo[]>();
  for (const m of routedModels) {
    // Global Fast has no toggle on this surface, so the fast identity is what gets listed —
    // a client here can only pick a listed id. Limited to the readable CLI style: Desktop 3P
    // ids are hashed from the model name, so rewriting them would strand a saved selection.
    const fastModelId = fastMode === true && m.provider === "cursor" && idStyle === "readable"
      ? cursorFastIdFor(m.id)
      : undefined;
    const listedModelId = fastModelId ?? m.id;
    const id = idStyle === "readable"
      ? claudeCodeAlias(m.provider, listedModelId)
      : aliasForRoute(m.provider, m.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const groupStart = out.length;
    const ladder = Array.isArray(m.reasoningEfforts) ? m.reasoningEfforts : [];
    const imageInput = Array.isArray(m.inputModalities) ? m.inputModalities.includes("image") : false;
    // max_input_tokens is an input limit, so a row that publishes a lower input ceiling than
    // its window (native GPT-5.6 forwarded through a provider: 922k under 1.05M) reports the
    // ceiling. Rows without one keep reporting the window, as before.
    const routedMaxInput = typeof m.maxInputTokens === "number" && m.maxInputTokens > 0
      ? (typeof m.contextWindow === "number" && m.contextWindow > 0
        ? Math.min(m.maxInputTokens, m.contextWindow)
        : m.maxInputTokens)
      : undefined;
    const description = idStyle === "readable" ? `Routed by OpenCodex to ${m.provider}/${listedModelId}` : undefined;
    // The label is keyed by the raw id, so a fastMode-rewritten Cursor row keeps its listed id.
    const label = (fastModelId === undefined ? routedDisplayName?.(m) : undefined) ?? listedModelId;
    const info = modelInfo(id, `${label} (${m.provider})`, ladder, imageInput, routedMaxInput ?? m.contextWindow, description, m);
    out.push(info);
    // Anthropic passthrough guard (audit 021 #3): never auto-widen canonical claude
    // routes — only a genuine >=1M window earns the variant row there.
    // Claude Code groups canonical Fable ids before it compares the [1m] marker. This
    // reversible alias only separates picker families; it is not an OpenAI-native route.
    // The Messages ingress restores the canonical Anthropic id before passthrough.
    const oneMillionSelector = idStyle === "readable"
      && m.provider === "anthropic"
      && listedModelId.startsWith("claude-fable-")
      ? `${claudeCodeNativeAlias(listedModelId)}[1m]`
      : undefined;
    push1mVariant(info, m.contextWindow, routedMaxInput, oneMillionSelector, isAnthropicClaudeRoute(m.provider, m.id) ? AUTO_CONTEXT_OFF : variantMode);
    // The whole model is passed, not a (provider, id) pair: a combo row lives in its own
    // namespace with no config.providers entry, so the caller classifies it from the
    // aggregated supportsServiceTier the row already carries.
    if (fastRows?.(m) === true) pushFastVariant(info);
    routedGroups.set(m, out.slice(groupStart));
  }
  if (!ordering?.modelPickerOrder?.length && !ordering?.modelPickerOrderMode) return out;
  // Sort only after deduplication, preserving the registry's original collision winner
  // and keeping each model's base/1M/Fast siblings together.
  return [
    ...out.slice(0, nativeEnd),
    ...orderForModelPicker([...routedGroups.keys()], ordering.modelPickerOrder, ordering.featured, ordering.modelPickerOrderMode)
      .flatMap(model => routedGroups.get(model)!),
  ];
}
