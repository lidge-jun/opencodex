import type { API } from "typescript/unstable/sync";
import { repoPath } from "./repo-root";
import { helperControlInventory } from "./update-helper-inventory";
import { rawMutationViolations, updateModuleFiles } from "./update-mutation-scanner";

/** What the update lint finds in this repository. Plain data, so that it can also come from another process. */
export function updateLintFindings(api: API) {
  const scanned = ["bin/ocx.mjs", ...updateModuleFiles()];
  const snapshot = api.updateSnapshot({ openFiles: scanned.map(file => repoPath(file)) });
  const failures: string[] = [];
  try {
    for (const file of scanned) {
      const source = snapshot.getDefaultProjectForFile(repoPath(file))!.program.getSourceFile(repoPath(file))!;
      failures.push(...rawMutationViolations(source, file).map(failure => file + ": " + failure));
    }
  } finally { snapshot.dispose(); }
  return { scanned, failures, inventory: helperControlInventory(api) };
}
export type UpdateLintFindings = ReturnType<typeof updateLintFindings>;
