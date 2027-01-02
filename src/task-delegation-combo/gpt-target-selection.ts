import type { OcxConfig } from "../types";
import { DEFAULT_GPT_QUOTA_EXHAUSTED_PERCENT } from "./config";
import { evaluateGptTargetQuota, type GptTargetQuotaDeps, type GptTargetQuotaEvaluation } from "./gpt-quota";
import type { OcxTaskDelegationComboConfig, OcxTaskDelegationGptTarget } from "./types";

interface PickGptTargetsResult {
  candidates: OcxTaskDelegationGptTarget[];
  evaluations: GptTargetQuotaEvaluation[];
}

/** Return ALL GPT targets in priority order that currently have quota headroom. */
export function pickAvailableGptTargets(
  config: OcxConfig,
  combo: OcxTaskDelegationComboConfig,
  now = Date.now(),
  deps: GptTargetQuotaDeps = {},
): PickGptTargetsResult {
  const threshold = combo.gptQuotaExhaustedPercent ?? DEFAULT_GPT_QUOTA_EXHAUSTED_PERCENT;
  const evaluations: GptTargetQuotaEvaluation[] = [];
  const candidates: OcxTaskDelegationGptTarget[] = [];
  for (const target of combo.gptTargets) {
    const evalResult = evaluateGptTargetQuota(config, target, now, threshold, deps);
    evaluations.push(evalResult);
    if (evalResult.available) {
      candidates.push(target);
    }
  }
  return { candidates, evaluations };
}
