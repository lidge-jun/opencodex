import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { atomicWriteFile, isMissingPathError } from "../config/atomic-write";
import { withConfigMutationLockSync } from "../config/mutation-lock";
import { assertNotRealHomeUnderTest } from "../lib/test-home-guard";
import { parseStrictSemver } from "../lib/strict-semver";
import { hardenSecretDir } from "../lib/windows-secret-acl";
import { PLAN_RUNTIME_OWNERS, type InstallKind, type PlanRuntimeOwner, type UpdateRoute } from "./child-update-contract";
import { childObservationsPath } from "./paths";
import { readLinkStore } from "./store";

/**
 * What the Home last learned about each Child, keyed by link id, in <configDir>/link/child-observations.json.
 * A cache, not a trust boundary: unlike links.json's strict record keys, unknown keys are dropped, an invalid entry is
 * dropped and a damaged or foreign file reads as empty, so a downgraded Home ignores it and links.json never changes.
 * What a write would lose that way is kept beside it (setAsideDamaged), because the Home downgrade guard reads the versions.
 */
export const CHILD_OBSERVATIONS_SCHEMA = "ocx.link.child-observations/1";
const CHILD_OBSERVATIONS_MAX_BYTES = 1024 * 1024;
export type ChildOp = "observe" | "sync" | "restart-codex" | "update";
/** The persisted slice of a wp3 job item. */
export interface ChildOperationSummary {
  op: ChildOp; jobId: string; state: string; reason: string | null;
  fromVersion?: string; toVersion?: string; finishedAt: string;
}
export interface ChildObservation {
  observedAt: string; source: "plan" | "inspect" | "peer";
  installedVersion: string | null; installKind: InstallKind; runtimeOwner: PlanRuntimeOwner | null;
  updateRoute: UpdateRoute; updateReason: string | null; targetVersion: string | null;
  catalogPulledAt: number | null; lastOperation: ChildOperationSummary | null; suppressedTarget: string | null;
  /** Etag of the catalog bytes served with the pull at catalogPulledAt. Display verdict only. */
  catalogPulledEtag: string | null;
  catalogPulledSourceEtag?: string | null;
  /** Home catalog etag current when a Home-run pinned sync of this Child last reported synced. Fan-out eligibility
   *  uses this field, never catalogPulledAt: a GET of /v1/catalog only proves a fetch. */
  catalogSyncedEtag: string | null;
  /** Counted automatic update attempts for one target; survives a Home restart. */
  autoUpdateAttempts: { target: string; count: number } | null;
  /** plan.updateInFlight from the last ocx.update.plan/1 probe; null when the observation did not come from a plan.
   *  Not a carried field: every observe replaces it. */
  updateInFlight: boolean | null;
  /** An update whose result is unknown. A record carrying desktopRequestId is cleared only by the Desktop route's
   *  status reconciliation or by expiry, never by a sync. */
  pendingUpdateRecovery: { target: string; since: string; until: string; desktopRequestId?: string } | null;
  /** The platform the plan probe ran on (#9172). Absent on observations recorded before it or not taken from a plan. */
  platform?: "posix" | "windows";
  /**
   * The Home version a plan was made against. A plan's target, its up-to-date and downgrade verdicts and its
   * orchestrated route all compare the Child with that version, so once the Home moves they no longer hold. Absent on
   * observations recorded before the field existed and on those observe did not take from SSH.
   */
  homeVersion?: string;
}
/** Fields an operation or the Home owns; a fresh observe never overwrites them. Missing in an older file ⇒ null. */
export const CARRIED_OBSERVATION_FIELDS = ["catalogPulledAt", "catalogPulledEtag", "catalogPulledSourceEtag", "catalogSyncedEtag", "lastOperation",
  "suppressedTarget", "autoUpdateAttempts", "pendingUpdateRecovery"] as const;
