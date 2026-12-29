/**
 * The files behind OCP1: auth.json, codex-accounts.json and the native Codex login, as one list of
 * rows that can share a refresh token.
 */
import { explicitChatGptAccountId } from "./chatgpt";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  codexTokenLockPath, readCodexAccountFile, recordRefusedGrant, storeExchangedCodexCredentials,
} from "../codex/account-store";
import { resolveCodexHomeDir } from "../codex/home";
import { commitNativeMainExchange, nativeMainAuthPath, readNativeMainExchangeLogin, rejectNativeMainExchange } from "../codex/main-account";
import { withNativeMainExclusiveClaim } from "../codex/native-main-claim";
import { isAnthropicOAuthInstance } from "../providers/anthropic-instance";
import { resolveNativeProfileContext } from "../codex/native-profile-store";
import { CODEX_REFRESH_LOCK_STALE_MS } from "../codex/quota-recovery-timing";
import { getConfigDir, resolveWriteTarget, withConfigMutationLockSync } from "../config";
import { isWriterSuperseded } from "../runtime/home-lease";
import type { CredentialRow, CredentialRowUpdate, CredentialStores } from "./credential-protocol";
import { mustNotSend } from "./credential-protocol/blocked";
import { credentialAccount } from "./credential-account";
import { credentialGrant, credentialIdentity } from "./credential-protocol/grant";
import { acquireCredentialLease, CredentialLeaseBusyError, type CredentialLease } from "./credential-protocol/lease";
import { acquireLegacyLocks, lastingLegacyLock, wasLockAbandoned, type LegacyLockFile, type LegacyLocks } from "./credential-protocol/legacy-locks";
import { CHATGPT_CREDENTIAL_ISSUER, credentialProviderPolicy } from "./credential-protocol/provider-class";
import { credentialRetiredListPath, retireCredentialGrant } from "./credential-protocol/retired";
import { recoverCredentialRecords, retireTokensBehind, settleCredentialRecord, standsBehind, type CredentialRecoverySummary } from "./credential-protocol/recovery";
import { pauseUntilRetry, settleBeforeShutdown } from "./credential-protocol/shutdown";
import { credentialWaits, finishedWithin } from "./credential-protocol/timing";
import { listCredentialRecords, readCredentialRecord, type CredentialRecord, type CredentialStoreName } from "./credential-protocol/wal";
import { fileStamp, settledFileStamp } from "./file-stamp";
import { nousRefreshIntentBlocksReplay, removeNousRefreshIntent } from "./nous";
import { getAuthRefreshIntentLockPath, readOAuthRefreshIntent, removeOAuthRefreshIntent } from "./refresh-intent";
import { mergeRefreshedCredential } from "./merge-refreshed";
import {
  commitExchangedCredentials, credentialGeneration, getAuthStorePath, isReadableAccount, markAccountNeedsReauthIfGeneration,
  normalizeAuthStoreBuffer, setUsedTokenPauses, waitForAuthStoreWrites,
} from "./store";
import type { OAuthCredentials } from "./types";
import type { OcxConfig } from "../types";
import { liftDrainPauses } from "./drain-pauses";

/** Older versions take an OAuth refresh lock over at this age. */
const OAUTH_REFRESH_LOCK_STALE_MS = 120_000;
const NATIVE_CLAIM_WAIT_MS = 30_000;

/** A credential file exists but cannot be understood. Its accounts are not gone, so nothing may be concluded. */
export class CredentialStoreUnreadableError extends Error {
  readonly code = "CREDENTIAL_STORE_UNREADABLE";
  readonly retryable = true;
  constructor(file: string, options?: ErrorOptions) {
    super(file + " cannot be read, so the login was not renewed", options);
    this.name = "CredentialStoreUnreadableError";
  }
}

/** As Codex opens it. It can be a link, which can be replaced as well. */
const nativeLoginPath = (): string => join(resolveCodexHomeDir(), "auth.json");

const identityOf = (issuer: string, account: string | undefined): { identity?: string } =>
  account ? { identity: credentialIdentity(issuer, account) } : {};

const authIdentity = (issuer: string, provider: string, credential: OAuthCredentials): { identity?: string } =>
  identityOf(issuer, credentialAccount(provider, credential));

function nativeLoginIsReadable(): boolean {
  try { return readNativeMainExchangeLogin() !== null; } catch { return false; }
}

