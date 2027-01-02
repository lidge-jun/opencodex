/**
 * U-09a, first half of an npm update: download, stage and verify the new version while the running
 * proxy keeps serving. Nothing here can stop, drain or replace anything, and no such hook is accepted.
 * npm-activate.mjs is the second half.
 *
 * The stage is a sibling of the live package, so that activating it is a rename on one volume. It has
 * the name and marker transactional-install.mjs uses, so that its leftover report covers it too:
 *   <scopeDir>/.ocx-staging-<time>-<random>/{.ocx-update-owner.json, package.json, package-lock.json, probe-home/, node_modules/<pkg>}
 *
 * Fast path (registry-only deps, no peer/bundled deps or shrinkwrap): pin the registry's sha512 and
 * tarball URL in package-lock.json, run a shallow `npm install --ignore-scripts` so npm unpacks the
 * package directly once while enforcing sha512 with zero lifecycle scripts executed, cross-check the
 * hidden lockfile and sha512-verified unpacked package.json, and only then run `npm rebuild bun`
 * (using package.json#allowScripts for npm 11+/12). Manifests outside that fast-path shape fall back to
 * the proven `npm pack` + sha512 check + `npm install -g --allow-scripts=bun` path.
 *
 * A stage of a killed process is reported and never reused or deleted: its marker can be forged (#5624).
 */
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import {
  bunNeedsRebuild, lockedInstallIntegrityMatches, manifestDepsMatch, normalizePackageBin,
  observeInstall, sameInstall, sha512Integrity, singleTarball, stageHasOnlyTargetPackage,
  stagedBunEntrySafe, stagedRuntimeRefusal,
} from "./npm-stage-checks.mjs";
import { stateCompatibilityRefusal } from "./state-compatibility.mjs";
import { removeOwnedStage, renameWithRetry, sweepUpdateLeftovers, UPDATE_OWNER_MARKER, verifyInstallTree } from "./transactional-install.mjs";

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
/** A dist-tag. npm reads "x" and "v1" as version ranges. */
const DIST_TAG = /^(?!v\d|[xX]$)[A-Za-z][A-Za-z0-9._-]*$/;
const SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/;
const SAFE_REGISTRY_SPEC = /^(?!\s*$)(?!\s*\.)[^\0-\x1f\x7f:/\\]+$/;
const ARCHIVE_SPEC_SUFFIX = /\.(?:tgz|tar\.gz|tar)\s*$/i;
const isSafeRegistrySpec = value => SAFE_REGISTRY_SPEC.test(value) && !ARCHIVE_SPEC_SUFFIX.test(value);
const POSIX_DEFAULT_TIMEOUTS = Object.freeze({ resolve: 20_000, fetch: 180_000, install: 180_000, rebuild: 120_000 });
const WINDOWS_DEFAULT_TIMEOUTS = Object.freeze({ resolve: 20_000, fetch: 180_000, install: 360_000, rebuild: 120_000 });
const VIEW_FIELDS = Object.freeze([
  "version", "dist.integrity", "dist.tarball", "dependencies", "optionalDependencies",
  "peerDependencies", "peerDependenciesMeta", "bundleDependencies", "bundledDependencies",
  "engines", "os", "cpu", "bin", "_hasShrinkwrap",
]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const STRIPPED_NPM_ENV_KEYS = new Set(["npm_config_allow_scripts", "npm_config_workspace", "npm_config_workspaces"]);

/**
 * Default per-step npm timeouts. Windows keeps the 360 s `install` safety net (#10510) alongside
 * single-unpack staging; both the fast path (resolve + install + rebuild = 500 s) and the fallback
 * path (resolve + fetch + install = 560 s) stay inside the 900 s orchestrated mutation bound.
 */
export const defaultNpmPrepareTimeouts = (platform = process.platform) => (
  platform === "win32" ? WINDOWS_DEFAULT_TIMEOUTS : POSIX_DEFAULT_TIMEOUTS
);

/**
 * Strip ambient npm config env vars that conflict with isolated staging (`npm_config_allow_scripts`
 * and hyphenated `npm_config_allow-scripts` trigger npm 11+/12 EALLOWSCRIPTS in project-scoped
 * installs; `npm_config_workspace`/`workspaces` reject `--no-workspaces` and `--global`), while
 * preserving registry, auth, CA, and proxy settings.
 */
export function npmPrepareEnvironment(env = process.env) {
  const clean = { ...env };
  for (const key of Object.keys(clean)) {
    if (STRIPPED_NPM_ENV_KEYS.has(key.toLowerCase().replace(/-/g, "_"))) delete clean[key];
  }
  return clean;
}

/** Preparations nobody has activated or discarded yet. A copied or invented handle is not in here. */
const open = new WeakMap();
/** Every stage that still has to be released, from its creation to the end of its activation. */
const unreleased = new Set();
/** The options of preparations whose npm may be writing into its stage right now. */
const writing = new WeakSet();

const message = error => error?.message ?? String(error);
/** A lost terminal must not replace a result, least of all while the proxy is down. */
export function note(options, line) { try { options.log?.(line); } catch { /* the result says the same */ } }

export function normalizeRequest(request) {
  const { version, tag } = request ?? {};
  if (version !== undefined && tag === undefined && typeof version === "string" && EXACT_VERSION.test(version)) return Object.freeze({ version });
  if (tag !== undefined && version === undefined && typeof tag === "string" && DIST_TAG.test(tag)) return Object.freeze({ tag });
  throw new TypeError("an update needs one exact version or one dist-tag");
}

const failure = (phase, reason, error, extra = {}) => ({ ok: false, phase, reason, error, live: "untouched", ...extra });

/** The rule transactionalNpmUpdateAsync applies: without this proof, npm's children may still write. */
const treeExited = result => result?.processTreeExited === true || (result?.groupExited === true && Number.isInteger(result.status));

/** Run one npm step. "lost" means its processes may still be writing. The query writes nothing. */
async function npmStep(options, name, args, cwd) {
  const timeoutMs = options.timeouts?.[name] ?? defaultNpmPrepareTimeouts(options.platform)[name];
  let result;
  if (name !== "resolve") writing.add(options);
  try { result = await options.runNpm(args, { name, capture: name === "resolve", timeoutMs, ...(cwd ? { cwd } : {}) }); }
  catch (error) { return { ok: false, lost: true, detail: message(error) }; }
  const lost = name !== "resolve" && !treeExited(result);
  if (!lost) writing.delete(options);
  if (!lost && result?.status === 0 && !result.error && !result.signal) return { ok: true, stdout: result.stdout };
  return {
    ok: false, lost, timedOut: result?.error?.code === "ETIMEDOUT",
    detail: String(result?.error?.code ?? result?.signal ?? result?.status ?? "no result"),
  };
}

const isPlainObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isWindowsUncPath = (platform, path) =>
  (platform ?? process.platform) === "win32" && typeof path === "string" && /^(?:\\\\|\/\/)/.test(path);

function sanitizeStringRecord(value, requireRegistrySpec = false) {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) return null;
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key) || typeof entry !== "string") return null;
    if (requireRegistrySpec && !isSafeRegistrySpec(entry)) return null;
    out[key] = entry;
  }
  return out;
}

