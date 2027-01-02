import { chmodSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicWriteFileNoFollow, isMissingPathError } from "../config/atomic-write";
import { getConfigDir } from "../config/paths";
import type { OcxDbHandle } from "../state/db/connection";
import { parseJsonStore } from "../state/format-guard";
import { listHubTargets } from "./store";
import {
  HubStoreValidationError,
  isHubTargetState,
  type HubRecoveryDocument,
  type HubRecoveryEntry,
  type HubTargetKey,
} from "./types";

export const HUB_RECOVERY_FILENAME = "hub-recovery.json";
export const HUB_RECOVERY_REL_PATH = "integrations/hub-recovery.json";
export const HUB_RECOVERY_FORMAT_VERSION = 1;

export function hubRecoveryPathForHome(homeDir = getConfigDir()): string {
  return join(homeDir, "integrations", HUB_RECOVERY_FILENAME);
}

function assertPrivateDirectoryOrMissing(dirPath: string): boolean {
  let stat;
  try {
    stat = lstatSync(dirPath);
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new HubStoreValidationError("integrations directory must not be a symbolic link");
  }
  if (process.platform !== "win32" && stat.uid !== process.getuid!()) {
    throw new HubStoreValidationError("integrations directory is owned by another user");
  }
  return true;
}

function assertPrivateRegularOrMissing(filePath: string): boolean {
  assertPrivateDirectoryOrMissing(dirname(filePath));
  let stat;
  try {
    stat = lstatSync(filePath);
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
    throw new HubStoreValidationError("hub-recovery.json must be a private regular file");
  }
  if (process.platform !== "win32" && stat.uid !== process.getuid!()) {
    throw new HubStoreValidationError("hub-recovery.json is owned by another user");
  }
  return true;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeEntry(raw: unknown): HubRecoveryEntry {
  if (!isPlainObject(raw)) {
    throw new HubStoreValidationError("hub-recovery.json entry must be an object");
  }
  const { itemId, clientId, profileId, targetPath, targetKey, writtenSha256, fenceMarker, state, recordedAtMs } = raw;
  if (
    typeof itemId !== "string" || itemId.length === 0
    || typeof clientId !== "string" || clientId.length === 0
    || typeof profileId !== "string" || profileId.length === 0
    || typeof targetPath !== "string" || targetPath.length === 0
    || typeof targetKey !== "string" || targetKey.length === 0
    || typeof writtenSha256 !== "string" || writtenSha256.length === 0
    || (fenceMarker !== null && typeof fenceMarker !== "string")
    || typeof state !== "string" || !isHubTargetState(state)
    || typeof recordedAtMs !== "number" || !Number.isSafeInteger(recordedAtMs)
  ) {
    throw new HubStoreValidationError("hub-recovery.json contains a malformed recovery entry");
  }
  return {
    itemId,
    clientId,
    profileId,
    targetPath,
    targetKey,
    writtenSha256,
    fenceMarker,
    state,
    recordedAtMs,
  };
}

function sortEntries(entries: readonly HubRecoveryEntry[]): HubRecoveryEntry[] {
  return [...entries].sort((a, b) =>
    a.itemId.localeCompare(b.itemId)
    || a.clientId.localeCompare(b.clientId)
    || a.profileId.localeCompare(b.profileId)
    || a.targetPath.localeCompare(b.targetPath)
    || a.targetKey.localeCompare(b.targetKey),
  );
}

export function readHubRecoveryFile(homeDir = getConfigDir()): HubRecoveryDocument {
  const filePath = hubRecoveryPathForHome(homeDir);
  if (!assertPrivateRegularOrMissing(filePath)) {
    return { version: HUB_RECOVERY_FORMAT_VERSION, updatedAtMs: 0, entries: [] };
  }
  const parsed = parseJsonStore("hub-recovery", readFileSync(filePath, "utf8"));
  if (parsed === undefined) {
    throw new HubStoreValidationError("hub-recovery.json contains invalid JSON");
  }
  if (!isPlainObject(parsed)) {
    throw new HubStoreValidationError("hub-recovery.json root must be an object");
  }
  const version = parsed.version;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
    throw new HubStoreValidationError("hub-recovery.json has an invalid version");
  }
  if (!Array.isArray(parsed.entries)) {
    throw new HubStoreValidationError("hub-recovery.json entries must be an array");
  }
  const updatedAtMs = typeof parsed.updatedAtMs === "number" && Number.isSafeInteger(parsed.updatedAtMs)
    ? parsed.updatedAtMs
    : 0;
  return {
    version: HUB_RECOVERY_FORMAT_VERSION,
    updatedAtMs,
    entries: sortEntries(parsed.entries.map(normalizeEntry)),
  };
}

