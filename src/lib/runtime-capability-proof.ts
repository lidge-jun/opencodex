import { createHmac, timingSafeEqual } from "node:crypto";
import { LOCAL_MANAGEMENT_READ_PATHS } from "./local-management-capability";

export const CAPABILITIES_PROOF_HEADER = "x-opencodex-capabilities-proof";

/** Separate from the health challenge. Bind the decision, including a baseline 404, to this GET. */
export function capabilitiesProof(
  secret: string, nonce: string, pid: number, port: number, status: number, bytes: Uint8Array,
): string {
  return createHmac("sha256", secret)
    .update(`opencodex-capabilities-v1\n${nonce}\nGET\n${LOCAL_MANAGEMENT_READ_PATHS.systemCapabilities}\n${pid}\n${port}\n${status}\n`)
    .update(bytes).digest("base64url");
}

export function matchesCapabilitiesProof(expected: string, actual: string | null): boolean {
  return actual !== null && /^[a-zA-Z0-9_-]{43}$/.test(actual) && timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
}
