/**
 * Helper for Antigravity Orchestrator model slugs, which expose no `thought_level`
 * selector in `agy acp` (confirmed on `agy 1.6.4`).
 */
const ORCHESTRATOR_MODEL_PATTERN = /^gemini-pro-orchestrator(?:-[a-z0-9.-]+)?$/i;

/** True when `modelId` (with optional `provider/` prefix) is an Antigravity Orchestrator slug. */
export function isAgyOrchestratorModel(modelId?: string): boolean {
  if (typeof modelId !== "string") return false;
  const trimmed = modelId.trim();
  if (!trimmed) return false;
  const base = trimmed.includes("/") ? trimmed.slice(trimmed.lastIndexOf("/") + 1) : trimmed;
  return ORCHESTRATOR_MODEL_PATTERN.test(base);
}
