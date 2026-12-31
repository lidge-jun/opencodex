/**
 * The state volume of the container image.
 *
 *   docker/prepare-state.ts                  before every start, see there
 *   bun docker/state.ts list                 the snapshots in the volume
 *   bun docker/state.ts restore [update-ID]  before going back to an earlier image, with the hub stopped
 *
 * An image upgrade replaces the package outside OpenCodex, so only the first start of the new image can save
 * the state the previous one left. It does so with the snapshot of the npm updater
 * (src/update/state-snapshot.mjs), which contains no login, account or token file. `container-image.json` in
 * the volume names the image that used it last and the formats that image reads.
 *
 * Import no module here that opens a store as soon as the home is locked: nothing may change before the snapshot
 * is complete.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { atomicWriteFile } from "../src/config/atomic-write";
import { getConfigDir } from "../src/config/paths";
import { acquireSpendLedgerOwner, type SpendLedgerOwnerLease } from "../src/lib/spend-ledger-owner";
import { acquireHomeLease } from "../src/runtime/home-lease";
import type { HomeLeaseRole } from "../src/runtime/home-lease-descriptor";
import { STATE_STORE_FORMATS } from "../src/state/formats";
import { STATE_MANIFEST_SCHEMA, stateManifestPath, writeStateManifest } from "../src/state/manifest";
import { drainForDowngrade } from "../src/update/credential-drain.mjs";
import { effectiveCodexHome, interruptedRestoreRefusal } from "../src/update/npm-state-snapshot.mjs";
import { PRE_CONTRACT_HOME, PRE_CONTRACT_READS } from "../src/update/pre-contract-stores.mjs";
import { homeCompatibilityRefusal } from "../src/update/state-compatibility.mjs";
import { inspectStateRestore, previousVersionReadsState, readCurrentManifest, restoreState } from "../src/update/state-restore.mjs";
import {
  createStateSnapshot, markStateSnapshotSwapped, readSnapshotManifest, retireStateSnapshot, SNAPSHOT_RELATIVE_PREFIX,
} from "../src/update/state-snapshot.mjs";
import { SNAPSHOT_FENCE_FILENAME, SNAPSHOT_MANIFEST_FILENAME } from "../src/update/state-snapshot-registry.mjs";

export const CONTAINER_IMAGE_FILENAME = "container-image.json";
export const APP_ROOT = resolve(import.meta.dir, "..");
const RECORD_SCHEMA = 1;
/** In place of a version in the manifest that saveState adds. No image wrote that one. */
const BASELINE_WRITER = "unknown";
const IMAGE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const SNAPSHOT_NAME = /^update-[A-Za-z0-9][A-Za-z0-9._+-]{7,127}$/;

type Reads = Readonly<Record<string, readonly [oldest: number, newest: number]>>;

export interface ContainerImage {
  /** Written by the last build step, so every image that differs has another one. */
  id: string;
  version: string;
  reads: Reads;
}

interface ImageRecord {
  schema: typeof RECORD_SCHEMA;
  /** Null after a restore: no image matches it, so the next start saves the state. */
  id: string | null;
  version: string | null;
  reads: Reads | null;
  /** The snapshot taken before this image first used the volume. A rollback restores it by default. */
  snapshot: string | null;
  /** When state-manifest.json had last been written at that time. */
  manifestMtimeMs: number | null;
}

interface SnapshotEntry { root: string; present: boolean; source: string; snapshot: string; size: number; sha256: string }
interface SnapshotContent { createdAt: string; reader: { kind: string; version?: string; reads: Reads }; entries: SnapshotEntry[] }

export interface StateHomes { home: string; codexHome: string }

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
export const imageName = (version: string | null | undefined): string => version ? `version ${version}` : "an image that kept no record";
export const stateHomes = (): StateHomes => ({ home: getConfigDir(), codexHome: effectiveCodexHome() });

