/**
 * A small upstream repository and a small OpenCodex checkout for the native/goat2 scripts. The upstream
 * crate includes a file from outside its folder, as the real one does.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { addCrates } from "../../scripts/family/add";
import type { Lockfile } from "../../scripts/family/assemble";
import { FAMILY_DIR, serializeLock, sha256 } from "../../scripts/family/lock";
import { fixtureGit, type GitRunner } from "./git-fixture";
import { removeTreeWithRetry } from "./remove-tree";

/** Keeps the upstream lockfile, so that these tests need no cargo. */
export const keepLockfile: Lockfile = (_git, _tree, seed) => seed;
export const CRATE = "crates/goat2-demo";
export const RULES = "packages/demo/rules.json";
export const LIB = CRATE + "/src/lib.rs";

const lines = (...text: string[]): string => text.join("\n") + "\n";
/** Far enough apart that an edit of one function is no context of another. */
const functionText = (name: string, value: number): string => lines("pub fn " + name + "() -> u32 {", "    let first = 1;", "    let second = 2;", "    let third = 3;", "    first + second + third + " + value, "}", "");
export const libText = (values: Record<string, number> = {}): string =>
  'pub const RULES: &str = include_str!("../../../' + RULES + '");\n\n' + ["alpha", "beta", "gamma"].map(name => functionText(name, values[name] ?? 0)).join("");

const UPSTREAM: Record<string, string> = {
  "Cargo.toml": lines("[workspace]", 'resolver = "3"', 'members = ["crates/*"]', "[workspace.package]", 'edition = "2024"', 'license = "MIT"', "[workspace.dependencies]", 'serde = { version = "1", features = ["derive"] }', 'unused = "9"'),
  "Cargo.lock": "version = 4\n",
  LICENSE: "MIT License\n",
  NOTICE: "Demo\nFull license text: LICENSES/Used.txt.\n",
  "LICENSES/Used.txt": "used\n",
  "LICENSES/Other.txt": "other\n",
  "docs/PROVENANCE.md": lines("# Provenance", "", "## Demo", "", "| Path | Source | How |", "|---|---|---|", "| crates/goat2-demo/src/lib.rs | new | written here |", "| crates/goat2-else/src/lib.rs | new | something else |", "| vendor/x/LICENSE | y | not ours |"),
  [CRATE + "/Cargo.toml"]: lines("[package]", 'name = "goat2-demo"', 'version = "0.0.0"', "edition.workspace = true", "license.workspace = true", "[dependencies]", "serde.workspace = true"),
  [LIB]: libText(),
  [RULES]: '{ "rules": [] }\n',
  "crates/goat2-else/Cargo.toml": lines("[package]", 'name = "goat2-else"', 'version = "0.0.0"'),
  "crates/goat2-else/src/lib.rs": "\n",
};

export class FamilyFixture {
  readonly directory = mkdtempSync(join(tmpdir(), "ocx-family-"));
  readonly root = join(this.directory, "opencodex");
  readonly cache = join(this.directory, "cache.git");
  readonly upstream = join(this.directory, "upstream");
  readonly git: GitRunner;
  readonly upstreamGit: GitRunner;

  constructor(upstream: Record<string, string> = {}) {
    for (const folder of [this.root, this.upstream]) mkdirSync(folder);
    this.git = fixtureGit(this.root);
    this.upstreamGit = fixtureGit(this.upstream);
    this.upstreamGit("init", "--quiet", "--initial-branch=goat2");
    // Maintenance in the background can move objects while the clone below copies them.
    this.upstreamGit("config", "maintenance.auto", "false");
    this.pushUpstream({ ...UPSTREAM, ...upstream });
    this.git("init", "--quiet", "--initial-branch=dev");
    this.git("config", "maintenance.auto", "false");
    this.write(".gitattributes", "* text=auto eol=lf\nnative/goat2/** -text\n");
    this.write("scripts/family/partial-copies.json", JSON.stringify({ format: 1, copies: [], data: [], mentions: [] }) + "\n");
    this.write("native/ocx-wrap/src/lib.rs", "pub fn wrap() {}\n");
    this.commit("base");
  }
  dispose(): void { removeTreeWithRetry(this.directory); }

  path(path: string): string { return join(this.root, path); }
  read(path: string): string { return readFileSync(this.path(path), "utf8"); }
  write(path: string, text: string): void {
    mkdirSync(dirname(this.path(path)), { recursive: true });
    writeFileSync(this.path(path), text);
  }
  family(path: string): string { return FAMILY_DIR + "/" + path; }
  commit(message: string): string {
    this.git("add", "-A");
    this.git("commit", "--quiet", "-m", message);
    return this.git("rev-parse", "HEAD").trim();
  }
  /** Commits files upstream (null deletes one) and refreshes the bare clone the scripts read. */
  pushUpstream(files: Record<string, string | null>): string {
    for (const [path, text] of Object.entries(files)) {
      const at = join(this.upstream, path);
      if (text === null) { rmSync(at); continue; }
      mkdirSync(dirname(at), { recursive: true });
      writeFileSync(at, text);
    }
    this.upstreamGit("add", "-A");
    this.upstreamGit("commit", "--quiet", "-m", "upstream");
    rmSync(this.cache, { recursive: true, force: true });
    this.upstreamGit("clone", "--quiet", "--bare", "--single-branch", "--branch", "goat2", this.upstream, this.cache);
    return this.upstreamGit("rev-parse", "HEAD").trim();
  }
  /** The first import, committed. */
  async start(): Promise<void> {
    await addCrates({ root: this.root, cache: this.cache, crates: ["goat2-demo"], with: [RULES], commit: "goat2", lockfile: keepLockfile });
    this.commit("import");
  }
  /** Everything a failed command must leave alone. */
  state(): string {
    return [this.git("rev-parse", "HEAD"), this.git("write-tree"), this.git("status", "--porcelain=v1", "--untracked-files=all")].join("|");
  }
}

/** The least a native/goat2 with one pending patch needs for the release gate. */
export function pendingFamily(since: string): { lock: string; patch: string } {
  const patch = "patch\n";
  return { patch, lock: serializeLock({
    format: 1, upstream: { repository: "https://example.test/x", branch: "x", commit: "2".repeat(40) }, trees: [], files: [], local: [], provenance: { path: "docs/PROVENANCE.md", sha: "1".repeat(40) },
    workspace: { resolver: "3", package: {}, dependencies: {}, lints: {} }, pending: [{ patch: "0001-x.patch", sha256: sha256(patch), title: "x", since }],
  }) };
}
