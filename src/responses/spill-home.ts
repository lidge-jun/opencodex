/**
 * The directory whose spill files belong to the Responses state in memory.
 *
 * The config directory can be a link that moves while the proxy runs. Spill files are read, written and
 * deleted by name, and a copy of a store has files with the same names. So the process stays with the
 * directory its store was loaded from until a save has moved the store.
 */
import { realpathSync, statSync } from "node:fs";
import { getConfigDir } from "../config";
import { writeDestination } from "../lib/write-destination";

interface PinnedHome {
  /** The config directory as configured. Another one, as in tests, is not a link that moved. */
  configured: string;
  destination: string;
  identity?: string;
}

let pinned: PinnedHome | null = null;
/** Spill files written since the last save began, which no snapshot or journal names yet. */
const unsaved = new Set<string>();

export function noteUnsavedSpill(fileName: string): void { unsaved.add(fileName); }
export function isUnsavedSpill(fileName: string): boolean { return unsaved.has(fileName); }
export function forgetUnsavedSpill(fileName: string): void { unsaved.delete(fileName); }
/** Called right before a save publishes something that may name any spill file there is. */
export function forgetUnsavedSpills(): void { unsaved.clear(); }

/**
 * What a directory keeps when it is renamed. The time of its creation tells it from a later one that got
 * the same inode. Undefined where the system numbers no files.
 */
function directoryIdentity(path: string): string | undefined {
  try {
    const stat = statSync(path, { bigint: true });
    return stat.ino === 0n ? undefined : [stat.dev, stat.ino, stat.birthtimeNs].join(":");
  } catch { return undefined; }
}

/** The state in memory belongs to the directory the config path leads to now. */
export function pinSpillHome(): void {
  const configured = getConfigDir();
  pinned = { configured, destination: writeDestination(configured), identity: directoryIdentity(configured) };
}

export function unpinSpillHome(): void {
  pinned = null;
  unsaved.clear();
}

/** Whether the config path leads to another directory than the one the state belongs to. */
export function spillHomeMoved(): boolean {
  if (pinned === null || pinned.configured !== getConfigDir()) return false;
  if (writeDestination(pinned.configured) === pinned.destination) return false;
  return pinned.identity === undefined || directoryIdentity(pinned.configured) !== pinned.identity;
}

/** Whether the directory the state belongs to is not where it was, so a missing spill file may come back with it. */
export function spillHomeGone(): boolean {
  if (pinned === null || pinned.configured !== getConfigDir()) return false;
  const identity = directoryIdentity(spillHome());
  return identity === undefined || (pinned.identity !== undefined && identity !== pinned.identity);
}

/**
 * Where a new spill file goes, without links, because the link can move while the file is written. Throws
 * when a link leads elsewhere and the directory of the state is gone, so that none is created anew.
 */
export function writableSpillHome(): string {
  if (pinned === null || pinned.configured !== getConfigDir()) return getConfigDir();
  if (spillHomeMoved() && spillHomeGone()) throw new Error("The directory of the Responses state is gone");
  const home = spillHome();
  // A link to nothing stays as it is, so that creating a directory there fails.
  try { return realpathSync.native(home); } catch { return home; }
}

export function spillHome(): string {
  return pinned !== null && spillHomeMoved() ? pinned.destination : getConfigDir();
}