const text = (value: unknown, field: string): string | undefined => {
  const found = (value as Record<string, unknown> | null | undefined)?.[field];
  return typeof found === "string" && found !== "" ? found : undefined;
};

/** False also for a file that cannot be reached right now. */
function isGone(path: string): boolean {
  try { return !lstatSync(path, { throwIfNoEntry: false }); } catch { return false; }
}

function readAuthStore() {
  const path = getAuthStorePath();
  try {
    // Not existsSync(): it also says no for a link whose target cannot be reached, and the logins would look removed.
    if (!lstatSync(path, { throwIfNoEntry: false })) return {};
    const snapshot = normalizeAuthStoreBuffer(readFileSync(path));
    if (snapshot.kind === "ready") return snapshot.store;
    // With one directory for OpenCodex and Codex this is Codex's file, and nativeRows reads the login in it. Either path
    // can lead there through a link.
    if (resolveWriteTarget(path) === nativeMainAuthPath() && nativeLoginIsReadable()) return {};
  } catch (cause) { throw new CredentialStoreUnreadableError("auth.json", { cause }); }
  throw new CredentialStoreUnreadableError("auth.json");
}

/** An account in a file that this version leaves out when it reads that file. */
interface UnreadAccount {
  store: CredentialStoreName;
  provider: string;
  /** Undefined if not even that can be told. */
  account?: string;
  grant?: string;
}

/** Accounts of one authority that are damaged or were written by a newer version. They would look logged out. */
function unreadAccounts(issuer: string): UnreadAccount[] {
  const unread: UnreadAccount[] = [];
  const grantOf = (refresh: string | undefined): { grant?: string } => refresh === undefined ? {} : { grant: credentialGrant(issuer, refresh) };
  if (issuer === CHATGPT_CREDENTIAL_ISSUER) {
    for (const [account, refresh] of readCodexFile().unread) unread.push({ store: "codex", provider: "chatgpt", account, ...grantOf(refresh) });
  }
  const store = readAuthStore();
  const path = getAuthStorePath();
  if (Object.keys(store).length === 0 && !lstatSync(path, { throwIfNoEntry: false })) return unread;
  let raw: Record<string, { accounts?: unknown } | null>;
  // The same directory for OpenCodex and Codex, or a file that changed right now.
  try { raw = JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, "")); } catch { return unread; }
  for (const [provider, set] of Object.entries(raw)) {
    const policy = credentialProviderPolicy(provider);
    if (policy.class === "durable" || policy.issuer !== issuer) continue;
    if (set?.accounts !== undefined && !Array.isArray(set.accounts)) unread.push({ store: "auth", provider });
    else if (!Array.isArray(set?.accounts)) {
      if (!store[provider] && text(set, "refresh")) unread.push({ store: "auth", provider, ...grantOf(text(set, "refresh")) });
    } else for (const entry of set.accounts as ({ credential?: unknown } | null)[]) {
      // Each entry on its own: a damaged one can have the ID and the token of a readable one.
      if (isReadableAccount(entry)) continue;
      const account = text(entry, "id");
      unread.push({ store: "auth", provider, ...(account ? { account } : {}), ...grantOf(text(entry?.credential, "refresh")) });
    }
  }
  return unread;
}

function readCodexFile(): ReturnType<typeof readCodexAccountFile> {
  try { return readCodexAccountFile(); }
  catch (cause) { throw new CredentialStoreUnreadableError("codex-accounts.json", { cause }); }
}

function authRows(issuer: string): CredentialRow[] {
  return Object.entries(readAuthStore()).flatMap(([provider, set]) => {
    const policy = credentialProviderPolicy(provider);
    if (policy.class === "durable" || policy.issuer !== issuer) return [];
    return set.accounts.filter(account => account.credential.refresh !== "").map((account): CredentialRow => ({
      store: "auth", provider, account: account.id, ...(account.loginId === undefined ? {} : { loginId: account.loginId }),
      generation: credentialGeneration(account.credential), grant: credentialGrant(issuer, account.credential.refresh),
      refresh: account.credential.refresh, access: account.credential.access, expires: account.credential.expires,
      needsReauth: account.needsReauth === true, needsVerification: account.needsReauthReason === "verify_account", pausedForOlder: account.usedTokenPause !== undefined, ...authIdentity(issuer, provider, account.credential),
    }));
  });
}

