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
 */
import { parseArgs } from "node:util";
import { parsePrivacyAllow } from "../privacy-scan";
import { checkCopies } from "./copies";
import { Git, withFamilyIndex } from "./git";
import { CARGO_TOML, FAMILY_DIR, FamilyError, LOCK_FILE, PRIVACY_ALLOW, type FamilyLock } from "./lock";
import { lastStable, stalePatches } from "./release-age";
import { runMain, repositoryRoot } from "./run";
import { LOCAL_FILES, PATCH_KEEP, crateManifests, isVerbatim, patchPath, pinnedProblems, readLock, reversePending, rustSources } from "./tree";
import { renderWorkspace, workspaceProblems } from "./workspace";

export interface CheckOptions { treeish?: string; lastStable?: string; release?: boolean }
export interface CheckResult { problems: string[]; notes: string[]; lock: FamilyLock }

/** Checks a finished native/goat2 tree on its own. */
export async function checkTree(git: Git, tree: string): Promise<{ problems: string[]; lock: FamilyLock }> {
  const lock = readLock(git, tree);
  const problems: string[] = [];
  const recorded = new Set<string>([LOCK_FILE, CARGO_TOML, PATCH_KEEP, ...LOCAL_FILES, ...lock.pending.map(item => patchPath(item.patch))]);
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
  } catch (error) {
    if (!(error instanceof FamilyError)) throw error;
    problems.push(error.message);
  }

  const manifests = crateManifests(git, tree, lock);
  if (!manifests.size) problems.push("no crate is recorded");
  problems.push(...workspaceProblems(lock, manifests));
  if (git.blobOrNull(tree + ":" + CARGO_TOML)?.toString() !== renderWorkspace(lock, manifests)) problems.push(CARGO_TOML + " is not what the scripts write from " + LOCK_FILE);
  const allow = git.blobOrNull(tree + ":" + PRIVACY_ALLOW);
  try { if (allow) parsePrivacyAllow(allow.toString()); } catch (error) { problems.push((error as Error).message); }
  return { problems: problems.map(problem => FAMILY_DIR + ": " + problem), lock };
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

  const notes: string[] = [];
  const stable = lastStable(git, options.lastStable);
  if (stable) problems.push(...stalePatches(lock.pending, stable).map(problem => FAMILY_DIR + ": " + problem));
  else if (options.release) problems.push("the last stable release is unknown. Pass --last-stable or fetch the release tags");
  else if (lock.pending.length) notes.push("the age of the pending patches was not checked, because this clone has no release tags");
  if (treeish === "HEAD" && git.text(["status", "--porcelain=v1", "--", FAMILY_DIR])) notes.push("uncommitted changes in " + FAMILY_DIR + " are not part of this check");
  return { problems, notes, lock };
}

if (import.meta.main) {
  await runMain("family:check [--staged | --ref <commit>] [--last-stable <version>] [--release]", async () => {
    const { values } = parseArgs({ options: { staged: { type: "boolean" }, ref: { type: "string" }, "last-stable": { type: "string" }, release: { type: "boolean" } } });
    if (values.staged && values.ref) throw new FamilyError("--staged and --ref exclude each other");
    const root = repositoryRoot();
    const git = Git.checkout(root);
    const treeish = values.staged ? git.text(["write-tree"]) : values.ref ? git.commit(values.ref) : "HEAD";
    const { problems, notes, lock } = await checkFamily(root, { treeish, lastStable: values["last-stable"], release: values.release });
    for (const note of notes) console.log("note: " + note);
    if (problems.length) throw new FamilyError("family check failed:\n" + problems.map(problem => "  " + problem).join("\n"));
    console.log("family check passed: " + lock.trees.length + " folder(s) and " + lock.files.length + " file(s) of " + lock.upstream.commit + ", " + lock.pending.length + " pending patch(es)");
  });
}
