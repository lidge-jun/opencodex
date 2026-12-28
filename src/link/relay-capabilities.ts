import { isLinkFeatureId } from "./peer-report";
import { linkCapabilityProof, linkRelayProofMatches, LINK_RELAY_AUTH_VERSION } from "./relay-auth";

export const LINK_OFFER = "x-opencodex-link-offer";
export const LINK_CAPS = "x-opencodex-link-caps";
export const LINK_CAPS_PROOF = "x-opencodex-link-caps-proof";
export const BASE_AUTH = `relay-auth/${LINK_RELAY_AUTH_VERSION}`;
export const SUPPORTED_AUTH = [BASE_AUTH] as const;
export const UNSUPPORTED_REQUIRED = "link_required_capability_unsupported";

export interface ChallengeIdentity {
  fingerprint: string;
  keyId: string;
  linkId: string;
  nonce: string;
}

export function validLinkOffer(raw: string | null): boolean {
  if (!raw) return false;
  // The HTTP parser bounds bytes. Keep future version numbers opaque and stop at a ninth entry.
  const ids = raw.split(",", 9);
  return ids.length <= 8 && new Set(ids).size === ids.length && ids.every(id => /^relay-auth\/[1-9]\d*$/.test(id));
}

const bare = (token: string) => token.endsWith(";req") ? token.slice(0, -4) : token;

function parseCapabilities(raw: string): string[] | null {
  if (!raw || raw.length > 64 * 85 - 1) return null;
  const tokens = raw.split(",");
  if (tokens.length > 64) return null;
  let previous = "";
  for (const token of tokens) {
    const id = bare(token);
    if (!isLinkFeatureId(id) || id <= previous) return null;
    previous = id;
  }
  return tokens;
}

/** The offer announces support for the extension. It never selects or removes requirements. */
export function signedLinkCapabilities(identity: ChallengeIdentity, features: readonly string[]): Record<string, string> {
  const ids = [...features];
  if (!ids.some(id => bare(id) === BASE_AUTH)) ids.push(BASE_AUTH);
  ids.sort((a, b) => bare(a) < bare(b) ? -1 : bare(a) > bare(b) ? 1 : 0);
  const raw = ids.join(",");
  if (!parseCapabilities(raw)) return {};
  const { fingerprint, keyId, linkId, nonce } = identity;
  const proof = linkCapabilityProof(fingerprint, keyId, linkId, nonce, raw);
  return proof ? { [LINK_CAPS]: raw, [LINK_CAPS_PROOF]: proof } : {};
}

/** Inspect the original field lines only after the v2 listener proof. Never split a folded duplicate. */
export function singleLinkHeader(lines: readonly string[], name: string): string | null {
  let value: string | null = null;
  for (let i = 0; i < lines.length; i += 2) {
    if (lines[i]!.toLowerCase() !== name) continue;
    if (value !== null) return null;
    value = lines[i + 1] ?? null;
  }
  return value;
}

export function verifiedLinkCapabilities(identity: ChallengeIdentity, lines: readonly string[], supported: readonly string[]) {
  // A v2-only Home has neither extension. An empty list confirms baseline
  // compatibility. Null means present but unverifiable and cannot lift a refusal.
  if (!lines.some((field, i) => i % 2 === 0 && [LINK_CAPS, LINK_CAPS_PROOF].includes(field.toLowerCase()))) return [];
  const raw = singleLinkHeader(lines, LINK_CAPS);
  if (!raw) return null;
  const tokens = parseCapabilities(raw);
  const { fingerprint, keyId, linkId, nonce } = identity;
  if (!tokens || !linkRelayProofMatches(singleLinkHeader(lines, LINK_CAPS_PROOF),
    linkCapabilityProof(fingerprint, keyId, linkId, nonce, raw))) return null;
  const accepted: string[] = [];
  for (const token of tokens) {
    const id = bare(token);
    if (supported.includes(id)) accepted.push(id);
    else if (id !== token) return UNSUPPORTED_REQUIRED;
  }
  return accepted;
}
