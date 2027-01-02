import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicWriteFileNoFollow, isMissingPathError } from "../config/atomic-write";
import { getConfigDir } from "../config/paths";
import { preparePrivateSqliteDatabase } from "../lib/private-sqlite-path";
import { parseJsonStore } from "../state/format-guard";
import {
  HubMissingSecretRefError,
  HubSecretLeakError,
  HubSecretsCorruptError,
  HubSecretsLockContendedError,
  HubStoreValidationError,
  type HubSecretEntry,
  type HubSecretRef,
  type HubSecretsDocument,
} from "./types";

export const HUB_SECRETS_FILENAME = "hub-secrets.json";
export const HUB_SECRETS_LOCK_FILENAME = "hub-secrets.lock.sqlite";
export const HUB_SECRETS_FORMAT_VERSION = 1;
const HUB_SECRET_REF_RE = /^hubsec_[0-9a-f]{32}$/;
const HUB_SECRETS_LOCK_BUSY_TIMEOUT_MS = 5000;
const MAX_HUB_SECRETS_LOCK_BUSY_TIMEOUT_MS = 60_000;
const activeSecretsLockHomes = new Set<string>();

export function hubSecretsPathForHome(homeDir = getConfigDir()): string {
  return join(homeDir, HUB_SECRETS_FILENAME);
}

export function hubSecretsLockPathForHome(homeDir = getConfigDir()): string {
  return join(homeDir, HUB_SECRETS_LOCK_FILENAME);
}

function isSqliteBusyError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  return code === "SQLITE_BUSY" || code === "SQLITE_LOCKED" || /database is locked/i.test(error.message);
}

function normalizeBusyTimeoutMs(value: number | undefined): number {
  const raw = value ?? HUB_SECRETS_LOCK_BUSY_TIMEOUT_MS;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    throw new HubStoreValidationError("busyTimeoutMs must be a non-negative finite number");
  }
  return Math.min(MAX_HUB_SECRETS_LOCK_BUSY_TIMEOUT_MS, Math.trunc(raw));
}

