/**
 * Checks a staged npm package has to pass while the running proxy still serves (U-09a), and the
 * evidence that tells later whether an install changed. Node builtins and builtin-only helpers: the
 * Node launcher (bin/ocx.mjs) loads this file.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, posix, relative, sep } from "node:path";
import { isRealBunBinary } from "../lib/bun-binary-validator.mjs";
import { launcherProbeDirectory, probeOptions } from "./bun-probe-policy.mjs";
import { observedInstallIdentity } from "./lkg.mjs";
import { probeSpawnSync } from "./mutation-guard.mjs";
import { installedPackageVersion } from "./transactional-install.mjs";

const MAX_TREE_ENTRIES = 200_000;
const MAX_TARBALL_BYTES = 256 * 1024 * 1024;
const MAX_LOCKFILE_BYTES = 64 * 1024 * 1024;
const PROBE_TIMEOUT_MS = 30_000;
/** A first start can lose its whole budget to an on-access virus scan. */
const PROBE_ATTEMPTS = 2;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const HTTP_URL = /^https?:\/\/[^\s\0-\x1f\x7f]+$/;
const LIFECYCLE_SCRIPTS = ["preinstall", "install", "postinstall", "prepare"];

function inside(path, root) {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}

/**
 * One hash over every entry below a package folder: type, size, times, inode, mode and link text.
 * Contents are not read, because this also runs while the proxy is down. The change time covers a
 * rewrite that restores size and modification time, as far as the file system records it. Renaming
 * the package folder changes nothing here, so the same tree can be recognised at its next place.
 *
 * With selfContained, a link that is absolute, dangling or leaves the folder is an error. Otherwise the
 * place an outside link leads to is part of the evidence.
 */
export function fingerprintTree(root, { selfContained = false } = {}) {
  const hash = createHash("sha256"), base = realpathSync(root), seen = new Set([base]);
  let entries = 0;
  const record = (name, path, stat) => {
    if ((entries += 1) > MAX_TREE_ENTRIES) throw new Error("the package has too many files to check");
    const text = stat.isSymbolicLink() ? readlinkSync(path) : "";
    hash.update(JSON.stringify([name, text, ...[stat.mode, stat.size, stat.ino, stat.mtimeNs, stat.ctimeNs].map(String)]) + "\n");
    if (stat.isSymbolicLink()) follow(name, path, text);
    else if (stat.isDirectory()) walk(name, path);
  };
  const walk = (name, directory) => {
    for (const entry of readdirSync(directory).sort()) {
      const path = join(directory, entry);
      record(name + "/" + entry, path, lstatSync(path, { bigint: true }));
    }
  };
  const follow = (name, path, text) => {
    let target;
    try { target = realpathSync(path); } catch { /* dangling */ }
    if (selfContained && (!target || isAbsolute(text) || !inside(target, base))) throw new Error("a link leaves the package: " + name);
    if (!target || inside(target, base) || seen.has(target)) return;
    seen.add(target);
    record("@" + target, target, statSync(target, { bigint: true }));
  };
  walk("", base);
  return hash.digest("hex");
}

/**
 * The version and folder identity as the activation journal records them, and the hash of the whole tree. A
 * folder that is a link, or that another user could write to, is refused by the identity reader.
 */
export function observeInstall(root, { selfContained = false } = {}) {
  const { version, identity } = observedInstallIdentity(root);
  if (typeof version !== "string" || !version || typeof identity !== "string" || !identity) throw new Error("the package has no readable version or identity");
  return Object.freeze({ root, version, identity, fingerprint: fingerprintTree(root, { selfContained }) });
}

/** The same tree, wherever it is now. */
export function sameInstall(left, right) {
  return left.version === right.version && left.identity === right.identity && left.fingerprint === right.fingerprint;
}

/** The one regular .tgz file in a folder, or undefined. Used on the fallback pack+install path. */
export function singleTarball(directory) {
  try {
    const names = readdirSync(directory);
    if (names.length !== 1 || !names[0].endsWith(".tgz")) return undefined;
    const path = join(directory, names[0]), stat = lstatSync(path);
    return stat.isFile() && stat.size > 0 && stat.size <= MAX_TARBALL_BYTES ? path : undefined;
  } catch { return undefined; }
}