function sanitizeStringArray(value) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some(item => typeof item !== "string")) return null;
  return [...value];
}

function isEmptyRecord(value) {
  return value === undefined || (isPlainObject(value) && Object.keys(value).length === 0);
}

function isEmptyBundled(value) {
  return value === undefined || value === false || (Array.isArray(value) && value.length === 0);
}

function validTarballUrl(value) {
  if (typeof value !== "string" || /[\s\0-\x1f\x7f]/.test(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch { return false; }
}

/**
 * Validate whether the registry metadata fits the single-unpack lockfile-pinned shallow fast path
 * (registry-only prod/optional deps, no peer/bundled deps or shrinkwrap). Returns null to fall back
 * cleanly to the proven #10490 `npm pack` + `npm install -g` path.
 */
function extractFastPathManifest(answer, pkgName) {
  if (!isEmptyRecord(answer.peerDependencies) || !isEmptyRecord(answer.peerDependenciesMeta)) return null;
  if (!isEmptyBundled(answer.bundleDependencies) || !isEmptyBundled(answer.bundledDependencies)) return null;
  if (answer._hasShrinkwrap !== undefined && answer._hasShrinkwrap !== false) return null;
  const dependencies = sanitizeStringRecord(answer.dependencies, true);
  const optionalDependencies = sanitizeStringRecord(answer.optionalDependencies, true);
  const engines = sanitizeStringRecord(answer.engines, false);
  const os = sanitizeStringArray(answer.os);
  const cpu = sanitizeStringArray(answer.cpu);
  const bin = normalizePackageBin(answer.bin, pkgName);
  if ([dependencies, optionalDependencies, engines, os, cpu, bin].includes(null)) return null;
  const manifest = {};
  if (dependencies) {
    // Legacy registry packuments duplicate optionalDependencies into dependencies; keep optional keys only once.
    const prod = { ...dependencies };
    for (const key of Object.keys(optionalDependencies ?? {})) delete prod[key];
    if (Object.keys(prod).length > 0) manifest.dependencies = prod;
  }
  if (optionalDependencies && Object.keys(optionalDependencies).length > 0) manifest.optionalDependencies = optionalDependencies;
  if (engines && Object.keys(engines).length > 0) manifest.engines = engines;
  if (os && os.length > 0) manifest.os = os;
  if (cpu && cpu.length > 0) manifest.cpu = cpu;
  if (bin !== undefined) manifest.bin = bin;
  return Object.freeze(manifest);
}

/** Ask the registry what a request means now: one version, its sha512, its tarball and fast-path eligibility. */
export async function resolveTarget(options, request) {
  const spec = options.pkgName + "@" + (request.version ?? request.tag);
  // --global keeps a project .npmrc in the caller's folder from choosing another registry.
  const step = await npmStep(options, "resolve", ["view", spec, ...VIEW_FIELDS, "--json", "--global", "--no-workspaces"]);
  if (!step.ok) return failure("resolve", "registry-unavailable", "the registry did not answer for " + spec + " (" + step.detail + ")");
  let parsed;
  try { parsed = JSON.parse(typeof step.stdout === "string" ? step.stdout : new TextDecoder().decode(step.stdout)); } catch { /* refused below */ }
  // npm 12 returns a single-element array for `npm view <spec> <fields...> --json`; npm 8-11 return an object.
  const answer = Array.isArray(parsed) ? (parsed.length === 1 ? parsed[0] : undefined) : parsed;
  const version = answer?.version, tarball = answer?.["dist.tarball"];
  const rawIntegrity = answer?.["dist.integrity"];
  const integrity = typeof rawIntegrity === "string" ? rawIntegrity.split(/\s+/).find(value => SHA512.test(value)) : undefined;
  if (!isPlainObject(answer) || typeof version !== "string" || !EXACT_VERSION.test(version)
    || (request.version ?? version) !== version || !integrity || !validTarballUrl(tarball)) {
    return failure("resolve", "registry-invalid", "the registry gave no exact version, sha512 and tarball for " + spec);
  }
  // cmd.exe rejects UNC and verbatim \\ paths as lpCurrentDirectory (resetting cwd to C:\Windows),
  // so route Windows UNC/verbatim stages to the explicit --prefix fallback instead of cwd-based fastPath.
  const manifest = isWindowsUncPath(options.platform, options.packageDir)
    ? null
    : extractFastPathManifest(answer, options.pkgName);
  return manifest
    ? { ok: true, version, integrity, tarball, fastPath: true, manifest }
    : { ok: true, version, integrity, tarball, fastPath: false };
}

function stageLockfile(pkgName, target) {
  const deps = { [pkgName]: target.version };
  // allowScripts grants npm 11+/12 permission ONLY for bun when `npm rebuild bun` runs after sha512 + manifest checks;
  // initial `npm install --ignore-scripts` executes zero lifecycle scripts regardless of allowScripts.
  const manifestJson = JSON.stringify({ name: "ocx-stage", private: true, dependencies: deps, allowScripts: { bun: true } });
  const lockfileJson = JSON.stringify({
    name: "ocx-stage",
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": { name: "ocx-stage", dependencies: deps },
      ["node_modules/" + pkgName]: {
        version: target.version,
        resolved: target.tarball,
        integrity: target.integrity,
        ...target.manifest,
      },
    },
  });
  return { manifestJson, lockfileJson };
}

const stageName = bytes => ".ocx-staging-" + new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomBytes(bytes).toString("hex");

function createStage({ packageDir, pkgName, deps = {} }, attempt, target) {
  const mkdir = deps.mkdir ?? mkdirSync;
  const root = join(dirname(packageDir), stageName(4));
  // Not recursive: an existing folder of this name must fail, never be reused.
  mkdir(root);
  const stage = { root, attempt };
  try { const { dev, ino } = lstatSync(root, { bigint: true }); Object.assign(stage, { dev, ino }); }
  // Without its identity the new folder cannot be recognised again, so it is named and left.
  catch (error) { throw Object.assign(new Error(message(error)), { code: error?.code, stageRetained: root }); }
  try {
    writeFileSync(join(root, UPDATE_OWNER_MARKER), JSON.stringify({ schema: 1, kind: "staging", pkgName, pid: process.pid, createdAt: Date.now(), attempt }), { flag: "wx" });
    mkdir(join(root, "probe-home"));
    if (target.fastPath) {
      const { manifestJson, lockfileJson } = stageLockfile(pkgName, target);
      writeFileSync(join(root, "package.json"), manifestJson, { flag: "wx" });
      writeFileSync(join(root, "package-lock.json"), lockfileJson, { flag: "wx" });
    } else {
      // Fallback (#10490): npm pack needs its destination, and npm's strict script policy needs lib/ on POSIX (#5760).
      mkdir(join(root, "tarball"));
      if (process.platform !== "win32") mkdir(join(root, "lib"));
    }
  } catch (error) {
    const removal = discardStage(stage, deps, false);
    throw removal.removed ? error : Object.assign(new Error(message(error)), { code: error?.code, stageRetained: removal.path });
  }
  return stage;
}

/** Whether the folder at this path is the one this process created. */
function isStage(path, stage, marked) {
  try {
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== stage.dev || stat.ino !== stage.ino) return false;
    return !marked || JSON.parse(readFileSync(join(path, UPDATE_OWNER_MARKER), "utf8")).attempt === stage.attempt;
  } catch { return false; }
}

