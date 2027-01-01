/** Turns unpatched upstream files into a finished native/goat2 tree. add and import end here. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { privacyAllowText, scanText, shouldScan, type PrivacyAllow } from "../privacy-scan";
import { withFamilyIndex, type Entry, type FamilyIndex, type Git } from "./git";
import {
  CARGO_LOCK, CARGO_TOML, FAMILY_DIR, FamilyError, LICENSE, LOCK_FILE, NOTICE, PATCH_KEEP, PRIVACY_ALLOW, PROVENANCE,
  PROVENANCE_SOURCE, serializeLock, sha256, type FamilyLock, type Pending,
} from "./lock";
import { filterProvenance, isLicenseText, requiredLicenses } from "./provenance";
import { FAMILY_CLIPPY, FAMILY_CLIPPY_TEXT, LOCAL_FILES, crateManifests, isVerbatim, missingReferences, patchPath, pinnedProblems, upstreamPaths } from "./tree";
import { parseManifest, renderWorkspace, selectWorkspace, workspaceProblems } from "./workspace";

/** Makes Cargo.lock for a tree. seed is a lockfile whose versions are kept where they still apply. */
export type Lockfile = (git: Git, tree: string, seed: Buffer) => Buffer;
export interface PendingPatch { pending: Pending; bytes: Buffer }
export interface Assembled { tree: string; lock: FamilyLock; dropped: string[]; notes: string[] }

/** Lets Cargo remove what the imported crates do not use. This can read the registry. */
export const cargoLockfile: Lockfile = (git, tree, seed) => {
  const directory = mkdtempSync(join(tmpdir(), "ocx-family-lock-"));
  try {
    const entries = git.entries(tree);
    const blobs = git.blobs(entries.map(entry => entry.sha));
    for (const entry of entries) {
      mkdirSync(dirname(join(directory, entry.path)), { recursive: true });
      writeFileSync(join(directory, entry.path), blobs.get(entry.sha)!);
    }
    writeFileSync(join(directory, CARGO_LOCK), seed);
    const cargo = Bun.which("cargo");
    if (!cargo) throw new FamilyError("cargo is needed to write " + FAMILY_DIR + "/" + CARGO_LOCK);
    const result = Bun.spawnSync([cargo, "metadata", "--format-version", "1", "--manifest-path", join(directory, CARGO_TOML)], { cwd: directory, stdout: "ignore", stderr: "pipe" });
    if (!result.success) throw new FamilyError("cargo could not resolve the imported crates:\n" + result.stderr.toString().trim());
    return readFileSync(join(directory, CARGO_LOCK));
  } finally { rmSync(directory, { recursive: true, force: true }); }
};

