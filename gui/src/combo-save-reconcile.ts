import { draftEquals, type ComboItem } from "./combo-workspace-data";
import type { ModelOption } from "./components/combo-workspace-types";

export const CONFIG_BOOKKEEPING_WARNING = "config_bookkeeping_failed";

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function isPublishedComboSaveResponse(value: unknown): boolean {
  return record(value)?.published === true;
}

/** A refusal names its reason. A 409 without a readable answer may as well stand for a write that took effect. */
export function isUnreadableConflict(status: number, value: unknown): boolean {
  return status === 409 && record(value) === null;
}

/** The proxy refused the write, because the combos were verified after it was sent. */
export function isExpiredComboWrite(value: unknown): boolean {
  return record(value)?.code === "combo_write_expired";
}

/** The proxy refused the write, because the combo is not the one the page showed any more. */
export function isStaleComboWrite(value: unknown): boolean {
  return isExpiredComboWrite(value) || record(value)?.code === "combo_revision_conflict";
}

function normalizeSerializedCombo(item: ComboItem): ComboItem {
  return {
    ...item,
    id: item.id.trim(),
    // The server trims the description, and drops "force" when there is no effort to force.
    ...(item.description ? { description: item.description.trim() || null } : {}),
    defaultEffortMode: item.defaultEffort === null ? undefined : item.defaultEffortMode,
    decisionModel: item.decisionModel?.trim() || undefined,
    targets: item.targets.map(target => ({
      ...target,
      provider: target.provider.trim(),
      model: target.model.trim(),
      modelProfile: target.modelProfile?.trim() || undefined,
    })),
  };
}

/**
 * Find the live row that can safely replace a failed draft. The quota signal is the
 * privacy-sensitive state this reconciliation must prove before claiming the save took effect.
 */
export function reconciledComboFromLive(
  requested: ComboItem,
  live: readonly ComboItem[],
  renameFrom?: string,
): ComboItem | undefined {
  if (renameFrom && live.some(candidate => candidate.id === renameFrom)) return undefined;
  const saved = live.find(candidate => candidate.id === requested.id);
  if (!saved) return undefined;
  const weighted = requested.strategy === "round-robin" || requested.strategy === "random";
  const effective = {
    ...requested,
    stickyLimit: requested.strategy === "round-robin" ? requested.stickyLimit : 1,
    targets: requested.targets.map(target => weighted
      ? target
      : { ...target, weight: undefined }),
  };
  return draftEquals(normalizeSerializedCombo(effective), saved) ? saved : undefined;
}

export function reconciledDeleteFromLive(id: string, live: readonly ComboItem[]): boolean {
  return !live.some(candidate => candidate.id === id);
}

export function comboSidecarEnrollmentReconciled(
  required: readonly { provider: string; model: string }[],
  models: readonly ModelOption[],
  alreadyCovered: ReadonlySet<string> = new Set(),
): boolean {
  return required.every(target => models.some(model => model.provider === target.provider
    && model.id === target.model
    && model.visionSidecarConsumer === true
    && (alreadyCovered.has(`${target.provider}/${target.model}`)
      || (model.inputModalitiesDeclared?.length === 1 && model.inputModalitiesDeclared[0] === "text"))));
}
