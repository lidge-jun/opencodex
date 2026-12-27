/** The manifest of the native/goat2 workspace, made from family.lock and the manifests of its crates. */
import { posix } from "node:path";
import { FamilyError, isTable, tomlTable, type FamilyLock, type Toml, type TomlTable, type WorkspaceSettings } from "./lock";

export type Manifests = ReadonlyMap<string, TomlTable>;
export const parseManifest = (path: string, bytes: Uint8Array | string): TomlTable => {
  try { return Bun.TOML.parse(typeof bytes === "string" ? bytes : Buffer.from(bytes).toString()) as TomlTable; }
  catch (error) { throw new FamilyError(path + " is not valid TOML: " + (error as Error).message); }
};

const DEPENDENCY_TABLES = ["dependencies", "dev-dependencies", "build-dependencies"];
function dependencyTables(manifest: TomlTable): TomlTable[] {
  const holders = [manifest, ...(isTable(manifest.target) ? Object.values(manifest.target).filter(isTable) : [])];
  return holders.flatMap(holder => DEPENDENCY_TABLES.map(name => holder[name])).filter(isTable);
}

/** What the crates take from the workspace manifest, as names, and the crates they name by path. */
export function inherited(crates: Manifests): { package: string[]; dependencies: string[]; lints: boolean; paths: { from: string; path: string }[] } {
  const fields = new Set<string>();
  const dependencies = new Set<string>();
  const paths: { from: string; path: string }[] = [];
  let lints = false;
  for (const [dir, manifest] of crates) {
    for (const [name, value] of Object.entries(isTable(manifest.package) ? manifest.package : {})) if (isTable(value) && value.workspace === true) fields.add(name);
    if (isTable(manifest.lints) && manifest.lints.workspace === true) lints = true;
    for (const table of dependencyTables(manifest)) {
      for (const [name, value] of Object.entries(table)) {
        if (!isTable(value)) continue;
        if (value.workspace === true) dependencies.add(name);
        if (typeof value.path === "string") paths.push({ from: dir, path: posix.normalize(posix.join(dir, value.path)) });
      }
    }
  }
  return { package: [...fields].sort(), dependencies: [...dependencies].sort(), lints, paths };
}

/** Takes the settings the crates inherit from the upstream workspace manifest. */
export function selectWorkspace(upstream: TomlTable, crates: Manifests): WorkspaceSettings {
  const workspace = isTable(upstream.workspace) ? upstream.workspace : {};
  const used = inherited(crates);
  const pick = (table: Toml | undefined, names: readonly string[], what: string): TomlTable => Object.fromEntries(names.map(name => {
    const value = isTable(table) ? table[name] : undefined;
    if (value === undefined) throw new FamilyError("the upstream workspace has no " + what + " " + name);
    return [name, value];
  }));
  return {
    resolver: typeof workspace.resolver === "string" ? workspace.resolver : "3",
    package: pick(workspace.package, used.package, "package field"),
    dependencies: pick(workspace.dependencies, used.dependencies, "dependency"),
    lints: used.lints && isTable(workspace.lints) ? workspace.lints : {},
  };
}

/** Problems that keep the crates from building on what the lock records. */
export function workspaceProblems(lock: FamilyLock, crates: Manifests): string[] {
  const used = inherited(crates);
  const problems: string[] = [];
  const compare = (what: string, names: readonly string[], table: TomlTable): void => {
    for (const name of names) if (!(name in table)) problems.push("a crate inherits the workspace " + what + " " + name + ", which family.lock does not have");
    for (const name of Object.keys(table)) if (!names.includes(name)) problems.push("family.lock has the workspace " + what + " " + name + ", which no crate uses");
  };
  compare("package field", used.package, lock.workspace.package);
  compare("dependency", used.dependencies, lock.workspace.dependencies);
  const shared = Object.values(lock.workspace.dependencies).flatMap(value => isTable(value) && typeof value.path === "string" ? [{ from: "the workspace", path: posix.normalize(value.path) }] : []);
  for (const { from, path } of [...used.paths, ...shared]) if (!crates.has(path)) problems.push(from + " depends on " + path + ", which is not imported");
  return problems;
}

export function renderWorkspace(lock: FamilyLock, crates: Manifests): string {
  return [
    "# Written by scripts/family from family.lock. Do not edit it: bun run family:check compares every byte.",
    "# The crates are unchanged copies from " + lock.upstream.repository + ". The values below are",
    "# the ones they inherit there. native/BUILDING.md describes how to update them.",
    "[workspace]",
    "resolver = " + JSON.stringify(lock.workspace.resolver),
    "members = [",
    ...[...crates.keys()].sort().map(dir => "  " + JSON.stringify(dir) + ","),
    "]", "",
    ...tomlTable("workspace.package", lock.workspace.package),
    ...tomlTable("workspace.dependencies", lock.workspace.dependencies),
    ...Object.entries(lock.workspace.lints).filter((entry): entry is [string, TomlTable] => isTable(entry[1])).flatMap(([tool, table]) => tomlTable("workspace.lints." + tool, table)),
    "[profile.dev]",
    "# As in the other native crates: no debug bundles and no incremental state for each worktree.",
    "debug = false",
    "incremental = false",
  ].join("\n") + "\n";
}
