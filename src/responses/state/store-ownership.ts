/**
 * Which store the Responses state in memory belongs to.
 *
 * The snapshot path can be a symbolic link, or lie behind one, and the link can move while the proxy
 * runs. A save replaces a snapshot and removes its journal, so it may follow the link only to a place
 * where nothing gets lost: an empty one, or an exact copy of what this process has loaded or saved.
 */
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { getConfigDir } from "../../config";
import { spillHomeMoved } from "../spill-home";
import { responseSpillDirectory } from "../spill-store";
import { DELTA_JOURNAL_FILE_MAX_BYTES, deltaJournalPathsToRemove, snapshotBytesDigest } from "./delta-journal";

export interface OwnedStore {
  /** Where the snapshot path led when the store was loaded or last saved. */
  destination: string;
  /** SHA-256 of the snapshot there. Undefined when there was none, or one too large to load. */
  digest?: string;
  /** Hash of the journal there, usable or not, continued with every record this process appends. */
  journal?: Bun.CryptoHasher;
}

/**
 * Whether the config directory has moved to a place that lacks a spill file the entries or the snapshot
 * under way name, so a store saved there would name files that do not exist. A replaced file that only
 * waits for its deletion may be missing. `fileNames` gives null while spill jobs run, because the files
 * they are about to publish have no name yet.
 */
export function lacksSpillFiles(fileNames: () => ReadonlySet<string> | null): boolean {
  if (!spillHomeMoved()) return false;
  const needed = fileNames();
  if (!needed) return true;
  const directory = responseSpillDirectory(getConfigDir());
  return [...needed].some(name => !existsSync(join(directory, name)));
}

/** Whether a save to another destination would replace a snapshot or remove a journal this process does not know. */
export function holdsUnknownState(path: string, destination: string, owned: OwnedStore, snapshotMaxBytes: number): boolean {
  try {
    return !isKnownFile(destination, snapshotMaxBytes, bytes => snapshotBytesDigest(bytes) === owned.digest || isEmptySnapshot(bytes))
      || [...deltaJournalPathsToRemove(path)].some(journal => !isKnownFile(journal, DELTA_JOURNAL_FILE_MAX_BYTES,
        bytes => owned.journal !== undefined && snapshotBytesDigest(bytes) === owned.journal.copy().digest("hex")));
  } catch { return true; /* What cannot be read may hold anything. */ }
}

function isKnownFile(path: string, maxBytes: number, isKnown: (bytes: Buffer) => boolean): boolean {
  if (!lstatSync(path, { throwIfNoEntry: false })) return true;
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > maxBytes) return false;
  return stat.size === 0 || isKnown(readFileSync(path));
}

/** A snapshot without entries. Any other member may mean something, so it does not count as empty. */
function isEmptySnapshot(bytes: Buffer): boolean {
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")); } catch { return false; }
  if (value === null || typeof value !== "object" || Object.keys(value).sort().join() !== "states,version") return false;
  const { states } = value as { states: unknown };
  return Array.isArray(states) && states.length === 0;
}
