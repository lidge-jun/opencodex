/**
 * OCP1: the only way this process sends a refresh token.
 *
 * A refresh token usually works once. Losing the answer loses the login, and sending the token twice
 * can make the provider revoke it. exchangeCredential therefore takes an exclusive lease on the token,
 * writes down that it is about to send it, sends it once, and writes down the new token before anything
 * else happens. Steps 2 to 9 of the protocol are marked below. Step 1, engine ownership, follows with
 * the unit that adds a second engine.
 */
import { randomUUID } from "node:crypto";
import { getConfigDir } from "../../config";
import { assertRefreshAdmission, HomeLeaseError, homeLeaseSnapshot, isWriterSuperseded, WriterFenceBusyError } from "../../runtime/home-lease";
import { CredentialNotSentError, classifyExchangeFailure, CredentialForeignResultError, CredentialNotDurableError, CredentialUnusableAccessError, foreignRefreshToken } from "./exchange";
import { credentialGrant } from "./grant";
import { acquireCredentialLease, CREDENTIAL_LEASE_WAIT_MS, CredentialLeaseBusyError } from "./lease";
import type { CredentialProviderPolicy } from "./provider-class";
import { credentialRecordStores, credentialRecordTarget, nextGrantOf, releaseCredentialLocks, retireTokensBehind, settleCredentialRecord, standsBehind } from "./recovery";
import { isCredentialGrantRetired, retireCredentialGrant } from "./retired";
import { credentialShutdownStarted, pauseUntilRetry, settleBeforeShutdown } from "./shutdown";
import { countRefreshServerError } from "./stats";
import { rowsOfLogin, type CredentialRow, type CredentialStores, type OlderVersionLocks } from "./targets";
import { credentialWaits, CREDENTIAL_SEND_TIMEOUT_MS, finishedWithin } from "./timing";
import {
  createCredentialRecord, deleteCredentialRecord, listCredentialRecords, readCredentialRecord, replaceCredentialRecord,
  type CredentialRecord, type CredentialRecordNext, type CredentialStoreName,
} from "./wal";

export { rowsOfLogin } from "./targets";
export type { CredentialRow, CredentialRowUpdate, CredentialStores } from "./targets";
export type { CredentialRecordNext } from "./wal";

const RETRY_MIN_MS = 25;
const RETRY_MAX_MS = 1_000;
const SHUTDOWN_RETRY_MS = 100;

/** The record of this token cannot be read, so nobody knows whether it was used. */
export class CredentialRecordBlockedError extends Error {
  readonly code = "CREDENTIAL_RECORD_BLOCKED";
  readonly retryable = true;
  constructor() {
    super("the recovery record of this login cannot be read, run 'ocx doctor'");
    this.name = "CredentialRecordBlockedError";
  }
}

/** The process is stopping. The stored token is unused, so the next start can refresh it. */
export class CredentialShutdownError extends Error {
  readonly code = "CREDENTIAL_SHUTDOWN";
  readonly retryable = true;
  constructor() {
    super("the login was not renewed, because OpenCodex is stopping");
    this.name = "CredentialShutdownError";
  }
}

export interface CredentialExchangeAttempt {
  /** Ends after the protocol's own time limit. A client that leaves never ends it. */
  readonly signal: AbortSignal;
  /**
   * Report the new refresh token as soon as the answer is parsed, before any other request. Resolves
   * when the token is on disk.
   */
  rotated(next: CredentialRecordNext): Promise<void>;
}

export interface CredentialExchangeRequest {
  policy: CredentialProviderPolicy;
  /** The token that is really sent, which may come from a vendor CLI. */
  refreshToken: string;
  stores: CredentialStores;
  /**
   * Rows that receive the result, chosen under the lease. An empty answer means that the stored login
   * changed. May throw to stop, for example for a paused account.
   */
  select(rows: CredentialRow[]): CredentialRow[];
  send(attempt: CredentialExchangeAttempt): Promise<CredentialRecordNext>;
  /** Ends the wait for the locks. Has no effect once the token is sent. */
  signal?: AbortSignal;
  /** Set by a login that has no account row yet. */
  origin?: "cli" | "import";
  /** The caller has another token to try and marks the account itself. */
  deferMark?: boolean;
  /** Ask for a new login in one row instead of the way of its store. Undefined: use that one. False: the mark is missing. */
  mark?(row: CredentialRow): Promise<boolean> | undefined;
  /**
   * The store of the accounts keeps a refused token from being sent, and allows it again after a login or a validation.
   * holders are all logins with the token, also those of other accounts. It is not asked when one cannot be read.
   */
  mayTryAgain?(error: unknown, holders: readonly CredentialRow[]): boolean;
  /** Runs right before the request leaves. */
  onDispatch?(): void;
  /** Runs when the refresh token of an answer without a usable access token is in the record, before the rows are written. */
  onUnusableAccess?(next: CredentialRecordNext): Promise<void>;
  saveWaitMs?: number;
  home?: string;
}

