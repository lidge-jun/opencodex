/**
 * Checks a staged npm package has to pass while the running proxy still serves (U-09a), and the
 * evidence that tells later whether an install changed. Node builtins and builtin-only helpers: the
 * Node launcher (bin/ocx.mjs) loads this file.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { isRealBunBinary } from "../lib/bun-binary-validator.mjs";
import { launcherProbeDirectory, probeOptions } from "./bun-probe-policy.mjs";
import { observedInstallIdentity } from "./lkg.mjs";
import { probeSpawnSync } from "./mutation-guard.mjs";
import { installedPackageVersion } from "./transactional-install.mjs";

const MAX_TREE_ENTRIES = 200_000;
const MAX_TARBALL_BYTES = 512 * 1024 * 1024;
const PROBE_TIMEOUT_MS = 30_000;
/** A first start can lose its whole budget to an on-access virus scan. */
const PROBE_ATTEMPTS = 2;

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

/** The one regular .tgz file in a folder, or undefined. */
export function singleTarball(directory) {
  const names = readdirSync(directory);
  if (names.length !== 1 || !names[0].endsWith(".tgz")) return undefined;
  const path = join(directory, names[0]), stat = lstatSync(path);
  return stat.isFile() && stat.size > 0 && stat.size <= MAX_TARBALL_BYTES ? path : undefined;
}

export function sha512Integrity(path) {
  return "sha512-" + createHash("sha512").update(readFileSync(path)).digest("base64");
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
