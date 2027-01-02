import { comboExclusion, JEV_PROVIDER_ID, jevDecisionBackendFor, releaseUnusedComboReprobe, targetKey, type ComboPick, type JevCandidate, type JevDecision } from "../../combos";
import { resolveJevEstimatedInputTokens } from "../../combos/request-capability";
import { comboTargetLogLabel } from "../../combos/resolve";
import { isPlaintextV2AgentMessagesEnabledForModel } from "../../config/multi-agent-surface";
import { DisabledProviderError } from "../../features/provider-kill-switch";
import { ModelDeniedError } from "../../lib/denied-models";
import { isCodexReasoningEffort, resolveEffortAtOrBelow } from "../../reasoning-effort";
import { resolveComboJevDecisionSafe } from "../../task-delegation-combo/combo-agy-delegation";
import type { OcxComboDefaultEffort } from "../../types";
import { normalizePersistedJevDecision } from "../../usage/jev-stats";
import { AdmissionModelDeniedError, admissionModelDeniedResponse, earliestReopeningRefusal, projectAdmissionModelDeniedLog, routeAllowedByScope } from "../admission-model-scope";
import { requestStartComboConfig } from "./combo-admission-snapshot";
import type { ComboAdmittedState } from "./combo-admission";
import { comboDecisionHop } from "./combo-hop-check";
import { routeAdmittedComboTarget } from "./combo-target-binding";
import { clientCancelledResponse, comboUnavailable } from "./core-errors";
import type { ResponsesDispatchers } from "./core-options";
import { readableAgentTaskText } from "./encrypted-payload";
import { eligibleJevComboChoices, jevChoiceEfforts, type JevComboChoice } from "./jev-combo-choice";
import { createJevModelInvoker } from "./jev-model-invoke";
import { disabledProviderResponse } from "./vibe-acp-preflight";

interface JevSelectionOutcome {
  pick: ComboPick;
  jevDecision: JevDecision;
  failedPinEffortDecision?: JevDecision;
}

function fallbackDecisionFor(choice: JevComboChoice): Pick<JevDecision, "targetKey" | "effort"> {
  const effort = resolveEffortAtOrBelow("medium", choice.candidate.reasoningEfforts);
  return { targetKey: choice.candidate.key, effort: effort && isCodexReasoningEffort(effort) ? effort as OcxComboDefaultEffort : null };
}

function recordPersistedJevDecision(
  admitted: ComboAdmittedState,
  selected: JevComboChoice,
  decision: JevDecision,
  observedDecision: JevDecision,
): void {
  const { comboId, logCtx, options, requestedModel, responseModel } = admitted;
  logCtx.jevDecision = !options.clientModelLabel || requestedModel === responseModel ? normalizePersistedJevDecision({
    version: 1, comboId,
    selected: { provider: selected.pick.target.provider, model: selected.pick.target.model, effort: decision.effort },
    gate: observedDecision.gate, latencyMs: observedDecision.latencyMs, backend: observedDecision.backend,
    ...(observedDecision.confidence !== undefined ? { confidence: observedDecision.confidence } : {}),
    ...(observedDecision.chosenProbability !== undefined ? { chosenProbability: observedDecision.chosenProbability } : {}),
    ...(observedDecision.usage ? { usage: observedDecision.usage } : {}),
    ...(observedDecision.quota ? { quota: observedDecision.quota } : {}),
    ...(decision.pinned ? { pinned: true } : {}),
    ...(decision.pinReason ? { pinReason: decision.pinReason } : {}),
  }) : undefined;
}

