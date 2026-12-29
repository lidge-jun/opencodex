import { writeFileSync } from "node:fs";
import { credentialGrant } from "../../src/oauth/credential-protocol/grant";
import { credentialProviderPolicy } from "../../src/oauth/credential-protocol/provider-class";
import { isCredentialGrantRetired } from "../../src/oauth/credential-protocol/retired";
import { readCredentialRecord } from "../../src/oauth/credential-protocol/wal";
import { getAuthRefreshIntentPath, type OAuthRefreshIntent } from "../../src/oauth/refresh-intent";

const grantOf = (provider: string, refreshToken: string) => credentialGrant(credentialProviderPolicy(provider).issuer, refreshToken);

/** State of the recovery record of this token: absent, dispatched, rotated, unknown or blocked. */
export function refreshRecordState(provider: string, refreshToken: string): string {
  const read = readCredentialRecord(grantOf(provider, refreshToken));
  return read.kind === "record" ? read.record.state : read.kind;
}

/** True when the token is on the list of tokens that are never sent again. */
export function refreshTokenRetired(provider: string, refreshToken: string): boolean {
  return isCredentialGrantRetired(grantOf(provider, refreshToken));
}

/** The file that a release before OCP1 leaves while it does not know the outcome of a refresh. */
export function writeOlderRefreshIntent(provider: string, accountId: string, generation: string, extra: Partial<OAuthRefreshIntent> = {}): OAuthRefreshIntent {
  const intent: OAuthRefreshIntent = { version: 1, provider, accountId, generation, createdAt: Date.now(), attemptId: "older-attempt", ...extra };
  writeFileSync(getAuthRefreshIntentPath(provider, accountId), JSON.stringify(intent) + "\n", { mode: 0o600 });
  return intent;
}