function canonicalLockKey(homeDir: string): string {
  const resolved = realpathSync.native(homeDir);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function withHubSecretsLock<T>(
  homeDir: string,
  fn: () => T,
  options: { readonly busyTimeoutMs?: number } = {},
): T {
  const busyTimeoutMs = normalizeBusyTimeoutMs(options.busyTimeoutMs);
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(homeDir, 0o700);
  const canonicalHome = realpathSync.native(homeDir);
  const lockKey = canonicalLockKey(canonicalHome);
  if (activeSecretsLockHomes.has(lockKey)) {
    throw new HubSecretsLockContendedError();
  }
  const lockPath = hubSecretsLockPathForHome(canonicalHome);
  preparePrivateSqliteDatabase(lockPath);
  const lockDb = new Database(lockPath);
  let txOpen = false;
  try {
    if (process.platform !== "win32") chmodSync(lockPath, 0o600);
    lockDb.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    try {
      lockDb.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      if (isSqliteBusyError(error)) throw new HubSecretsLockContendedError();
      throw error;
    }
    txOpen = true;
    activeSecretsLockHomes.add(lockKey);
    try {
      return fn();
    } finally {
      activeSecretsLockHomes.delete(lockKey);
    }
  } finally {
    if (txOpen) {
      // Pure-mutex transaction never writes pages; ROLLBACK releases the lock without EXCLUSIVE upgrade.
      try { lockDb.exec("ROLLBACK"); } catch { /* closing releases the lock */ }
    }
    try { lockDb.close(); } catch { /* best-effort close */ }
  }
}

export function isValidHubSecretRef(value: string): value is HubSecretRef {
  return HUB_SECRET_REF_RE.test(value);
}

export function mintHubSecretRef(): HubSecretRef {
  return `hubsec_${randomBytes(16).toString("hex")}`;
}

function assertPrivateRegularOrMissing(filePath: string): boolean {
  let stat;
  try {
    stat = lstatSync(filePath);
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
    throw new HubSecretsCorruptError("hub-secrets.json must be a private regular file");
  }
  if (process.platform !== "win32" && stat.uid !== process.getuid!()) {
    throw new HubSecretsCorruptError("hub-secrets.json is owned by another user");
  }
  return true;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseSecretsDocument(raw: string): HubSecretsDocument {
  const parsed = parseJsonStore("hub-secrets", raw);
  if (parsed === undefined) {
    throw new HubSecretsCorruptError("hub-secrets.json contains invalid JSON");
  }
  if (!isPlainObject(parsed)) {
    throw new HubSecretsCorruptError("hub-secrets.json root must be a JSON object");
  }
  const version = parsed.version;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
    throw new HubSecretsCorruptError("hub-secrets.json has an invalid version field");
  }
  if (!isPlainObject(parsed.entries)) {
    throw new HubSecretsCorruptError("hub-secrets.json entries must be a JSON object");
  }
  const entries: Record<string, HubSecretEntry> = {};
  for (const [ref, entry] of Object.entries(parsed.entries)) {
    if (!isValidHubSecretRef(ref)) {
      throw new HubSecretsCorruptError(`hub-secrets.json contains invalid secret_ref key: ${ref}`);
    }
    if (!isPlainObject(entry) || typeof entry.value !== "string" || entry.value.length === 0) {
      throw new HubSecretsCorruptError(`hub-secrets.json entry ${ref} is malformed`);
    }
    if (typeof entry.createdAtMs !== "number" || !Number.isSafeInteger(entry.createdAtMs)) {
      throw new HubSecretsCorruptError(`hub-secrets.json entry ${ref} has invalid createdAtMs`);
    }
    entries[ref] = entry.label !== undefined && typeof entry.label === "string"
      ? { value: entry.value, createdAtMs: entry.createdAtMs, label: entry.label }
      : { value: entry.value, createdAtMs: entry.createdAtMs };
  }
  return { version: HUB_SECRETS_FORMAT_VERSION, entries };
}

export function readHubSecretsFile(homeDir = getConfigDir()): HubSecretsDocument {
  const filePath = hubSecretsPathForHome(homeDir);
  if (!assertPrivateRegularOrMissing(filePath)) {
    return { version: HUB_SECRETS_FORMAT_VERSION, entries: {} };
  }
  const raw = readFileSync(filePath, "utf8");
  return parseSecretsDocument(raw);
}

function writeHubSecretsDocument(homeDir: string, doc: HubSecretsDocument): void {
  const filePath = hubSecretsPathForHome(homeDir);
  assertPrivateRegularOrMissing(filePath);
  const parent = dirname(filePath);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(parent, 0o700);
  const sortedEntries: Record<string, HubSecretEntry> = {};
  for (const key of Object.keys(doc.entries).sort()) {
    sortedEntries[key] = doc.entries[key]!;
  }
  const serialized = `${JSON.stringify({ version: HUB_SECRETS_FORMAT_VERSION, entries: sortedEntries }, null, 2)}\n`;
  atomicWriteFileNoFollow(filePath, serialized, undefined, { syncBeforeRename: true });
}

export interface PutHubSecretOptions {
  readonly label?: string;
  readonly nowUnixMs?: number;
}

export function putHubSecret(
  homeDir: string,
  value: string,
  options: PutHubSecretOptions = {},
): HubSecretRef {
  if (typeof value !== "string" || value.length === 0) {
    throw new HubStoreValidationError("secret value must be a non-empty string");
  }
  return withHubSecretsLock(homeDir, () => {
    const doc = readHubSecretsFile(homeDir);
    let ref = mintHubSecretRef();
    while (Object.hasOwn(doc.entries, ref)) {
      ref = mintHubSecretRef();
    }
    const createdAtMs = options.nowUnixMs ?? Date.now();
    const nextEntries: Record<string, HubSecretEntry> = {
      ...doc.entries,
      [ref]: options.label ? { value, createdAtMs, label: options.label } : { value, createdAtMs },
    };
    writeHubSecretsDocument(homeDir, { version: HUB_SECRETS_FORMAT_VERSION, entries: nextEntries });
    return ref;
  });
}

export function putHubSecretsUnlocked(
  homeDir: string,
  values: Readonly<Record<string, string>>,
  options: { readonly nowUnixMs?: number } = {},
): Record<string, HubSecretRef> {
  const keys = Object.keys(values).sort();
  if (keys.length === 0) return {};
  const doc = readHubSecretsFile(homeDir);
  const nextEntries: Record<string, HubSecretEntry> = { ...doc.entries };
  const minted: Record<string, HubSecretRef> = {};
  const createdAtMs = options.nowUnixMs ?? Date.now();
  for (const key of keys) {
    const value = values[key];
    if (typeof value !== "string" || value.length === 0) {
      throw new HubStoreValidationError(`secret value for ${key} must be a non-empty string`);
    }
    let ref = mintHubSecretRef();
    while (Object.hasOwn(nextEntries, ref)) {
      ref = mintHubSecretRef();
    }
    nextEntries[ref] = { value, createdAtMs, label: key };
    minted[key] = ref;
  }
  writeHubSecretsDocument(homeDir, { version: HUB_SECRETS_FORMAT_VERSION, entries: nextEntries });
  return minted;
}

export function putHubSecrets(
  homeDir: string,
  values: Readonly<Record<string, string>>,
  options: { readonly nowUnixMs?: number } = {},
): Record<string, HubSecretRef> {
  if (Object.keys(values).length === 0) return {};
  return withHubSecretsLock(homeDir, () => putHubSecretsUnlocked(homeDir, values, options));
}

export function resolveHubSecrets(
  homeDir: string,
  secretRefs: readonly string[],
): Record<HubSecretRef, string> {
  if (secretRefs.length === 0) return {};
  const doc = readHubSecretsFile(homeDir);
  const missing: string[] = [];
  const resolved: Record<HubSecretRef, string> = {};
  for (const ref of secretRefs) {
    if (!isValidHubSecretRef(ref) || !Object.hasOwn(doc.entries, ref)) {
      missing.push(ref);
      continue;
    }
    resolved[ref] = doc.entries[ref]!.value;
  }
  if (missing.length > 0) {
    throw new HubMissingSecretRefError(missing);
  }
  return resolved;
}

export function getHubSecret(homeDir: string, secretRef: string): string {
  const resolved = resolveHubSecrets(homeDir, [secretRef]);
  return resolved[secretRef as HubSecretRef]!;
}

export function deleteHubSecretsUnlocked(homeDir: string, secretRefs: readonly string[]): readonly string[] {
  if (secretRefs.length === 0) return [];
  const filePath = hubSecretsPathForHome(homeDir);
  if (!assertPrivateRegularOrMissing(filePath)) return [];
  const doc = parseSecretsDocument(readFileSync(filePath, "utf8"));
  const nextEntries: Record<string, HubSecretEntry> = { ...doc.entries };
  const removed: string[] = [];
  for (const ref of secretRefs) {
    if (Object.hasOwn(nextEntries, ref)) {
      delete nextEntries[ref];
      removed.push(ref);
    }
  }
  if (removed.length > 0) {
    writeHubSecretsDocument(homeDir, { version: HUB_SECRETS_FORMAT_VERSION, entries: nextEntries });
  }
  return removed.sort();
}

export function deleteHubSecrets(homeDir: string, secretRefs: readonly string[]): readonly string[] {
  if (secretRefs.length === 0) return [];
  return withHubSecretsLock(homeDir, () => deleteHubSecretsUnlocked(homeDir, secretRefs));
}

export interface HubSecretGcResult {
  readonly removedRefs: readonly string[];
  readonly retainedCount: number;
  readonly wroteFile: boolean;
}

export function gcOrphanHubSecretsUnlocked(
  homeDir: string,
  referencedRefs: ReadonlySet<string>,
): HubSecretGcResult {
  const filePath = hubSecretsPathForHome(homeDir);
  if (!assertPrivateRegularOrMissing(filePath)) {
    return { removedRefs: [], retainedCount: 0, wroteFile: false };
  }
  const doc = parseSecretsDocument(readFileSync(filePath, "utf8"));
  const nextEntries: Record<string, HubSecretEntry> = {};
  const removedRefs: string[] = [];
  for (const [ref, entry] of Object.entries(doc.entries)) {
    if (referencedRefs.has(ref)) {
      nextEntries[ref] = entry;
    } else {
      removedRefs.push(ref);
    }
  }
  removedRefs.sort();
  if (removedRefs.length > 0) {
    writeHubSecretsDocument(homeDir, { version: HUB_SECRETS_FORMAT_VERSION, entries: nextEntries });
  }
  return {
    removedRefs,
    retainedCount: Object.keys(nextEntries).length,
    wroteFile: removedRefs.length > 0,
  };
}

export function gcOrphanHubSecrets(
  homeDir: string,
  referencedRefs: ReadonlySet<string>,
): HubSecretGcResult {
  return withHubSecretsLock(homeDir, () => gcOrphanHubSecretsUnlocked(homeDir, referencedRefs));
}

function containsPlaintextSecret(value: unknown, secretValues: readonly string[]): boolean {
  if (typeof value === "string") {
    return secretValues.some(secret => value.includes(secret));
  }
  if (Array.isArray(value)) {
    return value.some(item => containsPlaintextSecret(item, secretValues));
  }
  if (value !== null && typeof value === "object") {
    for (const [key, prop] of Object.entries(value as Record<string, unknown>)) {
      if (secretValues.some(secret => key.includes(secret)) || containsPlaintextSecret(prop, secretValues)) {
        return true;
      }
    }
  }
  return false;
}

export function assertNoPlaintextSecretLeak(
  payloads: readonly unknown[],
  secretValues: Readonly<Record<string, string>>,
  serialize: (value: unknown) => string,
): void {
  const nonEmpty = Object.values(secretValues).filter(value => value.length > 0);
  if (nonEmpty.length === 0) return;
  for (const payload of payloads) {
    if (containsPlaintextSecret(payload, nonEmpty)) throw new HubSecretLeakError();
    const serialized = serialize(payload);
    for (const secret of nonEmpty) {
      const escaped = JSON.stringify(secret).slice(1, -1);
      if (serialized.includes(secret) || serialized.includes(escaped)) throw new HubSecretLeakError();
    }
  }
}
