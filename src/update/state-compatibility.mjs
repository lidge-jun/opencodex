/**
 * Asks, before a package replaces the live one, whether it can read the data of this OpenCodex home.
 *
 * A package states the formats it reads in `update-contract.json` (scripts/update-contract.ts writes
 * it from src/state/formats.ts). The home records what it holds in `state-manifest.json`
 * (src/state/manifest.ts). Both are only read here, and anything this file cannot interpret is a
 * refusal, because the caller has not touched the live package yet and can still stop.
 *
 * Plain ESM with no Bun APIs: the Node launcher (`bin/ocx.mjs`) imports it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PRE_CONTRACT_HOME, PRE_CONTRACT_READS } from "./pre-contract-stores.mjs";

export const UPDATE_CONTRACT_FILENAME = "update-contract.json";
export const UPDATE_CONTRACT_SCHEMA = 1;
const STATE_MANIFEST_FILENAME = "state-manifest.json";
const STATE_MANIFEST_SCHEMA = 1;

/** The home id src/state/manifest.ts accepts. */
const HOME_ID = /^[A-Za-z0-9_-]{8,128}$/;
const STRICT_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isFormat = value => Number.isSafeInteger(value) && value >= 1;

function parseSemver(version) {
  if (typeof version !== "string") return null;
  const match = version.match(STRICT_SEMVER);
  if (!match) return null;
  const major = Number(match[1]), minor = Number(match[2]), patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
  return { major, minor, patch, prerelease: match[4] ? match[4].split(".") : [] };
}

function compareSemver(left, right) {
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  if (left.patch !== right.patch) return left.patch - right.patch;
  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0;
  if (left.prerelease.length === 0) return 1;
  if (right.prerelease.length === 0) return -1;
  const count = Math.max(left.prerelease.length, right.prerelease.length);
  for (let i = 0; i < count; i += 1) {
    const a = left.prerelease[i], b = right.prerelease[i];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    if (a === b) continue;
    const aNum = /^\d+$/.test(a), bNum = /^\d+$/.test(b);
    if (aNum && bNum) {
      const diff = BigInt(a) - BigInt(b);
      return diff < 0n ? -1 : diff > 0n ? 1 : 0;
    }
    if (aNum !== bNum) return aNum ? -1 : 1;
    return a < b ? -1 : 1;
  }
  return 0;
}

function maxSemverString(left, right) {
  if (left === null || left === undefined || left === "") return right ?? null;
  if (right === null || right === undefined || right === "") return left;
  const parsedLeft = parseSemver(left), parsedRight = parseSemver(right);
  // Return an unparseable floor so callers fail closed rather than silently dropping it.
  if (!parsedLeft) return left;
  if (!parsedRight) return right;
  return compareSemver(parsedLeft, parsedRight) >= 0 ? left : right;
}