export type CredentialExchangeResult =
  /**
   * stored is false when the save outlasted its wait. It then goes on in the background, and durable
   * settles when it ends and the locks are free. durable never rejects.
   */
  | { kind: "exchanged"; credential: CredentialRecordNext; stored: boolean; durable: Promise<void> }
  /** Somebody else changed the stored login. Read it again. */
  | { kind: "changed" }
  /** This token was already used or its outcome is unknown. It must not be sent. */
  | { kind: "held" };

/**
 * An older exchange that produced this token must reach all its accounts before the token is spent. A login
 * in another CODEX_HOME cannot be reached from here. It does not hold up this one: once that home is used, its
 * record follows the used tokens to the current one (lentCredential in recovery.ts).
 */
async function finishEarlierExchange(stores: CredentialStores, grant: string, home: string): Promise<void> {
  for (const listed of listCredentialRecords(home)) {
    if (listed.kind !== "record" || listed.record.baseGrant === grant) continue;
    if (listed.record.state !== "rotated" || nextGrantOf(listed.record) !== grant) continue;
    // Its rows wait for the check that comes with this exchange.
    if (listed.record.next?.unverified) continue;
    // Only tried: this caller already holds a lease, and waiting for a second one could deadlock.
    const lease = await acquireCredentialLease(listed.record.baseGrant, { waitMs: 0, home });
    try {
      const read = readCredentialRecord(listed.record.baseGrant, home);
      if (read.kind !== "record" || !read.record.targets.every(target => stores.reachable?.(target) ?? true)) continue;
      if (await settleCredentialRecord(read.record, stores, home) === "settled") continue;
      // Its readable rows have the result. An entry that cannot be read follows the used tokens later, like another home.
      if (stores.hides?.(read.record.issuer, read.record.baseGrant, read.record.targets)) continue;
      const left = readCredentialRecord(listed.record.baseGrant, home);
      // Still unsaved somewhere, for example in the native login without its claim. Without a target no row waits for
      // it: that is a login in progress, and it can only go on with this token.
      if (left.kind === "record" && left.record.state === "rotated" && left.record.targets.length > 0) throw new CredentialLeaseBusyError();
    } catch (cause) {
      throw cause instanceof CredentialLeaseBusyError ? cause : new CredentialLeaseBusyError();
    } finally { lease.release(); }
  }
}

/**
 * The token of a vendor CLI may have been sent for one of these rows, with a result that nobody knows. Settling
 * that record retires the token of the row as well (retireTokensBehind), so this must come before its use. Only
 * tried: this caller already holds a lease, and maybe lock files that the owner of the other lease waits for.
 */
async function settleRecordsAbout(rows: CredentialRow[], stores: CredentialStores, home: string): Promise<void> {
  for (const listed of listCredentialRecords(home)) {
    if (listed.kind !== "record" || !rows.some(row => standsBehind(listed.record, row))) continue;
    const lease = await acquireCredentialLease(listed.record.baseGrant, { waitMs: 0, home });
    try {
      const read = readCredentialRecord(listed.record.baseGrant, home);
      if (read.kind === "record") await settleCredentialRecord(read.record, stores, home);
    } finally { lease.release(); }
  }
}

/** A login in a file that cannot be read now would miss the result, so nothing is sent until every file can be read. */
const EVERY_STORE: ReadonlySet<CredentialStoreName> = new Set(["auth", "codex", "native"]);

const rowKey = (row: CredentialRow): string => JSON.stringify([row.store, row.provider, row.account]);