const isAbsent = path => lstatSync(path, { throwIfNoEntry: false }) === undefined;

/**
 * Remove a stage this process created. It first gets a name nobody knows and is recognised again there,
 * so putting a link or another folder at the old path cannot lead the removal elsewhere. Anything
 * uncertain stays and is named.
 */
export function discardStage(stage, deps = {}, marked = true) {
  const kept = (code, path) => ({ removed: false, code, path });
  // A folder that cannot be looked at is not known to be gone.
  try { if (isAbsent(stage.root)) return { removed: true }; } catch (error) { return kept(error?.code ?? "EUNKNOWN", stage.root); }
  if (!isStage(stage.root, stage, marked)) return kept("ESTAGECHANGED", stage.root);
  const hidden = join(dirname(stage.root), stageName(16));
  try { renameWithRetry(deps.rename, stage.root, hidden); }
  catch (error) { return kept(error?.code ?? "EUNKNOWN", stage.root); }
  if (!isStage(hidden, stage, marked)) {
    try { if (isAbsent(stage.root)) { renameWithRetry(undefined, hidden, stage.root); return kept("ESTAGECHANGED", stage.root); } } catch { /* named where it is */ }
    return kept("ESTAGECHANGED", hidden);
  }
  const removal = removeOwnedStage(hidden, { rm: deps.rm });
  return removal.removed ? { removed: true } : kept(removal.code ?? "EUNKNOWN", hidden);
}

