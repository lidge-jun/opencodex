/**
 * What the pool remembers about a refused refresh grant and about an access token upstream rejects.
 *
 * Two records live here, and both decide whether another `POST /oauth/token` may be sent.
 *
 * - The grant fence. The token endpoint called a refresh token dead, so nobody sends it again.
 * - The same-bearer budget. Upstream answered 401 to an access token, and refreshing returned that
 *   same access token. Two such rounds are enough evidence; a third refresh would change nothing.
 *
 * One rule decides about a used-up token: an account needs a new login when upstream rejected the token
 * on that account and the token's shared count has reached the limit. Every write below applies it.
 *
 * This module changes record objects and holds process state. `account-store.ts` owns the file and its
 * lock, and every write goes through it.
 */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getConfigDir } from "../config/paths";
import {
  acquireProcessLease, probeProcessLease, sweepDeadProcessLeases, type ProcessLease,
} from "../local-credentials/observation-lease";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import { holderPidMayBeAlive, startIdentityOf } from "../lib/process-holder.mjs";
import { isWriterSuperseded } from "../runtime/home-lease";
import type { CodexAccountCredentialRecord, CodexAccountCredentials, SameBearer401State } from "../types/accounts";
import { fallbackCodexAccountLogLabel } from "./account-label";
import type { ForcedRefreshOutcome } from "./account-store";
import type { ChatgptRefreshDiagnosticCode } from "./chatgpt-refresh-failure";
import { commitWhenUnlocked, settleBeforeShutdown } from "./rotated-credential-commit";
import { liveBearerGraceUntil } from "./token-expiry";

type RecordStore = Record<string, CodexAccountCredentialRecord>;

/** What `account-store.ts` lends to this module. It imports this one, so it hands these over at load. */
export interface AccountStorePort {
  load(): RecordStore;
  /** Run `attempt` on a freshly loaded store under the config lock and save it when it changed. */
  update<R>(attempt: (store: RecordStore) => { value: R; changed: boolean; routable?: boolean }): R;
  isContention(error: unknown): boolean;
  accessTokenGeneration(record: CodexAccountCredentialRecord): number;
}
// `var`: the store can connect while an import cycle elsewhere is still loading this module.
var connectedStore: AccountStorePort | undefined;
export function connectAccountStore(port: AccountStorePort): void { connectedStore = port; }
function accountStore(): AccountStorePort {
  if (!connectedStore) throw new Error("the Codex account store is not loaded");
  return connectedStore;
}
// ---------------------------------------------------------------------------------------------
// Changes that are not on disk yet
// ---------------------------------------------------------------------------------------------

/**
 * A change of the records, applied again to every load until a write has saved it. It judges the records it
 * gets, so it does nothing where a newer login or validation came first. Returns whether it changed any.
 */
type RecordChange = (store: RecordStore, remaining?: ReadonlySet<string>) => boolean;
interface UnsavedChange {
  home: string;
  change: RecordChange;
  targets: readonly string[];
  /** After partial publication, only the holders we could not read still need the change. */
  remaining?: ReadonlySet<string>;
  rotation?: PendingRotation;
  /** Runs once the change is saved, or has nothing to change any more. */
  settled?: () => void;
}
/**
 * In the order they were found out. The config lock can be busy and the store unwritable, but this process
 * acts on what it knows: all readers see the store as if these were saved, and the next write saves them.
 */
// `var`, as above: the store can be read before this module has run.
var unsavedChanges: Map<string, UnsavedChange> | undefined;
interface AppliedChange { key: string; entry: UnsavedChange; missing: string[]; changed: boolean }
var appliedChanges: WeakMap<RecordStore, { entries: AppliedChange[]; changed: boolean }> | undefined;
/** Above this many, changes that have become pointless are looked for. One that still says something is never dropped. */
const MANY_UNSAVED_CHANGES = 1_024;
function forgetChange(key: string, entry: UnsavedChange): void {
  if (unsavedChanges?.get(key) !== entry) return;
  unsavedChanges.delete(key);
  entry.settled?.();
}

/** For the store's loader: bring a freshly read store up to date. */
export function applyUnsavedChanges(store: RecordStore): void {
  if (!unsavedChanges?.size) return;
  const home = getConfigDir();
  const entries: AppliedChange[] = [];
  let changed = false;
  for (const [key, entry] of unsavedChanges) {
    if (entry.home !== home) continue;
    // Only a readable target can prove that its evidence applied or was superseded.
    // Capture this before the caller can add a new account to the working store.
    const targets = entry.remaining ? [...entry.remaining] : entry.targets;
    const missing = targets.filter(id => !Object.hasOwn(store, id));
    const applied = entry.change(store, entry.remaining);
    changed ||= applied;
    entries.push({ key, entry, missing, changed: applied });
  }
  (appliedChanges ??= new WeakMap()).set(store, { entries, changed });
}
/** A successful write acknowledges only the targets visible on its locked read. */
export function unsavedChangesStored(store: RecordStore): void {
  for (const { key, entry, missing } of appliedChanges?.get(store)?.entries ?? []) {
    if (unsavedChanges?.get(key) !== entry) continue;
    if (missing.length) entry.remaining = new Set(missing);
    else forgetChange(key, entry);
  }
}

/** Apply a change in this process from now on, without saving it. The next write of any kind does that. */
export function keepUnsaved(key: string, change: RecordChange, settled?: () => void, targets: readonly string[] = []): UnsavedChange {
  const id = homeKey(key);
  const entry: UnsavedChange = { home: getConfigDir(), targets, change, ...(settled ? { settled } : {}) };
  const unsaved = unsavedChanges ??= new Map();
  unsaved.delete(id);
  unsaved.set(id, entry);
  if (unsaved.size > MANY_UNSAVED_CHANGES) {
    const store = accountStore().load();
    // Neither a missing file nor an opaque target proves a change obsolete.
    for (const item of appliedChanges?.get(store)?.entries ?? []) {
      if (!item.changed && !item.missing.length) forgetChange(item.key, item.entry);
    }
  }
  return entry;
}

/**
 * Apply a change at once and save it now, or as soon as the config lock is free; shutdown waits for it.
 * Changes with one key say the same, so the last one stands for all. Never rejects.
 */
function saveSoon(key: string, targets: readonly string[], change: RecordChange, what: string, settled?: () => void): Promise<void> {
  const id = homeKey(key);
  const entry = keepUnsaved(key, change, settled, targets);
  const saved = commitWhenUnlocked(() => {
    // Another config home may be active by now. The change waits for the next write in its own.
    if (unsavedChanges?.get(id) !== entry || getConfigDir() !== entry.home) return;
    const known = accountStore().update(store => {
      const applied = appliedChanges?.get(store);
      return { value: applied?.entries.some(item => item.entry === entry && !item.missing.length), changed: applied?.changed === true };
    });
    // A no-op needs no write, but must still have observed every target.
    if (known) forgetChange(id, entry);
  }, error => accountStore().isContention(error), () => {});
  settleBeforeShutdown(saved);
  return saved.catch(error => {
    console.error(`[codex-auth] ${what} could not be saved (${systemErrorCode(error)}); this process applies it`);
    // Another process owns the home now, so nothing will ever be saved from here. It must not wait for this one.
    if (isWriterSuperseded(error)) entry.settled?.();
  });
}

export function refreshGrantFingerprintForToken(refreshToken: string): string {
  return createHash("sha256").update(`codex-refresh-grant:${refreshToken}`).digest("hex");
}

export function recordGrantFingerprint(record: CodexAccountCredentialRecord): string | undefined {
  if (record.credential?.sourceAuthPath) return undefined;
  return record.refreshGrantFingerprint ?? (
    record.credential ? refreshGrantFingerprintForToken(record.credential.refreshToken) : undefined
  );
}

/** SHA-256 of an access token: the only form in which a rejected token is remembered. */
export function bearerFingerprintFor(accessToken: string): string {
  return createHash("sha256").update(accessToken).digest("hex");
}

/** A live, pool-owned credential. Source-linked accounts never spend a grant of their own. */
function ownsCredential(record: CodexAccountCredentialRecord | undefined): record is CodexAccountCredentialRecord & {
  credential: NonNullable<CodexAccountCredentialRecord["credential"]>;
} {
  return !!record?.credential && record.deletedAt == null && !record.credential.sourceAuthPath;
}

// ---------------------------------------------------------------------------------------------
// Evidence against a login, and what refutes it
// ---------------------------------------------------------------------------------------------

/**
 * Everything found out about one token up to some moment shares a witness. A success refutes it, and
 * evidence gathered later gets a new one. The evidence alone keeps a witness alive.
 */
