/**
 * The write-ahead record of one token exchange (OCP1, credential-wal/<grant>.json).
 *
 * It is on disk before a refresh token is sent and again as soon as the answer holds a new one. After
 * a crash it is the only evidence of what happened to the token, so it is never replaced by another
 * attempt, and a file that cannot be understood blocks its grant instead of being treated as absent.
 */
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile, getConfigDir, hardenExistingSecret } from "../../config";
import { recordOwnedConfigPath } from "../../lib/config-ownership";
import { flushPathToDisk, renameDurably } from "../../lib/durable-sync";
import { isCredentialGrant } from "./grant";
import { preparePrivateDirectory } from "./private-directory";

export type CredentialRecordState = "dispatched" | "rotated" | "unknown";
export type CredentialStoreName = "auth" | "codex" | "native";

export interface CredentialRecordTarget {
  store: CredentialStoreName;
  provider: string;
  account: string;
  loginId?: string;
  /** credentialGeneration() for auth.json, the record generation for codex-accounts.json. */
  baseGen: string | number;
  /** The token that the account holds itself, if the one that was sent came from its vendor CLI. */
  heldGrant?: string;
  /** Hash of the upstream account. A later login of the same one can take the result, also after a logout. */
  identity?: string;
  /** The account already asked for a new login when the token was sent. */
  marked?: true;
}

export interface CredentialRecordNext {
  refresh: string;
  access: string;
  expires: number;
  /** Another request is needed before the credential can be used. */
  partial: boolean;
  /** The account that the token belongs to was not checked yet. No row gets it; the next refresh checks it and goes on. */
  unverified?: true;
  /** The provider ended the session with this answer. The account gets the token and asks for a login (auth.json only). */
  needsLogin?: true;
  /** Values the provider stores next to the tokens. */
  extra?: Record<string, unknown>;
}

export interface CredentialRecord {
  v: 1;
  state: CredentialRecordState;
  attempt: string;
  engine: string;
  epoch: number;
  issuer: string;
  baseGrant: string;
  startedAt: number;
  /** Empty only for a login that renews an expired vendor CLI token before it has an account row. */
  targets: CredentialRecordTarget[];
  /** Where the token of a record without targets came from. An imported file cannot be read again. */
  origin?: "cli" | "import";
  next: CredentialRecordNext | null;
}

export type CredentialRecordBlockReason = "unreadable" | "newer-version";
export type CredentialRecordRead =
  | { kind: "absent" }
  | { kind: "record"; record: CredentialRecord }
  | { kind: "blocked"; grant: string; reason: CredentialRecordBlockReason };

export class CredentialRecordExistsError extends Error {
  constructor() {
    super("a credential record for this token already exists");
    this.name = "CredentialRecordExistsError";
  }
}

const DIRECTORY = "credential-wal";

export function credentialRecordDirectory(home = getConfigDir()): string {
  return join(home, DIRECTORY);
}