/** Copies files out of the upstream clone with git archive and proves that they are the recorded bytes. */
export function importFiles(git: Git, cache: Git, commit: string, paths: readonly string[], index: FamilyIndex): void {
  if (!paths.length) return;
  for (const path of paths) if (cache.type(commit + ":" + path) === null) throw new FamilyError("the upstream commit has no " + path);
  const entries = cache.entries(commit, [...paths]);
  const special = entries.filter(entry => entry.type !== "blob" || !entry.mode.startsWith("100"));
  if (special.length) throw new FamilyError("links and submodules are not supported: " + special.map(entry => entry.path).join(", "));
  const directory = mkdtempSync(join(tmpdir(), "ocx-family-files-"));
  try {
    const tar = cache.run(["archive", "--format=tar", commit, "--", ...paths]).stdout;
    const unpacked = Bun.spawnSync(["tar", "-xf", "-"], { cwd: directory, stdin: tar, stdout: "ignore", stderr: "pipe" });
    if (!unpacked.success) throw new FamilyError("tar could not unpack the upstream files: " + unpacked.stderr.toString().trim());
    for (const entry of entries) {
      const file = join(directory, entry.path);
      // git archive follows the upstream attributes: it can change line endings or leave a file out.
      const exact = existsSync(file) && git.writeBlob(readFileSync(file)) === entry.sha;
      if (!exact && git.writeBlob(cache.blob(entry.sha)) !== entry.sha) throw new FamilyError(entry.path + " changed while it was copied");
    }
    index.set(entries);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

/** One file of a patch. A change of the mode alone has no sha, and its header is all there is of it. */
interface PatchFile { path: string; sha: string | null; oldMode?: string; newMode?: string; text: string }
/** Splits a patch by file, or null when a file name is quoted. No line of a hunk starts with "diff --git", and a lone \r ends no line. */
function patchFiles(patch: Buffer): PatchFile[] | null {
  const files = patch.toString("latin1").split(/(?<![^\n])(?=diff --git )/).filter(Boolean).map((text): PatchFile | null => {
    const match = /^diff --git a\/(.+) b\/\1\n((?:(?:old|new|deleted) [^\n]*\n)*)(?:index [0-9a-f]+\.\.([0-9a-f]+))?/.exec(text);
    if (!match) return null;
    const mode = (name: string): string | undefined => new RegExp("^" + name + " (\\d+)$", "m").exec(match[2]!)?.[1];
    return { path: match[1]!, sha: match[3] ?? null, oldMode: mode("old mode"), newMode: mode("new(?: file)? mode"), text };
  });
  return files.length && files.every(file => file !== null) ? files as PatchFile[] : null;
}

/**
 * Whether a file already is exactly what the patch makes of it. git cannot merge an added or deleted file that
 * upstream has added or deleted as well, so such files are left out of the merge.
 */
function isDone(entries: ReadonlyMap<string, Entry>, { path, sha, newMode }: PatchFile): boolean {
  const entry = entries.get(path);
  if (sha !== null && /^0+$/.test(sha)) return !entry;
  return entry !== undefined && (sha === null || entry.sha === sha) && (newMode === undefined || newMode === entry.mode);
}

/** Merges the files of a patch, or all of it when files is null. A change of the mode alone has no content that git could merge. */
function mergePatch(index: FamilyIndex, bytes: Buffer, files: readonly PatchFile[] | null, entries: ReadonlyMap<string, Entry>): { ok: boolean; stderr: string } {
  const modes = (files ?? []).filter(file => file.sha === null);
  const rest = files ? Buffer.from(files.filter(file => file.sha !== null).map(file => file.text).join(""), "latin1") : bytes;
  const result = index.apply(rest, { threeWay: true });
  // Without the merge base git falls back to a plain apply, which searches for a similar place.
  if (!result.ok || /lacks the necessary blob/i.test(result.stderr)) return { ok: false, stderr: result.stderr };
  for (const { path, oldMode, newMode } of modes) {
    const entry = entries.get(path);
    if (!entry || !newMode || (entry.mode !== oldMode && entry.mode !== newMode)) return { ok: false, stderr: path + " has no file mode that the patch can change" };
    index.set([{ path, mode: newMode, sha: entry.sha }]);
  }
  return result;
}

/**
 * Puts the pending patches back in order. One is dropped only when upstream has its exact result, or when
 * merging it changes nothing. That a patch applies in reverse proves nothing: it can match a similar place.
 */
function applyPending(git: Git, index: FamilyIndex, patches: readonly PendingPatch[]): { kept: PendingPatch[]; dropped: string[] } {
  const kept: PendingPatch[] = [];
  const dropped: string[] = [];
  for (const { pending, bytes } of patches) {
    const before = index.tree();
    const all = patchFiles(bytes);
    const entries = new Map(git.entries(before).map(entry => [entry.path, entry]));
    const files = all?.filter(file => !isDone(entries, file)) ?? null;
    if (files?.length === 0) { dropped.push(pending.patch); continue; }
    const result = mergePatch(index, bytes, files, entries);
    if (!result.ok) {
      throw new FamilyError([
        patchPath(pending.patch) + " conflicts with the new upstream files. Nothing was changed here.",
        result.stderr.split("\n").map(line => "  " + line).join("\n"),
        "Settle the conflict upstream, or take the patch out and write it again with family:export.",
      ].join("\n"));
    }
    const after = index.tree();
    if (after === before) { dropped.push(pending.patch); continue; }
    const rewritten = git.diffTrees(before, after);
    kept.push({ pending: { ...pending, sha256: sha256(rewritten) }, bytes: rewritten });
  }
  return { kept, dropped };
}

/** The hashes of what the privacy scan finds in the files of a native/goat2 tree. */
export function privacyValues(git: Git, tree: string): PrivacyAllow {
  const entries = git.entries(tree).filter(entry => shouldScan(FAMILY_DIR + "/" + entry.path));
  const blobs = git.blobs(entries.map(entry => entry.sha));
  const found = new Map<string, Set<string>>();
  for (const entry of entries) {
    const path = FAMILY_DIR + "/" + entry.path;
    const values = scanText(path, blobs.get(entry.sha)!.toString(), new Map()).map(finding => sha256(finding.value));
    if (values.length) found.set(path, new Set(values));
  }
  return found;
}

export interface AssembleInput {
  git: Git;
  cache: Git;
  /** The new state of the lock. Its object IDs are filled in here. */
  lock: FamilyLock;
  /** The unpatched upstream files without license texts that became necessary since. */
  pristine: string;
  patches: readonly PendingPatch[];
  /** The current privacy-allow.json, or null to start with an empty one. */
  privacyAllow: Buffer | null;
  /** Rewrites privacy-allow.json from what the scan finds now. The person who passes it has looked. */
  acceptPrivacyValues: boolean;
  lockfile: Lockfile;
}

export async function assemble(input: AssembleInput): Promise<Assembled> {
  const { git, cache } = input;
  const commit = input.lock.upstream.commit;
  const upstream = upstreamPaths(cache.entries(commit).map(entry => entry.path));
  const provenanceBytes = cache.blob(commit + ":" + PROVENANCE_SOURCE);
  return withFamilyIndex(git, input.pristine, index => {
    const notice = cache.blob(commit + ":" + NOTICE).toString();
    const baseFiles = input.lock.files.filter(file => !isLicenseText(file.path));
    const provenance = filterProvenance(provenanceBytes.toString(), { ...input.lock, files: baseFiles });
    const licenses = requiredLicenses([notice, provenance], path => upstream.has(path));
    index.remove(git.entries(index.tree()).map(entry => entry.path).filter(isLicenseText));
    importFiles(git, cache, commit, licenses, index);
    const pin = (path: string) => ({ path, sha: cache.resolve(commit + ":" + path) ?? (() => { throw new FamilyError("upstream no longer has " + path); })() });
    const lock: FamilyLock = {
      ...input.lock,
      trees: input.lock.trees.map(tree => pin(tree.path)),
      files: [...baseFiles.map(file => file.path), ...licenses].map(pin),
      provenance: pin(PROVENANCE_SOURCE),
    };
    const clean = index.tree();
    const mismatches = pinnedProblems(git, clean, lock);
    const extra = git.entries(clean).map(entry => entry.path).filter(path => !isVerbatim(path, lock));
    if (mismatches.length || extra.length) throw new FamilyError("the result is not what upstream has:\n  " + [...mismatches, ...extra].join("\n  "));
    // family.lock has no modes. The ID of a folder covers those of its files, and the ID of a file does not.
    const executable = git.entries(clean).filter(entry => entry.mode !== "100644" && lock.files.some(file => file.path === entry.path)).map(entry => entry.path);
    if (executable.length) throw new FamilyError("a single file cannot be imported with the executable bit. Import its folder: " + executable.join(", "));
    if (!lock.files.some(file => file.path === LICENSE)) throw new FamilyError(LICENSE + " is not recorded");

    const { missing, notes } = missingReferences(git, clean, lock, upstream);
    if (missing.length) throw new FamilyError("the crates read files that native/goat2 would not have:\n  " + missing.join("\n  "));

    const { kept, dropped } = applyPending(git, index, input.patches);
    lock.pending = kept.map(item => item.pending);
    const manifests = crateManifests(git, index.tree(), lock);
    lock.workspace = selectWorkspace(parseManifest(CARGO_TOML, cache.blob(commit + ":" + CARGO_TOML)), manifests);
    const unresolved = workspaceProblems(lock, manifests);
    if (unresolved.length) throw new FamilyError(unresolved.join("\n"));

    index.put(CARGO_TOML, renderWorkspace(lock, manifests));
    index.put(FAMILY_CLIPPY, FAMILY_CLIPPY_TEXT);
    index.put(CARGO_LOCK, input.lockfile(git, index.tree(), cache.blob(commit + ":" + CARGO_LOCK)));
    index.put(PROVENANCE, provenance);
    index.put(PATCH_KEEP, "");
    for (const { pending, bytes } of kept) index.put(patchPath(pending.patch), bytes);
    index.put(PRIVACY_ALLOW, input.acceptPrivacyValues ? privacyAllowText(privacyValues(git, index.tree())) : input.privacyAllow ?? privacyAllowText(new Map()));
    lock.local = LOCAL_FILES.map(path => ({ path, sha: git.resolve(index.tree() + ":" + path)! }));
    index.put(LOCK_FILE, serializeLock(lock));
    return { tree: index.tree(), lock, dropped, notes };
  });
}
