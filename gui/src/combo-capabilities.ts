import type { ComboItem, ComboTarget } from "./combo-workspace-data";
import type { ModelOption } from "./components/combo-workspace-types";

type ComboImageMemberKind = "vision" | "sidecar" | "blocked" | "missing";

function imageMemberKind(target: ComboTarget, models: ModelOption[]): ComboImageMemberKind {
  const provider = target.provider.trim();
  const modelId = target.model.trim();
  if (!provider || !modelId) return "missing";
  const model = models.find((row) => row.provider === provider && row.id === modelId);
  if (!model) return "missing";
  if (model.visionSidecarConsumer === true) return "sidecar";
  const declared = model.inputModalitiesDeclared ?? model.inputModalities;
  if (!declared || declared.length === 0) return "blocked";
  if (declared.includes("image")) return "vision";
  return declared.includes("text") ? "sidecar" : "blocked";
}

/** A union needs just one image-capable member. An intersection needs every member. */
export function comboImagesSupported(
  targets: ComboTarget[], models: ModelOption[], policy?: ComboItem["capabilityPolicy"],
): boolean {
  const supportsImages = (target: ComboTarget) => {
    const kind = imageMemberKind(target, models);
    return kind === "vision" || kind === "sidecar";
  };
  return policy === "union" ? targets.some(supportsImages) : targets.length > 0 && targets.every(supportsImages);
}

export function comboVisionSidecarTargets(
  targets: ComboTarget[],
  models: ModelOption[],
  policy?: ComboItem["capabilityPolicy"],
): Array<{ provider: string; model: string }> {
  if (!comboImagesSupported(targets, models, policy)) return [];
  const seen = new Set<string>();
  const out: Array<{ provider: string; model: string }> = [];
  for (const target of targets) {
    if (imageMemberKind(target, models) !== "sidecar") continue;
    const provider = target.provider.trim();
    const model = target.model.trim();
    const key = `${provider}/${model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ provider, model });
  }
  return out;
}

export function comboImageBlockedTargets(
  targets: ComboTarget[],
  models: ModelOption[],
): Array<{ provider: string; model: string }> {
  return targets
    .filter((target) => imageMemberKind(target, models) === "blocked")
    .map((target) => ({ provider: target.provider.trim(), model: target.model.trim() }));
}