export function sha512Integrity(path) {
  return "sha512-" + createHash("sha512").update(readFileSync(path)).digest("base64");
}

const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);

function readStageHiddenLock(stageRoot) {
  try {
    const lockPath = join(stageRoot, "node_modules", ".package-lock.json");
    const stat = lstatSync(lockPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > MAX_LOCKFILE_BYTES) return null;
    if (realpathSync(lockPath) !== join(realpathSync(stageRoot), relative(stageRoot, lockPath))) return null;
    const parsed = JSON.parse(readFileSync(lockPath, "utf8"));
    const packages = parsed?.packages;
    return isRecord(packages) ? packages : null;
  } catch { return null; }
}

/**
 * Whether npm's hidden lockfile in this stage is a direct regular file recording that the staged
 * package was installed as a direct production entry with the exact target version and sha512.
 */
export function lockedInstallIntegrityMatches(stageRoot, pkgName, { version, integrity }) {
  const packages = readStageHiddenLock(stageRoot);
  const key = "node_modules/" + pkgName;
  if (!packages || !Object.hasOwn(packages, key)) return false;
  const entry = packages[key];
  return Boolean(isRecord(entry)
    && Object.hasOwn(entry, "version") && Object.hasOwn(entry, "integrity")
    && entry.version === version && entry.integrity === integrity
    && entry.link !== true && entry.inBundle !== true && entry.extraneous !== true
    && entry.dev !== true && entry.optional !== true && entry.peer !== true && entry.devOptional !== true);
}

/**
 * Whether shallow staging placed only the target package under <stage>/node_modules (no hoisted
 * sibling packages from peer dependencies or pre-8.18 npm ignoring --install-strategy=shallow).
 */
export function stageHasOnlyTargetPackage(stageRoot, pkgName) {
  try {
    const modulesDir = join(stageRoot, "node_modules");
    const parts = pkgName.split("/");
    const top = readdirSync(modulesDir).filter(name => !name.startsWith("."));
    if (top.length !== 1 || top[0] !== parts[0]) return false;
    if (parts.length === 1) return true;
    const scoped = readdirSync(join(modulesDir, parts[0])).filter(name => !name.startsWith("."));
    return scoped.length === 1 && scoped[0] === parts[1];
  } catch { return false; }
}

/**
 * Whether the staged `bun` dependency is a real direct registry package under <stagedPackage>/node_modules/bun
 * (not a symlink, bundled entry, extraneous entry, npm alias, or non-HTTP resolved spec).
 */
export function stagedBunEntrySafe(stageRoot, pkgName, stagedPackage) {
  try {
    const bunDir = join(stagedPackage, "node_modules", "bun");
    const bunStat = lstatSync(bunDir);
    if (!bunStat.isDirectory() || bunStat.isSymbolicLink()) return false;
    const base = realpathSync(stagedPackage);
    if (realpathSync(bunDir) !== join(base, "node_modules", "bun")) return false;
    const pkgPath = join(bunDir, "package.json");
    const pkgStat = lstatSync(pkgPath);
    if (!pkgStat.isFile() || pkgStat.isSymbolicLink()) return false;
    if (realpathSync(pkgPath) !== join(base, "node_modules", "bun", "package.json")) return false;
    const bunPkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    if (!isRecord(bunPkg) || bunPkg.name !== "bun") return false;
    const packages = readStageHiddenLock(stageRoot);
    const key = "node_modules/" + pkgName + "/node_modules/bun";
    if (!packages || !Object.hasOwn(packages, key)) return false;
    // Refuse if any other bun package sits in the tree, so `npm rebuild bun` can only rebuild this direct verified entry.
    for (const other of Object.keys(packages)) {
      if (other !== key && (other === "node_modules/bun" || other.endsWith("/node_modules/bun"))) return false;
    }
    const entry = packages[key];
    if (!isRecord(entry)) return false;
    if (entry.link === true || entry.inBundle === true || entry.extraneous === true || entry.dev === true || entry.peer === true) return false;
    if (Object.hasOwn(entry, "name") && entry.name !== "bun") return false;
    if (Object.hasOwn(entry, "resolved") && (typeof entry.resolved !== "string" || !HTTP_URL.test(entry.resolved))) return false;
    return true;
  } catch { return false; }
}

