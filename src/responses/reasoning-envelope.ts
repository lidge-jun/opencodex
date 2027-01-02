/**
 * Anthropic extended-thinking signature round-trip through Codex's `encrypted_content` slot.
 *
 * Anthropic requires the previous assistant turn's `thinking`/`redacted_thinking` blocks to be
 * replayed VERBATIM (with their signatures) while extended thinking is enabled; a signature-less
 * replay 400s ("Expected `thinking` or `redacted_thinking`, but found `tool_use`"). Codex round-trips
 * whatever `encrypted_content` a reasoning output item carries (include: reasoning.encrypted_content
 * is set whenever reasoning is on — codex-rs client.rs), so the proxy smuggles the real Anthropic
 * signature (and any redacted blocks) inside a transparent `ocxr1:` + base64(JSON) envelope.
 *
 * Native OpenAI-encrypted blobs (no ocxr1 prefix) are left untouched by the decoder, and the
 * passthrough scrub strips ocxr1 envelopes before native forwarding.
 */

import { createTranslatorBudget, type TranslatorBudget } from "../lib/translator-budget";
import { jsonUtf8Bytes } from "../lib/json-byte-size";
import type { OcxMessage } from "../types";

export const OCX_REASONING_PREFIX = "ocxr1:";
export const MAX_CHECKPOINT_RECEIPTS = 4096;

/**
 * Whether a value is a reasoning envelope written by a newer build (`ocxr2:` and later).
 *
 * The version lives in the prefix, and `ocxr<N>:` is reserved for this proxy at every N, as
 * `ocxr1:` already is: a Messages signature is one bare string, so nothing but its spelling can say
 * who wrote it. This build cannot read such a payload, so callers treat it like a provider's
 * ciphertext: carried byte-for-byte, never decoded, and never wrapped in a v1 envelope, where it
 * would pass for a signature some provider issued.
 */
export function isFutureReasoningEnvelope(value: string): boolean {
  return /^ocxr(?!1:)[1-9]\d*:/.test(value);
}

export interface ReasoningEnvelope {
  /** Anthropic thinking-block signature (signature_delta), if captured. */
  sig?: string;
  /** OpenCodex route proof for this exact Messages envelope. Never forwarded as a signature. */
  ant?: string;
  checks?: string[];
  /** Immediately preceding output item owned by this late turn signature. */
  aft?: string;
  /** ID of the immediately following commentary copy of this signed thinking block. */
  upd?: string;
  /** Raw redacted_thinking block data payloads, order preserved. */
  red?: string[];
  /**
   * Hidden thinking text (hideThinkingSummary providers): the signature signs this exact text,
   * so replay needs it even though the visible summary was suppressed.
   */
  txt?: string;
  /** The item's visible summary is a display copy of the raw text in `txt`. */
  rawSummary?: true;
  /**
   * Kiro's reasoning blob from `reasoningContentEvent`: a KMS-encrypted value that is opaque to the
   * proxy (the GPT-5.6 family sends it as `signature`, other models as the base64
   * `redactedContent`, and the value carries a tag naming which one — see
   * src/adapters/kiro/reasoning.ts). Kiro's own CLI replays it on the matching
   * `assistantResponseMessage` to preserve model reasoning across turns, so it round-trips here the
   * same way a signature does.
   */
  krc?: string;
  /**
   * A Responses provider's own `encrypted_content` for one reasoning item, minted while serving
   * `model` (the client-facing model the Claude route was asked for). The Claude route has no
   * other channel to hand a provider its reasoning back: the body is `store: false` and Claude
   * Code replays only the thinking block. `src/claude/inbound.ts` restores it only for a request
   * naming the same model, so a model switch cannot carry it to a provider that cannot decrypt it.
   */
  nat?: NativeReasoning;
}

export interface NativeReasoning {
  /** The provider's opaque `encrypted_content`, verbatim. */
  enc: string;
  /** Client-facing model the item was produced for. */
  model: string;
  /** Route-bound HMAC for this exact ciphertext. */
  tag: string;
  /** The provider's reasoning item id, when it sent one. */
  id?: string;
}

