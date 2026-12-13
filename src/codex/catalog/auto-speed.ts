import type { OcxConfig } from "../../types";
import type { RawEntry } from "./parsing";

const AUTO = "auto";
const MARKER = "opencodex_auto_speed";
const ACCELERATED = new Set(["priority", "fast", "ultrafast"]);

/** Overlay the final picker rows. Undo only our own metadata on retained rows.
 * Existing Auto choices belong to their source.
 * The picker default never changes an explicit tier or an omitted field on the wire.
 */
export function applyAutoSpeed(entries: RawEntry[], config: Pick<OcxConfig, "autoSpeed">): void {
  for (const row of entries) {
    const previous = row[MARKER] as { added?: boolean; previous?: unknown } | undefined;
    if (previous && typeof previous === "object") {
      if (previous.added === true && Array.isArray(row.service_tiers)) {
        const retained = row.service_tiers.filter(t => t?.id !== AUTO);
        if (retained.length) row.service_tiers = retained;
        else delete row.service_tiers;
      }
      if (row.default_service_tier === AUTO && Object.hasOwn(previous, "previous")) {
        if (previous.previous === false) delete row.default_service_tier;
        else if (previous.previous === null || typeof previous.previous === "string") row.default_service_tier = previous.previous;
      }
      delete row[MARKER];
    }
    if (config.autoSpeed?.enabled !== true || !Array.isArray(row.service_tiers)
        || !row.service_tiers.some(t => ACCELERATED.has(t?.id))) continue;
    const added = !row.service_tiers.some(t => t?.id === AUTO);
    const setDefault = config.autoSpeed.defaultSpeed === "auto" && row.default_service_tier !== AUTO;
    if (!added && !setDefault) continue;
    row[MARKER] = { added, ...(setDefault ? { previous: row.default_service_tier === undefined ? false : row.default_service_tier } : {}) };
    if (added) row.service_tiers = [{
      id: AUTO, name: "Auto",
      description: "Use the fastest speed sustainable until quota resets. Use Standard without reliable subscription data.",
    }, ...row.service_tiers];
    if (setDefault) row.default_service_tier = AUTO;
  }
}
