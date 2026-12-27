/**
 * One-shot JEV selector for task-entry fallback to Antigravity (`agy-acp`).
 *
 * Called at most once per new delegated task when GPT targets are exhausted or fail.
 * Passes ONLY a clean single-task prompt summary (never host conversation history).
 * Follow-up instructions inside an existing `agy-acp` session never call this module.
 */
import type { OcxComboDefaultEffort, OcxConfig } from "../types";
import type { JevCandidate, JevDecision } from "../combos/jev";
import type { ResolveJevComboDecisionOptions } from "../combos/jev-dispatch";
import type { JevModelInvoke } from "../combos/jev-model-backend";
import { jevQuotaSignalForTarget } from "../combos/jev-quota";
import { AGY_ACP_PROVIDER_ID } from "../config/schema/agy-acp-references";
import { isAgyOrchestratorModel } from "../agy-delegation/orchestrator-model";
import type { AgyDelegationEffort } from "../agy-delegation/types";
import { resolveComboJevDecisionSafe } from "./combo-agy-delegation";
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
      return null;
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
  return out;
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
  timeoutMs?: number;
  invokeModel?: JevModelInvoke;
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
  const minimalKeys = new Set<string>();
  const candidates: JevCandidate[] = eligibleTargets.flatMap(target => {
    const reasoningEfforts = candidateEffortsFor(target);
    const quota = includeQuota
      ? jevQuotaSignalForTarget(config, AGY_ACP_PROVIDER_ID, target.model, now())
      : undefined;
    const candidate: JevCandidate = {
      key: `${AGY_ACP_PROVIDER_ID}/${target.model}`,
      provider: AGY_ACP_PROVIDER_ID,
      model: target.model,
      reasoningEfforts,
      ...(target.modelProfile ? { modelProfile: target.modelProfile } : {}),
      ...(target.costTier ? { costTier: target.costTier } : {}),
      ...(quota ? { quota } : {}),
    };
    if (isAgyOrchestratorModel(target.model) || !target.reasoningEfforts?.includes("minimal")) return [candidate];
    const minimalKey = `${candidate.key}:minimal`;
    minimalKeys.add(minimalKey);
    const minimal = {
      ...candidate,
      key: minimalKey,
      reasoningEfforts: [],
      modelProfile: [candidate.modelProfile, "Minimal reasoning budget."].filter(Boolean).join(" "),
    };
    return reasoningEfforts.length ? [candidate, minimal] : [minimal];
  });

  const first = candidates[0]!;
  const fallbackEffort: OcxComboDefaultEffort | null = first.reasoningEfforts.length === 0
    ? null
    : first.reasoningEfforts.includes("medium")
      ? "medium"
      : first.reasoningEfforts[0]!;
  const fallback = { targetKey: first.key, effort: fallbackEffort };

  const decisionModel = combo.decisionModel?.trim();
  let invokeModel = options.invokeModel;
  if (decisionModel && !invokeModel && !options.resolveDecision) {
    const [{ createJevModelInvoker }, { handleResponses }] = await Promise.all([
      import("../server/responses/jev-model-invoke"),
      import("../server/responses/core"),
    ]);
    invokeModel = createJevModelInvoker({
      req: new Request("http://localhost/internal/task-delegation-combo/decision"),
      config,
      options: {},
      handleResponses,
    });
  }
  const effectiveTimeoutMs = options.timeoutMs !== undefined
    ? (combo.decisionTimeoutMs !== undefined ? Math.min(combo.decisionTimeoutMs, Math.max(1, Math.floor(options.timeoutMs))) : Math.max(1, Math.floor(options.timeoutMs)))
    : combo.decisionTimeoutMs;

  const decision = await resolveComboJevDecisionSafe({
    combo: { decisionProvider: combo.decisionProvider, decisionModel },
    resolveDecision: options.resolveDecision,
    body: buildCleanTaskStateBody(request),
    candidates,
    fallback,
    config,
    ...(combo.decisionProvider ? { decisionProvider: combo.decisionProvider } : {}),
    ...(decisionModel ? { decisionModel } : {}),
    ...(decisionModel && invokeModel ? { invokeModel } : {}),
    ...(effectiveTimeoutMs !== undefined ? { timeoutMs: effectiveTimeoutMs } : {}),
    ...(combo.decisionQuotaSignals !== undefined ? { decisionQuotaSignals: combo.decisionQuotaSignals } : {}),
    ...(combo.decisionTrustModelProfiles !== undefined ? { decisionTrustModelProfiles: combo.decisionTrustModelProfiles } : {}),
    signal,
    now,
  });

  const chosen = candidates.find(candidate => candidate.key === decision.targetKey) ?? first;
  const chosenEffort = isAgyOrchestratorModel(chosen.model)
    ? undefined
    : minimalKeys.has(chosen.key) ? "minimal"
    : (toAgyEffort(decision.effort) ?? toAgyEffort(chosen.reasoningEfforts[0]) ?? "medium");
  return {
    model: chosen.model,
    ...(chosenEffort ? { reasoningEffort: chosenEffort } : {}),
    decision,
  };
}
