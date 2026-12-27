#!/usr/bin/env bun
/**
 * bun run family:add --cache <bare clone> <crate>... [--with <path>]...
 *
 * Imports whole crates of the commit in family.lock. The first import names it with --commit.
 * A crate that reads files outside its folder is refused until each of them is named with --with.
 *
 *   --accept-privacy-values  rewrite privacy-allow.json from what the privacy scan finds in the new files.
 *                            Look at each of them first: they become public here.
 */
import { parseArgs } from "node:util";
import { assemble, cargoLockfile, importFiles, type Lockfile } from "./assemble";
import { checkTree } from "./check";
import { Git, materialize, requireCleanFamily, withFamilyIndex } from "./git";
import { BRANCH, FAMILY_DIR, FamilyError, LICENSE, NOTICE, PRIVACY_ALLOW, PROVENANCE_SOURCE, REPOSITORY, isPlainPath, isWithin, type FamilyLock } from "./lock";
import { repositoryRoot, runMain } from "./run";
import { isGenerated, pristineTree, readLock, readPatch } from "./tree";

export interface AddOptions {
  root: string;
  cache: string;
  /** Crate names or folders. */
  crates: string[];
  with?: string[];
  /** Only for the first import. */
  commit?: string;
  acceptPrivacyValues?: boolean;
  lockfile?: Lockfile;
}

export async function addCrates(options: AddOptions): Promise<{ changed: string[]; notes: string[]; lock: FamilyLock }> {
  const git = Git.checkout(options.root);
  const cache = Git.cache(options.cache);
  requireCleanFamily(git);
  const current = git.familyTree("HEAD");
  let lock: FamilyLock;
  if (current) {
    const checked = await checkTree(git, current);
    if (checked.problems.length) throw new FamilyError("fix family:check first:\n  " + checked.problems.join("\n  "));
    lock = checked.lock;
    if (options.commit && cache.commit(options.commit) !== lock.upstream.commit) throw new FamilyError("family.lock is at " + lock.upstream.commit + ". Use family:import to move it");
  } else {
    if (!options.commit) throw new FamilyError("the first import needs --commit");
    lock = {
      format: 1, upstream: { repository: REPOSITORY, branch: BRANCH, commit: cache.commit(options.commit) },
      trees: [], files: [LICENSE, NOTICE].map(path => ({ path, sha: "" })), local: [], provenance: { path: PROVENANCE_SOURCE, sha: "" },
      workspace: { resolver: "3", package: {}, dependencies: {}, lints: {} }, pending: [],
    };
  }
  const commit = cache.commit(lock.upstream.commit);
  if (!cache.isAncestor(commit, cache.commit(lock.upstream.branch))) throw new FamilyError(commit + " is not on the upstream branch " + lock.upstream.branch);

  const crates = options.crates.map(name => name.includes("/") ? name.replace(/\/+$/, "") : "crates/" + name);
  const extra = (options.with ?? []).map(path => path.replace(/\/+$/, ""));
  for (const path of [...crates, ...extra]) {
    if (!isPlainPath(path)) throw new FamilyError("unsupported path " + JSON.stringify(path));
    const type = cache.type(commit + ":" + path);
    if (type === null) throw new FamilyError("the upstream commit has no " + path);
    if (isGenerated(path)) throw new FamilyError(path + " is written by these scripts and cannot be imported");
    if (crates.includes(path) && cache.type(commit + ":" + path + "/Cargo.toml") !== "blob") throw new FamilyError(path + " is not a crate");
    // A whole folder takes the place of single files from it.
    if (type === "tree") lock.files = lock.files.filter(item => !isWithin(item.path, path));
    if ([...lock.trees, ...lock.files].some(item => isWithin(path, item.path) || isWithin(item.path, path))) throw new FamilyError(path + " is imported already");
    (type === "tree" ? lock.trees : lock.files).push({ path, sha: "" });
  }
  if (!crates.length) throw new FamilyError("name at least one crate");

  const pristine = await withFamilyIndex(git, current ? await pristineTree(git, current, readLock(git, current)) : git.emptyTree(), index => {
    importFiles(git, cache, commit, current ? [...crates, ...extra] : [LICENSE, NOTICE, ...crates, ...extra], index);
    return index.tree();
  });
  const result = await assemble({
    git, cache, lock, pristine, lockfile: options.lockfile ?? cargoLockfile, acceptPrivacyValues: options.acceptPrivacyValues ?? false,
    patches: current ? lock.pending.map(pending => ({ pending, bytes: readPatch(git, current, pending) })) : [],
    privacyAllow: current ? git.blob(current + ":" + PRIVACY_ALLOW) : null,
  });
  return { changed: materialize(git, result.tree, current), notes: result.notes, lock: result.lock };
}

if (import.meta.main) {
  await runMain("family:add --cache <bare clone> <crate>... [--with <path>]... [--commit <commit>] [--accept-privacy-values]", async () => {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: {
      cache: { type: "string" }, with: { type: "string", multiple: true }, commit: { type: "string" }, "accept-privacy-values": { type: "boolean" },
    } });
    if (!values.cache) throw new FamilyError("--cache is required: git clone --bare --single-branch --branch " + BRANCH + " " + REPOSITORY + " <folder outside this checkout>");
    const { changed, notes, lock } = await addCrates({ root: repositoryRoot(), cache: values.cache, crates: positionals, with: values.with, commit: values.commit, acceptPrivacyValues: values["accept-privacy-values"] });
    for (const note of notes) console.log("note: " + note);
    console.log("staged " + changed.length + " file(s) in " + FAMILY_DIR + " from " + lock.upstream.commit + ". Commit them, then run bun run family:check and bun run privacy:scan");
  });
}
