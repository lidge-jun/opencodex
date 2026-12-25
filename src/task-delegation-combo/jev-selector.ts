/**
 * One-shot JEV selector for task-entry fallback to Antigravity (`agy-acp`).
 *
 * Called at most once per new delegated task when GPT targets are exhausted or fail.
 * Passes ONLY a clean single-task prompt summary (never host conversation history).
 * Follow-up instructions inside an existing `agy-acp` session never call this module.
 */
import type { OcxComboDefaultEffort, OcxConfig } from "../types";
import type { JevCandidate, JevDecision } from "../combos/jev";
import { resolveJevComboDecision, type ResolveJevComboDecisionOptions } from "../combos/jev-dispatch";
import { jevQuotaSignalForTarget } from "../combos/jev-quota";
import { AGY_ACP_PROVIDER_ID } from "../config/schema/agy-acp-references";
import { isAgyOrchestratorModel } from "../agy-delegation/orchestrator-model";
import type { AgyDelegationEffort } from "../agy-delegation/types";
import type { OcxTaskDelegationAgyTarget, OcxTaskDelegationComboConfig, TaskDelegationComboRequest } from "./types";

const DEFAULT_AGY_EFFORTS: readonly AgyDelegationEffort[] = ["low", "medium", "high"];
const MAX_TASK_STATE_CHARS = 1_200;

function toJevEffort(effort: AgyDelegationEffort): OcxComboDefaultEffort | null {
  switch (effort) {
    case "low":
    case "medium":
    case "high":
    case "xhigh":
    case "max":
      return effort;
    case "minimal":
      return "low";
  }
}

function toAgyEffort(effort: OcxComboDefaultEffort | null | undefined): AgyDelegationEffort | undefined {
  if (!effort) return undefined;
  return effort === "ultra" ? "max" : effort;
}

function candidateEffortsFor(target: OcxTaskDelegationAgyTarget): OcxComboDefaultEffort[] {
  if (isAgyOrchestratorModel(target.model)) return [];
  const source = target.reasoningEfforts?.length ? target.reasoningEfforts : DEFAULT_AGY_EFFORTS;
  const out: OcxComboDefaultEffort[] = [];
  for (const raw of source) {
    const mapped = toJevEffort(raw);
    if (mapped && !out.includes(mapped)) out.push(mapped);
  }
  return out.length > 0 ? out : ["medium"];
}

function buildCleanTaskStateBody(request: TaskDelegationComboRequest): { input: string } {
  const parts = [request.task.trim()];
  if (request.constraints?.length) {
    parts.push(`Constraints: ${request.constraints.join("; ")}`);
  }
  if (request.acceptanceCriteria?.length) {
    parts.push(`Acceptance: ${request.acceptanceCriteria.join("; ")}`);
  }
  return { input: parts.join("\n").slice(0, MAX_TASK_STATE_CHARS) };
}

export interface SelectAgyTargetResult {
  model: string;
  reasoningEffort?: AgyDelegationEffort;
  decision: JevDecision;
}

export interface SelectAgyTargetOptions {
  config: OcxConfig;
  combo: OcxTaskDelegationComboConfig;
  request: TaskDelegationComboRequest;
  excludedModels?: ReadonlySet<string>;
  signal?: AbortSignal;
  resolveDecision?: (options: ResolveJevComboDecisionOptions) => Promise<JevDecision>;
  now?: () => number;
}

export class NoEligibleAgyModelsError extends Error {
  constructor(message = "All configured Antigravity delegation models are temporarily excluded.") {
    super(message);
    this.name = "NoEligibleAgyModelsError";
  }
}

/**
 * Select the Antigravity model and reasoning effort once at task entry using JEV.
 * Fail-open to the first configured `agyTarget` when JEV is unavailable or fails;
 * caller aborts are always rethrown.
 */
export async function selectAgyTargetWithJev(
  options: SelectAgyTargetOptions,
): Promise<SelectAgyTargetResult> {
  const { config, combo, request, signal } = options;
  if (signal?.aborted) throw signal.reason;

  const now = options.now ?? Date.now;
  const includeQuota = combo.decisionQuotaSignals !== false;
  const eligibleTargets = options.excludedModels?.size
    ? combo.agyTargets.filter(target => !options.excludedModels!.has(target.model.trim().toLowerCase()))
    : combo.agyTargets;
  if (eligibleTargets.length === 0) {
    throw new NoEligibleAgyModelsError();
  }
  const candidates: JevCandidate[] = eligibleTargets.map(target => {
    const reasoningEfforts = candidateEffortsFor(target);
    const quota = includeQuota
      ? jevQuotaSignalForTarget(config, AGY_ACP_PROVIDER_ID, target.model, now())
      : undefined;
    return {
      key: `${AGY_ACP_PROVIDER_ID}/${target.model}`,
      provider: AGY_ACP_PROVIDER_ID,
      model: target.model,
      reasoningEfforts,
      ...(target.modelProfile ? { modelProfile: target.modelProfile } : {}),
      ...(target.costTier ? { costTier: target.costTier } : {}),
      ...(quota ? { quota } : {}),
    };
  });

  const first = candidates[0]!;
  const fallbackEffort: OcxComboDefaultEffort | null = first.reasoningEfforts.length === 0
    ? null
    : first.reasoningEfforts.includes("medium")
      ? "medium"
      : first.reasoningEfforts[0]!;
  const fallback = { targetKey: first.key, effort: fallbackEffort };

  const invoke = options.resolveDecision ?? resolveJevComboDecision;
  const decision = await invoke({
    body: buildCleanTaskStateBody(request),
    candidates,
    fallback,
    config,
    ...(combo.decisionProvider ? { decisionProvider: combo.decisionProvider } : {}),
    ...(combo.decisionModel ? { decisionModel: combo.decisionModel } : {}),
    ...(combo.decisionTimeoutMs !== undefined ? { timeoutMs: combo.decisionTimeoutMs } : {}),
    ...(combo.decisionQuotaSignals !== undefined ? { decisionQuotaSignals: combo.decisionQuotaSignals } : {}),
    ...(combo.decisionTrustModelProfiles !== undefined ? { decisionTrustModelProfiles: combo.decisionTrustModelProfiles } : {}),
    signal,
    now,
  });

  const chosen = candidates.find(candidate => candidate.key === decision.targetKey) ?? first;
  const chosenEffort = isAgyOrchestratorModel(chosen.model)
    ? undefined
    : (toAgyEffort(decision.effort) ?? toAgyEffort(fallbackEffort) ?? "medium");
  return {
    model: chosen.model,
    ...(chosenEffort ? { reasoningEffort: chosenEffort } : {}),
    decision,
  };
}