interface CredentialReservation {
  /** free: nobody else works on this token, and it may be sent. */
  state: "free" | "changed" | "held";
  /** Runs before the rows are read for the last time. If it rejects, nothing is sent. */
  prepare(): Promise<void>;
  /** Checks these rows, the last ones read, right before the record is written. False: they changed. May throw. */
  beforeSend(rows: CredentialRow[]): boolean;
  release(): Promise<void>;
}

/** Steps 2 and 3: take every lock for this token and finish what an interrupted exchange left. */
async function reserveCredential(
  issuer: string, grant: string, stores: CredentialStores, chosen: () => CredentialRow[], signal: AbortSignal | undefined, home: string,
): Promise<CredentialReservation> {
  // Step 2: the lease, then the locks that older versions respect, within one time limit.
  const deadline = performance.now() + CREDENTIAL_LEASE_WAIT_MS;
  const lease = await acquireCredentialLease(grant, { signal, home });
  let legacy: OlderVersionLocks | undefined;
  let releasing: Promise<void> | undefined;
  let locked = new Set<string>();
  const holders = (rows: CredentialRow[]): CredentialRow[] => rows.filter(row => row.grant === grant);
  const prepare = async (): Promise<void> => { await legacy?.prepare(); };
  const beforeSend = (rows: CredentialRow[]): boolean => {
    stores.assertReadable?.(issuer, grant);
    legacy?.beforeSend();
    return holders(rows).every(row => locked.has(rowKey(row)));
  };
  const release = (): Promise<void> => releasing ??= releaseCredentialLocks(stores, legacy, lease);
  try {
    // First, because it can store this token in further rows, and those need a lock as well.
    await finishEarlierExchange(stores, grant, home);
    // Whoever works on such a record now holds the lock files below, so the wait for them is the wait for it too.
    await settleRecordsAbout(holders(stores.rows(issuer, EVERY_STORE)), stores, home).catch((error: unknown) => {
      if (!(error instanceof CredentialLeaseBusyError)) throw error;
    });
    // An older version locks the account or the token of the row that it refreshes. So every row with this token
    // is locked, also one that will not receive the result because nothing proves that it is the same account.
    const rows = [...new Map([...chosen(), ...holders(stores.rows(issuer, EVERY_STORE))].map(row => [rowKey(row), row])).values()];
    legacy = await stores.lockLegacy?.(issuer, rows, grant, { waitMs: Math.max(0, deadline - performance.now()), signal });
    locked = new Set(rows.map(rowKey));

    // Step 3: finish an interrupted exchange of this token. It is never sent again.
    await settleRecordsAbout(holders(rows), stores, home);
    const earlier = readCredentialRecord(grant, home);
    if (earlier.kind === "blocked") throw new CredentialRecordBlockedError();
    if (earlier.kind === "record") {
      return { state: await settleCredentialRecord(earlier.record, stores, home) === "settled" ? "changed" : "held", prepare, beforeSend, release };
    }
    return { state: "free", prepare, beforeSend, release };
  } catch (error) {
    await finishedWithin(release(), credentialWaits().saveWaitMs);
    throw error;
  }
}

export interface OwnerRefreshRequest {
  policy: CredentialProviderPolicy;
  refreshToken: string;
  stores: CredentialStores;
  /** The login whose owner sends the token. */
  owner(rows: CredentialRow[]): CredentialRow | undefined;
  signal?: AbortSignal;
  saveWaitMs?: number;
  home?: string;
}

/**
 * Let the owner of a login, the Codex CLI, send its refresh token. OpenCodex asks for that request, so it is
 * recorded like its own: the token is never asked for again after an outcome that nobody knows, and a new one
 * also reaches the other rows of the same account.
 */
export function whileOwnerRefreshes<T>(
  request: OwnerRefreshRequest, work: (assertCurrent: () => void) => Promise<T>,
): Promise<{ kind: "done"; value: T } | { kind: "changed" } | { kind: "held" }> {
  const refresh = runOwnerRefresh(request, work);
  settleBeforeShutdown(refresh);
  return refresh;
}

