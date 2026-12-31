import type { OcxConfig, OcxProviderConfig } from "../../types";
import { configuredReasoningEfforts } from "../../reasoning-effort";
import { isModelVisionSidecarConsumer } from "../../vision/eligibility";
import { getModelMetadataCaseInsensitive, resolveMetadataProvider, type ModelMetadata } from "../../generated/model-metadata";
import { decideTier, resolveFastPolicy, tierValueAfterDecision, type FastPolicyAuthority } from "../../providers/fastwire";
import { applyProviderContextCap, resolveUnknownRoutedContextWindow } from "../../providers/context-cap";
import { clampAutoCompactTokenLimit } from "../../providers/auto-compact-budget";
import { isCanonicalOpenAiForwardProvider, OPENAI_CODEX_PROVIDER_ID } from "../../providers/openai-tiers";
import { getCombo, listComboIds, targetKey } from "../../combos";
import { resolveComboTargetProvider } from "../../combos/target-provider";
import { CODEX_CUSTOM_MODEL_CATALOG_KIND } from "./parsing";
import type { CatalogModel } from "./parsing";
import {
  applyProviderConfigHints,
  catalogModelPolicy,
  hostedSearchType,
  configuredAutoCompactTokenLimit,
  positiveSafeInteger,
  withVisionSidecarInput,
} from "./model-hints";
import type { RouteResult } from "../../router";
import { resolveConcreteRoute } from "./concrete-route";
import { UPSTREAM_NATIVE_ENTRIES } from "./metadata";
import { NATIVE_ULTRAFAST_MODELS } from "./native-ultrafast";
import { supportsConfiguredUltraFast } from "./configured-tiers";

interface ComboMemberSpeed {
  readonly supportsServiceTier: boolean;
  readonly supportsUltraFastTier: boolean;
  readonly changedProvider?: true;
}

export function comboMemberSpeed(
  target: { provider: string; model: string },
  config: OcxConfig,
  authorities: ReadonlyMap<string, FastPolicyAuthority>,
  nativeUltraFastEnabled: boolean,
): ComboMemberSpeed {
  const unsupported = { supportsServiceTier: false, supportsUltraFastTier: false };
  let route: RouteResult;
  try {
    route = resolveConcreteRoute(config, targetKey(target));
  } catch {
    return unsupported;
  }
  const authority = authorities.get(route.providerName);
  if (!authority) return unsupported;
  const policy = resolveFastPolicy(authority, route.modelId);
  if (policy.eligibility !== "eligible") return unsupported;
  const changedProvider = route.credentialDomainRewrite;

  const native = route.providerName === OPENAI_CODEX_PROVIDER_ID && isCanonicalOpenAiForwardProvider(route.provider);
  if (!native) {
    return { supportsServiceTier: true, supportsUltraFastTier: supportsConfiguredUltraFast(policy), changedProvider };
  }
  const fast = UPSTREAM_NATIVE_ENTRIES.get(route.modelId)?.additional_speed_tiers;
  const supportsServiceTier = Array.isArray(fast) && fast.includes("fast");
  const supportsUltraFastTier = nativeUltraFastEnabled && NATIVE_ULTRAFAST_MODELS.has(route.modelId)
    && policy.fastWire?.kind === "service-tier"
    && tierValueAfterDecision(decideTier(policy, undefined, "ultrafast"), "ultrafast") === "ultrafast";
  return { supportsServiceTier, supportsUltraFastTier, changedProvider };
}

/** Model ids each provider must retain for combo catalog derivation (OCX-111). */
export function configuredComboTargetModelsByProvider(
  config: Pick<OcxConfig, "combos" | "providers" | "codexAccountNamespaces">,
): Map<string, ReadonlySet<string>> {
  const byProvider = new Map<string, Set<string>>();
  for (const id of listComboIds(config)) {
    const combo = getCombo(config, id);
    if (!combo) continue;
    for (const target of combo.targets) {
      const providerName = resolveComboTargetProvider(config, target).providerName;
      let models = byProvider.get(providerName);
      if (!models) {
        models = new Set();
        byProvider.set(providerName, models);
      }
      models.add(target.model);
    }
  }
  return byProvider;
}

