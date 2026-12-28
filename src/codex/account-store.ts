import { readCredentialDocument, type CredentialStoreAccess } from "../local-credentials/store-document";
import { nextDeletedGeneration, normalizePoolStore, poolPublication } from "./account-store-fields";
import { publishCredentialSync } from "../local-credentials/generation";
import { codexAccountFetch } from "./account-egress-runtime";
import { classifyChatgptRefreshFailure, noteChatgptRefreshFailure } from "./chatgpt-refresh-failure";
import { readBoundedResponseBody } from "../lib/bounded-body";
import { extractAccountIdClaims } from "../oauth/chatgpt";
export { classifyChatgptRefreshFailure } from "./chatgpt-refresh-failure";
import { readOrcaAuthSource } from "./orca-auth-source";
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, readFileSync, mkdirSync, openSync, statSync, unlinkSync, writeFileSync } from "node:fs";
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
import { configGenerationFailureReason } from "../config/mutation-lock";
import {
  assertRefreshAdmission, assertWriterEpoch, HomeLeaseError, homeLeaseSnapshot, isWriterSuperseded, WriterFenceBusyError, WriterFenceUnavailableError,
} from "../runtime/home-lease";
import { notifyCodexStoreLoaded } from "../lib/decision-quota-sink";
import { didRunOptionalShutdownHooks } from "../lib/optional-shutdown-hooks";
import { assertNotRealHomeUnderTest } from "../lib/test-home-guard";
import type { CodexAccount, CodexAccountCredentialRecord, CodexAccountCredentials } from "../types";
import { advanceCodexCredentialMutationEpoch } from "./credential-mutation-epoch";
import { isValidCodexAccountId } from "./account-id";
import { codexAccountLogLabel, fallbackCodexAccountLogLabel } from "./account-label";
import type { PoolQuotaWriter } from "./quota-types";
import { CODEX_REFRESH_FLIGHT_CEILING_MS, CODEX_REFRESH_LOCK_STALE_MS } from "./quota-recovery-timing";
import {
  accountEvidence, applyUnsavedChanges, bearerFingerprintFor, carriedRefusals, CodexRejectionRefutedError, connectAccountStore, currentBearerRound, deferEarlyRefresh, earlyRefreshDeferred, evidenceOf, evidenceStands, exhaustedBearer, failValidation, failedGrant, failedGrantForgotten, gatherGrantEvidence, holdMismatchedGrant, keepAliasRotation, keepMismatchedGrant, liftGrantFence, liveBearerUntil,
  recordGrantFingerprint, recoverSameBearer, refreshGrantFingerprintForToken, rememberFailedGrant, rememberServedBearer, stampFailedGrant,
  systemErrorCode, SAME_BEARER_CODE, terminalVerdict, unsavedChangesStored, usedUpBearerRecovered, verdictStandsFor, withEvidence, type AccountEvidence, type RefreshGrantFailure, type ValidationFailure, type RefreshGrantFailureCode, type RejectedBearer, type SameBearerRecovery,
} from "./refresh-grant-state";
import { commitWhenUnlocked, credentialRefreshCallerWaitMs, heldLockContent, renewHeldLock, settleBeforeShutdown } from "./rotated-credential-commit";
import { CODEX_DATA_PLANE_REFRESH_LEAD_MS, issuedTokenExpiresAt } from "./token-expiry";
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

const REFRESH_LOCK_STALE_MS = CODEX_REFRESH_LOCK_STALE_MS;
const REFRESH_LOCK_WAIT_MS = REFRESH_LOCK_STALE_MS + 5_000;
const REFRESH_LOCK_POLL_MS = 50;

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

