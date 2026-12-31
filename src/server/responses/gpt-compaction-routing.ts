/**
 * Automatic compaction routing helpers with an AGY-safe GPT fallback.
 *
 * Contracts:
 * - Automatic compaction (`triggers: ["auto"]`) never routes to Antigravity (`agy-acp`).
 * - `compactionRouting.model` accepts single GPT models, `combo/<id>`, combo aliases,
 *   and bare GPT-only Combo IDs.
 * - AGY-targeted automatic compaction requires the dedicated `openai/gpt-6-luna`
 *   destination, including when a combo also has non-AGY targets.
 * - Configured non-AGY combo targets keep their normal routing behavior, including non-GPT targets.
 * - When an automatic compaction request would otherwise target `agy-acp` (directly or
 *   via a combo with no GPT target), it falls back only to the configured/default GPT compact target.
 */
import type { OcxComboTarget, OcxConfig } from "../../types";
import { isDeclaredReasoningEffort } from "../../reasoning-effort";
import { COMPACTION_TRIGGERS, validCompactionSourceModels } from "../../config/schema/compaction-triggers";
import { isAgyAcpProvider, selectorCandidateProviders } from "../../config/schema/agy-acp-references";
import { effectiveProviderAlias } from "../../providers/default-aliases";
import { OPENAI_CODEX_PROVIDER_ID } from "../../providers/openai-tiers-destination";
import { NATIVE_GPT6_LUNA_MODEL } from "../../codex/catalog/native-models";
import { resolveComboId } from "../../combos/identifiers";
import { comboDestinationQuotaExhausted, resolvedComboDestination, routeComboTargetModel, routeCompactionModel, routeConcreteModel, type RouteResult } from "../../router";
import { markProxyError } from "../../lib/client-error-body";
import { carryReplayRefusal, isReplayRefusalResponse, markResponseNonReplayable, trackDeferredReplayRefusal } from "../../lib/upstream-retry";
import { readBoundedResponseBytes } from "../../lib/bounded-body";
import { createTranslatorBudget } from "../../lib/translator-budget";
import { payloadRewriteAsBlockRewrite, relaySseWithBlockRewrite } from "../sse-payload-rewrite";
import { isEagerRelaySseResponse, isNativePassthroughSseResponse, markEagerRelaySseResponse, markNativePassthroughSseResponse } from "../relay";
import { parseSyntheticRowId } from "../fast-row";
import { recallComboForLane } from "./combo-session-recall";
import { sessionLaneIdFromRequest } from "../request-log-conversation";
import { isLocalCompactionCheckpoint } from "../../responses/compaction-history-framing";
import { isLaneSwitchedToAgy } from "../../task-delegation-combo/combo-agy-session-registry";
import { isAutoCompactionTurn, type AgyAcpPolicySignals } from "../../adapters/agy-acp/policy";

const GPT_FAMILY_PATTERN = /^(?:gpt-|o1(?:$|[-.])|o3(?:$|[-.])|o4(?:$|[-.])|chatgpt-)/i;
const SYNTHETIC_ROW_SUFFIX = /--(?:fast|minimal|low|medium|high|xhigh|max|none)$/i;

/**
 * Qualify a model identifier with its provider prefix, preserving `providerName/`
 * even when `model` itself contains a slash (e.g. `openrouter/openai/gpt-6-luna`).
 */
export function qualifyProviderModel(providerName: string, model: string): string {
  const provider = providerName.trim();
  const targetModel = model.trim();
  if (!provider) return targetModel;
  return `${provider}/${targetModel}`;
}

export const AUTO_COMPACTION_GPT6_LUNA_MODEL = qualifyProviderModel(OPENAI_CODEX_PROVIDER_ID, NATIVE_GPT6_LUNA_MODEL);
export const AUTO_COMPACTION_MANUAL_REQUIRED_CODE = "auto_compaction_manual_required";

export interface AutoCompactionAbortInfo {
  status: 429 | 503;
  code: string;
  reason: "unconfigured" | "quota_exhausted";
  message: string;
}

export interface AutoCompactionLunaQuotaDeps {
  isDestinationQuotaExhausted?: (config: OcxConfig, target: { provider: string; model: string }, now: number) => boolean;
}

