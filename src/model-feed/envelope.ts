import { decodePublicKey, verifyMinisignBytes, type MinisignKey } from "../update/minisign.mjs";
import { MODEL_FEED_MAX_BYTES, MODEL_FEED_SCHEMA, parseModelFeedPayload, type ModelFeed, type ModelFeedParseError } from "./index";

/** The only envelope schema accepted by the model-feed loader. */
export const MODEL_FEED_ENVELOPE_SCHEMA = "ocx.model-feed.envelope/1" as const;
/** The exact trusted-comment format signed with every model-feed envelope. */
export const MODEL_FEED_TRUSTED_COMMENT_FORMAT = "OpenCodex model feed ocx.model-feed/1 revision {revision}" as const;
/** Envelope bytes are bounded before JSON or base64 decoding, including payload and signature base64 overhead. */
export const MODEL_FEED_ENVELOPE_MAX_BYTES = Math.ceil(MODEL_FEED_MAX_BYTES * 4 / 3) + 12_000;

// This list is intentionally separate from src/desktop-update/trust.ts. It is empty until the
// publishing workflow and owner approval ship a real model-feed key.
const MODEL_FEED_TRUSTED_KEY_TEXTS: readonly string[] = Object.freeze([]);
export const MODEL_FEED_TRUSTED_KEYS: readonly MinisignKey[] = Object.freeze(
  MODEL_FEED_TRUSTED_KEY_TEXTS.slice(0, 2).map(decodePublicKey),
);

export type ModelFeedEnvelopeError =
  | "invalid-input"
  | "envelope-too-large"
  | "invalid-utf8"
  | "invalid-json"
  | "noncanonical-json"
  | "unknown-field"
  | "invalid-envelope"
  | "invalid-base64"
  | "no-trusted-key"
  | "untrusted-key"
  | "signature-invalid"
  | "trusted-comment-mismatch"
  | "payload-invalid";

export type ModelFeedEnvelopeResult =
  | {
    readonly ok: true;
    readonly feed: ModelFeed;
    readonly ignored: Readonly<Partial<Record<string, number>>>;
    readonly envelopeBytes: Uint8Array;
    readonly payloadBytes: Uint8Array;
    readonly trustedComment: string;
  }
  | { readonly ok: false; readonly error: ModelFeedEnvelopeError | ModelFeedParseError };

interface EnvelopeObject {
  schema: typeof MODEL_FEED_ENVELOPE_SCHEMA;
  payload: string;
  signature: string;
}
function strictBase64(value: unknown): Uint8Array | null {
  if (typeof value !== "string" || value.length === 0 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return null;
  try {
    const bytes = Buffer.from(value, "base64");
    return bytes.toString("base64") === value ? new Uint8Array(bytes) : null;
  } catch {
    return null;
  }
}

function parseEnvelope(bytes: Uint8Array, maxBytes: number): EnvelopeObject | { error: ModelFeedEnvelopeError } {
  if (!(bytes instanceof Uint8Array)) return { error: "invalid-input" };
  if (bytes.byteLength > maxBytes) return { error: "envelope-too-large" };
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { return { error: "invalid-utf8" }; }
  if (text.startsWith("\ufeff")) return { error: "noncanonical-json" };
  let parsed: unknown;
  try { parsed = JSON.parse(text) as unknown; }
  catch { return { error: "invalid-json" }; }
  if (JSON.stringify(parsed) !== text) return { error: "noncanonical-json" };
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { error: "invalid-envelope" };
  const root = parsed as Record<string, unknown>;
  const fields = Object.keys(root);
  if (fields.some(field => !["schema", "payload", "signature"].includes(field))) return { error: "unknown-field" };
  if (root.schema !== MODEL_FEED_ENVELOPE_SCHEMA || typeof root.payload !== "string" || typeof root.signature !== "string") {
    return { error: "invalid-envelope" };
  }
  return { schema: MODEL_FEED_ENVELOPE_SCHEMA, payload: root.payload, signature: root.signature };
}

function trustedCommentRevision(comment: string): number | null {
  const prefix = MODEL_FEED_TRUSTED_COMMENT_FORMAT.slice(0, MODEL_FEED_TRUSTED_COMMENT_FORMAT.indexOf("{revision}"));
  if (!comment.startsWith(prefix)) return null;
  const raw = comment.slice(prefix.length);
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const revision = Number(raw);
  return Number.isSafeInteger(revision) ? revision : null;
}

function isKeyMismatch(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "MINISIGN_KEY_MISMATCH";
}

/** Verify the envelope, its exact trusted comment and then parse the signed payload. */
export function verifyModelFeedEnvelope(
  bytes: Uint8Array,
  trustedKeys: readonly MinisignKey[] = MODEL_FEED_TRUSTED_KEYS,
  options: { readonly maxEnvelopeBytes?: number } = {},
): ModelFeedEnvelopeResult {
  const parsed = parseEnvelope(bytes, options.maxEnvelopeBytes ?? MODEL_FEED_ENVELOPE_MAX_BYTES);
  if ("error" in parsed) return { ok: false, error: parsed.error };
  const payloadBytes = strictBase64(parsed.payload);
  const signatureBytes = strictBase64(parsed.signature);
  if (!payloadBytes || !signatureBytes) return { ok: false, error: "invalid-base64" };
  if (payloadBytes.byteLength > MODEL_FEED_MAX_BYTES) return { ok: false, error: "payload-invalid" };
  if (trustedKeys.length === 0) return { ok: false, error: "no-trusted-key" };

  let signatureKeyId: string | null = null;
  try {
    const signatureText = new TextDecoder("utf-8", { fatal: true }).decode(signatureBytes);
    const lines = signatureText.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
    const packet = strictBase64(lines[1]);
    if (packet && packet.byteLength >= 10) signatureKeyId = Buffer.from(packet).subarray(2, 10).toString("hex");
  } catch { /* verifyMinisignBytes reports the fixed signature error below */ }
  if (signatureKeyId !== null && !trustedKeys.slice(0, 2).some(key => key.keyId === signatureKeyId)) {
    return { ok: false, error: "untrusted-key" };
  }

  let verifiedComment: string | undefined;
  let sawMatchingKey = false;
  for (const key of trustedKeys.slice(0, 2)) {
    try {
      const verification = verifyMinisignBytes(payloadBytes, parsed.signature, key);
      sawMatchingKey = true;
      verifiedComment = verification.trustedComment;
      break;
    } catch (error) {
      if (!isKeyMismatch(error)) sawMatchingKey = true;
    }
  }
  if (!verifiedComment) return { ok: false, error: sawMatchingKey ? "signature-invalid" : "untrusted-key" };
  const commentRevision = trustedCommentRevision(verifiedComment);
  if (commentRevision === null) return { ok: false, error: "trusted-comment-mismatch" };

  // This is deliberately the first call to parseModelFeedPayload. Signature and trusted-comment
  // verification must complete before any signed payload is interpreted.
  const result = parseModelFeedPayload(payloadBytes);
  if (!result.ok) return { ok: false, error: result.error };
  if (result.feed.schema !== MODEL_FEED_SCHEMA || result.feed.revision !== commentRevision) {
    return { ok: false, error: "trusted-comment-mismatch" };
  }
  return {
    ok: true,
    feed: result.feed,
    ignored: result.ignored,
    envelopeBytes: new Uint8Array(bytes),
    payloadBytes: new Uint8Array(payloadBytes),
    trustedComment: verifiedComment,
  };
}
