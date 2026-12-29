import { createHash } from "node:crypto";
import type { OcxContentPart, OcxParsedRequest } from "../types";
import { antigravityCliUserAgent, antigravityUserAgent } from "./client-fingerprint";
export { ensureAntigravityClaudeToolCallIds } from "./google-antigravity-tool-ids";

/**
 * Antigravity request User-Agent. Mirrors the real Antigravity IDE UA (`antigravity/ide/{ver}
 * (aidev_client; os_type=windows; arch=amd64)`) so the request fingerprint matches the OAuth
 * credential — the prior literal `"antigravity"` was a giveaway no real client sends.
 */
export const ANTIGRAVITY_REQUEST_UA = antigravityUserAgent();

/** Antigravity CLI User-Agent. */
export const ANTIGRAVITY_CLI_REQUEST_UA = antigravityCliUserAgent();

/**
 * Model discovery (`:fetchAvailableModels`) uses the CLI UA so the Gemini 4 wire ids are listed;
 * under the IDE UA they are absent.
 */
export const ANTIGRAVITY_DISCOVERY_UA = ANTIGRAVITY_CLI_REQUEST_UA;

// Wire ids sent with the CLI User-Agent: every Gemini 4 codename, bare or with a low, medium, high or
// xhigh tier suffix.
const ANTIGRAVITY_CLI_ONLY_WIRE_MODEL = /^gemini-4-[a-z][a-z0-9]*(?:-(?:low|medium|high|xhigh))?$/;

/** The User-Agent an Antigravity inference request for `wireModelId` must carry. */
export function antigravityUserAgentForWireModel(wireModelId: string): string {
  return ANTIGRAVITY_CLI_ONLY_WIRE_MODEL.test(wireModelId) ? ANTIGRAVITY_CLI_REQUEST_UA : ANTIGRAVITY_REQUEST_UA;
}

/**
 * Whether a stored `OcxToolCall.thoughtSignature` is a REAL upstream Gemini signature versus a
 * foreign id that must not be forwarded to Gemini/Antigravity.
 */
export function isLikelyRealThoughtSignature(sig: string | undefined): boolean {
  if (typeof sig !== "string" || sig.length < 16) return false;
  // The validator-bypass sentinel is something WE fabricate for outbound requests when no real signature
  // exists.
  if (sig === "skip_thought_signature_validator" || sig === "context_engineering_is_the_way_to_go") return false;
  // Reject synthetic Responses/tool-call ids and Anthropic tool-use ids (`_` or `-` separators).
  if (/^(fc|ctc|tsc|call|msg|rs|resp|reasoning|item|ws|toolu|tool|func|function)[-_]/i.test(sig)) return false;
  // Real Gemini thought signatures are opaque base64/base64url blobs: only [A-Za-z0-9+/_=-].
  // Anything containing other characters (or whitespace) is not a real signature.
  return /^[A-Za-z0-9+/_=-]+$/.test(sig);
}

function firstUserText(parsed: OcxParsedRequest): string | undefined {
  for (const msg of parsed.context.messages) {
    if (msg.role !== "user") continue;
    if (typeof msg.content === "string") return msg.content;
    // A document part carries text too: ignoring it left a document-only opening turn with no
    // anchor, which silently downgrades the deterministic session id to a random one.
    const first = (msg.content as OcxContentPart[])
      .find(p => (p.type === "text" || p.type === "document") && typeof p.text === "string");
    if (first && (first.type === "text" || first.type === "document")) return first.text;
  }
  return undefined;
}

/** Deterministic Cloud Code Assist session id from the first user message text. */
export function antigravitySessionId(parsed: OcxParsedRequest, accountScope?: string): string {
  // The id must be IDENTICAL on turn N and turn N+1: the replay cache observes thought signatures on turn
  // N's response and re-injects them on turn N+1's request, so a changing id loses the association
  // entirely.
  const text = codexThreadAnchor(parsed).preimage ?? firstUserText(parsed);
  if (!text) return `-${Math.floor(Math.random() * 9e18).toString()}`;
  const scope = parsed._reasoningReplayScope?.current?.credentialDurableIdentity?.trim()
    || parsed._reasoningReplayScope?.current?.credentialIdentity?.trim()
    || accountScope?.trim()
    || "";
  const preimage = scope ? `acct:${scope}\0${text}` : text;
  const digest = createHash("sha256").update(preimage, "utf8").digest();
  const masked = digest.readBigUInt64BE(0) & 0x7fffffffffffffffn;
  return `-${masked.toString()}`;
}

// Codex's stable client thread id, prefixed before hashing so it does not collide with a first user
// message equal to the bare thread id.
function codexThreadAnchor(parsed: OcxParsedRequest): {
  kind: "parent-and-own" | "parent-only" | "absent";
  preimage?: string;
} {
  // `_clientThreadId` carries `x-codex-parent-thread-id`, which every parallel child of one parent
  // presents identically, so anchoring on it alone collapsed concurrent children onto a single upstream
  // Cloud Code Assist session.
  const own = parsed._codexOwnThreadId?.trim();
  const parent = parsed._clientThreadId?.trim();
  if (own && parent) return { kind: "parent-and-own", preimage: `codex-thread:${parent}\u0000${own}` };
  // Parent-only clients keep the anchor they already had.
  if (parent) return { kind: "parent-only", preimage: `codex-thread:${parent}` };
  // A parentless ROOT deliberately omits the parent header.
  return { kind: "absent" };
}

/** Which class of anchor {@link antigravitySessionId} derives this request's session id from. */
export type AntigravitySessionAnchor = "parent-and-own" | "parent-only" | "text" | "none";

export function antigravitySessionAnchor(parsed: OcxParsedRequest): AntigravitySessionAnchor {
  const anchor = codexThreadAnchor(parsed);
  if (anchor.kind !== "absent") return anchor.kind;
  return firstUserText(parsed) ? "text" : "none";
}

/** A Gemini content part as it appears in an Antigravity request body. */
interface GeminiPart {
  thought?: boolean;
  thoughtSignature?: string;
  thought_signature?: string;
  text?: string;
  [key: string]: unknown;
}
interface GeminiContent {
  role?: string;
  parts?: GeminiPart[];
  [key: string]: unknown;
}

function hasSignature(part: GeminiPart): boolean {
  return typeof part.thoughtSignature === "string" && part.thoughtSignature.length > 0
    || typeof part.thought_signature === "string" && part.thought_signature.length > 0;
}

/** Claude-on-Antigravity signature sanitization (the no-cache path). */
export function sanitizeAntigravityClaudeSignatures(contents: unknown[]): unknown[] {
  if (!Array.isArray(contents)) return contents;
  for (const raw of contents as GeminiContent[]) {
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.parts)) continue;
    const isModel = raw.role === "model";
    if (!isModel) {
      // Non-model parts must not carry thought signatures.
      for (const part of raw.parts) {
        delete part.thoughtSignature;
        delete part.thought_signature;
      }
      continue;
    }
    // Model turn: drop thinking blocks lacking a valid signature.
    raw.parts = raw.parts.filter(part => !(part.thought === true && !hasSignature(part)));
  }
  return contents;
}
