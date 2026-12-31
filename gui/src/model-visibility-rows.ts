import { modelVisible, type ModelVisibilityTarget, type ProviderModelMap } from "./model-visibility";
import type { ModelRow } from "./pages/model-options";

export type VisibilityRow = Pick<ModelRow, "provider" | "id" | "namespaced" | "native">;

/** The persisted answer, before any optimistic draft. */
export function savedRowVisible(selected: ProviderModelMap, disabled: ReadonlySet<string>, row: VisibilityRow): boolean {
  return modelVisible(selected, row.provider, row.id, row.native === true, disabled.has(row.namespaced));
}

/** The PUT /api/model-visibility target for a row. */
export function rowVisibilityTarget(row: VisibilityRow): ModelVisibilityTarget {
  return { id: row.id, native: row.native === true };
}

/** The switch's accessible name: the identifier Codex shows, constant across states. */
export function rowVisibilityLabel(row: VisibilityRow): string {
  return row.native ? row.id : row.namespaced;
}

