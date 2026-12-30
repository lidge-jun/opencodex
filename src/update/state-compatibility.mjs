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

const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isFormat = value => Number.isSafeInteger(value) && value >= 1;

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
  if (raw.rollbackFloor !== null && (typeof raw.rollbackFloor !== "string" || !raw.rollbackFloor)) return invalid("rollbackFloor is neither null nor a version");
  if (!isRecord(raw.reads) || !isRecord(raw.writes) || Object.keys(raw.reads).length === 0) return invalid("it lists no stores");
  if (Object.keys(raw.writes).some(id => !Object.hasOwn(raw.reads, id))) return invalid("reads and writes list different stores");
  for (const [id, range] of Object.entries(raw.reads)) {
    if (!Array.isArray(range) || range.length !== 2 || !range.every(isFormat) || range[0] > range[1]) return invalid(`the read range of ${id} is invalid`);
    const written = Object.hasOwn(raw.writes, id) ? raw.writes[id] : undefined;
    if (!isFormat(written) || written < range[0] || written > range[1]) return invalid(`the written format of ${id} is invalid`);
  }
  return { ok: true, contract: raw };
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
  const refusal = (code, why, stores) => ({ code, reason: `${STATE_MANIFEST_FILENAME} in this OpenCodex home ${why}`, stores });
  const unknown = why => refusal("unknown", why);
  const damaged = raw => refusal("damaged", "is damaged. Start OpenCodex once, which rebuilds the file, then update again", readableRows(raw));
  let text;
  try { text = readOptional(join(stateHome, STATE_MANIFEST_FILENAME)); }
  catch (error) { return unknown(`could not be read (${error?.code ?? "unknown error"})`); }
  // Left by a build from before the contract, or by a connected client, which never writes one.
  if (text === undefined) return { stores: Object.entries(withoutManifest) };
  let raw;
  try { raw = JSON.parse(text); } catch { return damaged(); }
  if (!isRecord(raw) || !isFormat(raw.schema)) return damaged(raw);
  if (raw.schema > STATE_MANIFEST_SCHEMA) return unknown(`was written by a newer OpenCodex (schema ${raw.schema}), so its formats are unknown to this updater`);
  if (typeof raw.homeId !== "string" || !HOME_ID.test(raw.homeId) || !isRecord(raw.stores)
    || !isRecord(raw.writtenBy) || typeof raw.writtenBy.version !== "string" || typeof raw.writtenBy.engine !== "string") return damaged(raw);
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
  return { stores };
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
export function homeCompatibilityRefusal({ reads, target, stateHome, withoutManifest }) {
  const home = readHomeStores(stateHome, reads, withoutManifest);
  const incompatible = unreadableStores(home.stores ?? [], reads, target);
  if (home.reason) return { code: home.code, reason: home.reason, incompatible };
  return incompatible && { code: "incompatible", reason: incompatible, incompatible };
}

/**
 * Why the package in `packageDir` may not replace the live one, or undefined when it may.
 *
 * - A store the home may recreate (`rollback: "rebuild"`) never stops an update.
 * - A recorded format has to be inside the range the package reads. The manifest's `minReader` is not
 *   consulted: it says who can read a file, and the package would also write it.
 * - A package that lacks an authoritative or credential store of the fixed record is refused.
 * - A package that does not know such a store added later is refused above format 1. At format 1 it
 *   leaves the file alone, and the manifest lists the store even when the home has no such file.
 * - A package that does not know a lock or process record is not refused, since it never opens it.
 * - A package without a contract knows and reads what the last builds without one did.
 */
export function stateCompatibilityRefusal({ packageDir, packageVersion, stateHome }) {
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
  if (typeof stateHome !== "string" || !stateHome) return "the OpenCodex home to check was not given";
  return homeCompatibilityRefusal({ reads, target, stateHome })?.reason;
}
