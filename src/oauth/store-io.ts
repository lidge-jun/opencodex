import { randomUUID } from "node:crypto";
import { chmodSync, constants as fsConstants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile, getConfigDir, hardenConfigDir, hardenExistingSecret, withConfigMutationLockSync } from "../config";
import { atomicWriteFileNoFollowUnclaimed } from "../config/atomic-write";
import { publishAccountSelection } from "../lib/account-selection-events";
import { registerOwnedConfigPath, type OwnedPathRegistration } from "../lib/config-ownership";
import { notifyAuthStoreLoaded } from "../lib/decision-quota-sink";
import { isPassiveRead } from "../lib/passive-read";
import { assertNotRealHomeUnderTest } from "../lib/test-home-guard";
import { MAX_PENDING_OAUTH_MUTATIONS } from "../lib/translator-budget";
import { publishCredentialSync } from "../local-credentials/generation";
import { withCredentialPublicationFenceAsync } from "../local-credentials/publication-fence";
import { readCredentialDocument, type CredentialDocument, type CredentialStoreAccess } from "../local-credentials/store-document";
import { loginOnlyReservations, reservationOwnerGone } from "./store-login-only";
import { isLoginOnlyProviderId } from "../providers/login-only";
import { isAnthropicInstanceId } from "../providers/anthropic-instance-id";
import { holdWriterEpoch, withHomePublicationAuthority } from "../runtime/home-lease";
import { mustNotSend } from "./credential-protocol/blocked";
import { credentialGrant } from "./credential-protocol/grant";
import { isOlderOwnerGone } from "./credential-protocol/older-owner";
import { credentialProviderPolicy } from "./credential-protocol/provider-class";
import { createOAuthFileLock, errorCode, type OAuthFileLockGuard, type OAuthFileLockOptions } from "./refresh-intent";
import { OAuthStoreFields } from "./store-fields";
import {
  anthropicCredentialFingerprint, normalizeAuthStore, normalizeAuthStoreBuffer, type AuthStore,
} from "./store-normalize";
import type { ProviderAccount, ProviderAccountSet } from "./types";
import { usedTokenDigest } from "./used-token-pause";

const OAUTH_MUTATION_WAIT_MS = 30_000;
const AUTH_STORE_LOCK_STALE_MS = 30_000;
/** Must exceed AUTH_STORE_LOCK_STALE_MS so refreshed tokens are never abandoned before stale takeover. */
export const REFRESHED_TOKEN_COMMIT_WAIT_MS = 35_000;

export type OAuthStoreLockOptions = Pick<OAuthFileLockOptions, "waitTimeoutMs" | "now" | "sleep">;

export interface MutationOptions<T> {
  waitMs?: number;
  assertBeforePersist?: () => void;
  scrubLegacyBackup?: (result: T) => readonly string[];
  finalizeResult?: (result: T, store: AuthStore) => void;
  afterPersist?: (result: T) => void;
  withConfigLock?: boolean;
  lock?: OAuthStoreLockOptions;
}

export class OAuthMutationBusyError extends Error {
  readonly code = "oauth_mutation_busy";
  constructor(message = "OAuth mutation queue is busy") {
    super(message);
    this.name = "OAuthMutationBusyError";
  }
}

export function getAuthStorePath(): string {
  return join(getConfigDir(), "auth.json");
}

export function getAuthStoreLockPath(): string {
  return join(getConfigDir(), "auth.store.lock");
}

function readAuthDocument(access: CredentialStoreAccess): CredentialDocument {
  const path = getAuthStorePath();
  hardenConfigDir();
  hardenExistingSecret(path);
  return readCredentialDocument("auth", path, access);
}

export function loadAuthStore(): AuthStore {
  if (isPassiveRead()) {
    try { return peekAuthStore(); } catch { return {}; }
  }
  let store: AuthStore;
  try { store = normalizeAuthStore(readAuthDocument("read").raw).store; }
  catch { store = {}; }
  notifyAuthStoreLoaded(store);
  return store;
}

/** Observe-only auth store read for diagnostics: never chmods or backs up invalid JSON. */
export function peekAuthStore(): AuthStore {
  const path = getAuthStorePath();
  if (!existsSync(path)) return {};
  const snapshot = normalizeAuthStoreBuffer(readFileSync(path));
  return snapshot.kind === "ready" ? snapshot.store : {};
}