function codexRows(issuer: string): CredentialRow[] {
  if (issuer !== CHATGPT_CREDENTIAL_ISSUER) return [];
  return Object.entries(readCodexFile().records).flatMap(([account, record]): CredentialRow[] => {
    const credential = record.credential;
    // A linked account belongs to another program, which refreshes it.
    if (record.deletedAt != null || !credential || credential.sourceAuthPath || !credential.refreshToken) return [];
    return [{
      store: "codex", provider: "chatgpt", account, generation: record.generation,
      grant: credentialGrant(issuer, credential.refreshToken), refresh: credential.refreshToken, access: credential.accessToken,
      expires: credential.expiresAt, ...identityOf(issuer, credential.chatgptAccountId),
      // An unexpired access token may be used after its refresh token was refused, and that is no reason to log in yet.
      needsReauth: (record.lastCodexValidationStatus === "failed" && record.lastCodexValidationTerminal === true)
        || (record.refreshGrantFailedFingerprint !== undefined && record.refreshGrantFailedFingerprint === record.refreshGrantFingerprint),
    }];
  });
}

function nativeRows(issuer: string): CredentialRow[] {
  if (issuer !== CHATGPT_CREDENTIAL_ISSUER) return [];
  let login: ReturnType<typeof readNativeMainExchangeLogin>;
  try { login = readNativeMainExchangeLogin(); }
  catch (cause) { throw new CredentialStoreUnreadableError("the native Codex login", { cause }); }
  if (!login) return [];
  return [{
    store: "native", provider: "chatgpt", account: login.path, generation: login.generation, grant: credentialGrant(issuer, login.refreshToken),
    refresh: login.refreshToken, access: login.accessToken, expires: login.expiresAt, needsReauth: login.rejected,
    ...identityOf(issuer, login.chatgptAccountId),
  }];
}

async function saveAuth(updates: CredentialRowUpdate[]): Promise<void> {
  await commitExchangedCredentials(updates.map(({ row, next, clearMark }) => ({
    provider: row.provider, accountId: row.account, loginId: row.loginId, expectedGeneration: String(row.generation),
    partial: next.partial, clearMark: clearMark === true, needsLogin: next.needsLogin === true,
    credential: (stored: OAuthCredentials): OAuthCredentials | undefined => {
      // The generation does not cover the proof, so it is compared here, in the same write.
      if (authIdentity(credentialProviderPolicy(row.provider).issuer, row.provider, stored).identity !== row.identity) return undefined;
      // Another login can have received this token. Its requests name the workspace of the token, so ours do as well.
      const workspace = credentialProviderPolicy(row.provider).issuer === CHATGPT_CREDENTIAL_ISSUER ? explicitChatGptAccountId(next.access) : undefined;
      const fresh = { ...next.extra, ...(workspace ? { accountId: workspace } : {}), refresh: next.refresh, access: next.access, expires: next.expires } as OAuthCredentials;
      return mergeRefreshedCredential(fresh, stored);
    },
  })));
}

function legacyLockFile(row: CredentialRow): LegacyLockFile {
  if (row.store === "auth") return { path: getAuthRefreshIntentLockPath(row.provider, row.account), staleMs: OAUTH_REFRESH_LOCK_STALE_MS };
  return codexLockFile(row.refresh);
}
const codexLockFile = (refreshToken: string): LegacyLockFile => ({ path: codexTokenLockPath(refreshToken), staleMs: CODEX_REFRESH_LOCK_STALE_MS, perToken: true });

/**
 * Releases before OCP1 left a file when they did not learn the outcome of a refresh. The token it covers
 * may be used up, so it moves to the list of used tokens. The caller holds the refresh lock of the row.
 */
function settleOlderIntent(row: CredentialRow): void {
  if (row.provider === "nous") {
    if (!nousRefreshIntentBlocksReplay(row.refresh)) return;
    retireCredentialGrant(row.grant, null);
    removeNousRefreshIntent(row.refresh);
  } else if (isAnthropicOAuthInstance(row.provider)) {
    const intent = readOAuthRefreshIntent(row.provider, row.account);
    if (!intent) return;
    // cleanupPending: the older release had proof that the token was not used.
    if (!intent.cleanupPending && (intent.uncertain || intent.generation === row.generation)) retireCredentialGrant(row.grant, null);
    removeOAuthRefreshIntent(row.provider, row.account);
  }
}