function decodeNativeReasoning(value: unknown): NativeReasoning | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { enc, model, id, tag } = value as { enc?: unknown; model?: unknown; id?: unknown; tag?: unknown };
  if (typeof enc !== "string" || enc.length === 0 || typeof model !== "string" || model.length === 0 || typeof tag !== "string" || tag.length === 0) return undefined;
  return typeof id === "string" && id.length > 0 ? { enc, model, tag, id } : { enc, model, tag };
}

export function encodeReasoningEnvelope(envelope: ReasoningEnvelope, budget?: TranslatorBudget): string {
  const activeBudget = budget ?? createTranslatorBudget();
  try {
    const jsonBytes = jsonUtf8Bytes(envelope);
    const base64Bytes = 4 * Math.ceil(jsonBytes / 3);
    // Reserve before materialization: UTF-16 JSON, UTF-8 buffer, base64 string,
    // and the prefixed result may coexist. Returned-value ownership stays with
    // callers, whose existing retained accounting must not be charged twice here.
    const reservation = activeBudget.reserveTransient(
      Math.max(
        3 * jsonBytes + 4 * base64Bytes + 2 * OCX_REASONING_PREFIX.length,
        8 * (OCX_REASONING_PREFIX.length + base64Bytes),
      ),
      { kind: "reasoning" },
    );
    try {
      return OCX_REASONING_PREFIX + Buffer.from(JSON.stringify(envelope), "utf-8").toString("base64");
    } finally {
      reservation.release();
    }
  } finally {
    if (!budget) activeBudget.dispose();
  }
}

/**
 * Whether a thinking part's `signature` is an attestation some provider issued, rather than
 * the serialized reasoning item the parser parks in the same field.
 *
 * `src/responses/parser.ts` stores `JSON.stringify(reasoningItem)` on an UNSIGNED thinking
 * part so the opaque item survives a same-provider round trip. Every adapter that forwards a
 * signature upstream is forwarding an opaque attestation, and a provider asked to verify our
 * own parser state cannot recognize it. The predicate lives beside the envelope code that owns
 * this field's representation rather than in one adapter, because a private second copy is how
 * the side that writes the field and a side that reads it come to disagree about what it holds.
 *
 * This is a deny-list for exactly that one shape, not a guess at what an attestation looks
 * like. `src/adapters/anthropic.ts` applies a stricter allow-list on top of it, because an
 * Anthropic signature has a known base64 spelling; that shape is a fact about Anthropic's wire
 * and is not assumed of any other provider's token here.
 */
export function isProviderIssuedThinkingSignature(
  signature: string | undefined,
): signature is string {
  if (typeof signature !== "string" || signature.length === 0) return false;
  if (!signature.startsWith("{")) return true;
  try {
    const parsed: unknown = JSON.parse(signature);
    return !parsed || typeof parsed !== "object" || Array.isArray(parsed)
      || (parsed as { type?: unknown }).type !== "reasoning";
  } catch {
    return true;
  }
}

/**
 * Whether a value has the spelling of a signature Anthropic issued. An allow-list on top of
 * `isProviderIssuedThinkingSignature`: Anthropic's signature is base64, so item ids and the
 * parser's serialized placeholder never pass. Shared by the adapter, which forwards only such a
 * signature, and the Chat `reasoning_details` carrier, which accepts and emits only such a one.
 */
export function isLikelyRealAnthropicThinkingSignature(signature: string | undefined): signature is string {
  if (typeof signature !== "string" || signature.length < 16) return false;
  if (/^(fc|call|msg|rs|resp|reasoning|item|ws|tool|func|function)[-_]/i.test(signature)) return false;
  return /^[A-Za-z0-9+/_=-]+$/.test(signature);
}

/**
 * Whether any assistant turn replays a signed or redacted Anthropic thinking block. Such a block is
 * bound to the exact conversation that produced it, so callers must not rewrite earlier history.
 */
export function messagesCarryThinkingReplay(messages: readonly OcxMessage[]): boolean {
  return messages.some(message => message.role === "assistant"
    && message.content.some(part => part.type === "thinking"
      && (isLikelyRealAnthropicThinkingSignature(part.signature)
        || part.redacted?.some(data => typeof data === "string" && data.length > 0))));
}

