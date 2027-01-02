import { isAgyComboTarget, qualifyProviderModel, resolveCompactionComboId, resolveExactBareModelRoute } from "./compaction-selector";
import { selectorTargetsAgy } from "./compaction-agy-selector";
import { isAutoCompactionGpt6LunaAvailable, resolveDefaultGptCompactionTarget, type AutoCompactionLunaQuotaDeps } from "./auto-compaction-luna";
export { qualifyProviderModel } from "./compaction-selector";
export { AUTO_COMPACTION_GPT6_LUNA_MODEL, isAutoCompactionLunaRoute } from "./auto-compaction-luna";
import type { OcxComboTarget, OcxConfig } from "../../types";
import { isDeclaredReasoningEffort } from "../../reasoning-effort";
import { COMPACTION_TRIGGERS, validCompactionSourceModels } from "../../config/schema/compaction-triggers";
import { markProxyError } from "../../lib/client-error-body";
import { markResponseNonReplayable } from "../../lib/upstream-retry";
import { parseSyntheticRowId } from "../fast-row";
import { recallComboForLane } from "./combo-session-recall";
import { sessionLaneIdFromRequest } from "../request-log-conversation";
import { isLocalCompactionCheckpoint } from "../../responses/compaction-history-framing";
import { isLaneSwitchedToAgy } from "../../task-delegation-combo/combo-agy-session-registry";
import { isAutoCompactionTurn, type AgyAcpPolicySignals } from "../../adapters/agy-acp/policy";

export const AUTO_COMPACTION_MANUAL_REQUIRED_CODE = "auto_compaction_manual_required";

export interface AutoCompactionAbortInfo {
  status: 429 | 503;
  code: string;
  reason: "unconfigured" | "quota_exhausted";
  message: string;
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

interface CompactionRoutingPlanOptions {
  endpoint?: "responses" | "compact";
  transport?: "websocket";
  ownerPrincipal?: string;
  autoCompactionHttpTurn?: boolean;
  now?: number;
  quotaDeps?: AutoCompactionLunaQuotaDeps;
}

interface ResolvedCompactionRoutingPlan {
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
function extractCompactionTrigger(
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

/** Resolve the compaction target and apply the dedicated GPT fallback for automatic AGY compaction. */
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
    raw.model = resolveDefaultGptCompactionTarget(config, {}, luna)!.model;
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
  markProxyError(response, undefined, abort.code === AUTO_COMPACTION_MANUAL_REQUIRED_CODE ? AUTO_COMPACTION_MANUAL_REQUIRED_CODE : undefined);
  markResponseNonReplayable(response);
  return response;
}
