/**
 * Read-only GPT quota headroom checks for task-delegation combos.
 * Reuses OpenCodex's existing loaded quota signals and routing exhaustion checks
 * without touching turn-level combo selection state.
 */
import type { OcxConfig } from "../types";
import { resolveComboTargetProvider } from "../combos/target-provider";
import { jevQuotaSignalForTarget } from "../combos/jev-quota";
import { comboDestinationQuotaExhausted } from "../router";
import { isAgyProviderTarget } from "../server/responses/gpt-compaction-routing";
import { DEFAULT_GPT_QUOTA_EXHAUSTED_PERCENT } from "./config";
import type { OcxTaskDelegationComboConfig, OcxTaskDelegationGptTarget } from "./types";

export interface GptTargetQuotaEvaluation {
  target: OcxTaskDelegationGptTarget;
  available: boolean;
  reason: "ok" | "provider_unavailable" | "quota_exhausted" | "quota_threshold_reached";
  tier?: string;
  usedPercent?: number;
}

export interface GptTargetQuotaDeps {
  isDestinationQuotaExhausted?: (config: OcxConfig, target: { provider: string; model: string }, now: number) => boolean;
  readQuotaSignal?: (config: OcxConfig, provider: string, model: string, now: number) => {
    tier: string;
    usedPercent?: number;
  };
}

/** Evaluate whether one GPT target currently has quota headroom for a new delegated task. */
export function evaluateGptTargetQuota(
  config: OcxConfig,
  target: OcxTaskDelegationGptTarget,
  now = Date.now(),
  exhaustedPercent = DEFAULT_GPT_QUOTA_EXHAUSTED_PERCENT,
  deps: GptTargetQuotaDeps = {},
): GptTargetQuotaEvaluation {
  if (isAgyProviderTarget(config, target.provider)) {
    return { target, available: false, reason: "provider_unavailable" };
  }
  const resolved = resolveComboTargetProvider(config, target);
  if (!resolved.provider || resolved.provider.disabled === true) {
    return { target, available: false, reason: "provider_unavailable" };
  }

  const checkExhausted = deps.isDestinationQuotaExhausted ?? comboDestinationQuotaExhausted;
  if (checkExhausted(config, { provider: target.provider, model: target.model }, now)) {
    return { target, available: false, reason: "quota_exhausted" };
  }

  const readSignal = deps.readQuotaSignal ?? ((cfg, prov, model, ts) => jevQuotaSignalForTarget(cfg, prov, model, ts));
  const signal = readSignal(config, resolved.providerName, target.model, now);
  if (signal.tier === "nearly_exhausted") {
    return {
      target,
      available: false,
      reason: "quota_exhausted",
      tier: signal.tier,
      ...(signal.usedPercent !== undefined ? { usedPercent: signal.usedPercent } : {}),
    };
  }
  if (signal.usedPercent !== undefined && signal.usedPercent >= exhaustedPercent) {
    return {
      target,
      available: false,
      reason: "quota_threshold_reached",
      tier: signal.tier,
      usedPercent: signal.usedPercent,
    };
  }

  return {
    target,
    available: true,
    reason: "ok",
    tier: signal.tier,
    ...(signal.usedPercent !== undefined ? { usedPercent: signal.usedPercent } : {}),
  };
}

export interface PickGptTargetResult {
  selected: OcxTaskDelegationGptTarget | null;
  evaluations: GptTargetQuotaEvaluation[];
}

/** Pick the first GPT target in priority order that has quota headroom. */
export function pickAvailableGptTarget(
  config: OcxConfig,
  combo: OcxTaskDelegationComboConfig,
  now = Date.now(),
  deps: GptTargetQuotaDeps = {},
): PickGptTargetResult {
  const threshold = combo.gptQuotaExhaustedPercent ?? DEFAULT_GPT_QUOTA_EXHAUSTED_PERCENT;
  const evaluations: GptTargetQuotaEvaluation[] = [];
  for (const target of combo.gptTargets) {
    const evalResult = evaluateGptTargetQuota(config, target, now, threshold, deps);
    evaluations.push(evalResult);
    if (evalResult.available) {
      return { selected: target, evaluations };
    }
  }
  return { selected: null, evaluations };
}