/** The text of a file, or undefined when it does not exist. Any other failure throws. */
function readOptional(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Check a contract. `expectedVersion` is the version of the package.json beside it.
 * Unknown extra fields are accepted: a change that an older updater must not ignore raises `schema`.
 */
export function parseUpdateContract(text, expectedVersion) {
  const invalid = reason => ({ ok: false, reason });
  let raw;
  try { raw = JSON.parse(text); } catch { return invalid("it is not valid JSON"); }
  if (!isRecord(raw) || !isFormat(raw.schema)) return invalid("it has no valid schema number");
  if (raw.schema > UPDATE_CONTRACT_SCHEMA) {
    return invalid(`it uses schema ${raw.schema}, and this updater understands schema ${UPDATE_CONTRACT_SCHEMA}`);
  }
  if (typeof raw.version !== "string" || raw.version !== expectedVersion) return invalid("its version differs from package.json");
  if (typeof raw.buildSha !== "string" || !/^[0-9a-f]{40}$/.test(raw.buildSha)) return invalid("buildSha is not a commit");
  if (!Array.isArray(raw.engines) || raw.engines.length === 0 || raw.engines.some(engine => typeof engine !== "string" || !engine)) {
    return invalid("engines is not a list of names");
  }
  if (raw.rollbackFloor !== null) {
    const parsedFloor = parseSemver(raw.rollbackFloor);
    if (!parsedFloor) return invalid("rollbackFloor is neither null nor a version");
    const parsedExpected = parseSemver(expectedVersion);
    if (!parsedExpected) return invalid("package version is not valid semver for rollbackFloor comparison");
    if (compareSemver(parsedFloor, parsedExpected) > 0) {
      return invalid(`rollbackFloor ${raw.rollbackFloor} is newer than package version ${expectedVersion}`);
    }
  }
  if (!isRecord(raw.reads) || !isRecord(raw.writes) || Object.keys(raw.reads).length === 0) return invalid("it lists no stores");
  if (Object.keys(raw.writes).some(id => !Object.hasOwn(raw.reads, id))) return invalid("reads and writes list different stores");
  for (const [id, range] of Object.entries(raw.reads)) {
    if (!Array.isArray(range) || range.length !== 2 || !range.every(isFormat) || range[0] > range[1]) return invalid(`the read range of ${id} is invalid`);
    const written = Object.hasOwn(raw.writes, id) ? raw.writes[id] : undefined;
    if (!isFormat(written) || written < range[0] || written > range[1]) return invalid(`the written format of ${id} is invalid`);
  }
  return { ok: true, contract: raw };
}

/** Refuse a target version below `floor`, or an unreadable target when a floor is set. */
function rollbackFloorRefusal({ floor, targetVersion, target }) {
  if (floor === null || floor === undefined) return undefined;
  const parsedFloor = parseSemver(floor);
  const label = target ?? `version ${targetVersion ?? "?"}`;
  if (!parsedFloor) return `${label} cannot be validated against an invalid rollback floor`;
  const parsedTarget = parseSemver(targetVersion);
  if (!parsedTarget) return `${label} cannot satisfy the rollback floor ${floor} required by this OpenCodex home`;
  if (compareSemver(parsedTarget, parsedFloor) < 0) {
    return `${label} is below the rollback floor ${floor} required by this OpenCodex home`;
  }
  return undefined;
}

/** The rows of a damaged manifest that still name a format, without those a build may recreate. */
function readableRows(raw) {
  if (!isRecord(raw) || !isRecord(raw.stores)) return [];
  return Object.entries(raw.stores).flatMap(([id, row]) => {
    const known = Object.hasOwn(PRE_CONTRACT_HOME, id) ? PRE_CONTRACT_HOME[id] : undefined;
    if (!isRecord(row) || !isFormat(row.format) || !known && row.rollback === "rebuild") return [];
    return [[id, { format: row.format, kind: known ? known.kind : row.kind }]];
  });
}

/** What the manifest records, or a reason why the formats of this home are unknown. */
function readHomeStores(stateHome, reads, withoutManifest = PRE_CONTRACT_HOME) {
  const refusal = (code, why, stores, rollbackFloor = null) => ({
    code, reason: `${STATE_MANIFEST_FILENAME} in this OpenCodex home ${why}`, stores, rollbackFloor,
  });
  const unknown = why => refusal("unknown", why);
  const readableFloor = raw => (isRecord(raw) && typeof raw.rollbackFloor === "string" && parseSemver(raw.rollbackFloor) ? raw.rollbackFloor : null);
  const damaged = raw => refusal("damaged", "is damaged. Start OpenCodex once, which rebuilds the file, then update again", readableRows(raw), readableFloor(raw));
  let text;
  try { text = readOptional(join(stateHome, STATE_MANIFEST_FILENAME)); }
  catch (error) { return unknown(`could not be read (${error?.code ?? "unknown error"})`); }
  // Left by a build from before the contract, or by a connected client, which never writes one.
  if (text === undefined) return { stores: Object.entries(withoutManifest), rollbackFloor: null };
  let raw;
  try { raw = JSON.parse(text); } catch { return damaged(); }
  if (!isRecord(raw) || !isFormat(raw.schema)) return damaged(raw);
  if (raw.schema > STATE_MANIFEST_SCHEMA) return unknown(`was written by a newer OpenCodex (schema ${raw.schema}), so its formats are unknown to this updater`);
  if (typeof raw.homeId !== "string" || !HOME_ID.test(raw.homeId) || !isRecord(raw.stores)
    || !isRecord(raw.writtenBy) || typeof raw.writtenBy.version !== "string" || typeof raw.writtenBy.engine !== "string") return damaged(raw);
  if (Object.hasOwn(raw, "rollbackFloor") && raw.rollbackFloor !== null && !parseSemver(raw.rollbackFloor)) return damaged(raw);
  // Every build that writes a manifest records these stores, and later builds keep the rows.
  if (Object.keys(PRE_CONTRACT_HOME).some(id => !Object.hasOwn(raw.stores, id))) return damaged(raw);
  const stores = [];
  for (const [id, row] of Object.entries(raw.stores)) {
    // For those stores the kind is known, so a row cannot say that one of them may be lost.
    const known = Object.hasOwn(PRE_CONTRACT_HOME, id) ? PRE_CONTRACT_HOME[id] : undefined;
    if (!known && isRecord(row) && row.rollback === "rebuild") continue;
    if (!known && isRecord(row) && row.kind === "derived" && !isFormat(row.format)
      && !reads?.[id]) continue;
    // A start copies a row it does not know unchanged, so only a build that knows the store can repair it.
    if (!isRecord(row) || !isFormat(row.format)) {
      if (known) return damaged(raw);
      const why = `has no valid format for ${id}. Start a version that knows this store once, then update again`;
      return Object.hasOwn(reads ?? {}, id) ? refusal("damaged", why, readableRows(raw)) : unknown(why);
    }
    stores.push([id, { format: row.format, kind: known ? known.kind : row.kind }]);
  }
  return { stores, rollbackFloor: typeof raw.rollbackFloor === "string" ? raw.rollbackFloor : null };
}

const formatRange = ([oldest, newest]) => oldest === newest ? `format ${oldest}` : `formats ${oldest} to ${newest}`;

function unreadableStores(stores, reads, target) {
  const problems = [];
  for (const [id, row] of stores) {
    const range = Object.hasOwn(reads, id) ? reads[id] : undefined;
    if (range === undefined) {
      if (row.kind !== "derived" && (row.format > 1 || Object.hasOwn(PRE_CONTRACT_HOME, id))) problems.push(`${id} is format ${row.format} here and unknown to ${target}`);
    } else if (row.format < range[0] || row.format > range[1]) {
      problems.push(`${id} is format ${row.format} here, and ${target} reads ${formatRange(range)}`);
    }
  }
  if (problems.length === 0) return undefined;
  const rest = problems.length > 5 ? `; and ${problems.length - 5} more` : "";
  return `${target} cannot read the data in this OpenCodex home: ${problems.slice(0, 5).join("; ")}${rest}`;
}

/**
 * Why a build with these read ranges may not use the home, or undefined when it may.
 *
 * "unknown" and "incompatible" refuse any build. A "damaged" manifest is rebuilt by the next start of this build, so a
 * caller that is about to start may go on, unless `incompatible` says that a row which is still readable
 * names a format outside the ranges. `withoutManifest` is what a home without one holds, by default the
 * formats from before the manifest.
 */
export function homeCompatibilityRefusal({ reads, target, targetVersion, stateHome, withoutManifest, rollbackFloor, requireTargetVersion = false }) {
  const home = readHomeStores(stateHome, reads, withoutManifest);
  const incompatible = unreadableStores(home.stores ?? [], reads, target);
  const effectiveFloor = maxSemverString(home.rollbackFloor, rollbackFloor);
  const floorRefusal = effectiveFloor && (requireTargetVersion || targetVersion !== undefined)
    ? rollbackFloorRefusal({ floor: effectiveFloor, targetVersion, target })
    : undefined;
  const combinedIncompatible = incompatible ?? floorRefusal;
  if (home.reason) return { code: home.code, reason: home.reason, incompatible: combinedIncompatible };
  if (combinedIncompatible) return { code: "incompatible", reason: combinedIncompatible, incompatible: combinedIncompatible };
  return undefined;
}

function readInstalledRollbackFloor(currentPackageDir) {
  if (typeof currentPackageDir !== "string" || !currentPackageDir) return { ok: true, floor: null };
  let text;
  try { text = readOptional(join(currentPackageDir, UPDATE_CONTRACT_FILENAME)); }
  catch (error) { return { ok: false, reason: `${UPDATE_CONTRACT_FILENAME} of the installed package could not be read (${error?.code ?? "unknown error"})` }; }
  if (text === undefined) return { ok: true, floor: null };
  let pkgVersion;
  try { pkgVersion = JSON.parse(readFileSync(join(currentPackageDir, "package.json"), "utf8")).version; }
  catch { return { ok: false, reason: "package.json of the installed package could not be read" }; }
  const parsed = parseUpdateContract(text, pkgVersion);
  if (!parsed.ok) return { ok: false, reason: `${UPDATE_CONTRACT_FILENAME} of the installed package cannot be used: ${parsed.reason}` };
  return { ok: true, floor: parsed.contract.rollbackFloor };
}

/** Read the effective rollback floor from both the home manifest and installed package contract; fail closed on unreadable/invalid metadata. */
export function readEffectiveRollbackFloor({ stateHome, currentPackageDir }) {
  const installed = readInstalledRollbackFloor(currentPackageDir);
  if (!installed.ok) return installed;
  if (typeof stateHome !== "string" || !stateHome) return { ok: false, reason: "the OpenCodex home to check was not given" };
  let text;
  try { text = readOptional(join(stateHome, STATE_MANIFEST_FILENAME)); }
  catch (error) { return { ok: false, reason: `${STATE_MANIFEST_FILENAME} could not be read (${error?.code ?? "unknown error"})` }; }
  let homeFloor = null;
  if (text !== undefined) {
    let raw;
    try { raw = JSON.parse(text); } catch { return { ok: false, reason: `${STATE_MANIFEST_FILENAME} is damaged` }; }
    if (!isRecord(raw) || !isFormat(raw.schema)) return { ok: false, reason: `${STATE_MANIFEST_FILENAME} is damaged` };
    if (raw.schema > STATE_MANIFEST_SCHEMA) return { ok: false, reason: `${STATE_MANIFEST_FILENAME} uses schema ${raw.schema}` };
    if (Object.hasOwn(raw, "rollbackFloor") && raw.rollbackFloor !== null) {
      if (typeof raw.rollbackFloor !== "string" || !parseSemver(raw.rollbackFloor)) {
        return { ok: false, reason: `${STATE_MANIFEST_FILENAME} has an invalid rollbackFloor` };
      }
      homeFloor = raw.rollbackFloor;
    }
  }
  return { ok: true, floor: maxSemverString(homeFloor, installed.floor) };
}

/**
 * Why the staged package in `packageDir` may not replace the live one, or undefined when it may.
 * Checks format ranges, required stores, and any active rollback floor from the home or live contract.
 */
export function stateCompatibilityRefusal({ packageDir, packageVersion, stateHome, currentPackageDir }) {
  const target = `version ${packageVersion ?? "?"}`;
  let reads = PRE_CONTRACT_READS;
  let text;
  try { text = readOptional(join(packageDir, UPDATE_CONTRACT_FILENAME)); }
  catch (error) { return `${UPDATE_CONTRACT_FILENAME} of ${target} could not be read (${error?.code ?? "unknown error"})`; }
  if (text !== undefined) {
    const parsed = parseUpdateContract(text, packageVersion);
    if (!parsed.ok) return `${UPDATE_CONTRACT_FILENAME} of ${target} cannot be used: ${parsed.reason}`;
    reads = parsed.contract.reads;
  }
  const installedFloor = readInstalledRollbackFloor(currentPackageDir);
  if (!installedFloor.ok) return installedFloor.reason;
  if (typeof stateHome !== "string" || !stateHome) return "the OpenCodex home to check was not given";
  return homeCompatibilityRefusal({
    reads, target, targetVersion: packageVersion, stateHome, rollbackFloor: installedFloor.floor, requireTargetVersion: true,
  })?.reason;
}
