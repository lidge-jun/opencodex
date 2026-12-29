import { readCredentialDocument, type CredentialStoreAccess } from "../local-credentials/store-document";
import { nextDeletedGeneration, normalizePoolStore, poolPublication } from "./account-store-fields";
import { publishCredentialSync } from "../local-credentials/generation";
import { mustNotSend } from "../oauth/credential-protocol/blocked";
import { credentialGrant } from "../oauth/credential-protocol/grant";
import { blockTokenLock } from "../oauth/credential-protocol/legacy-locks";
import { CHATGPT_CREDENTIAL_ISSUER } from "../oauth/credential-protocol/provider-class";
import { credentialWaits } from "../oauth/credential-protocol/timing";
import { extractAccountIdClaims } from "../oauth/chatgpt";
export { classifyChatgptRefreshFailure } from "./chatgpt-refresh-failure";
import { readOrcaAuthSource } from "./orca-auth-source";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  ConfigMutationLockError,
  getConfigDir,
  atomicWriteFile,
  hardenConfigDir,
  hardenExistingSecret,
  loadConfig,
  withConfigMutationLockSync,
} from "../config";
import {
  assertWriterEpoch, HomeLeaseError, homeLeaseSnapshot, isWriterSuperseded, WriterFenceBusyError, WriterFenceUnavailableError,
} from "../runtime/home-lease";
import { notifyCodexStoreLoaded } from "../lib/decision-quota-sink";
import { assertNotRealHomeUnderTest } from "../lib/test-home-guard";
import type { CodexAccount, CodexAccountCredentialRecord, CodexAccountCredentials } from "../types";
import { advanceCodexCredentialMutationEpoch } from "./credential-mutation-epoch";
import { isValidCodexAccountId } from "./account-id";
import { codexAccountLogLabel, fallbackCodexAccountLogLabel } from "./account-label";
import type { PoolQuotaWriter } from "./quota-types";
import {
  accountEvidence, applyUnsavedChanges, bearerFingerprintFor, carriedRefusals, CodexRejectionRefutedError, connectAccountStore, currentBearerRound, deferEarlyRefresh, earlyRefreshDeferred, evidenceOf, evidenceStands, exhaustedBearer, failValidation, failedGrant, failedGrantForgotten, gatherGrantEvidence, heldWithoutAccessToken, keepAliasRotation, keepMismatchedGrant, liftGrantFence, liveBearerUntil,
  recordGrantFingerprint, recoverSameBearer, refreshGrantFingerprintForToken, rememberFailedGrant, rememberServedBearer, stampFailedGrant,
  systemErrorCode, SAME_BEARER_CODE, terminalVerdict, unsavedChangesStored, usedUpBearerRecovered, verdictStandsFor, withEvidence, type AccountEvidence, type RefreshGrantFailure, type ValidationFailure, type RefreshGrantFailureCode, type RejectedBearer, type SameBearerRecovery,
} from "./refresh-grant-state";
import { commitWhenUnlocked, settleBeforeShutdown } from "./rotated-credential-commit";
import { CODEX_DATA_PLANE_REFRESH_LEAD_MS } from "./token-expiry";
export { refreshGrantFingerprintForToken };

import {
  CodexPoolRefreshCooldownError,
  clearCodexPoolRefreshFailure,
  codexPoolRefreshFence,
  isCodexPoolRefreshCooling,
  noteCodexPoolRefreshFailure,
} from "./pool-refresh-backoff";

type LegacyCodexAccountStore = Record<string, CodexAccountCredentials>;
type CodexAccountStore = Record<string, CodexAccountCredentialRecord>;

function codexAccountsPath(): string {
  return join(getConfigDir(), "codex-accounts.json");
}