const STORE_READERS: readonly (readonly [CredentialStoreName, (issuer: string) => CredentialRow[]])[] = [
  ["auth", authRows], ["codex", codexRows], ["native", nativeRows],
];

export interface CredentialStoreOptions {
  nativeClaim?: boolean;
  goesOn?(work: Promise<void>): void;
}

export function credentialStores(options: CredentialStoreOptions = {}): CredentialStores {
  return {
    ...(options.goesOn ? { goesOn: options.goesOn } : {}),
    rows: (issuer, required) => STORE_READERS.flatMap(([store, read]) => {
      try { return read(issuer); }
      catch (error) {
        if (required?.has(store)) throw error;
        return [];
      }
    }),
    async rowsAfterWrites(issuer, required) {
      // A login that was being stored did not see the record yet, and is in the file once its lock is free. A later
      // one sees the record and is blocked for older versions by the write that stores it (blockNewUsedTokens).
      try { await waitForAuthStoreWrites(); } catch { throw new CredentialLeaseBusyError(); }
      return this.rows(issuer, required);
    },
    ownerStamp: () => fileStamp(nativeLoginPath()),
    settledOwnerStamp: signal => settledFileStamp(nativeLoginPath(), { signal }),
    assertReadable(issuer, grant) {
      if (unreadAccounts(issuer).some(entry => entry.grant === grant)) throw new CredentialStoreUnreadableError("an account with the same token");
    },
    hides: (issuer, grant, targets) => unreadAccounts(issuer).some(entry => entry.grant === grant || targets.some(target =>
      target.store === entry.store && target.provider === entry.provider && (entry.account === undefined || target.account === entry.account))),
    reachable: target => target.store !== "native" || isGone(target.account) || target.account === nativeMainAuthPath(),
    writable: row => row.store !== "native" || options.nativeClaim === true,
    async save(store: CredentialStoreName, updates: CredentialRowUpdate[]): Promise<void> {
      if (store === "auth") return await saveAuth(updates);
      if (store === "codex") {
        await storeExchangedCodexCredentials(updates.map(({ row, next }) => ({
          id: row.account, expectedGeneration: row.generation as number, refreshToken: next.refresh, accessToken: next.access, expiresAt: next.expires,
          ...(next.needsLogin ? { needsLogin: true } : {}),
        })));
        return;
      }
      if (!options.nativeClaim) throw new Error("the native login cannot be written without its claim");
      for (const { row, next } of updates) {
        commitNativeMainExchange(String(row.generation), { refreshToken: next.refresh, accessToken: next.access, expiresAt: next.expires });
      }
    },
    async mark(row) {
      if (row.store === "auth") return await markAccountNeedsReauthIfGeneration(row.provider, row.account, String(row.generation));
      if (row.store === "codex") return await recordRefusedGrant(row.refresh);
      rejectNativeMainExchange({ path: row.account, refreshToken: row.refresh });
      return true;
    },
    async lockLegacy(issuer, rows, grant, options) {
      // A pool account can get a ChatGPT token at any time, so its lock is taken even if none has it now.
      const chatgpt = issuer === CHATGPT_CREDENTIAL_ISSUER ? rows.filter(row => row.grant === grant).slice(0, 1).map(row => codexLockFile(row.refresh)) : [];
      const locks = await acquireLegacyLocks([...rows.map(legacyLockFile), ...chatgpt], { grant, ...options });
      let abandoned: Set<string>;
      try {
        for (const row of rows) if (row.store === "auth") settleOlderIntent(row);
        abandoned = new Set(rows.map(row => legacyLockFile(row)).filter(file => !file.perToken && wasLockAbandoned(file.path)).map(file => file.path));
      } catch (error) {
        // Goes on in the background: which locks must stay is known only once the list of used tokens can be read.
        const freeing = releaseLegacyLocks(locks, issuer, rows, grant);
        settleBeforeShutdown(freeing);
        await finishedWithin(freeing, credentialWaits().saveWaitMs);
        throw error;
      }
      const exposed = (): CredentialRow[] => abandoned.size === 0 ? [] : authRows(issuer).filter(row => !row.pausedForOlder && abandoned.has(legacyLockFile(row).path));
      return {
        // With the account paused, an older process that removes our lock stops once it has its own. Other accounts
        // are not paused, because an older process that starts now would fail instead of waiting for the new token.
        prepare: () => pauseForOlder(exposed()),
        beforeSend() {
          if (exposed().length > 0) throw new CredentialLeaseBusyError();
          // Checked last: an older process that had the lock before the pause was stored may have read the row.
          locks.beforeSend();
        },
        release: () => releaseLegacyLocks(locks, issuer, rows, grant),
      };
    },
  };
}

