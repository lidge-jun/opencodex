import { statSync, writeFileSync } from "node:fs";

/**
 * Replaces the content of a file in place and returns once its modification time has moved.
 *
 * File systems keep times in steps: a few milliseconds on Linux, a second or two on some disks. A
 * rewrite of the same length within one step leaves size, file id and times as they were, so nothing
 * that watches those can see it. A test that expects the rewrite to be noticed has to leave the step.
 */
export function rewriteInPlace(path: string, content: string): void {
  const modified = (): bigint => statSync(path, { bigint: true }).mtimeNs;
  const before = modified();
  const deadline = Date.now() + 5_000;
  for (writeFileSync(path, content); modified() === before; writeFileSync(path, content)) {
    if (Date.now() > deadline) throw new Error("the modification time of " + path + " does not move");
    Bun.sleepSync(1);
  }
}
