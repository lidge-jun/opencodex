#!/usr/bin/env bun
/**
 * Choose the native crates .github/workflows/rust-crates.yml checks.
 *
 * Usage: bun scripts/ci/rust-crates.ts --base <commit>    crates the diff from that commit reaches
 *        bun scripts/ci/rust-crates.ts --all              every crate
 *
 * Crates are discovered from the tracked manifests under native/, so a new crate is checked without an
 * edit here. A crate is selected when its own files, a crate it depends on by path, or a file its tests
 * read from elsewhere in the repository changed. native/goat2 is one family: its crates share a workspace
 * manifest and lockfile, so a change anywhere in it selects all of them and the crates listed in
 * CHECKED_WITH_FAMILY. It may be absent.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { checkPortPolicy, PORT_INPUTS } from "./rust-port-policy";
import { withoutGitRepositoryEnv } from "../git-repository-env";

/** ci.yml's remote-helper job checks these two. */
export const CHECKED_BY_CI_YML: readonly string[] = ["native/ocx-child", "native/remote-workspace-helper"];
/** Discovery must find these. Moving one out of its place fails the job instead of dropping its check. */
export const REQUIRED_CRATES: readonly string[] = [
  "native/ocx-acp", "native/ocx-core-wasm", "native/ocx-host", "native/ocx-platform", "native/ocx-protocol", "native/ocx-store", "native/ocx-wire",
];
export const FAMILY_ROOT = "native/goat2";
/**
 * Also checked when native/goat2 changes. ocx-child links it through ocx-acp, and ci.yml starts its job for
 * the ocx crates only. ocx-core-wasm has to keep building for WebAssembly beside it.
 */
export const CHECKED_WITH_FAMILY: readonly string[] = ["native/ocx-child", "native/ocx-core-wasm"];
/** Files outside a crate that its tests run or read. */
export const EXTRA_INPUTS: Readonly<Record<string, readonly string[]>> = {
  // native/ocx-acp/tests/common/mod.rs starts tests/fixtures/agy-acp/fake-agy.ts with Bun.
  "native/ocx-acp": ["tests/fixtures/agy-acp/", ".github/actions/setup-project-bun/"],
  // native/ocx-core-wasm/tests/shared_vectors.rs reads the answers it shares with the Bun suite.
  "native/ocx-core-wasm": ["native/ocx-e2e/vectors/"],
  // native/ocx-store/tests/store_foundation.rs invokes Bun against src/state/db/ for dual-language parity.
  "native/ocx-store": [
    "src/state/db/", "src/state/sqlite-version-probe.ts", "src/state/format-guard.ts",
    "src/state/formats.ts", "src/lib/private-sqlite-path.ts", ".github/actions/setup-project-bun/",
  ],
};
/** A change to the check itself selects every crate. */
export const CHECK_INPUTS: readonly string[] = [
  ".github/workflows/rust-crates.yml", "scripts/ci/rust-crates.ts", "scripts/ci/check-rust-crates.sh",
];

/** One package: its folder, the folder whose files can change its build, and the folders it depends on. */
export interface Crate { dir: string; unit: string; dependencies: string[]; workspaceFiles?: string[] }
type Table = Record<string, unknown>;
const isTable = (value: unknown): value is Table => typeof value === "object" && value !== null && !Array.isArray(value);
const tables = (value: unknown): Table[] => isTable(value) ? Object.values(value).filter(isTable) : [];
const within = (dir: string, root: string): boolean => dir === root || dir.startsWith(root + "/");
const matchesInput = (path: string, input: string): boolean => input.endsWith("/") ? path.startsWith(input) : path === input;
const stringList = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

function matchesWorkspacePattern(workspaceDir: string, dir: string, pattern: string): boolean {
  const normalized = posix.join(workspaceDir, pattern).replace(/\/+$/, "");
  return new Bun.Glob(normalized).match(dir);
}

function isWorkspaceMember(workspaceDir: string, workspace: Table, dir: string): boolean {
  if (!within(dir, workspaceDir) || dir === workspaceDir) return false;
  if (stringList(workspace.exclude).some(pattern => within(dir, posix.join(workspaceDir, pattern).replace(/\/+$/, "")) || matchesWorkspacePattern(workspaceDir, dir, pattern))) return false;
  return stringList(workspace.members).some(pattern => matchesWorkspacePattern(workspaceDir, dir, pattern));
}