interface ChildObservationsFile {
  schema: typeof CHILD_OBSERVATIONS_SCHEMA;
  homeCatalog: { etag: string; changedAt: number } | null;
  children: Record<string, ChildObservation>;
}

const LINK_ID = /^lnk_[0-9a-f]{16}$/;
// Underscores: the sync classifier's reasons carry the Child's own mismatch token (child-link-mismatch:other_link).
const REASON = /^[a-z][a-z0-9:_-]{0,79}$/;
const STATE = /^[a-z][a-z0-9-]{0,63}$/;
const OPAQUE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const SOURCES: ReadonlySet<string> = new Set(["plan", "inspect", "peer"]);
const OPS: ReadonlySet<string> = new Set<ChildOp>(["observe", "sync", "restart-codex", "update"]);
const INSTALL_KINDS: ReadonlySet<string> = new Set<InstallKind>(["npm", "pnpm", "bun", "source", "mise", "desktop-app", "goat", "standalone", "ocx-child", "unknown"]);
const ROUTES: ReadonlySet<string> = new Set<UpdateRoute>(["orchestrated", "desktop-request", "owner-action", "replant", "none"]);

/** Thrown inside a field reader; the entry that holds the field is dropped. */
class Drop extends Error {}
const drop = (): never => { throw new Drop(); };
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const version = (value: unknown): string => typeof value === "string" && value.length <= 128 && parseStrictSemver(value) ? value : drop();
const nullable = <T>(value: unknown, read: (value: unknown) => T): T | null => value === null || value === undefined ? null : read(value);
const time = (value: unknown): string => typeof value === "string" && value.length <= 64 && !Number.isNaN(Date.parse(value)) ? value : drop();
const epoch = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : drop();
const token = (pattern: RegExp) => (value: unknown): string => typeof value === "string" && pattern.test(value) ? value : drop();
const member = <T extends string>(set: ReadonlySet<string>) => (value: unknown): T => typeof value === "string" && set.has(value) ? value as T : drop();
// Etags are quoted opaque strings; anything printable and bounded is kept.
const etag = (value: unknown): string => typeof value === "string" && value.length >= 1 && value.length <= 256 && /^[\x20-\x7e]+$/.test(value) ? value : drop();

function summary(value: unknown): ChildOperationSummary {
  if (!isObject(value)) return drop();
  return {
    op: member<ChildOp>(OPS)(value.op), jobId: token(OPAQUE_ID)(value.jobId), state: token(STATE)(value.state),
    reason: nullable(value.reason, token(REASON)),
    ...(value.fromVersion === undefined ? {} : { fromVersion: version(value.fromVersion) }),
    ...(value.toVersion === undefined ? {} : { toVersion: version(value.toVersion) }),
    finishedAt: time(value.finishedAt),
  };
}
function attempts(value: unknown): { target: string; count: number } {
  if (!isObject(value)) return drop();
  const count = value.count;
  return { target: version(value.target), count: typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : drop() };
}
function recovery(value: unknown): NonNullable<ChildObservation["pendingUpdateRecovery"]> {
  if (!isObject(value)) return drop();
  return { target: version(value.target), since: time(value.since), until: time(value.until),
    ...(value.desktopRequestId === undefined ? {} : { desktopRequestId: token(OPAQUE_ID)(value.desktopRequestId) }) };
}
function observation(value: unknown): ChildObservation {
  if (!isObject(value)) return drop();
  return {
    observedAt: time(value.observedAt), source: member<ChildObservation["source"]>(SOURCES)(value.source),
    installedVersion: nullable(value.installedVersion, version), installKind: member<InstallKind>(INSTALL_KINDS)(value.installKind),
    runtimeOwner: nullable(value.runtimeOwner, member<PlanRuntimeOwner>(PLAN_RUNTIME_OWNERS)),
    updateRoute: member<UpdateRoute>(ROUTES)(value.updateRoute), updateReason: nullable(value.updateReason, token(REASON)),
    targetVersion: nullable(value.targetVersion, version), catalogPulledAt: nullable(value.catalogPulledAt, epoch),
    lastOperation: nullable(value.lastOperation, summary), suppressedTarget: nullable(value.suppressedTarget, version),
    catalogPulledEtag: nullable(value.catalogPulledEtag, etag), catalogSyncedEtag: nullable(value.catalogSyncedEtag, etag),
    ...(value.catalogPulledSourceEtag == null ? {} : { catalogPulledSourceEtag: etag(value.catalogPulledSourceEtag) }),
    autoUpdateAttempts: nullable(value.autoUpdateAttempts, attempts),
    updateInFlight: nullable(value.updateInFlight, item => typeof item === "boolean" ? item : drop()),
    pendingUpdateRecovery: nullable(value.pendingUpdateRecovery, recovery),
    ...(value.platform === "posix" || value.platform === "windows" ? { platform: value.platform } : {}),
    // Tolerant like platform: a damaged value is dropped, never the entry that holds it.
    ...(typeof value.homeVersion === "string" && value.homeVersion.length <= 128 && parseStrictSemver(value.homeVersion) ? { homeVersion: value.homeVersion } : {}),
  };
}
function homeCatalog(value: unknown): ChildObservationsFile["homeCatalog"] {
  if (!isObject(value)) return null;
  try { return { etag: etag(value.etag), changedAt: epoch(value.changedAt) }; } catch (error) {
    if (error instanceof Drop) return null;
    throw error;
  }
}

