/**
 * Release-record parsing and payload verification for the headless Desktop updater (#8246).
 *
 * The GUI updater (`tauri-plugin-updater` 2.14.1 with `requireSignedVersion`) checks the minisign
 * signature with the embedded key and that the trusted comment names the announced version. This
 * verifier is never weaker: it requires the prehashed minisign form the release signer emits, both
 * signatures over the exact trusted-comment bytes and the signed `version:`, binds the
 * announced version and the installation's target (`./targets.ts`) through the exact asset URL
 * and the signed `file:` name, and checks the payload's container magic before any of it is
 * installed. The published `.sha256` must name the same bytes.
 */
import { createHash } from "node:crypto";
import { decodePublicKey, verifyMinisignBytes, verifyMinisignComment } from "../update/minisign.mjs";
import { compareStrictSemver, parseStrictSemver } from "../lib/strict-semver";
import { DESKTOP_ACQUIRE_LIMITS, DESKTOP_UPDATER_PUBKEY, desktopAssetUrl } from "./trust";
import { WINDOWS_MSI_TARGET, type DesktopTarget } from "./targets";

export type DesktopRefusalCode =
  | "feed_malformed"
  | "feed_version"
  | "feed_channel"
  | "feed_target_missing"
  | "feed_target_ambiguous"
  | "feed_source"
  | "signature_missing"
  | "signature_invalid"
  | "signed_version"
  | "signed_target"
  | "oversize"
  | "not_msi"
  | "payload_type"
  | "sha256_missing"
  | "sha256_mismatch";

export class DesktopUpdateRefusal extends Error {
  constructor(readonly code: DesktopRefusalCode, message: string) {
    super(message);
    this.name = "DesktopUpdateRefusal";
  }
}

export interface DesktopCandidate {
  version: string;
  url: string;
  signature: string;
}

const MAX_SIGNATURE_CHARS = 5464;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/**
 * Parse a published latest.json and select the payload it announces for `target`. `release` is the version whose own
 * release the feed was read from, and the feed must announce exactly that. Without it the feed is the stable channel's,
 * which never announces a prerelease.
 */
export function parseDesktopFeed(bytes: Uint8Array, target: DesktopTarget = WINDOWS_MSI_TARGET, release?: string): DesktopCandidate {
  let feed: Record<string, unknown> | null;
  try { feed = record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))); }
  catch { throw new DesktopUpdateRefusal("feed_malformed", "the update feed is not valid JSON"); }
  if (!feed) throw new DesktopUpdateRefusal("feed_malformed", "the update feed is not a JSON object");
  const version = feed.version;
  const parsed = parseStrictSemver(version);
  if (typeof version !== "string" || !parsed) {
    throw new DesktopUpdateRefusal("feed_version", "the update feed names no valid version");
  }
  if (release === undefined ? parsed.prerelease.length > 0 : version !== release) {
    throw new DesktopUpdateRefusal("feed_channel", release === undefined
      ? `the stable update feed names the prerelease ${version}`
      : `the update feed of release ${release} names version ${version}`);
  }
  const platforms = record(feed.platforms);
  const entry = record(platforms?.[target.feedKey]);
  if (!platforms || !entry) throw new DesktopUpdateRefusal("feed_target_missing", `the update feed has no ${target.feedKey} ${target.label}`);
  // The GUI updater would prefer an installer-specific key; refuse rather than pick between two.
  for (const key of target.alternateKeys) {
    const specific = record(platforms[key]);
    if (specific && (specific.url !== entry.url || specific.signature !== entry.signature)) {
      throw new DesktopUpdateRefusal("feed_target_ambiguous", target.kind === "msi"
        ? "the update feed names two different Windows installers"
        : `the update feed names two different ${target.label}s`);
    }
  }
  const expected = desktopAssetUrl(version, target.assetName(version));
  if (entry.url !== expected) {
    throw new DesktopUpdateRefusal("feed_source", `the ${target.label} is not served from the expected release asset ${expected}`);
  }
  const signature = entry.signature;
  if (typeof signature !== "string" || !signature || signature.length > MAX_SIGNATURE_CHARS) {
    throw new DesktopUpdateRefusal("signature_missing", `the ${target.label} has no usable signature`);
  }
  return { version, url: expected, signature };
}

function signatureRefusal(target: DesktopTarget, error: unknown): DesktopUpdateRefusal {
  return new DesktopUpdateRefusal("signature_invalid", `the ${target.kind === "msi" ? "installer" : target.label} signature did not verify: ${error instanceof Error ? error.message : String(error)}`);
}

function updaterKey(publicKeyBase64: string) {
  return decodePublicKey(Buffer.from(publicKeyBase64, "base64").toString("utf8"));
}

/** Bind a verified trusted comment to the candidate; the signed version, or null when the comment names none. */
function bindSignedComment(trustedComment: string, candidate: DesktopCandidate, target: DesktopTarget): string | null {
  const fields = trustedComment.split("\t");
  const signedVersion = fields.find(field => field.startsWith("version:"))?.slice("version:".length) ?? null;
  if (signedVersion !== null && signedVersion !== candidate.version) {
    throw new DesktopUpdateRefusal("signed_version", `the signature is for version ${signedVersion}, not ${candidate.version}`);
  }
  const file = fields.find(field => field.startsWith("file:"))?.slice("file:".length);
  if (!file || !target.signedFileMatches(file, candidate.version)) {
    throw new DesktopUpdateRefusal("signed_target", target.kind === "msi"
      ? "the signature does not name this version's Windows x64 MSI"
      : `the signature does not name this version's ${target.label}`);
  }
  return signedVersion;
}

