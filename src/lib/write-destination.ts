import { readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, sep } from "node:path";

/** The real path of a directory. What does not exist keeps its name below the nearest parent that does. */
export function realDirectory(path: string): string {
  try { return realpathSync.native(path); }
  catch {
    const parent = dirname(path);
    return parent === path ? path : join(realDirectory(parent), basename(path));
  }
}

/**
 * Where writing to a path ends up, through links and also when nothing is there. The system resolves
 * each path (`native`), because ".." after a linked directory does not lead back along the text.
 */
export function writeDestination(path: string, links = 40): string {
  try { return realpathSync.native(path); } catch { /* missing, or a link to a missing file */ }
  const directory = realDirectory(dirname(path));
  let next: string | undefined;
  try { next = readlinkSync(path); } catch { /* not a link */ }
  if (next === undefined || links === 0) return join(directory, basename(path));
  return writeDestination(isAbsolute(next) ? next : directory + sep + next, links - 1);
}