export function emptyChildObservations(): ChildObservationsFile {
  return { schema: CHILD_OBSERVATIONS_SCHEMA, homeCatalog: null, children: {} };
}

export function withoutCarriedFields(value: ChildObservation): Partial<ChildObservation> {
  const copy: Partial<ChildObservation> = { ...value };
  for (const field of CARRIED_OBSERVATION_FIELDS) delete copy[field];
  return copy;
}

/** Tolerant: unknown keys dropped, an invalid entry dropped, an invalid file or wrong schema reads as empty. */
export function parseChildObservations(text: string): ChildObservationsFile {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return emptyChildObservations(); }
  if (!isObject(raw) || raw.schema !== CHILD_OBSERVATIONS_SCHEMA) return emptyChildObservations();
  const file: ChildObservationsFile = { schema: CHILD_OBSERVATIONS_SCHEMA, homeCatalog: homeCatalog(raw.homeCatalog), children: {} };
  if (!isObject(raw.children)) return file;
  for (const [linkId, entry] of Object.entries(raw.children)) {
    if (!LINK_ID.test(linkId)) continue;
    try { file.children[linkId] = observation(entry); } catch (error) {
      if (!(error instanceof Drop)) throw error;
    }
  }
  return file;
}

/** Missing, unreadable, larger than 1 MiB or damaged → empty. Never throws for content. */
export function readChildObservations(path: string = childObservationsPath()): ChildObservationsFile {
  let bytes: Buffer;
  try { bytes = readFileSync(path); } catch { return emptyChildObservations(); }
  if (bytes.length > CHILD_OBSERVATIONS_MAX_BYTES) return emptyChildObservations();
  return parseChildObservations(bytes.toString("utf8"));
}

/** The file was read and its content is not usable, as opposed to a read that failed. */
export class DamagedObservationsError extends Error { override readonly name = "DamagedObservationsError"; }

/**
 * The observations file for a decision that must not mistake "cannot be read" for "nothing recorded". Only a missing file
 * is empty; anything unreadable, or an entry or field the tolerant reader would drop, throws.
 */