async function runOwnerRefresh<T>(
  request: OwnerRefreshRequest, work: (assertCurrent: () => void) => Promise<T>,
): Promise<{ kind: "done"; value: T } | { kind: "changed" } | { kind: "held" }> {
  const { policy, stores, owner } = request;
  const home = request.home ?? getConfigDir();
  const grant = credentialGrant(policy.issuer, request.refreshToken);
  const { writerEpoch } = homeLeaseSnapshot(home);
  // Before any lock is taken, and again right before the token is sent.
  await waitForAdmission(home, writerEpoch, request.signal);
  const sameLogin = (rows: CredentialRow[]): CredentialRow[] => {
    const own = owner(rows);
    return own?.grant !== grant ? [] : rowsOfLogin(rows, own, grant);
  };
  const saveWaitMs = request.saveWaitMs ?? credentialWaits().saveWaitMs;
  const { state, prepare, beforeSend, release } = await reserveCredential(policy.issuer, grant, stores, () => sameLogin(stores.rows(policy.issuer, EVERY_STORE)), request.signal, home);
  let keepLocks = false;
  const store = async (result: CredentialRecord): Promise<void> => {
    keepLocks = true;
    // The owner's own login already holds the new token, so it is not lost while the record cannot be written.
    await finishedWithin(saveResult({ record: result, recorded: false, safeWithoutRecord: true, stores, home, saveWaitMs, release }), saveWaitMs);
  };
  try {
    if (state !== "free") return { kind: state };
    await prepare();
    const stamp = stores.settledOwnerStamp ? await stores.settledOwnerStamp(request.signal) : stores.ownerStamp?.();
    const rows = stores.rows(policy.issuer, EVERY_STORE);
    const targets = sameLogin(rows);
    if (targets.length === 0) return { kind: "changed" };
    if (isCredentialGrantRetired(grant, home)) return { kind: "held" };
    request.signal?.throwIfAborted();
    if (credentialShutdownStarted()) throw new CredentialShutdownError();
    const record: CredentialRecord = {
      v: 1, state: "dispatched", attempt: randomUUID(), engine: "ts", epoch: 0, issuer: policy.issuer, baseGrant: grant,
      startedAt: Date.now(), targets: targets.map(row => credentialRecordTarget(row, grant)), next: null,
    };
    if (!beforeSend(rows)) return { kind: "changed" };
    if (!await openRecord(record, stores, rows => beforeSend(rows) && holdsAll(sameLogin(rows), targets), request.signal, home, writerEpoch)) return { kind: "changed" };

    // The owner reads its login itself, so its file must not have changed at all until the owner has read it. The
    // token alone would not show a login that came and went meanwhile.
    const isCurrent = (): boolean => stores.ownerStamp?.() === stamp && owner(stores.rows(policy.issuer, new Set(["native"])))?.grant === grant;
    const assertCurrent = (): void => { if (!isCurrent()) throw new CredentialNotSentError("the login changed before its refresh"); };
    const outcome = await work(assertCurrent).then(value => ({ value }), (error: unknown) => ({ error }));
    if ("error" in outcome && classifyExchangeFailure(outcome.error, policy).kind === "not-sent") {
      // First, because a login that replaced this one meanwhile is then no result of it.
      deleteCredentialRecord(grant, home);
      if (!isCurrent()) return { kind: "changed" };
      throw outcome.error;
    }
    const now = owner(stores.rows(policy.issuer, new Set(["native"])));
    const before = owner(targets)!;
    if (now?.grant !== grant && (!now || now.identity !== before.identity)) {
      // Logged out, or another account. It says nothing about the token that the old one had.
      await store(record);
      if ("error" in outcome) throw outcome.error;
      return { kind: "done", value: outcome.value };
    }
    if (now && now.grant !== grant) {
      // Whatever the owner answered, its login holds the new token.
      const rotated: CredentialRecord = { ...record, state: "rotated",
        next: { refresh: now.refresh, access: now.access, expires: now.expires, partial: now.access === "" } };
      await store(rotated);
      return "value" in outcome ? { kind: "done", value: outcome.value } : { kind: "changed" };
    }
    if ("value" in outcome) {
      // Another stored access token proves a finished refresh that kept the refresh token, and the other rows get it as
      // well. Without that the answer can be the old login after a request that failed, so the record stays and nobody
      // asks for this token again.
      if (now && now.access !== before.access) {
        if (now.access === "") deleteCredentialRecord(grant, home);
        else await store({ ...record, state: "rotated", next: { refresh: now.refresh, access: now.access, expires: now.expires, partial: false } });
      }
      return { kind: "done", value: outcome.value };
    }
    const failure = classifyExchangeFailure(outcome.error, policy);
    if (failure.kind !== "uncertain") {
      if (failure.terminal) retireCredentialGrant(grant, null, home);
      deleteCredentialRecord(grant, home);
    }
    throw outcome.error;
  } finally { if (!keepLocks) await finishedWithin(release(), saveWaitMs); }
}

