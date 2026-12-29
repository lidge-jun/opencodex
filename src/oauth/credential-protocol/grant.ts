import { createHash } from "node:crypto";

const GRANT_DOMAIN = "ocx-grant-v1\0";

/**
 * Identity of one refresh token at one issuer. Locks and records are keyed by it, so every row and
 * copy that shares a token shares them too. It reveals nothing about the token.
 */
export function credentialGrant(issuer: string, refreshToken: string): string {
  if (!issuer || !refreshToken) throw new TypeError("a credential grant needs an issuer and a refresh token");
  return createHash("sha256").update(GRANT_DOMAIN + issuer + "\0" + refreshToken, "utf8").digest("hex");
}

export function isCredentialGrant(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

/** Hash of one upstream account. */
export function credentialIdentity(issuer: string, account: string): string {
  return createHash("sha256").update(issuer + "\0" + account).digest("hex");
}