export function readChildObservationsStrict(path: string = childObservationsPath()): ChildObservationsFile {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch (error) {
    if (isMissingPathError(error)) return emptyChildObservations();
    throw error;
  }
  let raw: unknown = null;
  try { if (Buffer.byteLength(text) <= CHILD_OBSERVATIONS_MAX_BYTES) raw = JSON.parse(text); } catch { /* damaged */ }
  if (!isObject(raw) || raw.schema !== CHILD_OBSERVATIONS_SCHEMA || !isObject(raw.children)) throw new DamagedObservationsError("child observations are damaged");
  const file = parseChildObservations(text);
  for (const [linkId, entry] of Object.entries(raw.children)) {
    const read = Object.hasOwn(file.children, linkId) ? file.children[linkId] : undefined;
    // The reader drops these two fields alone when their value is not one it knows, and keeps the entry.
    if (!read || !isObject(entry) || (entry.platform !== undefined && read.platform === undefined) || (entry.homeVersion !== undefined && read.homeVersion === undefined)) throw new DamagedObservationsError("a child observation is damaged");
  }
  if (raw.homeCatalog != null && file.homeCatalog === null) throw new DamagedObservationsError("the recorded catalog is damaged");
  return file;
}

const DAMAGED_MARK = ".damaged-";
/** Files set aside by setAsideDamaged. While one is there, a version this Home once knew may be missing. */
export function damagedChildObservations(path: string = childObservationsPath()): string[] {
  return besides(path, DAMAGED_MARK).map(name => join(dirname(path), name));
}
function besides(path: string, mark: string): string[] {
  try { return readdirSync(dirname(path)).filter(name => name.startsWith(basename(path) + mark)).sort(); }
  catch (error) { if (isMissingPathError(error)) return []; throw error; }
}
/** Never replaced or deleted here: an operator who looked at the Children it names removes it. */
function setAsideDamaged(path: string): void {
  // A rename replaces what has the new name, so no two may get the same one.
  renameSync(path, path + DAMAGED_MARK + Date.now() + "-" + randomUUID());
  syncDirectory(path);
}

/** Put the directory entries beside path on disk. Windows has no directory handle to sync. */
function syncDirectory(path: string): void {
  if (process.platform === "win32") return;
  const dir = openSync(dirname(path), "r");
  try { fsyncSync(dir); } finally { closeSync(dir); }
}
/** Put a replaced file and its directory entry on disk. */
export function syncReplacedFile(path: string): void {
  const file = openSync(path, "r+");
  try { fsyncSync(file); } finally { closeSync(file); }
  syncDirectory(path);
}

/**
 * One empty file per Child that connects on its own, there while an answer of that Child is not known to be stored: it
 * may have told a newer version than the one on record, and for such a Child an unknown version does not block a Home
 * downgrade. It is a file of its own so that it can be made when the observations cannot be written: it needs neither
 * their lock nor room in them.
 */
const UNSETTLED_MARK = ".unsettled-";
/**
 * Durable when this returns. True when this call made the mark, false when one was left from before. When it throws, no
 * check follows, so a mark it made is taken away again: nothing would be there to settle it.
 */
