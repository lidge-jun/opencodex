/**
 * Which profile issued a tool call, so the turn that returns its result runs on the same account.
 *
 * A tool can outlast both the proxy process and a short memory, so with several profiles the record
 * is also written to disk. It holds hashes of the call id and of the profile authority, never
 * tool names, arguments or credentials. A call id with no record came from another provider or has
 * expired, and callers treat it as unowned.
 */
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getConfigDir } from "../../config/paths";
import type { ClaudeProfileInstance } from "./profile-identity";

export const TOOL_CALL_OWNER_TTL_MS = 24 * 60 * 60_000;
const MAX_TOOL_CALL_OWNERS = 1_024;
const MAX_OWNER_FILE_BYTES = 1024 * 1024;

export interface ClaudeToolCallOwner {
  profileName: string;
  /** Hash of the issuing profile's authority. Compare with {@link isClaudeToolCallOwner}. */
  instance: string;
}

interface OwnerRecord extends ClaudeToolCallOwner {
  expiresAt: number;
}

interface OwnerStore {
  records: Map<string, OwnerRecord>;
  dirty: boolean;
}

const stores = new Map<string, OwnerStore>();

const shortHash = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 32);

export function claudeToolCallOwnerPath(configDir = getConfigDir()): string {
  return join(configDir, "claude-cli-tool-call-owners.json");
}

function readRecord(value: unknown): OwnerRecord | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { profileName, instance, expiresAt } = value as Record<string, unknown>;
  return typeof profileName === "string" && typeof instance === "string"
    && typeof expiresAt === "number" && Number.isFinite(expiresAt)
    ? { profileName, instance, expiresAt }
    : undefined;
}

function loadRecords(path: string): Map<string, OwnerRecord> {
  const records = new Map<string, OwnerRecord>();
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > MAX_OWNER_FILE_BYTES) return records;
    const saved = JSON.parse(readFileSync(path, "utf8")) as { calls?: unknown } | null;
    if (!saved?.calls || typeof saved.calls !== "object") return records;
    for (const [key, value] of Object.entries(saved.calls)) {
      const record = readRecord(value);
      if (record) records.set(key, record);
    }
  } catch { /* An unreadable file means those calls are unowned. */ }
  return records;
}

function storeFor(path: string): OwnerStore {
  let store = stores.get(path);
  if (!store) {
    store = { records: loadRecords(path), dirty: false };
    stores.set(path, store);
  }
  return store;
}

/** Record in memory which profile issued a tool call. {@link persistClaudeToolCallOwners} writes it out. */
export function rememberClaudeToolCallOwner(
  toolCallId: string,
  profile: ClaudeProfileInstance,
  options: { path?: string; now?: number } = {},
): void {
  const id = toolCallId.trim();
  if (!id) return;
  const now = options.now ?? Date.now();
  const store = storeFor(options.path ?? claudeToolCallOwnerPath());
  for (const [key, record] of store.records) {
    if (record.expiresAt <= now) store.records.delete(key);
  }
  const key = shortHash(id);
  store.records.delete(key);
  while (store.records.size >= MAX_TOOL_CALL_OWNERS) {
    store.records.delete(store.records.keys().next().value!);
  }
  store.records.set(key, {
    profileName: profile.name,
    instance: shortHash(profile.authority),
    expiresAt: now + TOOL_CALL_OWNER_TTL_MS,
  });
  store.dirty = true;
}

/** Write newly recorded owners to disk. A failed write leaves them in memory for this process. */
export function persistClaudeToolCallOwners(path = claudeToolCallOwnerPath()): void {
  const store = stores.get(path);
  if (!store?.dirty) return;
  store.dirty = false;
  const temporary = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const calls = Object.fromEntries(store.records);
    writeFileSync(temporary, JSON.stringify({ version: 1, calls }) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } catch {
    rmSync(temporary, { force: true });
  }
}

/** The profile that issued any of these tool calls, or undefined when none is on record. */
export function lookupClaudeToolCallOwner(
  toolCallIds: readonly string[],
  options: { path?: string; now?: number } = {},
): ClaudeToolCallOwner | undefined {
  if (toolCallIds.length === 0) return undefined;
  const now = options.now ?? Date.now();
  const { records } = storeFor(options.path ?? claudeToolCallOwnerPath());
  for (const id of toolCallIds) {
    const record = records.get(shortHash(id.trim()));
    if (record && record.expiresAt > now) return { profileName: record.profileName, instance: record.instance };
  }
  return undefined;
}

/**
 * Whether this profile is the one that issued the call. A named profile created again under the same
 * name is a different one. The default sign-in keeps its name when its directory setting changes.
 */
export function isClaudeToolCallOwner(owner: ClaudeToolCallOwner, profile: ClaudeProfileInstance): boolean {
  return owner.profileName === profile.name
    && (profile.isDefault || owner.instance === shortHash(profile.authority));
}

/** Drop the in-memory records, as a process restart does (tests only). */
export function resetClaudeToolCallOwnersForTests(): void {
  stores.clear();
}
