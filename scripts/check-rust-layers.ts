#!/usr/bin/env bun
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix, relative, resolve } from "node:path";

type TomlTable = Record<string, unknown>;

export const MAX_LAYER = 4;
export const UNSAFE_EXEMPT_CRATES: ReadonlySet<string> = new Set(["opencodex-child"]);
export const ALLOWED_WORKSPACE_EXCLUDES: ReadonlySet<string> = new Set(["goat2"]);

export const FORBIDDEN_TLS_CRATES: ReadonlySet<string> = new Set([
  "openssl", "openssl-sys", "native-tls", "tokio-native-tls", "hyper-tls",
  "aws-lc-rs", "aws-lc-sys", "aws-lc-fips-sys", "boring", "boring-sys", "rustls-openssl",
]);

export const FORBIDDEN_TLS_FEATURES: ReadonlySet<string> = new Set([
  "native-tls", "native-tls-vendored", "native-tls-alpn", "default-tls",
  "aws-lc-rs", "aws_lc_rs", "aws-lc-fips", "rustls-tls-aws-lc",
]);

export const SINGLE_VERSION_TLS_CRATES: readonly string[] = [
  "rustls", "ring", "tokio-rustls", "hyper-rustls", "rustls-webpki", "rustls-pki-types",
];

export const WASM_FORBIDDEN_CRATES: ReadonlySet<string> = new Set([
  "tokio", "tokio-util", "async-std", "smol", "futures-executor",
  "reqwest", "hyper", "hyper-util", "hyper-rustls", "rustls", "tokio-rustls",
  "native-tls", "tokio-native-tls", "hyper-tls", "openssl", "openssl-sys",
  "mio", "socket2", "tower", "h2", "http-body",
  "tempfile", "rustix", "process-wrap", "windows-sys", "nix", "fs2", "walkdir", "notify",
  "chrono", "time", "getrandom", "rand",
]);

interface DepSpec {
  depKey: string;
  pkgName: string;
  kind: "normal" | "dev" | "build";
  path?: string;
  features: string[];
  workspace: boolean;
}

interface MemberInfo {
  relDir: string;
  absDir: string;
  manifestPath: string;
  name: string;
  layer: number | null;
  manifest: TomlTable;
  deps: DepSpec[];
}

interface LockPackage {
  name: string;
  version: string;
  source?: string;
  dependencies: string[];
}

export interface LayerCheckResult {
  ok: boolean;
  errors: string[];
  members: Array<{ name: string; relDir: string; layer: number | null }>;
}

const isTable = (value: unknown): value is TomlTable =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

const UNSAFE_WEAKEN_RE = /#!?\s*\[\s*(?:allow|warn|expect)\s*\([^)]*\bunsafe_code\b[^)]*\)\s*\]/;

function parseTomlFile(filePath: string, errors: string[]): TomlTable | null {
  if (!existsSync(filePath)) {
    errors.push(`missing required file: ${filePath}`);
    return null;
  }
  try {
    const parsed = Bun.TOML.parse(readFileSync(filePath, "utf8"));
    if (!isTable(parsed)) {
      errors.push(`expected TOML table in ${filePath}`);
      return null;
    }
    return parsed;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    errors.push(`failed to parse ${filePath}: ${detail}`);
    return null;
  }
}

function parseDepTable(
  table: unknown,
  kind: "normal" | "dev" | "build",
  workspaceDeps: TomlTable,
): DepSpec[] {
  if (!isTable(table)) return [];
  const specs: DepSpec[] = [];
  for (const [depKey, raw] of Object.entries(table)) {
    if (typeof raw === "string") {
      specs.push({ depKey, pkgName: depKey, kind, features: [], workspace: false });
      continue;
    }
    if (!isTable(raw)) continue;
    const workspace = raw.workspace === true;
    const wsRaw = workspace ? workspaceDeps[depKey] : undefined;
    const wsTable = isTable(wsRaw) ? wsRaw : undefined;
    const pkgName =
      typeof raw.package === "string"
        ? raw.package
        : typeof wsTable?.package === "string"
          ? wsTable.package
          : depKey;
    const depPath =
      typeof raw.path === "string"
        ? raw.path
        : typeof wsTable?.path === "string"
          ? wsTable.path
          : undefined;
    const features = [...stringList(wsTable?.features), ...stringList(raw.features)];
    specs.push({ depKey, pkgName, kind, path: depPath, features, workspace });
  }
  return specs;
}

