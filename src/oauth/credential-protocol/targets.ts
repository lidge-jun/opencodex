/**
 * What a stored account looks like after an exchange, and whether its record is still needed.
 *
 * Pure rules without storage access. drain.mjs repeats them, because it may not import anything from
 * this repository; both run tests/fixtures/credential-target-states.json.
 */
import type { CredentialRecordNext, CredentialRecordState, CredentialRecordTarget, CredentialStoreName } from "./wal";

export type CredentialTargetState =
  /** Logged out or deleted. Never recreated. */
  | "missing"
  /** The row is the one the exchange started from. */
  | "base"
  /** Same login, another field changed, and the used token is still stored. */
  | "spent"
  /** The result is stored. */
  | "applied"
  /** A newer token or login. Never overwritten. */
  | "replaced"
  /** Another login of the same account brought the used token back, so the successor is its own too. Never sent. */
  | "foreign-spent"
  /** A login that is not proven to be the same account holds the used token. It gets no successor. Never sent. */
  | "unproven";

export interface CredentialTargetExpectation {
  loginId?: string;
  baseGen: string | number;
  heldGrant?: string;
  identity?: string;
}

export interface CredentialTargetRow {
  loginId?: string;
  generation: string | number;
  /** Grant of the refresh token the row holds now. */
  grant: string;
  /** Proven upstream identity. Rows without one never receive another row's credential. */
  identity?: string;
}

/** One stored login, read from auth.json, codex-accounts.json or the native Codex login. */
export interface CredentialRow extends CredentialTargetRow {
  store: CredentialStoreName;
  provider: string;
  account: string;
  refresh: string;
  access: string;
  expires: number;
  needsReauth?: boolean;
  /** The provider wants the user to verify the account. No refresh ends that request. */
  needsVerification?: boolean;
  /** auth.json: older versions see this account as paused. */
  pausedForOlder?: boolean;
}

/** The locks of one exchange that releases before OCP1 respect. */
export interface OlderVersionLocks {
  /** Store what stops an older version that loses us a lock or starts now. If it rejects, the token must not be sent. */
  prepare(): Promise<void>;
  /** The last check, right before the token leaves. If it throws, the token must not be sent. */
  beforeSend(): void;
  /**
   * Gives the locks back once older versions cannot send a token of these rows that must not be sent. That
   * can take as long as the store is busy. Never rejects.
   */
  release(): Promise<void>;
}

export interface CredentialRowUpdate {
  row: CredentialRow;
  next: CredentialRecordNext;
  /** The account already asked for a new login when the token was sent, so a complete result answers it. */
  clearMark?: boolean;
}

export interface CredentialStores {
  /**
   * Every stored login of one token authority. Throws when the file of a required store cannot be read:
   * no answer would mean that its accounts are gone, and recovery would then drop their new tokens. Any
   * other unreadable store counts as empty. Nobody can use a login in it, and the list of used tokens
   * stops one that is restored later.
   */
  rows(issuer: string, required?: ReadonlySet<CredentialStoreName>): CredentialRow[];
  /** The same, once every store write that began before this call has ended. */
  rowsAfterWrites?(issuer: string, required?: ReadonlySet<CredentialStoreName>): Promise<CredentialRow[]>;
  /** Changes with every write of the native login file, also with one that restores the old content (file-stamp.ts). */
  ownerStamp?(): string | undefined;
  /** The same, once no later write can leave it unchanged. */
  settledOwnerStamp?(signal?: AbortSignal): Promise<string | undefined>;
  /** Throws when an entry that this version cannot read holds the token. */
  assertReadable?(issuer: string, grant: string): void;
  /**
   * Whether a target of this record, or another login with its token, is in the file and cannot be read, for example an
   * account that a newer version wrote. rows() leaves such an entry out, but it is not gone.
   */
  hides?(issuer: string, grant: string, targets: readonly CredentialRecordTarget[]): boolean;
  /** One atomic write. Rows whose login or generation changed since rows() are skipped. Throws when the store is busy. */
  save(store: CredentialStoreName, updates: CredentialRowUpdate[]): Promise<void>;
  /** False for a row that this caller may read but not write: the native login without its claim. */
  writable?(row: CredentialRow): boolean;
  /** False when the login of this target is in a file that this process does not use, so rows() cannot show it. */
  reachable?(target: CredentialRecordTarget): boolean;
  /** Ask for a new login. False when the row changed or the mark did not take effect. */
  mark(row: CredentialRow): Promise<boolean>;
  /** Taken after the lease and before any store lock. */
  lockLegacy?(issuer: string, rows: CredentialRow[], grant: string, options: { waitMs: number; signal?: AbortSignal }): Promise<OlderVersionLocks>;
  /** Work that goes on after the exchange answered. The claim on the native login stays until it ends. */
  goesOn?(work: Promise<void>): void;
}

export function credentialTargetState(
  target: CredentialTargetExpectation, row: CredentialTargetRow | null | undefined, baseGrant: string, nextGrant: string | null,
): CredentialTargetState {
  if (!row) return "missing";
  // Another account is never the same login, also when nothing else shows the change.
  const sameLogin = row.loginId === target.loginId
    && (row.identity === undefined || target.identity === undefined || row.identity === target.identity);
  const unchanged = sameLogin && row.generation === target.baseGen;
  if (nextGrant !== null && row.grant === nextGrant && !(nextGrant === baseGrant && unchanged)) return "applied";
  if (unchanged) return "base";
  if (row.grant !== baseGrant) return row.grant === target.heldGrant && sameLogin ? "spent" : "replaced";
  // An auth.json login keeps its id until the next sign-in. Any other row has to show that it is the same account.
  if (sameLogin && (row.loginId !== undefined || row.identity === target.identity)) return "spent";
  // The generation of an auth.json row covers both of its tokens, so an equal one is the same credential.
  const proven = row.identity === undefined || target.identity === undefined ? row.generation === target.baseGen : row.identity === target.identity;
  return proven ? "foreign-spent" : "unproven";
}

/**
 * Accounts that the result belongs to. The recorded ones count, and for a target without an identity the one that the
 * same login has learned since. The identity of a login that replaced a target proves nothing.
 */
export function identitiesOfRecord(
  targets: readonly CredentialTargetExpectation[], rowOf: (target: CredentialTargetExpectation) => CredentialTargetRow | null | undefined,
): Set<string> {
  return new Set(targets.flatMap(target => {
    if (target.identity !== undefined) return [target.identity];
    const row = target.loginId === undefined ? undefined : rowOf(target);
    return row?.identity !== undefined && row.loginId === target.loginId ? [row.identity] : [];
  }));
}

/** The rows that receive the result: own, and every row with one of these tokens that is proven to be the same account. */
export function rowsOfLogin(rows: readonly CredentialRow[], own: CredentialRow, sentGrant: string): CredentialRow[] {
  return rows.filter(row => row === own
    || ((row.grant === own.grant || row.grant === sentGrant) && row.identity !== undefined && row.identity === own.identity));
}

/** The row still holds what the result replaces. */
export const awaitsResult = (state: CredentialTargetState): boolean => state === "base" || state === "spent" || state === "foreign-spent";

/**
 * holders are the grants of every stored row, listed as a target or not. sameToken means that the
 * provider finished the exchange and kept the refresh token, so rows that hold it are fine.
 */
export function mayDeleteCredentialRecord(
  state: CredentialRecordState, targets: readonly CredentialTargetState[], holders: readonly string[], baseGrant: string, sameToken: boolean,
): boolean {
  if (state === "rotated" && targets.some(awaitsResult)) return false;
  return sameToken || !holders.includes(baseGrant);
}
