/**
 * Git access for the family scripts. Everything is computed in a temporary index whose root is
 * native/goat2, so a failed step leaves the real index and the working tree as they were.
 *
 * Upstream objects are never borrowed through GIT_ALTERNATE_OBJECT_DIRECTORIES: the result would point to
 * objects that disappear with the cache clone. Files are copied and hashed again instead.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { withoutGitRepositoryEnv } from "../git-repository-env";
import { FAMILY_DIR, FamilyError } from "./lock";

export interface Entry { path: string; mode: string; type: string; sha: string }
interface RunOptions { input?: Uint8Array | string; index?: string; allowFailure?: boolean; workTree?: string }
interface RunResult { ok: boolean; stdout: Buffer; stderr: string }

/** Settings of the person who runs the script must not change bytes or the patch format. */
const FIXED_CONFIG = [
  "core.autocrlf=false", "core.safecrlf=false", "core.quotePath=true", "core.fsmonitor=false", "apply.whitespace=nowarn",
  "apply.ignoreWhitespace=no", "diff.noprefix=false", "diff.mnemonicPrefix=false", "diff.renames=false", "color.ui=false",
].flatMap(setting => ["-c", setting]);
export const DIFF_OPTIONS = [
  "--full-index", "--binary", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=3",
  "--diff-algorithm=myers", "--src-prefix=a/", "--dst-prefix=b/",
];

export class Git {
  /**
   * git starts in the folder of the repository. The path is no argument, because it can contain characters
   * that Bun refuses for a git that is a .cmd file on Windows.
   */
  private constructor(private readonly folder: string, private readonly select: string[], readonly label: string) {}
  static checkout(root: string): Git { return new Git(resolve(root), [], "this repository"); }
  static cache(dir: string): Git {
    if (!existsSync(join(dir, "objects"))) throw new FamilyError("--cache must name a bare clone of the upstream repository");
    return new Git(resolve(dir), ["--git-dir", "."], "the upstream clone");
  }

  /** workTree is a folder that takes the place of the checked out files. */
  run(args: string[], options: RunOptions = {}): RunResult {
    const elsewhere = options.workTree === undefined ? {} : { GIT_DIR: this.text(["rev-parse", "--absolute-git-dir"]), GIT_WORK_TREE: options.workTree };
    // An object ID has to mean that object. git replace could put another commit or file in its place.
    const result = Bun.spawnSync(["git", ...this.select, "--no-replace-objects", ...FIXED_CONFIG, "--literal-pathspecs", ...args], {
      cwd: options.workTree ?? this.folder,
      env: { ...withoutGitRepositoryEnv(process.env), LC_ALL: "C", ...(options.index ? { GIT_INDEX_FILE: options.index } : {}), ...elsewhere },
      stdin: options.input === undefined ? "ignore" : Buffer.from(options.input as Uint8Array),
      stdout: "pipe", stderr: "pipe",
    });
    const stderr = result.stderr.toString().trim();
    if (!result.success && !options.allowFailure) throw new FamilyError("git " + args[0] + " failed in " + this.label + ": " + stderr);
    return { ok: result.success, stdout: Buffer.from(result.stdout), stderr };
  }
  text(args: string[], options: RunOptions = {}): string { return this.run(args, options).stdout.toString().trim(); }

  /** The object ID of a revision expression, or null when it does not exist. */
  resolve(expression: string): string | null {
    const result = this.run(["rev-parse", "--verify", "--quiet", "--end-of-options", expression], { allowFailure: true });
    return result.ok ? result.stdout.toString().trim() : null;
  }
  /**
   * The commit a name stands for, through an annotated tag if it is one. git writes that as <name>^{commit},
   * but cmd.exe gives ^ a meaning of its own, and Bun refuses it for a git that is a .cmd file on Windows.
   */
  commit(ref: string): string {
    const object = this.resolve(ref);
    // rev-parse repeats a full object ID without looking for the object. The type needs the object.
    const type = object === null ? null : this.type(object);
    if (type === "commit") return object!;
    const tagged = type === "tag" ? this.run(["rev-list", "--max-count=1", object!], { allowFailure: true }) : null;
    const commit = tagged?.ok ? tagged.stdout.toString().trim() : "";
    if (!commit) throw new FamilyError("no commit " + JSON.stringify(ref) + " in " + this.label);
    return commit;
  }
  isAncestor(older: string, newer: string): boolean {
    return this.run(["merge-base", "--is-ancestor", older, newer], { allowFailure: true }).ok;
  }
  type(expression: string): string | null {
    const result = this.run(["cat-file", "-t", expression], { allowFailure: true });
    return result.ok ? result.stdout.toString().trim() : null;
  }
  blob(expression: string): Buffer { return this.run(["cat-file", "blob", expression]).stdout; }
  blobOrNull(expression: string): Buffer | null {
    const result = this.run(["cat-file", "blob", expression], { allowFailure: true });
    return result.ok ? result.stdout : null;
  }
  writeBlob(bytes: Uint8Array | string): string { return this.text(["hash-object", "-w", "--stdin"], { input: bytes }); }
  entries(tree: string, paths: string[] = []): Entry[] {
    return this.run(["ls-tree", "-r", "-z", "--full-tree", tree, ...(paths.length ? ["--", ...paths] : [])]).stdout.toString()
      .split("\0").filter(Boolean).map(line => {
        const [, mode, type, sha, path] = /^(\d+) (\w+) ([0-9a-f]+)\t([\s\S]+)$/.exec(line)!;
        return { mode: mode!, type: type!, sha: sha!, path: path! };
      });
  }
  /** The contents of many blobs in one git process. */
  blobs(shas: readonly string[]): Map<string, Buffer> {
    const wanted = [...new Set(shas)];
    const out = new Map<string, Buffer>();
    if (!wanted.length) return out;
    const bytes = this.run(["cat-file", "--batch"], { input: wanted.join("\n") + "\n" }).stdout;
    let at = 0;
    for (const sha of wanted) {
      const end = bytes.indexOf(10, at);
      const header = /^[0-9a-f]+ blob (\d+)$/.exec(bytes.subarray(at, end).toString());
      if (!header) throw new FamilyError("no blob " + sha + " in " + this.label);
      const size = Number(header[1]);
      out.set(sha, bytes.subarray(end + 1, end + 1 + size));
      at = end + 1 + size + 1;
    }
    return out;
  }
  diffTrees(before: string, after: string, paths: string[] = []): Buffer {
    return this.run(["diff", ...DIFF_OPTIONS, before, after, ...(paths.length ? ["--", ...paths] : [])]).stdout;
  }
  changedPaths(before: string, after: string): string[] {
    return this.run(["diff", "--name-only", "--no-renames", "-z", before, after]).stdout.toString().split("\0").filter(Boolean);
  }
  emptyTree(): string { return this.text(["hash-object", "-t", "tree", "-w", "--stdin"], { input: "" }); }
  /** The tree of native/goat2 in a commit or tree, or null when there is none. */
  familyTree(treeish: string): string | null { return this.resolve(treeish + ":" + FAMILY_DIR); }
}