function requireSignedVersion(signedVersion: string | null): void {
  if (signedVersion === null) throw new DesktopUpdateRefusal("signed_version", "the signature names no version");
}

/**
 * Decide before any download whether `candidate` may be offered: its trusted comment must be signed by the updater key
 * and name this version and this target. The payload is verified after the download.
 */
export function admitDesktopCandidate(candidate: DesktopCandidate, target: DesktopTarget, publicKeyBase64: string = DESKTOP_UPDATER_PUBKEY): void {
  const key = updaterKey(publicKeyBase64);
  let comment: string;
  try { comment = verifyMinisignComment(candidate.signature, key).trustedComment; }
  catch (error) { throw signatureRefusal(target, error); }
  requireSignedVersion(bindSignedComment(comment, candidate, target));
}

/**
 * Everything {@link verifyDesktopPayload} checks except that the signature names a version. Only the release check calls
 * this directly: a resumed release can have been built before the release signer recorded versions.
 */
export function verifySignedDesktopPayload(
  bytes: Uint8Array,
  candidate: DesktopCandidate,
  target: DesktopTarget,
  publicKeyBase64: string = DESKTOP_UPDATER_PUBKEY,
): { keyId: string; trustedComment: string; signedVersion: string | null } {
  if (bytes.byteLength > DESKTOP_ACQUIRE_LIMITS.maxArtifactBytes) {
    throw new DesktopUpdateRefusal("oversize", `the ${target.label} exceeds the size cap`);
  }
  const key = updaterKey(publicKeyBase64);
  let verified: { keyId: string; trustedComment: string };
  try { verified = verifyMinisignBytes(bytes, candidate.signature, key); }
  catch (error) { throw signatureRefusal(target, error); }
  const signedVersion = bindSignedComment(verified.trustedComment, candidate, target);
  if (!target.isPayload(bytes)) {
    throw new DesktopUpdateRefusal(target.payloadRefusal, target.kind === "msi"
      ? "the signed file is not a Windows Installer package"
      : `the signed file is not a ${target.label}`);
  }
  return { keyId: verified.keyId, trustedComment: verified.trustedComment, signedVersion };
}

/**
 * Verify downloaded payload bytes against the candidate for `target`. Throws
 * {@link DesktopUpdateRefusal} on any mismatch; the bytes are installable only when this returns.
 */
export function verifyDesktopPayload(
  bytes: Uint8Array,
  candidate: DesktopCandidate,
  target: DesktopTarget,
  publicKeyBase64: string = DESKTOP_UPDATER_PUBKEY,
): { keyId: string; trustedComment: string } {
  const verified = verifySignedDesktopPayload(bytes, candidate, target, publicKeyBase64);
  requireSignedVersion(verified.signedVersion);
  return verified;
}

/** The original Windows entry point: {@link verifyDesktopPayload} for the x64 MSI. */
export function verifyDesktopInstaller(
  bytes: Uint8Array,
  candidate: DesktopCandidate,
  publicKeyBase64: string = DESKTOP_UPDATER_PUBKEY,
): { keyId: string; trustedComment: string } {
  return verifyDesktopPayload(bytes, candidate, WINDOWS_MSI_TARGET, publicKeyBase64);
}

/** Upper bound for a published `.sha256` file: one digest line and the asset name. */
export const SHA256_SIDECAR_MAX_BYTES = 4096;

/**
 * The digest a published `<asset>.sha256` names for exactly `assetName` (`sha256sum` text or
 * binary form). The signature stays the trust anchor; this catches a release whose checksum and
 * payload disagree, and gives the result a digest an orchestrator can record.
 */
export function parseSha256Sidecar(bytes: Uint8Array, assetName: string): string {
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new DesktopUpdateRefusal("sha256_missing", "the published checksum is not text"); }
  const lines = text.split(/\r?\n/).filter(line => line.trim() !== "");
  const match = lines.length === 1 ? /^([0-9A-Fa-f]{64}) [ *](\S+)\s*$/.exec(lines[0]!) : null;
  if (!match || match[2] !== assetName) {
    throw new DesktopUpdateRefusal("sha256_missing", `the published checksum does not name ${assetName}`);
  }
  return match[1]!.toLowerCase();
}

/** The SHA-256 of `bytes`, which must equal `expected`. */
export function verifySha256(bytes: Uint8Array, expected: string): string {
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expected.toLowerCase()) {
    throw new DesktopUpdateRefusal("sha256_mismatch", "the downloaded file does not match the published SHA-256 checksum");
  }
  return actual;
}

/** How a published version relates to the installed one; only "newer" is installed. */
export function compareToInstalled(installed: string, candidate: string): "newer" | "same" | "older" | "unknown" {
  const left = parseStrictSemver(installed);
  const right = parseStrictSemver(candidate);
  if (!left || !right) return "unknown";
  const order = compareStrictSemver(right, left);
  return order > 0 ? "newer" : order < 0 ? "older" : "same";
}