interface ComboCatalogMemberFallback {
  readonly contextWindow?: number;
  /** Input ceiling when it is lower than the window (native GPT-5.6: 922k under 1.05M). */
  readonly maxInputTokens?: number;
  readonly maxOutputTokens?: number;
  readonly autoCompactTokenLimit?: number;
  readonly inputModalities?: readonly string[];
  readonly reasoningEfforts?: readonly string[];
}

/**
 * Ladder advertised for a combo member whose vendor metadata says it reasons but
 * carries no explicit ladder (Claude, Grok). Codex needs a non-empty ladder to show
 * the effort control; the routed adapters clamp to the real upstream top rung.
 */
const ROUTED_COMBO_MEMBER_REASONING_EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];

function comboMemberVendorMetadata(provider: string, modelId: string): ModelMetadata | undefined {
  const exact = getModelMetadataCaseInsensitive(provider, modelId);
  if (exact) return exact;
  let candidate = modelId.replace(/\[[^\]]*\]$/, "");
  while (true) {
    const trimmed = candidate.replace(/-\d+$/, "");
    if (trimmed === candidate || !trimmed.includes("-")) return undefined;
    const hit = getModelMetadataCaseInsensitive(provider, trimmed);
    if (hit) return hit;
    candidate = trimmed;
  }
}

function vendorMetadataComboFallback(target: { provider: string; model: string }): ComboCatalogMemberFallback | undefined {
  const metadataProvider = resolveMetadataProvider(target.provider);
  // Custom OpenAI-compatible routes commonly retain the canonical OpenAI model id
  // while using a provider name that has no metadata alias. Reuse only its effort
  // ladder below; context/modality rows remain provider-owned.
  const metadata = metadataProvider
    ? comboMemberVendorMetadata(metadataProvider, target.model)
    : comboMemberVendorMetadata("openai", target.model);
  if (!metadata) return undefined;
  return {
    ...(metadataProvider && typeof metadata.contextWindow === "number" && metadata.contextWindow > 0
      ? { contextWindow: metadata.contextWindow }
      : {}),
    ...(metadataProvider && typeof metadata.maxTokens === "number" && metadata.maxTokens > 0
      ? { maxOutputTokens: metadata.maxTokens }
      : {}),
    ...(metadataProvider && Array.isArray(metadata.input) && metadata.input.length > 0
      ? { inputModalities: [...metadata.input] }
      : {}),
    ...(metadata.reasoning === true ? { reasoningEfforts: [...ROUTED_COMBO_MEMBER_REASONING_EFFORTS] } : {}),
  };
}

function memberWindow(
  hinted: CatalogModel,
  base: CatalogModel,
  fallback: ComboCatalogMemberFallback | undefined,
  contextCap: number | undefined,
) {
  const hintedContext = typeof hinted.contextWindow === "number" && hinted.contextWindow > 0
    ? hinted.contextWindow
    : undefined;
  const knownMaxInput = typeof hinted.maxInputTokens === "number" && hinted.maxInputTokens > 0
    ? hinted.maxInputTokens
    : (typeof base.maxInputTokens === "number" && base.maxInputTokens > 0
      ? base.maxInputTokens
      : undefined);
  // Kept OUT of knownMaxInput on purpose: that value doubles as a context-window fallback
  // below, and a native alias whose input ceiling (922k) is lower than its window (1.05M)
  // would otherwise shrink the advertised window to the input limit.
  const fallbackMaxInput = fallback?.maxInputTokens;
  // Real discovery/config values win. A native alias is the next fallback tier.
  // The generic 128k/text synthesis from #1305 remains the final fallback.
  const fallbackContext = fallback?.contextWindow;
  const uncappedContext = hintedContext
    ?? knownMaxInput
    ?? fallbackContext
    ?? resolveUnknownRoutedContextWindow(contextCap);
  // 真发现值才压低。resolveUnknownRoutedContextWindow 已经把 cap 当成窗口填进去了，不能再 min 一次。
  const usedDiscoveredWindow = hintedContext !== undefined || knownMaxInput !== undefined || fallbackContext !== undefined;
  const cappedContext = usedDiscoveredWindow
    ? applyProviderContextCap(uncappedContext, contextCap)
    : uncappedContext;
  const contextWindow = cappedContext ?? uncappedContext;
  const fallbackCapped = usedDiscoveredWindow
    && contextCap !== undefined
    && cappedContext !== undefined
    && cappedContext !== uncappedContext;

  const effectiveMaxInput = knownMaxInput ?? fallbackMaxInput;
  const maxInputTokens = effectiveMaxInput !== undefined
    ? Math.min(effectiveMaxInput, contextWindow)
    : contextWindow;
  return { hintedContext, fallbackContext, contextWindow, maxInputTokens, fallbackCapped };
}