interface Witness { refuted: boolean }
const witnesses = new Map<string, WeakRef<Witness>>();
function witnessOf(subject: string): Witness {
  const key = homeKey(subject);
  let witness = witnesses.get(key)?.deref();
  if (!witness) {
    if (witnesses.size >= MAX_REMEMBERED_GRANTS) for (const [other, held] of witnesses) if (!held.deref()) witnesses.delete(other);
    witness = { refuted: false };
    witnesses.set(key, new WeakRef(witness));
  }
  return witness;
}
function refute(subject: string): void {
  const witness = witnesses.get(homeKey(subject))?.deref();
  if (witness) witness.refuted = true;
  witnesses.delete(homeKey(subject));
}

/**
 * What was known about an account when a failure of its credential arrived. The failure can be written much
 * later, when the config lock is free or another refresh has ended. It counts only if nothing since then
 * has proved the login good, in this process or in another one.
 */
export interface AccountEvidence {
  generation: number;
  /** The last completed validation known then. */
  validation: string | undefined;
  bearer: Witness;
}
type EvidenceSubject = Pick<CodexAccountCredentialRecord, "credential" | "deletedAt" | "generation" | "accessTokenGeneration" | "codexValidation">;

/** Whether the record still holds the token that was handed out at `generation`. */
const holdsTokenOf = <T extends EvidenceSubject>(record: T | undefined, generation: number): record is T & { credential: NonNullable<EvidenceSubject["credential"]> } =>
  !!record?.credential && record.deletedAt == null
  && accountStore().accessTokenGeneration(record as CodexAccountCredentialRecord) <= generation && generation <= record.generation;

/** Call when the failure arrives. Undefined when the account no longer holds the token it is about. */
export function gatherEvidence(id: string, generation: number): AccountEvidence | undefined {
  try {
    const record = accountStore().load()[id];
    if (!holdsTokenOf(record, generation)) return undefined;
    return { generation, validation: record.codexValidation, bearer: witnessOf(bearerFingerprintFor(record.credential.accessToken)) };
  } catch { return undefined; }
}
/** Whether evidence that names a reason still applies to the record. A mere 2xx does not refute such a reason. */
export function evidenceStands(record: EvidenceSubject | undefined, evidence: AccountEvidence): boolean {
  return holdsTokenOf(record, evidence.generation) && record.codexValidation === evidence.validation;
}
/** Whether a 401 without a reason still applies: an accepted request refutes it as well. */
const rejectionStands = (record: EvidenceSubject | undefined, evidence: AccountEvidence): boolean =>
  !evidence.bearer.refuted && evidenceStands(record, evidence);
export const verdictStandsFor = (id: string, evidence: AccountEvidence): boolean => evidenceStands(accountStore().load()[id], evidence);
export const rejectionStandsFor = (id: string, evidence: AccountEvidence): boolean => rejectionStands(accountStore().load()[id], evidence);

/** The last 401 that arrived for each account in this process and is not in its record yet. It ends the token's grace at once. */
const arrivedRejections = new Map<string, AccountEvidence>();
function holdRejection(id: string, evidence: AccountEvidence | undefined): void {
  if (!evidence) return;
  arrivedRejections.delete(homeKey(id));
  remember(arrivedRejections, id, evidence);
}
function rejectionRecorded(id: string, evidence: AccountEvidence | undefined): void {
  if (evidence && arrivedRejections.get(homeKey(id)) === evidence) arrivedRejections.delete(homeKey(id));
}
/** Like {@link gatherEvidence}, for a 401. Call it before the body is read. */
export function gatherRejection(id: string, generation: number): AccountEvidence | undefined {
  const evidence = gatherEvidence(id, generation);
  holdRejection(id, evidence);
  return evidence;
}

/**
 * The evidence behind an error, for each account the refused credential belongs to. It is gathered when the
 * response arrives, before its body is read, and stays with the error: everybody who handles the error
 * judges the same moment.
 */
type EvidenceByAccount = ReadonlyMap<string, AccountEvidence>;
const failureEvidence = new WeakMap<object, EvidenceByAccount>();
export function withEvidence<E>(error: E, evidence: EvidenceByAccount | undefined): E {
  if (evidence && error && typeof error === "object") failureEvidence.set(error, evidence);
  return error;
}
export function evidenceOf(error: unknown): EvidenceByAccount | undefined {
  return error && typeof error === "object" ? failureEvidence.get(error) : undefined;
}
export function accountEvidence(id: string, generation: number): EvidenceByAccount {
  const evidence = gatherEvidence(id, generation);
  return new Map(evidence ? [[id, evidence]] : []);
}

/** The evidence of the 401 that answered a request, kept with the request's account context. */
const requestRejections = new WeakMap<object, AccountEvidence>();
export function noteRequestRejection(context: object, evidence: AccountEvidence): void { requestRejections.set(context, evidence); }
/** For a 401 whose body is read before the outcome is recorded. */
export function noteArrivedRejection(context: { kind: string; accountId?: string | null; generation?: number } | undefined, status: number): void {
  if (status !== 401 || context?.kind !== "pool" || !context.accountId || context.generation === undefined) return;
  const evidence = gatherRejection(context.accountId, context.generation);
  if (evidence) noteRequestRejection(context, evidence);
}
export function requestRejection(context: object): AccountEvidence | undefined { return requestRejections.get(context); }

type RequestContext = NonNullable<Parameters<typeof noteArrivedRejection>[0]>;
/** Rejections noted while the response was still on its way to the caller, and those of responses that reached one. */
const earlyRejections = new WeakMap<object, AccountEvidence>();
const responseRejections = new WeakMap<Response, AccountEvidence | undefined>();
/** For an observer that reads the body before the caller of the fetch gets the response. */
export function noteEarlyRejection(context: RequestContext | undefined, status: number): void {
  noteArrivedRejection(context, status);
  const evidence = context && status === 401 ? requestRejection(context) : undefined;
  if (evidence) earlyRejections.set(context!, evidence);
}
/** What was known when this 401 arrived. The first call decides, so make it before anything reads the body. */
export function responseRejection(context: RequestContext, response: Response): AccountEvidence | undefined {
  if (response.status !== 401) return undefined;
  if (!responseRejections.has(response)) {
    if (!earlyRejections.has(context)) noteArrivedRejection(context, response.status);
    responseRejections.set(response, earlyRejections.get(context) ?? requestRejection(context));
    earlyRejections.delete(context);
  }
  return responseRejections.get(response);
}

// ---------------------------------------------------------------------------------------------
// Refused refresh grants
// ---------------------------------------------------------------------------------------------

/** This account's token was rejected and returned unchanged as often as {@link SAME_BEARER_LIMIT} allows. */
export const SAME_BEARER_CODE = "same_bearer_401";
/** `workspace_mismatch` is local too: the refresh worked, but its token names another workspace. */
export type RefreshGrantFailureCode = ChatgptRefreshDiagnosticCode | "workspace_mismatch" | typeof SAME_BEARER_CODE;
export interface RefreshGrantFailure {
  reason: "expired" | "revoked";
  code?: RefreshGrantFailureCode;
  failedAtMs: number;
}

/** Codes about the account itself: its unexpired access token is no better than its grant. */
const NO_GRACE_CODES: ReadonlySet<string> = new Set(["account_deactivated", "deactivated_workspace", "workspace_mismatch"]);
const MAX_REMEMBERED_GRANTS = 256;
/**
 * Grants refused in this process, keyed by config home and grant fingerprint. This is what holds the
 * fence when the store cannot be written; the records on disk hold it for everybody else.
 */
interface LocalGrantFence { failure: RefreshGrantFailure; holders: EvidenceByAccount }
const failedGrantFingerprints = new Map<string, LocalGrantFence>();
/** Grants whose early refresh failed without a verdict, and when it may be tried again. */
const deferredEarlyRefreshes = new Map<string, number>();

const homeKey = (fingerprint: string): string => `${getConfigDir()}\0${fingerprint}`;

function remember<T>(map: Map<string, T>, fingerprint: string, value: T): void {
  map.set(homeKey(fingerprint), value);
  if (map.size > MAX_REMEMBERED_GRANTS) map.delete(map.keys().next().value!);
}

