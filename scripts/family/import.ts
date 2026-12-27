#!/usr/bin/env bun
/**
 * bun run family:import --cache <bare clone> [--to <commit>]
 *
 * Moves native/goat2 to a newer upstream commit, the tip of the branch unless --to names one. The pending
 * patches are taken off, the upstream change is applied, the result is compared with the upstream object
 * IDs, and the patches are put back. A patch that upstream has by now is removed. When one conflicts the
 * command stops, and nothing here has changed.
 *
 *   --accept-privacy-values  as for family:add
 */
import { parseArgs } from "node:util";
import { assemble, cargoLockfile, type Lockfile } from "./assemble";
import { checkTree } from "./check";
import { Git, materialize, requireCleanFamily, withFamilyIndex } from "./git";
import { BRANCH, FAMILY_DIR, FamilyError, PRIVACY_ALLOW, REPOSITORY, type FamilyLock } from "./lock";
import { isLicenseText } from "./provenance";
import { repositoryRoot, runMain } from "./run";
import { pristineTree, readPatch } from "./tree";

export interface ImportOptions { root: string; cache: string; to?: string; acceptPrivacyValues?: boolean; lockfile?: Lockfile }

export async function importFamily(options: ImportOptions): Promise<{ changed: string[]; dropped: string[]; notes: string[]; lock: FamilyLock }> {
  const git = Git.checkout(options.root);
  const cache = Git.cache(options.cache);
  requireCleanFamily(git);
  const current = git.familyTree("HEAD");
  if (!current) throw new FamilyError("there is no " + FAMILY_DIR + " yet. Start with family:add");
  const { problems, lock } = await checkTree(git, current);
  if (problems.length) throw new FamilyError("fix family:check first:\n  " + problems.join("\n  "));
  const from = cache.commit(lock.upstream.commit);
  const branch = cache.commit(lock.upstream.branch);
  const to = options.to ? cache.commit(options.to) : branch;
  if (!cache.isAncestor(from, to)) throw new FamilyError(to + " does not contain the recorded commit " + from);
  if (!cache.isAncestor(to, branch)) throw new FamilyError(to + " is not on the upstream branch " + lock.upstream.branch);

  // assemble works out the license texts again, because the notices can name others now.
  const paths = [...lock.trees, ...lock.files].map(item => item.path).filter(path => !isLicenseText(path));
  const gone = paths.filter(path => cache.type(to + ":" + path) === null);
  if (gone.length) throw new FamilyError("upstream no longer has " + gone.join(", ") + ". Remove the dependency on it here first");
  const upstreamChange = cache.diffTrees(from, to, paths);
  const pristine = await withFamilyIndex(git, await pristineTree(git, current, lock), index => {
    const applied = index.apply(upstreamChange);
    if (!applied.ok) throw new FamilyError("the upstream change does not apply to the recorded files: " + applied.stderr);
    return index.tree();
  });
  const result = await assemble({
    git, cache, pristine, lock: { ...lock, upstream: { ...lock.upstream, commit: to } },
    patches: lock.pending.map(pending => ({ pending, bytes: readPatch(git, current, pending) })),
    privacyAllow: git.blob(current + ":" + PRIVACY_ALLOW), acceptPrivacyValues: options.acceptPrivacyValues ?? false,
    lockfile: options.lockfile ?? cargoLockfile,
  });
  return { changed: materialize(git, result.tree, current), dropped: result.dropped, notes: result.notes, lock: result.lock };
}

if (import.meta.main) {
  await runMain("family:import --cache <bare clone> [--to <commit>] [--accept-privacy-values]", async () => {
    const { values } = parseArgs({ options: { cache: { type: "string" }, to: { type: "string" }, "accept-privacy-values": { type: "boolean" } } });
    if (!values.cache) throw new FamilyError("--cache is required: git clone --bare --single-branch --branch " + BRANCH + " " + REPOSITORY + " <folder outside this checkout>");
    const { changed, dropped, notes, lock } = await importFamily({ root: repositoryRoot(), cache: values.cache, to: values.to, acceptPrivacyValues: values["accept-privacy-values"] });
    for (const note of notes) console.log("note: " + note);
    for (const patch of dropped) console.log("removed " + patch + ": upstream has this change");
    console.log(changed.length ? "staged " + changed.length + " file(s) at " + lock.upstream.commit + ", " + lock.pending.length + " pending patch(es) left. Commit them, then run bun run family:check and bun run privacy:scan" : "nothing to do at " + lock.upstream.commit);
  });
}