/** Also a row for which the token of a vendor CLI was sent. An older version would go on to that token. */
const isBlocked = (row: CredentialRow): boolean => mustNotSend(row.grant)
  || listCredentialRecords().some(read => read.kind === "record" && standsBehind(read.record, row));

/** Accounts whose pause for older versions does not match their token. */
const wronglyPaused = (rows: CredentialRow[]): CredentialRow[] => rows.filter(row => row.store === "auth" && row.pausedForOlder !== isBlocked(row));

/** Changes the pause of each row. */
const pauseForOlder = async (rows: CredentialRow[]): Promise<void> => {
  if (rows.length > 0) await setUsedTokenPauses(rows.map(row => ({ provider: row.provider, accountId: row.account, generation: String(row.generation), paused: row.pausedForOlder !== true })));
};

/**
 * The caller still has the lease of the token. The locks stay until every row whose token must not be sent is
 * blocked for older versions as well, however long that takes. Never rejects.
 */
async function releaseLegacyLocks(locks: LegacyLocks, issuer: string, rows: CredentialRow[], grant: string, before: LegacyLockFile[] = []): Promise<void> {
  const held = new Set(rows.map(row => legacyLockFile(row).path));
  let lasting: LegacyLockFile[] = [];
  let superseded = false;
  let released = false;
  for (let delay = 25; ; delay = Math.min(delay * 2, 1_000)) {
    try {
      const read = readCredentialRecord(grant);
      if (read.kind === "record") retireTokensBehind(read.record, readableStores(), getConfigDir());
      lasting = tokenLocksToKeep(issuer, rows, grant, before);
      await locks.makeLasting(lasting);
      const wrong = superseded ? [] : wronglyPaused(readableAuthRows(issuer).filter(row => row.grant === grant || held.has(legacyLockFile(row).path)));
      if (wrong.length === 0) {
        const giveBack = (): void => {
          const keep = tokenLocksToKeep(issuer, rows, grant, before).map(file => file.path);
          if (keep.some(path => !lasting.some(file => file.path === path))) return;
          locks.release(new Set(keep));
          released = true;
        };
        // A pool login is stored under the configuration lock, so none can come between this look and the release. A
        // process that lost the home does not get that lock again, and the new owner sees the record. A token that may
        // be sent needs no lasting lock.
        if (issuer === CHATGPT_CREDENTIAL_ISSUER && !superseded && mustNotSend(grant)) withConfigMutationLockSync(giveBack); else giveBack();
        if (released) return;
      } else await pauseForOlder(wrong);
    } catch (error) {
      // Only the end of the configuration transaction failed, and nothing was written in it.
      if (released) return;
      // The next owner of this home stores the pause when it starts.
      if (isWriterSuperseded(error)) superseded = true;
    }
    await pauseUntilRetry(delay, true);
  }
}

/** An older version cannot read a damaged file either. This one settles the record before it uses a login of it. */
const readableStores = (): CredentialStores => { const stores = credentialStores(); return { ...stores, rows: issuer => stores.rows(issuer) }; };

function readableAuthRows(issuer: string): CredentialRow[] {
  try { return authRows(issuer); } catch { return []; }
}

/**
 * Locks named after the token, for as long as a Codex login holds it, one that came while it was used included.
 * before: the lasting lock that was there already.
 */
function tokenLocksToKeep(issuer: string, rows: CredentialRow[], grant: string, before: LegacyLockFile[]): LegacyLockFile[] {
  if (!mustNotSend(grant)) return [];
  const files = STORE_READERS.filter(([store]) => store !== "auth").flatMap(([store, read]) => {
    // Nobody knows what an unreadable file holds now, so what it held before counts.
    const locksOf = (found: CredentialRow[]): LegacyLockFile[] => found.filter(row => row.grant === grant).map(legacyLockFile);
    try { return locksOf(read(issuer)); } catch { return [...locksOf(rows.filter(row => row.store === store)), ...before]; }
  });
  return files.slice(0, 1);
}