function collectManifestDeps(manifest: TomlTable, workspaceDeps: TomlTable): DepSpec[] {
  const specs: DepSpec[] = [
    ...parseDepTable(manifest.dependencies, "normal", workspaceDeps),
    ...parseDepTable(manifest["dev-dependencies"], "dev", workspaceDeps),
    ...parseDepTable(manifest["build-dependencies"], "build", workspaceDeps),
  ];
  if (isTable(manifest.target)) {
    for (const targetEntry of Object.values(manifest.target)) {
      if (!isTable(targetEntry)) continue;
      specs.push(
        ...parseDepTable(targetEntry.dependencies, "normal", workspaceDeps),
        ...parseDepTable(targetEntry["dev-dependencies"], "dev", workspaceDeps),
        ...parseDepTable(targetEntry["build-dependencies"], "build", workspaceDeps),
      );
    }
  }
  return specs;
}

function readLayer(manifest: TomlTable): { layer: number | null; error?: string } {
  const pkg = isTable(manifest.package) ? manifest.package : null;
  const meta = pkg && isTable(pkg.metadata) ? pkg.metadata : null;
  const ocx = meta && isTable(meta.ocx) ? meta.ocx : null;
  if (!ocx || !Object.hasOwn(ocx, "layer")) {
    return { layer: null, error: "missing [package.metadata.ocx] layer" };
  }
  const value = ocx.layer;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_LAYER) {
    return {
      layer: null,
      error: `invalid [package.metadata.ocx] layer=${JSON.stringify(value)} (expected integer 0..=${MAX_LAYER})`,
    };
  }
  return { layer: value };
}

function resolveMemberTarget(
  member: MemberInfo,
  dep: DepSpec,
  byDir: Map<string, MemberInfo>,
  byName: Map<string, MemberInfo>,
): MemberInfo | undefined {
  if (dep.path) {
    const baseDir = dep.workspace ? "." : member.relDir;
    const normalized = posix.normalize(posix.join(baseDir, dep.path)).replace(/\/+$/, "");
    const targetByDir = byDir.get(normalized);
    if (targetByDir) return targetByDir;
  }
  return byName.get(dep.pkgName);
}

function collectRustFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === "target" || entry.name.startsWith(".")) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name.endsWith(".rs")) results.push(full);
    }
  }
  return results;
}

function scanUnlistedManifests(
  rootDir: string,
  memberSet: ReadonlySet<string>,
  errors: string[],
): void {
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === "target" || entry.name.startsWith(".")) continue;
      const full = join(current, entry.name);
      const rel = relative(rootDir, full).replaceAll("\\", "/");
      if (ALLOWED_WORKSPACE_EXCLUDES.has(rel)) continue;
      const manifestPath = join(full, "Cargo.toml");
      if (existsSync(manifestPath)) {
        const parsed = parseTomlFile(manifestPath, errors);
        if (parsed && isTable(parsed.workspace)) {
          errors.push(`native/${rel}/Cargo.toml defines a nested [workspace] outside the root workspace`);
        }
        if (parsed && isTable(parsed.package) && !memberSet.has(rel)) {
          errors.push(`native/${rel}/Cargo.toml is not listed in native/Cargo.toml [workspace].members`);
        }
      }
      stack.push(full);
    }
  }
}

