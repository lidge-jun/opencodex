/**
 * Exchanges of a refresh token that no stored account holds yet: an expired vendor CLI login and an
 * imported account. The record of such an exchange has no targets. Its new token waits there until the
 * login is stored, so a failed or interrupted login can be repeated without sending the old token again.
 */
import { isAnthropicOAuthInstance } from "../providers/anthropic-instance";
import { awaitsAnthropicProof, normalizeAnthropicIdentity } from "./anthropic-identity";
import { exchangeCredential, type CredentialExchangeAttempt, type CredentialRecordNext } from "./credential-protocol";
import { CredentialForeignResultError, type ReportRotatedToken } from "./credential-protocol/exchange";
import { credentialGrant } from "./credential-protocol/grant";
import { acquireCredentialLease } from "./credential-protocol/lease";
import { credentialProviderPolicy } from "./credential-protocol/provider-class";
import { retireCredentialGrant } from "./credential-protocol/retired";
import { deleteCredentialRecord, listCredentialRecords, readCredentialRecord } from "./credential-protocol/wal";
import { credentialStores, finishCredentialRecord, withCredentialStores } from "./credential-stores";
import { mergeRefreshedCredential } from "./merge-refreshed";
import { getAccountCredentialWithStatus } from "./store";
import { REFRESH_SKEW_MS } from "./refresh-policy";
import type { OAuthCredentials } from "./types";
import { CredentialAccountUncheckedError } from "./unverified-successor";

const MAX_ROUNDS = 3;

/** The token was used before, or nobody knows whether it was. It is never sent again. */
export class DetachedTokenUsedError extends Error {
  readonly code = "oauth_token_used";
  constructor() {
    super("this login was already used, sign in again");
    this.name = "DetachedTokenUsedError";
  }
}

const asCredential = (next: CredentialRecordNext): OAuthCredentials =>
  ({ ...next.extra, refresh: next.refresh, access: next.access, expires: next.expires });

/** Send a token that belongs to a login in progress and return the credential it was exchanged for. */
export async function exchangeDetachedLogin(
  provider: string, refreshToken: string, origin: "cli" | "import",
  send: (refreshToken: string, attempt: { signal: AbortSignal; rotated: ReportRotatedToken }) => Promise<OAuthCredentials>, signal?: AbortSignal,
): Promise<OAuthCredentials> {
  const policy = credentialProviderPolicy(provider);
  const grant = credentialGrant(policy.issuer, refreshToken);
  /** Stored Claude accounts with this token. Only an answer for the same account may change them. */
  let claude: OAuthCredentials[] = [];
  let unproven = false;
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const result = await withCredentialStores(policy.issuer, refreshToken, stores => exchangeCredential({
      policy, refreshToken, stores, signal, origin,
      select(rows) {
        const chosen = rows.filter(row => row.grant === grant);
        claude = chosen.flatMap(row => isAnthropicOAuthInstance(row.provider) ? getAccountCredentialWithStatus(row.provider, row.account)?.credential ?? [] : []);
        return chosen;
      },
      async send(attempt: CredentialExchangeAttempt) {
        const answered = await send(refreshToken, {
          signal: attempt.signal, rotated: next => attempt.rotated({ refresh: next, access: "", expires: 0, partial: true,
            ...(claude.some(stored => awaitsAnthropicProof(stored, undefined)) ? { unverified: true } : {}) }),
        });
        const { refresh, access, expires, ...extra } = answered;
        try { for (const stored of claude) mergeRefreshedCredential(answered, stored); }
        catch (cause) { throw new CredentialForeignResultError(refresh, { cause }); }
        const answeredAccount = normalizeAnthropicIdentity(answered.anthropicIdentity, access)?.accountUuid;
        unproven = claude.some(stored => awaitsAnthropicProof(stored, answeredAccount));
        return { refresh, access, expires, partial: false, ...(unproven ? { unverified: true } : {}), extra };
      },
    }), signal).catch(async (error: unknown) => {
      // An uploaded token cannot be read again later, so an unknown outcome is final at once.
      if (origin === "import") await finishCredentialRecord(grant, record => record.targets.length === 0);
      throw error;
    });
    // The next refresh of the stored account repeats the check.
    if (unproven) throw new CredentialAccountUncheckedError();
    if (result.kind === "exchanged") return asCredential(result.credential);
    if (result.kind === "changed") continue;
    const read = readCredentialRecord(grant);
    const next = read.kind === "record" && read.record.targets.length === 0 && read.record.state === "rotated" ? read.record.next : null;
    if (!next) break;
    // An earlier login stopped after the exchange. Its result is used now, or renewed if its access token is missing or
    // old. Another login can have sent its refresh token since, and then that record leads on.
    const nextGrant = credentialGrant(policy.issuer, next.refresh);
    const goesOn = next.partial || next.expires <= Date.now() + REFRESH_SKEW_MS || (nextGrant !== grant && readCredentialRecord(nextGrant).kind !== "absent");
    return goesOn ? await exchangeDetachedLogin(provider, next.refresh, origin, send, signal) : asCredential(next);
  }
  throw new DetachedTokenUsedError();
}

/**
 * The vendor CLI holds another token now. An older one with an unknown outcome cannot come back from
 * there, so its record is no longer needed. The list of used tokens keeps blocking it.
 */
export async function releaseReplacedCliTokens(provider: string, currentRefreshToken: string): Promise<void> {
  const { issuer } = credentialProviderPolicy(provider);
  const current = credentialGrant(issuer, currentRefreshToken);
  for (const read of listCredentialRecords()) {
    if (read.kind !== "record" || read.record.issuer !== issuer || read.record.targets.length > 0) continue;
    const { baseGrant, state, origin } = read.record;
    if (state === "rotated" || origin !== "cli" || baseGrant === current) continue;
    try {
      const lease = await acquireCredentialLease(baseGrant, { waitMs: 0 });
      try {
        retireCredentialGrant(baseGrant, null);
        if (!credentialStores().rows(issuer).some(row => row.grant === baseGrant)) deleteCredentialRecord(baseGrant);
      } finally { lease.release(); }
    } catch { /* busy: the next import tries again */ }
  }
}
