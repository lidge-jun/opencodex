import { readWorkflowBudgetConfig } from "../config/schema/workflow-budget";
import type { OcxConfig } from "../types";
import { DEFAULT_WORKFLOW_BUDGET_POLICY, type WorkflowBudgetPolicy } from "./workflow-budget";

let boundConfig: Pick<OcxConfig, "workflowBudget"> | null = null;

export function bindWorkflowBudgetConfig(config: Pick<OcxConfig, "workflowBudget"> | null): void {
  boundConfig = config;
}

export function resolveWorkflowBudgetPolicy(config: Pick<OcxConfig, "workflowBudget">): WorkflowBudgetPolicy {
  const overrides = readWorkflowBudgetConfig(config);
  return {
    ...DEFAULT_WORKFLOW_BUDGET_POLICY,
    ...(overrides.maxConcurrentChildren !== undefined ? { maxConcurrentChildren: overrides.maxConcurrentChildren } : {}),
    ...(overrides.maxPhysicalSends !== undefined ? { maxPhysicalSends: overrides.maxPhysicalSends } : {}),
    ...(overrides.maxDistinctChildren !== undefined ? { maxDistinctChildren: overrides.maxDistinctChildren } : {}),
  };
}

/** Policy for the next admission or ceiling check; an unset block is the module default itself. */
export function currentWorkflowBudgetPolicy(): WorkflowBudgetPolicy {
  return boundConfig?.workflowBudget === undefined
    ? DEFAULT_WORKFLOW_BUDGET_POLICY
    : resolveWorkflowBudgetPolicy(boundConfig);
}
