/**
 * Finish what a record describes (OCP1, 5.4).
 *
 * The driver, the next refresh of the same token and the startup all end an exchange through
 * settleCredentialRecord, so an interrupted exchange and an uninterrupted one follow the same rules.
 */
import { getConfigDir } from "../../config";
import { credentialGrant, credentialIdentity } from "./grant";
import { acquireCredentialLease, CredentialLeaseBusyError, type CredentialLease } from "./lease";
import { credentialProviderPolicy } from "./provider-class";
import { credentialGrantSuccessor, isCredentialGrantRetired, retireCredentialGrant } from "./retired";
import { settleBeforeShutdown } from "./shutdown";
import { countLoginAfterServerError } from "./stats";
import { credentialWaits, finishedWithin } from "./timing";
import { awaitsResult, credentialTargetState, identitiesOfRecord, mayDeleteCredentialRecord, type CredentialRow, type CredentialRowUpdate, type CredentialStores, type CredentialTargetState, type OlderVersionLocks } from "./targets";
import {
  deleteCredentialRecord, listCredentialRecords, readCredentialRecord, replaceCredentialRecord,
  type CredentialRecord, type CredentialRecordNext, type CredentialRecordTarget, type CredentialStoreName,
} from "./wal";

const STORE_ORDER: readonly CredentialStoreName[] = ["auth", "codex", "native"];

export function credentialRecordTarget(row: CredentialRow, baseGrant: string): CredentialRecordTarget {
  return { store: row.store, provider: row.provider, account: row.account,
    ...(row.loginId === undefined ? {} : { loginId: row.loginId }), baseGen: row.generation,
    ...(row.grant === baseGrant ? {} : { heldGrant: row.grant }),
    ...(row.identity === undefined ? {} : { identity: row.identity }),
    ...(row.needsReauth === true ? { marked: true } : {}) };
}

export function nextGrantOf(record: CredentialRecord): string | null {
  return record.next ? credentialGrant(record.issuer, record.next.refresh) : null;
}

/**
 * A provider can answer with the credential that is stored already. Its save changes nothing, so no generation shows it.
 * What the answer says about a login still has to be stored. drain.mjs repeats this in holdsAnswer().
 */
function holds(row: CredentialRow, next: CredentialRecordNext, clearMark: boolean): boolean {
  // A pool account gets a new generation with its request for a login, and the native login has no such mark.
  if (next.needsLogin && (row.store === "codex" || row.store === "auth" && row.needsReauth !== true)) return false;
  if (!next.needsLogin && clearMark && !next.partial && row.store === "auth" && row.needsReauth === true && !row.needsVerification) return false;
  // The native login stores no expiry, and keeps its existing access token when the answer carries none.
  return row.refresh === next.refresh && (row.access === next.access || row.store === "native" && next.access === "")
    && (row.store === "native" || row.expires === next.expires);
}

const rowOf = (rows: readonly CredentialRow[], target: Pick<CredentialRecordTarget, "store" | "provider" | "account">): CredentialRow | undefined =>
  rows.find(entry => entry.store === target.store && entry.provider === target.provider && entry.account === target.account);

/** The account that a Claude answer proved. Other answers were checked before, or name none. */
function answeredIdentity({ issuer, next }: CredentialRecord): string | undefined {
  const uuid = issuer === credentialProviderPolicy("anthropic").issuer
    ? (next?.extra?.anthropicIdentity as { accountUuid?: unknown } | undefined)?.accountUuid : undefined;
  return typeof uuid === "string" ? credentialIdentity(issuer, uuid) : undefined;
}

/** Targets with the row each of them has now. */
function inspect(record: CredentialRecord, rows: readonly CredentialRow[]) {
  const answered = record.state === "rotated" ? answeredIdentity(record) : undefined;
  const next = record.state === "rotated" ? nextGrantOf(record) : null;
  return record.targets.map(target => {
    const row = rowOf(rows, target);
    let state = credentialTargetState(target, row, record.baseGrant, next);
    // The recorded account counts also when the row does not show one any more.
    if (awaitsResult(state) && answered !== undefined && [row!.identity, target.identity].some(known => known !== undefined && known !== answered)) state = "unproven";
    return { row, clearMark: target.marked === true, state: state === "base" && next === record.baseGrant && holds(row!, record.next!, target.marked === true) ? "applied" as const : state };
  });
}

/** The stores that must be readable before anything about this record is decided. */
export function credentialRecordStores(record: CredentialRecord): ReadonlySet<CredentialStoreName> {
  return new Set(record.targets.map(target => target.store));
}

