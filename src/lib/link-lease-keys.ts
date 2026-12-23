/**
 * Fingerprint matching for ephemeral lease keys (link.ephemeral/1). Kept outside src/link/ so the always-on admission
 * code (src/server/auth-cors.ts) can admit a lease key on the link ingress without reaching link state or listener
 * code (tests/lab/core-link-boundary.test.ts). The Home stores only this fingerprint of a lease key, never the key.
 */
import { createHash, timingSafeEqual } from "node:crypto";

export interface LeaseAdmissionKey { keyId: string; fingerprint: string }

/** The SHA-256 hex Relay Auth v2 keys its proofs with (the same value as serviceApiTokenFingerprint). */
export function leaseKeyFingerprint(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/** The lease key a presented token is, compared by fingerprint in constant time; null when it is none of them. */
export function matchLeaseKey(token: string, keys: readonly LeaseAdmissionKey[]): string | null {
  if (keys.length === 0) return null;
  const presented = Buffer.from(leaseKeyFingerprint(token), "hex");
  let matched: string | null = null;
  for (const key of keys) {
    if (timingSafeEqual(presented, Buffer.from(key.fingerprint, "hex")) && matched === null) matched = key.keyId;
  }
  return matched;
}
