#!/usr/bin/env bun
/**
 * bun scripts/family/release-gate.ts --source <full commit> --before <release version>
 *
 * Refuses a release whose source still carries a patch of native/goat2 that was already pending when the
 * previous stable release came out. release.yml runs it before packaging and again before npm publish, and
 * scripts/release.ts runs the same check before it dispatches. A resumed release skips it, because npm has that
 * version already and nothing is published there again.
 *
 * It reads the files of the source commit with the code of the trusted revision, uses no network and takes
 * no setting from the environment. Everything it cannot read is a refusal. A source from before native/goat2
 * existed has nothing to check.
 */
import { parseArgs } from "node:util";
import { compareVersions, parseVersion } from "../version-line";
import { Git } from "./git";
import { FAMILY_DIR, FamilyError, PATCH_DIR, PATCH_KEEP } from "./lock";
import { futurePatches, stalePatches } from "./release-age";
import { runMain } from "./run";
import { patchPath, readLock, readPatch } from "./tree";

/** The newest stable version among release tags, below before when that is given. Other tags do not count. */
export function newestStable(tags: readonly string[], before?: string): string | null {
  if (before !== undefined && !parseVersion(before)) throw new FamilyError("not a release version: " + JSON.stringify(before));
  // The release itself can have its tag already when a publication is resumed. It is not the previous one.
  const stable = tags.filter(tag => /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(tag)).map(tag => tag.slice(1))
    .filter(version => before === undefined || compareVersions(version, before) < 0);
  return stable.sort(compareVersions).at(-1) ?? null;
}

/** Throws unless the source may be released. Returns the line to print. */
export function requireFreshPatches(git: Git, source: string, stable: string | null): string {
  if (!/^[0-9a-f]{40}$/.test(source)) throw new FamilyError("--source needs a full commit SHA");
  if (git.commit(source) !== source) throw new FamilyError(source + " is not a commit");
  // ls-tree fails on an unreadable commit. rev-parse would say that the folder does not exist.
  if (!git.run(["ls-tree", "-z", "--full-tree", source, "--", FAMILY_DIR]).stdout.length) return "no imported crates in " + source;
  const tree = git.familyTree(source);
  if (!tree) throw new FamilyError(FAMILY_DIR + " in " + source + " cannot be read");
  const { pending } = readLock(git, tree);
  for (const item of pending) readPatch(git, tree, item);
  const recorded = new Set([PATCH_KEEP, ...pending.map(item => patchPath(item.patch))]);
  const unknown = git.entries(tree).map(entry => entry.path).filter(path => path.startsWith(PATCH_DIR + "/") && !recorded.has(path));
  if (unknown.length) throw new FamilyError("family.lock does not record " + unknown.join(", "));
  if (!pending.length) return "no pending patches in " + source;
  if (!stable) throw new FamilyError("there are pending patches and no earlier stable release tag to compare them with");
  const problems = [...stalePatches(pending, stable), ...futurePatches(pending, stable)];
  if (problems.length) throw new FamilyError("the release would carry a patch of " + FAMILY_DIR + " for too long:\n" + problems.map(problem => "  " + problem).join("\n"));
  return pending.length + " pending patch(es), none older than " + stable;
}

if (import.meta.main) {
  await runMain("scripts/family/release-gate.ts --source <full commit> --before <release version>", async () => {
    const { values } = parseArgs({ options: { source: { type: "string" }, before: { type: "string" } } });
    if (!values.source || !values.before) throw new FamilyError("--source and --before are required");
    // The repository of the working directory, as for every other git call of the release jobs.
    const git = Git.checkout(process.cwd());
    const stable = newestStable(git.text(["tag", "--list", "v*"]).split("\n"), values.before);
    console.log("release gate passed: " + requireFreshPatches(git, values.source, stable));
  });
}