function persist(store: AuthStore, document: CredentialDocument, fields: OAuthStoreFields, guard: OAuthFileLockGuard): void {
  const dir = getConfigDir();
  assertNotRealHomeUnderTest(dir);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  else {
    try { chmodSync(dir, 0o700); } catch { /* best-effort on existing dir */ }
  }
  hardenConfigDir();
  const disk = fields.render(store);
  let releaseEpoch: (() => void) | undefined;
  try {
    withHomePublicationAuthority(dir, () => publishCredentialSync(() => atomicWriteFile(getAuthStorePath(), `${JSON.stringify(disk, null, 2)}\n`, undefined, {
      beforeRename: () => {
        if (!guard.isMine()) throw new OAuthMutationBusyError("auth.json was changed by another process meanwhile, try again");
        releaseEpoch = holdWriterEpoch(dir);
      },
      validateBeforeRename: document.validateBeforeRename,
      afterRename: () => { releaseEpoch?.(); },
    })));
  } finally {
    releaseEpoch?.();
  }
  notifyAuthStoreLoaded(store);
}

function directoryEntryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return errorCode(error) !== "ENOENT";
  }
}

/** One-time downgrade backup before overwriting legacy single-credential entries. */
function backupLegacyOnce(): void {
  const path = getAuthStorePath();
  const backup = `${path}.pre-multiauth`;
  if (!existsSync(path) || directoryEntryExists(backup)) return;
  let registration: OwnedPathRegistration;
  try {
    registration = registerOwnedConfigPath(getConfigDir(), backup);
  } catch {
    throw new Error("OAuth store migration deferred: its recovery backup could not be registered for uninstall; retry shortly.");
  }
  if (registration === "full") {
    console.warn("[oauth] Recovery backup skipped: the uninstall ownership manifest is full.");
    return;
  }
  try {
    publishCredentialSync(() => copyFileSync(path, backup, fsConstants.COPYFILE_EXCL));
    try { chmodSync(backup, 0o600); } catch { /* best-effort */ }
  } catch { return; /* best-effort */ }
  if (registration === "unowned") console.warn("[oauth] Recovery backup created, but uninstall ownership registration failed.");
}

function readLegacyBackupEntries(backup: string): Record<string, unknown> {
  if (!lstatSync(backup).isFile()) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(backup, "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? { ...(parsed as Record<string, unknown>) } : {};
  } catch {
    return {};
  }
}