function memberCapabilities(
  target: { model: string },
  prov: OcxProviderConfig | undefined,
  hinted: CatalogModel,
  base: CatalogModel,
  fallback: ComboCatalogMemberFallback | undefined,
) {
  const inputModalities = hinted.inputModalities
    ?? base.inputModalities
    ?? (fallback?.inputModalities ? [...fallback.inputModalities] : undefined)
    ?? ["text"];
  const reasoningEfforts = hinted.reasoningEfforts
    ?? (prov ? configuredReasoningEfforts(prov, target.model) : undefined)
    ?? base.reasoningEfforts
    ?? (fallback?.reasoningEfforts ? [...fallback.reasoningEfforts] : undefined);
  const maxOutputTokens = positiveSafeInteger(hinted.maxOutputTokens, base.maxOutputTokens)
    ?? positiveSafeInteger(fallback?.maxOutputTokens);
  return { inputModalities, reasoningEfforts, maxOutputTokens };
}

export function resolveComboCatalogMember(
  target: { provider: string; model: string },
  memberByKey: ReadonlyMap<string, CatalogModel>,
  providers: ReadonlyMap<string, OcxProviderConfig>,
  contextCap?: number,
  callerFallback?: ComboCatalogMemberFallback,
  metadataModelIdCaseFold?: boolean,
  metadataConfigDir?: string,
  visionSidecarEnabled = true,
): CatalogModel | undefined {
  let existing = memberByKey.get(targetKey(target));
  const prov = providers.get(target.provider);
  const fallback = callerFallback ?? vendorMetadataComboFallback(target);
  // Disabled providers never contribute members — even a complete discovery row
  // is unusable for catalog derivation while the provider is off.
  if (prov?.disabled === true) return undefined;
  if (!prov && existing?.webSearchToolType !== undefined) {
    const { webSearchToolType: _stale, ...rest } = existing;
    existing = rest;
  }

  /** Preserve custom modality overrides while filling missing provider metadata. */
  const withProviderHints = (model: CatalogModel): CatalogModel => {
    const hinted = prov
      ? applyProviderConfigHints(target.provider, prov, model, contextCap, metadataModelIdCaseFold, undefined, metadataConfigDir, visionSidecarEnabled)
      : model;
    return model.catalogKind === CODEX_CUSTOM_MODEL_CATALOG_KIND && model.inputModalities !== undefined
      ? withVisionSidecarInput({ ...hinted, inputModalities: [...model.inputModalities] }, prov, visionSidecarEnabled)
      : hinted;
  };

  const withFallbackMetadata = (member: CatalogModel): CatalogModel => {
    const contextWindow = typeof member.contextWindow === "number" && member.contextWindow > 0
      ? member.contextWindow
      : undefined;
    const addMaxInput = fallback !== undefined && contextWindow !== undefined
      && !(typeof member.maxInputTokens === "number" && member.maxInputTokens > 0);
    const addMaxOutput = fallback !== undefined
      && typeof fallback.maxOutputTokens === "number"
      && fallback.maxOutputTokens > 0
      && !(typeof member.maxOutputTokens === "number" && member.maxOutputTokens > 0);
    const effectiveMaxInput = addMaxInput
      ? Math.min(fallback?.maxInputTokens ?? contextWindow!, contextWindow!)
      : member.maxInputTokens;
    const softCandidates = [member.autoCompactTokenLimit, fallback?.autoCompactTokenLimit]
      .filter((value): value is number => typeof value === "number" && value > 0);
    const autoCompactTokenLimit = contextWindow !== undefined && softCandidates.length > 0
      ? clampAutoCompactTokenLimit(contextWindow, effectiveMaxInput, Math.min(...softCandidates))
      : member.autoCompactTokenLimit;
    const adjustAutoCompact = autoCompactTokenLimit !== member.autoCompactTokenLimit;
    const addModalities = (!Array.isArray(member.inputModalities) || member.inputModalities.length === 0)
      && fallback?.inputModalities !== undefined;
    const addReasoning = member.reasoningEfforts === undefined
      && fallback?.reasoningEfforts !== undefined;
    if (!addMaxInput && !addMaxOutput && !adjustAutoCompact && !addModalities && !addReasoning) return member;
    return {
      ...member,
      // Never claim a larger input budget than the window, and prefer the model's own
      // measured ceiling when the fallback carries one.
      ...(addMaxInput ? { maxInputTokens: effectiveMaxInput } : {}),
      ...(addMaxOutput ? { maxOutputTokens: fallback!.maxOutputTokens } : {}),
      ...(adjustAutoCompact && autoCompactTokenLimit !== undefined ? { autoCompactTokenLimit } : {}),
      ...(addModalities ? { inputModalities: [...fallback!.inputModalities!] } : {}),
      ...(addReasoning ? { reasoningEfforts: [...fallback!.reasoningEfforts!] } : {}),
    };
  };

  // Complete live/configured rows still honour providerContextCaps so a high
  // discovery window cannot outrun an operator-configured cap. Native-alias
  // fallback metadata may fill only capability gaps; it never raises an explicit
  // discovered/configured context window.
  if (
    existing
    && typeof existing.contextWindow === "number"
    && existing.contextWindow > 0
  ) {
    // Live discovery can explicitly say text-only even when configured routing
    // supplies a vision sidecar. Apply the same provider hints used for thin
    // rows before deriving a combo from this complete row.
    let hinted = existing;
    if (prov && isModelVisionSidecarConsumer(prov, existing.id)) {
      hinted = withProviderHints(existing);
    } else if (prov) {
      // Complete custom rows bypass general hinting to preserve their own context and effort.
      const search = hostedSearchType(catalogModelPolicy(target.provider, prov, existing.id));
      if (search !== existing.webSearchToolType) {
        const { webSearchToolType: _stale, ...rest } = existing;
        hinted = search ? { ...rest, webSearchToolType: search } : rest;
      }
    }
    const capped = applyProviderContextCap(hinted.contextWindow, contextCap);
    if (capped === undefined || capped === existing.contextWindow) {
      return withFallbackMetadata(hinted);
    }
    const maxInput = typeof hinted.maxInputTokens === "number" && hinted.maxInputTokens > 0
      ? Math.min(hinted.maxInputTokens, capped)
      : Math.min(fallback?.maxInputTokens ?? capped, capped);
    return withFallbackMetadata({
      ...hinted,
      contextWindow: capped,
      maxInputTokens: maxInput,
      contextCap,
      contextCapped: true as const,
    });
  }

  const base: CatalogModel = existing ?? {
    id: target.model,
    provider: target.provider,
  };
  const hinted = withProviderHints(base);
  if (!existing && !prov) return undefined;
  const { hintedContext, fallbackContext, contextWindow, maxInputTokens, fallbackCapped } =
    memberWindow(hinted, base, fallback, contextCap);
  const { inputModalities, reasoningEfforts, maxOutputTokens } = memberCapabilities(target, prov, hinted, base, fallback);
  const softCandidates = [
    hinted.autoCompactTokenLimit,
    base.autoCompactTokenLimit,
    fallback?.autoCompactTokenLimit,
    configuredAutoCompactTokenLimit(prov, target.model),
  ].filter((value): value is number => typeof value === "number" && value > 0);
  // A generic 128k synthesis is a catalog compatibility fallback, not evidence
  // that a configured soft policy has an authoritative window to clamp against.
  const hasAuthoritativeAutoCompactBasis = hintedContext !== undefined
    || fallbackContext !== undefined
    || contextCap !== undefined;
  const autoCompactTokenLimit = hasAuthoritativeAutoCompactBasis && softCandidates.length > 0
    ? clampAutoCompactTokenLimit(contextWindow, maxInputTokens, Math.min(...softCandidates))
    : undefined;

  return {
    ...hinted,
    inputModalities,
    ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
    contextWindow,
    maxInputTokens,
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(autoCompactTokenLimit !== undefined ? { autoCompactTokenLimit } : {}),
    ...(fallbackCapped ? { contextCap, contextCapped: true as const } : {}),
  };
}
