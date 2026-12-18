import { nativeEffortClamp } from "../../codex/catalog/effort";
import { isPersistentReasoningEffort } from "../../reasoning-effort";

/** Adapt durable configuration updates to the destination model without modifying replay input. */
export function normalizePersistentHistory(body: unknown): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const record = body as Record<string, unknown>;
  if (typeof record.model !== "string" || !Array.isArray(record.input)) return body;
  const slug = record.model.slice(record.model.lastIndexOf("/") + 1);
  let changed = false;
  const input = record.input.map((item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const row = item as Record<string, unknown>;
    if (row.type !== "configuration_update" || !row.reasoning || typeof row.reasoning !== "object" || Array.isArray(row.reasoning)) return item;
    const reasoning = row.reasoning as Record<string, unknown>;
    if (!isPersistentReasoningEffort(reasoning.effort)) return item;
    const effort = nativeEffortClamp(slug, reasoning.effort);
    if (effort === null) return item;
    changed = true;
    return { ...row, reasoning: { ...reasoning, effort } };
  });
  return changed ? { ...record, input } : body;
}