/** Discard a stage and say so when it had to stay. Never throws: this also runs while the proxy is down. */
export function releaseStage(record) {
  unreleased.delete(record);
  let removal;
  try { removal = discardStage(record.stage, record.options.deps); }
  catch (error) { removal = { removed: false, code: error?.code ?? "EUNKNOWN", path: record.stage.root }; }
  if (removal.removed) return {};
  note(record.options, "Left this update's staging folder in place (" + removal.code + "). Delete it by hand once no OpenCodex process runs from it: " + basename(removal.path));
  return { stageRetained: removal.path };
}

/** The staged package can be the only complete copy now, so nothing may remove it. */
export function retainStage(record) { unreleased.delete(record); return record.stage.root; }

/** npm may still write here, so the folder stays, and the output names it. */
function leaveToNpm(record) {
  note(record.options, "Left this update's staging folder in place, because npm may still be running: " + basename(record.stage.root));
  return retainStage(record);
}

/** For the exit handler of an updater that ends inside one of its own hooks. */
export function releaseOpenStages() { for (const record of [...unreleased]) writing.has(record.options) ? leaveToNpm(record) : releaseStage(record); }

/**
 * Whether no link lies between a stage and the package in it. The swap moves this very folder and the
 * stage is deleted afterwards, so a package at the end of a link is not in the stage at all.
 */
