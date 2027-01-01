import {
  currentAcpSelection, findAcpConfigSelector, matchAcpSelectValue, parseAcpConfigOptions, wireModelId,
} from "../acp-core/framing";

export interface VibeModel {
  id: string;
  value: string;
}

export function selectVibeModel(modelId: string, raw: unknown):
  | { target?: VibeModel; switchRequired: boolean }
  | { error: "vibe_acp_model_unproven" | "vibe_acp_model_not_offered" } {
  const requested = wireModelId(modelId);
  if (requested === "vibe" || requested === "mistral-vibe-cli") return { switchRequired: false };
  const found = findAcpConfigSelector(parseAcpConfigOptions(raw) ?? [], "model");
  if (!found.ok) return { error: "vibe_acp_model_unproven" };
  const match = matchAcpSelectValue(found.selector.values, [requested]);
  if (!match.ok) return { error: "vibe_acp_model_not_offered" };
  const target = { id: found.selector.id, value: match.value.value };
  return { target, switchRequired: currentAcpSelection(found.selector)?.value !== target.value };
}

export function confirmedVibeModel(target: VibeModel, raw: unknown): boolean {
  const found = findAcpConfigSelector(parseAcpConfigOptions(raw) ?? [], "model");
  return found.ok && found.selector.id === target.id && currentAcpSelection(found.selector)?.value === target.value;
}
