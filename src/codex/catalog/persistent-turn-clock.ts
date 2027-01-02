import { codexVersionSupportsPersistent, UNCLAMPABLE_REASONING_EFFORTS } from "../runtime";
import { PERSISTENT_DEFAULT_EFFORT } from "../../config/provider-persistent";
import type { RawEntry } from "./parsing";
import { clearProviderPersistentLevel, hasProviderPersistentLevel, providerPersistentBaseEffort } from "./persistent-reasoning";

/** A Codex without a turn clock may still accept the level name. */
export function lacksPersistentClock(entry: RawEntry, version: string | null): boolean {
  return hasProviderPersistentLevel(entry) && !codexVersionSupportsPersistent(version);
}

export function persistentClockCompatibility(models: readonly RawEntry[], version: string | null) {
  const affected = models.filter(entry => lacksPersistentClock(entry, version));
  return {
    compatible: !affected.length,
    unsupportedEfforts: affected.length ? ["persistent"] : [],
    affectedModels: affected.map(entry => String(entry.slug)),
  };
}

export function withdrawUnprovenPersistentLevel(entry: RawEntry, supported: ReadonlySet<string> | null, version: string | null): boolean {
  if (!hasProviderPersistentLevel(entry)) return false;
  const base = providerPersistentBaseEffort(entry);
  const proven = base && codexVersionSupportsPersistent(version) && (!supported || (supported.has("persistent")
    && (supported.has(base) || base === PERSISTENT_DEFAULT_EFFORT || UNCLAMPABLE_REASONING_EFFORTS.has(base))));
  if (!proven) clearProviderPersistentLevel(entry);
  return true;
}
