import type { ModelPickerOrderMode, PickerOrderSettings, SavedModelPickerOrderMode } from "../../src/cli/model-picker-ordering";

export {
  customPickerRows, isModelPickerUsage, isPickerOrderSaved, isPickerOrderSettings, modelPickerOrder,
  normalizePickerIds, pickerIdentityCoverage,
  type ModelPickerOrderMode, type ModelPickerUsage, type PickerModelIdentity, type PickerOrderSaved, type PickerOrderSettings,
} from "../../src/cli/model-picker-ordering";

export function modelPickerOrderMode(
  _models: readonly string[], saved: readonly string[], mode?: SavedModelPickerOrderMode | null,
): ModelPickerOrderMode {
  // Existing complete/native orders are never silently replaced by a routed preset.
  if (saved.some(id => !id.includes("/"))) return "custom";
  if (mode === "alphabetical" || mode === "provider" || mode === "most-used") return mode;
  if (saved.length === 0) return "default";
  // A legacy array has no saved policy; even a matching sort may have been manually arranged.
  return "custom";
}

export function pickerSnapshotSignature(apiBase: string, generation: number, settings: PickerOrderSettings): string {
  return JSON.stringify([apiBase, generation, settings.pickerAvailable, settings.chosen ?? null,
    settings.pickerOrder, settings.pickerOrderMode]);
}

/** Drop semantics: remove first, re-find the target, then insert before it. */
export function movePickerBefore(order: readonly string[], source: string, target: string, fixed: readonly string[]): string[] {
  const next = [...order];
  if (source === target || fixed.includes(source) || fixed.includes(target)
    || !next.includes(source) || !next.includes(target)) return next;
  next.splice(next.indexOf(source), 1);
  next.splice(next.indexOf(target), 0, source);
  return next;
}

/** Keyboard semantics deliberately differ from dropping before the next row. */
export function stepPickerOrder(order: readonly string[], source: string, direction: -1 | 1, fixed: readonly string[]): string[] {
  const next = [...order], index = next.indexOf(source), target = index + direction;
  if (index < 0 || target < 0 || target >= next.length || fixed.includes(source) || fixed.includes(next[target]!)) return next;
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}