/** Every stored token that must not be sent is blocked for older versions, and nothing else is. A file that cannot be read stops only its own blocks. */
export async function blockUsedTokens(): Promise<void> {
  const home = getConfigDir();
  if (!existsSync(home)) return;
  const locks = readdirSync(home).filter(name => /^codex-refresh-[0-9a-f]{32}\.lock$/.test(name)).map(name => join(home, name))
    .flatMap(path => { const grant = lastingLegacyLock(path); return grant === undefined ? [] : [{ path, grant }]; });
  let auth: ReturnType<typeof readAuthStore> = {};
  try { auth = readAuthStore(); } catch { /* the next start tries again */ }
  // A process that ended right before its record was written leaves a pause and nothing else.
  const paused = Object.values(auth).some(set => set.accounts.some(account => account.usedTokenPause !== undefined));
  if (!paused && locks.length === 0 && !existsSync(credentialRetiredListPath()) && listCredentialRecords().length === 0) return;
  const issuers = new Set([CHATGPT_CREDENTIAL_ISSUER, ...Object.keys(auth).map(provider => credentialProviderPolicy(provider).issuer)]);
  const wrong = new Map<string, string>();
  for (const issuer of issuers) for (const row of readableStores().rows(issuer)) {
    const right = row.store === "auth" ? row.pausedForOlder === isBlocked(row) : !mustNotSend(row.grant) || lastingLegacyLock(legacyLockFile(row).path) !== undefined;
    if (!right) wrong.set(row.grant, issuer);
  }
  // A lock whose token is gone or allowed again. Taking and releasing it is all that is needed.
  for (const { path, grant } of locks) {
    if (!mustNotSend(grant) || !codexRowsAt(path)) wrong.set(grant, CHATGPT_CREDENTIAL_ISSUER);
  }
  await Promise.all([...wrong].map(async ([grant, issuer]) => {
    // Whoever has the lease works on the token and leaves things right by itself.
    const lease = await acquireCredentialLease(grant, { waitMs: 0 }).catch(() => undefined);
    if (!lease) return;
    const work = correctBlock(issuer, grant, locks.find(lock => lock.grant === grant)?.path, lease);
    settleBeforeShutdown(work);
    await finishedWithin(work, credentialWaits().saveWaitMs);
  }));
}

/** A login that cannot be read now may still hold the token. */
const codexRowsAt = (path: string): boolean => [codexRows, nativeRows].some(read => {
  try { return read(CHATGPT_CREDENTIAL_ISSUER).some(row => legacyLockFile(row).path === path); } catch { return true; }
});

/** Release alone sets every block of a token right and repeats that until it is done. */
async function correctBlock(issuer: string, grant: string, lasting: string | undefined, lease: CredentialLease): Promise<void> {
  const files = lasting ? [{ path: lasting, staleMs: CODEX_REFRESH_LOCK_STALE_MS, perToken: true }] : [];
  try {
    const locks = await acquireLegacyLocks(files, { grant, waitMs: 0 });
    await releaseLegacyLocks(locks, issuer, [], grant, files);
  } catch { /* the file changed meanwhile; the next start looks again */ }
  finally { lease.release(); }
}
const blockUsedTokensQuietly = (): Promise<void> => blockUsedTokens().catch(() => { /* a file could not be read; the next start tries again */ });

/**
 * Work with the native login while its claim is held. Normally the claim is free again when the answer comes. If
 * a save is late, the answer does not wait for it, but the claim does, because the save writes that login too.
 */
export function withNativeStores<T>(codexHome: string, work: (stores: CredentialStores) => Promise<T>, options: { waitMs: number; signal?: AbortSignal }): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const claimed = withNativeMainExclusiveClaim(resolveNativeProfileContext({ codexHome }), async () => {
      const open = new Set<Promise<void>>();
      const goesOn = (part: Promise<void>): void => {
        open.add(part);
        const ended = (): void => { open.delete(part); };
        part.then(ended, ended);
      };
      const answer = work(credentialStores({ nativeClaim: true, goesOn }));
      await answer.catch(() => undefined);
      if (open.size > 0) answer.then(resolve, reject);
      while (open.size > 0) await Promise.allSettled([...open]);
      return await answer;
    }, options);
    settleBeforeShutdown(claimed);
    claimed.then(resolve, reject);
  });
}

const withNativeClaim = <T>(work: (stores: CredentialStores) => Promise<T>, signal?: AbortSignal): Promise<T> =>
  withNativeStores(resolveCodexHomeDir(), work, { waitMs: NATIVE_CLAIM_WAIT_MS, signal });