/** Whether the staged `bun` package declares a lifecycle script or native build requiring `npm rebuild bun`. */
export function bunNeedsRebuild(stagedPackage) {
  try {
    const bunDir = join(stagedPackage, "node_modules", "bun");
    const pkgPath = join(bunDir, "package.json");
    const stat = lstatSync(pkgPath);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    if (!isRecord(pkg)) return false;
    if (pkg.gypfile === true || lstatSync(join(bunDir, "binding.gyp"), { throwIfNoEntry: false }) !== undefined) return true;
    const scripts = pkg.scripts;
    return isRecord(scripts) && LIFECYCLE_SCRIPTS.some(key => Object.hasOwn(scripts, key) && typeof scripts[key] === "string" && scripts[key].trim() !== "");
  } catch { return false; }
}

/** Normalize package.json `bin` the same way npm's npm-normalize-package-bin does. */
export function normalizePackageBin(bin, pkgName) {
  if (bin === undefined || bin === "") return undefined;
  let raw;
  if (typeof bin === "string") {
    if (typeof pkgName !== "string" || !pkgName) return null;
    raw = { [pkgName]: bin };
  } else if (isRecord(bin)) {
    raw = bin;
  } else {
    return null;
  }
  const entries = [];
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(key)) return null;
    const value = raw[key];
    if (typeof value !== "string") return null;
    const base = posix.join("/", posix.basename(key.replace(/\\|:/g, "/"))).slice(1);
    if (!base || FORBIDDEN_KEYS.has(base)) continue;
    const target = posix.join("/", value.replace(/\\/g, "/")).slice(1);
    if (!target) continue;
    entries.push([base, target]);
  }
  if (entries.length === 0) return undefined;
  entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const clean = {};
  for (const [base, target] of entries) clean[base] = target;
  return clean;
}

function stringMap(value) {
  if (value === undefined) return {};
  if (!isRecord(value)) return null;
  const out = Object.create(null);
  for (const [key, entry] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key) || typeof entry !== "string") return null;
    out[key] = entry;
  }
  return out;
}

function normalizedStringList(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(item => typeof item !== "string")) return null;
  return [...new Set(value)].sort();
}

function normalizedBundled(value, deps) {
  if (value === undefined || value === false) return [];
  // Matches npm's read-package-json-fast (fixBundled runs before pruneRepeatedOptionals):
  // bundleDependencies: true expands to Object.keys(dependencies || {}) only.
  if (value === true) return Object.keys(deps).sort();
  if (!Array.isArray(value) || value.some(item => typeof item !== "string")) return null;
  return [...new Set(value)].sort();
}

function normalizedDepGraph(source, pkgName) {
  if (!isRecord(source)) return null;
  const optional = stringMap(source.optionalDependencies);
  const deps = stringMap(source.dependencies);
  const peer = stringMap(source.peerDependencies);
  if (!optional || !deps || !peer) return null;
  const prod = Object.create(null);
  for (const key of Object.keys(deps).sort()) if (!Object.hasOwn(optional, key)) prod[key] = deps[key];
  const optSorted = Object.create(null);
  for (const key of Object.keys(optional).sort()) optSorted[key] = optional[key];
  const peerSorted = Object.create(null);
  for (const key of Object.keys(peer).sort()) peerSorted[key] = peer[key];
  const peerMeta = source.peerDependenciesMeta;
  const optionalPeers = [];
  if (peerMeta !== undefined) {
    if (!isRecord(peerMeta)) return null;
    for (const [key, meta] of Object.entries(peerMeta)) {
      if (FORBIDDEN_KEYS.has(key) || !isRecord(meta)) return null;
      if (meta.optional === true) optionalPeers.push(key);
    }
    optionalPeers.sort();
  }
  const bundleA = normalizedBundled(source.bundleDependencies, deps);
  const bundleB = normalizedBundled(source.bundledDependencies, deps);
  if (!bundleA || !bundleB) return null;
  if (source.bundleDependencies !== undefined && source.bundledDependencies !== undefined
    && JSON.stringify(bundleA) !== JSON.stringify(bundleB)) return null;
  const bundled = source.bundleDependencies !== undefined ? bundleA : bundleB;
  const os = normalizedStringList(source.os);
  const cpu = normalizedStringList(source.cpu);
  const bin = normalizePackageBin(source.bin, pkgName ?? source.name);
  if (!os || !cpu || bin === null) return null;
  return { prod, optSorted, peerSorted, optionalPeers, bundled, os, cpu, bin: bin ?? {} };
}