/** A temporary index that holds native/goat2 as its root. */
export class FamilyIndex {
  constructor(private readonly git: Git, private readonly file: string) {}
  read(tree: string): this { this.git.run(["read-tree", tree], { index: this.file }); return this; }
  tree(): string { return this.git.text(["write-tree"], { index: this.file }); }
  put(path: string, bytes: Uint8Array | string): string {
    const sha = this.git.writeBlob(bytes);
    this.set([{ path, mode: "100644", sha }]);
    return sha;
  }
  set(entries: readonly { path: string; mode: string; sha: string }[]): void {
    if (!entries.length) return;
    this.git.run(["update-index", "-z", "--index-info"], { index: this.file, input: entries.map(entry => entry.mode + " " + entry.sha + "\t" + entry.path + "\0").join("") });
  }
  remove(paths: readonly string[]): void {
    if (paths.length) this.set(paths.map(path => ({ path, mode: "0", sha: "0".repeat(40) })));
  }
  /** For an index that holds the whole repository: takes in the edits of native/goat2 and returns them. */
  stageFamily(): { bytes: Buffer; edited: string } {
    this.git.run(["add", "-A", "--", FAMILY_DIR], { index: this.file });
    const bytes = this.git.run(["diff", "--cached", ...DIFF_OPTIONS, "--relative=" + FAMILY_DIR, "HEAD"], { index: this.file }).stdout;
    return { bytes, edited: this.git.familyTree(this.tree())! };
  }
  /** Applies a patch to this index. False when it does not apply. A conflict stays in this index only. */
  apply(patch: Uint8Array, options: { reverse?: boolean; threeWay?: boolean; check?: boolean } = {}): { ok: boolean; stderr: string } {
    if (!patch.length) return { ok: true, stderr: "" };
    // For a file that both sides added git writes the conflict to the working tree, in spite of --cached.
    const workTree = join(dirname(this.file), "files");
    mkdirSync(workTree, { recursive: true });
    return this.git.run(["apply", "--cached", ...(options.reverse ? ["--reverse"] : []), ...(options.threeWay ? ["--3way"] : []),
      ...(options.check ? ["--check"] : []), "-"], { index: this.file, input: patch, allowFailure: true, workTree });
  }
}

export async function withFamilyIndex<T>(git: Git, tree: string, use: (index: FamilyIndex) => T | Promise<T>): Promise<T> {
  const directory = mkdtempSync(join(tmpdir(), "ocx-family-index-"));
  try { return await use(new FamilyIndex(git, join(directory, "index")).read(tree)); }
  finally { rmSync(directory, { recursive: true, force: true }); }
}

/** Refuses to start on uncommitted changes in native/goat2, which the scripts would overwrite. */
export function requireCleanFamily(git: Git): void {
  // Writing the finished index fails while any path of the repository has a conflict.
  if (git.run(["ls-files", "--unmerged", "-z"]).stdout.length) throw new FamilyError("the index has unresolved conflicts. Settle them first");
  const dirty = git.run(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", FAMILY_DIR]).stdout.toString().split("\0").filter(Boolean);
  if (dirty.length) throw new FamilyError("uncommitted changes in " + FAMILY_DIR + ". Commit or remove them first:\n  " + dirty.join("\n  "));
}

/**
 * Writes a finished tree to the working tree and the index. git apply changes everything or nothing. start is
 * native/goat2 in the commit that the tree was made from: a commit since then would be undone.
 */
export function materialize(git: Git, tree: string, start: string | null): string[] {
  if (git.familyTree("HEAD") !== start) throw new FamilyError("another commit changed " + FAMILY_DIR + " in the meantime. Run the command again");
  // Again, because making the tree can take a while. Staged work of someone else must not end up in between.
  requireCleanFamily(git);
  const before = start ?? git.emptyTree();
  const patch = git.diffTrees(before, tree);
  if (patch.length) git.run(["apply", "--index", "--binary", "--directory=" + FAMILY_DIR, "-"], { input: patch });
  const written = git.familyTree(git.text(["write-tree"]));
  if (written !== tree) throw new FamilyError("something else staged changes in " + FAMILY_DIR + " at the same time. Look at git status before you commit or restore anything");
  return git.changedPaths(before, tree);
}
