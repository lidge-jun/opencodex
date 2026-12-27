/** Edits `feature-safety.json`. Reading it lives in kill-switches.ts, which every guarded path imports. */
import { atomicWriteFile } from "../config/atomic-write";
import { withConfigMutationLockSync } from "../config/mutation-lock";
import { featureSafetyPath, MAX_FILE_BYTES, readFeatureSafetyFile, type FeatureId } from "./kill-switches";

export interface FeatureSafetyEdit {
  changed: boolean;
  /** The previous file was damaged and has been replaced. The features it named were kept. */
  repaired: boolean;
}

/** Turn features off or on in the file. `OCX_DISABLE_FEATURES` still applies on top of the result. */
export function setFeaturesDisabled(ids: readonly FeatureId[], disabled: boolean): FeatureSafetyEdit {
  return withConfigMutationLockSync(() => {
    const file = readFeatureSafetyFile();
    if (file.status === "unreadable") {
      throw new Error("feature-safety.json cannot be read, so it was left alone. Fix its permissions, or set OCX_DISABLE_FEATURES and restart OpenCodex.");
    }
    const next = new Set(file.disabled);
    for (const id of ids) {
      if (disabled) next.add(id);
      else next.delete(id);
    }
    const repaired = file.status === "invalid";
    const changed = next.size !== file.disabled.size || [...next].some(id => !file.disabled.has(id));
    if (!changed && !repaired) return { changed, repaired };
    const content = { version: 1, disabled: [...[...next].sort(), ...file.unknown] };
    // The reader refuses a larger file, and then none of its switches would count.
    const text = [JSON.stringify(content, null, 2), JSON.stringify(content)].find(form => Buffer.byteLength(form) < MAX_FILE_BYTES);
    if (text === undefined) {
      throw new Error("feature-safety.json would become too large to read, so it was left alone. Remove the unknown names from it and try again.");
    }
    atomicWriteFile(featureSafetyPath(), text + "\n");
    return { changed, repaired };
  });
}