function checkWorkspaceLintsAndUnsafe(
  workspaceTable: TomlTable,
  members: readonly MemberInfo[],
  errors: string[],
): void {
  const wsLints = isTable(workspaceTable.lints) ? workspaceTable.lints : null;
  const wsRust = wsLints && isTable(wsLints.rust) ? wsLints.rust : null;
  const wsClippy = wsLints && isTable(wsLints.clippy) ? wsLints.clippy : null;
  if (wsRust?.unsafe_code !== "forbid") {
    errors.push('native/Cargo.toml must set [workspace.lints.rust] unsafe_code = "forbid"');
  }
  if (wsRust?.unsafe_op_in_unsafe_fn !== "deny") {
    errors.push('native/Cargo.toml must set [workspace.lints.rust] unsafe_op_in_unsafe_fn = "deny"');
  }
  if (wsClippy?.disallowed_methods !== "deny") {
    errors.push('native/Cargo.toml must set [workspace.lints.clippy] disallowed_methods = "deny"');
  }

  for (const member of members) {
    const lints = isTable(member.manifest.lints) ? member.manifest.lints : null;
    const inheritsWorkspace = lints?.workspace === true;
    const exempt = UNSAFE_EXEMPT_CRATES.has(member.name);

    if (!exempt) {
      if (!inheritsWorkspace) {
        errors.push(
          `${member.relDir}/Cargo.toml (${member.name}) must set [lints] workspace = true to inherit forbid(unsafe_code) and disallowed_methods`,
        );
      }
      for (const rsFile of collectRustFiles(member.absDir)) {
        const source = readFileSync(rsFile, "utf8");
        if (UNSAFE_WEAKEN_RE.test(source)) {
          errors.push(`${rsFile} weakens unsafe_code lint in non-exempt crate ${member.name}`);
        }
      }
      continue;
    }

    if (!inheritsWorkspace) {
      const rustLints = lints && isTable(lints.rust) ? lints.rust : null;
      const clippyLints = lints && isTable(lints.clippy) ? lints.clippy : null;
      if (rustLints?.unsafe_op_in_unsafe_fn !== "deny") {
        errors.push(
          `${member.relDir}/Cargo.toml (${member.name}) must set [lints.rust] unsafe_op_in_unsafe_fn = "deny"`,
        );
      }
      if (clippyLints?.disallowed_methods !== "deny") {
        errors.push(
          `${member.relDir}/Cargo.toml (${member.name}) must set [lints.clippy] disallowed_methods = "deny"`,
        );
      }
    }
  }
}

function parseLockPackages(lockTable: TomlTable): LockPackage[] {
  const rawList = Array.isArray(lockTable.package) ? lockTable.package : [];
  const packages: LockPackage[] = [];
  for (const raw of rawList) {
    if (!isTable(raw) || typeof raw.name !== "string" || typeof raw.version !== "string") continue;
    packages.push({
      name: raw.name,
      version: raw.version,
      source: typeof raw.source === "string" ? raw.source : undefined,
      dependencies: stringList(raw.dependencies),
    });
  }
  return packages;
}

function lockDepName(entry: string): string {
  return entry.split(/\s+/)[0] ?? entry;
}

function checkWasmPurity(
  members: readonly MemberInfo[],
  lockPackages: readonly LockPackage[],
  errors: string[],
): void {
  const wasm = members.find(member => member.name === "ocx-core-wasm");
  if (!wasm) {
    errors.push("workspace must include ocx-core-wasm");
    return;
  }
  if (wasm.layer !== 1) {
    errors.push(`ocx-core-wasm must declare layer = 1 (found ${String(wasm.layer)})`);
  }
  if (isTable(wasm.manifest.target) && Object.keys(wasm.manifest.target).length > 0) {
    errors.push("ocx-core-wasm/Cargo.toml must not declare platform-specific [target.*] dependencies");
  }

  const runtimeDirectDeps = wasm.deps.filter(dep => dep.kind !== "dev");
  for (const dep of runtimeDirectDeps) {
    if (WASM_FORBIDDEN_CRATES.has(dep.pkgName)) {
      errors.push(`ocx-core-wasm directly depends on forbidden impure crate ${dep.pkgName}`);
    }
  }

  const byName = new Map<string, LockPackage[]>();
  for (const pkg of lockPackages) {
    const list = byName.get(pkg.name);
    if (list) list.push(pkg);
    else byName.set(pkg.name, [pkg]);
  }

  const visited = new Set<string>();
  const queue: Array<{ name: string; chain: string[] }> = runtimeDirectDeps.map(dep => ({
    name: dep.pkgName,
    chain: ["ocx-core-wasm", dep.pkgName],
  }));

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current.name)) continue;
    visited.add(current.name);
    if (WASM_FORBIDDEN_CRATES.has(current.name)) {
      errors.push(`ocx-core-wasm purity violation: ${current.chain.join(" -> ")}`);
      continue;
    }
    for (const pkg of byName.get(current.name) ?? []) {
      for (const rawDep of pkg.dependencies) {
        const nextName = lockDepName(rawDep);
        if (!visited.has(nextName)) {
          queue.push({ name: nextName, chain: [...current.chain, nextName] });
        }
      }
    }
  }
}