/** Decode an ocxr1 envelope; returns null for native (OpenAI-encrypted) blobs or garbage. */
export function decodeReasoningEnvelope(encryptedContent: string, budget?: TranslatorBudget): ReasoningEnvelope | null {
  if (!encryptedContent.startsWith(OCX_REASONING_PREFIX)) return null;
  const activeBudget = budget ?? createTranslatorBudget();
  try {
    // Also bound already-encoded replay before slicing, decoding, or parsing it.
    // Eight bytes per code unit conservatively covers the string/buffer copies.
    const reservation = activeBudget.reserveTransient(8 * encryptedContent.length, { kind: "reasoning" });
    try {
      const parsed: unknown = JSON.parse(Buffer.from(encryptedContent.slice(OCX_REASONING_PREFIX.length), "base64").toString("utf-8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const obj = parsed as { sig?: unknown; red?: unknown };
      const envelope: ReasoningEnvelope = {};
      if (typeof obj.sig === "string") envelope.sig = obj.sig;
      if (Object.hasOwn(parsed, "ant")) {
        const tag = (parsed as { ant?: unknown }).ant;
        envelope.ant = typeof tag === "string" && /^[a-f0-9]{64}$/.test(tag) ? tag : "";
        const checks = (parsed as { checks?: unknown }).checks;
        if (checks !== undefined) {
          if (Array.isArray(checks) && checks.length > 0 && checks.length <= MAX_CHECKPOINT_RECEIPTS
            && checks.every(v => typeof v === "string" && /^[a-zA-Z0-9_-]{43}$/.test(v))) envelope.checks = checks;
          else envelope.ant = "";
        }
      }
      const aft = (parsed as { aft?: unknown }).aft;
      if (typeof aft === "string" && aft.length > 0) envelope.aft = aft;
      const upd = (parsed as { upd?: unknown }).upd;
      if (typeof upd === "string" && /^msg_[a-f0-9]{32}$/.test(upd)) envelope.upd = upd;
      if (Array.isArray(obj.red)) {
        const red = obj.red.filter((r): r is string => typeof r === "string");
        if (red.length > 0) envelope.red = red;
      }
      const txt = (parsed as { txt?: unknown }).txt;
      const hasTxt = typeof txt === "string";
      if (hasTxt) envelope.txt = txt;
      if (hasTxt && (parsed as { rawSummary?: unknown }).rawSummary === true) envelope.rawSummary = true;
      const krc = (parsed as { krc?: unknown }).krc;
      if (typeof krc === "string" && krc.length > 0) envelope.krc = krc;
      const nat = decodeNativeReasoning((parsed as { nat?: unknown }).nat);
      if (nat) envelope.nat = nat;
      return envelope.sig || envelope.red || hasTxt || envelope.krc || envelope.nat ? envelope : null;
    } catch {
      return null;
    } finally {
      reservation.release();
    }
  } finally {
    if (!budget) activeBudget.dispose();
  }
}

/**
 * Whether this item is a bridge raw-summary display copy. Both the explicit rawSummary
 * envelope and the older txt-only envelope with its single verbatim summary are restored
 * into the raw reasoning channel by the Responses serializer. A destination that blanks
 * raw content cannot read either copy.
 */
export function isReasoningDisplayCopy(record: {
  summary?: unknown;
  encrypted_content?: unknown;
}, envelope?: ReasoningEnvelope | null): boolean {
  if (typeof record.encrypted_content !== "string" || !record.encrypted_content.startsWith(OCX_REASONING_PREFIX)
    || !Array.isArray(record.summary) || record.summary.length === 0) return false;
  const parsed = envelope === undefined ? decodeReasoningEnvelope(record.encrypted_content) : envelope;
  if (!parsed || parsed.txt === undefined) return false;
  if (parsed.rawSummary === true) return true;
  // Older bridge output had no marker and was recognized only when text was the envelope's
  // sole field. Signed envelopes keep their provider-authored summary on the display channel.
  if (Object.keys(parsed).length !== 1) return false;
  const [part] = record.summary;
  return record.summary.length === 1 && !!part && typeof part === "object" && !Array.isArray(part)
    && (part as { type?: unknown }).type === "summary_text"
    && (part as { text?: unknown }).text === parsed.txt;
}