const unsaved = (entry: { state: CredentialTargetState }): boolean => awaitsResult(entry.state);

async function saveByStore(stores: CredentialStores, updates: CredentialRowUpdate[]): Promise<void> {
  for (const store of STORE_ORDER) {
    const batch = updates.filter(update => update.row.store === store);
    if (batch.length > 0) await stores.save(store, batch);
  }
}

/**
 * The result was used up before every target had it. A target of the same record and identity that
 * already moved on can lend its current credential. Nothing else may be written.
 */
function lentCredential(record: CredentialRecord, spentNext: string, rows: readonly CredentialRow[], home: string) {
  const current = credentialGrantSuccessor(spentNext, home);
  if (current === null) return undefined;
  return inspect(record, rows).map(entry => entry.row).find(row => row?.identity !== undefined && row.grant === current);
}

/**
 * Nobody knows how this exchange ended, but the vendor's own login has moved on to another token. That is the
 * proven new token for the other rows of the same account (OCP1, 5.6).
 */
function vendorSuccessor(record: CredentialRecord, rows: readonly CredentialRow[], home: string): CredentialRecord | undefined {
  const targets = inspect(record, rows);
  const vendor = targets.find(entry => entry.row?.store === "native")?.row;
  if (record.state === "rotated" || !vendor || vendor.identity === undefined || vendor.grant === record.baseGrant) return undefined;
  if (!targets.some(entry => entry.state === "base" && entry.row!.identity === vendor.identity) || isCredentialGrantRetired(vendor.grant, home)) return undefined;
  return { ...record, state: "rotated", next: { refresh: vendor.refresh, access: vendor.access, expires: vendor.expires, partial: vendor.access === "" },
    targets: record.targets.filter((_, index) => targets[index]!.row?.identity === vendor.identity) };
}

/** The token of a vendor CLI was sent for this row, which holds another one, and nobody knows the result. */
export function standsBehind(record: CredentialRecord, row: CredentialRow): boolean {
  return record.state !== "rotated" && record.targets.some(target => target.heldGrant === row.grant && target.store === row.store
    && target.provider === row.provider && target.account === row.account && target.loginId === row.loginId);
}

/**
 * The token of a vendor CLI was sent for a row that holds another one, and nobody knows the result. The stored
 * token was refused or replaced before, and an older version that tries it goes on to the CLI's token.
 */
export function retireTokensBehind(record: CredentialRecord, stores: CredentialStores, home: string): void {
  if (record.state === "rotated") return;
  for (const row of stores.rows(record.issuer, credentialRecordStores(record))) if (standsBehind(record, row)) retireCredentialGrant(row.grant, null, home);
}

/** Give the locks of one token back, the lease last. */
export function releaseCredentialLocks(stores: CredentialStores, locks: OlderVersionLocks | undefined, lease: CredentialLease): Promise<void> {
  const freeing = (async () => { try { await locks?.release(); } finally { lease.release(); } })();
  settleBeforeShutdown(freeing);
  stores.goesOn?.(freeing);
  return freeing;
}

/**
 * The token that waits for its check was sent by a later exchange, and no login came from that. dispatched does not
 * count, because its process can still be running.
 */
function successorGone(record: CredentialRecord, home: string, seen = new Set<string>()): boolean {
  const next = nextGrantOf(record);
  if (next === null || next === record.baseGrant || seen.has(next)) return false;
  seen.add(next);
  const following = readCredentialRecord(next, home);
  if (following.kind === "absent") return isCredentialGrantRetired(next, home);
  if (following.kind !== "record") return false;
  return following.record.state === "unknown" || (following.record.next?.unverified === true && successorGone(following.record, home, seen));
}

/**
 * Nobody checked yet whose token the answer holds. It stays in the record, and no row gets it. The next refresh of the
 * account finishes the check and stores the result (unverified-successor.ts).
 */
function settleUnverified(record: CredentialRecord, stores: CredentialStores, home: string): CredentialRecordOutcome {
  // The provider kept the token in a complete answer, so it is still valid and only this record holds it back. Once the
  // access token expired, there is nothing left to check, and the token is sent like any other.
  const kept = nextGrantOf(record) === record.baseGrant && !record.next!.partial;
  if (kept && record.next!.expires <= Date.now()) {
    deleteCredentialRecord(record.baseGrant, home);
    return "settled";
  }
  if (!kept) retireCredentialGrant(record.baseGrant, null, home);
  const rows = stores.rows(record.issuer, credentialRecordStores(record));
  if (rows.some(row => row.grant === record.baseGrant) || inspect(record, rows).some(unsaved)) return "held";
  // As for a checked token: an entry that cannot be read now may still wait for it.
  if (stores.hides?.(record.issuer, record.baseGrant, record.targets)) return "held";
  deleteCredentialRecord(record.baseGrant, home);
  return "settled";
}

