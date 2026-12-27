import { getCombo, pickComboTarget, targetKey, JEV_PROVIDER_ID, type ComboPick, type JevCandidate } from "../../combos";
import { isCodexReasoningEffort } from "../../reasoning-effort";
import { routeComboTargetModel } from "../../router";
import type { ComboCodexAccountBinding } from "../../combos/target-provider";
import { supportedLadderFor } from "../effort-policy";
import { isAgyOrchestratorModel } from "../../agy-delegation/orchestrator-model";
import type { OcxComboDefaultEffort, OcxConfig } from "../../types";

export interface JevComboChoice {
  pick: ComboPick;
  candidate: JevCandidate;
}

/** Enumerate this request's eligible targets without reserving another recovery pass. */
export function eligibleJevComboChoices(
  config: OcxConfig,
  comboId: string,
  eligible: (target: NonNullable<ReturnType<typeof getCombo>>["targets"][number]) => boolean,
  now: number,
  cooldownReprobeTargets?: ComboPick["cooldownReprobeTargets"],
  bindingForTarget?: (target: Pick<{ provider: string; model: string }, "provider" | "model">) => ComboCodexAccountBinding | undefined,
  exhaustionRecoveryEligible?: (target: NonNullable<ReturnType<typeof getCombo>>["targets"][number]) => boolean,
): JevComboChoice[] {
  const combo = getCombo(config, comboId);
  if (!combo) return [];
  const excluded = new Set<string>();
  const choices: JevComboChoice[] = [];
  const reserved = cooldownReprobeTargets ? Object.entries(cooldownReprobeTargets) : undefined;
  while (excluded.size < combo.targets.length) {
    const pick = pickComboTarget(config, comboId, {
      exclude: excluded, eligible, now, allowCooldownReprobe: false, cooldownReprobeTargets: reserved,
      exhaustionRecoveryEligible,
    });
    if (!pick) break;
    const key = targetKey(pick.target);
    excluded.add(key);
    // The TypeSafe row owns a decision credential, not an inference transport.
    if (pick.target.provider === JEV_PROVIDER_ID) continue;
    const codexAccountBinding = bindingForTarget?.(pick.target);
    const identity = jevChoiceEfforts(config, pick.target, combo.decisionQuotaSignals === true, codexAccountBinding);
    if (!identity) continue;
    choices.push({
      pick: { ...pick, attempted: [key], ...(codexAccountBinding ? { codexAccountBinding } : {}) },
      candidate: {
        key,
        provider: pick.target.provider,
        model: pick.target.model,
        ...identity,
        modelProfile: pick.target.modelProfile,
        costTier: pick.target.costTier,
      },
    });
  }
  // #5691: the synchronous pick above does not defer emergency-only targets, so apply the
  // same rule here — withhold them from JEV while any normal target is offered, never when
  // they are all that remains.
  if (combo.cooldownWaitPolicy === "before-last-resort" && choices.some(choice => !choice.pick.target.lastResort)) {
    return choices.filter(choice => !choice.pick.target.lastResort);
  }
  return choices;
}

/** A JEV target's effort choices plus, when quota signals are on, its resolved native identity. */
export interface JevChoiceIdentity {
  reasoningEfforts: OcxComboDefaultEffort[];
  quotaIdentity?: JevCandidate["quotaIdentity"];
}

/** A target's JEV effort choices, or undefined when an explicit allowlist has none still supported. */
export function jevChoiceEfforts(
  config: OcxConfig,
  target: NonNullable<ReturnType<typeof getCombo>>["targets"][number],
  quotaSignals: boolean,
  codexAccountBinding?: ComboCodexAccountBinding,
): JevChoiceIdentity | undefined {
  let ladder: string[] | undefined;
  // null tells the quota reader the route did not resolve, so it reads unknown rather than the configured alias.
  let quotaIdentity: JevCandidate["quotaIdentity"] = quotaSignals ? null : undefined;
  try {
    const route = routeComboTargetModel(config, target, codexAccountBinding);
    // Orchestrator has no ACP thought_level, even on a provider with a shared ladder.
    ladder = route.provider.adapter === "agy-acp" && isAgyOrchestratorModel(route.modelId)
      ? []
      : supportedLadderFor({ provider: route.provider, modelId: route.modelId });
    if (quotaSignals) quotaIdentity = {
      provider: route.providerName, model: route.modelId,
      ...(route.codexAccountId !== undefined ? { codexAccountId: route.codexAccountId } : {}),
    };
  } catch {
    // Preserve the existing routing-failure surface. Unknown capability becomes the explicit
    // no-effort choice rather than broadening JEV's effort allowlist.
    ladder = undefined;
  }
  const supportedEfforts = (ladder ?? []).filter(isCodexReasoningEffort) as OcxComboDefaultEffort[];
  const configuredEfforts = target.reasoningEfforts;
  const reasoningEfforts = configuredEfforts === undefined
    ? supportedEfforts
    : configuredEfforts.filter(effort => supportedEfforts.includes(effort));
  // An explicit allowlist is restrictive. If catalog capabilities drift until no configured
  // effort remains supported, omit the target instead of silently broadening JEV's choices.
  return configuredEfforts !== undefined && reasoningEfforts.length === 0 ? undefined : { reasoningEfforts, quotaIdentity };
}