/**
 * Commit a refreshed credential to its owner AND to any record that is provably an untouched
 * duplicate of the pre-refresh credential (#2892 gap 3).
 *
 * A refresh normally rotates the refresh token, and the owner CAS above changes only the owner's
 * record. A second non-deleted record holding the same grant that is not participating in the
 * flight therefore keeps a refresh token upstream has just rotated away. Its next refresh sends a
 * dead grant, and `invalid_grant` classifies as `revoked` — retiring a healthy account because we
 * rotated its grant and never told it.
 *
 * Eligibility is deliberately narrow, and each condition earns its place:
 *
 * - Same pre-refresh grant fingerprint, access token, AND expiry. Anything else means the alias was
 *   updated concurrently, and repairing only its grant while keeping its own access token would
 *   advance a generation without advancing the access-token JWT. `plan-from-token` reads a higher
 *   generation as proof of a newer JWT (that is how JWT plan claims supersede a WHAM observation),
 *   so that combination lets a stale JWT overwrite an authoritative plan. It would also hand a live
 *   forced-refresh joiner back its own 401-rejected bearer: flights are keyed by grant and do not
 *   record participants, so a scan cannot tell a dormant alias from a joiner, and the recursion's
 *   freshness shortcut does not re-compare against the rejected token.
 * - Same `chatgptAccountId` as the owner. A fingerprint is `sha256` of the refresh token and
 *   carries no identity claim; no invariant here guarantees one grant cannot span two account ids,
 *   so identity is compared rather than assumed.
 *
 * The rotated access token, refresh token, and expiry move together, keeping a generation bump
 * meaning what every fence already assumes. `replacedAt` and the validation metadata survive
 * because the probe-lease settlement check accepts only an intact `G → G+1` lineage.
 *
 * One lock acquisition and one `persist` for the owner and every alias: `persist` writes the whole
 * store, so a second pass would open a window in which some records hold the dead grant.
 *
 * `joiners` are accounts whose callers are waiting on this refresh, with the generation each one
 * held when it joined. A joiner is known to want this credential, so it moves even when its old
 * bearer or expiry differs. Grant, upstream account and generation must still match.
 */
export function commitRefreshedCodexCredentialWithAliases(
  id: string,
  generation: number,
  cred: CodexAccountCredentials,
  options: { joiners?: ReadonlyMap<string, number>; fenceWaitMs?: number; dispatched?: CodexAccountStore } = {},
): { committed: boolean; propagatedAliases: { id: string; generation: number }[] } {
  return withCredentialMutationLockSync(() => {
    const store = loadCodexAccountRecordStore("write");
    const current = store[id];
    if (!current || current.generation !== generation || current.deletedAt != null || !current.credential || current.credential.sourceAuthPath) {
      return { committed: false, propagatedAliases: [] };
    }
    const priorCredential = current.credential;
    const priorFingerprint = recordGrantFingerprint(current);
    const refreshGrantFingerprint = priorCredential.refreshToken === cred.refreshToken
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

    // Each alias carries its OWN committed generation: aliases need not share one, and the plan
    // reconciliation below is generation-fenced, so an id alone would be reconciled at the wrong fence.
    const propagatedAliases: { id: string; generation: number }[] = [];
    const pending = new Map<string, number>();
    // Nothing to propagate when the grant did not actually rotate: the aliases already hold it.
    // An absent owner identity fails closed: two empty strings compare equal but prove nothing about
    // which upstream account either record was meant to use, and a matching bearer snapshot only
    // shows they copied the same token once. Leave those dormant records alone.
    const rotated = priorFingerprint !== undefined
      && priorCredential.refreshToken !== cred.refreshToken
      && !!priorCredential.chatgptAccountId
      && priorCredential.chatgptAccountId === cred.chatgptAccountId;
    if (rotated) {
      const eligible = (aliasId: string, alias: CodexAccountCredentialRecord) => {
        if (aliasId === id || alias.deletedAt != null || !alias.credential || alias.credential.sourceAuthPath) return false;
        if (recordGrantFingerprint(alias) !== priorFingerprint || alias.credential.chatgptAccountId !== priorCredential.chatgptAccountId) return false;
        return options.joiners?.get(aliasId) === alias.generation
          || (alias.credential.accessToken === priorCredential.accessToken && alias.credential.expiresAt === priorCredential.expiresAt);
      };
      for (const [aliasId, alias] of Object.entries(store)) {
        if (!eligible(aliasId, alias)) continue;
        store[aliasId] = rotatedAlias(store, alias, cred, current);
        propagatedAliases.push({ id: aliasId, generation: alias.generation + 1 });
      }
      for (const [aliasId, alias] of Object.entries(options.dispatched ?? {})) {
        if (!store[aliasId] && eligible(aliasId, alias)) pending.set(aliasId, alias.generation);
      }
    }
    persistCredentialMutation(store, options.fenceWaitMs);
    if (rotated) keepAliasRotation(priorFingerprint, cred, pending, rotatedAlias);
    return { committed: true, propagatedAliases };
  });
}