/**
 * Whether the unpacked sha512-verified package.json declares the same dependency and runtime
 * metadata (deps, optionalDeps, peerDeps, bundledDeps, os, cpu, bin, shrinkwrap) that
 * resolveTarget pinned in package-lock.json before npm ran.
 */
export function manifestDepsMatch(manifest, expected, { pkgName, hasShrinkwrap = false } = {}) {
  const name = pkgName ?? (isRecord(manifest) && typeof manifest.name === "string" ? manifest.name : undefined);
  const actual = normalizedDepGraph(manifest, name);
  const pinned = normalizedDepGraph(expected ?? {}, name);
  if (!actual || !pinned) return false;
  return Boolean(hasShrinkwrap) === Boolean(expected?.hasShrinkwrap)
    && JSON.stringify(actual) === JSON.stringify(pinned);
}

/** Operator, up to three parts, prerelease. npm's grammar; build metadata has no meaning in it. */
const COMPARATOR = /^(>=|<=|>|<|=|\^|~)?v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** Semver order of prerelease texts. A release has none and comes last. "0" is the first one there is. */
function comparePrerelease(left, right) {
  if (left === right) return 0;
  if (!left || !right) return left ? -1 : 1;
  const [a, b] = [left.split("."), right.split(".")];
  for (let i = 0; ; i += 1) {
    if (a[i] === undefined || b[i] === undefined) return a.length - b.length;
    if (a[i] === b[i]) continue;
    const numeric = [a[i], b[i]].map(part => /^\d+$/.test(part));
    if (numeric[0] && numeric[1]) return Number(a[i]) - Number(b[i]);
    return numeric[0] || (!numeric[1] && a[i] < b[i]) ? -1 : 1;
  }
}

const compare = (left, right) => left[0] - right[0] || left[1] - right[1] || left[2] - right[2] || comparePrerelease(left[3], right[3]);

function comparatorHolds(version, [, operator = "=", ...parts]) {
  const [major, minor, patch] = parts.slice(0, 3).map(part => part === undefined || !/^\d+$/.test(part) ? undefined : Number(part));
  if (major === undefined) return operator !== "<" && operator !== ">";
  // An incomplete version stands for all of its versions, from the first prerelease up to "end".
  const partial = minor === undefined || patch === undefined;
  const low = [major, minor ?? 0, minor === undefined ? 0 : patch ?? 0, partial ? "0" : parts[3]];
  const nextMajor = [major + 1, 0, 0, "0"], nextMinor = [major, (minor ?? 0) + 1, 0, "0"], nextPatch = [major, minor ?? 0, (patch ?? 0) + 1, "0"];
  const end = minor === undefined ? nextMajor : nextMinor;
  const order = compare(version, low), within = limit => order >= 0 && compare(version, limit) < 0;
  switch (operator) {
    case ">=": return order >= 0;
    case ">": return partial ? compare(version, end) >= 0 : order > 0;
    case "<": return order < 0;
    case "<=": return partial ? compare(version, end) < 0 : order <= 0;
    case "~": return within(end);
    case "^": return within(major > 0 || minor === undefined ? nextMajor : minor > 0 || patch === undefined ? nextMinor : nextPatch);
    default: return partial ? within(end) : order === 0;
  }
}