export type CredentialRecordOutcome =
  /** Nothing about this token is open any more. */
  | "settled"
  /** The record stays and blocks the token. */
  | "held";

/** The caller holds the lease of record.baseGrant. Throws when a store is busy; the call can be repeated. */
export async function settleCredentialRecord(
  record: CredentialRecord, stores: CredentialStores, home = getConfigDir(),
): Promise<CredentialRecordOutcome> {
  const next = nextGrantOf(record);
  const sameToken = record.state === "rotated" && next === record.baseGrant;
  if (record.targets.length === 0) return settleWithoutTargets(record, stores, home);
  // Another CODEX_HOME. Only a process that uses it can tell a logout from a login that waits for its token.
  if (stores.reachable && !record.targets.every(target => stores.reachable!(target))) throw new CredentialLeaseBusyError();
  if (record.state === "rotated" && record.next?.unverified) {
    if (!successorGone(record, home)) return settleUnverified(record, stores, home);
    const unknown: CredentialRecord = { ...record, state: "unknown", next: null };
    replaceCredentialRecord(unknown, home);
    return await settleCredentialRecord(unknown, stores, home);
  }
  retireTokensBehind(record, stores, home);
  const proven = vendorSuccessor(record, stores.rows(record.issuer, credentialRecordStores(record)), home);
  if (proven) {
    replaceCredentialRecord(proven, home);
    return await settleCredentialRecord(proven, stores, home);
  }
  let usable = true;
  const mayWrite = (row: CredentialRow): boolean => stores.writable?.(row) ?? true;
  if (record.state === "rotated" && record.next && next) {
    const rows = stores.rows(record.issuer, credentialRecordStores(record));
    const open = inspect(record, rows).filter(entry => unsaved(entry) && mayWrite(entry.row!));
    if (!sameToken && isCredentialGrantRetired(next, home)) {
      const lender = lentCredential(record, next, rows, home);
      const updates = open.filter(entry => lender && entry.row!.identity === lender.identity).map(entry => ({
        row: entry.row!, clearMark: entry.clearMark, next: { refresh: lender!.refresh, access: lender!.access, expires: lender!.expires, partial: lender!.access === "" },
      }));
      usable = false;
      await saveByStore(stores, updates);
    } else {
      await saveByStore(stores, open.map(entry => ({ row: entry.row!, clearMark: entry.clearMark, next: record.next! })));
    }
  }
  let rows = stores.rows(record.issuer, credentialRecordStores(record));
  let targets = inspect(record, rows);
  // A row changed between the read and the write. The next pass sees the change.
  if (record.state === "rotated" && usable && targets.some(entry => unsaved(entry) && mayWrite(entry.row!))) throw new CredentialLeaseBusyError();
  const holds = () => rows.map(row => row.grant);
  const states = () => usable ? targets.map(entry => entry.state) : [];
  // The token of an answer for another account has no other copy, so it stays until the login that led to it is gone.
  const foreign = record.state === "unknown" && record.next !== null;
  const deletable = () => mayDeleteCredentialRecord(record.state, states(), holds(), record.baseGrant, sameToken)
    && !(foreign && rows.some(row => standsBehind(record, row)));
  if (!sameToken && (record.state === "rotated" || foreign || deletable())) {
    retireCredentialGrant(record.baseGrant, record.state === "rotated" ? next : null, home);
    // Retired first, scanned second: a login that lands in between is stopped by the list.
    rows = stores.rows(record.issuer, credentialRecordStores(record));
    targets = inspect(record, rows);
  }
  // An entry that cannot be read now may still wait for the result. The record keeps it until that is known.
  if (stores.hides?.(record.issuer, record.baseGrant, record.targets)) return "held";
  if (deletable()) {
    // A refresh keeps the login id, so another one means that the user signed in again.
    if (record.state !== "rotated" && targets.some((entry, index) => entry.state === "replaced"
      && (entry.row?.store !== "auth" || entry.row.loginId !== record.targets[index]!.loginId))) countLoginAfterServerError(record.baseGrant, home);
    deleteCredentialRecord(record.baseGrant, home);
    return "settled";
  }
  const holders = rows.filter(row => row.grant === record.baseGrant);
  if (record.state === "rotated" && usable) {
    // A login that came while the token was on its way, or that Codex stored without our claim. The same account gets
    // the result, a native login once a caller holds the claim. Until then the record keeps the new token.
    const known = identitiesOfRecord(record.targets, target => rowOf(rows, target as CredentialRecordTarget));
    const late = holders.filter(row => row.identity !== undefined && known.has(row.identity)
      && !targets.some(entry => entry.row !== undefined && rowOf([row], entry.row) !== undefined));
    if (late.length > 0 || targets.some(unsaved)) {
      const wider = { ...record, targets: [...record.targets, ...late.map(row => credentialRecordTarget(row, record.baseGrant))] };
      replaceCredentialRecord(wider, home);
      return late.some(mayWrite) ? await settleCredentialRecord(wider, stores, home) : "held";
    }
    // Only a login that nothing proves to be the same account still has the token, and no login has the new one. The
    // record is its only place, so it stays until that login is gone.
    if (next !== null && !rows.some(row => row.grant === next) && !isCredentialGrantRetired(next, home)) return "held";
  }
  // The token of an answer for another account stays in an unknown record, which gives it to nobody.
  const behind = record.targets.filter(target => rows.some(row => standsBehind({ ...record, targets: [target] }, row)));
  replaceCredentialRecord({ ...record, state: "unknown", next: record.state === "rotated" ? null : record.next,
    targets: holders.length > 0 ? [...holders.map(row => credentialRecordTarget(row, record.baseGrant)), ...behind] : record.targets }, home);
  return "held";
}

