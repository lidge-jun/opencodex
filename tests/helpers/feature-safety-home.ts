/** A private OpenCodex home for kill-switch tests, with the file and the variable reset around each case. */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetFeatureKillSwitchesForTests, type FeatureId } from "../../src/features/kill-switches";
import { removeTreeWithRetry } from "./remove-tree";

let saved: { home: string | undefined; env: string | undefined; dir: string } | undefined;

export function openFeatureSafetyHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "ocx-feature-safety-"));
  saved = { home: process.env.OPENCODEX_HOME, env: process.env.OCX_DISABLE_FEATURES, dir };
  process.env.OPENCODEX_HOME = dir;
  delete process.env.OCX_DISABLE_FEATURES;
  resetFeatureKillSwitchesForTests();
  return dir;
}

export function closeFeatureSafetyHome(): void {
  if (!saved) return;
  for (const [key, value] of [["OPENCODEX_HOME", saved.home], ["OCX_DISABLE_FEATURES", saved.env]] as const) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  removeTreeWithRetry(saved.dir);
  saved = undefined;
  resetFeatureKillSwitchesForTests();
}

/** Write the file the way another process would. */
export function disableInFile(...ids: (FeatureId | string)[]): void {
  writeFileSync(join(process.env.OPENCODEX_HOME!, "feature-safety.json"), JSON.stringify({ version: 1, disabled: ids }));
}