function reachedDirectly(path, root) {
  try { return realpathSync(path) === join(realpathSync(root), relative(root, path)); } catch { return false; }
}

const stepFailure = (step, verb) => step.lost
  ? failure("stage", "npm-exit-unconfirmed", "npm may still be running after its " + verb + " (" + step.detail + ")", { lost: true })
  : failure("stage", step.timedOut ? verb + "-timeout" : verb + "-failed", "npm " + verb + " did not finish (" + step.detail + ")");

/** Proven #10490 fallback: npm pack -> local sha512 verification -> global install into stage. */
async function fillStageFallback(options, stage, target, cache) {
  const { pkgName } = options;
  const tarballs = join(stage.root, "tarball");
  const fetched = await npmStep(options, "fetch", ["pack", pkgName + "@" + target.version, "--pack-destination", tarballs, "--ignore-scripts", "--global", "--no-workspaces", "--no-dry-run", ...cache]);
  if (!fetched.ok) return stepFailure(fetched, "download");
  const file = singleTarball(tarballs);
  if (!file) return failure("stage", "tarball-missing", "npm did not leave exactly one package file");
  const mismatch = () => sha512Integrity(file) !== target.integrity ? failure("verify", "integrity-mismatch", "the downloaded package does not match the registry's sha512") : undefined;
  const corrupt = mismatch();
  if (corrupt) return corrupt;

  const installed = await npmStep(options, "install", ["install", "-g", "--prefix", stage.root, "--no-workspaces", "--no-dry-run", "--no-force", "--bin-links", "--no-strict-allow-scripts", ...cache, "--allow-scripts=bun", "--no-audit", "--no-fund", file]);
  if (!installed.ok) return stepFailure(installed, "install");
  const replaced = mismatch();
  if (replaced) return replaced;
  const candidates = [join(stage.root, "lib", "node_modules", ...pkgName.split("/")), join(stage.root, "node_modules", ...pkgName.split("/"))];
  const stagedPackage = candidates.find(path => existsSync(join(path, "package.json")));
  if (!stagedPackage) return failure("verify", "tree-invalid", "npm installed no package into the stage");
  if (!reachedDirectly(stagedPackage, stage.root)) return failure("verify", "tree-invalid", "the staged package is reached through a link");
  return { ok: true, stagedPackage };
}

/**
 * Single-unpack fast path: install with --ignore-scripts against the pinned sha512 lockfile, verify
 * integrity + layout + unpacked package.json before any script runs, then rebuild only `bun` if needed.
 */