async function runJevDecisionStrategy(args: {
  admitted: ComboAdmittedState;
  choices: JevComboChoice[];
  fallback: Pick<JevDecision, "targetKey" | "effort">;
  pinReuse: ReturnType<NonNullable<ComboAdmittedState["jevPin"]>["reuse"]> | undefined;
  decisionScope: ComboAdmittedState["admissionScope"];
  reprobeReservation: ComboPick["cooldownReprobeTargets"];
  requestDispatchers: ResponsesDispatchers;
}): Promise<{ decision: JevDecision; failedPinEffortDecision?: JevDecision; awaitedPinEffort: boolean } | Response> {
  const { admitted, choices, fallback, pinReuse, decisionScope, reprobeReservation, requestDispatchers } = args;
  const { req, body, comboId, combo, config, logCtx, options, requestedModel, strictReplay, capability } = admitted;
  const decisionStartedAt = Date.now();
  const plaintextTasks = strictReplay && isPlaintextV2AgentMessagesEnabledForModel(config, requestedModel);
  const decide = (candidates: JevCandidate[], fallbackDecision: Pick<JevDecision, "targetKey" | "effort">) =>
    resolveComboJevDecisionSafe({
      combo,
      body,
      readAgentText: (text, fromSlot) => fromSlot && !plaintextTasks ? "" : readableAgentTaskText(text),
      candidates, fallback: fallbackDecision, config,
      isDestinationAllowed: (providerName, modelId) => routeAllowedByScope(decisionScope, { providerName, modelId }),
      ...(combo.decisionQuotaSignals === true ? { decisionQuotaSignals: true, decisionQuotaTiers: combo.decisionQuotaTiers } : {}),
      ...(combo.decisionTrustModelProfiles === true ? { decisionTrustModelProfiles: true } : {}),
      ...(combo.decisionProvider ? { decisionProvider: combo.decisionProvider } : {}),
      ...(combo.decisionModel ? {
        decisionModel: combo.decisionModel,
        invokeModel: createJevModelInvoker({ req, config, options: { ...options, admissionScope: decisionScope }, handleResponses: requestDispatchers.handleResponses }),
      } : {}),
      ...(combo.decisionTimeoutMs !== undefined ? { timeoutMs: combo.decisionTimeoutMs } : {}),
      estimatedInputTokens: resolveJevEstimatedInputTokens(config, combo, capability, body),
      signal: options.abortSignal,
    });
  if (pinReuse?.decision) {
    const pinned = pinReuse.decision;
    let decision: JevDecision = pinned;
    let failedPinEffortDecision: JevDecision | undefined;
    let awaitedPinEffort = false;
    const pinnedChoice = combo.sessionPin?.effort === "per-turn" && combo.jevEffortMode !== "client"
      ? choices.find(choice => choice.candidate.key === pinned.targetKey) : undefined;
    if (pinnedChoice && pinnedChoice.candidate.reasoningEfforts.length > 1) {
      awaitedPinEffort = true;
      decision = { ...pinned, pinReason: "session_effort" };
      const pinFallback = { targetKey: pinned.targetKey, effort: pinned.effort };
      try {
        const effortDecision = await decide([pinnedChoice.candidate], pinFallback);
        if (effortDecision.gate === "apply" && effortDecision.targetKey === pinned.targetKey) {
          decision = { ...effortDecision, pinned: true, pinReason: "session_effort" };
        } else {
          failedPinEffortDecision = { ...effortDecision, ...pinFallback, gate: effortDecision.gate === "apply" ? "invalid" : effortDecision.gate };
        }
      } catch {
        if (options.abortSignal?.aborted) return clientCancelledResponse();
        failedPinEffortDecision = { ...pinFallback, backend: jevDecisionBackendFor(combo), gate: "network", latencyMs: Math.max(0, Date.now() - decisionStartedAt) };
      }
    }
    return { decision, failedPinEffortDecision, awaitedPinEffort };
  }
  try {
    return { decision: await decide(choices.map(choice => choice.candidate), fallback), awaitedPinEffort: false };
  } catch (error) {
    if (options.abortSignal?.aborted) return clientCancelledResponse();
    if (error instanceof DisabledProviderError) {
      releaseUnusedComboReprobe(comboId, reprobeReservation);
      return disabledProviderResponse(error.refusal, logCtx);
    }
    return {
      decision: { backend: jevDecisionBackendFor(combo), ...fallback, gate: "network", latencyMs: Math.max(0, Date.now() - decisionStartedAt) },
      awaitedPinEffort: false,
    };
  }
}