function checkManifestTlsFeatures(members: readonly MemberInfo[], errors: string[]): void {
  for (const member of members) {
    const features = isTable(member.manifest.features) ? member.manifest.features : null;
    if (!features) continue;
    for (const [featureName, entries] of Object.entries(features)) {
      for (const rawEntry of stringList(entries)) {
        const slashIdx = rawEntry.indexOf("/");
        const targetFeature = slashIdx >= 0 ? rawEntry.slice(slashIdx + 1) : rawEntry;
        if (FORBIDDEN_TLS_FEATURES.has(targetFeature)) {
          errors.push(
            `${member.relDir}/Cargo.toml [features].${featureName} enables forbidden TLS feature ${rawEntry}`,
          );
        }
      }
    }
  }
}

function checkTlsStack(
  members: readonly MemberInfo[],
  workspaceDeps: TomlTable,
  lockPackages: readonly LockPackage[],
  errors: string[],
): void {
  const manifestChecks: Array<{ label: string; deps: DepSpec[] }> = [
    { label: "native/Cargo.toml [workspace.dependencies]", deps: parseDepTable(workspaceDeps, "normal", {}) },
    ...members.map(member => ({ label: `${member.relDir}/Cargo.toml`, deps: member.deps })),
  ];
  for (const { label, deps } of manifestChecks) {
    for (const dep of deps) {
      if (FORBIDDEN_TLS_CRATES.has(dep.pkgName)) {
        errors.push(`${label} declares forbidden TLS crate ${dep.pkgName}`);
      }
      for (const feature of dep.features) {
        if (FORBIDDEN_TLS_FEATURES.has(feature)) {
          errors.push(`${label} enables forbidden TLS feature ${feature} on ${dep.depKey}`);
        }
      }
    }
  }
  checkManifestTlsFeatures(members, errors);

  const versionsByName = new Map<string, Set<string>>();
  for (const pkg of lockPackages) {
    if (FORBIDDEN_TLS_CRATES.has(pkg.name)) {
      errors.push(`native/Cargo.lock contains forbidden TLS crate ${pkg.name}@${pkg.version}`);
    }
    const set = versionsByName.get(pkg.name) ?? new Set<string>();
    set.add(pkg.version);
    versionsByName.set(pkg.name, set);
  }

  for (const crateName of SINGLE_VERSION_TLS_CRATES) {
    const versions = versionsByName.get(crateName);
    if (versions && versions.size > 1) {
      errors.push(
        `native/Cargo.lock contains multiple versions of ${crateName}: ${[...versions].sort().join(", ")}`,
      );
    }
  }

  const rustlsPackages = lockPackages.filter(pkg => pkg.name === "rustls");
  if (rustlsPackages.length > 0) {
    if (!versionsByName.has("ring")) {
      errors.push("native/Cargo.lock includes rustls without ring crypto provider");
    }
    for (const rustlsPkg of rustlsPackages) {
      const depNames = new Set(rustlsPkg.dependencies.map(lockDepName));
      if (!depNames.has("ring")) {
        errors.push(`rustls@${rustlsPkg.version} in native/Cargo.lock does not depend on ring`);
      }
    }
  }
}