const isUsableCredential = ({ refresh, access, expires }: CredentialRecordNext): boolean =>
  typeof refresh === "string" && refresh !== "" && typeof access === "string" && access !== "" && Number.isFinite(expires);

/** The same logins as before: not paused, removed or replaced while the record was written. */
const holdsAll = (rows: CredentialRow[], targets: CredentialRow[]): boolean => targets.every(target =>
  rows.some(row => rowKey(row) === rowKey(target) && row.loginId === target.loginId && row.generation === target.generation && row.identity === target.identity));

/** A process that may not write to this home must not use up a token of it. */
function admitRefresh(home: string, writerEpoch: number | null): void {
  try { assertRefreshAdmission(home, writerEpoch); }
  catch (error) { throw error instanceof WriterFenceBusyError ? new CredentialLeaseBusyError() : error; }
}

/** Another process can hold the check for a moment. Nothing is sent yet, so the refresh waits like for any other lock. */
async function waitForAdmission(home: string, writerEpoch: number | null, signal: AbortSignal | undefined): Promise<void> {
  const deadline = performance.now() + CREDENTIAL_LEASE_WAIT_MS;
  for (;;) {
    try { return assertRefreshAdmission(home, writerEpoch); }
    catch (error) {
      if (!(error instanceof WriterFenceBusyError)) throw error;
      if (performance.now() >= deadline) throw new CredentialLeaseBusyError();
    }
    signal?.throwIfAborted();
    await pauseUntilRetry(RETRY_MIN_MS);
  }
}

/**
 * Step 5: nothing is sent unless this record is on disk. From then on every new login with this token is stopped by
 * the record, so the rows are read once more for one that came just before it. If this fails, nothing was sent.
 */
async function openRecord(record: CredentialRecord, stores: CredentialStores, beforeSend: CredentialReservation["beforeSend"],
  signal: AbortSignal | undefined, home: string, writerEpoch: number | null): Promise<boolean> {
  createCredentialRecord(record, home);
  let ready = false;
  try {
    const rows = stores.rowsAfterWrites ? await stores.rowsAfterWrites(record.issuer, EVERY_STORE) : stores.rows(record.issuer, EVERY_STORE);
    signal?.throwIfAborted();
    if (credentialShutdownStarted()) throw new CredentialShutdownError();
    if (!beforeSend(rows)) return false;
    admitRefresh(home, writerEpoch);
    return ready = true;
  } finally { if (!ready) deleteCredentialRecord(record.baseGrant, home); }
}

interface ResultSave {
  record: CredentialRecord;
  /** The record on disk has this state already. */
  recorded: boolean;
  /** Another durable place has the new token too. */
  safeWithoutRecord: boolean;
  stores: CredentialStores;
  home: string;
  saveWaitMs: number;
  release(): Promise<void>;
}

/**
 * Store a result in every row, however long that takes. The locks stay held until then, so nobody sends the
 * old token meanwhile. Never rejects.
 */
function saveResult(save: ResultSave): Promise<void> {
  const saving = saveUntilStored(save).finally(save.release);
  settleBeforeShutdown(saving);
  save.stores.goesOn?.(saving);
  return saving;
}

async function saveUntilStored({ record, stores, home, saveWaitMs, ...save }: ResultSave): Promise<void> {
  let { recorded } = save;
  // One store is one atomic write, so its rows can hold the token instead of the record. No row gets an unverified one.
  const mayGoAhead = save.safeWithoutRecord || record.next?.unverified !== true && new Set(record.targets.map(target => target.store)).size === 1;
  const until = performance.now() + saveWaitMs;
  for (let delay = RETRY_MIN_MS; ; delay = Math.min(delay * 2, RETRY_MAX_MS)) {
    try {
      if (!recorded) {
        try { replaceCredentialRecord(record, home); recorded = true; }
        catch (error) { if (!mayGoAhead) throw error; }
      }
      // The stores belong to the home that is active now, except for the native login. The record waits for the next
      // start in its own home.
      if (home !== getConfigDir() && record.targets.some(target => target.store !== "native")) throw new HomeLeaseError("HOME_LEASE_STALE_EPOCH", "The refresh no longer owns this home.");
      // Held without its record: some login cannot be read or proven, and only this process has the new token.
      if (await settleCredentialRecord(record, stores, home) === "settled" || recorded || save.safeWithoutRecord) return;
    } catch (error) {
      // The new token is safe for the process that took over this home. Without a record this process may be
      // the only place that has it.
      if ((recorded || save.safeWithoutRecord) && isWriterSuperseded(error)) return;
    }
    // Shutdown leaves only seconds, so the pauses stay short for them.
    await pauseUntilRetry(credentialShutdownStarted() ? Math.min(delay, SHUTDOWN_RETRY_MS) : delay,
      (recorded || save.safeWithoutRecord) && performance.now() >= until);
  }
}