/** The accounts holding a grant. Call when its refusal arrives. */
export function gatherGrantEvidence(fingerprint: string): EvidenceByAccount {
  const holders = new Map<string, AccountEvidence>();
  try {
    for (const [id, record] of Object.entries(accountStore().load())) {
      if (!ownsCredential(record) || recordGrantFingerprint(record) !== fingerprint) continue;
      const evidence = gatherEvidence(id, record.generation);
      if (evidence) holders.set(id, evidence);
    }
  } catch { /* The stamp reads the store again. */ }
  return holders;
}
/** Fence the grant in this process at once. A grant that an account still holds is never forgotten here. */
export function rememberFailedGrant(fingerprint: string, failure: RefreshGrantFailure, holders: EvidenceByAccount): LocalGrantFence {
  const fence = { failure, holders };
  failedGrantFingerprints.set(homeKey(fingerprint), fence);
  if (failedGrantFingerprints.size > MAX_REMEMBERED_GRANTS) {
    try {
      const store = accountStore().load();
      const held = new Set(Object.values(store).map(record => homeKey(recordGrantFingerprint(record) ?? "")));
      // A readable sibling cannot tell us that an opaque holder gave up a grant.
      if (held.size > 0) for (const [key, prior] of failedGrantFingerprints) {
        if (!key.startsWith(homeKey("")) || held.has(key)) continue;
        if ([...prior.holders.keys()].every(id => Object.hasOwn(store, id))) failedGrantFingerprints.delete(key);
      }
    } catch { /* Keep them all. */ }
  }
  return fence;
}
/** Call once the store is saved: it holds the fence for every process from now on, or no longer has one. */
export function failedGrantForgotten(fingerprint: string): void {
  failedGrantFingerprints.delete(homeKey(fingerprint));
}
/**
 * Whether a refusal still says something about an account that holds the grant now. A login since then was
 * issued the grant anew, and a completed validation allows another try.
 */
const refusalStands = (id: string, record: CodexAccountCredentialRecord | undefined, holders: EvidenceByAccount): boolean => {
  const evidence = holders.get(id);
  return evidence !== undefined && record?.generation === evidence.generation && evidenceStands(record, evidence);
};

/** Scans every record: a fence written for one account holds for each account sharing its grant. */
export function failedGrant(store: RecordStore, fingerprint: string, id: string): RefreshGrantFailure | undefined {
  const local = failedGrantFingerprints.get(homeKey(fingerprint));
  if (local && refusalStands(id, store[id], local.holders)) return local.failure;
  for (const record of Object.values(store)) {
    if (record.deletedAt != null || record.refreshGrantFailedFingerprint !== fingerprint) continue;
    const code = record.refreshGrantFailedCode;
    return {
      reason: code === "refresh_token_expired" || code === "expired" ? "expired" : "revoked",
      ...(code && code !== "expired" && code !== "revoked" ? { code: code as RefreshGrantFailureCode } : {}),
      // An unreadable time grants no grace; it never lifts the fence.
      failedAtMs: typeof record.refreshGrantFailedAt === "number" ? record.refreshGrantFailedAt : 0,
    };
  }
  return undefined;
}

/** Until when a record's access token may still be sent although its grant failed; 0 means not at all. */
export function liveBearerUntil(id: string, record: CodexAccountCredentialRecord, failure: { code?: string; failedAtMs: number }): number {
  if (!ownsCredential(record) || record.lastCodexValidationTerminal === true || NO_GRACE_CODES.has(failure.code ?? "")
    || TERMINAL_401_CODES.has(failure.code ?? "")) return 0;
  // Upstream refused this token here, so its expiry no longer says that it works. What happened to it on
  // another account does not end this one's use.
  if (sameBearerState(record)?.rejected) return 0;
  const arrived = arrivedRejections.get(homeKey(id));
  if (arrived && rejectionStands(record, arrived)) return 0;
  return liveBearerGraceUntil(record.credential, failure.failedAtMs);
}

/**
 * A stored verdict about the token or the login itself. It holds after a restart as well: the account
 * neither sends its token nor refreshes it. A dead grant is the fence's business, which allows for grace.
 */
export function terminalVerdict(record: CodexAccountCredentialRecord): RefreshGrantFailure | undefined {
  const code = record.lastCodexValidationTerminal === true ? record.lastCodexValidationCode : undefined;
  if (code !== undefined && (code === SAME_BEARER_CODE || code === "workspace_mismatch" || TERMINAL_401_CODES.has(code))) {
    return { reason: "revoked", code: code as RefreshGrantFailureCode, failedAtMs: 0 };
  }
  // A used-up token can be stored under the code of another cause, also by an older version.
  const state = ownsCredential(record) ? sameBearerState(record) : undefined;
  return state?.rejected && state.count >= SAME_BEARER_LIMIT ? { reason: "revoked", code: SAME_BEARER_CODE, failedAtMs: 0 } : undefined;
}

/**
 * Write the fence onto every record holding the grant. Returns whether any record changed.
 *
 * If one of them has logged in or was validated since the refusal arrived, nothing is written: the grant may
 * be tried again, and another refusal comes with a stamp of its own. A verdict that names a reason says more
 * about the account than the refused grant does, so it stays.
 */
export function stampFailedGrant(store: RecordStore, fingerprint: string, { failure, holders }: LocalGrantFence): boolean {
  const owners = Object.entries(store).filter(([, record]) => ownsCredential(record) && recordGrantFingerprint(record) === fingerprint);
  if (owners.some(([id, record]) => !refusalStands(id, record, holders))) return false;
  for (const [id, record] of owners) {
    const code = failure.code ?? failure.reason;
    const usable = liveBearerUntil(id, record, failure) > failure.failedAtMs;
    store[id] = {
      ...record,
      refreshGrantFailedFingerprint: fingerprint,
      refreshGrantFailedAt: failure.failedAtMs,
      refreshGrantFailedCode: code,
      ...(terminalVerdict(record) ? {} : {
        lastCodexValidationCode: code,
        lastCodexValidationStatus: "failed",
        lastCodexValidationError: `refresh_${failure.reason}`,
        ...(usable ? {} : { lastCodexValidationTerminal: true }),
      }),
    };
  }
  return owners.length > 0;
}

/**
 * A login or a completed validation came after the refusal, so the grant may be sent once more. That holds for
 * every account with the grant, because one stamp stops them all. What a refusal said about another account
 * itself stays there. The fence in this process ends with {@link failedGrantForgotten}, after the save.
 */
export function liftGrantFence(store: RecordStore, fingerprint: string): void {
  for (const [id, record] of Object.entries(store)) {
    if (record.refreshGrantFailedFingerprint !== fingerprint) continue;
    const { refreshGrantFailedFingerprint: _fence, refreshGrantFailedAt: _at, refreshGrantFailedCode: _code, ...rest } = record;
    store[id] = rest;
  }
}

/**
 * Keep the new grant of a refresh whose access token names another workspace.
 *
 * The old grant is spent, so the new one must be saved. Its access token must not be: the account's
 * requests carry this workspace's header, and the pair would not match. The account and its aliases in
 * the same workspace keep the grant without a token and are terminal until a new login. The grant itself
 * was not refused: an account of another workspace may hold it too, so it gets no fence.
 *
 * Returns the changed accounts at their new generations; none when the account was replaced meanwhile.
 */
export function holdMismatchedGrant(
  store: RecordStore, id: string, generation: number, refreshToken: string,
): { id: string; generation: number }[] {
  const owner = store[id];
  if (!ownsCredential(owner) || owner.generation !== generation) return [];
  return holdWorkspaceGrant(store, recordGrantFingerprint(owner), owner.credential.chatgptAccountId, refreshToken);
}

interface PendingRotation {
  next: CodexAccountCredentials | { refreshToken: string };
}

/** An alias may stay unreadable through several exchanges. Never hand it a
 * replacement grant that a later exchange in this home has already spent. */
function advancePendingRotations(grant: string, workspace: string, next: PendingRotation["next"]): void {
  if (!unsavedChanges?.size) return;
  const home = getConfigDir();
  for (const { home: source, rotation } of unsavedChanges.values()) {
    if (source !== home || !rotation || !("chatgptAccountId" in rotation.next)) continue;
    if (rotation.next.chatgptAccountId === workspace && refreshGrantFingerprintForToken(rotation.next.refreshToken) === grant) {
      rotation.next = next;
    }
  }
}

/** The owner committed while these pre-exchange aliases could not be read.
 * Retain only the issued credential, spent fingerprint and eligible generations. */
export function keepAliasRotation(
  grant: string, credential: CodexAccountCredentials, targets: ReadonlyMap<string, number>,
  rotate: (store: RecordStore, prior: CodexAccountCredentialRecord, next: CodexAccountCredentials) => CodexAccountCredentialRecord,
): void {
  const workspace = credential.chatgptAccountId;
  advancePendingRotations(grant, workspace, credential);
  if (!targets.size) return;
  const rotation: PendingRotation = { next: credential };
  const apply: RecordChange = (store, remaining) => {
    const next = rotation.next;
    if (!("accessToken" in next)) {
      return holdWorkspaceGrant(store, grant, workspace, next.refreshToken, targets, remaining).length > 0;
    }
    let changed = false;
    for (const [id, generation] of targets) {
      if (remaining && !remaining.has(id)) continue;
      const row = store[id];
      if (!ownsCredential(row) || row.generation !== generation || recordGrantFingerprint(row) !== grant) continue;
      if (row.credential.chatgptAccountId !== workspace) continue;
      store[id] = rotate(store, row, next);
      changed = true;
    }
    return changed;
  };
  keepUnsaved(`rotation ${workspace} ${grant}`, apply, undefined, [...targets.keys()]).rotation = rotation;
}