function rotatedAlias(
  store: CodexAccountStore, alias: CodexAccountCredentialRecord, cred: CodexAccountCredentials,
  owner: CodexAccountCredentialRecord = alias,
): CodexAccountCredentialRecord {
  return {
    credential: { ...cred }, generation: alias.generation + 1,
    refreshGrantFingerprint: refreshGrantFingerprintForToken(cred.refreshToken),
    replacedAt: alias.replacedAt, quotaHistoryIdentity: alias.quotaHistoryIdentity,
    ...unchangedAccessTokenGeneration(alias, cred),
    ...preservedValidationMetadata(alias),
    ...carriedRefusals(store, alias, cred, owner),
  };
}

/**
 * Give a refresh's stored credential to accounts that joined it too late for its own commit.
 *
 * Each joiner must still hold `grant` at the generation it joined with, for the same upstream
 * account. Whether another record still stores the credential does not matter: `grant` is spent, so
 * even when the refreshing account has logged in again this copy is the joiner's only live token.
 */
function adoptRefreshedCredentialForJoiners(
  grant: string,
  cred: CodexAccountCredentials,
  joiners: ReadonlyMap<string, number>,
): { id: string; generation: number }[] {
  return withCredentialMutationLockSync(() => {
    const store = loadCodexAccountRecordStore("write");
    const adopted: { id: string; generation: number }[] = [];
    if (!cred.chatgptAccountId) return adopted;
    for (const [id, joinedGeneration] of joiners) {
      const record = store[id];
      if (!record?.credential || record.deletedAt != null || record.credential.sourceAuthPath) continue;
      if (record.generation !== joinedGeneration || recordGrantFingerprint(record) !== grant) continue;
      if (record.credential.chatgptAccountId !== cred.chatgptAccountId) continue;
      // Neither token is new to this record, so it needs a refresh of its own.
      if (record.credential.accessToken === cred.accessToken && record.credential.refreshToken === cred.refreshToken) continue;
      store[id] = rotatedAlias(store, record, cred);
      adopted.push({ id, generation: record.generation + 1 });
    }
    if (adopted.length > 0) persistCredentialMutation(store, 0);
    return adopted;
  });
}