export async function resolveJevComboSelection(args: {
  admitted: ComboAdmittedState;
  pick: ComboPick;
  reprobeReservation: ComboPick["cooldownReprobeTargets"];
  scopeRefusals: AdmissionModelDeniedError[];
  requestDispatchers: ResponsesDispatchers;
}): Promise<JevSelectionOutcome | Response> {
  const { admitted, reprobeReservation, scopeRefusals, requestDispatchers } = args;
  const { comboId, combo, config, selectionConfig, logCtx, options, clientModelLabel, requestedModel, admissionSnapshot, admittedBindings, currentAdmissionScope, jevFallback, maySpendOnTarget, subscriptionAllowed, denial, comboMembers, targetEligible, jevPin, toolLoopPin, mutable } = admitted;
  const spendAllowed = (scope: typeof admitted.admissionScope) => (target: (typeof combo.targets)[number]): boolean => {
    if (!maySpendOnTarget(target) || !subscriptionAllowed(target)) return false;
    if (!scope) return true;
    try {
      const route = routeAdmittedComboTarget(config, admittedBindings, target);
      if (!routeAllowedByScope(scope, route)) scopeRefusals.push(new AdmissionModelDeniedError(clientModelLabel, route, scope));
      return routeAllowedByScope(scope, route);
    } catch (error) {
      if (error instanceof ModelDeniedError) denial.observe(error);
      return false;
    }
  };
  const jevUnavailable = () => comboUnavailable(comboId, undefined, comboExclusion(config, comboId, target =>
    targetEligible(target) && target.provider !== JEV_PROVIDER_ID && jevChoiceEfforts(config, target, false) !== undefined));
  const decisionScope = currentAdmissionScope();
  const bindingForTarget = (target: Pick<{ provider: string; model: string }, "provider" | "model">) => admittedBindings.get(targetKey(target));
  const choices = eligibleJevComboChoices(
    selectionConfig, comboId, target => targetEligible(target) && spendAllowed(decisionScope)(target),
    Date.now(), args.pick.cooldownReprobeTargets, bindingForTarget, target => jevFallback.recoveryAllowed(target),
  );
  const first = jevFallback.firstChoice(choices);
  if (!first) {
    if (scopeRefusals.length > 0) return admissionModelDeniedResponse(projectAdmissionModelDeniedLog(earliestReopeningRefusal(scopeRefusals), logCtx));
    return jevUnavailable();
  }
  const pinReuse = jevPin?.reuse(choices.map(choice => choice.candidate), combo.decisionQuotaSignals === true ? { config, tiers: combo.decisionQuotaTiers } : undefined);
  const decided = await runJevDecisionStrategy({ admitted, choices, fallback: fallbackDecisionFor(first), pinReuse, decisionScope, reprobeReservation, requestDispatchers });
  if (decided instanceof Response) return decided;
  let { decision } = decided;
  const { failedPinEffortDecision, awaitedPinEffort } = decided;
  let selected = choices.find(choice => choice.candidate.key === decision.targetKey) ?? first;
  const decidedTarget = selected.pick.target;
  let selectionUnavailable = false;
  if ((!pinReuse?.decision || args.pick.cooldownReprobeTargets || awaitedPinEffort) && !options.abortSignal?.aborted) {
    recordPersistedJevDecision(admitted, selected, decision, failedPinEffortDecision ?? decision);
    let currentChoices: typeof choices;
    try {
      const available = new Set(eligibleJevComboChoices(
        requestStartComboConfig(selectionConfig, comboId, admissionSnapshot.rawCombo), comboId,
        spendAllowed(currentAdmissionScope()), Date.now(), args.pick.cooldownReprobeTargets, bindingForTarget, target => jevFallback.recoveryAllowed(target),
      ).map(choice => choice.candidate.key));
      currentChoices = choices.filter(choice => available.has(choice.candidate.key));
    } catch { return options.abortSignal?.aborted ? clientCancelledResponse() : comboUnavailable(comboId); }
    const current = currentChoices.find(choice => choice.candidate.key === decision.targetKey
      && (decision.effort === null ? choice.candidate.reasoningEfforts.length === 0 : choice.candidate.reasoningEfforts.includes(decision.effort)));
    const available = current ?? currentChoices[0];
    if (available) selected = available;
    else selectionUnavailable = true;
    if (!current) {
      decision = {
        backend: decision.backend, ...(available ? fallbackDecisionFor(available) : { targetKey: decision.targetKey, effort: decision.effort }),
        gate: decision.gate === "apply" ? "invalid" : decision.gate, latencyMs: decision.latencyMs, ...(decision.usage ? { usage: decision.usage } : {}),
      };
    }
  }
  if (pinReuse?.released) decision = { ...decision, pinReason: pinReuse.released };
  const nextPick: ComboPick = { ...selected.pick, attempted: [targetKey(selected.pick.target)] };
  const observedDecision = failedPinEffortDecision ?? decision;
  recordPersistedJevDecision(admitted, selected, decision, observedDecision);
  console.debug("[combo] JEV decision", {
    backend: observedDecision.backend, target: comboTargetLogLabel(config, comboId, nextPick.target),
    effort: decision.effort, gate: observedDecision.gate, latencyMs: observedDecision.latencyMs,
    ...(decision.pinReason ? { pinReason: decision.pinReason } : {}),
    ...(observedDecision.confidence !== undefined ? { confidence: observedDecision.confidence } : {}),
    ...(observedDecision.chosenProbability !== undefined ? { chosenProbability: observedDecision.chosenProbability } : {}),
    ...(observedDecision.usage ? { usage: observedDecision.usage } : {}),
  });
  if (selectionUnavailable) return denial.response(comboMembers) ?? jevUnavailable();
  if (!toolLoopPin) {
    const hop = comboDecisionHop(config, comboId, requestedModel, decidedTarget, nextPick.target, options.admission);
    if (!hop.ok) return hop.response;
    mutable.pendingHopCommit = hop.commit;
  }
  return { pick: nextPick, jevDecision: decision, failedPinEffortDecision };
}
