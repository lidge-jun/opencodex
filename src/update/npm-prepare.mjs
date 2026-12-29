/**
 * U-09a, first half of an npm update: download, stage and verify the new version while the running
 * proxy keeps serving. Nothing here can stop, drain or replace anything, and no such hook is accepted.
 * npm-activate.mjs is the second half.
 *
 * The stage is a sibling of the live package, so that activating it is a rename on one volume. It has
 * the name and marker transactional-install.mjs uses, so that its leftover report covers it too:
 *   <scopeDir>/.ocx-staging-<time>-<random>/{.ocx-update-owner.json, tarball/, probe-home/, lib/node_modules/<pkg>}
 *
 * A stage of a killed process is reported and never reused or deleted: its marker can be forged (#5624).
 */
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { observeInstall, sameInstall, sha512Integrity, singleTarball, stagedRuntimeRefusal } from "./npm-stage-checks.mjs";
import { stateCompatibilityRefusal } from "./state-compatibility.mjs";
import { removeOwnedStage, renameWithRetry, sweepUpdateLeftovers, UPDATE_OWNER_MARKER, verifyInstallTree } from "./transactional-install.mjs";

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
/** A dist-tag. npm reads "x" and "v1" as version ranges. */
const DIST_TAG = /^(?!v\d|[xX]$)[A-Za-z][A-Za-z0-9._-]*$/;
const SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/;
const POSIX_DEFAULT_TIMEOUTS = Object.freeze({ resolve: 20_000, fetch: 180_000, install: 180_000 });
const WINDOWS_DEFAULT_TIMEOUTS = Object.freeze({ resolve: 20_000, fetch: 180_000, install: 360_000 });
/**
 * Default per-step npm timeouts. Windows gets 360 s for `install` because `npm install` on a
 * local packed tarball unpacks the tree twice on NTFS; resolve (20 s) and fetch (180 s) keep
 * their existing budgets so preparation and supervisor headroom fit inside the 900 s fence.
 */
export const defaultNpmPrepareTimeouts = (platform = process.platform) => (
  platform === "win32" ? WINDOWS_DEFAULT_TIMEOUTS : POSIX_DEFAULT_TIMEOUTS
);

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
async function npmStep(options, name, args) {
  const timeoutMs = options.timeouts?.[name] ?? defaultNpmPrepareTimeouts(options.platform)[name];
  let result;
  if (name !== "resolve") writing.add(options);
  try { result = await options.runNpm(args, { name, capture: name === "resolve", timeoutMs }); }
  catch (error) { return { ok: false, lost: true, detail: message(error) }; }
  const lost = name !== "resolve" && !treeExited(result);
  if (!lost) writing.delete(options);
  if (!lost && result?.status === 0 && !result.error && !result.signal) return { ok: true, stdout: result.stdout };
  return {
    ok: false, lost, timedOut: result?.error?.code === "ETIMEDOUT",
    detail: String(result?.error?.code ?? result?.signal ?? result?.status ?? "no result"),
  };
}

/** Ask the registry what a request means now: one version, its sha512 and its tarball. */
export async function resolveTarget(options, request) {
  const spec = options.pkgName + "@" + (request.version ?? request.tag);
  // --global keeps a project .npmrc in the caller's folder from choosing another registry.
  const step = await npmStep(options, "resolve", ["view", spec, "version", "dist.integrity", "dist.tarball", "--json", "--global"]);
  if (!step.ok) return failure("resolve", "registry-unavailable", "the registry did not answer for " + spec + " (" + step.detail + ")");
  let answer;
  try { answer = JSON.parse(typeof step.stdout === "string" ? step.stdout : new TextDecoder().decode(step.stdout)); } catch { /* refused below */ }
  const version = answer?.version, tarball = answer?.["dist.tarball"];
  const integrity = String(answer?.["dist.integrity"] ?? "").split(/\s+/).find(value => SHA512.test(value));
  if (typeof version !== "string" || !EXACT_VERSION.test(version) || (request.version ?? version) !== version
    || !integrity || typeof tarball !== "string" || !/^https?:\/\//.test(tarball)) {
    return failure("resolve", "registry-invalid", "the registry gave no exact version, sha512 and tarball for " + spec);
  }
  return { ok: true, version, integrity, tarball };
}