export function comboAgyCompactionPolicy(
  config: OcxConfig,
  override: { excludeAgyTargets?: boolean } | null | undefined,
  signals: AgyAcpPolicySignals,
) {
  const autoCompactionExcludesAgy = Boolean(override?.excludeAgyTargets || isAutoCompactionTurn(signals));
  const agyEligibleForTurn = (target: Pick<OcxComboTarget, "provider" | "model">): boolean => {
    return !(autoCompactionExcludesAgy && isAgyComboTarget(config, target));
  };
  return { autoCompactionExcludesAgy, agyEligibleForTurn };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function isAgyComboTarget(config: OcxConfig, target: Pick<OcxComboTarget, "provider" | "model">): boolean {
  try {
    const route = routeComboTargetModel(config, target);
    return isAgyProviderTarget(config, route.providerName)
      || route.staticPolicy.model.adapter === "agy-acp"
      || route.provider.modelAdapters?.[route.modelId] === "agy-acp";
  } catch {
    return isAgyProviderTarget(config, resolvedComboDestination(config, target).provider);
  }
}

function isAgyDirectRoute(config: OcxConfig, route: RouteResult): boolean {
  return isAgyProviderTarget(config, route.providerName)
    || route.staticPolicy.model.adapter === "agy-acp"
    || route.provider.adapter === "agy-acp"
    || route.provider.modelAdapters?.[route.modelId] === "agy-acp";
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
  if (direct) return isAgyAcpProvider(trimmed, direct);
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
  config: OcxConfig,
  selector: string,
): string | null {
  const trimmed = selector.trim();
  if (!trimmed) return null;
  // Public Combo aliases take precedence over concrete model names. Bare Combo IDs
  // retain their separate meaning and only apply after exact model routing.
  const viaStandard = resolveComboId(config, trimmed);
  if (viaStandard && config.combos && Object.hasOwn(config.combos, viaStandard)) {
    if (trimmed.startsWith("combo/") || config.combos[viaStandard]?.alias?.trim() === trimmed) return viaStandard;
  }
  if (resolveExactBareModelRoute(config, trimmed)) return null;
  if (!trimmed.includes("/") && config.combos && Object.hasOwn(config.combos, trimmed)) {
    return trimmed;
  }
  return null;
}

function resolveExactBareModelRoute(config: OcxConfig, selector: string): RouteResult | undefined {
  if (!selector || selector.includes("/")) return undefined;
  const comboId = resolveComboId(config, selector);
  if (comboId && config.combos?.[comboId]?.alias?.trim() === selector) return undefined;
  try {
    const route = routeConcreteModel(config, selector);
    if (route.routeReason === "configured-default-model" || route.routeReason === "configured-model-list") return route;
  } catch {
    // Keep the conservative candidate check for selectors without an exact route.
  }
  const custom = config.customModels?.find(row => row.modelId === selector
    && Object.hasOwn(config.providers, row.provider) && !config.providers[row.provider]?.disabled);
  if (custom) return routeConcreteModel(config, qualifyProviderModel(custom.provider, selector));
  return undefined;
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
  config: OcxConfig,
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
    const destination = resolvedComboDestination(config, target);
    if (isAgyComboTarget(config, target)) {
      agyTargets.push(target);
    } else if (isGptFamilyModelId(destination.model)) {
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
  try {
    return isAgyDirectRoute(config, routeCompactionModel(config, trimmed));
  } catch {
    // Unresolved selectors still need the conservative provider check.
    const exactRoute = resolveExactBareModelRoute(config, trimmed);
    if (exactRoute) return isAgyDirectRoute(config, exactRoute);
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
 * Check whether the dedicated `openai/gpt-6-luna` automatic compaction destination
 * is configured, enabled, non-AGY, and not quota-exhausted.
 */
export function isAutoCompactionGpt6LunaAvailable(
  config: OcxConfig,
  now = Date.now(),
  deps: AutoCompactionLunaQuotaDeps = {},
): { ok: true; model: string } | { ok: false; reason: "unconfigured" | "quota_exhausted"; message: string } {
  const providers = config.providers ?? {};
  const openai = Object.hasOwn(providers, OPENAI_CODEX_PROVIDER_ID)
    ? providers[OPENAI_CODEX_PROVIDER_ID]
    : undefined;
  if (!openai || openai.disabled === true || isAgyAcpProvider(OPENAI_CODEX_PROVIDER_ID, openai)) {
    return {
      ok: false,
      reason: "unconfigured",
      message: `Automatic compaction requires ${AUTO_COMPACTION_GPT6_LUNA_MODEL}, but provider "${OPENAI_CODEX_PROVIDER_ID}" is not configured or is disabled. Run /compact manually to compact this conversation.`,
    };
  }
  // blockedModelRedirects and provider aliases can change where the selector
  // actually lands. The dedicated Luna fallback is only available when routing
  // still resolves to the canonical OpenAI destination.
  try {
    const resolved = routeConcreteModel(config, AUTO_COMPACTION_GPT6_LUNA_MODEL);
    if (!isAutoCompactionLunaRoute(resolved)
      || resolved.provider.modelAdapters?.[NATIVE_GPT6_LUNA_MODEL] === "agy-acp") {
      return {
        ok: false,
        reason: "unconfigured",
        message: `Automatic compaction requires ${AUTO_COMPACTION_GPT6_LUNA_MODEL}, but its resolved destination is unavailable. Run /compact manually to compact this conversation.`,
      };
    }
  } catch {
    return {
      ok: false,
      reason: "unconfigured",
      message: `Automatic compaction requires ${AUTO_COMPACTION_GPT6_LUNA_MODEL}, but its resolved destination is unavailable. Run /compact manually to compact this conversation.`,
    };
  }
  const checkExhausted = deps.isDestinationQuotaExhausted ?? comboDestinationQuotaExhausted;
  if (checkExhausted(config, { provider: OPENAI_CODEX_PROVIDER_ID, model: NATIVE_GPT6_LUNA_MODEL }, now)) {
    return {
      ok: false,
      reason: "quota_exhausted",
      message: `Automatic compaction via ${AUTO_COMPACTION_GPT6_LUNA_MODEL} is unavailable because its quota is exhausted. Run /compact manually to compact this conversation.`,
    };
  }
  return { ok: true, model: AUTO_COMPACTION_GPT6_LUNA_MODEL };
}

/**
 * Resolve the dedicated GPT automatic compaction fallback target (`openai/gpt-6-luna` only).
 * Never reuses `config.compactionRouting` and never falls back to another GPT model or AGY.
 */
export function resolveDefaultGptCompactionTarget(
  config: OcxConfig,
  options: { now?: number; deps?: AutoCompactionLunaQuotaDeps } = {},
): DefaultGptCompactionTarget | null {
  const check = isAutoCompactionGpt6LunaAvailable(config, options.now, options.deps);
  return check.ok ? { model: check.model } : null;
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
  ownerPrincipal?: string;
  autoCompactionHttpTurn?: boolean;
  now?: number;
  quotaDeps?: AutoCompactionLunaQuotaDeps;
}

export interface ResolvedCompactionRoutingPlan {
  sourceModel: string;
  sourceCombo?: string;
  targetCombo?: string;
  excludeAgyTargets?: boolean;
  autoGptFallback?: boolean;
  autoCompactionAbort?: AutoCompactionAbortInfo;
}

export function hasRemoteCompactionTrigger(body: unknown): boolean {
  const raw = asRecord(body);
  return Array.isArray(raw?.input) && raw.input.some(item => asRecord(item)?.type === "compaction_trigger");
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
  if (options.autoCompactionHttpTurn && options.transport !== "websocket") return "auto";
  const remoteTrigger = hasRemoteCompactionTrigger(raw);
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
  const lane = sessionLaneIdFromRequest(headers);
  const sourceCombo = recallComboForLane(config, lane, baseSource);
  const override = config.compactionRouting;
  const rawConfiguredModel = typeof override?.model === "string" ? override.model.trim() : "";

  const effortValid = override?.reasoningEffort === undefined
    || (typeof override.reasoningEffort === "string" && isDeclaredReasoningEffort(override.reasoningEffort));
  const triggers = override ? configuredTriggers(override.triggers) : null;
  const overrideMatches = Boolean(
    rawConfiguredModel
    && effortValid
    && triggers
    && triggers.includes(trigger)
    && sourceMatchesAllowlist(config, sourceModel, override?.sourceModels),
  );

  const exactRoute = overrideMatches ? resolveExactBareModelRoute(config, rawConfiguredModel) : undefined;
  const configuredModel = exactRoute ? qualifyProviderModel(exactRoute.providerName, exactRoute.modelId) : rawConfiguredModel;

  const effectiveSelector = sourceCombo ? `combo/${sourceCombo}` : baseSource;
  const agyInvolved = trigger === "auto"
    && (
      selectorTargetsAgy(config, effectiveSelector)
      || isLaneSwitchedToAgy(lane, options.ownerPrincipal, options.now)
      || (overrideMatches && selectorTargetsAgy(config, configuredModel))
    );

  // AGY-targeted automatic compaction is locked strictly to `openai/gpt-6-luna`.
  // Never fall back to another GPT model, a multi-target combo, or Antigravity.
  if (agyInvolved) {
    const luna = isAutoCompactionGpt6LunaAvailable(config, options.now, options.quotaDeps);
    if (!luna.ok) {
      return {
        sourceModel,
        ...(sourceCombo ? { sourceCombo } : {}),
        excludeAgyTargets: true,
        autoGptFallback: true,
        autoCompactionAbort: {
          status: luna.reason === "quota_exhausted" ? 429 : 503,
          code: AUTO_COMPACTION_MANUAL_REQUIRED_CODE,
          reason: luna.reason,
          message: luna.message,
        },
      };
    }
    raw.model = luna.model;
    if (overrideMatches && override?.reasoningEffort !== undefined) {
      raw.reasoning = { ...asRecord(raw.reasoning), effort: override.reasoningEffort };
    }
    return {
      sourceModel,
      ...(sourceCombo ? { sourceCombo } : {}),
      excludeAgyTargets: true,
      autoGptFallback: true,
    };
  }

  if (overrideMatches && override) {
    const targetComboId = resolveCompactionComboId(config, configuredModel);
    if (targetComboId) {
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

    raw.model = configuredModel;
    if (override.reasoningEffort !== undefined) {
      raw.reasoning = { ...asRecord(raw.reasoning), effort: override.reasoningEffort };
    }
    return {
      sourceModel,
      ...(sourceCombo ? { sourceCombo } : {}),
    };
  }

  return null;
}

/** Build the non-replayable manual-`/compact` error response when `openai/gpt-6-luna` auto-compaction is blocked. */
export function autoCompactionAbortResponse(
  override: { autoCompactionAbort?: AutoCompactionAbortInfo } | null | undefined,
): Response | null {
  const abort = override?.autoCompactionAbort;
  if (!abort) return null;
  const errorType = abort.status === 429 ? "rate_limit_error" : "service_unavailable_error";
  const response = new Response(JSON.stringify({
    error: {
      type: errorType,
      code: abort.code,
      message: abort.message,
    },
  }), {
    status: abort.status,
    headers: { "content-type": "application/json" },
  });
  markProxyError(response);
  markResponseNonReplayable(response);
  return response;
}

/**
 * Convert upstream errors during dedicated `openai/gpt-6-luna` auto-compaction into
 * a clear, non-replayable message instructing the user to run `/compact` manually.
 */
export function isAutoCompactionLunaRoute(route: Pick<RouteResult, "providerName" | "modelId">): boolean {
  return route.providerName === OPENAI_CODEX_PROVIDER_ID && route.modelId === NATIVE_GPT6_LUNA_MODEL;
}

export function wrapAutoCompactionGpt6LunaErrorResponse(
  override: { autoGptFallback?: boolean; autoCompactionAbort?: AutoCompactionAbortInfo } | null | undefined,
  response: Response,
): Response {
  if (!override?.autoGptFallback || override.autoCompactionAbort || response.status === 499 || isReplayRefusalResponse(response)) {
    return response;
  }
  if (response.ok) {
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (!contentType.includes("text/event-stream")) {
      if (!contentType.includes("json") || !response.body) return response;
      const message = `Automatic compaction via ${AUTO_COMPACTION_GPT6_LUNA_MODEL} failed and will not fall back to another model or Antigravity. Run /compact manually to compact this conversation.`;
      const abort = new AbortController();
      let wrapped: Response | undefined;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const budget = createTranslatorBudget();
          try {
            const { bytes: original, oversized } = await readBoundedResponseBytes(response, {
              maxBytes: budget.availableTurnBytes(),
              signal: abort.signal,
            });
            if (oversized) {
              if (wrapped) {
                markProxyError(wrapped);
                markResponseNonReplayable(wrapped);
              }
              controller.enqueue(new TextEncoder().encode(JSON.stringify({
                status: "failed",
                error: { type: "service_unavailable_error", code: AUTO_COMPACTION_MANUAL_REQUIRED_CODE, message },
              })));
              controller.close();
              return;
            }
            budget.chargeRetained(original.byteLength, { kind: "retained_collectors" });
            let output = original;
            try {
              const payload = JSON.parse(new TextDecoder().decode(original));
              if (payload && typeof payload === "object") {
                const failure = {
                  type: "service_unavailable_error",
                  code: AUTO_COMPACTION_MANUAL_REQUIRED_CODE,
                  message,
                };
                let failed = payload.status === "failed" || payload.status === "incomplete"
                  || (payload.error !== undefined && payload.error !== null);
                if (failed) {
                  payload.error = failure;
                  payload.last_error = failure;
                }
                if (payload.response && typeof payload.response === "object") {
                  const nested = payload.response;
                  if (nested.status === "failed" || nested.status === "incomplete"
                    || (nested.error !== undefined && nested.error !== null)) {
                    failed = true;
                    nested.error = failure;
                    nested.last_error = failure;
                  }
                }
                if (failed) {
                  output = new TextEncoder().encode(JSON.stringify(payload));
                  if (wrapped) {
                    markProxyError(wrapped);
                    markResponseNonReplayable(wrapped);
                  }
                }
              }
            } catch {
              // Successful or non-JSON bodies retain their original bytes.
            }
            controller.enqueue(output);
            controller.close();
          } catch (error) {
            controller.error(error);
          } finally {
            budget.dispose();
          }
        },
        cancel(reason) {
          abort.abort(reason);
          if (!response.bodyUsed) return response.body?.cancel(reason);
        },
      });
      const headers = new Headers(response.headers);
      headers.delete("content-length");
      wrapped = new Response(body, { status: response.status, statusText: response.statusText, headers });
      return carryReplayRefusal(response, trackDeferredReplayRefusal(wrapped));
    }
    if (!response.body) return response;
    const message = `Automatic compaction via ${AUTO_COMPACTION_GPT6_LUNA_MODEL} failed and will not fall back to another model or Antigravity. Run /compact manually to compact this conversation.`;
    let wrapped: Response | undefined;
    const rewrite = payloadRewriteAsBlockRewrite(data => {
      let payload;
      try {
        payload = JSON.parse(data);
      } catch {
        return data;
      }
      if (payload?.type === "error") {
        payload.code = AUTO_COMPACTION_MANUAL_REQUIRED_CODE;
        payload.message = message;
      } else if ((payload?.type === "response.failed" || payload?.type === "response.incomplete")
        && payload.response && typeof payload.response === "object") {
        payload.response.error = { ...payload.response.error, type: "service_unavailable_error", code: AUTO_COMPACTION_MANUAL_REQUIRED_CODE, message };
      } else return data;
      if (wrapped) {
        markProxyError(wrapped);
        markResponseNonReplayable(wrapped);
      }
      return JSON.stringify(payload);
    });
    const budget = createTranslatorBudget();
    rewrite.dispose = () => budget.dispose();
    const body = relaySseWithBlockRewrite(response.body, rewrite, budget);
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    wrapped = new Response(body, { status: response.status, statusText: response.statusText, headers });
    if (isNativePassthroughSseResponse(response)) markNativePassthroughSseResponse(wrapped);
    if (isEagerRelaySseResponse(response)) markEagerRelaySseResponse(wrapped);
    return carryReplayRefusal(response, trackDeferredReplayRefusal(wrapped));
  }
  try {
    void response.body?.cancel().catch(() => undefined);
  } catch { /* ignore */ }
  const status = response.status >= 400 && response.status < 600 ? response.status : 502;
  const errorType = status === 429 ? "rate_limit_error" : "service_unavailable_error";
  const message = `Automatic compaction via ${AUTO_COMPACTION_GPT6_LUNA_MODEL} failed (HTTP ${status}) and will not fall back to another model or Antigravity. Run /compact manually to compact this conversation.`;
  const wrapped = new Response(JSON.stringify({
    error: {
      type: errorType,
      code: AUTO_COMPACTION_MANUAL_REQUIRED_CODE,
      message,
    },
  }), {
    status,
    headers: { "content-type": "application/json" },
  });
  markProxyError(wrapped);
  markResponseNonReplayable(wrapped);
  return carryReplayRefusal(response, wrapped);
}
