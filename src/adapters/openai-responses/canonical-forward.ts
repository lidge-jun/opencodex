import {
  namespacedToolName,
  type AdapterEvent,
  type OcxParsedRequest,
  type OcxProviderConfig,
  type OcxUsage,
  type TierDecision,
} from "../../types";
import { stripItemIdsWhenUnstored } from "./request-strips";
import { isPlainObject } from "./internal";
import { stripPromptCacheBreakpoints } from "./prompt-cache";

/** Remove `previous_response_id` before forwarding. */
export function stripPreviousResponseId(body: unknown, strip: boolean): unknown {
  if (
    !strip ||
    !isPlainObject(body) ||
    !Object.prototype.hasOwnProperty.call(body, "previous_response_id")
  )
    return body;
  const { previous_response_id: _previousResponseId, ...rest } = body;
  return rest;
}

/** Apply the settled tier only to a fresh outbound object; `_rawBody` remains caller-owned. */
export function applyTierDecisionToResponsesBody(
  body: unknown,
  decision: TierDecision | undefined,
): unknown {
  if (!decision || decision.kind === "forward-caller" || !isPlainObject(body)) return body;
  const next: Record<string, unknown> = { ...body };
  if (decision.kind === "set") next.service_tier = decision.value;
  else delete next.service_tier;
  return next;
}

/** Drop request parameters a stateless Responses upstream cannot implement, and pin `store` false. */
export function stripStatefulResponsesParams(body: unknown): unknown {
  if (!isPlainObject(body)) return body;
  const drop = [
    "previous_response_id",
    "conversation",
    "background",
    "metadata",
    "prompt",
  ] as const;
  const present = drop.some((key) => Object.prototype.hasOwnProperty.call(body, key));
  if (!present && body.store === false) return body;
  const next: Record<string, unknown> = { ...body };
  for (const key of drop) delete next[key];
  next.store = false;
  return next;
}

/**
 * Remove top-level parameters a forward destination rejects with `{"detail":"Unsupported parameter:
 * …"}` (strict allowlist).
 */
export function stripUnsupportedForwardParams(body: unknown, canonical: boolean): unknown {
  if (!isPlainObject(body)) return body;
  const drop = canonical
    ? (["metadata", "max_output_tokens", "safety_identifier"] as const)
    : (["metadata"] as const);
  if (!drop.some((key) => Object.hasOwn(body, key))) return body;
  const next: Record<string, unknown> = { ...body };
  for (const key of drop) delete next[key];
  return next;
}

/** Sampling controls the canonical ChatGPT backend rejects; other forward gateways accept them. */
const CANONICAL_FORWARD_UNSUPPORTED_SAMPLING = [
  "temperature",
  "top_p",
  "stop",
  "user",
  "presence_penalty",
  "frequency_penalty",
] as const;

/** Remove sampling controls only the canonical ChatGPT backend rejects. */
export function stripCanonicalForwardSamplingParams(body: unknown): unknown {
  if (!isPlainObject(body)) return body;
  if (
    !CANONICAL_FORWARD_UNSUPPORTED_SAMPLING.some((key) =>
      Object.prototype.hasOwnProperty.call(body, key),
    )
  ) {
    return body;
  }
  const next: Record<string, unknown> = { ...body };
  for (const key of CANONICAL_FORWARD_UNSUPPORTED_SAMPLING) delete next[key];
  return next;
}

/** Return the lossless text represented by one system message, or null when it is multimodal. */
function canonicalForwardSystemText(item: Record<string, unknown>): string | null {
  const content = item.content;
  if (content === undefined) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  let text = "";
  for (const block of content) {
    if (!isPlainObject(block)) return null;
    if (block.type !== "input_text" && block.type !== "text") return null;
    if (typeof block.text !== "string") return null;
    text += block.text;
  }
  return text;
}

/** Only message items may carry privileged system instructions. */
function isCanonicalForwardSystemMessage(item: unknown): item is Record<string, unknown> {
  return (
    isPlainObject(item) &&
    (item.type === undefined || item.type === "message") &&
    item.role === "system"
  );
}

/**
 * The public Responses API accepts input system messages and `truncation`, but the canonical ChatGPT
 * Codex forward endpoint rejects both. The fold is atomic: if any system message contains a non-text
 * block, keep every message in place so the proxy never silently drops multimodal content.
 */
export function normalizeCanonicalForwardPromptEnvelope(body: unknown): unknown {
  if (!isPlainObject(body)) return body;
  const stripTruncation = Object.hasOwn(body, "truncation");
  const input = Array.isArray(body.input) ? body.input : undefined;
  if (!input) {
    if (!stripTruncation) return body;
    const { truncation: _truncation, ...rest } = body;
    return rest;
  }

  const foldedText: string[] = [];
  let sawSystemMessage = false;
  let canFoldAllSystemMessages = true;
  for (const item of input) {
    if (!isCanonicalForwardSystemMessage(item)) continue;
    sawSystemMessage = true;
    const text = canonicalForwardSystemText(item);
    if (text === null) {
      canFoldAllSystemMessages = false;
      break;
    }
    foldedText.push(text);
  }
  if (!stripTruncation && (!sawSystemMessage || !canFoldAllSystemMessages)) return body;

  const next: Record<string, unknown> = { ...body };
  if (stripTruncation) delete next.truncation;
  if (sawSystemMessage && canFoldAllSystemMessages) {
    next.input = input.filter((item) => !isCanonicalForwardSystemMessage(item));
    const folded = foldedText.join("\n\n");
    if (folded !== "") {
      const existing = typeof body.instructions === "string" ? body.instructions : "";
      next.instructions = existing !== "" ? `${existing}\n\n${folded}` : folded;
    }
  }
  return next;
}

/** Posit Assistant can replay client-only cache markers and stored-item references on a `store: false` continuation. */
export function normalizeCanonicalForwardContinuationEnvelope(body: unknown): unknown {
  if (!isPlainObject(body) || !Array.isArray(body.input)) return body;
  let input: unknown[] = body.input;
  let changed = false;
  if (body.store === false) {
    const withoutReferences = input.filter(
      (item) => !isPlainObject(item) || item.type !== "item_reference",
    );
    if (withoutReferences.length !== input.length) {
      input = withoutReferences;
      changed = true;
    }
  }

  const markerRewrite = stripPromptCacheBreakpoints(input, { nodes: 0 });
  if (markerRewrite.complete && markerRewrite.changed) {
    input = markerRewrite.value as unknown[];
    changed = true;
  }
  return changed ? { ...body, input } : body;
}
