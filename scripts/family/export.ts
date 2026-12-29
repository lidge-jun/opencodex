#!/usr/bin/env bun
/**
 * bun run family:export --title <text> [--name <slug>] [--since <version>]
 *
 * Records the uncommitted edits of imported files as a patch in native/goat2/patches. The patch applies to
 * the upstream repository with a plain git apply. Edits anywhere else are refused, so that one patch never
 * depends on a change upstream will not see: commit those separately.
 */
import { parseArgs } from "node:util";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cargoLockfile, type Lockfile } from "./assemble";
import { checkTree } from "./check";
import { Git, withFamilyIndex } from "./git";
import { CARGO_LOCK, CARGO_TOML, FAMILY_DIR, FamilyError, LOCK_FILE, PATCH_DIR, PATCH_NAME, serializeLock, sha256, type FamilyLock } from "./lock";
import { lastStable } from "./release-age";
import { repositoryRoot, runMain } from "./run";
import { crateManifests, isVerbatim, patchPath } from "./tree";
import { renderWorkspace, workspaceProblems } from "./workspace";

export interface ExportOptions { root: string; title: string; name?: string; since?: string; lockfile?: Lockfile }

/** Puts a file in place at once, so a failed write leaves the old one whole. */
function replaceFile(path: string, content: Uint8Array): void {
  const temporary = path + "." + process.pid + ".tmp";
  try { writeFileSync(temporary, content); renameSync(temporary, path); }
  catch (error) { rmSync(temporary, { force: true }); throw error; }
}

export async function exportPatch(options: ExportOptions): Promise<{ patch: string; lock: FamilyLock }> {
  const git = Git.checkout(options.root);
  const title = options.title.trim();
  if (!title || /[\r\n]/.test(title)) throw new FamilyError("--title needs one line of text");
  const current = git.familyTree("HEAD");
  if (!current) throw new FamilyError("there is no " + FAMILY_DIR + " yet. Start with family:add");
  const { problems, lock } = await checkTree(git, current);
  if (problems.length) throw new FamilyError("fix family:check first:\n  " + problems.join("\n  "));

  const status = git.run(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]).stdout.toString().split("\0").filter(Boolean).map(line => line.slice(3));
  const inside = (path: string): boolean => path.startsWith(FAMILY_DIR + "/") && isVerbatim(path.slice(FAMILY_DIR.length + 1), lock);
  const outside = status.filter(path => !inside(path));
  if (outside.length) throw new FamilyError("these edits are not in imported files. Commit or remove them first:\n  " + outside.join("\n  "));
  // .gitignore here covers names, such as dist/ and *.log, that upstream may well track.
  const ignored = git.run(["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", FAMILY_DIR]).stdout.toString().split("\0").filter(Boolean).filter(inside);
  if (ignored.length) throw new FamilyError(".gitignore hides these files, so a patch would leave them out. Remove or rename them:\n  " + ignored.join("\n  "));
  if (!status.length) throw new FamilyError("no edits in " + FAMILY_DIR + " to record");

  const since = lastStable(git, options.since);
  if (!since) throw new FamilyError("the last stable release is unknown. Pass --since or fetch the release tags");
  const number = 1 + Math.max(0, ...lock.pending.map(item => Number(item.patch.slice(0, 4))));
  const slug = (options.name ?? title).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "");
  const patch = String(number).padStart(4, "0") + "-" + slug + ".patch";
  if (!PATCH_NAME.test(patch)) throw new FamilyError("no file name can be made from the title. Pass --name");

  // The edits go through a temporary index, so files that git does not track yet are part of the patch.
  const { bytes, edited } = await withFamilyIndex(git, "HEAD", index => index.stageFamily());
  const next: FamilyLock = { ...lock, pending: [...lock.pending, { patch, sha256: sha256(bytes), title, since }] };
  const manifests = crateManifests(git, edited, next);
  const unresolved = workspaceProblems(next, manifests);
  if (unresolved.length) throw new FamilyError("the edit needs a change of the upstream workspace manifest, which a patch here cannot carry:\n  " + unresolved.join("\n  "));
  const files = new Map<string, Buffer>([[patchPath(patch), bytes]]);
  const tree = await withFamilyIndex(git, edited, index => {
    if (git.changedPaths(current, edited).some(path => path.endsWith("/" + CARGO_TOML))) {
      index.put(CARGO_TOML, renderWorkspace(next, manifests));
      const relocked = (options.lockfile ?? cargoLockfile)(git, index.tree(), git.blob(current + ":" + CARGO_LOCK));
      const sha = index.put(CARGO_LOCK, relocked);
      next.local = next.local.map(item => item.path === CARGO_LOCK ? { ...item, sha } : item);
      files.set(CARGO_TOML, Buffer.from(renderWorkspace(next, manifests))).set(CARGO_LOCK, relocked);
    }
    index.put(patchPath(patch), bytes);
    index.put(LOCK_FILE, serializeLock(next));
    return index.tree();
  });
  const checked = await checkTree(git, tree);
  if (checked.problems.length) throw new FamilyError("the patch does not lead back to upstream's files:\n  " + checked.problems.join("\n  "));

  mkdirSync(join(options.root, FAMILY_DIR, PATCH_DIR), { recursive: true });
  const undo: (() => void)[] = [];
  try {
    for (const [path, content] of files.set(LOCK_FILE, Buffer.from(serializeLock(next)))) {
      const target = join(options.root, FAMILY_DIR, path);
      const old = existsSync(target) ? readFileSync(target) : null;
      replaceFile(target, content);
      undo.push(() => old ? replaceFile(target, old) : rmSync(target, { force: true }));
    }
    git.run(["add", "-A", "--", FAMILY_DIR]);
  } catch (error) {
    // The edit itself is still there, so the command can run again.
    for (const step of undo.reverse()) step();
    throw error;
  }
  return { patch, lock: next };
}

if (import.meta.main) {
  await runMain("family:export --title <text> [--name <slug>] [--since <version>]", async () => {
    const { values } = parseArgs({ options: { title: { type: "string" }, name: { type: "string" }, since: { type: "string" } } });
    if (!values.title) throw new FamilyError("--title is required");
    const { patch, lock } = await exportPatch({ root: repositoryRoot(), title: values.title, name: values.name, since: values.since });
    console.log("staged " + FAMILY_DIR + "/" + patchPath(patch) + ". Commit it, then send it to " + lock.upstream.repository + " (branch " + lock.upstream.branch + ") with git apply");
  });
}