function matchesGitAllowPrefix(sourceUrl: string, rawPrefix: string): boolean {
  const prefix = rawPrefix.trim().replace(/\/+$/, "");
  if (prefix.length === 0) return false;
  if (sourceUrl === prefix) return true;
  if (!sourceUrl.startsWith(prefix)) return false;
  const tail = sourceUrl.slice(prefix.length);
  return tail.startsWith("/") || tail.startsWith("?") || tail.startsWith("#") || tail.startsWith(".git");
}

function checkDenySources(
  denyTable: TomlTable,
  lockPackages: readonly LockPackage[],
  errors: string[],
): void {
  const sources = isTable(denyTable.sources) ? denyTable.sources : null;
  if (sources?.["unknown-registry"] !== "deny" || sources?.["unknown-git"] !== "deny") {
    errors.push('native/deny.toml [sources] must set unknown-registry = "deny" and unknown-git = "deny"');
  }
  const allowedRegistries = new Set(stringList(sources?.["allow-registry"]).map(url => `registry+${url}`));
  const allowedGit = stringList(sources?.["allow-git"]);
  for (const prefix of allowedGit) {
    if (prefix.trim().length === 0) {
      errors.push("native/deny.toml [sources].allow-git must not contain empty entries");
    }
  }
  for (const pkg of lockPackages) {
    if (!pkg.source) continue;
    const okRegistry = allowedRegistries.has(pkg.source);
    const okGit =
      pkg.source.startsWith("git+") &&
      allowedGit.some(prefix => matchesGitAllowPrefix(pkg.source!.slice("git+".length), prefix));
    if (!okRegistry && !okGit) {
      errors.push(`native/Cargo.lock package ${pkg.name}@${pkg.version} uses disallowed source ${pkg.source}`);
    }
  }
}

function checkDenyConfig(
  nativeDir: string,
  lockPackages: readonly LockPackage[],
  errors: string[],
): void {
  const denyTable = parseTomlFile(join(nativeDir, "deny.toml"), errors);
  if (!denyTable) return;

  const advisories = isTable(denyTable.advisories) ? denyTable.advisories : null;
  if (advisories?.version !== 2 || advisories?.yanked !== "deny") {
    errors.push('native/deny.toml [advisories] must set version = 2 and yanked = "deny"');
  }

  const licenses = isTable(denyTable.licenses) ? denyTable.licenses : null;
  if (licenses?.version !== 2) {
    errors.push("native/deny.toml must set [licenses] version = 2");
  }
  const allowedLicenses = stringList(licenses?.allow);
  if (allowedLicenses.length === 0) {
    errors.push("native/deny.toml [licenses] must declare a non-empty allow list");
  }
  for (const lic of allowedLicenses) {
    if (/\b(?:A|L)?GPL\b/i.test(lic)) {
      errors.push(`native/deny.toml [licenses] must not allow copyleft license ${lic}`);
    }
  }

  const bans = isTable(denyTable.bans) ? denyTable.bans : null;
  if (bans?.wildcards !== "deny") {
    errors.push('native/deny.toml must set [bans] wildcards = "deny"');
  }
  const bannedCrates = new Set<string>();
  if (Array.isArray(bans?.deny)) {
    for (const item of bans.deny) {
      if (typeof item === "string") bannedCrates.add(item);
      else if (isTable(item) && typeof item.crate === "string") bannedCrates.add(item.crate);
      else if (isTable(item) && typeof item.name === "string") bannedCrates.add(item.name);
    }
  }
  for (const required of FORBIDDEN_TLS_CRATES) {
    if (!bannedCrates.has(required)) {
      errors.push(`native/deny.toml [bans].deny must include ${required}`);
    }
  }

  checkDenySources(denyTable, lockPackages, errors);
}