const stageName = bytes => ".ocx-staging-" + new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomBytes(bytes).toString("hex");

function createStage({ packageDir, pkgName, deps = {} }, attempt) {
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
    // npm pack needs its destination, and npm's strict script policy needs lib/ on POSIX (#5760).
    for (const name of ["tarball", "probe-home", ...(process.platform === "win32" ? [] : ["lib"])]) mkdir(join(root, name));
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

/** Download the exact bytes the registry named and let npm install that file. Returns a failure, or the package folder. */
async function fillStage(options, stage, target) {
  const { pkgName, cachePath } = options;
  const cache = cachePath ? ["--cache", cachePath] : [];
  const stepFailure = (step, verb) => step.lost
    ? failure("stage", "npm-exit-unconfirmed", "npm may still be running after its " + verb + " (" + step.detail + ")", { lost: true })
    : failure("stage", step.timedOut ? verb + "-timeout" : verb + "-failed", "npm " + verb + " did not finish (" + step.detail + ")");

  const tarballs = join(stage.root, "tarball");
  const fetched = await npmStep(options, "fetch", ["pack", pkgName + "@" + target.version, "--pack-destination", tarballs, "--ignore-scripts", "--global", ...cache]);
  if (!fetched.ok) return stepFailure(fetched, "download");
  const file = singleTarball(tarballs);
  if (!file) return failure("stage", "tarball-missing", "npm did not leave exactly one package file");
  const mismatch = () => sha512Integrity(file) !== target.integrity ? failure("verify", "integrity-mismatch", "the downloaded package does not match the registry's sha512") : undefined;
  const corrupt = mismatch();
  if (corrupt) return corrupt;

  // Global style, so dependencies land inside the package. Only Bun's install script may run.
  const installed = await npmStep(options, "install", ["install", "-g", "--prefix", stage.root, ...cache, "--allow-scripts=bun", "--no-audit", "--no-fund", file]);
  if (!installed.ok) return stepFailure(installed, "install");
  // npm read the file after it was checked.
  const replaced = mismatch();
  if (replaced) return replaced;
  const candidates = [join(stage.root, "lib", "node_modules", ...pkgName.split("/")), join(stage.root, "node_modules", ...pkgName.split("/"))];
  const stagedPackage = candidates.find(path => existsSync(join(path, "package.json")));
  if (!stagedPackage) return failure("verify", "tree-invalid", "npm installed no package into the stage");
  if (!reachedDirectly(stagedPackage, stage.root)) return failure("verify", "tree-invalid", "the staged package is reached through a link");
  return { ok: true, stagedPackage };
}

/** Everything that has to hold before the caller may think about stopping the proxy. */
function stagedPackageRefusal(options, stage, target, stagedPackage) {
  const tree = verifyInstallTree(stagedPackage, target.version);
  const failures = [...tree.failures];
  if (tree.ok && JSON.parse(readFileSync(join(stagedPackage, "package.json"), "utf8")).name !== options.pkgName) failures.push("package.json names another package");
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

function stateRefusal({ stateHome }, packageDir, packageVersion) {
  const refusal = stateCompatibilityRefusal({ packageDir, packageVersion, stateHome });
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
  const target = await resolveTarget(options, request);
  if (!target.ok) return target;
  if (target.version === live.version && isComplete(packageDir, live.version)) {
    return failure("target", "already-installed", "version " + target.version + " is already installed");
  }
  let refusal;
  try { refusal = await options.checkTarget?.({ version: target.version, integrity: target.integrity, live }); }
  catch (error) { refusal = message(error); }
  if (refusal) return failure("target", "target-refused", refusal);

  const attempt = randomUUID();
  let stage;
  try { stage = createStage(options, attempt); }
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