export function exchangeCredential(request: CredentialExchangeRequest): Promise<CredentialExchangeResult> {
  const exchange = runExchange(request);
  settleBeforeShutdown(exchange);
  return exchange;
}

async function runExchange(request: CredentialExchangeRequest): Promise<CredentialExchangeResult> {
  const { policy, stores, signal } = request;
  const home = request.home ?? getConfigDir();
  const grant = credentialGrant(policy.issuer, request.refreshToken);
  const { writerEpoch } = homeLeaseSnapshot(home);
  // Before any lock is taken, and again right before the token is sent.
  await waitForAdmission(home, writerEpoch, request.signal);
  const saveWaitMs = request.saveWaitMs ?? credentialWaits().saveWaitMs;
  const { state, prepare, beforeSend, release } = await reserveCredential(
    policy.issuer, grant, stores, () => request.select(stores.rows(policy.issuer, EVERY_STORE)), signal, home);
  let keepLocks = false;
  try {
    if (state !== "free") return { kind: state };
    await prepare();

    // Step 4: the stored rows decide, not what the caller read before it waited.
    const rows = stores.rows(policy.issuer, EVERY_STORE);
    const targets = request.select(rows);
    if (targets.length === 0 && request.origin === undefined) return { kind: "changed" };
    // The native login appeared after the caller decided that it needs no claim.
    if (stores.writable && !targets.every(row => stores.writable!(row))) return { kind: "changed" };
    if (isCredentialGrantRetired(grant, home)) return { kind: "held" };
    signal?.throwIfAborted();
    if (credentialShutdownStarted()) throw new CredentialShutdownError();

    let record: CredentialRecord = {
      v: 1, state: "dispatched", attempt: randomUUID(), engine: "ts", epoch: 0, issuer: policy.issuer, baseGrant: grant,
      startedAt: Date.now(), targets: targets.map(row => credentialRecordTarget(row, grant)),
      ...(targets.length === 0 && request.origin ? { origin: request.origin } : {}), next: null,
    };
    if (!beforeSend(rows)) return { kind: "changed" };
    if (!await openRecord(record, stores, rows => beforeSend(rows) && holdsAll(request.select(rows), targets), request.signal, home, writerEpoch)) return { kind: "changed" };

    let recorded = true;
    const storeInBackground = (): Promise<void> => {
      keepLocks = true;
      return saveResult({ record, recorded, safeWithoutRecord: false, stores, home, saveWaitMs, release });
    };

    let unchanged = false;
    // Step 7: the new token is on disk before anything else happens.
    const rotated = async (next: CredentialRecordNext, complete = false): Promise<void> => {
      if (!complete && next.partial && credentialGrant(policy.issuer, next.refresh) === grant) {
        // No new token. The old one stays valid only if the rest of the answer is complete, so until then the record
        // keeps saying that nobody knows.
        unchanged = true;
        return;
      }
      record = { ...record, state: "rotated", next: next.partial ? { ...next, access: "", expires: 0 } : next };
      recorded = false;
      const until = performance.now() + saveWaitMs;
      for (let delay = RETRY_MIN_MS; ; delay = Math.min(delay * 2, RETRY_MAX_MS)) {
        try { replaceCredentialRecord(record, home); recorded = true; return; }
        catch { if (!next.partial) return; }
        if (performance.now() >= until) throw new CredentialNotDurableError();
        await pauseUntilRetry(delay);
      }
    };

    // Step 6: one send. Its time limit is the only thing that can end it.
    let credential: CredentialRecordNext;
    try {
      request.onDispatch?.();
      credential = await request.send({ signal: AbortSignal.timeout(CREDENTIAL_SEND_TIMEOUT_MS), rotated: next => rotated(next) });
      // No store takes such a credential, so its save would be repeated without end.
      if (!isUsableCredential(credential)) throw new Error("the provider answered without a usable access token");
    } catch (error) {
      if (error instanceof CredentialForeignResultError) {
        const answered = foreignRefreshToken(error);
        record = { ...record, state: "unknown", next: answered && credentialGrant(policy.issuer, answered) !== grant
          ? { refresh: answered, access: "", expires: 0, partial: true } : null };
        replaceCredentialRecord(record, home);
        retireTokensBehind(record, stores, home);
        try {
          retireCredentialGrant(grant, null, home);
          await markSentRows(record, stores);
        } catch { /* the record blocks the token, and the next refresh asks for the login */ }
        throw error;
      }
      if (error instanceof CredentialUnusableAccessError) {
        const refresh = record.next?.refresh ?? request.refreshToken;
        // Not left unknown: the provider said which refresh token is valid now.
        await rotated({ refresh, access: "", expires: 0, partial: true, needsLogin: true }, true);
        await request.onUnusableAccess?.(record.next!);
        await finishedWithin(storeInBackground(), saveWaitMs);
        throw error;
      }
      if (record.state !== "rotated" && unchanged) {
        // The provider answered, so not even a refusal of a later request proves anything about the token.
        record = { ...record, state: "unknown", next: null };
        replaceCredentialRecord(record, home);
        retireTokensBehind(record, stores, home);
        throw error;
      }
      if (record.state === "rotated") {
        // The exchange succeeded and a later step failed. Keep the new token for the next refresh.
        await finishedWithin(storeInBackground(), saveWaitMs);
        throw error;
      }
      await endFailedExchange(request, record, error, home);
      throw error;
    }
    await rotated({ ...credential, partial: false });

    // Steps 8 and 9: store the result everywhere, delete the record, release the locks.
    const durable = storeInBackground();
    const stored = await finishedWithin(durable, saveWaitMs);
    return { kind: "exchanged", credential: { ...credential, partial: false }, stored, durable };
  } finally {
    if (!keepLocks) await finishedWithin(release(), saveWaitMs);
  }
}

