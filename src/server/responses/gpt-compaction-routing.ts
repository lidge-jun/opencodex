/**
 * GPT-only automatic compaction routing helpers.
 *
 * Contracts:
 * - Automatic compaction (`triggers: ["auto"]`) never routes to Antigravity (`agy-acp`).
 * - `compactionRouting.model` accepts single GPT models, `combo/<id>`, combo aliases,
 *   and bare GPT-only Combo IDs.
 * - Combos containing `agy-acp` targets automatically exclude those targets during
 *   automatic compaction.
 * - When an automatic compaction request would otherwise target `agy-acp` (directly or
 *   via a combo with no GPT target), it falls back to the configured/default GPT compact target.
 */
import type { OcxComboTarget, OcxConfig } from "../../types";
import { isDeclaredReasoningEffort } from "../../reasoning-effort";
import { COMPACTION_TRIGGERS, validCompactionSourceModels } from "../../config/schema/compaction-triggers";
import { isAgyAcpProvider, selectorCandidateProviders } from "../../config/schema/agy-acp-references";
import { effectiveProviderAlias } from "../../providers/default-aliases";
import { isCanonicalOpenAiForwardProvider, OPENAI_CODEX_PROVIDER_ID } from "../../providers/openai-tiers-destination";
import { NATIVE_GPT6_LUNA_MODEL } from "../../codex/catalog/native-models";
import { resolveComboId } from "../../combos/identifiers";
import { parseSyntheticRowId } from "../fast-row";
import { recallComboForLane } from "./combo-session-recall";
import { sessionLaneIdFromRequest } from "../request-log-conversation";
import { isLocalCompactionCheckpoint } from "../../responses/compaction-history-framing";

const GPT_FAMILY_PATTERN = /^(?:gpt-|o1(?:$|[-.])|o3(?:$|[-.])|o4(?:$|[-.])|chatgpt-)/i;
const SYNTHETIC_ROW_SUFFIX = /--(?:fast|minimal|low|medium|high|xhigh|max|none)$/i;

