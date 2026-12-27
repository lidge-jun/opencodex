/** Reads of a native/goat2 tree that check, add, import and export share. */
import { type Entry, type FamilyIndex, type Git, withFamilyIndex } from "./git";
import {
  CARGO_LOCK, CARGO_TOML, FAMILY_DIR, FamilyError, LOCK_FILE, PATCH_DIR, PATCH_KEEP, PRIVACY_ALLOW, PROVENANCE,
  isTable, isWithin, parseLock, sha256, type FamilyLock, type TomlTable,
} from "./lock";
import { outsideReferences } from "./rust-source";
import { parseManifest } from "./workspace";

/** Written by the scripts. family.lock pins them by content. */
export const LOCAL_FILES = [CARGO_LOCK, PROVENANCE, PRIVACY_ALLOW] as const;
/** Every workspace has these at its root, so a crate that opens one of them finds it. */
const ROOT_FILES = new Set<string>([CARGO_TOML, CARGO_LOCK, "LICENSE", "NOTICE"]);

export const isVerbatim = (path: string, lock: Pick<FamilyLock, "trees" | "files">): boolean =>
  lock.trees.some(tree => isWithin(path, tree.path)) || lock.files.some(file => file.path === path);
export const patchPath = (name: string): string => PATCH_DIR + "/" + name;

export function readLock(git: Git, tree: string): FamilyLock {
  const bytes = git.blobOrNull(tree + ":" + LOCK_FILE);
  if (!bytes) throw new FamilyError(FAMILY_DIR + "/" + LOCK_FILE + " is missing");
  return parseLock(bytes.toString());
}

/** Reads one pending patch and compares it with the lock. */
export function readPatch(git: Git, tree: string, pending: { patch: string; sha256: string }): Buffer {
  const bytes = git.blobOrNull(tree + ":" + patchPath(pending.patch));
  if (!bytes) throw new FamilyError(patchPath(pending.patch) + " is recorded and missing");
  if (sha256(bytes) !== pending.sha256) throw new FamilyError(patchPath(pending.patch) + " does not have the recorded SHA-256");
  return bytes;
}

/** Takes the pending patches off again, the newest first. The result holds upstream's bytes. */
export function reversePending(git: Git, index: FamilyIndex, tree: string, lock: FamilyLock): void {
  for (const pending of [...lock.pending].reverse()) {
    const result = index.apply(readPatch(git, tree, pending), { reverse: true });
    if (!result.ok) throw new FamilyError(patchPath(pending.patch) + " cannot be taken off the current files: " + result.stderr);
  }
}

export function crateManifests(git: Git, tree: string, lock: Pick<FamilyLock, "trees">): Map<string, TomlTable> {
  const found = new Map<string, TomlTable>();
  for (const { path } of lock.trees) {
    const bytes = git.blobOrNull(tree + ":" + path + "/" + CARGO_TOML);
    const manifest = bytes ? parseManifest(path + "/" + CARGO_TOML, bytes) : null;
    if (manifest && isTable(manifest.package)) found.set(path, manifest);
  }
  return found;
}

export function rustSources(git: Git, entries: readonly Entry[], dir: string): Map<string, string> {
  const files = entries.filter(entry => entry.path.endsWith(".rs") && isWithin(entry.path, dir));
  const blobs = git.blobs(files.map(entry => entry.sha));
  return new Map(files.map(entry => [entry.path, blobs.get(entry.sha)!.toString()]));
}

/** Files outside a crate that it reads and native/goat2 does not have. upstream lists every upstream path. */
export function missingReferences(git: Git, tree: string, lock: Pick<FamilyLock, "trees" | "files">, upstream: ReadonlySet<string>): { missing: string[]; notes: string[] } {
  const entries = git.entries(tree);
  const missing: string[] = [];
  const notes: string[] = [];
  for (const crate of crateManifests(git, tree, lock).keys()) {
    const { required, unclear } = outsideReferences(crate, rustSources(git, entries, crate), path => upstream.has(path));
    for (const { path, from } of required) {
      if (isVerbatim(path, lock) || ROOT_FILES.has(path)) continue;
      missing.push(from + " reads " + path + (upstream.has(path) ? ", which is not imported (add --with " + path + ")" : ", which the upstream commit does not have"));
    }
    for (const file of unclear) notes.push(file + " includes a file whose name is put together elsewhere. Check that native/goat2 has it");
  }
  return { missing, notes };
}

/** The tree with nothing but the unpatched upstream files. */
export async function pristineTree(git: Git, tree: string, lock: FamilyLock): Promise<string> {
  return withFamilyIndex(git, tree, index => {
    reversePending(git, index, tree, lock);
    index.remove(git.entries(index.tree()).map(entry => entry.path).filter(path => !isVerbatim(path, lock)));
    return index.tree();
  });
}

export function pinnedProblems(git: Git, tree: string, lock: Pick<FamilyLock, "trees" | "files">): string[] {
  const problems: string[] = [];
  for (const { path, sha } of [...lock.trees, ...lock.files]) {
    const actual = git.resolve(tree + ":" + path);
    if (actual === null) problems.push(path + " is recorded and missing");
    else if (actual !== sha) {
      // A clone that has the import commit also has the recorded tree, so the changed files can be named.
      const files = git.type(sha) === "tree" ? git.changedPaths(sha, actual).map(file => path + "/" + file) : [];
      problems.push(path + " differs from the upstream commit without a pending patch" + (files.length ? ": " + files.join(", ") : ""));
    }
  }
  return problems;
}
export { PATCH_KEEP };