/** Preserve the mismatch for every generation the write could not reach.
 * A readable holder can retire its spent grant even if the owner cannot. */
export function keepMismatchedGrant(
  id: string, generation: number, refreshToken: string, dispatched: RecordStore,
  attempted: readonly { id: string; generation: number }[], published = false,
): { id: string; generation: number }[] {
  const owner = dispatched[id];
  if (!ownsCredential(owner) || owner.generation !== generation) return [];
  const spentGrant = recordGrantFingerprint(owner);
  const workspace = owner.credential.chatgptAccountId;
  if (spentGrant) advancePendingRotations(spentGrant, workspace, { refreshToken });
  // The config lock can fail before the publication attempt enumerates
  // holders. Start with the immutable pre-exchange snapshot in either case.
  const targets = new Map<string, number>();
  for (const [key, row] of Object.entries(dispatched)) {
    if (ownsCredential(row) && row.credential.chatgptAccountId === workspace && recordGrantFingerprint(row) === spentGrant) {
      targets.set(key, row.generation);
    }
  }
  for (const row of attempted) {
    if (published) targets.delete(row.id);
    else targets.set(row.id, row.generation - 1);
  }
  if (!targets.size) return [];
  let held: { id: string; generation: number }[] = [];
  const apply: RecordChange = (store, remaining) => {
    held = holdWorkspaceGrant(store, spentGrant, workspace, refreshToken, targets, remaining);
    return held.length > 0;
  };
  keepUnsaved(`mismatched ${id} ${generation}`, apply, undefined, [...targets.keys()]);
  if (!published) accountStore().load();
  return held;
}

function holdWorkspaceGrant(
  store: RecordStore, spentGrant: string | undefined, workspace: string, refreshToken: string,
  targets?: ReadonlyMap<string, number>, remaining?: ReadonlySet<string>,
): { id: string; generation: number }[] {
  const held: { id: string; generation: number }[] = [];
  for (const [heldId, record] of Object.entries(store)) {
    if (remaining && !remaining.has(heldId)) continue;
    if (targets && targets.get(heldId) !== record.generation) continue;
    if (!ownsCredential(record) || recordGrantFingerprint(record) !== spentGrant || record.credential.chatgptAccountId !== workspace) continue;
    const { sameBearer401State: _state, accessTokenGeneration: _introduced, ...rest } = record;
    store[heldId] = {
      ...rest,
      credential: { ...record.credential, accessToken: "", refreshToken, expiresAt: 0 },
      generation: record.generation + 1,
      refreshGrantFingerprint: refreshGrantFingerprintForToken(refreshToken),
      lastCodexValidationStatus: "failed",
      lastCodexValidationError: "refresh_revoked",
      lastCodexValidationCode: "workspace_mismatch",
      lastCodexValidationTerminal: true,
    };
    held.push({ id: heldId, generation: record.generation + 1 });
  }
  return held;
}

/** Every request in the last minutes of a token would otherwise wait on a token endpoint that is down. */
const EARLY_REFRESH_RETRY_MS = 30_000;
export function deferEarlyRefresh(fingerprint: string, now: number = Date.now()): void {
  remember(deferredEarlyRefreshes, fingerprint, now + EARLY_REFRESH_RETRY_MS);
}
export function earlyRefreshDeferred(fingerprint: string, now: number = Date.now()): boolean {
  return (deferredEarlyRefreshes.get(homeKey(fingerprint)) ?? 0) > now;
}

// ---------------------------------------------------------------------------------------------
// Repeated 401s on one access token
// ---------------------------------------------------------------------------------------------

/** 401 codes that no refresh can cure. */
export const TERMINAL_401_CODES: ReadonlySet<string> = new Set([
  "account_deactivated", "deactivated_workspace", "token_invalidated", "invalid_workspace_selected",
]);

/** The terminal code of a 401 body, if it carries one. */
export function terminal401Code(body: string): string | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return undefined; }
  if (!parsed || typeof parsed !== "object") return undefined;
  const { detail, error, code: own } = parsed as Record<string, unknown>;
  for (const holder of [detail, error]) {
    const code = holder && typeof holder === "object" ? (holder as { code?: unknown }).code : undefined;
    if (typeof code === "string" && TERMINAL_401_CODES.has(code)) return code;
  }
  return typeof own === "string" && TERMINAL_401_CODES.has(own) ? own : undefined;
}

/** Rounds of "rejected, refreshed, same token again" after which the account needs a new login. */
const SAME_BEARER_LIMIT = 2;
const CLAIM_LEASE_DIRECTORY = "codex-401-claims";
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
type ActiveClaim = NonNullable<SameBearer401State["activeClaim"]>;

/** Claims whose refresh or settlement still runs in this process, with the outcome other callers wait for. */
const liveClaims = new Map<string, Promise<unknown>>();

/** The stored form of the counted rounds, oldest first. */
const countedRounds = (rounds: string[]): Pick<SameBearer401State, "count" | "rounds"> =>
  ({ count: rounds.length, ...(rounds.length > 0 ? { rounds } : {}) });

/** The record's state if it describes the stored token; damaged or outdated state reads as none. */
function sameBearerState(record: CodexAccountCredentialRecord): SameBearer401State | undefined {
  const state: unknown = record.sameBearer401State;
  if (!ownsCredential(record) || !state || typeof state !== "object") return undefined;
  const { bearerFingerprint, count, activeClaim, rounds, rejected } = state as Partial<SameBearer401State>;
  if (bearerFingerprint !== bearerFingerprintFor(record.credential.accessToken)) return undefined;
  const validClaim = !!activeClaim && typeof activeClaim === "object" && UUID.test(String(activeClaim.claimId))
    && Number.isSafeInteger(activeClaim.ownerPid);
  const counted = Number.isSafeInteger(count) && count! > 0 ? Math.min(count!, SAME_BEARER_LIMIT) : 0;
  const ids: unknown[] = Array.isArray(rounds) ? rounds : [];
  return {
    bearerFingerprint,
    ...countedRounds(Array.from({ length: counted }, (_, index) => typeof ids[index] === "string" ? ids[index] : `unnamed-${index}`)),
    ...(typeof rejected === "string" ? { rejected } : {}),
    ...(validClaim ? { activeClaim } : {}),
  };
}

/** What is held against a token among all accounts that hold it: the most rounds and the running claim. */
function bearerHistory(records: readonly CodexAccountCredentialRecord[], bearerFingerprint: string): SameBearer401State | undefined {
  const states = records.flatMap(record => record.sameBearer401State?.bearerFingerprint === bearerFingerprint ? sameBearerState(record) ?? [] : []);
  if (states.length === 0) return undefined;
  const activeClaim = states.find(state => state.activeClaim)?.activeClaim;
  const furthest = states.reduce((left, right) => right.count > left.count ? right : left);
  return {
    bearerFingerprint,
    ...countedRounds(furthest.rounds ?? []),
    ...(activeClaim ? { activeClaim } : {}),
  };
}

/**
 * Refusals that still apply after `next` replaces a record's credential.
 *
 * Upstream can rotate only the grant; the rejected token then keeps its history. An account that gets
 * the token of another one, adopted from `owner` or issued for its own grant, shares the count. Whether
 * the token was rejected here, and a verdict about it, stay with an account that keeps its token. The
 * fence stays with a kept grant.
 */
export function carriedRefusals(
  store: RecordStore, record: CodexAccountCredentialRecord, next: { accessToken: string; refreshToken: string }, owner: CodexAccountCredentialRecord = record,
): Partial<CodexAccountCredentialRecord> {
  const kept = record.credential?.accessToken === next.accessToken;
  const state = bearerHistory([owner, record, ...Object.values(store)], bearerFingerprintFor(next.accessToken));
  const rejected = kept ? sameBearerState(record)?.rejected : undefined;
  // Another copy of a token is not the new credential that ends a verdict about that token.
  const refused = kept && record.lastCodexValidationTerminal === true && TERMINAL_401_CODES.has(record.lastCodexValidationCode ?? "")
    ? record.lastCodexValidationCode : undefined;
  const verdict = refused ?? (rejected && (state?.count ?? 0) >= SAME_BEARER_LIMIT ? SAME_BEARER_CODE : undefined);
  const fenced = record.refreshGrantFailedFingerprint === refreshGrantFingerprintForToken(next.refreshToken);
  return {
    ...(state ? { sameBearer401State: { ...state, ...(rejected ? { rejected } : {}) } } : {}),
    ...(fenced ? {
      refreshGrantFailedFingerprint: record.refreshGrantFailedFingerprint,
      refreshGrantFailedAt: record.refreshGrantFailedAt,
      refreshGrantFailedCode: record.refreshGrantFailedCode,
      lastCodexValidationCode: record.lastCodexValidationCode,
    } : {}),
    ...(verdict ? { lastCodexValidationTerminal: true, lastCodexValidationCode: verdict } : {}),
  };
}