export function loadCodexAccountStore(): LegacyCodexAccountStore {
  const records = loadCodexAccountRecordStore();
  const credentials: LegacyCodexAccountStore = {};
  for (const [id, record] of Object.entries(records)) {
    if (record.deletedAt == null && record.credential) credentials[id] = record.credential;
  }
  return credentials;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function inspectLocalCodexCredentialSlots(raw: Record<string, unknown> | null): { count: number; sourcePaths: string[] } {
  if (raw === null) return { count: 0, sourcePaths: [] };
  let count = 0;
  const sourcePaths: string[] = [];
  for (const value of Object.values(raw)) {
    let credential: CodexAccountCredentials | undefined;
    if (isCredentialRecord(value)) {
      credential = value.credential;
      if (!credential && value.deletedAt === undefined) throw new Error("Unrecognized Codex credential record");
    } else if (isCredential(value)) credential = value;
    else throw new Error("Invalid Codex credential record");
    if (credential) {
      count += 1;
      if (credential.sourceAuthPath) sourcePaths.push(credential.sourceAuthPath);
    }
  }
  return { count, sourcePaths };
}

function isCredential(value: unknown): value is CodexAccountCredentials {
  const hasNoSource = isObject(value)
    && value.sourceAuthPath === undefined
    && value.sourceSubject === undefined;
  const hasCompleteSource = isObject(value)
    && typeof value.sourceAuthPath === "string"
    && value.sourceAuthPath.length > 0
    && typeof value.sourceSubject === "string"
    && value.sourceSubject.length > 0;
  return isObject(value)
    && typeof value.accessToken === "string"
    && typeof value.refreshToken === "string"
    && typeof value.expiresAt === "number"
    && typeof value.chatgptAccountId === "string"
    && value.chatgptAccountId.trim().length > 0
    && (hasNoSource || hasCompleteSource);
}

function isCredentialRecord(value: unknown): value is CodexAccountCredentialRecord {
  return isObject(value)
    && typeof value.generation === "number"
    && (value.credential === undefined || isCredential(value.credential))
    && (value.refreshGrantFingerprint === undefined || typeof value.refreshGrantFingerprint === "string")
    && (value.deletedAt === undefined || typeof value.deletedAt === "number")
    && (value.replacedAt === undefined || typeof value.replacedAt === "number")
    && (value.lastCodexValidatedAt === undefined || typeof value.lastCodexValidatedAt === "number")
    && (value.lastCodexValidationStatus === undefined || value.lastCodexValidationStatus === "ok" || value.lastCodexValidationStatus === "failed")
    && (value.lastCodexValidationError === undefined || typeof value.lastCodexValidationError === "string")
    && (value.codexValidationPending === undefined || typeof value.codexValidationPending === "boolean")
    && (value.lastCodexValidationTerminal === undefined || typeof value.lastCodexValidationTerminal === "boolean");
}

/** The lock of releases before OCP1 for the refresh of one token. */
export function codexTokenLockPath(refreshToken: string): string {
  const digest = createHash("sha256").update(refreshGrantFingerprintForToken(refreshToken)).digest("hex").slice(0, 32);
  return join(getConfigDir(), "codex-refresh-" + digest + ".lock");
}

/** Called before a login is stored: older versions must not send its token if it is used or on its way right now. */
function blockUsedToken({ refreshToken, sourceAuthPath }: CodexAccountCredentials, current: CodexAccountCredentialRecord | undefined): void {
  if (!refreshToken || sourceAuthPath || current?.credential?.refreshToken === refreshToken) return;
  const grant = credentialGrant(CHATGPT_CREDENTIAL_ISSUER, refreshToken);
  if (mustNotSend(grant)) blockTokenLock(codexTokenLockPath(refreshToken), grant);
}

function normalizeRecord(value: unknown): CodexAccountCredentialRecord | undefined {
  if (!value) return undefined;
  if (isCredentialRecord(value)) {
    if (!value.credential && value.deletedAt === undefined) return undefined;
    const refreshGrantFingerprint = recordGrantFingerprint(value);
    return refreshGrantFingerprint ? { ...value, refreshGrantFingerprint } : value;
  }
  if (isCredential(value)) {
    return {
      credential: value,
      generation: 0,
      refreshGrantFingerprint: refreshGrantFingerprintForToken(value.refreshToken),
    };
  }
  return undefined;
}

/**
 * Observe-only read for the JEV quota activation owner: the same normalization as the loader,
 * without hardening, invalid-file backup or slot notification. Absent or invalid stores read as empty.
 */
export function peekCodexAccountRecordStore(): Record<string, CodexAccountCredentialRecord> {
  try { return normalizePoolStore(readCredentialDocument("codex-accounts", codexAccountsPath(), "read"), normalizeRecord, false); }
  catch { return {}; }
}

/** Read the Codex account record store with hardened permissions and publish it when Auto speed or JEV quota signals are active. */
function loadCodexAccountRecordStore(access: CredentialStoreAccess = "read"): CodexAccountStore {
  const result = loadCodexAccountRecordStoreResult(access);
  return result.status === "ok" ? result.records : {};
}

type CodexAccountRecordStoreResult = { status: "ok"; records: CodexAccountStore } | { status: "failed" };

/** Retain read/parse failure separately for consumers that must preserve existing evidence. */
function loadCodexAccountRecordStoreResult(access: CredentialStoreAccess = "read"): CodexAccountRecordStoreResult {
  const path = codexAccountsPath();
  hardenConfigDir();
  hardenExistingSecret(path);
  let normalized: CodexAccountStore;
  try {
    normalized = normalizePoolStore(readCredentialDocument("codex-accounts", path, access), normalizeRecord, access !== "read");
  } catch (error) {
    if (access !== "read") throw error;
    notifyCodexStoreLoaded({});
    return { status: "failed" };
  }
  // A missing or wholly opaque file cannot refute pending evidence. Do not
  // attach it to a fresh login's write for acknowledgement.
  if (Object.keys(normalized).length) applyUnsavedChanges(normalized);
  notifyCodexStoreLoaded(normalized);
  return { status: "ok", records: normalized };
}

/** Atomically write the Codex account store, then hand it to the opt-in decision-quota slot so active advisory evidence tracks the persisted credentials. */
function persist(store: CodexAccountStore, fenceWaitMs?: number): void {
  const dir = getConfigDir();
  assertNotRealHomeUnderTest(dir);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  let writeStarted = false;
  try {
    publishCredentialSync(() => {
      writeStarted = true;
      const { disk, validateBeforeRename } = poolPublication(store);
      atomicWriteFile(codexAccountsPath(), JSON.stringify(disk, null, 2) + "\n", undefined, {
        validateBeforeRename,
        beforeRename: () => { assertWriterEpoch(dir); },
      });
    }, { fenceWaitMs });
  } catch (error) {
    // Busy before the write began means the publication fence was taken: contention, with nothing written.
    if (!writeStarted && errCode(error)?.startsWith("SQLITE_BUSY")) throw new CodexCredentialRefreshLockTimeoutError();
    throw error;
  }
  unsavedChangesStored(store);
  notifyCodexStoreLoaded(store);
}

function persistCredentialMutation(store: CodexAccountStore, fenceWaitMs?: number): void {
  persist(store, fenceWaitMs);
  advanceCodexCredentialMutationEpoch("pool");
}

/**
 * The durable `p<hex6>` label the dashboard and usage log show for this pool account, so a refresh
 * failure line can be matched to the account row (#7592). The id hash is only the label of a
 * legacy row that never received one. A config read failure must not replace the refresh error
 * being reported, so it degrades to that same hash.
 */
function poolAccountLogLabel(id: string): string {
  let account: CodexAccount | undefined;
  try { account = loadConfig().codexAccounts?.find(row => row.id === id); } catch { account = undefined; }
  return account ? codexAccountLogLabel(account) : fallbackCodexAccountLogLabel(id);
}

/**
 * Validation metadata that survives a credential write.
 *
 * `lastCodexValidationTerminal` is deliberately NOT in this list. Every credential write —
 * re-login, the CAS refresh commit, same-grant alias propagation — rebuilds the record from this
 * pick list, so leaving the marker out is what makes a successful refresh or a re-authentication
 * erase a terminal verdict. Both events disprove "the grant was revoked", and a verdict that
 * could only ever be set would brand an account dead forever on one spurious `invalid_grant`.
 */
function preservedValidationMetadata(record: CodexAccountCredentialRecord | undefined): Pick<
  CodexAccountCredentialRecord,
  "lastCodexValidatedAt" | "lastCodexValidationStatus" | "lastCodexValidationError" | "codexValidationPending" | "codexValidation"
> {
  return {
    ...(record?.codexValidation !== undefined ? { codexValidation: record.codexValidation } : {}),
    ...(record?.codexValidationPending === true ? { codexValidationPending: true } : {}),
    ...(record?.lastCodexValidatedAt !== undefined ? { lastCodexValidatedAt: record.lastCodexValidatedAt } : {}),
    ...(record?.lastCodexValidationStatus !== undefined ? { lastCodexValidationStatus: record.lastCodexValidationStatus } : {}),
    ...(record?.lastCodexValidationError !== undefined ? { lastCodexValidationError: record.lastCodexValidationError } : {}),
  };
}

/** The generation whose write introduced the stored access token. */
export function codexAccessTokenGeneration(record: CodexAccountCredentialRecord): number {
  return typeof record.accessTokenGeneration === "number" ? record.accessTokenGeneration : record.generation;
}

/**
 * A new generation normally means a new access token, and plan reconciliation reads it that way.
 * Upstream can rotate only the refresh grant; the record then remembers where its token came from.
 */
function unchangedAccessTokenGeneration(
  prior: CodexAccountCredentialRecord,
  next: CodexAccountCredentials,
): Pick<CodexAccountCredentialRecord, "accessTokenGeneration"> {
  return prior.credential?.accessToken === next.accessToken
    ? { accessTokenGeneration: codexAccessTokenGeneration(prior) }
    : {};
}

export function getCodexAccountCredential(id: string): CodexAccountCredentials | null {
  const record = readCodexAccountRecord(id);
  if (!record || record.deletedAt != null) return null;
  return record.credential ?? null;
}

export function saveCodexAccountCredential(
  id: string,
  cred: CodexAccountCredentials,
  options: { validationPending?: boolean; explicitLogin?: boolean } = {},
): number {
  return withCredentialMutationLockSync(() => {
    const store = loadCodexAccountRecordStore(options.explicitLogin ? "login" : "write");
    blockUsedToken(cred, store[id]);
    const refreshGrantFingerprint = store[id]?.credential?.refreshToken === cred.refreshToken
      ? store[id].refreshGrantFingerprint ?? refreshGrantFingerprintForToken(cred.refreshToken)
      : refreshGrantFingerprintForToken(cred.refreshToken);
    liftGrantFence(store, refreshGrantFingerprint);
    const current = store[id];
    store[id] = {
      credential: cred,
      generation: (current?.generation ?? 0) + 1,
      refreshGrantFingerprint,
      replacedAt: current ? Date.now() : undefined,
      quotaHistoryIdentity: crypto.randomUUID(),
      ...preservedValidationMetadata(current),
      ...carriedRefusals(store, current ?? { generation: 0 }, cred),
      ...(options.validationPending ? {
        codexValidationPending: true,
        lastCodexValidatedAt: undefined,
        lastCodexValidationStatus: undefined,
        lastCodexValidationError: undefined,
      } : {}),
    };
    persistCredentialMutation(store);
    failedGrantForgotten(refreshGrantFingerprint);
    return store[id].generation;
  });
}

export { markCodexAccountValidated } from "./refresh-grant-state";

/** Returns whether the verdict was actually persisted (false when the fence declined it). */
export function markCodexAccountValidationFailed(id: string, reason: string, options: ValidationFailure = {}): boolean {
  return withCredentialMutationLockSync(() => {
    const store = loadCodexAccountRecordStore("write");
    if (!failValidation(store, id, reason, options)) return false;
    persist(store);
    return true;
  });
}

/**
 * The file as it is now, for credential recovery. Changes of this process that are not saved yet are left out. A file
 * that cannot be read is an error, a missing one is empty. unread: accounts that this version cannot read, for example
 * those of a newer one, with their refresh token if that can be told.
 */
export function readCodexAccountFile(): { records: Record<string, CodexAccountCredentialRecord>; unread: ReadonlyMap<string, string | undefined> } {
  const records: Record<string, CodexAccountCredentialRecord> = Object.create(null);
  const unread = new Map<string, string | undefined>();
  for (const [id, value] of Object.entries(readCredentialDocument("codex-accounts", codexAccountsPath(), "write").raw)) {
    const record = normalizeRecord(value);
    if (record) { records[id] = record; continue; }
    // A deleted account, or one that another program refreshes. Damaged marks for either prove nothing.
    if (!isObject(value) || typeof value.deletedAt === "number") continue;
    const credential = isObject(value.credential) ? value.credential : value;
    const filled = (field: unknown): field is string => typeof field === "string" && field !== "";
    if (filled(credential.sourceAuthPath) && filled(credential.sourceSubject)) continue;
    unread.set(id, filled(credential.refreshToken) ? credential.refreshToken : undefined);
  }
  return { records, unread };
}

export interface ExchangedCodexCredentialUpdate {
  id: string;
  expectedGeneration: number;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  /** The access token was for another workspace. The account keeps the refresh token and asks for a login. */
  needsLogin?: boolean;
}

/**
 * Store the result of one token exchange in every account that held the token, in one write. Each
 * account keeps its own identity and moves to its own next generation. Changed and deleted accounts
 * are skipped. The config lock answers "busy" at once, and the caller repeats the call. Returns the
 * accounts that were written.
 */
export function commitExchangedCodexCredentials(updates: readonly ExchangedCodexCredentialUpdate[]): ExchangedCodexCredentialUpdate[] {
  return withCredentialMutationLockSync(() => {
    const store = loadCodexAccountRecordStore("write");
    const onDisk = normalizePoolStore(readCredentialDocument("codex-accounts", codexAccountsPath(), "read"), normalizeRecord, false);
    const written: ExchangedCodexCredentialUpdate[] = [];
    for (const issued of updates) {
      const { id, expectedGeneration } = issued;
      const current = store[id];
      if (!current?.credential || current.deletedAt != null || current.credential.sourceAuthPath) continue;
      // The native login or the ChatGPT slot can have moved to another workspace. This account has not, and its requests
      // name its own one, so it keeps only the refresh token.
      const update = bearerFitsWorkspace(issued.accessToken, current.credential.chatgptAccountId) ? issued
        : { ...issued, accessToken: "", expiresAt: 0, needsLogin: true };
      const { accessToken, refreshToken, expiresAt, needsLogin } = update;
      // This process may show the result already, as a change that is not on disk yet. This write saves it.
      const shown = current.generation === expectedGeneration + 1
        && current.credential.refreshToken === refreshToken && current.credential.accessToken === accessToken;
      if (shown && onDisk[id]?.generation === current.generation) continue;
      if (!shown) {
        if (current.generation !== expectedGeneration) continue;
        store[id] = needsLogin && accessToken === "" ? heldWithoutAccessToken(current, refreshToken)
          : withRotatedCredential(store, current, { ...current.credential, accessToken, refreshToken, expiresAt });
      }
      written.push(update);
    }
    if (written.length > 0) persistCredentialMutation(store, 0);
    return written;
  });
}

/**
 * Store an exchange and tell this process about it. Every account that received the credential keeps
 * its affinities and gets its plan from the new token, no matter which login ran the exchange.
 */
export async function storeExchangedCodexCredentials(updates: readonly ExchangedCodexCredentialUpdate[]): Promise<void> {
  const written = commitExchangedCodexCredentials(updates);
  const refused = written.filter(update => update.needsLogin && update.accessToken === "");
  const served = written.filter(update => !refused.includes(update));
  await followExchange(served.map(update => ({ id: update.id, generation: update.expectedGeneration + 1 })), served[0]?.accessToken ?? "");
  await markAccountsForLogin(refused.map(update => ({ id: update.id, generation: update.expectedGeneration + 1 })));
}

/**
 * Whatever this process keeps about an account by generation moves with it. The refresh may have no waiting caller
 * left (#2892), and an account that shares the token has the same access token, so its plan is known as well (#2933).
 */
async function followExchange(accounts: readonly { id: string; generation: number }[], accessToken: string): Promise<void> {
  for (const { id, generation } of accounts) dispatchRefreshGenerationHandoffs(id, generation - 1, generation);
  if (accessToken) for (const { id, generation } of accounts) await notePlanFromRefreshedAccessToken(id, accessToken, generation);
}

async function markAccountsForLogin(accounts: readonly { id: string; generation: number }[]): Promise<void> {
  if (accounts.length === 0) return;
  // Imported late: that module reads this one.
  const { markAccountNeedsReauth } = await import("./account-runtime-state");
  for (const { id, generation } of accounts) markAccountNeedsReauth(id, undefined, generation);
}

/**
 * Store the refusal of a refresh token in every account that holds it. The first attempt has ended when this returns
 * its promise, and a busy lock is waited for. False: it could not be stored, so only this process and the credential
 * record keep the token from being sent again.
 */
export function recordRefusedGrant(
  refreshToken: string, failure: RefreshGrantFailure = usedGrant(), holders = gatherGrantEvidence(refreshGrantFingerprintForToken(refreshToken)),
): Promise<boolean> {
  const fingerprint = refreshGrantFingerprintForToken(refreshToken);
  const fence = rememberFailedGrant(fingerprint, failure, holders);
  const home = getConfigDir();
  return commitWhenUnlocked(() => {
    if (getConfigDir() !== home) throw new HomeLeaseError("HOME_LEASE_STALE_EPOCH", "The refresh no longer owns this home.");
    updateAccountRecords(store => ({ value: undefined, changed: stampFailedGrant(store, fingerprint, fence) }));
    failedGrantForgotten(fingerprint);
    return true;
  }, isStoreContention, () => {}).catch((error: unknown) => {
    console.error("[codex-auth] a refused refresh grant could not be recorded on disk (" + systemErrorCode(error) + "); only this process and its recovery record will stop resending it");
    return false;
  });
}
/** Sent before, by whomever, so upstream takes it for a replay. */
const usedGrant = (): RefreshGrantFailure => ({ reason: "revoked", code: "refresh_token_reused", failedAtMs: Date.now() });

export function removeCodexAccountCredential(id: string): void {
  tombstoneCodexAccount(id);
}

export function listCodexAccountIds(): string[] {
  return Object.keys(loadCodexAccountStore());
}

export function readCodexAccountRecord(id: string): CodexAccountCredentialRecord | null {
  return loadCodexAccountRecordStore()[id] ?? null;
}

/**
 * One store load, every record, for a caller that resolves MANY ids in a single synchronous pass.
 *
 * `readCodexAccountRecord` reloads, reparses and renormalizes the whole file per id. That is the
 * right shape for one lookup and the wrong shape for a loop: the entitlement denial reader holds
 * up to 64 accounts with four client versions each, so scoring one warm flagship request could
 * perform up to 256 full-store reads on the request path.
 *
 * These are the same normalized records `readCodexAccountRecord` hands out, tombstones included,
 * so the caller keeps its own `deletedAt` and `generation` checks instead of trusting a filtered
 * view. That is the difference from `loadCodexAccountStore`, which drops both and cannot answer a
 * question about credential generation.
 */
export function loadCodexAccountRecordSnapshot(): Readonly<Record<string, CodexAccountCredentialRecord>> {
  return loadCodexAccountRecordStore();
}

const QUOTA_HISTORY_IDENTITY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function validQuotaHistoryIdentity(value: unknown): value is string {
  return typeof value === "string" && QUOTA_HISTORY_IDENTITY_RE.test(value);
}

type DispatchedPoolCredential = Pick<CodexAccountCredentials, "accessToken" | "chatgptAccountId"> & { generation: number };

function matchesDispatchedPoolCredential(record: CodexAccountCredentialRecord | undefined | null, dispatched: DispatchedPoolCredential): record is CodexAccountCredentialRecord & { credential: CodexAccountCredentials } {
  return !!record?.credential && record.deletedAt == null
    && dispatched.accessToken.length > 0 && dispatched.chatgptAccountId.length > 0
    && Number.isSafeInteger(dispatched.generation) && dispatched.generation >= 0
    && record.generation === dispatched.generation
    && record.credential.accessToken === dispatched.accessToken
    && record.credential.chatgptAccountId === dispatched.chatgptAccountId;
}

/** Optional evidence capture; a stale credential or unavailable store never gains a new writer. */
export function capturePoolQuotaWriter(accountId: string, dispatched: DispatchedPoolCredential): PoolQuotaWriter | undefined {
  if (!isValidCodexAccountId(accountId)) return undefined;
  try {
    const current = readCodexAccountRecord(accountId);
    if (!matchesDispatchedPoolCredential(current, dispatched)) return undefined;
    if (validQuotaHistoryIdentity(current.quotaHistoryIdentity)) {
      return { accountId, credentialGeneration: dispatched.generation, historyIdentity: current.quotaHistoryIdentity };
    }
    return withCredentialMutationLockSync(() => {
      const store = loadCodexAccountRecordStore("write");
      const locked = store[accountId];
      if (!matchesDispatchedPoolCredential(locked, dispatched)) return undefined;
      if (!validQuotaHistoryIdentity(locked.quotaHistoryIdentity)) {
        locked.quotaHistoryIdentity = crypto.randomUUID();
        // Identity metadata is not a new credential; preserve generation and mutation epoch.
        persist(store);
      }
      return { accountId, credentialGeneration: dispatched.generation, historyIdentity: locked.quotaHistoryIdentity };
    });
  } catch {
    // History is optional evidence. Permission, lock and disk errors cannot fail inference.
    return undefined;
  }
}

/** Read-only retention identity; unlike capture this never initializes legacy metadata. */
export function poolQuotaHistoryIdentity(accountId: string): string | undefined {
  if (!isValidCodexAccountId(accountId)) return undefined;
  try {
    return poolQuotaHistoryIdentityOf(readCodexAccountRecord(accountId));
  } catch {
    return undefined;
  }
}

/** {@link poolQuotaHistoryIdentity} for a record the caller already loaded, e.g. from one snapshot. */
export function poolQuotaHistoryIdentityOf(record: CodexAccountCredentialRecord | null | undefined): string | undefined {
  return record?.credential && record.deletedAt == null && validQuotaHistoryIdentity(record.quotaHistoryIdentity)
    ? record.quotaHistoryIdentity : undefined;
}

/** One id out of {@link loadCodexAccountRecordSnapshot}; an invalid id or an inherited key is no record. */
export function codexAccountRecordFromSnapshot(records: Readonly<Record<string, CodexAccountCredentialRecord>>, accountId: string): CodexAccountCredentialRecord | null {
  return isValidCodexAccountId(accountId) && Object.hasOwn(records, accountId) ? records[accountId]! : null;
}

/** Recheck append admission after upstream I/O; refresh may retire a writer without erasing history. */
export function isPoolQuotaWriterLive(writer: PoolQuotaWriter): boolean {
  if (!isValidCodexAccountId(writer.accountId)) return false;
  try {
    const record = readCodexAccountRecord(writer.accountId);
    return !!record?.credential && record.deletedAt == null
      && record.generation === writer.credentialGeneration
      && validQuotaHistoryIdentity(writer.historyIdentity)
      && record.quotaHistoryIdentity === writer.historyIdentity;
  } catch {
    return false;
  }
}

export function isCodexAccountGenerationLive(id: string, generation: number): boolean {
  const record = readCodexAccountRecord(id);
  return !!record?.credential && record.deletedAt == null && record.generation === generation;
}

/** Callable for existing liveness consumers; stateful consumers can distinguish unknown snapshots. */
export type CodexAccountGenerationLiveCheck = ((id: string, generation: number) => boolean)
  & { readonly snapshotStatus: "ok" | "failed" };

/**
 * The same verdict as {@link isCodexAccountGenerationLive}, over ONE store load.
 *
 * `readCodexAccountRecord` is `loadCodexAccountRecordStore()[id]`, so asking it per row
 * reloads, reparses and renormalizes the whole file per row — the exact shape
 * {@link loadCodexAccountRecordSnapshot} was added to avoid. The denial reader resolves
 * several accounts in one synchronous pass on the request path, so it opens one checker and
 * closes over the snapshot instead.
 */
export function beginCodexAccountGenerationLiveCheck(): CodexAccountGenerationLiveCheck {
  let result: CodexAccountRecordStoreResult;
  try { result = loadCodexAccountRecordStoreResult(); }
  catch { result = { status: "failed" }; }
  const snapshot = result.status === "ok" ? result.records : {};
  return Object.assign((id: string, generation: number) => {
    const record = snapshot[id];
    return !!record?.credential && record.deletedAt == null && record.generation === generation;
  }, { snapshotStatus: result.status });
}

export function saveCodexAccountCredentialIfGeneration(
  id: string,
  generation: number,
  cred: CodexAccountCredentials,
  options: { fenceWaitMs?: number } = {},
): boolean {
  return withCredentialMutationLockSync(() => {
    const store = loadCodexAccountRecordStore("write");
    const current = store[id];
    if (!current || current.generation !== generation || current.deletedAt != null || !current.credential) {
      return false;
    }
    blockUsedToken(cred, current);
    const refreshGrantFingerprint = current.credential.refreshToken === cred.refreshToken
      ? current.refreshGrantFingerprint ?? refreshGrantFingerprintForToken(cred.refreshToken)
      : refreshGrantFingerprintForToken(cred.refreshToken);
    store[id] = {
      credential: cred,
      generation: generation + 1,
      refreshGrantFingerprint,
      replacedAt: current.replacedAt,
      quotaHistoryIdentity: current.credential.chatgptAccountId === cred.chatgptAccountId
        ? current.quotaHistoryIdentity : crypto.randomUUID(),
      ...unchangedAccessTokenGeneration(current, cred),
      ...preservedValidationMetadata(current),
      ...carriedRefusals(store, current, cred),
    };
    persistCredentialMutation(store, options.fenceWaitMs);
    return true;
  });
}

/** The record after a refresh. The same login goes on, so its history and validation stay. */
function withRotatedCredential(store: CodexAccountStore, prior: CodexAccountCredentialRecord, cred: CodexAccountCredentials): CodexAccountCredentialRecord {
  return {
    credential: { ...cred }, generation: prior.generation + 1,
    refreshGrantFingerprint: prior.credential?.refreshToken === cred.refreshToken && prior.refreshGrantFingerprint
      ? prior.refreshGrantFingerprint : refreshGrantFingerprintForToken(cred.refreshToken),
    replacedAt: prior.replacedAt, quotaHistoryIdentity: prior.quotaHistoryIdentity,
    ...unchangedAccessTokenGeneration(prior, cred),
    ...preservedValidationMetadata(prior),
    ...carriedRefusals(store, prior, cred),
  };
}

export function tombstoneCodexAccount(id: string): number {
  return withCredentialMutationLockSync(() => {
    const store = loadCodexAccountRecordStore("write");
    const generation = nextDeletedGeneration(store, id);
    store[id] = { generation, deletedAt: Date.now() };
    persistCredentialMutation(store);
    return generation;
  });
}

export class TokenRefreshError extends Error {
  reason: "expired" | "revoked" | "unknown";
  /**
   * `credentialGeneration` is the generation of the record whose grant was sent, read under the grant
   * lock. A quarantine must name it: rereading the store later could name a login that replaced it.
   */
  constructor(reason: "expired" | "revoked" | "unknown", message: string,
    readonly status?: number, readonly code?: RefreshGrantFailureCode, readonly credentialGeneration?: number) {
    super(message);
    this.name = "TokenRefreshError";
    this.reason = reason;
  }

  /** How the credential protocol reads this verdict. */
  get terminal(): boolean { return this.reason !== "unknown"; }
  get oauthError(): string | undefined { return this.code ?? (this.terminal ? "invalid_grant" : undefined); }
}

/** The answer for a grant that is already known to be dead; no request was sent for it. */
function refusedGrantError(id: string, failure: RefreshGrantFailure, generation: number): TokenRefreshError {
  return withEvidence(new TokenRefreshError(failure.reason,
    `Codex token refresh failed (${failure.reason}); reauthenticate the account.`, undefined, failure.code, generation), accountEvidence(id, generation));
}

const rotatedForAnotherWorkspace = (generation: number): TokenRefreshError => new TokenRefreshError("revoked",
  "Codex token refresh failed (revoked): shared refresh grant was rotated for another workspace; reauthenticate the account.",
  undefined, "refresh_token_reused", generation);

/**
 * The stored record or its refresh-grant fingerprint is gone. Retrying cannot
 * conjure a missing credential, so callers must treat this as terminal.
 */
export class CodexCredentialUnavailableError extends Error {
  constructor(message = "Codex account credential is unavailable; reauthenticate the account.", readonly credentialGeneration?: number) {
    super(message);
    this.name = "CodexCredentialUnavailableError";
  }
}

/** The program that owns a linked credential cannot supply a usable one. */
export class CodexSourceCredentialError extends Error {
  constructor(message: string, readonly credentialGeneration: number, options?: ErrorOptions) {
    super(message, options);
    this.name = "CodexSourceCredentialError";
  }
}

export class CodexCredentialGenerationConflictError extends Error {
  constructor(message = "Codex account changed during refresh") {
    super(message);
    this.name = "CodexCredentialGenerationConflictError";
  }
}

export class CodexCredentialRefreshLockTimeoutError extends Error {
  constructor(message = "Timed out waiting for Codex account refresh lock", options?: ErrorOptions) {
    super(message, options);
    this.name = "CodexCredentialRefreshLockTimeoutError";
  }
}

export class CodexCredentialRefreshBusyError extends Error {
  readonly code = "CODEX_REFRESH_BUSY";
  readonly retryable = true;

  constructor() {
    super("Codex credential refresh capacity reached");
    this.name = "CodexCredentialRefreshBusyError";
  }
}

export class CodexCredentialRefreshStaleError extends Error {
  readonly code = "CODEX_REFRESH_STALE";
  readonly retryable = true;

  constructor() {
    super("Codex credential refresh owner became stale");
    this.name = "CodexCredentialRefreshStaleError";
  }
}

/**
 * Terminal means the grant itself is dead, or there is no grant to refresh.
 * Token-endpoint 5xx (`unknown`) and a generation CAS loss stay transient
 * because those genuinely may clear (#2887).
 */
export function isTerminalCodexPoolRefreshFailure(error: unknown): boolean {
  return (error instanceof TokenRefreshError && (error.reason === "revoked" || error.reason === "expired"))
    || error instanceof CodexCredentialUnavailableError;
}

function isOperationalCodexPoolRefreshFailure(error: unknown): boolean {
  if (error instanceof HomeLeaseError || error instanceof ConfigMutationLockError) return true;
  if (error instanceof CodexPoolRefreshCooldownError) return true;
  if (error instanceof CodexCredentialRefreshBusyError) return true;
  if (error instanceof CodexCredentialRefreshStaleError) return true;
  if (error instanceof CodexCredentialRefreshLockTimeoutError) return true;
  if (error instanceof CodexRejectionRefutedError) return true; // Nothing was sent.
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

function classifyCodexPoolRefreshFailureReason(error: unknown): string {
  if (error instanceof TokenRefreshError) return error.reason;
  if (error instanceof CodexCredentialGenerationConflictError) return "generation_conflict";
  return "network";
}

/** Credential writers share the config mutation coordinator; contention is transient, not reauth. */
function withCredentialMutationLockSync<T>(fn: () => T): T {
  const finished: { value: T }[] = [];
  try {
    return withConfigMutationLockSync(() => {
      const value = fn();
      finished.push({ value });
      return value;
    });
  } catch (error) {
    // Only COMMIT can fail after the callback returned. The store's atomic rename has already
    // published by then, so reporting a failure would send the caller to refresh a stored credential.
    if (finished[0]) return finished[0].value;
    // A nonbusy fence failure must reach the caller. Retrying it as config contention can loop forever.
    if (error instanceof ConfigMutationLockError && error.cause instanceof WriterFenceUnavailableError) throw error;
    if (error instanceof ConfigMutationLockError && !isWriterSuperseded(error)) throw new CodexCredentialRefreshLockTimeoutError(undefined, { cause: error });
    throw error;
  }
}

/** Another writer holds the lock. A lock database that cannot be opened at all is not worth waiting for. */
function isStoreContention(error: unknown): boolean {
  if (!(error instanceof CodexCredentialRefreshLockTimeoutError)) return false;
  if (error.cause instanceof ConfigMutationLockError && error.cause.cause instanceof WriterFenceBusyError) return true;
  const code = error.cause instanceof ConfigMutationLockError ? errCode(error.cause.cause) : undefined;
  return code === undefined || /^SQLITE_(?:BUSY|LOCKED)/.test(code);
}

/** Change records without replacing a credential, on a store loaded under the lock. */
/** `routable`: the change makes an account eligible for requests, so caches derived from credentials are stale. */
function updateAccountRecords<T>(attempt: (store: CodexAccountStore) => { value: T; changed: boolean; routable?: boolean }): T {
  return withCredentialMutationLockSync(() => {
    const store = loadCodexAccountRecordStore("write");
    const { value, changed, routable } = attempt(store);
    if (routable) persistCredentialMutation(store, 0);
    else if (changed) persist(store, 0);
    return value;
  });
}

type CodexTokenResult = {
  accessToken: string; chatgptAccountId: string; generation: number;
  /** Set when the refresh failed and this is the old token, which may be sent until then. */
  graceUntilMs?: number;
  /** The last counted 401 round of this token when it was handed out. */
  bearerRound?: string | null;
};
type CodexRefreshGenerationHandoff = (accountId: string, fromGeneration: number, toGeneration: number) => void;
// var (hoisted, initialized to undefined) rather than const: a registrar reached
// through an import cycle can register while this module body is still evaluating,
// and the lazily created Set must be reachable rather than in the temporal dead zone.
var refreshGenerationHandoffs: Set<CodexRefreshGenerationHandoff> | undefined;
function refreshHandoffs(): Set<CodexRefreshGenerationHandoff> {
  return refreshGenerationHandoffs ??= new Set();
}

/** Register process-local state that must follow a credential refresh generation. */
export function registerCodexRefreshGenerationHandoff(handoff: CodexRefreshGenerationHandoff): () => void {
  const set = refreshHandoffs();
  set.add(handoff);
  return () => set.delete(handoff);
}

/**
 * Invoke every registered handoff for one committed `fromGeneration` to `toGeneration` move.
 *
 * Each listener runs independently and a throw is contained: by the time handoffs run the
 * rotated credential is already persisted, so a failing listener must not reject the shared
 * refresh promise (surviving waiters would see a refresh failure that never happened), must
 * not starve the remaining listeners, and must not block plan reconciliation. The warning
 * carries no account id or token material — the same scrub refresh error messages get.
 */
function dispatchRefreshGenerationHandoffs(accountId: string, fromGeneration: number, toGeneration: number): void {
  for (const handoff of refreshHandoffs()) {
    try {
      handoff(accountId, fromGeneration, toGeneration);
    } catch (error) {
      console.warn("[codex-auth] a refresh generation handoff listener failed", error);
    }
  }
}

type CodexRefreshResult = CodexTokenResult & {
  credential?: CodexAccountCredentials;
  /**
   * Records that adopted this refresh's rotated credential through same-grant propagation, each
   * with its own committed generation (#2892 gap 3). Carried on the result so the flight settles
   * every plan in one place rather than the commit doing its own (#2933).
   */
  propagatedAliases?: { id: string; generation: number }[];
  /**
   * Grant the returned credential actually belongs to.
   *
   * Flights are keyed by refresh grant and shared across every account holding that
   * grant, but a flight can resolve to a credential from a DIFFERENT grant: the
   * owner's credential may be externally replaced while it waits for the file lock,
   * and the grant-mismatch branch then hands back that replacement. A joiner that
   * only checks its own current grant would CAS-write another account's access and
   * refresh tokens onto itself. The result therefore carries its own provenance.
   */
  resolvedGrantFingerprint?: string;
  /**
   * True when this call's own CAS write produced `generation` — the credential is a
   * refresh of the one the caller was holding, not somebody else's replacement.
   */
  selfRefreshed?: boolean;
  /**
   * Three-way form of {@link selfRefreshed}, kept alongside it so existing callers are
   * unaffected (#3019). `selfRefreshed` is `provenance === "self-refresh"`.
   */
  provenance?: CodexRefreshProvenance;
};

/**
 * How THIS caller arrived at the credential it is returning (#3019).
 *
 * `selfRefreshed` is a boolean, and a boolean cannot carry three cases. Its `false` means
 * both "somebody else replaced the credential" and "I joined an in-flight refresh of the
 * same grant and adopted its result" — and a recovery budget has to treat those opposite
 * ways. Joining is the same lineage getting its one refresh; replacement is a NEW lineage
 * that has not had one yet, and charging it for somebody else's attempt would deny the
 * fresh credential the recovery this exists to grant.
 */
export type CodexRefreshProvenance = "self-refresh" | "joined-lineage" | "external-replacement";

/** Terminal outcome of one forced refresh, as seen by the caller that requested it. */
export type ForcedRefreshOutcome =
  | {
      kind: "resolved";
      provenance: CodexRefreshProvenance;
      generation: number;
      rotated: boolean;
      /** Same-grant records advanced by this refresh, at their committed generations. */
      propagatedAliases?: { id: string; generation: number }[];
    }
  | { kind: "failed"; error: unknown };
const MAX_CODEX_REFRESH_FLIGHTS = 32;
const MAX_JOINED_REFRESH_RETRIES = 3;
const CODEX_REFRESH_FLIGHT_STALE_MS = 120_000;
interface RefreshFlight {
  ownerId: string;
  promise: Promise<CodexRefreshResult>;
  /** Settles with the refresh, or before it when only the save of a refusal is left. Callers wait for this. */
  usable: Promise<CodexRefreshResult>;
  startedAt: number;
  abort: AbortController;
  /** Other accounts that wait for this flight. */
  joiners: Set<string>;
}
const refreshLocks = new Map<string, RefreshFlight>();

const forcedRefreshes = new Map<string, number>();

/** True until a forced refresh of this account has reported its outcome, however long its commit takes. */
export function isForcedCodexRefreshRunning(id: string): boolean {
  return forcedRefreshes.has(id);
}

function trackForcedRefresh(id: string): () => void {
  forcedRefreshes.set(id, (forcedRefreshes.get(id) ?? 0) + 1);
  return () => {
    const remaining = (forcedRefreshes.get(id) ?? 1) - 1;
    if (remaining > 0) forcedRefreshes.set(id, remaining);
    else forcedRefreshes.delete(id);
  };
}

function errCode(err: unknown): string | undefined {
  return err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : undefined;
}

/** False when the token names a workspace other than `expected`; an opaque token names none. */
export function bearerFitsWorkspace(accessToken: string, expected: string): boolean {
  const claims = extractAccountIdClaims(accessToken);
  return !claims.conflict && (claims.accountId === undefined || claims.accountId === expected);
}

/** A stored credential that can be used without a refresh, for the workspace the caller started with. */
function reusableCredential(record: CodexAccountCredentialRecord, workspace: string, leadMs: number): CodexAccountCredentials | undefined {
  const cred = record.credential;
  return cred?.accessToken && cred.expiresAt > Date.now() + leadMs && record.lastCodexValidationTerminal !== true
    && cred.chatgptAccountId === workspace && bearerFitsWorkspace(cred.accessToken, workspace) ? cred : undefined;
}

function findFreshCredentialForGrant(
  records: CodexAccountStore,
  refreshGrantFingerprint: string,
  excludeId: string,
  leadMs: number,
  rejectedAccessToken?: string,
  expectedChatgptAccountId?: string,
): CodexAccountCredentials | null {
  // Adoption copies another record's access AND refresh tokens onto the caller, so the two records
  // must be the same upstream identity. A grant fingerprint is `sha256` of the refresh token and
  // carries no identity claim, and nothing here guarantees one grant cannot span two accounts, so
  // require both ids to be present and exactly equal rather than inferring identity from the grant.
  if (!expectedChatgptAccountId) return null;
  for (const [candidateId, candidate] of Object.entries(records)) {
    if (candidateId === excludeId || candidate.deletedAt != null || !candidate.credential || candidate.credential.sourceAuthPath) continue;
    if (recordGrantFingerprint(candidate) !== refreshGrantFingerprint) continue;
    // A sibling alias can hold a still-unexpired copy of the exact token upstream
    // just rejected. Reusing it would bump the generation and replay the identical
    // bearer — a second 401 dressed up as recovery.
    if (rejectedAccessToken !== undefined && candidate.credential.accessToken === rejectedAccessToken) continue;
    const reusable = reusableCredential(candidate, expectedChatgptAccountId, leadMs);
    if (reusable) return reusable;
  }
  return null;
}

async function notePlanFromRefreshedAccessToken(
  id: string,
  accessToken: string,
  generation: number,
): Promise<void> {
  try {
    const { noteCodexAccountAccessToken } = await import("./plan-from-token");
    noteCodexAccountAccessToken(id, accessToken, generation);
  } catch {
    // Derived plan metadata must not fail credential refresh.
  }
}

/**
 * A forced refresh raised by a rejected bearer. Carries the generation the 401 was
 * observed under so a credential someone else already replaced is never refreshed
 * again, and the rejected token so a sibling alias holding that same token cannot
 * satisfy the refresh.
 */
type ForcedRefreshFence = {
  rejectedGeneration: number;
  rejectedAccessToken: string;
  refuted?: () => boolean;
};

/** True once the stored credential has moved off the generation the 401 belongs to. */
function forcedFenceSuperseded(recordGeneration: number, forced: ForcedRefreshFence | undefined): boolean {
  return forced !== undefined && recordGeneration !== forced.rejectedGeneration;
}

/**
 * Wait for a SHARED promise while honoring only the calling request's cancellation.
 *
 * The awaited work is not the caller's to cancel — other requests are waiting on the
 * same promise — so an aborted caller stops waiting and the work continues to
 * completion for them (#2892 gap 2). The rejection handler prevents an unhandled
 * rejection from the promise this caller walked away from.
 */
function awaitOwnCancellation<T>(work: Promise<T>, callerSignal?: AbortSignal): Promise<T> {
  if (!callerSignal) return work;
  if (callerSignal.aborted) {
    work.catch(() => {});
    return Promise.reject(callerSignal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      work.catch(() => {});
      reject(callerSignal.reason);
    };
    callerSignal.addEventListener("abort", onAbort, { once: true });
    work.then(
      value => { callerSignal.removeEventListener("abort", onAbort); resolve(value); },
      err => { callerSignal.removeEventListener("abort", onAbort); reject(err); },
    );
  });
}

/**
 * One caller's terms: a deadline, set by its first wait and kept when it has to wait for a second
 * refresh, and how long before expiry a token counts as due for a refresh.
 */
type RefreshWait = { deadlineAt?: number; leadMs?: number };

/**
 * Wait for shared refresh work until the caller's deadline.
 *
 * The deadline ends this wait only.
 */
async function awaitRefresh<T>(work: Promise<T>, callerSignal?: AbortSignal, wait: RefreshWait = {}): Promise<T> {
  wait.deadlineAt ??= performance.now() + credentialWaits().callerWaitMs;
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new CodexCredentialRefreshLockTimeoutError()),
    Math.max(0, wait.deadlineAt - performance.now()),
  );
  try {
    return await awaitOwnCancellation(
      work,
      callerSignal ? AbortSignal.any([callerSignal, deadline.signal]) : deadline.signal,
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Refresh a stored pool credential that upstream rejected with a 401, even though its
 * `expiresAt` still looks valid. Ordinary callers must keep using
 * {@link getValidCodexToken}: only a proven rejection justifies spending a refresh.
 *
 * `rotated` is false when the resolved token is byte-identical to the rejected one,
 * which means replaying would earn the same 401 and the caller must not try. That can
 * happen even on a SUCCESSFUL token response: upstream may rotate the refresh grant
 * while returning the same access token. The generation has moved by then, so
 * `generation` reports where the credential actually is — a caller that quarantines
 * on `rotated === false` must fence on the returned value, not on the one it rejected.
 */
export async function forceRefreshCodexPoolToken(
  id: string,
  options: {
    rejectedGeneration: number;
    rejectedAccessToken: string;
    signal?: AbortSignal;
    /**
     * Fires with THIS caller's classified outcome, regardless of `signal` (#3019).
     *
     * Cancellation rejects what the caller awaits; the shared flight keeps running and
     * commits. A recovery budget claimed before the refresh therefore has no one left to
     * settle it — the claim expires and the already-refreshed lineage gets a second
     * refresh, which is the loop the budget exists to close. This callback is attached to
     * the resolution itself, so it fires with no waiter present.
     *
     * It is called exactly once per call, for both success and failure, and its own
     * failures are swallowed: settlement bookkeeping must never reject a credential the
     * caller successfully obtained, nor disturb another waiter on the same flight.
     */
    onSettled?: (outcome: ForcedRefreshOutcome) => void | Promise<void>;
    /** Asked right before the request: true when the token has been accepted and no refresh is needed. */
    refuted?: () => boolean;
  },
  /** A 401 recovery owns the caller's wait. Its claim must still receive the eventual result. */
  recoveryOwnsWait = false,
): Promise<CodexTokenResult & { rotated: boolean; selfRefreshed: boolean; provenance: CodexRefreshProvenance }> {
  const settle = (outcome: ForcedRefreshOutcome) => {
    // Both halves matter: a synchronous throw and a rejected thenable are equally capable
    // of turning settlement bookkeeping into an unhandled rejection that fails the process.
    try { void Promise.resolve(options.onSettled?.(outcome)).catch(() => {}); } catch { /* ignore */ }
  };
  const classify = (result: CodexRefreshResult): CodexRefreshProvenance =>
    // Default to the conservative reading. A path that did not classify itself is not
    // assumed to be this caller's own lineage: charging a replacement for somebody else's
    // attempt is the failure mode, so an unlabelled path leaves the returned lineage its
    // own budget.
    result.provenance ?? (result.selfRefreshed === true ? "self-refresh" : "external-replacement");

  // The completion is NOT the caller's await.
  //
  // `options.signal` cancels what this function returns, while the shared flight keeps
  // running and commits. Settling from the cancelled await therefore reported "failed" for
  // a refresh that was about to succeed — releasing the budget, and letting the newly
  // refreshed lineage claim again moments later. So the settlement rides an uncancelled
  // resolution and the caller's cancellation is layered on top of it.
  // A caller that is already gone must not start work. `resolveCodexToken` is called
  // without the caller signal below, which bypasses its own pre-abort guard, so a
  // pre-aborted request would otherwise rotate a credential nobody is waiting for.
  if (options.signal?.aborted) {
    settle({ kind: "failed", error: options.signal.reason });
    throw options.signal.reason;
  }
  if (isCodexPoolRefreshCooling(id)) {
    const error = new CodexPoolRefreshCooldownError();
    settle({ kind: "failed", error });
    throw error;
  }
  const forcedRefreshSettled = trackForcedRefresh(id);
  const completion = resolveCodexToken(
    id,
    {
      rejectedGeneration: options.rejectedGeneration,
      rejectedAccessToken: options.rejectedAccessToken,
      refuted: options.refuted,
    },
    // Deliberately no caller signal: the flight is shared and this settlement speaks for
    // the credential, not for whoever happened to be waiting.
    undefined,
  );
  // Captured before the flight settles, spent only if it fails. A reauthentication that lands
  // while this is in the air replaces the grant and clears its failures; this fence is how the
  // late failure knows it is talking about a credential that no longer exists.
  const refreshFence = codexPoolRefreshFence(id);
  completion.then(
    resolved => {
      clearCodexPoolRefreshFailure(id);
      settle({
        kind: "resolved",
        provenance: classify(resolved),
        generation: resolved.generation,
        rotated: resolved.accessToken !== options.rejectedAccessToken,
        ...(resolved.propagatedAliases?.length
          ? { propagatedAliases: resolved.propagatedAliases }
          : {}),
      });
    },
    error => {
      if (isTerminalCodexPoolRefreshFailure(error) || isOperationalCodexPoolRefreshFailure(error)) {
        if (isTerminalCodexPoolRefreshFailure(error)) clearCodexPoolRefreshFailure(id);
      } else {
        noteCodexPoolRefreshFailure(id, classifyCodexPoolRefreshFailureReason(error), undefined, refreshFence, poolAccountLogLabel);
      }
      settle({ kind: "failed", error });
    },
  ).finally(forcedRefreshSettled);
  const result = recoveryOwnsWait ? await completion : await awaitRefresh(completion, options.signal);
  const provenance = classify(result);
  const rotated = result.accessToken !== options.rejectedAccessToken;
  return {
    accessToken: result.accessToken,
    chatgptAccountId: result.chatgptAccountId,
    generation: result.generation,
    rotated,
    // Only a CAS this call performed itself proves the new credential descends from the
    // rejected one; anything else is somebody else's replacement and must not be treated
    // as this request's own lineage.
    selfRefreshed: provenance === "self-refresh",
    provenance,
  };
}

/**
 * Recover from an upstream 401 within the token's budget: at most one refresh at a time, and none
 * once two refreshes returned the rejected token. Request paths use this instead of
 * {@link forceRefreshCodexPoolToken}, which has no memory of earlier rejections.
 */
export async function recoverRejectedCodexBearer(
  id: string,
  /** `onRefreshStarted` tells a caller with its own budget that `onSettled` will follow. */
  options: Parameters<typeof forceRefreshCodexPoolToken>[1] & Pick<RejectedBearer, "bearerRound" | "evidence"> & { onRefreshStarted?: () => void },
): Promise<SameBearerRecovery<Awaited<ReturnType<typeof forceRefreshCodexPoolToken>>>> {
  const { signal, onSettled, onRefreshStarted, ...rejected } = options;
  if (signal?.aborted) throw signal.reason;
  const recovery = recoverSameBearer(id, rejected, {
    update: updateAccountRecords,
    isContention: isStoreContention,
    isGrantDead: isTerminalCodexPoolRefreshFailure,
    refresh: (settled, refuted) => {
      onRefreshStarted?.();
      return forceRefreshCodexPoolToken(id, {
        ...rejected, refuted,
        onSettled: outcome => { settled(outcome); return onSettled?.(outcome); },
      }, true);
    },
  });
  return awaitRefresh(recovery, signal);
}

export async function getValidCodexToken(
  id: string,
  options: { signal?: AbortSignal; refreshLeadMs?: number } = {},
  mayRetry = true,
): Promise<CodexTokenResult> {
  try {
    // Cancellation ends THIS caller's wait. A shared refresh already in flight keeps running for
    // whoever else awaits it, which is what `awaitOwnCancellation` inside the resolver preserves.
    return handedOut(id, await resolveCodexToken(id, undefined, options.signal, 0, { leadMs: options.refreshLeadMs }));
  } catch (error) {
    // A writer refusal must reach the caller. Do not fall back to a bearer
    // from a replacement home.
    if (isWriterSuperseded(error) || error instanceof WriterFenceUnavailableError
      || (error instanceof ConfigMutationLockError && error.cause instanceof WriterFenceUnavailableError)) throw error;
    const live = options.signal?.aborted ? undefined : liveBearerAfterFailedRefresh(id, error);
    if (live) return handedOut(id, live);
    if (mayRetry && error instanceof TokenRefreshError && usedUpBearerRecovered(id, error)) return getValidCodexToken(id, options, false);
    throw error;
  }
}

/** Remember what was sent for this generation: by the time of the answer the record may hold another token. */
function handedOut(id: string, { accessToken, chatgptAccountId, generation, graceUntilMs }: CodexTokenResult): CodexTokenResult {
  rememberServedBearer(id, generation, accessToken);
  const store = loadCodexAccountRecordStore();
  const record = store[id];
  // Upstream can name a terminal reason for this token while a refresh that keeps the token still runs.
  const refused = record?.credential?.accessToken === accessToken && !record.credential.sourceAuthPath ? terminalVerdict(record) : undefined;
  if (refused) throw refusedGrantError(id, refused, record!.generation);
  return {
    accessToken, chatgptAccountId, generation, bearerRound: currentBearerRound(store, id),
    ...(graceUntilMs !== undefined ? { graceUntilMs } : {}),
  };
}

/** Refreshing starts before a token expires, so a failed refresh often leaves one that still works. */
function liveBearerAfterFailedRefresh(id: string, error: unknown): CodexTokenResult | undefined {
  if (error instanceof CodexCredentialGenerationConflictError || error instanceof CodexCredentialUnavailableError) return undefined;
  const store = loadCodexAccountRecordStore();
  const record = store[id];
  const fingerprint = record && recordGrantFingerprint(record);
  if (!record?.credential || !fingerprint) return undefined;
  // The failure must be about the credential that is stored now.
  const failed = error instanceof TokenRefreshError ? error : undefined;
  if (failed?.credentialGeneration !== undefined && failed.credentialGeneration !== record.generation) return undefined;
  const dead = failedGrant(store, fingerprint, id);
  const graceUntilMs = liveBearerUntil(id, record, dead ?? { code: failed?.code, failedAtMs: Date.now() });
  if (graceUntilMs <= Date.now()) return undefined;
  if (!dead) deferEarlyRefresh(fingerprint);
  return { ...record.credential, generation: record.generation, graceUntilMs };
}

/** Source credentials never join refresh flights or spend a refresh grant, including after 401. */
function resolveOrcaSourceToken(id: string, forced?: ForcedRefreshFence): CodexRefreshResult {
  const initial = readCodexAccountRecord(id);
  try {
    return readOrcaSourceToken(id, initial, forced);
  } catch (error) {
    // Typed errors already say what happened; the rest are refusals of this exact linked credential.
    if (!initial || !(error instanceof Error) || error.constructor !== Error || errCode(error)) throw error;
    throw new CodexSourceCredentialError(error.message, initial.generation, { cause: error });
  }
}

function readOrcaSourceToken(id: string, initial: CodexAccountCredentialRecord | null, forced?: ForcedRefreshFence): CodexRefreshResult {
  const initialCredential = initial?.credential;
  if (!initial || initial.deletedAt != null || !initialCredential?.sourceAuthPath || !initialCredential.sourceSubject) {
    throw new CodexCredentialGenerationConflictError();
  }
  const sourceCredential = readOrcaAuthSource(initialCredential.sourceAuthPath);
  if (sourceCredential.chatgptAccountId !== initialCredential.chatgptAccountId
    || sourceCredential.sourceSubject !== initialCredential.sourceSubject) {
    throw new Error("Orca credential identity changed; reimport the account explicitly.");
  }
  if (sourceCredential.accessToken === initialCredential.accessToken
    && sourceCredential.expiresAt === initialCredential.expiresAt) {
    if (forced?.rejectedAccessToken === sourceCredential.accessToken) {
      throw new Error("Orca bearer was rejected; update the account in Orca and retry.");
    }
    return { accessToken: sourceCredential.accessToken, chatgptAccountId: sourceCredential.chatgptAccountId,
      generation: initial.generation, provenance: "external-replacement" };
  }

  return withCredentialMutationLockSync(() => {
    const store = loadCodexAccountRecordStore("write");
    const record = store[id];
    const prior = record?.credential;
    if (!record || record.deletedAt != null || !prior?.sourceAuthPath || !prior.sourceSubject) {
      throw new CodexCredentialGenerationConflictError();
    }
    if (record.generation !== initial.generation) throw new CodexCredentialGenerationConflictError();
    const credential = readOrcaAuthSource(prior.sourceAuthPath);
    if (credential.chatgptAccountId !== prior.chatgptAccountId || credential.sourceSubject !== prior.sourceSubject) {
      throw new Error("Orca credential identity changed; reimport the account explicitly.");
    }
    if (credential.accessToken !== prior.accessToken || credential.expiresAt !== prior.expiresAt) {
      store[id] = {
        credential, generation: record.generation + 1, replacedAt: Date.now(),
        // The source identity was checked above. Retire old-generation writers without
        // splitting this same account's retained quota history on every source rotation.
        quotaHistoryIdentity: record.quotaHistoryIdentity,
        ...preservedValidationMetadata(record),
      };
      persistCredentialMutation(store);
    }
    if (forced?.rejectedAccessToken === credential.accessToken) {
      throw new Error("Orca bearer was rejected; update the account in Orca and retry.");
    }
    return { accessToken: credential.accessToken, chatgptAccountId: credential.chatgptAccountId,
      generation: store[id]!.generation, provenance: "external-replacement" };
  });
}

async function resolveCodexToken(
  id: string,
  forced?: ForcedRefreshFence,
  callerSignal?: AbortSignal,
  retryDepth = 0,
  wait: RefreshWait = {},
): Promise<CodexRefreshResult> {
  if (callerSignal?.aborted) throw callerSignal.reason;
  const leadMs = wait.leadMs ?? CODEX_DATA_PLANE_REFRESH_LEAD_MS;
  const store = loadCodexAccountRecordStore();
  const record = store[id];
  const cred = record?.deletedAt == null ? record?.credential : undefined;
  if (!record || !cred) throw new CodexCredentialUnavailableError(undefined, record?.generation);
  if (cred.sourceAuthPath) return resolveOrcaSourceToken(id, forced);
  const refreshGrantFingerprint = recordGrantFingerprint(record);
  if (!refreshGrantFingerprint) throw new CodexCredentialUnavailableError(undefined, record.generation);
  // Ahead of the freshness shortcut: an unexpired token behind a dead grant is used only within its grace.
  const refusedGrant = failedGrant(store, refreshGrantFingerprint, id) ?? terminalVerdict(record);
  if (refusedGrant) throw refusedGrantError(id, refusedGrant, record.generation);

  // The freshness shortcut is exactly what makes a 401 on a time-valid token
  // unrecoverable, so a forced caller skips it — but only while the stored credential
  // is still the one that was rejected. Once it has been replaced, the shortcut is
  // correct again and refreshing would burn a rotation for nothing.
  const forcedTargetsStoredCredential = forced !== undefined && !forcedFenceSuperseded(record.generation, forced);
  if (cred.expiresAt > Date.now() + leadMs && !forcedTargetsStoredCredential) {
    // The freshness shortcut: nothing was refreshed and nothing was adopted. A forced
    // caller reaches it only once its fence was superseded, which is a replacement by
    // definition; an ordinary caller does not read this field.
    return {
      accessToken: cred.accessToken,
      chatgptAccountId: cred.chatgptAccountId,
      generation: record.generation,
      provenance: "external-replacement",
    };
  }

  if (!forced && earlyRefreshDeferred(refreshGrantFingerprint)) {
    const graceUntilMs = liveBearerUntil(id, record, { failedAtMs: Date.now() });
    if (graceUntilMs > Date.now()) {
      return { accessToken: cred.accessToken, chatgptAccountId: cred.chatgptAccountId, generation: record.generation, graceUntilMs };
    }
  }

  // A forced caller's deadline belongs outside its settlement, which must report the real outcome.
  const awaitShared = <T>(work: Promise<T>): Promise<T> => forced ? work : awaitRefresh(work, callerSignal, wait);
  const existing = refreshLocks.get(refreshGrantFingerprint);
  if (existing) {
    let usable = true;
    if (Date.now() - existing.startedAt > CODEX_REFRESH_FLIGHT_STALE_MS) {
      existing.abort.abort(new CodexCredentialRefreshStaleError());
      // That ends only a wait. If the token was sent already, the result still comes and serves every caller.
      usable = await awaitShared(existing.usable.then(() => true, () => false));
    }
    if (!usable) {
      if (refreshLocks.get(refreshGrantFingerprint) === existing) refreshLocks.delete(refreshGrantFingerprint);
      return await resolveCodexToken(id, forced, callerSignal, retryDepth, wait);
    } else {
      if (id !== existing.ownerId) existing.joiners.add(id);
      let [rotatedAway, refuted] = [false, false];
      const refreshed = await awaitShared(existing.usable).catch((error: unknown) => {
        // It was refused before this account was validated or logged in. This caller may try again after it.
        const known = evidenceOf(error)?.get(id);
        refuted = known !== undefined && !verdictStandsFor(id, known);
        if (refuted) return undefined;
        // The refresh reported its owner's generation. This account shares the grant, not the generation.
        if (id === existing.ownerId || !(error instanceof TokenRefreshError)) throw error;
        // Without a status nothing was refused: it is the stored verdict of the owner. A mismatch is about
        // the owner's workspace. This account's own record decides below.
        if (error.status === undefined) {
          rotatedAway = error.code === "workspace_mismatch";
          return undefined;
        }
        throw withEvidence(new TokenRefreshError(error.reason, error.message, error.status, error.code, record.generation), evidenceOf(error));
      });
      if (!refreshed) {
        if (retryDepth >= MAX_JOINED_REFRESH_RETRIES) throw new CodexCredentialGenerationConflictError();
        // Its refusal can come before it is saved, and until then this account would only find the same refresh again.
        await awaitShared(existing.promise).catch((error: unknown) => { if (callerSignal?.aborted) throw error; });
        const { [id]: own, [existing.ownerId]: owner } = loadCodexAccountRecordStore();
        if (rotatedAway && own?.generation === record.generation && owner && recordGrantFingerprint(owner) !== refreshGrantFingerprint) throw rotatedForAnotherWorkspace(record.generation);
        return resolveCodexToken(id, forced, callerSignal, retryDepth + 1, wait);
      }
      const current = readCodexAccountRecord(id);
      const currentCred = current?.deletedAt == null ? current?.credential : undefined;
      if (currentCred?.sourceAuthPath) return resolveOrcaSourceToken(id, forced);
      // The flight's own commit moved this record. That holds even when upstream returned the
      // bearer a forced caller rejected: the caller compares bearers and will not replay it.
      if (current && currentCred && (
        (refreshed.selfRefreshed && existing.ownerId === id && refreshed.generation === current.generation)
        || refreshed.propagatedAliases?.some(alias => alias.id === id && alias.generation === current.generation)
      )) {
        return {
          accessToken: currentCred.accessToken,
          chatgptAccountId: currentCred.chatgptAccountId,
          generation: current.generation,
          provenance: "joined-lineage",
        };
      }
      // The flight owner already committed this credential, and it is the one stored
      // for this account: adopt the stored state instead of CAS-writing the identical
      // bytes, which would bump the generation a second time and invalidate the
      // affinity handoff the owner performed against generation+1.
      if (current && currentCred && refreshed.credential
        && currentCred.accessToken === refreshed.credential.accessToken
        && currentCred.refreshToken === refreshed.credential.refreshToken) {
        // A forced caller must still not accept the bearer upstream rejected.
        if (!(forced !== undefined && currentCred.accessToken === forced.rejectedAccessToken)) {
          return {
            accessToken: currentCred.accessToken,
            chatgptAccountId: currentCred.chatgptAccountId,
            generation: current.generation,
            // Adopted the stored result of a flight this caller joined: same grant, same
            // lineage. Not a replacement — that distinction is the whole point of #3019.
            //
            // Only `external-replacement` is inherited. The flight's own success is tagged
            // `self-refresh` for the caller that performed the CAS, and copying that here
            // would tell a caller that did no CAS that the credential is its own lineage.
            // Everything this branch adopts is, by definition, a join.
            provenance: refreshed.provenance === "external-replacement" ? "external-replacement" : "joined-lineage",
          };
        }
      }
      // A joined flight can belong to an earlier generation of this grant. A replacement
      // must still be fresh and differ from the rejected bearer before we spend the caller's
      // one replay on it (#2892). Otherwise fall through to refresh. The expired replacement
      // path has no direct regression: it needs a successful join and a different stale
      // credential on disk without a CAS conflict.
      if (
        current && currentCred
        && forcedFenceSuperseded(current.generation, forced)
        && currentCred.expiresAt > Date.now() + leadMs
        && !(forced !== undefined && currentCred.accessToken === forced.rejectedAccessToken)
      ) {
        return {
          accessToken: currentCred.accessToken,
          chatgptAccountId: currentCred.chatgptAccountId,
          generation: current.generation,
          // `forcedFenceSuperseded` is exactly "somebody else moved this credential past
          // the generation I was holding" — a new lineage, entitled to its own budget.
          provenance: "external-replacement",
        };
      }
      if (
        current &&
        currentCred &&
        refreshed.credential &&
        // Provenance: a flight can resolve to a credential from a DIFFERENT grant when
        // the owner's own credential was replaced while it waited for the lock. Adopting
        // that would copy another account's access and refresh tokens onto this one.
        refreshed.resolvedGrantFingerprint === refreshGrantFingerprint &&
        recordGrantFingerprint(current) === refreshGrantFingerprint
      ) {
        // The flight stores its result in every record that may have it, so this one was not eligible.
        // A record replaced during the wait is not ours to overwrite.
        if (current.generation !== record.generation) throw new CodexCredentialGenerationConflictError();
        if (!currentCred.chatgptAccountId || currentCred.chatgptAccountId !== refreshed.credential.chatgptAccountId) {
          // A different workspace cannot adopt the owner's rotated credential, and retrying with
          // a grant the owner already rotated would resend a consumed refresh token upstream.
          if (refreshed.credential.refreshToken !== currentCred.refreshToken) {
            throw rotatedForAnotherWorkspace(current.generation);
          }
        } else if (refreshed.credential.refreshToken !== currentCred.refreshToken) {
          // This record still names a spent grant and its successor is gone. Do not send it again.
          throw new CodexCredentialGenerationConflictError();
        }
      }
      if (retryDepth >= MAX_JOINED_REFRESH_RETRIES) {
        throw new CodexCredentialGenerationConflictError();
      }
      return resolveCodexToken(id, forced, callerSignal, retryDepth + 1, wait);
    }
  }

  if (refreshLocks.size >= MAX_CODEX_REFRESH_FLIGHTS) throw new CodexCredentialRefreshBusyError();

  // Each caller can stop waiting without cancelling the shared exchange (#2892). Only stale-flight eviction ends
  // it, and only while it waits for another process. A request that was sent has its own time limit.
  const abort = new AbortController();
  const joiners = new Set<string>();
  const flight = { ownerId: id, startedAt: Date.now(), abort, joiners } as RefreshFlight;
  const flightHome = getConfigDir();
  const flightEpoch = homeLeaseSnapshot(flightHome).writerEpoch;
  const assertFlightOwner = () => {
    if (flightHome !== getConfigDir() || flightEpoch !== homeLeaseSnapshot(flightHome).writerEpoch) {
      throw new HomeLeaseError("HOME_LEASE_STALE_EPOCH", "The refresh no longer owns this home.");
    }
  };
  const { promise: usable, resolve: resolveUsable, reject: rejectUsable } = Promise.withResolvers<CodexRefreshResult>();
  const exchangeAndStore = async (round = 0): Promise<CodexRefreshResult> => {
    const lockedStore = loadCodexAccountRecordStore();
    const lockedRecord = lockedStore[id];
    const lockedCred = lockedRecord?.deletedAt == null ? lockedRecord?.credential : undefined;
    if (!lockedRecord || !lockedCred) throw new CodexCredentialGenerationConflictError();
    if (lockedCred.sourceAuthPath) return resolveOrcaSourceToken(id, forced);
    const startGeneration = lockedRecord.generation;
    const lockedRefreshGrantFingerprint = recordGrantFingerprint(lockedRecord);
    const reusable = reusableCredential(lockedRecord, cred.chatgptAccountId, leadMs);
    if (lockedRefreshGrantFingerprint !== refreshGrantFingerprint) {
      if (reusable) {
        return {
          accessToken: lockedCred.accessToken,
          chatgptAccountId: lockedCred.chatgptAccountId,
          generation: startGeneration,
          credential: lockedCred,
          // This credential belongs to a DIFFERENT grant than the flight was opened
          // for. Tagging it keeps a joiner from adopting it as its own.
          // It is also somebody else's credential by definition, so a joiner that ends up
          // adopting it must not charge it to this lineage's budget (#3019).
          provenance: "external-replacement",
          ...(lockedRefreshGrantFingerprint !== undefined
            ? { resolvedGrantFingerprint: lockedRefreshGrantFingerprint }
            : {}),
        };
      }
      // An interrupted refresh was finished just now and left a refresh token without an access token.
      if (round > 0 && lockedCred.chatgptAccountId === cred.chatgptAccountId) return await resolveCodexToken(id, forced, undefined, MAX_JOINED_REFRESH_RETRIES);
      throw new CodexCredentialGenerationConflictError();
    }
    // Another process may have learned that the grant is dead while this one waited for the lock.
    const refusedElsewhere = failedGrant(lockedStore, refreshGrantFingerprint, id) ?? terminalVerdict(lockedRecord);
    if (refusedElsewhere) throw refusedGrantError(id, refusedElsewhere, startGeneration);
    // Third fence point: waiting for the lock can take long enough for another
    // writer to replace the credential. Under the lock the stored generation is
    // authoritative, so a superseded forced refresh stops here rather than
    // spending a rotation on a credential nobody rejected.
    const forcedStillTargetsStored = forced !== undefined && !forcedFenceSuperseded(startGeneration, forced);
    if (reusable && !forcedStillTargetsStored) {
      return {
        accessToken: lockedCred.accessToken,
        chatgptAccountId: lockedCred.chatgptAccountId,
        generation: startGeneration,
        credential: lockedCred,
        // The stored credential is fresh and no forced fence still targets it: whoever
        // wrote it, it was not this call. A joiner adopting it inherits that provenance.
        provenance: "external-replacement",
        resolvedGrantFingerprint: refreshGrantFingerprint,
      };
    }
    const sameGrantFreshCredential = findFreshCredentialForGrant(
      lockedStore,
      refreshGrantFingerprint,
      id,
      leadMs,
      forced?.rejectedAccessToken,
      lockedCred.chatgptAccountId,
    );
    if (sameGrantFreshCredential) {
      const saved = await commitWhenUnlocked(() => {
        assertFlightOwner();
        return saveCodexAccountCredentialIfGeneration(id, startGeneration, sameGrantFreshCredential, { fenceWaitMs: 0 });
      }, error => error instanceof CodexCredentialRefreshLockTimeoutError, () => {});
      if (!saved) {
        throw new CodexCredentialGenerationConflictError();
      }
      await followExchange([{ id, generation: startGeneration + 1 }], sameGrantFreshCredential.accessToken);
      return {
        accessToken: sameGrantFreshCredential.accessToken,
        chatgptAccountId: sameGrantFreshCredential.chatgptAccountId,
        generation: startGeneration + 1,
        credential: sameGrantFreshCredential,
        resolvedGrantFingerprint: refreshGrantFingerprint,
        selfRefreshed: true,
        provenance: "self-refresh",
      };
    }
    // Loaded here, because the exchange reads and writes this store.
    const { exchangePoolToken } = await import("./pool-token-exchange");
    let refusal: unknown;
    /** What is left to do is only a save, and nobody has to wait for a busy lock to learn the answer. */
    const refuse = (error: unknown): void => { refusal = error; rejectUsable(error); };
    const exchange = await exchangePoolToken({ id, generation: startGeneration, refreshToken: lockedCred.refreshToken, workspace: lockedCred.chatgptAccountId }, {
      signal: abort.signal, label: poolAccountLogLabel, onRefused: refuse,
      // Asked again right before the request, because the wait for the locks can be long.
      assertDue() {
        const now = loadCodexAccountRecordStore();
        const row = now[id];
        if (!row?.credential || row.generation !== startGeneration) return;
        const dead = failedGrant(now, refreshGrantFingerprint, id) ?? terminalVerdict(row) ?? exhaustedBearer(now, row.credential.accessToken);
        if (dead) throw refusedGrantError(id, dead, startGeneration);
        // The 401 may have been refuted meanwhile. A refresh that is due anyway, or that others wait for, goes on.
        if (forced?.refuted?.() && joiners.size === 0 && row.credential.expiresAt > Date.now() + leadMs) {
          if (refreshLocks.get(refreshGrantFingerprint) === flight) refreshLocks.delete(refreshGrantFingerprint);
          throw new CodexRejectionRefutedError();
        }
      },
      async onOtherWorkspace(refreshToken) {
        // The recovery record has the new grant already. This process has to know all the same that the old one is
        // spent, and that these accounts have no usable token.
        assertFlightOwner();
        const held = keepMismatchedGrant(id, startGeneration, refreshToken, lockedStore, []);
        advanceCodexCredentialMutationEpoch("pool");
        try { updateAccountRecords(() => ({ value: undefined, changed: true, routable: true })); } catch { /* the exchange repeats the save */ }
        await markAccountsForLogin(held);
        const own = held.find(account => account.id === id);
        if (!own) return refuse(new CodexCredentialGenerationConflictError());
        console.warn("[codex-auth] pool refresh " + poolAccountLogLabel(id) + " returned a token for another workspace; sign in to the account again");
        refuse(refusedGrantError(id, { reason: "revoked", code: "workspace_mismatch", failedAtMs: Date.now() }, own.generation));
      },
    });
    assertFlightOwner();
    if (exchange.kind === "other-workspace") throw refusal;
    if (exchange.kind === "changed") {
      // Another process or a login moved the record, or an interrupted refresh was finished just now.
      if (round >= MAX_JOINED_REFRESH_RETRIES) throw new CodexCredentialGenerationConflictError();
      return await exchangeAndStore(round + 1);
    }
    if (exchange.kind === "held") {
      // The token was sent before, with a result that nobody knows. It must not be sent again.
      const failure = usedGrant();
      const recorded = recordRefusedGrant(lockedCred.refreshToken, failure);
      refuse(refusedGrantError(id, failure, startGeneration));
      await recorded;
      throw refusal;
    }
    const updated: CodexAccountCredentials = {
      accessToken: exchange.credential.access,
      refreshToken: exchange.credential.refresh,
      expiresAt: exchange.credential.expires,
      chatgptAccountId: lockedCred.chatgptAccountId,
    };
    // The new token is safe in its recovery record. An account whose entry is not written yet, because the store is
    // busy or its entry cannot be read right now, gets it in this process at once.
    const stored = exchange.stored ? loadCodexAccountRecordStore() : {};
    const waiting = new Map([...exchange.accounts].filter(([account]) => !stored[account]));
    if (waiting.size > 0 && !exchange.stored) console.warn("[codex-auth] the config lock is still busy; a refreshed Codex credential is waiting to be saved");
    if (!exchange.stored || updated.refreshToken !== lockedCred.refreshToken) keepAliasRotation(refreshGrantFingerprint, updated, waiting, withRotatedCredential);
    const current = loadCodexAccountRecordStore();
    const received = [...exchange.accounts.keys()].flatMap(account => {
      const record = current[account];
      return record?.credential?.accessToken === updated.accessToken && record.credential.refreshToken === updated.refreshToken
        ? [{ id: account, generation: record.generation }] : [];
    });
    if (!exchange.stored) await followExchange(received, updated.accessToken);
    const own = received.find(account => account.id === id);
    if (!own) throw new CodexCredentialGenerationConflictError();
    const propagatedAliases = received.filter(account => account !== own);
    if (propagatedAliases.length > 0) {
      console.warn("[codex-auth] rotated refresh grant propagated to " + propagatedAliases.length + " same-grant account record(s)");
    }
    return {
      accessToken: updated.accessToken,
      chatgptAccountId: updated.chatgptAccountId,
      generation: own.generation,
      credential: updated,
      ...(propagatedAliases.length > 0 ? { propagatedAliases } : {}),
      // The grant this flight was OPENED for, not the rotated one it produced: joiners wait on that key.
      resolvedGrantFingerprint: refreshGrantFingerprint,
      selfRefreshed: true,
      provenance: "self-refresh",
    };
  };
  const refreshPromise = exchangeAndStore().finally(() => {
    if (refreshLocks.get(refreshGrantFingerprint) === flight) refreshLocks.delete(refreshGrantFingerprint);
  });
  refreshPromise.then(resolveUsable, rejectUsable);
  flight.promise = refreshPromise;
  flight.usable = usable;
  refreshLocks.set(refreshGrantFingerprint, flight);
  settleBeforeShutdown(refreshPromise);
  // The owner waits under its own cancellation too: the flight it opened is already
  // registered, so a joiner that arrives after this caller walks away still receives
  // the committed result.
  const result = await awaitShared(usable);
  return {
    accessToken: result.accessToken,
    chatgptAccountId: result.chatgptAccountId,
    generation: result.generation,
    // Carry the flight's provenance out to the caller: the owner is the one whose CAS
    // produced this generation, and a forced caller needs that to know whether the new
    // credential descends from the one it was holding.
    ...(result.selfRefreshed !== undefined ? { selfRefreshed: result.selfRefreshed } : {}),
    // Provenance rides out with the rest: a joiner that adopts this result needs the
    // flight's own classification, not a guess made at the adoption site (#3019).
    ...(result.provenance !== undefined ? { provenance: result.provenance } : {}),
    ...(result.propagatedAliases?.length ? { propagatedAliases: result.propagatedAliases } : {}),
    ...(result.resolvedGrantFingerprint !== undefined
      ? { resolvedGrantFingerprint: result.resolvedGrantFingerprint }
      : {}),
  };
}

connectAccountStore({
  load: loadCodexAccountRecordStore, update: updateAccountRecords, isContention: isStoreContention,
  accessTokenGeneration: codexAccessTokenGeneration,
});
