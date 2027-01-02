import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

export const LINK_RELAY_AUTH_PATH = "/.well-known/opencodex/link-relay-auth";
export const LINK_RELAY_SESSION_HEADER = "x-opencodex-link-session";
/**
 * Marks a challenge that only asks whether the Home answers (the Child's readiness preflight): the
 * Home proves itself without reserving a session, so no data request can follow it and it holds
 * neither session capacity nor a drain lease. An older Home ignores it and reserves as before.
 */
export const LINK_RELAY_PROBE_HEADER = "x-opencodex-link-probe";
/** Protocol support only. It neither authenticates the caller nor permits a model. */
export const LINK_RELAY_RESPONSE_CANCEL_HEADER = "x-opencodex-link-response-cancel";
/** An older Home may run the Persistent sentinel at Max, so ask on the connection that carries it. */
export const LINK_RELAY_PERSISTENT_HEADER = "x-opencodex-link-persistent";
export const LINK_RELAY_PERSISTENT_PROOF_HEADER = "x-opencodex-link-persistent-proof";

export function linkPersistentProof(fingerprint: string, keyId: string, linkId: string, nonce: string): string | null {
  if (!linkRelayProof(fingerprint, "listener", keyId, linkId, nonce)) return null;
  return createHmac("sha256", Buffer.from(fingerprint, "hex"))
    .update(`opencodex-link-persistent-v1\0${keyId}\0${linkId}\0${nonce}`).digest("hex");
}

export const LINK_RELAY_AUTH_VERSION = "2";
export const LINK_RELAY_AUTH_TIMEOUT_MS = 5_000;
export const LINK_RELAY_AUTH_FAILED_CODE = "link_relay_auth_failed";
/**
 * An additive part of a Home's relay-auth answer: which tunnel connection the proof crossed, as
 * `<Home runtime instance>:<tunnel generation>`, bound to the same nonce and link key by its own
 * proof. A Child that cannot verify it, or an older Home that never sends it, leaves it unknown.
 */
export const LINK_RELAY_CONNECTION_HEADER = "x-opencodex-link-connection";
export const LINK_RELAY_CONNECTION_PROOF_HEADER = "x-opencodex-link-connection-proof";
/** Chosen once per process, so a runtime restart always changes every connection generation. */
const LINK_RUNTIME_INSTANCE = randomUUID();
const CONNECTION_GENERATION = /^[\x21-\x7e]{1,256}$/;

export function isLinkConnectionGeneration(value: unknown): value is string {
  return typeof value === "string" && CONNECTION_GENERATION.test(value);
}

/** This process's name for a tunnel connection; the counter advances on every connect. */
function linkConnectionGeneration(counter: number): string {
  return `${LINK_RUNTIME_INSTANCE}:${counter}`;
}

let connectionSequence = 0;

/**
 * A fresh connection name from one process-wide sequence, shared by the Home and Child
 * supervisors. A supervisor rebuilt in the same process (a restart rollback, a listener restart)
 * therefore never repeats a name an earlier one handed out.
 */
export function nextLinkConnectionGeneration(): string {
  connectionSequence += 1;
  return linkConnectionGeneration(connectionSequence);
}

/** The exact HTTP field value, including requirement suffixes, is authenticated as received. */
export function linkCapabilityProof(fingerprint: string, keyId: string, linkId: string, nonce: string, raw: string): string | null {
  if (!linkRelayProof(fingerprint, "listener", keyId, linkId, nonce)) return null;
  return createHmac("sha256", Buffer.from(fingerprint, "hex"))
    .update(`opencodex-link-caps-v1\0${keyId}\0${linkId}\0${nonce}\0${raw}`).digest("hex");
}

export function linkConnectionProof(fingerprint: string, keyId: string, linkId: string, nonce: string, generation: string): string | null {
  if (!isLinkConnectionGeneration(generation) || !linkRelayProof(fingerprint, "listener", keyId, linkId, nonce)) return null;
  return createHmac("sha256", Buffer.from(fingerprint, "hex"))
    .update(`opencodex-link-connection-v1\0${keyId}\0${linkId}\0${nonce}\0${generation}`).digest("hex");
}

/**
 * Whether this Home accepts the Responses WebSocket over the link, on a verified relay-auth answer.
 * Sent only while the feature is on; a Child applies an answer without it as off. The proof binds
 * the value to the nonce and both identities, as linkConnectionProof does.
 */
export const LINK_RELAY_WS_STATE_HEADER = "x-opencodex-link-ws-state";
export const LINK_RELAY_WS_STATE_PROOF_HEADER = "x-opencodex-link-ws-proof";

export function linkWebsocketStateProof(fingerprint: string, keyId: string, linkId: string, nonce: string, value: "on" | "off"): string | null {
  if (!linkRelayProof(fingerprint, "listener", keyId, linkId, nonce)) return null;
  return createHmac("sha256", Buffer.from(fingerprint, "hex"))
    .update(`opencodex-link-ws-v1\0${keyId}\0${linkId}\0${nonce}\0${value}`).digest("hex");
}

/** The direction and both identities are covered; a caller proof is never a listener proof. */
export function linkRelayProof(
  fingerprint: string, direction: "caller" | "listener", keyId: string, linkId: string, nonce: string,
): string | null {
  if (!/^[a-f0-9]{64}$/.test(fingerprint) || !/^lnk_[a-f0-9]{16}$/.test(linkId)
    || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(keyId) || !/^[a-f0-9]{64}$/.test(nonce)) return null;
  return createHmac("sha256", Buffer.from(fingerprint, "hex"))
    .update(`opencodex-link-relay-v2\0${direction}\0${keyId}\0${linkId}\0${nonce}`).digest("hex");
}

export function linkRelayChallenge(fingerprint: string, keyId: string, linkId: string) {
  const nonce = randomBytes(32).toString("hex");
  const caller = linkRelayProof(fingerprint, "caller", keyId, linkId, nonce);
  const expected = linkRelayProof(fingerprint, "listener", keyId, linkId, nonce);
  if (!caller || !expected) throw new Error("invalid link relay identity");
  return { nonce, caller, expected };
}

export function linkRelayProofMatches(actual: string | null, expected: string | null): boolean {
  return !!actual && !!expected && /^[a-f0-9]{64}$/.test(actual) && /^[a-f0-9]{64}$/.test(expected)
    && timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}