export function checkRustLayers(nativeDir: string): LayerCheckResult {
  const errors: string[] = [];
  const rootDir = resolve(nativeDir);
  const rootManifest = parseTomlFile(join(rootDir, "Cargo.toml"), errors);
  if (!rootManifest || !isTable(rootManifest.workspace)) {
    errors.push("native/Cargo.toml must define a [workspace] table");
    return { ok: false, errors, members: [] };
  }

  const workspaceTable = rootManifest.workspace;
  const memberDirs = stringList(workspaceTable.members).map(dir => posix.normalize(dir).replace(/\/+$/, ""));
  const excludeDirs = stringList(workspaceTable.exclude).map(dir => posix.normalize(dir).replace(/\/+$/, ""));
  if (memberDirs.length === 0) {
    errors.push("native/Cargo.toml [workspace].members must be non-empty");
    return { ok: false, errors, members: [] };
  }
  for (const excluded of excludeDirs) {
    if (!ALLOWED_WORKSPACE_EXCLUDES.has(excluded)) {
      errors.push(`native/Cargo.toml [workspace].exclude contains disallowed entry ${excluded}`);
    }
  }
  const workspaceDeps = isTable(workspaceTable.dependencies) ? workspaceTable.dependencies : {};
  scanUnlistedManifests(rootDir, new Set(memberDirs), errors);

  const members: MemberInfo[] = [];
  for (const relDir of memberDirs) {
    const absDir = join(rootDir, relDir);
    const manifestPath = join(absDir, "Cargo.toml");
    const manifest = parseTomlFile(manifestPath, errors);
    if (!manifest) continue;
    const pkg = isTable(manifest.package) ? manifest.package : null;
    if (!pkg || typeof pkg.name !== "string" || pkg.name.length === 0) {
      errors.push(`${relDir}/Cargo.toml must declare [package] name`);
      continue;
    }
    const { layer, error } = readLayer(manifest);
    if (error) errors.push(`${relDir}/Cargo.toml (${pkg.name}): ${error}`);
    members.push({
      relDir,
      absDir,
      manifestPath,
      name: pkg.name,
      layer,
      manifest,
      deps: collectManifestDeps(manifest, workspaceDeps),
    });
  }

  const byDir = new Map(members.map(member => [member.relDir, member]));
  const byName = new Map(members.map(member => [member.name, member]));
  for (const member of members) {
    if (member.layer === null) continue;
    for (const dep of member.deps) {
      const target = resolveMemberTarget(member, dep, byDir, byName);
      if (!target || target.layer === null) continue;
      if (target.layer >= member.layer) {
        errors.push(
          `layer violation: ${member.name} (layer ${member.layer}) cannot depend on ${target.name} (layer ${target.layer}) via ${dep.kind} dependency`,
        );
      }
    }
  }

  checkWorkspaceLintsAndUnsafe(workspaceTable, members, errors);

  const lockTable = parseTomlFile(join(rootDir, "Cargo.lock"), errors);
  const lockPackages = lockTable ? parseLockPackages(lockTable) : [];
  if (lockTable) {
    checkWasmPurity(members, lockPackages, errors);
    checkTlsStack(members, workspaceDeps, lockPackages, errors);
    checkDenyConfig(rootDir, lockPackages, errors);
  }

  return {
    ok: errors.length === 0,
    errors,
    members: members.map(({ name, relDir, layer }) => ({ name, relDir, layer })),
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let nativeDir = resolve(import.meta.dir, "..", "native");
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--native-dir" && args[i + 1]) {
      nativeDir = resolve(args[i + 1]!);
      i += 1;
    } else {
      console.error("usage: check-rust-layers.ts [--native-dir <path>]");
      process.exit(2);
    }
  }
  const result = checkRustLayers(nativeDir);
  if (!result.ok) {
    for (const error of result.errors) console.error(`ERROR: ${error}`);
    process.exit(1);
  }
  const summary = result.members.map(member => `${member.name}=L${member.layer}`).join(", ");
  console.log(`check-rust-layers passed (${result.members.length} members: ${summary})`);
}