export function readContainerImage(appRoot: string): ContainerImage {
  const { version } = JSON.parse(readFileSync(join(appRoot, "package.json"), "utf8")) as { version?: unknown };
  const id = readFileSync(join(appRoot, "docker/image-id"), "utf8").trim();
  if (typeof version !== "string" || !version || !IMAGE_ID.test(id)) throw new Error("this image has no valid version or docker/image-id");
  return { id, version, reads: Object.fromEntries(STATE_STORE_FORMATS.map(store => [store.id, [store.oldestReadable, store.format]])) };
}

function readJson(path: string): unknown {
  try { return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")); }
  catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

const isFormat = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1;

/** Null as a restore records it, and undefined for ranges that no image can have. */
function parseReads(value: unknown): Reads | null | undefined {
  if (value === null) return null;
  if (!isRecord(value) || Object.keys(value).length === 0) return undefined;
  const isRange = (range: unknown): boolean => Array.isArray(range) && range.length === 2
    && range.every(isFormat) && range[0] <= range[1];
  return Object.values(value).every(isRange) ? value as Reads : undefined;
}

/** Undefined for a missing, damaged or later record. The volume then counts as used by another image. */
function readRecord(home: string): ImageRecord | undefined {
  const value = readJson(join(home, CONTAINER_IMAGE_FILENAME));
  if (!isRecord(value) || value.schema !== RECORD_SCHEMA) return undefined;
  const reads = parseReads(value.reads);
  if (reads === undefined || value.id !== null && !(typeof value.id === "string" && IMAGE_ID.test(value.id))) return undefined;
  const text = (field: unknown): string | null => typeof field === "string" ? field : null;
  return {
    schema: RECORD_SCHEMA, id: text(value.id), version: text(value.version), reads,
    snapshot: typeof value.snapshot === "string" && SNAPSHOT_NAME.test(value.snapshot) ? value.snapshot : null,
    manifestMtimeMs: typeof value.manifestMtimeMs === "number" ? value.manifestMtimeMs : null,
  };
}

function writeRecord(home: string, record: Omit<ImageRecord, "schema">): void {
  atomicWriteFile(join(home, CONTAINER_IMAGE_FILENAME), JSON.stringify({ ...record, schema: RECORD_SCHEMA }, null, 2) + "\n",
    undefined, { syncBeforeRename: true });
}

/**
 * The manifest as a restore needs it, or null when there is none. Throws for a damaged one. The reader of the npm updater
 * leaves some rows out here that its restore rejects later, after it has begun. Here every row needs a format, unless it
 * says itself that the store can be rebuilt.
 */
function readSoundManifest(home: string): ReturnType<typeof readCurrentManifest> {
  const manifest = readCurrentManifest(home);
  for (const [id, row] of Object.entries(manifest?.stores ?? {})) {
    if (isRecord(row) && (isFormat(row.format) || row.rollback === "rebuild")) continue;
    throw new Error(`state-manifest.json has no valid format for ${id}`);
  }
  return manifest;
}

/** Counts a link whose target is missing as well. That is a manifest to refuse, and no reason to write one in its place. */
const hasManifest = (home: string): boolean => lstatSync(stateManifestPath(home), { throwIfNoEntry: false }) !== undefined;
const manifestMtime = (home: string): number | null => statSync(stateManifestPath(home), { throwIfNoEntry: false })?.mtimeMs ?? null;
const snapshotDir = (home: string, name: string): string => join(home, SNAPSHOT_RELATIVE_PREFIX, name);
const readSnapshot = (home: string, name: string): SnapshotContent => readSnapshotManifest(snapshotDir(home, name)) as unknown as SnapshotContent;

function snapshotNames(home: string): string[] {
  try { return readdirSync(join(home, SNAPSHOT_RELATIVE_PREFIX)).filter(name => SNAPSHOT_NAME.test(name)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** False for a snapshot that cannot be read: it was never finished, or only the receipt of a finished restore is damaged. */
function isInterrupted(home: string, name: string): boolean {
  try { return inspectStateRestore(snapshotDir(home, name)).state === "interrupted"; } catch { return false; }
}

/** Why no image may start now. A restore of `resumed` that did not finish is no reason, because the caller finishes it. */
function unfinishedRestore(home: string, resumed?: string): string | undefined {
  for (const name of snapshotNames(home)) {
    if (name !== resumed && isInterrupted(home, name)) {
      return `the restore of ${name} did not finish. Run "bun docker/state.ts restore ${name}" again, or restore the volume backup`;
    }
  }
  // What the CLI refuses after this. Refused here, the state is not saved first.
  return interruptedRestoreRefusal(["start"], home, resumed) ?? undefined;
}

/** Why this image may not use the volume. Only reads. */
function startRefusal(home: string, image: ContainerImage): string | undefined {
  const unfinished = unfinishedRestore(home);
  if (unfinished) return unfinished;
  // The server rebuilds a damaged manifest, but not one that still shows a newer format. saveState needs a sound one.
  return readerRefusal(home, image, { allowDamagedManifest: true });
}

/** The formats an image reads, as far as they were recorded. */
interface ReaderEvidence { version?: string; reads: Reads }

/**
 * Whether the recorded image wrote the current manifest, or undefined when no image did or it is damaged. A build writes the
 * rows of its own table first, in the order of `reads`. An image from before `container-image.json` does not know
 * the row of that file, so its manifest differs also when both have the same version.
 */
function manifestIsFrom(home: string, record: ImageRecord): boolean | undefined {
  let manifest: ReturnType<typeof readCurrentManifest>;
  try { manifest = readSoundManifest(home); } catch { return undefined; }
  if (!manifest || manifest.writtenBy.version === BASELINE_WRITER) return undefined;
  if (!record.reads) return false;
  const rows = Object.keys(manifest.stores);
  return manifest.writtenBy.version === record.version && Object.keys(record.reads).every((id, index) => rows[index] === id);
}

/** The version in config.json itself. A start that fails early may have raised it before the manifest. */
function configFormat(home: string): number {
  const config = readJson(join(home, "config.json"));
  const version = isRecord(config) ? config.openaiProviderTierVersion : undefined;
  return typeof version === "number" ? Math.max(1, Math.ceil(version)) : 1;
}

/**
 * What a home without a manifest holds: the formats of the image that ran last, or without its record those that every
 * build before the manifest wrote.
 */
function storesWithoutManifest(home: string): Readonly<Record<string, { format: number; kind: string }>> {
  const kinds = Object.fromEntries(STATE_STORE_FORMATS.map(store => [store.id, store.kind]));
  const recorded = Object.entries(readRecord(home)?.reads ?? {})
    .map(([id, [, format]]) => [id, { format, kind: PRE_CONTRACT_HOME[id]?.kind ?? kinds[id] ?? "authoritative" }]);
  return { ...PRE_CONTRACT_HOME, ...Object.fromEntries(recorded) };
}

/** Why an image with these formats may not use the home. */
function readerRefusal(home: string, { version, reads }: ReaderEvidence, { allowDamagedManifest = false } = {}): string | undefined {
  const refusal = homeCompatibilityRefusal({ reads, target: imageName(version), stateHome: home, withoutManifest: storesWithoutManifest(home) });
  const reason = allowDamagedManifest && refusal?.code === "damaged" ? refusal.incompatible : refusal?.reason;
  if (reason) return reason;
  const format = configFormat(home);
  const newest = reads.config?.[1] ?? 1;
  return format > newest ? `config.json is format ${format} here, and ${imageName(version)} reads up to format ${newest}` : undefined;
}

/** The image that used the volume last. Undefined when it kept no record. */
function previousReader(home: string, record: ImageRecord | undefined): ReaderEvidence | undefined {
  if (!record) return undefined;
  // Written after the record by another image, which therefore keeps none.
  if (manifestIsFrom(home, record) === false && manifestMtime(home) !== record.manifestMtimeMs) return undefined;
  return record.reads ? { version: record.version ?? undefined, reads: record.reads } : undefined;
}

/**
 * For which image a copy of the current state is. That one must be able to read it, or its rollback would fail after it
 * had changed files. If the record is lost or contradicts the state, the manifest and config.json still show the formats.
 */
function readerOfState(home: string, previous: ReaderEvidence | undefined): ReaderEvidence | undefined {
  if (!readerRefusal(home, previous ?? { reads: PRE_CONTRACT_READS })) return previous;
  let manifest: ReturnType<typeof readCurrentManifest>;
  try { manifest = readSoundManifest(home); } catch { return previous; } // saveState refuses a damaged one
  const reads = Object.entries(manifest?.stores ?? storesWithoutManifest(home)).flatMap(([id, row]) => {
    if (!isRecord(row) || !isFormat(row.format)) return [];
    // A start that failed early may have raised the config and not the manifest.
    return [[id, [row.format, id === "config" ? Math.max(row.format, configFormat(home)) : row.format]] as const];
  });
  const writer = manifest?.writtenBy.version;
  // If only the config is newer, a later image raised it and wrote no manifest. No version is known for that one.
  const isWriter = writer !== BASELINE_WRITER && configFormat(home) <= Number(manifest?.stores.config?.format ?? 1);
  return { version: isWriter ? writer : undefined, reads: Object.fromEntries(reads) as unknown as Reads };
}

/**
 * Whether the recorded image has to save the state again although it did so before. It normally has not, or a
 * crash loop would replace the clean copy. The exception is an image without a record that wrote its manifest since.
 */
const savedStateIsStale = (home: string, record: ImageRecord): boolean =>
  manifestIsFrom(home, record) === false && manifestMtime(home) !== record.manifestMtimeMs;

/** Both locks of a server. They also refuse a server in another container on this host. */
function lockHome(home: string, role: HomeLeaseRole): { release(): void } {
  const lease = acquireHomeLease({ configDir: home, role });
  let owner: SpendLedgerOwnerLease;
  try { owner = acquireSpendLedgerOwner(home, { lockUnsupported: lease.lockUnsupported }); }
  catch (error) { lease.release(); throw error; }
  return { release: () => { try { owner.release(); } finally { lease.release(); } } };
}

/**
 * Record the formats of a home that has no manifest. A snapshot without one could not be restored once the new
 * image has written its own.
 */
function writeBaselineManifest(home: string): void {
  const known = storesWithoutManifest(home);
  writeStateManifest({
    version: BASELINE_WRITER, configDir: home,
    stores: STATE_STORE_FORMATS.flatMap(store => {
      const recorded = known[store.id]?.format;
      // The only store whose file shows its format.
      const format = store.id === "config" ? Math.max(recorded ?? 1, configFormat(home)) : recorded;
      return format ? [{ ...store, format, minReader: format }] : [];
    }),
  });
}

/** Why nothing can be said about the manifest, not even that it is damaged. */
function foreignManifest(home: string): string | undefined {
  let manifest: unknown;
  try { manifest = readJson(stateManifestPath(home)); }
  catch (error) { return `could not be read (${(error as NodeJS.ErrnoException).code ?? "unknown error"}). Make it readable and repeat this step`; }
  return isRecord(manifest) && Number.isSafeInteger(manifest.schema) && (manifest.schema as number) > STATE_MANIFEST_SCHEMA
    ? `was written by a later image (schema ${manifest.schema}). Repeat this step with that image` : undefined;
}

/** Why no restore can work with the manifest as it is, neither now nor from a copy of it. */
function manifestProblem(home: string): string | undefined {
  try { return readSoundManifest(home) ? undefined : "is missing"; }
  catch (error) { return `is damaged (${error instanceof Error ? error.message : String(error)})`; }
}

/** One text for every case: which image ran last is not always recorded, and that one can refuse for the same reason. */
function assertRestorableManifest(home: string): void {
  const problem = manifestProblem(home);
  if (problem) throw new Error(`state-manifest.json ${problem}. Start exactly the image that ran last, which writes it again, and then repeat this step. If that image refuses as well or this message comes back, restore the volume backup. Without a backup, move state-manifest.json out of the volume and start that image again`);
}

/** Read every copy back. The writer has only hashed what it meant to write. */
export function verifySnapshot(home: string, name: string): void {
  for (const entry of readSnapshot(home, name).entries) {
    if (!entry.present) continue;
    const bytes = readFileSync(join(snapshotDir(home, name), entry.snapshot));
    if (bytes.byteLength !== entry.size || sha256(bytes) !== entry.sha256) {
      throw new Error(`the copy of ${entry.source} differs from the original`);
    }
  }
}

/**
 * Remove the copy of a failed attempt. Without its manifest nothing can restore it, so that goes first. The fence goes
 * last: it says that no restore had begun, and whatever is left without it would stop every start.
 */
export function removeSnapshot(home: string, name: string): void {
  const directory = snapshotDir(home, name);
  if (!existsSync(directory)) return;
  rmSync(join(directory, SNAPSHOT_MANIFEST_FILENAME), { force: true });
  for (const entry of readdirSync(directory)) {
    if (entry !== SNAPSHOT_FENCE_FILENAME) rmSync(join(directory, entry), { recursive: true, force: true });
  }
  rmSync(directory, { recursive: true, force: true });
}

/** Save the state and record `image` as the one that uses it from now on. Both happen or neither. */
function saveState({ home, codexHome }: StateHomes, image: ContainerImage, previous: ReaderEvidence | undefined): string {
  const attemptId = randomUUID();
  const name = `update-${attemptId}`;
  const addsManifest = !hasManifest(home);
  const discard = (): void => {
    removeSnapshot(home, name);
    if (addsManifest) rmSync(stateManifestPath(home), { force: true });
  };
  try {
    if (addsManifest) writeBaselineManifest(home);
    else assertRestorableManifest(home);
    const snapshot = createStateSnapshot({
      home, roots: { "codex-home": codexHome }, attemptId,
      // An unfinished attempt may belong to an npm update of this home, and an old copy goes only once this one is safe.
      prune: false,
      // Without recorded formats: those that every image from before the record reads.
      readerContract: previous,
    });
    verifySnapshot(home, name);
    // The new image goes live next. Only a marked snapshot survives the next update.
    markStateSnapshotSwapped(snapshot);
    writeRecord(home, { ...image, snapshot: name, manifestMtimeMs: manifestMtime(home) });
  } catch (error) {
    // The record can be in place although its write reported an error. The next start then relies on this copy.
    try { if (readRecord(home)?.snapshot !== name) discard(); } catch { /* what is left blocks no start, see removeSnapshot */ }
    throw new Error(`the state could not be saved before the upgrade: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  return name;
}

/** Retire the previous snapshot if its image can also read what was saved now. */
function retireSuperseded(home: string, name: string): void {
  if (inspectStateRestore(snapshotDir(home, name)).state !== "not-started") return;
  if (readerRefusal(home, readSnapshot(home, name).reader)) return;
  retireStateSnapshot({ path: snapshotDir(home, name) });
}

export interface PreparedState {
  kind: "same-image" | "saved";
  snapshot: string | null;
  previousVersion: string | null;
  /** The volume belongs to this process until this is released. */
  ownership: { release(): void };
}

/**
 * Make the volume ready for `image` and keep it locked. Throws when the server must not start; the state is then
 * as it was. Only the lock files may differ: taking the home raises its writer epoch, and that is never undone.
 */
export function prepareState(homes: StateHomes, image: ContainerImage): PreparedState {
  const { home } = homes;
  const refuseStart = (): void => {
    const refusal = startRefusal(home, image);
    if (refusal) throw new Error(refusal);
  };
  // Before the locks, whose files change, and again under them, because another image may have run meanwhile.
  refuseStart();
  const ownership = lockHome(home, "server");
  try {
    refuseStart();
    const record = readRecord(home);
    const sameImage = record?.id === image.id;
    if (sameImage && !savedStateIsStale(home, record)) {
      return { kind: "same-image", snapshot: record.snapshot, previousVersion: null, ownership };
    }
    const previous = readerOfState(home, previousReader(home, record));
    // Also for a volume that looks new. A server runs without config.json, and no other file shows that one never did.
    const snapshot = saveState(homes, image, previous);
    // The copy from before the first start of this image stays, because this image may have changed state since.
    if (record?.snapshot && !sameImage) {
      try { retireSuperseded(home, record.snapshot); } catch { /* it stays, which only costs space */ }
    }
    return { kind: "saved", snapshot, previousVersion: previous?.version ?? null, ownership };
  } catch (error) {
    ownership.release();
    throw error;
  }
}

const recordedReader = (record: ImageRecord | undefined): ReaderEvidence =>
  ({ version: record?.version ?? undefined, reads: record?.reads ?? PRE_CONTRACT_READS });

/** `snapshot` is null when an earlier image used the volume last, so that nothing needs to go back. */
export interface RestoredState { snapshot: string | null; version: string | null; changed: number }

interface RestorePlan {
  record: ImageRecord | undefined;
  /** Null when nothing needs to go back. */
  name: string | null;
  reader: SnapshotContent["reader"] | null;
  /** What to put back, or null when the earlier image reads everything. */
  selection: { onlyIncompatible: true; currentFormats: { config: number } } | null;
}

/** Everything that can refuse a restore. Only reads, so the command can ask before it changes a login. */
function planRestore({ home, codexHome }: StateHomes, image: Pick<ContainerImage, "id">, requested?: string): RestorePlan {
  const record = readRecord(home);
  const problem = manifestProblem(home);
  const unfinished = interruptedRestoreRefusal(["start"], home);
  // No image starts now, so none can write the manifest again, and without it the restore cannot be finished.
  if (problem && unfinished) {
    throw new Error(`state-manifest.json ${problem}, so an unfinished restore cannot go on. Restore the volume backup. Without a backup, follow these steps by hand.\n${unfinished}`);
  }
  const foreign = foreignManifest(home);
  if (foreign) throw new Error(`state-manifest.json ${foreign}`);
  // Another image ran last. It writes a damaged manifest again, so the way back to it stays open.
  const otherRanLast = requested === undefined && typeof record?.id === "string" && record.id !== image.id;
  const refusesDamage = !otherRanLast || readerRefusal(home, recordedReader(record), { allowDamagedManifest: true }) !== undefined;
  if (hasManifest(home) && refusesDamage) assertRestorableManifest(home);
  if (requested === undefined && record?.id !== image.id && (record?.id !== null || !record.snapshot)) {
    // This image never started here, or was already rolled back. A recorded copy is for a still earlier one.
    const refusal = unfinishedRestore(home)
      ?? readerRefusal(home, recordedReader(record), { allowDamagedManifest: otherRanLast });
    if (refusal) throw new Error(refusal);
    return { record, name: null, reader: null, selection: null };
  }
  const name = requested ?? record?.snapshot;
  if (!name) throw new Error("this volume has no snapshot of an earlier image");
  if (!SNAPSHOT_NAME.test(name)) throw new Error("name a snapshot as \"list\" prints it");
  // An earlier image may not know this rule, so it must not be told to start while another restore is half done.
  const refusal = unfinishedRestore(home, name);
  if (refusal) throw new Error(refusal);
  const { reader } = readSnapshot(home, name);
  const interrupted = isInterrupted(home, name);
  if (!interrupted && !readerRefusal(home, reader)) return { record, name, reader, selection: null };
  // A start that failed early may have raised the config before the manifest.
  const selection = { onlyIncompatible: true, currentFormats: { config: configFormat(home) } } as const;
  // Throws for a restore that cannot succeed. restoreState marks a refused attempt as failed, and then no image
  // may start any more, not even the one that can read the state.
  if (!interrupted) {
    assertRestorableManifest(home);
    previousVersionReadsState(snapshotDir(home, name), {}, { ...selection, roots: { "opencodex-home": home, "codex-home": codexHome } });
  }
  return { record, name, reader, selection };
}

/**
 * Put back what the image of a snapshot cannot read. By default that is the image before `image`, which runs
 * this. Throws unless the earlier image may use the volume afterwards.
 */
export function restoreSavedState(homes: StateHomes, image: Pick<ContainerImage, "id">, requested?: string): RestoredState {
  const { home, codexHome } = homes;
  const ownership = lockHome(home, "cli");
  try {
    const { record, name, reader, selection } = planRestore(homes, image, requested);
    if (name === null || reader === null) return { snapshot: null, version: record?.version ?? null, changed: 0 };
    const version = reader.version ?? null;
    let changed = 0;
    if (selection) {
      const result = restoreState({ home, roots: { "codex-home": codexHome }, snapshot: `${SNAPSHOT_RELATIVE_PREFIX}/${name}`, ...selection });
      if (!result.ok) throw new Error(`the restore of ${name} did not finish: ${result.error}. Run "bun docker/state.ts restore ${name}" again before you start any image`);
      const remaining = readerRefusal(home, reader);
      if (remaining) throw new Error(remaining);
      changed = result.changed;
    }
    // The default stays, so that a rollback which failed later can be repeated from the start. A restore by name does not
    // change it either: it can be the unfinished one that stopped such a rollback.
    writeRecord(home, {
      id: null, version, reads: reader.kind === "contract" ? reader.reads : null, snapshot: record?.snapshot ?? null, manifestMtimeMs: manifestMtime(home),
    });
    return { snapshot: name, version, changed };
  } finally { ownership.release(); }
}

/** One line for each snapshot that can be restored, oldest first. */
export function listSnapshots(home: string): string[] {
  const current = readRecord(home)?.snapshot;
  return snapshotNames(home).flatMap(name => {
    try {
      const { createdAt, reader } = readSnapshot(home, name);
      return [{ createdAt, line: `${name}  ${createdAt}  for ${imageName(reader.version)}${name === current ? "  (default)" : ""}` }];
    } catch { return []; }
  }).sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map(({ line }) => line);
}

/**
 * Finish interrupted login refreshes, or block those logins, because an earlier image may not know their records and could
 * send a used token again. Throws when a login cannot be protected. The drain takes the locks of the home itself.
 */
function drainLogins({ home, codexHome }: StateHomes): void {
  const refusal = drainForDowngrade({ home, codexHome, bun: () => process.execPath });
  if (refusal) throw new Error(refusal);
}

function main([command, name, ...rest]: string[]): void {
  if (command === "list" && name === undefined) {
    const lines = listSnapshots(stateHomes().home);
    console.log(lines.length > 0 ? lines.join("\n") : "This volume has no snapshots.");
  } else if (command === "restore" && rest.length === 0) {
    const homes = stateHomes();
    const image = readContainerImage(APP_ROOT);
    // Logins first, so that a login that cannot be protected leaves the settings alone. Before that, whatever else can
    // refuse the restore is asked, because the current image goes on then and needs its logins. An unfinished restore
    // has to end before anything else: no image starts until then, and a new login can need one.
    const unfinished = interruptedRestoreRefusal(["start"], homes.home) !== null;
    if (!unfinished) {
      planRestore(homes, image, name);
      drainLogins(homes);
    }
    const { snapshot, version, changed } = restoreSavedState(homes, image, name);
    if (unfinished) drainLogins(homes);
    console.log(snapshot === null ? "Nothing to restore: an earlier image was the last one to use the volume." : changed > 0
      ? `Restored ${snapshot} for ${imageName(version)}: ${changed} files changed. Logins and tokens stayed as they are.`
      : `Nothing to restore: ${imageName(version)} can read the current state.`);
    console.log("Start that image next.");
  } else {
    throw new Error("usage: bun docker/state.ts list | restore [update-ID]");
  }
}

if (import.meta.main) {
  try { main(process.argv.slice(2)); }
  catch (error) {
    console.error(`State command failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