/** The directories a manifest's path dependencies name, relative to the repository root. */
export function pathDependencies(dir: string, manifest: Table): string[] {
  const sections = [manifest, manifest.workspace, ...tables(manifest.target)].filter(isTable)
    .flatMap(holder => [holder.dependencies, holder["dev-dependencies"], holder["build-dependencies"]]);
  const found = [...sections, ...tables(manifest.patch)].flatMap(tables)
    .flatMap(dependency => typeof dependency.path === "string" ? [posix.join(dir, dependency.path).replace(/\/+$/, "")] : []);
  return [...new Set(found)].sort();
}

/**
 * Every package under native/, with those ci.yml checks: a crate here may depend on one of them. The
 * members of a workspace inherit its manifest and lockfile, and the goat2 crates form one family unit.
 */
export function discoverCrates(paths: readonly string[], read: (path: string) => string): Crate[] {
  const manifests = paths.filter(path => path.startsWith("native/") && path.endsWith("/Cargo.toml")).sort()
    .map(path => ({ dir: posix.dirname(path), manifest: Bun.TOML.parse(read(path)) as Table }));
  const workspaces = manifests.filter(entry => isTable(entry.manifest.workspace));
  const workspacesOf = (dir: string) => workspaces.filter(entry =>
    within(dir, FAMILY_ROOT) ? entry.dir === FAMILY_ROOT : isWorkspaceMember(entry.dir, entry.manifest.workspace as Table, dir));
  const crates = manifests.filter(({ manifest }) => isTable(manifest.package)).map(({ dir, manifest }) => {
    const unit = within(dir, FAMILY_ROOT) ? FAMILY_ROOT : dir;
    const shared = workspacesOf(dir);
    const workspaceFiles = within(dir, FAMILY_ROOT) ? [] : shared.flatMap(entry => [entry.dir + "/Cargo.toml", entry.dir + "/Cargo.lock"]);
    return {
      dir,
      unit,
      dependencies: [...new Set([{ dir, manifest }, ...shared].flatMap(entry => pathDependencies(entry.dir, entry.manifest)))],
      ...(workspaceFiles.length ? { workspaceFiles } : {}),
    };
  });
  for (const { dir } of crates) {
    // The names reach a shell and a step output, so anything that is not a plain path is refused.
    if (!/^native\/[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(dir)) throw new Error("unsupported crate directory: " + JSON.stringify(dir));
  }
  const missing = REQUIRED_CRATES.filter(dir => !crates.some(crate => crate.dir === dir));
  if (missing.length) throw new Error("no manifest for " + missing.join(", "));
  return crates;
}

/** Path prefixes and workspace files whose change selects the crate, transitively across path dependencies. */
export function crateInputs(crate: Crate, crates: readonly Crate[]): string[] {
  const units = new Set<string>();
  const files = new Set<string>();
  const queue = [crate.unit];
  for (let unit = queue.pop(); unit !== undefined; unit = queue.pop()) {
    if (units.has(unit)) continue;
    units.add(unit);
    for (const member of crates.filter(candidate => candidate.unit === unit)) {
      for (const file of member.workspaceFiles ?? []) files.add(file);
      queue.push(...member.dependencies.map(dir => crates.find(candidate => candidate.dir === dir)?.unit ?? dir));
    }
  }
  return [...[...units].map(unit => unit + "/"), ...files, ...(EXTRA_INPUTS[crate.dir] ?? [])];
}

/** The crates this workflow checks that a change reaches, or all of them when changed is null. */
export function selectCrates(crates: readonly Crate[], changed: readonly string[] | null): string[] {
  const checked = crates.filter(crate => !CHECKED_BY_CI_YML.includes(crate.dir));
  if (changed === null || changed.some(path => PORT_INPUTS.includes(path))) return crates.map(crate => crate.dir);
  const every = changed.some(path => CHECK_INPUTS.includes(path));
  const withFamily = changed.some(path => path.startsWith(FAMILY_ROOT + "/")) ? CHECKED_WITH_FAMILY : [];
  return crates.filter(crate => withFamily.includes(crate.dir)
    || (checked.includes(crate) && (every || crateInputs(crate, crates).some(input => changed.some(path => matchesInput(path, input))))))
    .map(crate => crate.dir);
}

/** What decides the package check besides native/. ci.yml runs that test too, but without compiling. */
export const PACKAGE_INPUTS: readonly string[] = ["package.json", "tests/ci-workflows/package-native-sources.test.ts"];
/** Whether the npm package's Rust sources need their check: ci.yml's own filter leaves out native/. */
export function selectsPackageCheck(changed: readonly string[] | null): boolean {
  return changed === null || changed.some(path => path.startsWith("native/") || CHECK_INPUTS.includes(path) || PACKAGE_INPUTS.includes(path));
}

/** The Rust engine that native/ocx-e2e compares with the TypeScript one. */
export const PARITY_ENGINE = "native/ocx-host";
/** The harness, the script that judges it with its import, and what the job installs: package.json pins Bun. */
export const PARITY_INPUTS: readonly string[] = [
  "native/ocx-e2e/", "scripts/ci/native-parity.ts", "scripts/git-repository-env.ts",
  ".github/actions/setup-project-bun/", "package.json", "bun.lock", "bunfig.toml",
];
/**
 * Whether the TypeScript and Rust engines have to be compared. src/ is not an input, so a change of the
 * TypeScript engine alone is compared by the next native change or by a manual run.
 */
export function selectsParity(crates: readonly Crate[], changed: readonly string[] | null): boolean {
  if (changed === null || changed.some(path => CHECK_INPUTS.includes(path))) return true;
  const engine = crates.find(crate => crate.dir === PARITY_ENGINE);
  if (!engine) throw new Error("no manifest for " + PARITY_ENGINE);
  return [...crateInputs(engine, crates), ...PARITY_INPUTS].some(input => changed.some(path => matchesInput(path, input)));
}

/** The crate that one suite of scripts/ci/netns-parity-e2e.ts builds and starts. */
export const NETNS_CRATE = "native/ocx-child";
/** What the suites of that script run or import besides, and what their job installs. */
export const NETNS_INPUTS: readonly string[] = [
  "src/", "scripts/", "native/ocx-e2e/", "tests/e2e-style/", "tests/helpers/", "tests/fixtures/", "tests/preload.ts",
  ".github/actions/setup-project-bun/", "package.json", "bun.lock", "bunfig.toml",
];
/** Whether the suites that need a network namespace have to run. Here src/ is an input: they start the TypeScript proxy. */
export function selectsNetnsParity(crates: readonly Crate[], changed: readonly string[] | null): boolean {
  if (changed === null || changed.some(path => CHECK_INPUTS.includes(path))) return true;
  const child = crates.find(crate => crate.dir === NETNS_CRATE);
  if (!child) throw new Error("no manifest for " + NETNS_CRATE);
  return [...crateInputs(child, crates), ...NETNS_INPUTS].some(input => changed.some(path => matchesInput(path, input)));
}

function git(args: string[]): string[] {
  const result = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe", env: withoutGitRepositoryEnv(process.env) });
  if (!result.success) throw new Error("git " + args[0] + " failed: " + result.stderr.toString().trim());
  return result.stdout.toString().split("\0").filter(Boolean);
}

if (import.meta.main) {
  const [mode, base, ...rest] = process.argv.slice(2);
  if (rest.length || (mode === "--all" ? base !== undefined : mode !== "--base" || !base || base.startsWith("-"))) {
    console.error("usage: rust-crates.ts --all | --base <commit>");
    process.exit(2);
  }
  const paths = git(["ls-files", "-z", "--", "native"]);
  const read = (path: string) => readFileSync(path, "utf8");
  const crates = discoverCrates(paths, read);
  checkPortPolicy(paths, crates.map(crate => crate.dir).filter(dir => !within(dir, FAMILY_ROOT)), read);
  // Without rename detection a file moved out of a crate still counts as a change to that crate.
  const changed = mode === "--all" ? null : git(["diff", "--name-only", "--no-renames", "-z", base!, "HEAD", "--"]);
  const selected = selectCrates(crates, changed);
  console.log("Checked here: " + selectCrates(crates, null).join(", "));
  console.log("Selected: " + (selected.join(", ") || "none"));
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, [
      "crates=" + selected.join(" "),
      "bun=" + (selected.includes("native/ocx-acp") || selected.includes("native/ocx-store")),
      "wasm=" + selected.includes("native/ocx-core-wasm"),
      "package=" + selectsPackageCheck(changed),
      "parity=" + selectsParity(crates, changed),
      "netns=" + selectsNetnsParity(crates, changed),
    ].join("\n") + "\n");
  }
}
