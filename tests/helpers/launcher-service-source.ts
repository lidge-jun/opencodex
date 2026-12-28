import { readFileSync } from "node:fs";
import { repoPath } from "./repo-root";

export const launcherServiceSource = readFileSync(repoPath("src/update/launcher-service-flow.mjs"), "utf8");

/** Extract a single nested function, keeping its dependencies injectable by the caller. */
export function launcherServiceFunction(name: string): string {
  const marker = `  function ${name}(`;
  const from = launcherServiceSource.indexOf(marker);
  const end = launcherServiceSource.indexOf("\n  }\n", from);
  if (from < 0 || from !== launcherServiceSource.lastIndexOf(marker) || end < from) {
    throw new Error(`launcher service function boundary changed: ${name}`);
  }
  return launcherServiceSource.slice(from, end + 5);
}
