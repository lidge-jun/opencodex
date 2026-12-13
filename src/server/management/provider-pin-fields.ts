import type { OcxProviderConfig } from "../../types";
import { mergeModelPinnedEfforts, modelPinnedEffortsConfigError, pinnedReasoningEffortConfigError } from "../../config/provider-validation";

// Moved unchanged out of provider-routes.ts, which sits at the 2,000-line file-size threshold.

/** Share pin merge/clear semantics between POST and the PATCH mask. */
export function applyProviderPinFields(
  next: OcxProviderConfig,
  patch: Record<string, unknown>,
  current: OcxProviderConfig | undefined,
): string | null {
  const scalarError = pinnedReasoningEffortConfigError(patch.pinnedReasoningEffort, true);
  const mapError = modelPinnedEffortsConfigError(patch.modelPinnedReasoningEfforts, "modelPinnedReasoningEfforts", true);
  if (scalarError || mapError) return scalarError ?? mapError;
  const scalar = Object.hasOwn(patch, "pinnedReasoningEffort")
    ? patch.pinnedReasoningEffort : current?.pinnedReasoningEffort;
  const map = Object.hasOwn(patch, "modelPinnedReasoningEfforts")
    ? mergeModelPinnedEfforts(current?.modelPinnedReasoningEfforts, patch.modelPinnedReasoningEfforts)
    : current?.modelPinnedReasoningEfforts;
  if (scalar === undefined || scalar === null || scalar === "") delete next.pinnedReasoningEffort;
  else next.pinnedReasoningEffort = scalar as string;
  if (map === undefined) delete next.modelPinnedReasoningEfforts;
  else next.modelPinnedReasoningEfforts = { ...map };
  return null;
}