/** Records that only a caller with the native claim can finish. */
const awaitsNativeClaim = (grant?: string): boolean => listCredentialRecords().some(read => read.kind === "record"
  && (grant === undefined || read.record.baseGrant === grant) && read.record.state === "rotated"
  && read.record.targets.some(target => target.store === "native"));

/**
 * Run one exchange with the stores of its authority. The claim on the native login comes before every
 * other lock, so it is taken up front when that login holds the token.
 */
export async function withCredentialStores<T>(
  issuer: string, refreshToken: string, work: (stores: CredentialStores) => Promise<T>, signal?: AbortSignal,
): Promise<T> {
  const grant = credentialGrant(issuer, refreshToken);
  // Also when an older exchange that produced this token still has to save it to the native login.
  const nativeWaits = listCredentialRecords().some(read => read.kind === "record" && read.record.state === "rotated" && read.record.next
    && credentialGrant(read.record.issuer, read.record.next.refresh) === grant && read.record.targets.some(target => target.store === "native"));
  if (nativeWaits || credentialStores().rows(issuer).some(row => row.store === "native" && row.grant === grant)) return await withNativeClaim(work, signal);
  const result = await work(credentialStores());
  // The native login received the used token meanwhile. A failure here leaves the record for the next start.
  if (issuer === CHATGPT_CREDENTIAL_ISSUER && awaitsNativeClaim(grant)) {
    await withNativeClaim(stores => recoverCredentialRecords(stores)).catch(() => undefined);
  }
  return result;
}

/** Settle one record now if nobody works on its token. Otherwise the next start does it. */
export async function finishCredentialRecord(grant: string, applies: (record: CredentialRecord) => boolean = () => true): Promise<void> {
  try {
    const lease = await acquireCredentialLease(grant, { waitMs: 0 });
    try {
      const read = readCredentialRecord(grant);
      if (read.kind === "record" && applies(read.record)) await settleCredentialRecord(read.record, credentialStores());
    } finally { lease.release(); }
  } catch { /* busy */ }
}

/**
 * Begin startup recovery without waiting for it, because startServer is synchronous. A refresh that comes
 * first waits for the lease of its token and finishes that record itself, so no request needs the result.
 */
export function startCredentialRecovery(config: OcxConfig): void {
  settleBeforeShutdown(liftDrainPauses(config).catch(() => { console.warn("[oauth] a pause that a downgrade added could not be lifted, resume the account by hand"); }));
  let none = false;
  // An unreadable folder stops the refreshes that need it, never the server. The recovery below reports it.
  try { none = listCredentialRecords().length === 0; } catch { /* reported below */ }
  if (none) return settleBeforeShutdown(blockUsedTokensQuietly());
  const recovery = recoverStoredCredentials().then(({ settled, held, blocked, busy }) => {
    console.info("[oauth] interrupted login refreshes: " + settled + " finished, " + held + " need a new login, "
      + blocked + " unreadable, " + busy + " busy" + (held + blocked > 0 ? " (see 'ocx doctor')" : ""));
  }).catch(() => { console.warn("[oauth] interrupted login refreshes could not be read, run 'ocx doctor'"); });
  settleBeforeShutdown(recovery);
}

/** A login was stored. Records and pauses that waited for it are done. A failure leaves them for the next start. */
export async function settleAfterLogin(provider: string): Promise<void> {
  try {
    await recoverCredentialRecords(credentialStores(), undefined, credentialProviderPolicy(provider).issuer);
    await liftDrainPauses();
  } catch { /* the login itself succeeded */ }
  await blockUsedTokensQuietly();
}

/** Startup: finish every interrupted exchange, with the native claim only when a record needs it. */
export async function recoverStoredCredentials(): Promise<CredentialRecoverySummary> {
  try { return await recoverEveryRecord(); } finally { await blockUsedTokensQuietly(); }
}

async function recoverEveryRecord(): Promise<CredentialRecoverySummary> {
  const summary = await recoverCredentialRecords(credentialStores());
  if (!awaitsNativeClaim()) return summary;
  try {
    const second = await withNativeClaim(stores => recoverCredentialRecords(stores));
    return { ...second, settled: second.settled + summary.settled };
  } catch { return { ...summary, busy: summary.busy + 1 }; }
}