/** Every row for which the token was sent has to ask for a login. False: a mark is missing, which can happen without an error. */
async function markSentRows(record: CredentialRecord, stores: CredentialStores, mark?: CredentialExchangeRequest["mark"]): Promise<boolean> {
  const open = () => stores.rows(record.issuer, credentialRecordStores(record))
    .filter(row => (row.grant === record.baseGrant || standsBehind(record, row)) && row.needsReauth !== true);
  // Its own way of marking can leave a row as it is, for example one that was validated since the refusal.
  const answered = new Set<string>();
  for (const row of open()) {
    const own = mark?.(row);
    if (own === undefined) await stores.mark(row);
    else if (await own) answered.add(rowKey(row));
  }
  return open().every(row => answered.has(rowKey(row)));
}

/** All logins with this token. Undefined when a file or an entry that can hold it cannot be read. */
function readableHolders({ issuer, baseGrant }: CredentialRecord, stores: CredentialStores): CredentialRow[] | undefined {
  try {
    stores.assertReadable?.(issuer, baseGrant);
    return stores.rows(issuer, EVERY_STORE).filter(row => row.grant === baseGrant);
  } catch { return undefined; }
}

/** The provider did not return a new token. Decides whether the old one may ever be sent again. */
async function endFailedExchange(request: CredentialExchangeRequest, record: CredentialRecord, error: unknown, home: string): Promise<void> {
  const { stores } = request;
  const failure = classifyExchangeFailure(error, request.policy);
  if (failure.kind === "uncertain") {
    if (failure.status !== undefined && failure.status >= 500) {
      countRefreshServerError(record.baseGrant, record.targets[0]?.provider ?? record.issuer, home);
    }
    retireTokensBehind(record, stores, home);
    return;
  }
  if (failure.terminal) {
    // Without the mark only the record explains why the login stopped.
    if (!request.deferMark && !await markSentRows(record, stores, request.mark)) return;
    const holders = request.mayTryAgain && readableHolders(record, stores);
    if (!holders || !request.mayTryAgain!(error, holders)) retireCredentialGrant(record.baseGrant, null, home);
  }
  deleteCredentialRecord(record.baseGrant, home);
}
