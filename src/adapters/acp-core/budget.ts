import { modelRecordValue } from "../../reasoning-effort";
import { modelIdWithoutBracketSuffix } from "../../lib/model-suffix";
import type { OcxProviderConfig } from "../../types";

export function resolveAcpPromptBudgetBytes(
  provider: Pick<OcxProviderConfig, "modelContextWindows" | "contextWindow">,
  modelId: string,
): number {
  const configured = process.env.OPENCODEX_ACP_MAX_PROMPT_BYTES?.trim();
  if (configured && /^[1-9]\d*$/.test(configured)) {
    return Math.max(64 * 1024, Math.min(2 * 1024 * 1024, Number(configured)));
  }
  const wire = modelId.slice(modelId.lastIndexOf("/") + 1);
  const base = modelIdWithoutBracketSuffix(wire);
  const context = modelRecordValue(provider.modelContextWindows, modelId)
    ?? modelRecordValue(provider.modelContextWindows, wire)
    ?? (/\[1m\]$/i.test(modelId) ? 1_000_000 : modelRecordValue(provider.modelContextWindows, base))
    ?? provider.contextWindow;
  if (!context || !Number.isFinite(context) || context <= 200_000) return 256 * 1024;
  return Math.min(1024 * 1024, Math.floor((256 + 768 * (context - 200_000) / 300_000) * 1024));
}