/** The last counted round of the token this account holds; null when there is none. */
export function currentBearerRound(store: RecordStore, id: string): string | null {
  const accessToken = store[id]?.credential?.accessToken;
  return (accessToken && bearerHistory(Object.values(store), bearerFingerprintFor(accessToken))?.rounds?.at(-1)) || null;
}

/** Whether a round of the account's token counts now. An accepted request ends that. */
export function hasCountedRound(id: string): boolean {
  try { return currentBearerRound(accountStore().load(), id) !== null; } catch { return false; }
}

/** The answer once a token has used up its budget: no refresh of any kind is sent for it. */
export function exhaustedBearer(store: RecordStore, accessToken: string): RefreshGrantFailure | undefined {
  const spent = bearerHistory(Object.values(store), bearerFingerprintFor(accessToken));
  return spent && spent.count >= SAME_BEARER_LIMIT ? { reason: "revoked", code: SAME_BEARER_CODE, failedAtMs: Date.now() } : undefined;
}

type LiftedVerdict = { id: string; generation: number };
const liftListeners = new Set<(id: string, generation: number) => void>();
/** Modules that remember a quarantine in this process register here to forget it with the stored one. */
export function onBearerVerdictLifted(listener: (id: string, generation: number) => void): void {
  liftListeners.add(listener);
}
/** Call after the cleared records are saved. */
export function announceLiftedVerdicts(lifted: readonly LiftedVerdict[]): void {
  for (const { id, generation } of lifted) for (const listener of liftListeners) listener(id, generation);
}

/** The evidence an accepted request refutes: the rounds counted by then, the one still running, and each account's last rejection. */
interface BearerAcceptance { holders: string[]; rounds: string[]; claimIds: string[]; rejections: Record<string, string> }
/** What an acceptance of this token has to clear, on any account holding it. */
function refutedByAcceptance(store: RecordStore, bearerFingerprint: string): BearerAcceptance | undefined {
  const history = bearerHistory(Object.values(store), bearerFingerprint);
  if (!history) return undefined;
  const rejections: Record<string, string> = {};
  const holders: string[] = [];
  for (const [id, record] of Object.entries(store)) {
    const state = record.sameBearer401State?.bearerFingerprint === bearerFingerprint ? sameBearerState(record) : undefined;
    if (state) holders.push(id);
    if (state?.rejected) rejections[id] = state.rejected;
  }
  if (history.count === 0 && history.activeClaim?.accepted && Object.keys(rejections).length === 0) return undefined;
  return { holders, rounds: history.rounds ?? [], rejections, claimIds: history.activeClaim ? [history.activeClaim.claimId] : [] };
}

/** Tokens handed out in this process, by account and generation. The record may hold another one by the time of the answer. */
const servedBearers = new Map<string, string>();
export function rememberServedBearer(id: string, generation: number, accessToken: string): void {
  const key = `${id}\0${generation}`;
  servedBearers.delete(homeKey(key));
  remember(servedBearers, key, bearerFingerprintFor(accessToken));
}
function servedBearer(id: string, generation: number): string | undefined {
  return servedBearers.get(homeKey(`${id}\0${generation}`));
}

const savingAcceptances = new Map<string, BearerAcceptance>();
/**
 * Upstream accepted the token that account `id` sent at `generation`: void what was held against it.
 *
 * The first attempt to save runs at once. Later ones wait for a busy lock, because a quarantined account
 * gets no further request that could try again.
 */
export function noteCodexBearerAccepted(id: string, generation: number): void {
  let accepted: { bearer: string; seen: BearerAcceptance } | undefined;
  try {
    const store = accountStore().load();
    const record = store[id];
    const holdsIt = record?.credential && generation >= accountStore().accessTokenGeneration(record) && generation <= record.generation;
    const bearer = servedBearer(id, generation) ?? (holdsIt ? bearerFingerprintFor(record.credential!.accessToken) : undefined);
    if (bearer) refute(bearer);
    const seen = bearer ? refutedByAcceptance(store, bearer) : undefined;
    if (bearer && seen) accepted = { bearer, seen };
  } catch { return; }
  if (!accepted) return;
  const { bearer, seen } = accepted;
  // One that is not saved yet has cleared its part in what this process sees. Together they clear both.
  const earlier = savingAcceptances.get(homeKey(bearer));
  if (earlier) {
    seen.holders = [...new Set([...earlier.holders, ...seen.holders])];
    seen.rounds.push(...earlier.rounds);
    seen.claimIds.push(...earlier.claimIds);
    seen.rejections = { ...earlier.rejections, ...seen.rejections };
  }
  savingAcceptances.set(homeKey(bearer), seen);
  let lifted: LiftedVerdict[] = [];
  void saveSoon("accepted " + bearer, seen.holders, (store, remaining) => {
    const cleared = clearBearerRejections(store, bearer, seen, remaining);
    lifted = cleared.lifted;
    return cleared.changed;
  }, "an accepted Codex token").then(() => {
    if (savingAcceptances.get(homeKey(bearer)) === seen && !unsavedChanges?.has(homeKey("accepted " + bearer))) savingAcceptances.delete(homeKey(bearer));
    announceLiftedVerdicts(lifted);
  });
}

/**
 * Upstream accepted this token: forget its rejections on every account holding it, and the terminal
 * verdict that rested on them. A verdict with another cause stays. A refresh still running for a claim
 * keeps the claim, marked so that its settlement does not count the rejection it started from. Returns
 * whether any record changed, and the accounts whose verdict was lifted.
 *
 * Only the evidence of that moment goes; later rounds and rejections still count.
 */
export function clearBearerRejections(
  store: RecordStore, bearerFingerprint: string, seen: BearerAcceptance, remaining?: ReadonlySet<string>,
): { changed: boolean; lifted: LiftedVerdict[] } {
  let changed = false;
  const lifted: LiftedVerdict[] = [];
  for (const [id, record] of Object.entries(store)) {
    if (remaining && !remaining.has(id)) continue;
    const state = record.sameBearer401State?.bearerFingerprint === bearerFingerprint ? sameBearerState(record) : undefined;
    if (!state) continue;
    const { sameBearer401State: _state, ...rest } = record;
    const running = state.activeClaim;
    // The round that was running then may have been counted since, under the id of its claim.
    const rounds = (state.rounds ?? []).filter(round => !seen.claimIds.includes(round) && !seen.rounds.includes(round));
    const count = rounds.length;
    const activeClaim = running && seen.claimIds.includes(running.claimId) ? { ...running, accepted: true as const } : running;
    // An account whose last rejection is newer than the acceptance stays rejected.
    const rejected = state.rejected !== seen.rejections[id] ? state.rejected : undefined;
    if (!(rejected && count >= SAME_BEARER_LIMIT)
      && record.lastCodexValidationTerminal === true && record.lastCodexValidationCode === SAME_BEARER_CODE) {
      for (const field of ["lastCodexValidationTerminal", "lastCodexValidationCode", "lastCodexValidationStatus", "lastCodexValidationError"] as const) delete rest[field];
      lifted.push({ id, generation: record.generation });
    }
    store[id] = count > 0 || activeClaim || rejected
      ? { ...rest, sameBearer401State: {
        bearerFingerprint, ...countedRounds(rounds),
        ...(rejected ? { rejected } : {}), ...(activeClaim ? { activeClaim } : {}),
      } } : rest;
    changed = true;
  }
  return { changed, lifted };
}

/**
 * The account answered a complete request: whatever was held against its login or its token until now is
 * refuted, also a failure that is still waiting to be written, because that names the validation before.
 *
 * A refused grant may be tried once more: the account is evidently not over. Throws when the config lock is busy: nothing is refuted by a
 * validation that is not stored.
 */
