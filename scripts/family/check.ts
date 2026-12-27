#!/usr/bin/env bun
/**
 * bun run family:check
 *
 * Compares native/goat2 with family.lock. It reads the files of a commit, HEAD unless told otherwise, so
 * line-ending settings and unsaved edits do not matter, and it uses no network.
 *
 *   --staged                check the index instead of HEAD
 *   --ref <commit>          check another commit
 *   --last-stable <version> the newest stable release, for the age of the pending patches. Otherwise
 *                           OCX_FAMILY_LAST_STABLE or the newest vX.Y.Z tag of this clone
 *   --release               fail when that release is unknown, too
 *   --upstream <clone>      also compare the recorded IDs with a clone of the upstream repository. Without it
 *                           a file and its ID in family.lock could change together. CI does this when the
 *                           lock changes. A clone made with --filter=tree:0 is enough
 */
import { parseArgs } from "node:util";
import { parsePrivacyAllow } from "../privacy-scan";
import { checkCopies } from "./copies";
import { Git, withFamilyIndex } from "./git";
import {
  BRANCH, CARGO_LOCK, CARGO_TOML, FAMILY_DIR, FamilyError, LICENSE, LICENSES_DIR, LOCK_FILE, NOTICE, PRIVACY_ALLOW, PROVENANCE,
  PROVENANCE_SOURCE, REPOSITORY, serializeLock, type FamilyLock,
} from "./lock";
import { filterProvenance, isLicenseText, requiredLicenses } from "./provenance";
import { futurePatches, givenStable, lastStable, stalePatches } from "./release-age";
import { runMain, repositoryRoot } from "./run";
import { FAMILY_CLIPPY, FAMILY_CLIPPY_TEXT, LOCAL_FILES, PATCH_KEEP, crateManifests, isVerbatim, patchPath, pinnedProblems, readLock, reversePending, rustSources } from "./tree";
import { parseManifest, renderWorkspace, selectWorkspace, workspaceProblems } from "./workspace";

export interface CheckOptions { treeish?: string; lastStable?: string; release?: boolean; upstream?: string }
export interface CheckResult { problems: string[]; notes: string[]; lock: FamilyLock }

/** Checks a finished native/goat2 tree on its own. */
export async function checkTree(git: Git, tree: string): Promise<{ problems: string[]; lock: FamilyLock }> {
  const lock = readLock(git, tree);
  const problems: string[] = [];
  if (git.blob(tree + ":" + LOCK_FILE).toString() !== serializeLock(lock)) problems.push(LOCK_FILE + " is not what the scripts write");
  if (lock.upstream.repository !== REPOSITORY || lock.upstream.branch !== BRANCH) problems.push(LOCK_FILE + " names another repository or branch");
  for (const path of [LICENSE, NOTICE]) if (!lock.files.some(file => file.path === path)) problems.push(LOCK_FILE + " does not record " + path);
  const recorded = new Set<string>([LOCK_FILE, CARGO_TOML, FAMILY_CLIPPY, PATCH_KEEP, ...LOCAL_FILES, ...lock.pending.map(item => patchPath(item.patch))]);
  const entries = git.entries(tree);
  for (const { path, mode } of entries) {
    if (recorded.has(path) ? mode !== "100644" : !isVerbatim(path, lock)) {
      problems.push(path + (recorded.has(path) ? " has the file mode " + mode : " is not recorded in " + LOCK_FILE));
    }
  }
  if (git.blobOrNull(tree + ":" + PATCH_KEEP)?.length) problems.push(PATCH_KEEP + " is not empty");
  if (lock.local.map(item => item.path).sort().join() !== [...LOCAL_FILES].sort().join()) problems.push(LOCK_FILE + " does not pin " + LOCAL_FILES.join(", "));
  for (const { path, sha } of lock.local) if (git.resolve(tree + ":" + path) !== sha) problems.push(path + " does not have the recorded content");

  try {
    const clean = await withFamilyIndex(git, tree, index => { reversePending(git, index, tree, lock); return index.tree(); });
    problems.push(...pinnedProblems(git, clean, lock));
    // A tree ID covers the modes in it. The ID of a single file does not.
    const single = new Set(lock.files.map(file => file.path));
    problems.push(...git.entries(clean).filter(entry => single.has(entry.path) && entry.mode !== "100644").map(entry => entry.path + " has the file mode " + entry.mode));
  } catch (error) {
    if (!(error instanceof FamilyError)) throw error;
    problems.push(error.message);
  }

  const manifests = crateManifests(git, tree, lock);
  if (!manifests.size) problems.push("no crate is recorded");
  problems.push(...workspaceProblems(lock, manifests));
  if (git.blobOrNull(tree + ":" + CARGO_TOML)?.toString() !== renderWorkspace(lock, manifests)) problems.push(CARGO_TOML + " is not what the scripts write from " + LOCK_FILE);
  if (git.blobOrNull(tree + ":" + FAMILY_CLIPPY)?.toString() !== FAMILY_CLIPPY_TEXT) {
    problems.push(FAMILY_CLIPPY + " is not what the scripts write");
  }
  const allow = git.blobOrNull(tree + ":" + PRIVACY_ALLOW);
  try { if (allow) parsePrivacyAllow(allow.toString()); } catch (error) { problems.push((error as Error).message); }
  return { problems: problems.map(problem => FAMILY_DIR + ": " + problem), lock };
}

