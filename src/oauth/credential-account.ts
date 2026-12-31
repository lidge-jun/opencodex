/** Whose credential a stored one is. credentialGeneration() covers the tokens only. */
import { isAnthropicOAuthInstance } from "../providers/anthropic-instance";
import { normalizeAnthropicIdentity } from "./anthropic-identity";
import { credentialGeneration } from "./store";
import type { OAuthCredentials } from "./types";

/**
 * The upstream account, or undefined if the credential does not show it. accountId of a Claude login is a label that an
 * import or a user can set, so only the proof of its access token counts.
 */
export function credentialAccount(provider: string, credential: OAuthCredentials): string | undefined {
  return (isAnthropicOAuthInstance(provider) ? normalizeAnthropicIdentity(credential.anthropicIdentity, credential.access)?.accountUuid : credential.accountId) || undefined;
}

/** The same tokens of the same account. A result that is not stored yet may be used only while this is true. */
export function isSameCredential(provider: string, left: OAuthCredentials, right: OAuthCredentials): boolean {
  return credentialGeneration(left) === credentialGeneration(right) && credentialAccount(provider, left) === credentialAccount(provider, right);
}