/** Only a login writes these. A CLI token waits for its next import; a file cannot be read again. */
function settleWithoutTargets(record: CredentialRecord, stores: CredentialStores, home: string): CredentialRecordOutcome {
  if (record.state === "rotated") {
    const next = nextGrantOf(record)!;
    // The token did not change, the login is stored, or the login was stored and has moved on since.
    const done = next === record.baseGrant || isCredentialGrantRetired(next, home) || stores.rows(record.issuer).some(row => row.grant === next);
    if (!done) return "held";
    if (next !== record.baseGrant) retireCredentialGrant(record.baseGrant, next, home);
    deleteCredentialRecord(record.baseGrant, home);
    return "settled";
  }
  if (record.origin !== "import") return "held";
  retireCredentialGrant(record.baseGrant, null, home);
  if (stores.rows(record.issuer, credentialRecordStores(record)).some(row => row.grant === record.baseGrant)) return "held";
  deleteCredentialRecord(record.baseGrant, home);
  return "settled";
}

export interface CredentialRecoverySummary {
  settled: number;
  held: number;
  /** Unreadable or written by a newer version. */
  blocked: number;
  /** Another process works on the token right now, or a store was busy. */
  busy: number;
}

/** Finish every interrupted exchange, or those of one issuer. Never sends anything and never throws for one record. */
export async function recoverCredentialRecords(stores: CredentialStores, home = getConfigDir(), issuer?: string): Promise<CredentialRecoverySummary> {
  let settled = 0;
  for (;;) {
    const summary = await recoverOnce(stores, home, issuer);
    settled += summary.settled;
    // A finished record can be what an earlier one waited for.
    if (summary.settled === 0 || summary.held === 0) return { ...summary, settled };
  }
}

async function recoverOnce(stores: CredentialStores, home: string, issuer: string | undefined): Promise<CredentialRecoverySummary> {
  const summary: CredentialRecoverySummary = { settled: 0, held: 0, blocked: 0, busy: 0 };
  for (const listed of listCredentialRecords(home)) {
    if (listed.kind === "blocked") { summary.blocked += 1; continue; }
    if (issuer !== undefined && listed.record.issuer !== issuer) continue;
    const grant = listed.record.baseGrant;
    try {
      const lease = await acquireCredentialLease(grant, { waitMs: 0, home });
      let legacy: OlderVersionLocks | undefined;
      try {
        const rows = stores.rows(listed.record.issuer, credentialRecordStores(listed.record)).filter(row => row.grant === grant
          || listed.record.targets.some(target => target.store === row.store && target.provider === row.provider && target.account === row.account));
        legacy = await stores.lockLegacy?.(listed.record.issuer, rows, grant, { waitMs: 0 });
        const read = readCredentialRecord(grant, home);
        if (read.kind === "absent") continue;
        if (read.kind === "blocked") { summary.blocked += 1; continue; }
        summary[await settleCredentialRecord(read.record, stores, home)] += 1;
      } finally { await finishedWithin(releaseCredentialLocks(stores, legacy, lease), credentialWaits().saveWaitMs); }
    } catch { summary.busy += 1; }
  }
  return summary;
}
