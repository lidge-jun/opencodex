/**
 * A new token whose account is not known yet (Anthropic).
 *
 * The provider returned it for a proven account, and the refresh ended before a second request showed that it belongs
 * to the same one. It waits in its record. The next refresh repeats the check, with the access token of the record while
 * that is valid, and otherwise with a new exchange.
 */
import { resolveAnthropicAccountIdentity, type AnthropicIdentityResolver } from "./anthropic-identity";
import { credentialGrant, credentialIdentity } from "./credential-protocol/grant";
import { acquireCredentialLease } from "./credential-protocol/lease";
import { recoverCredentialRecords } from "./credential-protocol/recovery";
import { readCredentialRecord, replaceCredentialRecord, type CredentialRecord, type CredentialRecordNext, type CredentialRecordTarget } from "./credential-protocol/wal";
import { credentialStores } from "./credential-stores";

const CHECK_TIMEOUT_MS = 5_000;

/** The new token is safe in its record. Neither it nor the stored one is used until the account is known. */
export class CredentialAccountUncheckedError extends Error {
  readonly code = "CREDENTIAL_ACCOUNT_UNCHECKED";
  readonly retryable = true;
  constructor(options?: ErrorOptions) {
    super("the account of a renewed login could not be checked yet, try again", options);
    this.name = "CredentialAccountUncheckedError";
  }
}

export interface UnverifiedSuccessor {
  next: CredentialRecordNext;
  /** The records that lead to it, the oldest first. */
  records: string[];
  /** The accounts that the records name. A row can lose its own proof meanwhile, and a later record then has none. */
  accounts: ReadonlyMap<string, string>;
}

const targetKey = ({ store, provider, account }: Pick<CredentialRecordTarget, "store" | "provider" | "account">): string => JSON.stringify([store, provider, account]);

/** Hash of the recorded account of one auth.json row. */
export const recordedAccount = (waiting: UnverifiedSuccessor, provider: string, account: string): string | undefined =>
  waiting.accounts.get(targetKey({ store: "auth", provider, account }));

/** A refresh that ended in the same place again left another record, so they are followed to the last one. */
export function unverifiedSuccessor(issuer: string, stored: string): UnverifiedSuccessor | undefined {
  const records: string[] = [];
  const accounts = new Map<string, string>();
  let next: CredentialRecordNext | undefined;
  for (;;) {
    const grant = credentialGrant(issuer, next?.refresh ?? stored), read = readCredentialRecord(grant);
    if (records.includes(grant) || read.kind !== "record" || read.record.state !== "rotated" || !read.record.next?.unverified) {
      return next && { next, records, accounts };
    }
    for (const target of read.record.targets) if (target.identity !== undefined && !accounts.has(targetKey(target))) accounts.set(targetKey(target), target.identity);
    records.push(grant);
    next = read.record.next;
  }
}

/**
 * Check the recorded credential without sending its refresh token. False if its access token is no longer valid. After
 * true the record is settled: the stored account has the credential, or it belongs to another account and nobody gets it.
 */
export async function checkUnverifiedSuccessor(
  issuer: string, waiting: UnverifiedSuccessor, now: number, resolve: AnthropicIdentityResolver = resolveAnthropicAccountIdentity,
): Promise<boolean> {
  const { access, expires } = waiting.next;
  if (access === "" || expires <= now) return false;
  const found = await resolve(access, AbortSignal.timeout(CHECK_TIMEOUT_MS));
  if (!found) throw new CredentialAccountUncheckedError();
  const { plan, organizationName, ...anthropicIdentity } = found;
  const about = { accountId: anthropicIdentity.accountUuid, anthropicIdentity, plan: plan ?? null, organizationName: organizationName ?? null };
  const { unverified: _checked, ...next } = waiting.next;
  const proven = credentialIdentity(issuer, anthropicIdentity.accountUuid);
  const last = waiting.records.at(-1)!;
  const lease = await acquireCredentialLease(last);
  try {
    const read = readCredentialRecord(last);
    // Another caller finished it meanwhile.
    if (read.kind !== "record" || !read.record.next?.unverified || read.record.next.access !== access) return true;
    const targets = read.record.targets.map(target => ({ ...target, identity: waiting.accounts.get(targetKey(target)) ?? target.identity }));
    // Recovery compares each row again and leaves out one that shows another account by now.
    const checked: CredentialRecord = targets.some(target => target.identity === undefined || target.identity === proven)
      ? { ...read.record, targets, next: { ...next, extra: { ...next.extra, ...about } } }
      : { ...read.record, targets, state: "unknown", next: { refresh: next.refresh, access: "", expires: 0, partial: true } };
    replaceCredentialRecord(checked);
  } finally { lease.release(); }
  await recoverCredentialRecords(credentialStores(), undefined, issuer);
  return true;
}