/** Save the new grant of a refresh whose token names another workspace; see {@link holdMismatchedGrant}. */
function commitWorkspaceMismatchGrant(hold: (store: CodexAccountStore) => boolean): void {
  withCredentialMutationLockSync(() => {
    const store = loadCodexAccountRecordStore("write");
    if (hold(store)) persistCredentialMutation(store, 0);
  });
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

const CHATGPT_TOKEN_URL = "https://auth.openai.com/oauth/token";
const CHATGPT_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";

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
  /** Settles when nothing is left to store, copies for late joiners included. */
  promise: Promise<CodexRefreshResult>;
  /** Settles once the refresh itself is stored. Callers it already covers wait only for this. */
  stored: Promise<CodexRefreshResult>;
  startedAt: number;
  abort: AbortController;
  /** Accounts waiting on this flight and the generation each held when it joined. */
  joiners: Map<string, number>;
  /** The grant is spent and its successor is not stored yet, so no other flight may use the grant. */
  committing: boolean;
  /** The commit outlasted its wait budget. New callers fail at once instead of piling up behind it. */
  overdue: boolean;
  /** A failed fence check ends this round of waits, without ending the guarded commit. */
  refusal?: PromiseWithResolvers<never>;
  fenceFailure?: ConfigMutationLockError;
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

function codexRefreshLockPath(lockKey: string): string {
  const digest = createHash("sha256").update(lockKey).digest("hex").slice(0, 32);
  return join(getConfigDir(), `codex-refresh-${digest}.lock`);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise(resolve => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function errCode(err: unknown): string | undefined {
  return err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : undefined;
}

function isRefreshLockStale(path: string): boolean {
  try {
    hardenExistingSecret(path);
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as { acquiredAt?: unknown };
    return typeof parsed.acquiredAt !== "number" || Date.now() - parsed.acquiredAt > REFRESH_LOCK_STALE_MS;
  } catch {
    // The owner creates the file and writes its metadata in two steps, so a live lock is
    // briefly unreadable. Age the file itself instead of calling that window stale, which
    // let a waiter delete a lock whose owner was still inside its critical section.
    try {
      return Date.now() - statSync(path).mtimeMs > REFRESH_LOCK_STALE_MS;
    } catch {
      return false;
    }
  }
}

function releaseCodexRefreshFileLock(path: string, fd: number): void {
  let owned: { dev: bigint; ino: bigint } | null = null;
  try {
    const info = fstatSync(fd, { bigint: true });
    if (info.dev >= 0n && info.ino > 0n) owned = { dev: info.dev, ino: info.ino };
  } catch { /* Unknown descriptor identity never authorizes unlink. */ }
  try {
    withConfigMutationLockSync(() => {
      let current: { dev: bigint; ino: bigint } | null = null;
      try {
        const info = statSync(path, { bigint: true });
        if (info.dev >= 0n && info.ino > 0n) current = { dev: info.dev, ino: info.ino };
      } catch { /* Keep the lock and the callback outcome when the path probe fails. */ }
      if (owned && current && current.dev === owned.dev && current.ino === owned.ino) {
        try { unlinkSync(path); } catch (err) {
          if (errCode(err) !== "ENOENT") throw err;
        }
      }
    });
  } catch (err) {
    // Keep the descriptor alive through comparison/unlink so its inode cannot be recycled.
    // Unavailable coordination leaves the path without masking the completed refresh, and so does
    // a COMMIT that readers held up: the comparison and any unlink had already run.
    if (!(err instanceof ConfigMutationLockError) && !errCode(err)?.startsWith("SQLITE_BUSY")) throw err;
  } finally { closeSync(fd); }
}

export async function withCodexRefreshFileLock<T>(lockKey: string, signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  hardenConfigDir();
  const dir = getConfigDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });

  const path = codexRefreshLockPath(lockKey);
  const deadline = Date.now() + REFRESH_LOCK_WAIT_MS;
  let fd: number | null = null;
  while (fd == null) {
    if (signal.aborted) throw signal.reason;
    try {
      // Serialize only metadata operations, never the async refresh callback. Cooperating
      // contenders cannot reclaim a successor between stale observation and path mutation.
      withConfigMutationLockSync(() => {
        try {
          fd = openSync(path, "wx", 0o600);
          writeFileSync(fd, heldLockContent());
        } catch (err) {
          if (fd != null) {
            const failedFd = fd;
            fd = null;
            try { releaseCodexRefreshFileLock(path, failedFd); } catch { /* Preserve write failure. */ }
            throw err;
          }
          if (errCode(err) !== "EEXIST") throw err;
          if (isRefreshLockStale(path)) {
            try { unlinkSync(path); } catch (unlinkErr) {
              if (errCode(unlinkErr) !== "ENOENT") throw unlinkErr;
            }
          }
        }
      });
    } catch (err) {
      // A failed SQLite commit can follow successful file creation; it still owns an fd.
      if (fd != null) {
        const failedFd = fd;
        fd = null;
        try { releaseCodexRefreshFileLock(path, failedFd); } catch { /* Preserve admission failure. */ }
      }
      if (!(err instanceof ConfigMutationLockError)) throw err;
      if (!(err.cause instanceof WriterFenceBusyError) && configGenerationFailureReason(err) !== "busy") throw err;
    }
    if (fd != null) break;
    if (Date.now() >= deadline) throw new CodexCredentialRefreshLockTimeoutError();
    await sleep(REFRESH_LOCK_POLL_MS, signal);
  }

  const stopRenewing = renewHeldLock(fd, REFRESH_LOCK_STALE_MS / 4);
  try {
    return await fn();
  } finally {
    stopRenewing();
    releaseCodexRefreshFileLock(path, fd);
  }
}

/** False when the token names a workspace other than `expected`; an opaque token names none. */
function bearerFitsWorkspace(accessToken: string, expected: string): boolean {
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
  /** Somebody settles a claim on this refresh's outcome. */
  reportsOutcome?: boolean;
  refuseWait(error: unknown): void;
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
 * The deadline ends this wait only. A commit held up by a busy config lock keeps running, because
 * it holds the only copy of a credential whose predecessor is already spent.
 */
async function awaitRefresh<T>(work: Promise<T>, callerSignal?: AbortSignal, wait: RefreshWait = {}): Promise<T> {
  wait.deadlineAt ??= performance.now() + credentialRefreshCallerWaitMs();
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
  refuseRecoveryWait?: (error: unknown) => void,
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
  const refusal = Promise.withResolvers<never>();
  const completion = resolveCodexToken(
    id,
    {
      rejectedGeneration: options.rejectedGeneration,
      rejectedAccessToken: options.rejectedAccessToken,
      reportsOutcome: options.onSettled !== undefined,
      refuseWait: refuseRecoveryWait ?? refusal.reject,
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
  const result = refuseRecoveryWait ? await completion : await awaitRefresh(Promise.race([completion, refusal.promise]), options.signal);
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
  // A fence refusal ends only this wait. Keep the claim and its lease until the guarded save settles.
  const refusal = Promise.withResolvers<never>();
  const recovery = recoverSameBearer(id, rejected, {
    update: updateAccountRecords,
    isContention: isStoreContention,
    isGrantDead: isTerminalCodexPoolRefreshFailure,
    refresh: (settled, refuted) => {
      onRefreshStarted?.();
      return forceRefreshCodexPoolToken(id, {
        ...rejected, refuted,
        onSettled: outcome => { settled(outcome); return onSettled?.(outcome); },
      }, refusal.reject);
    },
  });
  return awaitRefresh(Promise.race([recovery, refusal.promise]), signal);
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
    // from a replacement home or hide a retained rotation behind grace.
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
  const awaitShared = (owner: RefreshFlight, work: Promise<CodexRefreshResult>) => {
    const refusal = owner.refusal ??= Promise.withResolvers<never>();
    if (forced) {
      // A recovery claim settles on the eventual generation, even if this request is refused.
      refusal.promise.catch(forced.refuseWait);
      return work;
    }
    return awaitRefresh(Promise.race([work, refusal.promise]), callerSignal, wait);
  };
  const existing = refreshLocks.get(refreshGrantFingerprint);
  if (existing) {
    if (!existing.committing && Date.now() - existing.startedAt > CODEX_REFRESH_FLIGHT_STALE_MS) {
      existing.abort.abort(new CodexCredentialRefreshStaleError());
      if (refreshLocks.get(refreshGrantFingerprint) === existing) refreshLocks.delete(refreshGrantFingerprint);
    } else {
      existing.joiners.set(id, record.generation);
      // A caller that settles a recovery claim still needs the real outcome. There is one claim per
      // account, so these cannot accumulate.
      if (existing.overdue && !forced?.reportsOutcome) throw existing.fenceFailure ?? new CodexCredentialRefreshLockTimeoutError();
      let [rotatedAway, refuted] = [false, false];
      let refreshed = await awaitShared(existing, existing.stored).catch((error: unknown) => {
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
        if (refuted) await awaitShared(existing, existing.promise).catch((error: unknown) => { if (callerSignal?.aborted) throw error; });
        const { [id]: own, [existing.ownerId]: owner } = loadCodexAccountRecordStore();
        if (rotatedAway && own?.generation === record.generation && owner && recordGrantFingerprint(owner) !== refreshGrantFingerprint) throw rotatedForAnotherWorkspace(record.generation);
        return resolveCodexToken(id, forced, callerSignal, retryDepth + 1, wait);
      }
      if (id !== existing.ownerId && refreshed.credential && refreshed.resolvedGrantFingerprint === refreshGrantFingerprint
        && !refreshed.propagatedAliases?.some(alias => alias.id === id)) {
        // Joined too late for that write; the flight stores a copy for this account before it ends.
        refreshed = await awaitShared(existing, existing.promise);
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
        // The flight stores its result for every joiner that may have it, so this record was not
        // eligible. A record replaced during the wait is not ours to overwrite.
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

  // Each caller can stop waiting without cancelling a shared exchange or the save
  // its joiners depend on (#2892). Only stale-flight eviction and the flight's own
  // deadline can abort the request. A pending rotated credential keeps its grant lock.
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(CODEX_REFRESH_FLIGHT_CEILING_MS)]);
  const joiners = new Map<string, number>();
  const flight = { ownerId: id, startedAt: Date.now(), abort, joiners, committing: false, overdue: false } as RefreshFlight;
  const flightHome = getConfigDir();
  const flightEpoch = homeLeaseSnapshot(flightHome).writerEpoch;
  const assertFlightOwner = () => {
    if (flightHome !== getConfigDir() || flightEpoch !== homeLeaseSnapshot(flightHome).writerEpoch) {
      throw new HomeLeaseError("HOME_LEASE_STALE_EPOCH", "The refresh no longer owns this home.");
    }
  };
  const commitForFlight = <T>(attempt: () => T, mode: "copy" | "rotated" | "verdict" = "copy"): Promise<T> => {
    flight.committing = true;
    return commitWhenUnlocked(
      () => {
        assertFlightOwner();
        const result = attempt();
        delete flight.fenceFailure;
        // Stored: from this instant new callers may wait for this flight again.
        flight.overdue = false;
        return result;
      },
      error => {
        if (mode === "verdict") return isStoreContention(error);
        if (error instanceof CodexCredentialRefreshLockTimeoutError) return true;
        if (mode !== "rotated" || !(error instanceof ConfigMutationLockError) || !(error.cause instanceof WriterFenceUnavailableError)) return false;
        // The only copy of the successor is in this closure. Keep both grant locks and retry
        // the generation-checked save with backoff. Never issue another token exchange.
        flight.fenceFailure = error;
        flight.refusal?.reject(error);
        delete flight.refusal;
        return true;
      },
      () => { flight.overdue = true; },
    );
  };
  const exchangeAndStore = async (): Promise<CodexRefreshResult> => {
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
      const saved = await commitForFlight(
        () => saveCodexAccountCredentialIfGeneration(id, startGeneration, sameGrantFreshCredential, { fenceWaitMs: 0 }),
      );
      if (!saved) {
        throw new CodexCredentialGenerationConflictError();
      }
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
    const exhausted = exhaustedBearer(lockedStore, lockedCred.accessToken);
    if (exhausted) throw refusedGrantError(id, exhausted, startGeneration);
    // Shutdown has stopped waiting for new refreshes; the stored token is still unspent, so keep it.
    if (didRunOptionalShutdownHooks()) throw new CodexCredentialRefreshBusyError();
    // The 401 may have been refuted during the wait for the lock. A refresh that is due anyway, or that others wait for, goes on.
    if (forced?.refuted?.() && joiners.size === 0 && lockedCred.expiresAt > Date.now() + leadMs) {
      if (refreshLocks.get(refreshGrantFingerprint) === flight) refreshLocks.delete(refreshGrantFingerprint);
      throw new CodexRejectionRefutedError();
    }
    // The fence may have changed since acquiring the grant lock.
    assertRefreshAdmission(flightHome, flightEpoch);
    // An account with its own route (codexAccounts[].egress) refreshes through it, like its requests.
    const res = await codexAccountFetch(id)(CHATGPT_TOKEN_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        client_id: CHATGPT_CLIENT_ID,
        grant_type: "refresh_token",
        refresh_token: lockedCred.refreshToken,
      }),
      signal,
    });
    if (!res.ok) {
      const holders = gatherGrantEvidence(refreshGrantFingerprint);
      const body = await readBoundedResponseBody(res, { signal, maxBytes: 16_384, fatalUtf8: true })
        .catch(() => undefined);
      const failure = classifyChatgptRefreshFailure(res.status, body?.displaySafe ? body.text : "");
      const { reason } = failure;
      noteChatgptRefreshFailure("pool", res.status, failure, poolAccountLogLabel(id));
      const refused = withEvidence(new TokenRefreshError(
        reason, `Codex token refresh failed (${reason}); reauthenticate the account.`, res.status, failure.code, startGeneration,
      ), holders);
      if (reason === "unknown") throw refused;
      // The grant is dead for every account that holds it. If this process dies before the stamp
      // reaches the disk, the next one sends the grant once more; only a record written before the
      // request could close that window.
      const dead: RefreshGrantFailure = { reason, ...(failure.code ? { code: failure.code } : {}), failedAtMs: Date.now() };
      const fence = rememberFailedGrant(refreshGrantFingerprint, dead, holders);
      const stamped = commitForFlight(() => {
        updateAccountRecords(store => ({ value: undefined, changed: stampFailedGrant(store, refreshGrantFingerprint, fence) }));
        failedGrantForgotten(refreshGrantFingerprint);
      }, "verdict");
      // The first attempt has run. Nobody needs to wait for a busy lock to learn the verdict.
      rejectStored(refused);
      await stamped.catch((error: unknown) => {
        console.error(`[codex-auth] a refused refresh grant could not be recorded on disk (${systemErrorCode(error)}); only this process will stop resending it`);
      });
      throw refused;
    }
    const data = (await res.json()) as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown };
    if (!data || typeof data !== "object" || typeof data.access_token !== "string" || !data.access_token.trim()) {
      throw new Error("Codex token refresh response missing access_token");
    }
    const refreshToken = typeof data.refresh_token === "string" && data.refresh_token ? data.refresh_token : lockedCred.refreshToken;
    if (!bearerFitsWorkspace(data.access_token, lockedCred.chatgptAccountId)) {
      let held: { id: string; generation: number }[] = [];
      const hold = (store: CodexAccountStore) => (held = holdMismatchedGrant(store, id, startGeneration, refreshToken)).length > 0;
      await commitForFlight(() => commitWorkspaceMismatchGrant(hold), "rotated").then(() => {
        assertFlightOwner();
        if (held.length) keepMismatchedGrant(id, startGeneration, refreshToken, lockedStore, held, true);
      }, (error: unknown) => {
        // A superseded flight cannot queue its successor under the new home.
        if (isWriterSuperseded(error)) throw error;
        assertFlightOwner();
        // The old grant is spent and the new token is not usable. This process has to know both all the same.
        console.error(`[codex-auth] the grant of a token for another workspace could not be saved (${systemErrorCode(error)}); this process holds it`);
        held = keepMismatchedGrant(id, startGeneration, refreshToken, lockedStore, held);
        advanceCodexCredentialMutationEpoch("pool");
      });
      const own = held.find(account => account.id === id);
      if (!own) throw new CodexCredentialGenerationConflictError();
      // Imported late: that module reads this one.
      const { markAccountNeedsReauth } = await import("./account-runtime-state");
      for (const account of held) markAccountNeedsReauth(account.id, undefined, account.generation);
      console.warn(`[codex-auth] pool refresh ${poolAccountLogLabel(id)} returned a token for another workspace; sign in to the account again`);
      throw refusedGrantError(id, { reason: "revoked", code: "workspace_mismatch", failedAtMs: Date.now() }, own.generation);
    }
    const updated: CodexAccountCredentials = {
      accessToken: data.access_token,
      refreshToken,
      expiresAt: issuedTokenExpiresAt(data.access_token, data.expires_in),
      chatgptAccountId: lockedCred.chatgptAccountId,
    };
    // Commit to the owner and, in the same write, to any record that is still an untouched
    // duplicate of the credential this flight started from (#2892 gap 3). Without this the rotated
    // grant reaches only the owner and live joiners, and a dormant same-grant record is left
    // holding a refresh token upstream has invalidated.
    //
    // The old token is spent, so a busy lock must not end the flight. While it waits, the flight
    // keeps the grant's file lock and map entry, and no other caller sends the spent token.
    const commit = await commitForFlight(
      () => commitRefreshedCodexCredentialWithAliases(id, startGeneration, updated, { joiners, fenceWaitMs: 0, dispatched: lockedStore }),
      "rotated",
    );
    if (!commit.committed) {
      throw new CodexCredentialGenerationConflictError();
    }
    if (commit.propagatedAliases.length > 0) {
      console.warn(`[codex-auth] rotated refresh grant propagated to ${commit.propagatedAliases.length} dormant same-grant account record(s)`);
    }
    return {
      accessToken: updated.accessToken,
      chatgptAccountId: updated.chatgptAccountId,
      generation: startGeneration + 1,
      credential: updated,
      // Aliases that adopted this rotated credential travel on the result so the FLIGHT settles
      // their plans in the same single place as the owner's (#2933). Each carries its own committed
      // generation because the plan note is generation-fenced.
      ...(commit.propagatedAliases.length > 0 ? { propagatedAliases: commit.propagatedAliases } : {}),
      // The grant this flight was OPENED for, not the rotated one it produced. Joiners
      // are waiting on that key, and a successful refresh normally rotates the refresh
      // token — tagging the new grant would make every legitimate joiner look foreign.
      resolvedGrantFingerprint: refreshGrantFingerprint,
      selfRefreshed: true,
      provenance: "self-refresh",
    };
  };
  /**
   * Store the result for callers that joined after the commit.
   *
   * They hold the same spent grant, so the flight keeps owning it, file lock included, until none
   * of them is left. The last check and the removal from the map happen in one turn. With a gap
   * between them, a caller could still join, be served by nobody and keep the spent grant.
   */
  const storeForLateJoiners = async (result: CodexRefreshResult): Promise<CodexRefreshResult> => {
    const { credential } = result;
    const served = new Map<string, number>([[id, result.generation]]);
    for (const alias of result.propagatedAliases ?? []) served.set(alias.id, alias.generation - 1);
    const late: { id: string; generation: number }[] = [];
    while (credential && result.resolvedGrantFingerprint === refreshGrantFingerprint) {
      const waiting = new Map([...joiners].filter(([joiner, generation]) => joiner !== id && served.get(joiner) !== generation));
      if (waiting.size === 0) {
        if (refreshLocks.get(refreshGrantFingerprint) === flight) refreshLocks.delete(refreshGrantFingerprint);
        break;
      }
      for (const [joiner, generation] of waiting) served.set(joiner, generation);
      // Everyone the refresh already covers can go; only the late joiners wait for their copies.
      resolveStored(result);
      let adopted: { id: string; generation: number }[];
      try {
        adopted = await commitForFlight(
          () => adoptRefreshedCredentialForJoiners(refreshGrantFingerprint, credential, waiting),
          result.selfRefreshed ? "rotated" : "copy",
        );
      } catch {
        // The refresh itself is stored; a failed copy must not turn it into a failure.
        console.warn("[codex-auth] a refreshed Codex credential could not be stored for a joined account");
        continue;
      }
      late.push(...adopted);
      for (const alias of adopted) {
        dispatchRefreshGenerationHandoffs(alias.id, alias.generation - 1, alias.generation);
        await notePlanFromRefreshedAccessToken(alias.id, credential.accessToken, alias.generation);
      }
    }
    return late.length > 0 ? { ...result, propagatedAliases: [...result.propagatedAliases ?? [], ...late] } : result;
  };
  /*
   * Plan reconciliation belongs to the FLIGHT, not to whichever caller opened it.
   *
   * The flight outlives its initiating caller by design (gap 2): an aborted owner stops
   * waiting while the shared work still runs and still commits the rotated credential.
   * Reconciling the plan only after the owner's caller-scoped wait therefore dropped it
   * whenever that owner walked away, and a same-account joiner returning through the
   * adopt-stored branch does not reconcile either — so a changed `chatgpt_plan_type`
   * stayed invisible in `codexAccounts[].plan` for the life of the process and skewed
   * plan-selected quota projection. Attaching it to the flight runs it exactly once per
   * committed result, for every waiter, including none.
   */
  const settleStoredResult = async (result: CodexRefreshResult): Promise<void> => {
    // Generation-dependent completion belongs to the flight, not to its initiating
    // request. The owner may stop waiting after a disconnect while this detached work
    // still commits G+1; advance process-local affinities before any waiter observes
    // the result (and even when there are no surviving waiters).
    if (result.selfRefreshed) {
      dispatchRefreshGenerationHandoffs(id, result.generation - 1, result.generation);
      // A propagated alias committed at its OWN generation, so its affinities sit at
      // alias.generation - 1: without this handoff they fail the exact-generation
      // liveness check on the very next request that reads them.
      for (const alias of result.propagatedAliases ?? []) {
        dispatchRefreshGenerationHandoffs(alias.id, alias.generation - 1, alias.generation);
      }
    }
    await notePlanFromRefreshedAccessToken(id, result.accessToken, result.generation);
    // One settlement path for the whole flight: the refreshing account, then any dormant alias that
    // adopted the same rotated JWT. An alias holds the identical access token, so a changed
    // `chatgpt_plan_type` applies to it too, and its cached-token fast path would never reconcile it.
    for (const alias of result.propagatedAliases ?? []) {
      await notePlanFromRefreshedAccessToken(alias.id, result.accessToken, alias.generation);
    }
  };
  const { promise: stored, resolve: resolveStored, reject: rejectStored } = Promise.withResolvers<CodexRefreshResult>();
  const refreshPromise = withCodexRefreshFileLock(refreshGrantFingerprint, signal, async () => {
    const result = await exchangeAndStore();
    await settleStoredResult(result);
    return await storeForLateJoiners(result);
  }).finally(() => {
    if (refreshLocks.get(refreshGrantFingerprint) === flight) refreshLocks.delete(refreshGrantFingerprint);
  });

  refreshPromise.then(resolveStored, rejectStored);
  flight.promise = refreshPromise;
  flight.stored = stored;
  refreshLocks.set(refreshGrantFingerprint, flight);
  settleBeforeShutdown(refreshPromise);
  // The owner waits under its own cancellation too: the flight it opened is already
  // registered, so a joiner that arrives after this caller walks away still receives
  // the committed result.
  const result = await awaitShared(flight, stored);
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