async function fillStage(options, stage, target) {
  const { pkgName, cachePath } = options;
  const cache = cachePath ? ["--cache", cachePath] : [];
  if (!target.fastPath) return fillStageFallback(options, stage, target, cache);

  // Shallow strategy matches global layout (dependencies nested inside the package) while using the pinned lockfile.
  // Run with cwd=stage.root and NO `--prefix` CLI flag: `--no-workspaces` stops loadLocalPrefix() at stage.root/package.json
  // so no caller or parent .npmrc/package.json is ever read, while avoiding npm 8-10's Windows `where === globalTop` bug
  // (`lib/commands/install.js` turns bare `npm install --prefix <stage>` into `npm install .` when globalDir has no `lib/`).
  // --ignore-scripts guarantees zero lifecycle scripts execute while relying on packument dependency metadata.
  const installed = await npmStep(options, "install", [
    "install", "--no-global", "--location=project",
    "--install-strategy=shallow", "--package-lock", "--no-package-lock-only",
    "--no-dry-run", "--no-force", "--no-workspaces", "--bin-links",
    "--ignore-scripts", "--no-strict-allow-scripts",
    ...cache, "--no-audit", "--no-fund",
  ], stage.root);
  if (!installed.ok) return stepFailure(installed, "install");
  if (!lockedInstallIntegrityMatches(stage.root, pkgName, target)) {
    return failure("verify", "integrity-mismatch", "the staged package did not record the registry's verified sha512");
  }
  const stagedPackage = join(stage.root, "node_modules", ...pkgName.split("/"));
  if (!existsSync(join(stagedPackage, "package.json"))) return failure("verify", "tree-invalid", "npm installed no package into the stage");
  if (!reachedDirectly(stagedPackage, stage.root)) return failure("verify", "tree-invalid", "the staged package is reached through a link");
  if (!stageHasOnlyTargetPackage(stage.root, pkgName)) {
    return failure("verify", "tree-invalid", "npm hoisted dependencies outside the staged package (npm >= 8.18 is required for shallow staging)");
  }

  // Verify the sha512-checked unpacked package.json matches the pinned manifest BEFORE any script runs.
  let manifest;
  try { manifest = JSON.parse(readFileSync(join(stagedPackage, "package.json"), "utf8")); }
  catch { return failure("verify", "tree-invalid", "the staged package.json could not be read"); }
  if (!isPlainObject(manifest) || manifest.name !== pkgName || manifest.version !== target.version) {
    return failure("verify", "tree-invalid", "the staged package.json does not match the target package and version");
  }
  if (!manifestDepsMatch(manifest, target.manifest, { pkgName, hasShrinkwrap: existsSync(join(stagedPackage, "npm-shrinkwrap.json")) })) {
    return failure("verify", "tree-invalid", "the staged package is incomplete: package.json dependencies do not match the registry manifest");
  }

  // Only after sha512 and manifest verification pass, run ONLY the verified `bun` package's install script.
  if (Object.hasOwn(manifest.dependencies ?? {}, "bun") && existsSync(join(stagedPackage, "node_modules", "bun", "package.json")) && bunNeedsRebuild(stagedPackage)) {
    if (!stagedBunEntrySafe(stage.root, pkgName, stagedPackage)) {
      return failure("verify", "tree-invalid", "the staged bun dependency did not pass lockfile verification");
    }
    const rebuilt = await npmStep(options, "rebuild", [
      "rebuild", "bun", "--no-global", "--location=project",
      "--no-workspaces", "--no-force", "--no-ignore-scripts", "--no-strict-allow-scripts", "--bin-links",
    ], stage.root);
    if (!rebuilt.ok) return stepFailure(rebuilt, "rebuild");
    if (!lockedInstallIntegrityMatches(stage.root, pkgName, target)) {
      return failure("verify", "integrity-mismatch", "the staged package lockfile changed during bun rebuild");
    }
    if (!reachedDirectly(stagedPackage, stage.root)) return failure("verify", "tree-invalid", "the staged package is reached through a link");
  }
  return { ok: true, stagedPackage };
}

/** Everything that has to hold before the caller may think about stopping the proxy. */
function stagedPackageRefusal(options, stage, target, stagedPackage) {
  const tree = verifyInstallTree(stagedPackage, target.version);
  const failures = [...tree.failures];
  if (tree.ok && JSON.parse(readFileSync(join(stagedPackage, "package.json"), "utf8")).name !== options.pkgName) {
    failures.push("package.json names another package");
  }
  if (failures.length > 0) return failure("verify", "tree-invalid", "the staged package is incomplete: " + failures.join("; "));
  // Before any code of the new version runs.
  const incompatible = stateRefusal(options, stagedPackage, target.version);
  if (incompatible) return incompatible;
  const runtime = stagedRuntimeRefusal({
    stagedPackage, version: target.version, node: options.node,
    probeHome: join(stage.root, "probe-home"), environment: options.environment, probe: options.deps?.probe,
  });
  if (runtime) return failure("verify", runtime.reason, runtime.error);
  const refusal = options.checkStagedPackage?.(stagedPackage);
  return refusal ? failure("verify", "staged-package-refused", refusal) : undefined;
}

function stateRefusal({ stateHome, packageDir: currentPackageDir }, packageDir, packageVersion) {
  const refusal = stateCompatibilityRefusal({ packageDir, packageVersion, stateHome, currentPackageDir });
  return refusal ? failure("compatibility", "state-incompatible", refusal) : undefined;
}

export const unchanged = (path, expected, observe) => { try { return sameInstall(observeInstall(path, observe), expected); } catch { return false; } };

/** Whether another installer changed the live package. */
export function liveDrift({ options, prepared }) {
  return unchanged(options.packageDir, prepared.live) ? undefined
    : { stale: true, ...failure("stale", "live-changed", "the installed package changed after the update was prepared") };
}

/** Whether the staged package is still the verified one, in this stage or in the transaction's. */
export function stageDrift({ stage, stagedPackage, container = stage.root, prepared }) {
  if (isStage(stage.root, stage, true) && reachedDirectly(stagedPackage, container)
    && unchanged(stagedPackage, prepared.staged, { selfContained: true })) return undefined;
  return { stale: true, ...failure("stale", "stage-changed", "the prepared package changed after it was verified") };
}

