import { lstatSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/**
 * Remove the private copies a dead process left beside `target`: atomicWriteFile names them
 * "<file>.ocx.<pid>.<n>.tmp". They hold the whole file, credentials included. The caller knows that `pid` is the process
 * that was writing this file and that it is gone.
 */
export function removeAtomicLeftovers(target: string, pid: number): void {
  if (pid === process.pid) return;
  const prefix = `${basename(target)}.ocx.${pid}.`;
  let names: string[];
  try { names = readdirSync(dirname(target)); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(".tmp")) continue;
    const path = join(dirname(target), name);
    try {
      if (lstatSync(path).isFile()) rmSync(path, { force: true });
    } catch (error) {
      console.warn(`[opencodex] could not remove ${path}, a leftover copy of ${basename(target)}: ${String(error)}`);
    }
  }
}
