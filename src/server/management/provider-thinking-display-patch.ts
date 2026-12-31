import type { OcxProviderConfig } from "../../types";
import { thinkingDisplayConfigError } from "../../config/provider-validation";
import { isPlainRecord } from "./request-input";

type ThinkingDisplay = NonNullable<OcxProviderConfig["thinkingDisplay"]>;

export function applyThinkingDisplayPatchFields(
  next: OcxProviderConfig,
  rawBody: Record<string, unknown>,
): { error: string } | null {
  if (Object.hasOwn(rawBody, "thinkingDisplay")) {
    const value = rawBody.thinkingDisplay;
    if (value === null || value === "") {
      delete next.thinkingDisplay;
    } else {
      const error = thinkingDisplayConfigError(value);
      if (error) return { error };
      next.thinkingDisplay = value as ThinkingDisplay;
    }
  }
  if (Object.hasOwn(rawBody, "modelThinkingDisplay")) {
    const value = rawBody.modelThinkingDisplay;
    if (value === null) {
      delete next.modelThinkingDisplay;
    } else {
      if (!isPlainRecord(value)) return { error: "modelThinkingDisplay must be a plain object or null" };
      const merged = Object.assign(
        Object.create(null) as Record<string, ThinkingDisplay>,
        next.modelThinkingDisplay ?? {},
      );
      for (const [model, policy] of Object.entries(value as Record<string, unknown>)) {
        if (!model.trim()) return { error: "modelThinkingDisplay keys must be nonblank model ids" };
        if (policy === null) delete merged[model];
        else {
          const entryError = thinkingDisplayConfigError(policy, `modelThinkingDisplay.${JSON.stringify(model)}`);
          if (entryError) return { error: entryError };
          merged[model] = policy as ThinkingDisplay;
        }
      }
      if (Object.keys(merged).length > 0) next.modelThinkingDisplay = merged;
      else delete next.modelThinkingDisplay;
    }
  }
  return null;
}