/**
 * What changed since the preparation, from local files only and without waiting, so that it can run right
 * before the live package moves. Undefined means that nothing did.
 */
export function localDrift(record) {
  return liveDrift(record) ?? stageDrift(record) ?? stateRefusal(record.options, record.stagedPackage, record.prepared.version);
}

function isComplete(packageDir, version) {
  try { return verifyInstallTree(packageDir, version).ok; } catch { return false; }
}

/** The launcher always runs under Node. Bun only imitates a Node version, so it cannot stand in for one. */
function launcherNode({ node }) {
  if (node) return node;
  if (process.versions.bun) throw new TypeError("under Bun the caller has to say which Node runs the launcher");
  return { path: process.execPath, version: process.versions.node };
}

export async function prepareNpmUpdate(options) {
  const request = normalizeRequest(options.request);
  const { packageDir, pkgName } = options;
  options = Object.freeze({ ...options, request, node: launcherNode(options) });
  try { sweepUpdateLeftovers({ packageDir, pkgName, log: options.log }); } catch { /* a report only */ }

  let live;
  try { live = observeInstall(packageDir); }
  catch (error) { return failure("target", "live-unreadable", "the installed package could not be read: " + message(error)); }
  const resolved = await resolveTarget(options, request);
  if (!resolved.ok) return resolved;
  const target = resolved.fastPath && isWindowsUncPath(options.platform, live.root)
    ? { ok: true, version: resolved.version, integrity: resolved.integrity, tarball: resolved.tarball, fastPath: false }
    : resolved;
  if (target.version === live.version && isComplete(packageDir, live.version)) {
    return failure("target", "already-installed", "version " + target.version + " is already installed");
  }
  let refusal;
  try { refusal = await options.checkTarget?.({ version: target.version, integrity: target.integrity, live }); }
  catch (error) { refusal = message(error); }
  if (refusal) return failure("target", "target-refused", refusal);

  const attempt = randomUUID();
  let stage;
  try { stage = createStage(options, attempt, target); }
  catch (error) {
    if (error?.stageRetained) note(options, "Left this update's staging folder in place. Delete it by hand once no OpenCodex process runs from it: " + basename(error.stageRetained));
    return failure("stage", "stage-create-failed", "could not create the staging folder: " + message(error), {
      ...(typeof error?.code === "string" ? { code: error.code } : {}), ...(error?.stageRetained ? { stageRetained: error.stageRetained } : {}),
    });
  }

  const record = { options, request, stage };
  unreleased.add(record);
  let failed;
  try {
    note(options, "Preparing " + pkgName + "@" + target.version + " in " + basename(stage.root) + " while the proxy keeps running");
    const filled = await fillStage(options, stage, target);
    // Taken before the checks and compared after them, so that no file changes behind its own check.
    const staged = filled.ok ? observeInstall(filled.stagedPackage, { selfContained: true }) : undefined;
    failed = filled.ok ? stagedPackageRefusal(options, stage, target, filled.stagedPackage) : filled;
    if (!failed) {
      record.stagedPackage = filled.stagedPackage;
      record.prepared = Object.freeze({
        attempt, request, version: target.version, integrity: target.integrity, tarball: target.tarball,
        live, staged, stageRoot: stage.root, stagedPackage: filled.stagedPackage,
      });
      const drift = localDrift(record);
      if (!drift) {
        open.set(record.prepared, record);
        return { ok: true, prepared: record.prepared };
      }
      failed = failure("verify", drift.reason, drift.error);
    }
  } catch (error) {
    failed = failure("verify", "tree-invalid", "the staged package could not be checked: " + message(error));
  }
  const { lost, ...result } = failed;
  if (!lost) return { ...result, ...releaseStage(record) };
  return { ...result, stageRetained: leaveToNpm(record) };
}

/** Take a preparation out of circulation. It can be activated or discarded once. */
export function takePrepared(prepared) {
  const record = open.get(prepared);
  if (!record) throw new TypeError("this is not an open preparation");
  open.delete(prepared);
  return record;
}

export function discardPreparedNpmUpdate(prepared) {
  const { stageRetained } = releaseStage(takePrepared(prepared));
  return stageRetained ? { removed: false, stageRetained } : { removed: true };
}
