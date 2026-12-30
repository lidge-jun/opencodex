export const OAUTH_CREDENTIAL_SIBLINGS: Readonly<Record<string, string>> = Object.freeze({
  "kimi-responses": "kimi",
});

/** The auth-store slot that holds this provider row's login: the owner for a sibling, else itself. */
export function oauthCredentialSlot(provider: string): string {
  return Object.hasOwn(OAUTH_CREDENTIAL_SIBLINGS, provider) ? OAUTH_CREDENTIAL_SIBLINGS[provider]! : provider;
}

export function isOAuthCredentialSiblingOf(row: string, provider: string): boolean {
  return row !== provider && Object.hasOwn(OAUTH_CREDENTIAL_SIBLINGS, row) && OAUTH_CREDENTIAL_SIBLINGS[row] === provider;
}

/** Sibling rows that sign in through `provider`'s login. */
export function oauthCredentialSiblingsOf(provider: string): string[] {
  return Object.keys(OAUTH_CREDENTIAL_SIBLINGS).filter(row => OAUTH_CREDENTIAL_SIBLINGS[row] === provider);
}