/** Best-effort scrub of deleted providers from the legacy downgrade backup after persist. */
function scrubLegacyBackup(providers: readonly string[]): void {
  const backup = `${getAuthStorePath()}.pre-multiauth`;
  try {
    const remaining = readLegacyBackupEntries(backup);
    for (const provider of providers) delete remaining[provider];
    publishCredentialSync(() => {
      if (Object.keys(remaining).length > 0) atomicWriteFileNoFollowUnclaimed(backup, `${JSON.stringify(remaining, null, 2)}\n`);
      else unlinkSync(backup);
    });
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      console.warn(`[oauth] could not remove deleted credentials from the legacy credential backup: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

const oauthMutationEncoder = new TextEncoder();
let mutationTail: Promise<void> = Promise.resolve();
let pendingMutations = 0;
let mutationCurrentBytes = 0;
let mutationHighWaterBytes = 0;
interface QueuedOAuthMutation { started: boolean; settled: boolean; timeout?: ReturnType<typeof setTimeout>; run(): Promise<void>; }
const mutationWaiters: QueuedOAuthMutation[] = [];
let mutationRunning = false;

export function oauthMutationTailSnapshot(): { currentBytes: number; highWaterBytes: number; active: number } {
  return { currentBytes: mutationCurrentBytes, highWaterBytes: mutationHighWaterBytes, active: pendingMutations };
}

function retainedClosureStringBytes(values: readonly unknown[]): number {
  const visit = (value: unknown): number => {
    if (typeof value === "string") return oauthMutationEncoder.encode(value).byteLength;
    if (Array.isArray(value)) return value.reduce((sum, entry) => sum + visit(entry), 0);
    if (value && typeof value === "object") {
      return Object.entries(value as Record<string, unknown>)
        .reduce((sum, [key, entry]) => sum + oauthMutationEncoder.encode(key).byteLength + visit(entry), 0);
    }
    return 0;
  };
  return values.reduce<number>((sum, value) => sum + visit(value), 0);
}

function drainOAuthMutations(): void {
  if (mutationRunning) return;
  const next = mutationWaiters.shift();
  if (!next) return;
  if (next.settled) { drainOAuthMutations(); return; }
  next.started = true;
  if (next.timeout) clearTimeout(next.timeout);
  mutationRunning = true;
  mutationTail = next.run().finally(() => {
    mutationRunning = false;
    drainOAuthMutations();
  });
}

function serializeMutation<T>(work: () => Promise<T>, retainedValues: readonly unknown[], waitMs = OAUTH_MUTATION_WAIT_MS): Promise<T> {
  if (pendingMutations >= MAX_PENDING_OAUTH_MUTATIONS) return Promise.reject(new OAuthMutationBusyError());
  pendingMutations += 1;
  const retainedBytes = retainedClosureStringBytes(retainedValues);
  mutationCurrentBytes += retainedBytes;
  mutationHighWaterBytes = Math.max(mutationHighWaterBytes, mutationCurrentBytes);
  let resolveResult!: (value: T | PromiseLike<T>) => void;
  let rejectResult!: (reason?: unknown) => void;
  const result = new Promise<T>((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
  const release = () => {
    if (entry.settled) return;
    entry.settled = true;
    pendingMutations -= 1;
    mutationCurrentBytes = Math.max(0, mutationCurrentBytes - retainedBytes);
  };
  const entry: QueuedOAuthMutation = {
    started: false, settled: false,
    async run() {
      try { resolveResult(await work()); }
      catch (error) { rejectResult(error); }
      finally { release(); }
    },
  };
  entry.timeout = setTimeout(() => {
    if (entry.started || entry.settled) return;
    const index = mutationWaiters.indexOf(entry);
    if (index >= 0) mutationWaiters.splice(index, 1);
    release();
    rejectResult(new OAuthMutationBusyError("OAuth mutation queue wait timed out"));
  }, waitMs);
  // Keep short test waits ref'd so timers fire under Windows `bun test --isolate`.
  if (waitMs >= OAUTH_MUTATION_WAIT_MS) entry.timeout.unref?.();
  mutationWaiters.push(entry);
  drainOAuthMutations();
  return result;
}

const accountTokenKey = (provider: string, account: ProviderAccount): string => JSON.stringify([provider, account.id, account.credential.refresh]);
const accountTokenKeys = (store: AuthStore): string[] =>
  Object.entries(store).flatMap(([provider, set]) => set.accounts.map(account => accountTokenKey(provider, account)));

function blockNewUsedTokens(store: AuthStore, known: ReadonlySet<string>): void {
  for (const [provider, set] of Object.entries(store)) {
    const policy = credentialProviderPolicy(provider);
    if (policy.class === "durable") continue;
    for (const account of set.accounts) {
      const { refresh } = account.credential;
      if (refresh === "" || account.usedTokenPause?.token === usedTokenDigest(refresh) || known.has(accountTokenKey(provider, account))) continue;
      if (mustNotSend(credentialGrant(policy.issuer, refresh))) account.usedTokenPause = { token: usedTokenDigest(refresh), at: Date.now() };
    }
  }
}

/** Auth-store lock coordinated through the credential publication fence for safe stale takeover. */
async function lockAuthStore(options?: OAuthStoreLockOptions, purpose: "publish" | "registration" = "publish"): Promise<OAuthFileLockGuard> {
  const alive = new Map<string, number>();
  const guard = await createOAuthFileLock({
    ...options, path: getAuthStoreLockPath(), staleAfterMs: AUTH_STORE_LOCK_STALE_MS,
    // Registration can await a ledger write. Its live owner must finish before takeover.
    mark: purpose === "publish" ? { fenced: 1 } : { registration: 1 },
    async mayRemove(bytes) {
      let content: { pid?: unknown; fenced?: unknown; registration?: unknown } = {};
      try { content = JSON.parse(bytes) ?? {}; } catch { /* half written: its owner had not read the file */ }
      if (content.registration === 1) return reservationOwnerGone(bytes);
      if (content.fenced === 1) return true;
      if ((alive.get(bytes) ?? 0) > performance.now()) return false;
      const gone = isOlderOwnerGone(content);
      if (!gone) alive.set(bytes, performance.now() + 5_000);
      return gone;
    },
  }).acquire();
  try { await withCredentialPublicationFenceAsync(getConfigDir(), async () => {}); }
  catch (error) { guard.release(); throw error; }
  return guard;
}

const { checkRemoval, withLoginOnlyAdmission, reserveLoginOnlyRemoval } = loginOnlyReservations({
  getAccountSet: provider => loadAuthStore()[provider] ?? null,
  lockWriter: () => lockAuthStore(undefined, "registration"),
  busy: () => new OAuthMutationBusyError("An account removal is in progress or its reservation is unavailable."),
});
export { withLoginOnlyAdmission, reserveLoginOnlyRemoval };

export async function waitForAuthStoreWrites(): Promise<void> {
  (await lockAuthStore({ waitTimeoutMs: REFRESHED_TOKEN_COMMIT_WAIT_MS })).release();
}

interface ProviderSelectionSnapshot {
  set: ProviderAccountSet;
  accountId: string;
  revision: string | undefined;
  accountIds: string[];
  credentialRevisions?: Map<string, { fingerprint: string; revision: ProviderAccount["credentialRevision"] }>;
}

function captureProviderSnapshots(store: AuthStore): Map<string, ProviderSelectionSnapshot> {
  return new Map(Object.entries(store).map(([provider, set]) => [provider, {
    set,
    accountId: set.activeAccountId,
    revision: set.selectionRevision,
    accountIds: set.accounts.map(account => account.id),
    credentialRevisions: isAnthropicInstanceId(provider)
      ? new Map(set.accounts.map(account => [account.id, {
          fingerprint: anthropicCredentialFingerprint(account),
          revision: account.credentialRevision && { ...account.credentialRevision },
        }]))
      : undefined,
  }]));
}

function assignAnthropicCredentialRevisions(
  after: ProviderAccountSet,
  before: ProviderSelectionSnapshot | undefined,
  replaced: boolean,
): void {
  for (const account of after.accounts) {
    const previous = before?.credentialRevisions?.get(account.id);
    if (!replaced && previous?.fingerprint === anthropicCredentialFingerprint(account)) {
      account.credentialRevision = previous.revision;
      continue;
    }
    const sequence = (previous?.revision?.sequence ?? 0) + 1;
    if (!Number.isSafeInteger(sequence)) throw new Error("OAuth credential revision exhausted");
    account.credentialRevision = { sequence, id: randomUUID() };
  }
}

function reconcileProviderMutation(
  provider: string,
  before: ProviderSelectionSnapshot | undefined,
  after: ProviderAccountSet | undefined,
  fields: OAuthStoreFields,
): boolean {
  if (!after) {
    if (!before) return false;
    fields.advanceOpaqueSelection(provider, randomUUID());
    return true;
  }
  const replaced = before?.set !== after;
  if (isAnthropicInstanceId(provider)) assignAnthropicCredentialRevisions(after, before, replaced);
  if (before?.revision !== after.selectionRevision) fields.acceptSelection(provider);
  const removed = fields.removedOpaqueAccount(provider)
    || before?.accountIds.some(id => !after.accounts.some(account => account.id === id));
  if (replaced || removed || before?.accountId !== after.activeAccountId) {
    if (replaced || before?.revision === after.selectionRevision) after.selectionRevision = randomUUID();
    if (after.selectionRevision) fields.advanceOpaqueSelection(provider, after.selectionRevision);
  }
  return !before || before.accountId !== after.activeAccountId || before.revision !== after.selectionRevision;
}

export function mutateStore<T>(
  fn: (store: AuthStore) => T | Promise<T>,
  retainedValues: readonly unknown[] = [],
  options?: MutationOptions<T>,
): Promise<T> {
  return mutateAuthDocument(store => fn(store), retainedValues, options);
}

export function mutateAuthDocument<T>(
  fn: (store: AuthStore, fields: OAuthStoreFields) => T | Promise<T>,
  retainedValues: readonly unknown[],
  options?: MutationOptions<T>,
  explicitLogin = false,
): Promise<T> {
  return serializeMutation(async () => {
    const guard = await lockAuthStore(options?.lock);
    try {
      const document = readAuthDocument(explicitLogin ? "login" : "write");
      const fields = new OAuthStoreFields();
      const { store, hadLegacy } = normalizeAuthStore(document.raw, fields);
      notifyAuthStoreLoaded(store);
      if (hadLegacy) backupLegacyOnce();
      const selections = captureProviderSnapshots(store);
      const knownTokens = new Set(accountTokenKeys(store));
      const result = await fn(store, fields);
      blockNewUsedTokens(store, knownTokens);
      const scrubbedProviders = options?.scrubLegacyBackup?.(result) ?? [];
      if (!options?.withConfigLock) options?.assertBeforePersist?.();
      const changedProviders: string[] = [];
      for (const provider of new Set([...selections.keys(), ...Object.keys(store)])) {
        const before = selections.get(provider);
        const after = store[provider];
        if (before && after && isLoginOnlyProviderId(provider) &&
            (before.accountId !== after.activeAccountId || (before.accountIds.length === 1 && after.accounts.length > 1))) {
          await checkRemoval(provider);
        }
        if (reconcileProviderMutation(provider, before, after, fields)) {
          changedProviders.push(provider);
        }
      }
      options?.finalizeResult?.(result, store);
      const publish = () => { if (options?.withConfigLock) options.assertBeforePersist?.(); persist(store, document, fields, guard); };
      if (options?.withConfigLock) withConfigMutationLockSync(publish); else publish();
      if (scrubbedProviders.length > 0) scrubLegacyBackup(scrubbedProviders);
      try { options?.afterPersist?.(result); } catch { /* The authoritative write already committed. */ }
      for (const provider of changedProviders) publishAccountSelection(provider, "oauth");
      return result;
    } finally { guard.release(); }
  }, retainedValues, options?.waitMs);
}