export function credentialRecordPath(grant: string, home = getConfigDir()): string {
  if (!isCredentialGrant(grant)) throw new TypeError("invalid credential grant");
  return join(credentialRecordDirectory(home), grant + ".json");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const filled = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function isTarget(value: unknown): value is CredentialRecordTarget {
  return isObject(value)
    && (value.store === "auth" || value.store === "codex" || value.store === "native")
    && filled(value.provider) && filled(value.account)
    && (value.loginId === undefined || filled(value.loginId))
    && (value.heldGrant === undefined || (typeof value.heldGrant === "string" && isCredentialGrant(value.heldGrant)))
    && (value.identity === undefined || filled(value.identity))
    && (filled(value.baseGen) || Number.isSafeInteger(value.baseGen));
}

function isNext(value: unknown): value is CredentialRecordNext {
  return isObject(value) && filled(value.refresh) && typeof value.access === "string" && finite(value.expires)
    && typeof value.partial === "boolean" && (value.extra === undefined || isObject(value.extra))
    && [value.unverified, value.needsLogin].every(flag => flag === undefined || flag === true);
}

function isRecord(value: Record<string, unknown>, grant: string): boolean {
  return (value.state === "dispatched" || value.state === "rotated" || value.state === "unknown")
    && filled(value.attempt) && filled(value.engine) && Number.isSafeInteger(value.epoch) && filled(value.issuer)
    && value.baseGrant === grant && finite(value.startedAt)
    && Array.isArray(value.targets) && value.targets.every(isTarget)
    && (value.state === "rotated" ? isNext(value.next) : value.next === null || value.next === undefined || isNext(value.next));
}

function parse(grant: string, bytes: string): CredentialRecordRead {
  let value: unknown;
  try { value = JSON.parse(bytes); } catch { return { kind: "blocked", grant, reason: "unreadable" }; }
  if (!isObject(value)) return { kind: "blocked", grant, reason: "unreadable" };
  if (typeof value.v === "number" && value.v > 1) return { kind: "blocked", grant, reason: "newer-version" };
  if (value.v !== 1 || !isRecord(value, grant)) return { kind: "blocked", grant, reason: "unreadable" };
  return { kind: "record", record: { ...value, next: value.next ?? null } as unknown as CredentialRecord };
}

export function readCredentialRecord(grant: string, home = getConfigDir()): CredentialRecordRead {
  const path = credentialRecordPath(grant, home);
  let bytes: string;
  try {
    hardenExistingSecret(path);
    bytes = readFileSync(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "blocked", grant, reason: "unreadable" };
  }
  return parse(grant, bytes);
}

/** Every record of the home, unreadable ones included. */
export function listCredentialRecords(home = getConfigDir()): Exclude<CredentialRecordRead, { kind: "absent" }>[] {
  let names: string[];
  try { names = readdirSync(credentialRecordDirectory(home)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  const found: Exclude<CredentialRecordRead, { kind: "absent" }>[] = [];
  for (const name of names.sort()) {
    const grant = name.endsWith(".json") ? name.slice(0, -".json".length) : "";
    if (!isCredentialGrant(grant)) continue;
    const read = readCredentialRecord(grant, home);
    if (read.kind !== "absent") found.push(read);
  }
  return found;
}

function writeDurably(record: CredentialRecord, home: string): void {
  preparePrivateDirectory(home, DIRECTORY);
  // Written by drain.mjs, which cannot register it for uninstall itself.
  recordOwnedConfigPath(home, join(home, "credential-drain-journal.json"));
  const path = credentialRecordPath(record.baseGrant, home);
  if (parse(record.baseGrant, JSON.stringify(record)).kind !== "record") throw new TypeError("invalid credential record");
  atomicWriteFile(path, JSON.stringify(record) + "\n", undefined,
    // The shared writer treats the sync of the new name as best effort. Here a token depends on it.
    { syncBeforeRename: true, rename: (from, to) => renameDurably(from, to, { replace: true }) });
  flushPathToDisk(path);
}

/**
 * Record an exchange before its token is sent. The caller holds the lease of the grant. When this
 * throws, nothing may be sent, and the record that could not be made durable is gone again.
 */
export function createCredentialRecord(record: CredentialRecord, home = getConfigDir()): void {
  if (readCredentialRecord(record.baseGrant, home).kind !== "absent") throw new CredentialRecordExistsError();
  try { writeDurably(record, home); }
  catch (error) {
    rmSync(credentialRecordPath(record.baseGrant, home), { force: true });
    throw error;
  }
}

/** Move a record of the same attempt to its next state. The previous state stays when this throws. */
export function replaceCredentialRecord(record: CredentialRecord, home = getConfigDir()): void {
  const current = readCredentialRecord(record.baseGrant, home);
  if (current.kind !== "record" || current.record.attempt !== record.attempt) throw new CredentialRecordExistsError();
  writeDurably(record, home);
}

/** A record that survives a failed delete is harmless: recovery finds its result already stored. */
export function deleteCredentialRecord(grant: string, home = getConfigDir()): void {
  rmSync(credentialRecordPath(grant, home), { force: true });
}