function qualifyProviderModel(providerName: string, model: string): string {
  return model.includes("/") ? model : `${providerName}/${model}`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** True when a model selector (with optional provider prefix or synthetic row suffix) belongs to the GPT family. */
export function isGptFamilyModelId(modelId: string): boolean {
  const trimmed = modelId.trim();
  if (!trimmed) return false;
  const base = trimmed.includes("/") ? trimmed.slice(trimmed.lastIndexOf("/") + 1) : trimmed;
  const stripped = base.replace(SYNTHETIC_ROW_SUFFIX, "");
  return GPT_FAMILY_PATTERN.test(stripped);
}

/** True when `providerName` (or an alias pointing to it) resolves to an Antigravity ACP provider. */
export function isAgyProviderTarget(config: Pick<OcxConfig, "providers">, providerName: string): boolean {
  const trimmed = providerName.trim();
  if (!trimmed) return false;
  const providers = config.providers ?? {};
  const direct = Object.hasOwn(providers, trimmed) ? providers[trimmed] : undefined;
  if (direct && isAgyAcpProvider(trimmed, direct)) return true;
  if (isAgyAcpProvider(trimmed, undefined)) return true;

  const lower = trimmed.toLowerCase();
  for (const [name, provider] of Object.entries(providers)) {
    if (!provider || typeof provider !== "object") continue;
    const alias = typeof provider.alias === "string"
      ? provider.alias.trim().toLowerCase()
      : effectiveProviderAlias(name)?.toLowerCase();
    if (alias === lower && isAgyAcpProvider(name, provider)) return true;
  }
  return false;
}

/**
 * Resolve a compaction selector to a configured Combo ID.
 * Accepts `combo/<id>`, exact `combo.alias`, and bare Combo IDs (`Object.hasOwn(config.combos, selector)`).
 */
export function resolveCompactionComboId(
  config: Pick<OcxConfig, "combos">,
  selector: string,
): string | null {
  const trimmed = selector.trim();
  if (!trimmed) return null;
  const viaStandard = resolveComboId(config, trimmed);
  if (viaStandard && config.combos && Object.hasOwn(config.combos, viaStandard)) {
    return viaStandard;
  }
  if (!trimmed.includes("/") && config.combos && Object.hasOwn(config.combos, trimmed)) {
    return trimmed;
  }
  return null;
}

export interface CompactionComboAnalysis {
  exists: boolean;
  gptTargets: OcxComboTarget[];
  agyTargets: OcxComboTarget[];
  nonGptTargets: OcxComboTarget[];
  hasAgy: boolean;
  isGptOnly: boolean;
}

/** Partition a combo's targets into GPT (non-agy), agy-acp, and other non-GPT targets. */
export function analyzeCompactionCombo(
  config: Pick<OcxConfig, "providers" | "combos">,
  comboId: string,
): CompactionComboAnalysis {
  const combo = config.combos && Object.hasOwn(config.combos, comboId)
    ? config.combos[comboId]
    : undefined;
  if (!combo || !Array.isArray(combo.targets)) {
    return { exists: false, gptTargets: [], agyTargets: [], nonGptTargets: [], hasAgy: false, isGptOnly: false };
  }
  const gptTargets: OcxComboTarget[] = [];
  const agyTargets: OcxComboTarget[] = [];
  const nonGptTargets: OcxComboTarget[] = [];
  for (const target of combo.targets) {
    if (!target || typeof target.provider !== "string" || typeof target.model !== "string") continue;
    if (isAgyProviderTarget(config, target.provider)) {
      agyTargets.push(target);
    } else if (isGptFamilyModelId(target.model)) {
      gptTargets.push(target);
    } else {
      nonGptTargets.push(target);
    }
  }
  return {
    exists: true,
    gptTargets,
    agyTargets,
    nonGptTargets,
    hasAgy: agyTargets.length > 0,
    isGptOnly: gptTargets.length > 0 && agyTargets.length === 0 && nonGptTargets.length === 0,
  };
}

/** True when `selector` resolves to an `agy-acp` provider directly or through a combo containing an `agy-acp` target. */
export function selectorTargetsAgy(config: OcxConfig, selector: string): boolean {
  const trimmed = selector.trim();
  if (!trimmed) return false;
  const comboId = resolveCompactionComboId(config, trimmed);
  if (comboId) {
    return analyzeCompactionCombo(config, comboId).hasAgy;
  }
  const candidates = selectorCandidateProviders(config, trimmed);
  for (const name of candidates) {
    if (isAgyProviderTarget(config, name)) return true;
  }
  return false;
}

export interface DefaultGptCompactionTarget {
  model: string;
  targetCombo?: string;
  excludeAgyTargets?: boolean;
}

/**
 * Resolve the default GPT compaction fallback destination when an automatic compaction
 * request would otherwise reach Antigravity (`agy-acp`).
 */
export function resolveDefaultGptCompactionTarget(config: OcxConfig): DefaultGptCompactionTarget | null {
  const configured = typeof config.compactionRouting?.model === "string"
    ? config.compactionRouting.model.trim()
    : "";
  if (configured) {
    const comboId = resolveCompactionComboId(config, configured);
    if (comboId) {
      const analysis = analyzeCompactionCombo(config, comboId);
      if (analysis.gptTargets.length > 0) {
        return {
          model: `combo/${comboId}`,
          targetCombo: comboId,
          ...(analysis.hasAgy ? { excludeAgyTargets: true } : {}),
        };
      }
    } else if (!selectorTargetsAgy(config, configured) && isGptFamilyModelId(configured)) {
      return { model: configured };
    }
  }

  const providers = config.providers ?? {};
  const openai = Object.hasOwn(providers, OPENAI_CODEX_PROVIDER_ID)
    ? providers[OPENAI_CODEX_PROVIDER_ID]
    : undefined;
  if (openai && openai.disabled !== true && !isAgyAcpProvider(OPENAI_CODEX_PROVIDER_ID, openai)) {
    const fromDefault = typeof openai.defaultModel === "string" && isGptFamilyModelId(openai.defaultModel)
      ? openai.defaultModel.trim()
      : undefined;
    const fromModels = Array.isArray(openai.models)
      ? openai.models.find(m => typeof m === "string" && isGptFamilyModelId(m))?.trim()
      : undefined;
    const chosen = fromDefault ?? fromModels ?? NATIVE_GPT6_LUNA_MODEL;
    return { model: qualifyProviderModel(OPENAI_CODEX_PROVIDER_ID, chosen) };
  }

  for (const [name, provider] of Object.entries(providers)) {
    if (!provider || provider.disabled === true || isAgyAcpProvider(name, provider)) continue;
    if (isCanonicalOpenAiForwardProvider(provider)) {
      const model = (typeof provider.defaultModel === "string" && isGptFamilyModelId(provider.defaultModel)
        ? provider.defaultModel.trim()
        : undefined)
        ?? (Array.isArray(provider.models) ? provider.models.find(m => typeof m === "string" && isGptFamilyModelId(m))?.trim() : undefined)
        ?? NATIVE_GPT6_LUNA_MODEL;
      return { model: qualifyProviderModel(name, model) };
    }
  }

  for (const [name, provider] of Object.entries(providers)) {
    if (!provider || provider.disabled === true || isAgyAcpProvider(name, provider)) continue;
    if (typeof provider.defaultModel === "string" && isGptFamilyModelId(provider.defaultModel)) {
      return { model: qualifyProviderModel(name, provider.defaultModel.trim()) };
    }
    const gptModel = Array.isArray(provider.models)
      ? provider.models.find(m => typeof m === "string" && isGptFamilyModelId(m))
      : undefined;
    if (gptModel) return { model: qualifyProviderModel(name, gptModel.trim()) };
  }

  return null;
}

function configuredTriggers(value: unknown): readonly string[] | null {
  if (value === undefined) return ["manual"];
  if (!Array.isArray(value) || value.length === 0) return null;
  if (!value.every(entry => typeof entry === "string" && (COMPACTION_TRIGGERS as readonly string[]).includes(entry))) return null;
  if (new Set(value).size !== value.length) return null;
  return value as readonly string[];
}

function sourceSelectorOf(config: OcxConfig, sourceModel: string): string {
  const { fastRow, effortRow } = parseSyntheticRowId(sourceModel, config);
  return fastRow?.baseId ?? effortRow?.baseId ?? sourceModel;
}

export interface CompactionRoutingPlanOptions {
  endpoint?: "responses" | "compact";
  transport?: "websocket";
}

export interface ResolvedCompactionRoutingPlan {
  sourceModel: string;
  sourceCombo?: string;
  targetCombo?: string;
  excludeAgyTargets?: boolean;
  autoGptFallback?: boolean;
}

/**
 * Extract the verified compaction trigger (`"manual"` or `"auto"`) from request metadata.
 * Enforces the same metadata agreement rules as upstream `applyCompactionRoutingOverride`.
 */
export function extractCompactionTrigger(
  body: unknown,
  headers: Headers,
  options: CompactionRoutingPlanOptions,
  config: OcxConfig,
): "manual" | "auto" | null {
  const raw = asRecord(body);
  if (!raw) return null;
  const remoteTrigger = Array.isArray(raw.input) && raw.input.some(item => asRecord(item)?.type === "compaction_trigger");
  const localCheckpoint = options.endpoint !== "compact" && !remoteTrigger
    && config.codexClientCompaction === true && isLocalCompactionCheckpoint(raw.input);
  if (options.endpoint !== "compact" && !remoteTrigger && !localCheckpoint) return null;

  const metadata: unknown[] = [];
  const header = headers.get("x-codex-turn-metadata");
  if (options.transport !== "websocket" && header !== null) metadata.push(header);
  const client = asRecord(raw.client_metadata);
  if (client && Object.hasOwn(client, "x-codex-turn-metadata")) metadata.push(client["x-codex-turn-metadata"]);
  if (metadata.length === 0) return null;

  let trigger: "manual" | "auto" | undefined;
  for (const value of metadata) {
    if (typeof value !== "string") return null;
    try {
      const parsed = asRecord(JSON.parse(value));
      if (parsed?.request_kind !== "compaction") return null;
      const compaction = asRecord(parsed.compaction);
      if (localCheckpoint && compaction?.implementation !== "responses") return null;
      const carried = compaction?.trigger;
      if (carried !== "manual" && carried !== "auto") return null;
      if (trigger !== undefined && trigger !== carried) return null;
      trigger = carried;
    } catch {
      return null;
    }
  }
  return trigger ?? null;
}

function sourceMatchesAllowlist(config: OcxConfig, rawModel: string, sourceModels: unknown): boolean {
  if (sourceModels === undefined) return true;
  if (!validCompactionSourceModels(sourceModels)) return false;
  const source = sourceSelectorOf(config, rawModel);
  return sourceModels.some(selector => selector.endsWith("/*")
    ? source.startsWith(selector.slice(0, -1)) && source.length > selector.length - 1
    : source === selector);
}

/**
 * Resolve and apply the compaction routing plan onto `raw`.
 * Supports single GPT models, `combo/<id>`, combo aliases, and bare GPT-only Combo IDs,
 * and enforces the GPT-only auto-compaction guarantee (excluding agy-acp and falling back
 * to the default GPT target when needed).
 */
export function resolveCompactionRoutingPlan(
  body: unknown,
  headers: Headers,
  config: OcxConfig,
  options: CompactionRoutingPlanOptions = {},
): ResolvedCompactionRoutingPlan | null {
  const raw = asRecord(body);
  if (!raw || typeof raw.model !== "string" || !raw.model.trim()) return null;

  const trigger = extractCompactionTrigger(body, headers, options, config);
  if (!trigger) return null;

  const sourceModel = raw.model;
  const baseSource = sourceSelectorOf(config, sourceModel);
  const sourceCombo = recallComboForLane(config, sessionLaneIdFromRequest(headers), baseSource);
  const override = config.compactionRouting;
  const configuredModel = typeof override?.model === "string" ? override.model.trim() : "";
  const effortValid = override?.reasoningEffort === undefined
    || (typeof override.reasoningEffort === "string" && isDeclaredReasoningEffort(override.reasoningEffort));
  const triggers = override ? configuredTriggers(override.triggers) : null;
  const overrideMatches = Boolean(
    configuredModel
    && effortValid
    && triggers
    && triggers.includes(trigger)
    && sourceMatchesAllowlist(config, sourceModel, override?.sourceModels),
  );

  if (overrideMatches && override) {
    const targetComboId = resolveCompactionComboId(config, configuredModel);
    if (targetComboId) {
      const analysis = analyzeCompactionCombo(config, targetComboId);
      if (trigger === "auto") {
        if (analysis.gptTargets.length > 0) {
          raw.model = `combo/${targetComboId}`;
          if (override.reasoningEffort !== undefined) {
            raw.reasoning = { ...asRecord(raw.reasoning), effort: override.reasoningEffort };
          }
          return {
            sourceModel,
            ...(sourceCombo ? { sourceCombo } : {}),
            targetCombo: targetComboId,
            ...(analysis.hasAgy ? { excludeAgyTargets: true } : {}),
          };
        }
        const fallback = resolveDefaultGptCompactionTarget(config);
        if (!fallback) return null;
        raw.model = fallback.model;
        if (override.reasoningEffort !== undefined) {
          raw.reasoning = { ...asRecord(raw.reasoning), effort: override.reasoningEffort };
        }
        return {
          sourceModel,
          ...(sourceCombo ? { sourceCombo } : {}),
          ...(fallback.targetCombo ? { targetCombo: fallback.targetCombo } : {}),
          excludeAgyTargets: true,
          autoGptFallback: true,
        };
      }
      raw.model = `combo/${targetComboId}`;
      if (override.reasoningEffort !== undefined) {
        raw.reasoning = { ...asRecord(raw.reasoning), effort: override.reasoningEffort };
      }
      return {
        sourceModel,
        ...(sourceCombo ? { sourceCombo } : {}),
        targetCombo: targetComboId,
      };
    }

    if (trigger === "auto" && selectorTargetsAgy(config, configuredModel)) {
      const fallback = resolveDefaultGptCompactionTarget(config);
      if (!fallback) return null;
      raw.model = fallback.model;
      return {
        sourceModel,
        ...(sourceCombo ? { sourceCombo } : {}),
        ...(fallback.targetCombo ? { targetCombo: fallback.targetCombo } : {}),
        excludeAgyTargets: true,
        autoGptFallback: true,
      };
    }

    raw.model = configuredModel;
    if (override.reasoningEffort !== undefined) {
      raw.reasoning = { ...asRecord(raw.reasoning), effort: override.reasoningEffort };
    }
    return {
      sourceModel,
      ...(sourceCombo ? { sourceCombo } : {}),
    };
  }

  // Automatic compaction must never reach agy-acp even without an explicit compactionRouting override.
  if (trigger === "auto") {
    const effectiveSelector = sourceCombo ? `combo/${sourceCombo}` : baseSource;
    const directComboId = resolveCompactionComboId(config, effectiveSelector);
    if (directComboId) {
      const analysis = analyzeCompactionCombo(config, directComboId);
      if (analysis.hasAgy) {
        if (analysis.gptTargets.length > 0) {
          raw.model = `combo/${directComboId}`;
          return {
            sourceModel,
            ...(sourceCombo ? { sourceCombo } : {}),
            targetCombo: directComboId,
            excludeAgyTargets: true,
            autoGptFallback: true,
          };
        }
        const fallback = resolveDefaultGptCompactionTarget(config);
        if (!fallback) return null;
        raw.model = fallback.model;
        return {
          sourceModel,
          ...(sourceCombo ? { sourceCombo } : {}),
          ...(fallback.targetCombo ? { targetCombo: fallback.targetCombo } : {}),
          excludeAgyTargets: true,
          autoGptFallback: true,
        };
      }
    } else if (selectorTargetsAgy(config, effectiveSelector)) {
      const fallback = resolveDefaultGptCompactionTarget(config);
      if (!fallback) return null;
      raw.model = fallback.model;
      return {
        sourceModel,
        ...(sourceCombo ? { sourceCombo } : {}),
        ...(fallback.targetCombo ? { targetCombo: fallback.targetCombo } : {}),
        excludeAgyTargets: true,
        autoGptFallback: true,
      };
    }
  }

  return null;
}