export function writeHubRecoveryFile(
  homeDir: string,
  entries: readonly HubRecoveryEntry[],
  nowUnixMs = Date.now(),
): HubRecoveryDocument {
  const filePath = hubRecoveryPathForHome(homeDir);
  if (assertPrivateRegularOrMissing(filePath)) {
    parseJsonStore("hub-recovery", readFileSync(filePath, "utf8"));
  }
  const parent = dirname(filePath);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  assertPrivateDirectoryOrMissing(parent);
  if (process.platform !== "win32") chmodSync(parent, 0o700);

  const normalized = sortEntries(entries.map(entry => normalizeEntry(entry)));
  const doc: HubRecoveryDocument = {
    version: HUB_RECOVERY_FORMAT_VERSION,
    updatedAtMs: nowUnixMs,
    entries: normalized,
  };
  const serialized = `${JSON.stringify(doc, null, 2)}\n`;
  atomicWriteFileNoFollow(filePath, serialized, undefined, { syncBeforeRename: true });
  return doc;
}

export function upsertHubRecoveryEntry(
  homeDir: string,
  entry: HubRecoveryEntry,
  nowUnixMs = Date.now(),
): HubRecoveryDocument {
  const current = readHubRecoveryFile(homeDir);
  const filtered = current.entries.filter(
    item => !(item.itemId === entry.itemId && item.clientId === entry.clientId && item.profileId === entry.profileId),
  );
  return writeHubRecoveryFile(homeDir, [...filtered, entry], nowUnixMs);
}

export function removeHubRecoveryEntry(
  homeDir: string,
  key: HubTargetKey,
  nowUnixMs = Date.now(),
): HubRecoveryDocument {
  const profileId = key.profileId ?? "default";
  const current = readHubRecoveryFile(homeDir);
  const filtered = current.entries.filter(
    item => !(item.itemId === key.itemId && item.clientId === key.clientId && item.profileId === profileId),
  );
  return writeHubRecoveryFile(homeDir, filtered, nowUnixMs);
}

export function syncHubRecoveryFileFromDb(
  handle: OcxDbHandle,
  homeDir: string,
  nowUnixMs = Date.now(),
): HubRecoveryDocument {
  const targets = listHubTargets(handle);
  const entries: HubRecoveryEntry[] = [];
  for (const target of targets) {
    if (target.writtenSha256 === null) continue;
    entries.push({
      itemId: target.itemId,
      clientId: target.clientId,
      profileId: target.profileId,
      targetPath: target.targetPath,
      targetKey: target.targetKey,
      writtenSha256: target.writtenSha256,
      fenceMarker: target.fenceMarker,
      state: target.state,
      recordedAtMs: target.appliedAtMs ?? target.updatedAtMs,
    });
  }
  return writeHubRecoveryFile(homeDir, entries, nowUnixMs);
}

export function canSafelyRemoveFromRecoveryEntry(
  entry: Pick<HubRecoveryEntry, "writtenSha256">,
  observedSha256: string | null,
): boolean {
  return observedSha256 !== null && entry.writtenSha256 === observedSha256;
}