export function markCodexAccountValidated(id: string, atMs: number = Date.now(), generation?: number): void {
  const proved = accountStore().update<{ bearer: string; fingerprint: string | undefined; lifted: LiftedVerdict[] } | undefined>(store => {
    const found = store[id];
    if (!found?.credential || found.deletedAt != null || (found.codexValidationPending && generation === undefined)
      || (generation !== undefined && !holdsTokenOf(found, generation))) return { value: undefined, changed: false };
    const bearer = bearerFingerprintFor(found.credential.accessToken);
    const seen = refutedByAcceptance(store, bearer);
    const lifted = seen ? clearBearerRejections(store, bearer, seen).lifted : [];
    const fingerprint = recordGrantFingerprint(found);
    if (fingerprint) liftGrantFence(store, fingerprint);
    const {
      lastCodexValidationCode: _code, lastCodexValidationError: _error, lastCodexValidationTerminal: _terminal, codexValidationPending: pending, ...rest
    } = store[id]!;
    store[id] = {
      ...rest,
      lastCodexValidatedAt: atMs,
      lastCodexValidationStatus: "ok",
      codexValidation: randomUUID(),
    };
    return {
      value: { bearer, fingerprint, lifted: [...lifted, { id, generation: found.generation }] }, changed: true, routable: pending === true,
    };
  });
  if (!proved) return;
  // Only now is it stored. A write that failed has thrown above and refutes nothing in this process either.
  refute(proved.bearer);
  if (proved.fingerprint) failedGrantForgotten(proved.fingerprint);
  announceLiftedVerdicts(proved.lifted);
}

/** Creation time of a process in milliseconds; null where the platform does not tell. */
function processStartTimeMs(pid: number): number | null {
  const [platform, first, second] = (startIdentityOf(pid) ?? "").split(":");
  if (platform === "darwin") return Number(first) * 1000 + Math.floor(Number(second) / 1000);
  if (platform === "win32") return Number((BigInt(first!) - 621_355_968_000_000_000n) / 10_000n);
  if (platform !== "linux") return null;
  // /proc counts start times in ticks of 1/100 s since boot.
  try {
    const boot = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1];
    return boot ? Number(boot) * 1000 + Number(second) * 10 : null;
  } catch { return null; }
}
let ownStart: number | null | undefined;
const ownStartTimeMs = (): number | null => ownStart === undefined ? ownStart = processStartTimeMs(process.pid) : ownStart;

/** Linux derives the boot time from the wall clock, which can be adjusted by a moment. */
const START_TOLERANCE_MS = 2_000;
const startsDiffer = (left: number | null, right: number | null): boolean =>
  typeof left === "number" && typeof right === "number" && Math.abs(left - right) > START_TOLERANCE_MS;

/**
 * Whether the refresh behind a claim can no longer settle it. Age is never evidence: a refresh may
 * hold a rotated credential for as long as the config lock stays busy.
 *
 * The lease is asked first and outranks every PID: two containers can share a home without sharing
 * PIDs, so an unused PID, or this process's own, can still name a live owner elsewhere.
 */
function claimAbandoned(claim: ActiveClaim): boolean {
  if (liveClaims.has(claim.claimId)) return false;
  const lease = probeProcessLease(getConfigDir(), claim.claimId, CLAIM_LEASE_DIRECTORY);
  if (lease !== "unknown") return lease === "free";
  // This process made the claim and no longer runs its refresh.
  if (claim.ownerPid === process.pid && !startsDiffer(claim.processStartTimeMs, ownStartTimeMs())) return true;
  return !holderPidMayBeAlive(claim.ownerPid) || startsDiffer(claim.processStartTimeMs, processStartTimeMs(claim.ownerPid));
}

export type SameBearerClaim =
  /** The stored token is no longer the rejected one. */
  | { kind: "superseded" }
  | { kind: "exhausted"; generation: number }
  /** Since the request, a round has ended, the login was proved good or its credential was replaced: this 401 is old news. */
  | { kind: "repeated"; generation: number }
  /** `local` is set when the refresh runs in this process and can be waited for. */
  | { kind: "busy"; local?: Promise<unknown> }
  | { kind: "claimed"; claimId: string; holders: string[]; settled: () => void };

/** An earlier cause keeps its code: an accepted request refutes the rejections, not that cause. */
const quarantined = (record: CodexAccountCredentialRecord): CodexAccountCredentialRecord => ({
  ...record,
  lastCodexValidationStatus: "failed",
  ...(record.lastCodexValidationTerminal === true || record.refreshGrantFailedFingerprint ? {} : {
    lastCodexValidationError: SAME_BEARER_CODE,
    lastCodexValidationCode: SAME_BEARER_CODE,
  }),
  lastCodexValidationTerminal: true,
});

/** The token a 401 was about, and the generation of the record it was read from. */
export interface RejectedBearer {
  rejectedAccessToken: string;
  rejectedGeneration: number;
  /** The round that was current when the token was handed out, null for none. Unset when the caller cannot tell. */
  bearerRound?: string | null;
  /** What was known when the 401 arrived. The recovery gathers it itself for a caller that did not wait since. */
  evidence?: AccountEvidence;
}

/**
 * The record with the knowledge that upstream rejected its token here, and with the verdict if the token is
 * used up. Undefined when the 401 is not about the stored credential.
 */
function withRejection(store: RecordStore, id: string, rejectedGeneration: number, rejected: string = randomUUID()): CodexAccountCredentialRecord | undefined {
  const record = store[id];
  if (!ownsCredential(record) || !holdsTokenOf(record, rejectedGeneration) || !record.credential.accessToken) return undefined;
  const bearerFingerprint = bearerFingerprintFor(record.credential.accessToken);
  const { rounds = [], activeClaim } = bearerHistory(Object.values(store), bearerFingerprint) ?? {};
  const noted = { ...record, sameBearer401State: {
    bearerFingerprint, ...countedRounds(rounds), rejected, ...(activeClaim ? { activeClaim } : {}),
  } };
  return rounds.length >= SAME_BEARER_LIMIT ? quarantined(noted) : noted;
}

/**
 * Keep a 401 on record although no recovery follows it, for example after the one replay. Returns whether
 * the account now needs a new login.
 */
export function noteCodexBearerRejected(id: string, generation: number, evidence = gatherEvidence(id, generation)): boolean {
  try {
    // The main account, linked sources and replaced credentials have nothing to record.
    if (!evidence || !withRejection(accountStore().load(), id, generation)) return false;
  } catch { return false; }
  const rejection = randomUUID();
  void saveSoon(evidenceKey("rejected", id, evidence), [id], store => {
    const noted = rejectionStands(store[id], evidence) ? withRejection(store, id, generation, rejection) : undefined;
    if (noted) store[id] = noted;
    return noted !== undefined;
  }, "a rejected Codex token");
  rejectionRecorded(id, evidence);
  const now = accountStore().load()[id];
  return now?.lastCodexValidationTerminal === true && rejectionStands(now, evidence);
}
const evidenceKey = (kind: string, id: string, { generation, validation = "" }: AccountEvidence): string => [kind, id, generation, validation].join("\0");

/** What a failure says about an account's login, and what has to hold for it to count. */
export interface ValidationFailure {
  /**
   * Write only while the stored record is still at this generation.
   *
   * A validation attempt is not atomic with the store: an operator can re-authenticate the
   * account, or another writer can commit a refresh, while a probe is still in flight. Without
   * this fence the late failure lands on whatever credential happens to be there and brands a
   * freshly installed one dead. Declining to write is the safe direction — the failure cannot be
   * attributed to a credential the caller never observed.
   */
  expectedGeneration?: number;
  /** The grant itself is revoked or expired; only a re-login clears it. */
  terminal?: boolean;
  /** Provider code behind the verdict, from a fixed vocabulary. */
  code?: string;
  /** What was known when the failure was found, instead of a generation. A validation since then refutes it. */
  evidence?: AccountEvidence;
  /** Leave a verdict that names a reason in place. A refused grant says less about the account. */
  keepsVerdict?: boolean;
}
/** Returns whether the verdict applies (false when the fence declined it). */
export function failValidation(store: RecordStore, id: string, reason: string, options: ValidationFailure): boolean {
  const current = store[id];
  if (!current || current.deletedAt != null || !current.credential) return false;
  // Deferred validation is settled only by a caller that names the generation it observed.
  // An unfenced write must never resolve a pending account, whichever verdict it carries.
  if (current.codexValidationPending && options.expectedGeneration === undefined && !options.evidence) return false;
  if (options.expectedGeneration !== undefined && current.generation !== options.expectedGeneration) return false;
  if (options.evidence && !evidenceStands(current, options.evidence)) return false;
  if (options.keepsVerdict && terminalVerdict(current)) return false;
  // This verdict is written where it is found. If it is gone, upstream has accepted the token since.
  if (options.code === SAME_BEARER_CODE && (current.lastCodexValidationTerminal !== true || current.lastCodexValidationCode !== options.code)) return false;
  store[id] = {
    ...current,
    lastCodexValidationStatus: "failed",
    lastCodexValidationError: reason,
    // Only ever set here. A transient failure must not clear a terminal marker set earlier,
    // and it must not invent one either, so the flag is written only when the caller proves
    // the grant is dead.
    ...(options.terminal ? { lastCodexValidationTerminal: true } : {}),
    ...(options.code ? { lastCodexValidationCode: options.code } : {}),
  };
  return true;
}
function failSoon(id: string, reason: string, evidence: AccountEvidence, options: ValidationFailure, what: string): void {
  void saveSoon(evidenceKey("failed " + reason, id, evidence), [id], store => failValidation(store, id, reason, { ...options, evidence }), what);
}