export function markChildUnsettled(linkId: string, path: string = childObservationsPath(), sync: (path: string) => void = syncDirectory,
  close: (descriptor: number) => void = closeSync): boolean {
  if (!LINK_ID.test(linkId)) throw new TypeError("invalid link id");
  assertNotRealHomeUnderTest(dirname(dirname(path)));
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let mark: number | null = null;
  try { mark = openSync(path + UNSETTLED_MARK + linkId, "wx", 0o600); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const made = mark !== null;
  // From here the mark is there: whatever fails, one this call made does not stay.
  try {
    if (mark !== null) close(mark);
    sync(path);
  } catch (error) {
    if (made) rmSync(path + UNSETTLED_MARK + linkId, { force: true });
    throw error;
  }
  return made;
}
/** Remove the mark, once the observations that settle it are on disk. */
export function settleChild(linkId: string, path: string = childObservationsPath()): void {
  if (existsSync(path)) syncReplacedFile(path);
  rmSync(path + UNSETTLED_MARK + linkId, { force: true });
  syncDirectory(path);
}
export function unsettledChildren(path: string = childObservationsPath()): ReadonlySet<string> {
  return new Set(besides(path, UNSETTLED_MARK).map(name => name.slice(basename(path).length + UNSETTLED_MARK.length)));
}

/**
 * Read–mutate–write under withConfigMutationLockSync. Inside the lock it reads links.json and drops entries whose link
 * id is absent, and their marks (markChildUnsettled); a damaged links.json disables pruning for that write only. Dir 0700 (hardenSecretDir on Windows), file
 * written with atomicWriteFile then chmod 0600, as writeLinkStore. Throws ConfigMutationLockError on contention
 * (busy_timeout=0); callers decide whether to retry. A damaged file is set aside before what is left of it is written; a
 * file that cannot be read throws. No entry of a linked Child is ever left out to save space, because the Home downgrade
 * guard may need it: a file that would pass CHILD_OBSERVATIONS_MAX_BYTES is not written, and this throws.
 */
export function updateChildObservations(mutate: (file: ChildObservationsFile) => void,
  deps: { path?: string; storePath?: string } = {}): ChildObservationsFile {
  const path = deps.path ?? childObservationsPath();
  const dir = dirname(path), configDir = dirname(dir);
  assertNotRealHomeUnderTest(configDir);
  return withConfigMutationLockSync(() => {
    let current: ChildObservationsFile, damaged = false;
    try { current = readChildObservationsStrict(path); } catch (error) {
      if (!(error instanceof DamagedObservationsError)) throw error;
      current = readChildObservations(path);
      damaged = true;
    }
    mutate(current);
    const next = parseChildObservations(JSON.stringify(current));
    let linkIds: Set<string> | null = null;
    try { linkIds = new Set(readLinkStore(deps.storePath ?? join(dir, "links.json")).links.map(link => link.id)); } catch { linkIds = null; }
    if (linkIds) {
      for (const linkId of Object.keys(next.children)) if (!linkIds.has(linkId)) delete next.children[linkId];
      for (const linkId of unsettledChildren(path)) if (!linkIds.has(linkId)) rmSync(path + UNSETTLED_MARK + linkId, { force: true });
    }
    const text = `${JSON.stringify(next, null, 2)}\n`;
    if (Buffer.byteLength(text) > CHILD_OBSERVATIONS_MAX_BYTES) throw new RangeError("child observations exceed their size limit");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform === "win32") hardenSecretDir(dir, { required: true });
    else chmodSync(dir, 0o700);
    if (damaged) setAsideDamaged(path);
    atomicWriteFile(path, text);
    if (process.platform !== "win32") chmodSync(path, 0o600);
    return next;
  }, configDir);
}

/**
 * Merge a patch into one Child's entry and stamp observedAt with now. A patch without installedVersion (a catalog pull,
 * an operation summary, a check whose Child told no version) keeps an existing entry's observedAt, so the version never
 * reads fresher than it is.
 * A Child never observed before starts as an unknown "inspect" record with every field null, so an operation summary
 * can be stored before the first observe; that new entry is stamped.
 */
export function patchChildObservation(file: ChildObservationsFile, linkId: string, patch: Partial<ChildObservation>, now: Date): void {
  const existing = file.children[linkId];
  const base: ChildObservation = existing ?? {
    observedAt: now.toISOString(), source: "inspect", installedVersion: null, installKind: "unknown", runtimeOwner: null,
    updateRoute: "none", updateReason: null, targetVersion: null, catalogPulledAt: null, lastOperation: null, suppressedTarget: null,
    catalogPulledEtag: null, catalogSyncedEtag: null, autoUpdateAttempts: null, updateInFlight: null, pendingUpdateRecovery: null,
  };
  const keepsAge = existing !== undefined && !("installedVersion" in patch);
  file.children[linkId] = { ...base, ...patch, observedAt: keepsAge ? base.observedAt : now.toISOString() };
}