/**
 * Whether a Node version satisfies an engines range, by the rule of npm's own engine check (semver with
 * includePrerelease). Undefined when the range cannot be read.
 */
export function nodeSatisfies(nodeVersion, range) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(nodeVersion);
  if (!match || typeof range !== "string") return undefined;
  const version = [...match.slice(1, 4).map(Number), match[4]];
  // npm lets a hyphen range start at the first prerelease of its lower version.
  const hyphen = (_, low, high) => ">=" + (/^[^+]*-/.test(low) ? low : low.replace(/\+.*/, "") + "-0") + " <=" + high;
  const alternatives = range.split("||").map(part => part.trim().replace(/^(\S+)\s+-\s+(\S+)$/, hyphen).replace(/~>/g, "~").replace(/([<>=^~])\s+/g, "$1").split(/\s+/)
    .filter(Boolean).map(token => token.match(COMPARATOR)));
  if (alternatives.some(comparators => comparators.includes(null))) return undefined;
  return alternatives.some(comparators => comparators.every(comparator => comparatorHolds(version, comparator)));
}

/** The environment and folder in which the staged version is started, away from the user's homes. */
function privateProbeOptions(launcher, probeHome, environment) {
  const options = probeOptions(environment, launcherProbeDirectory(launcher));
  for (const key of Object.keys(options.env)) {
    // An override would test another Bun than the staged one.
    if (["OPENCODEX_BUN_PATH", "OPENCODEX_HOME", "CODEX_HOME"].includes(key.toUpperCase())) delete options.env[key];
  }
  Object.assign(options.env, { OPENCODEX_HOME: probeHome, CODEX_HOME: probeHome, OCX_NO_DESKTOP_HANDOFF: "1" });
  return options;
}

/**
 * Start the staged Bun and then the staged launcher with --version. Returns why the stage cannot be
 * used, or undefined. Neither start sees the user's OpenCodex or Codex home.
 */
export function stagedRuntimeRefusal({ stagedPackage, version, node, probeHome, environment = process.env, probe = probeSpawnSync }) {
  const manifest = JSON.parse(readFileSync(join(stagedPackage, "package.json"), "utf8"));
  const range = manifest.engines?.node;
  if (range !== undefined && nodeSatisfies(node.version, range) !== true) {
    return { reason: "node-unsupported", error: "version " + version + " needs Node " + range + ", and this is " + node.version };
  }
  const launcher = join(stagedPackage, "bin", "ocx.mjs");
  const options = { ...privateProbeOptions(launcher, probeHome, environment), encoding: "utf8", timeout: PROBE_TIMEOUT_MS, windowsHide: true };
  const prints = (file, args, accepts, extra = {}) => {
    for (let attempt = 0; attempt < PROBE_ATTEMPTS; attempt += 1) {
      const result = probe(file, args, { ...options, ...extra });
      if (result.status === 0 && !result.signal && !result.error && typeof result.stdout === "string") return accepts(result.stdout.trim());
    }
    return false;
  };
  const bunPackage = join(stagedPackage, "node_modules", "bun");
  const bun = ["bun.exe", "bun"].map(name => join(bunPackage, "bin", name)).find(isRealBunBinary);
  const bunVersion = installedPackageVersion(bunPackage);
  if (!bun || !bunVersion || !prints(bun, ["--version"], text => text.split("+")[0] === bunVersion, { killSignal: "SIGKILL" })) {
    return { reason: "bun-unusable", error: "the Bun of version " + version + " does not start as " + (bunVersion ?? "a known version") };
  }
  // Ended with SIGTERM, which the launcher passes on to its Bun. A SIGKILL would leave that Bun running in the stage.
  if (!prints(node.path, [launcher, "--version"], text => text.split(/\s+/).some(word => word === version || word === "v" + version))) {
    return { reason: "launcher-unusable", error: "the staged launcher does not start as version " + version };
  }
  return undefined;
}