/** The evidence that came with an error; one that was found just now has none yet. */
export const failedWith = (id: string, generation: number, error: unknown): AccountEvidence | undefined =>
  evidenceOf(error)?.get(id) ?? gatherEvidence(id, generation);

/** Record a failed warmup, its 401 included. A busy config lock delays the record and does not lose it. */
export function noteCodexWarmupFailure(id: string, generation: number, reason: string, error: unknown): void {
  const evidence = failedWith(id, generation, error);
  if (!evidence) return;
  failSoon(id, reason, evidence, {}, "a failed Codex warmup");
  noteCodexWarmup401(id, generation, error, evidence);
}

/** A warmup is a model request too: its 401 says the same about the token as any other. */
export function noteCodexWarmup401(id: string, generation: number, error: unknown, evidence = failedWith(id, generation, error)): void {
  const { status, authCode } = (error ?? {}) as { status?: unknown; authCode?: unknown };
  if (status !== 401) return;
  if (typeof authCode === "string") markCodexBearerTerminal(id, generation, authCode, evidence);
  else noteCodexBearerRejected(id, generation, evidence);
}

/** Upstream named a reason no refresh can cure. */
export function markCodexBearerTerminal(id: string, generation: number, code: string, evidence = gatherEvidence(id, generation)): void {
  if (!evidence) return;
  failSoon(id, code, evidence, { terminal: true, code }, "a terminal Codex account verdict");
  rejectionRecorded(id, evidence);
}

/** The token endpoint refused the account's grant for good, or the store said so. Save the verdict for every health surface. */
export function noteCodexRefreshFailure(id: string, generation: number, error: { reason: string; code?: string }): void {
  const evidence = failedWith(id, generation, error);
  // A used-up token has its verdict in the store already, where a later 2xx can lift it.
  if (!evidence || error.code === SAME_BEARER_CODE) return;
  failSoon(id, `refresh_${error.reason}`, evidence, { terminal: true, keepsVerdict: true, ...(error.code ? { code: error.code } : {}) }, "a refused Codex refresh");
}

/**
 * The account's token is used up and has expired, and `error` said so. Store that as its verdict, where a
 * later 2xx can lift it. Returns true when the token's history is gone already: a refresh may help again.
 */
export function usedUpBearerRecovered(id: string, error: { code?: string; credentialGeneration?: number }): boolean {
  const { code, credentialGeneration: rejectedGeneration } = error;
  if (code !== SAME_BEARER_CODE || rejectedGeneration === undefined) return false;
  try {
    return accountStore().update(store => {
      const record = store[id];
      if (record?.lastCodexValidationTerminal === true) return { value: false, changed: false };
      const ended = withRejection(store, id, rejectedGeneration);
      const usedUp = ended?.lastCodexValidationTerminal === true;
      if (usedUp) store[id] = ended;
      return { value: !usedUp, changed: usedUp };
    });
  } catch { return false; /* The next request finds the same and tries again. */ }
}

/**
 * Take the one refresh a rejected token may have at a time. Runs under the config lock, so the lease,
 * the in-process entry and the stored claim appear together.
 *
 * The budget belongs to the token: every account holding it shares one count and one claim.
 */
export function claimSameBearerRefresh(
  store: RecordStore, id: string, rejected: RejectedBearer, outcome: Promise<unknown>,
): { claim: SameBearerClaim; changed: boolean } {
  const { rejectedAccessToken: accessToken, rejectedGeneration } = rejected;
  const record = store[id];
  if (!ownsCredential(record) || record.credential.accessToken !== accessToken) return { claim: { kind: "superseded" }, changed: false };
  // Ahead of everything else: a late answer must not touch a login that replaced the credential.
  const repeated: SameBearerClaim = { kind: "repeated", generation: record.generation };
  if (!holdsTokenOf(record, rejectedGeneration) || (rejected.evidence && !rejectionStands(record, rejected.evidence))) return { claim: repeated, changed: false };

  const holders = Object.entries(store).filter(([, other]) => ownsCredential(other) && other.credential.accessToken === accessToken);
  const states = holders.flatMap(([, holder]) => sameBearerState(holder) ?? []);
  const history = bearerHistory(Object.values(store), bearerFingerprintFor(accessToken));
  const count = history?.count ?? 0;
  const running = states.flatMap(state => state.activeClaim ?? []).find(claim => !claimAbandoned(claim));
  const rounds = history?.rounds ?? [];
  const late = rejected.bearerRound !== undefined && rejected.bearerRound !== (rounds.at(-1) ?? null);
  // Whatever happens to the refresh, this account now knows of the rejection. Only an acceptance since the
  // request, which leaves no history behind, makes a late 401 meaningless.
  const noted = history || !late ? withRejection(store, id, rejectedGeneration) : undefined;
  const changed = noted !== undefined;
  if (noted) store[id] = noted;
  if (count >= SAME_BEARER_LIMIT && noted) return { claim: { kind: "exhausted", generation: record.generation }, changed };
  // Another refresh has rotated just the grant since the request: that one answers this 401 too.
  const answered = late || record.generation !== rejectedGeneration;
  if (running || answered) {
    return { claim: running && record.generation === rejectedGeneration ? { kind: "busy", local: liveClaims.get(running.claimId) } : repeated, changed };
  }

  const home = getConfigDir();
  sweepDeadProcessLeases(home, new Set(states.flatMap(state => state.activeClaim?.claimId ?? [])), CLAIM_LEASE_DIRECTORY);
  const claimId = randomUUID();
  const lease: ProcessLease = acquireProcessLease(home, claimId, CLAIM_LEASE_DIRECTORY);
  liveClaims.set(claimId, outcome);
  const activeClaim: ActiveClaim = {
    claimId, ownerPid: process.pid, processStartTimeMs: ownStartTimeMs(), leasePath: lease.path, claimedAtMs: Date.now(),
  };
  for (const [holderId, holder] of holders) {
    const known = sameBearerState(store[holderId]!)?.rejected;
    store[holderId] = { ...holder, sameBearer401State: {
      bearerFingerprint: bearerFingerprintFor(accessToken), ...countedRounds(rounds), ...(known ? { rejected: known } : {}), activeClaim,
    } };
  }
  return {
    claim: { kind: "claimed", claimId, holders: holders.map(([id]) => id), settled: () => { liveClaims.delete(claimId); lease.close(); } },
    changed: true,
  };
}

/**
 * Record how a claimed refresh ended. Only records still carrying this claim change, so a settlement
 * that arrives after the claim was replaced does nothing.
 */
export function settleSameBearerRefresh(
  store: RecordStore, id: string, claimId: string, outcome: ForcedRefreshOutcome, grantDead: boolean, rejection?: AccountEvidence, remaining?: ReadonlySet<string>,
): { quarantine: boolean; changed: boolean } {
  let quarantine = false;
  let changed = false;
  for (const [holderId, holder] of Object.entries(store)) {
    if (remaining && !remaining.has(holderId)) continue;
    if (holder.sameBearer401State?.activeClaim?.claimId !== claimId) continue;
    changed = true;
    const { sameBearer401State: _settled, ...rest } = holder;
    const state = sameBearerState(holder);
    if (!state) { store[holderId] = rest; continue; }
    // The refresh reported the generation it left behind. A later write is somebody else's evidence.
    const own = holderId === id;
    // Nor does the round count when no refresh was sent, or once upstream has accepted the token meanwhile.
    const accepted = state.activeClaim?.accepted === true;
    const observed = outcome.kind === "resolved" && !outcome.rotated && outcome.provenance !== "external-replacement"
      && (!own || holder.generation === outcome.generation) && !accepted;
    const rounds = [...state.rounds ?? [], ...(observed ? [claimId] : [])];
    const count = rounds.length;
    // A count of zero still matters where the token was rejected, because it ends the grace there.
    const next = count > 0 || state.rejected ? { ...rest, sameBearer401State: {
      bearerFingerprint: state.bearerFingerprint, ...countedRounds(rounds), ...(state.rejected ? { rejected: state.rejected } : {}),
    } } : rest;
    // A dead grant ends the login only together with the 401. If the token works after all, it may still be used.
    const dead = grantDead && outcome.kind === "failed" && failedCredentialGeneration(outcome.error) === holder.generation
      && (!rejection || rejectionStands(holder, rejection));
    const usedUp = observed && state.rejected !== undefined && count >= SAME_BEARER_LIMIT;
    quarantine ||= own && (dead || usedUp);
    store[holderId] = own && dead ? { ...next, lastCodexValidationStatus: "failed", lastCodexValidationTerminal: true }
      : usedUp ? quarantined(next) : next;
  }
  return { quarantine, changed };
}