/** The registry packages of a lockfile: name, version, source and checksum. */
const lockedPackages = (bytes: Buffer): string[] => {
  const packages = Bun.TOML.parse(bytes.toString()) as { package?: Record<string, unknown>[] };
  return (packages.package ?? []).filter(item => item.source !== undefined).map(item => [item.name, item.version, item.source, item.checksum].join(" "));
};

/** Compares the recorded IDs, and what the scripts make from upstream files, with upstream itself. */
export function upstreamProblems(git: Git, tree: string, upstream: Git, lock: FamilyLock): string[] {
  const { commit, branch } = lock.upstream;
  if (upstream.type(commit) !== "commit") return [LOCK_FILE + " names a commit that upstream does not have: " + commit];
  if (!upstream.isAncestor(commit, upstream.commit(branch))) return [LOCK_FILE + " names a commit that is not on the upstream branch " + branch + ": " + commit];
  const problems = [...lock.trees, ...lock.files, lock.provenance].filter(({ path, sha }) => upstream.resolve(commit + ":" + path) !== sha)
    .map(({ path }) => LOCK_FILE + " has another object ID for " + path + " than upstream");
  if (problems.length) return problems;
  const read = (path: string): Buffer => upstream.blob(commit + ":" + path);
  try {
    const settings = selectWorkspace(parseManifest(CARGO_TOML, read(CARGO_TOML)), crateManifests(git, tree, lock));
    if (serializeLock({ ...lock, workspace: settings }) !== serializeLock(lock)) problems.push(LOCK_FILE + " has other workspace settings than upstream");
    const licenses = lock.files.map(file => file.path).filter(isLicenseText);
    const provenance = filterProvenance(read(PROVENANCE_SOURCE).toString(), { ...lock, files: lock.files.filter(file => !isLicenseText(file.path)) });
    if (git.blobOrNull(tree + ":" + PROVENANCE)?.toString() !== provenance) problems.push(PROVENANCE + " is not what the scripts write from upstream");
    const required = requiredLicenses([read(NOTICE).toString(), provenance], path => upstream.type(commit + ":" + path) !== null);
    if (licenses.sort().join() !== required.join()) problems.push(LICENSES_DIR + " does not hold the texts that the notices name: " + required.join(", "));
    // A pending patch can bring a package that upstream does not have yet.
    const known = new Set(lockedPackages(read(CARGO_LOCK)));
    const unknown = lock.pending.length ? [] : lockedPackages(git.blob(tree + ":" + CARGO_LOCK)).filter(item => !known.has(item));
    if (unknown.length) problems.push(CARGO_LOCK + " has packages that upstream does not lock: " + unknown.join(", "));
  } catch (error) {
    if (!(error instanceof FamilyError)) throw error;
    problems.push(error.message);
  }
  return problems;
}

export async function checkFamily(root: string, options: CheckOptions = {}): Promise<CheckResult> {
  const git = Git.checkout(root);
  const treeish = options.treeish ?? "HEAD";
  const tree = git.familyTree(treeish);
  if (!tree) throw new FamilyError(treeish + " has no " + FAMILY_DIR);
  const { problems, lock } = await checkTree(git, tree);
  const entries = git.entries(tree);
  const family = new Map(lock.trees.flatMap(item => [...rustSources(git, entries, item.path)]));
  problems.push(...checkCopies(git, treeish, family, lock));

  if (options.upstream) problems.push(...upstreamProblems(git, tree, Git.cache(options.upstream), lock).map(problem => FAMILY_DIR + ": " + problem));

  const notes: string[] = [];
  const stable = lastStable(git, options.lastStable);
  if (stable) problems.push(...stalePatches(lock.pending, stable).map(problem => FAMILY_DIR + ": " + problem));
  if (stable && givenStable(options.lastStable)) problems.push(...futurePatches(lock.pending, stable).map(problem => FAMILY_DIR + ": " + problem));
  else if (!stable && options.release) problems.push("the last stable release is unknown. Pass --last-stable or fetch the release tags");
  else if (!stable && lock.pending.length) notes.push("the age of the pending patches was not checked, because this clone has no release tags");
  if (treeish === "HEAD" && git.text(["status", "--porcelain=v1", "--", FAMILY_DIR])) notes.push("uncommitted changes in " + FAMILY_DIR + " are not part of this check");
  return { problems, notes, lock };
}

if (import.meta.main) {
  await runMain("family:check [--staged | --ref <commit>] [--last-stable <version>] [--release] [--upstream <clone>]", async () => {
    const { values } = parseArgs({ options: { staged: { type: "boolean" }, ref: { type: "string" }, "last-stable": { type: "string" }, release: { type: "boolean" }, upstream: { type: "string" } } });
    if (values.staged && values.ref) throw new FamilyError("--staged and --ref exclude each other");
    const root = repositoryRoot();
    const git = Git.checkout(root);
    const treeish = values.staged ? git.text(["write-tree"]) : values.ref ? git.commit(values.ref) : "HEAD";
    const { problems, notes, lock } = await checkFamily(root, { treeish, lastStable: values["last-stable"], release: values.release, upstream: values.upstream });
    for (const note of notes) console.log("note: " + note);
    if (problems.length) throw new FamilyError("family check failed:\n" + problems.map(problem => "  " + problem).join("\n"));
    console.log("family check passed: " + lock.trees.length + " folder(s) and " + lock.files.length + " file(s) of " + lock.upstream.commit + ", " + lock.pending.length + " pending patch(es)");
  });
}
