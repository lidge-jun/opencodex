import { ANTIGRAVITY_EFFORT_WIRE_MAP, resolveAntigravityEffortWireModel } from "../providers/antigravity-models";
import { mapReasoningEffort } from "../reasoning-effort";
import type { OcxProviderConfig } from "../types";


export function maxOutputTokensForGoogleModel(modelId: string): number | undefined {
  const lower = modelId.toLowerCase().trim();
  if (lower.startsWith("gemini")) {
    // Pro tops out one token below the flash/other Gemini ceiling; both are documented values.
    return /(^|[-.])pro([-.]|$)/.test(lower) ? 65535 : 65536;
  }
  if (lower.startsWith("claude")) return 64000;
  if (lower.startsWith("gpt-oss")) return 32768;
  return undefined;
}

/** Some direct deployments serve current Flash models only under a "-tiered" wire id. */
const GEMINI_DIRECT_WIRE_RENAMES: Record<string, string> = {
  "gemini-3.7-flash": "gemini-3.7-flash-tiered",
  "gemini-3.6-flash": "gemini-3.6-flash-tiered",
};

export function resolveDirectGeminiWireModelId(modelId: string, applyRenames: boolean): string {
  if (!applyRenames) return modelId;
  return Object.hasOwn(GEMINI_DIRECT_WIRE_RENAMES, modelId)
    ? GEMINI_DIRECT_WIRE_RENAMES[modelId]!
    : modelId;
}

// Note: imagen-* models use a different API surface (prediction/image-generation
// schema) and must NOT be treated as responseModalities-capable Gemini models.
// Explicit allowlist only — never `/gemini/ && /image/` (resurrects media-gen IDs).
const IMAGE_CAPABLE_MODELS = new Set([
  "gemini-3.1-flash-image",
  "gemini-2.0-flash-preview-image-generation",
  "gemini-3-pro-image-preview",
]);

export function isImageCapableModel(modelId: string): boolean {
  return IMAGE_CAPABLE_MODELS.has(modelId);
}

type GoogleRow = Pick<OcxProviderConfig, "baseUrl" | "googleMode" | "directGeminiWireRenames"> & OcxProviderConfig;

export function googleWireTarget(provider: GoogleRow, modelId: string, effort: string | undefined, includeThoughts: boolean): { model: string; level?: string } {
  const mapped = mapReasoningEffort(provider, modelId, effort);
  if (provider.googleMode === "cloud-code-assist") {
    const { wireModelId, thinkingLevel } = resolveAntigravityEffortWireModel(modelId, mapped, provider.baseUrl, { includeThoughts });
    return { model: wireModelId, ...(thinkingLevel ? { level: thinkingLevel } : {}) };
  }
  return { model: resolveDirectGeminiWireModelId(modelId, provider.directGeminiWireRenames !== false), ...(mapped ? { level: mapped } : {}) };
}

const LEVELS = new Set(["minimal", "low", "medium", "high", "xhigh"]);

/** generateContent lowers or drops an unknown or higher level without an error. */
export function googleStatesEffort(provider: GoogleRow, modelId: string, effort: string): boolean {
  const { model, level } = googleWireTarget(provider, modelId, effort, false);
  if (provider.googleMode !== "cloud-code-assist") return level === effort && LEVELS.has(effort);
  if (level !== undefined) return level === effort;
  const named = Object.hasOwn(ANTIGRAVITY_EFFORT_WIRE_MAP, modelId) ? ANTIGRAVITY_EFFORT_WIRE_MAP[modelId]![effort] : undefined;
  return model === modelId + "-" + effort || model === named;
}