/** How a rejected token's recovery ended. A failed refresh throws its own error instead. */
export type SameBearerRecovery<T> =
  | { kind: "rotated"; refreshed: T }
  /** The account still holds the rejected token, so sending the request again cannot help. `unsent`: its 401 was refuted before a refresh was sent. */
  | { kind: "rejected"; quarantine: boolean; generation: number; unsent?: true }
  /** Another process is refreshing this token. */
  | { kind: "busy" };

export interface SameBearerRecoveryStore<T> {
  /** Run `attempt` on a freshly loaded store under the config lock and save it when it changed. */
  update<R>(attempt: (store: RecordStore) => { value: R; changed: boolean }): R;
  isContention(error: unknown): boolean;
  isGrantDead(error: unknown): boolean;
  /**
   * Start the forced refresh. `settled` reports its real end, even after every caller has left. `refuted` is
   * asked again right before the request, which can wait long for the grant's lock.
   */
  refresh(settled: (outcome: ForcedRefreshOutcome) => void, refuted?: () => boolean): Promise<T>;
}
/** The 401 behind a forced refresh was refuted before the refresh was sent, so the grant was not spent. */
export class CodexRejectionRefutedError extends Error {
  constructor() {
    super("The rejected Codex token has been accepted since; no refresh was sent.");
    this.name = "CodexRejectionRefutedError";
  }
}

/** Nothing is spent before the claim is stored, so a claim gives up on a busy lock; a settlement never does. */
const CLAIM_WAIT_MS = 5_000;
/** Which account's request started the refresh behind an outcome that other callers wait for. */
const outcomeOwner = new WeakMap<Promise<unknown>, string>();

/**
 * Claim, refresh, settle. The settlement follows the refresh itself, never a caller's wait: a commit
 * can outlast every caller, and only it knows whether the token changed.
 */
export async function recoverSameBearer<T extends { rotated: boolean; generation: number; accessToken: string }>(
  id: string, arrived: RejectedBearer, io: SameBearerRecoveryStore<T>,
): Promise<SameBearerRecovery<T>> {
  const rejected = { ...arrived, evidence: arrived.evidence ?? gatherEvidence(id, arrived.rejectedGeneration) };
  const outcome = Promise.withResolvers<SameBearerRecovery<T>>();
  outcome.promise.catch(() => {});
  outcomeOwner.set(outcome.promise, id);
  const giveUpAt = performance.now() + CLAIM_WAIT_MS;
  holdRejection(id, rejected.evidence);
  try { recordOwnedConfigPath(getConfigDir(), join(getConfigDir(), CLAIM_LEASE_DIRECTORY)); } catch { /* only uninstall needs it */ }
  const claim = await commitWhenUnlocked(() => {
    let taken: SameBearerClaim | undefined;
    try {
      return io.update(store => {
        const { claim: value, changed } = claimSameBearerRefresh(store, id, rejected, outcome.promise);
        taken = value;
        return { value, changed };
      });
    } catch (error) {
      if (taken?.kind === "claimed") taken.settled();
      throw error;
    }
  }, error => io.isContention(error) && performance.now() < giveUpAt, () => {}).catch((error: unknown) => {
    // No refresh follows, but the rejection counts, and is saved once that is possible.
    noteCodexBearerRejected(id, rejected.rejectedGeneration, rejected.evidence);
    throw error;
  });
  rejectionRecorded(id, rejected.evidence);

  if (claim.kind === "exhausted") return { kind: "rejected", quarantine: true, generation: claim.generation };
  if (claim.kind === "repeated") return { kind: "rejected", quarantine: false, generation: claim.generation };
  if (claim.kind === "busy") {
    if (!claim.local) return { kind: "busy" };
    const running = claim.local as typeof outcome.promise;
    // One refresh answers every request of the account that asked for it. A rotated token, and any
    // other account holding the same one, is looked up again: the store now has its own answer.
    if (outcomeOwner.get(running) !== id) await running.catch(() => {});
    else {
      const recovery = await running;
      if (recovery.kind === "rejected" && !recovery.unsent) return recovery;
    }
    return recoverSameBearer(id, rejected, io);
  }
  if (claim.kind === "superseded") {
    const refreshed = await io.refresh(() => {});
    rememberServedBearer(id, refreshed.generation, refreshed.accessToken);
    return refreshed.rotated ? { kind: "rotated", refreshed } : { kind: "rejected", quarantine: false, generation: refreshed.generation };
  }

  const ended = Promise.withResolvers<ForcedRefreshOutcome>();
  const refresh = io.refresh(ended.resolve, () => {
    const record = accountStore().load()[id];
    if (!ownsCredential(record) || record.credential.accessToken !== rejected.rejectedAccessToken) return false;
    const running = sameBearerState(record)?.activeClaim;
    return running?.claimId !== claim.claimId || running.accepted === true || (rejected.evidence !== undefined && !rejectionStands(record, rejected.evidence));
  });
  refresh.catch(() => {});
  const flight = (async (): Promise<SameBearerRecovery<T>> => {
    const end = await ended.promise;
    let quarantine = false;
    // Until it is saved the round counts here, and the lease stays held: another process that could take the
    // claim over would not know of the round. The next write saves it, and the end of this process frees the lease.
    await saveSoon("settled " + claim.claimId, claim.holders, (store, remaining) => {
      const settled = settleSameBearerRefresh(store, id, claim.claimId, end, end.kind === "failed" && io.isGrantDead(end.error), rejected.evidence, remaining);
      quarantine = settled.quarantine;
      return settled.changed;
    }, "the result of a rejected token's refresh", claim.settled);
    if (end.kind === "failed" && end.error instanceof CodexRejectionRefutedError) {
      return { kind: "rejected", quarantine: false, generation: rejected.rejectedGeneration, unsent: true };
    }
    if (end.kind === "failed") throw end.error;
    if (!end.rotated) return { kind: "rejected", quarantine, generation: end.generation };
    const refreshed = await refresh;
    rememberServedBearer(id, refreshed.generation, refreshed.accessToken);
    return { kind: "rotated", refreshed };
  })();
  settleBeforeShutdown(flight);
  flight.then(outcome.resolve, outcome.reject);
  return flight;
}

/** The generation of the credential a failure is about, when the error carries it. */
export function failedCredentialGeneration(cause: unknown): number | undefined {
  const generation = cause instanceof Error ? (cause as { credentialGeneration?: unknown }).credentialGeneration : undefined;
  return typeof generation === "number" ? generation : undefined;
}

/**
 * The generation a quarantine for this failure may name. Without one there must be no quarantine: a
 * mark without a generation covers the whole account, including a login that replaced the credential
 * while the request was failing. That case is logged. A refresh that failed after a 401 ends the login only
 * while that 401, its `rejection`, still stands.
 */
export function quarantineGeneration(accountId: string, cause: unknown, rejection?: AccountEvidence): number | undefined {
  const generation = failedCredentialGeneration(cause);
  const evidence = evidenceOf(cause)?.get(accountId);
  if ((evidence && !verdictStandsFor(accountId, evidence)) || (rejection && !rejectionStandsFor(accountId, rejection))) return undefined;
  if (generation !== undefined && (cause as { code?: unknown }).code === SAME_BEARER_CODE) {
    // This verdict lives in the store. If it is not there, upstream has accepted the token meanwhile.
    return accountStore().load()[accountId]?.lastCodexValidationTerminal === true ? generation : undefined;
  }
  if (generation === undefined) console.warn(`[codex-auth] ${JSON.stringify({
    event: "reauth_mark_skipped", reason: "credential_generation_unknown",
    account: fallbackCodexAccountLogLabel(accountId), error: cause instanceof Error ? cause.name : typeof cause,
  })}`);
  return generation;
}

/** A system error code such as ENOSPC; never a message, which could quote a path or a payload. */
export function systemErrorCode(error: unknown): string {
  const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code) ? code : "unknown error";
}

/** Tests only: forget what this process remembers, as a restart would. */
export function resetRefreshGrantStateForTests(): void {
  failedGrantFingerprints.clear();
  deferredEarlyRefreshes.clear();
  liveClaims.clear();
  savingAcceptances.clear();
  servedBearers.clear();
  witnesses.clear();
  for (const { settled } of unsavedChanges?.values() ?? []) settled?.();
  unsavedChanges?.clear();
  arrivedRejections.clear();
}
