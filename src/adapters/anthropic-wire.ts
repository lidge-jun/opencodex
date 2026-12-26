import { keepAnthropicReplayBlock } from "./anthropic-rejection-memo";
import { anthropicDeclaredTools } from "./anthropic-tool-catalog";
import { anthropicReplayContent } from "./anthropic-replay";
import type { IncomingMeta } from "./base";
import { type AdapterTierMetadata } from "../providers/fastwire";
import { ANTHROPIC_FAST_MODE_BETA } from "../providers/anthropic-fast";
import { createToolCallIdAllocator } from "./tool-call-id";
import type {
  AdapterEvent,
  OcxAssistantMessage,
  OcxContentPart,
  OcxParsedRequest,
  OcxProviderConfig,
  OcxTextContent,
  OcxThinkingContent,
  OcxToolCall,
  OcxToolResultMessage,
  OcxUsage,
} from "../types";
import { namespacedToolName } from "../types";
import {
  ANTHROPIC_OAUTH_BETA,
  applyClaudeToolPrefix,
  stripClaudeToolPrefix,
} from "../oauth/anthropic";
import { parseDataUrl } from "./image";
import { createAnthropicInputSchemaNormalizer } from "./anthropic-input-schema";
import { identifyRoutedModel } from "./identity";
import { redactSecretString } from "../lib/redact";
import {
  CLAUDE_CODE_HEADERS,
  claudeCodeSessionId,
} from "./client-fingerprint";
import {
  CLAUDE_CLI_SDK_PACKAGE_VERSION,
  CLAUDE_CLI_USER_AGENT,
} from "../providers/claude-cli-identity";
import { buildNonOpenAIToolCatalogNudgeForTools } from "./tool-catalog-nudge";
import { isLikelyRealAnthropicThinkingSignature } from "../responses/reasoning-envelope";
import {
  isReasoningEffortOmitted,
  modelRecordValue,
} from "../reasoning-effort";
import {
  anthropicCacheWrite1hTokens,
  resolveAnthropicCacheRetention,
  type AnthropicCacheRetention,
} from "./anthropic/cache-retention";
import { planAnthropicServerTools } from "./anthropic/advisor-tool";

/** Map a user content part to an Anthropic content block (text or image source). */
function toAnthropicContentPart(p: OcxContentPart): unknown {
  if (p.type === "image") {
    const data = parseDataUrl(p.imageUrl);
    return data
      ? { type: "image", source: { type: "base64", media_type: data.mediaType, data: data.base64 } }
      : { type: "image", source: { type: "url", url: p.imageUrl } };
  }
  if (p.type === "video") return { type: "text", text: "[video]" };
  // The block the caller sent, rebuilt. A Messages-to-Messages route used to reduce it to its
  // title before any adapter ran, so the model was told a document existed rather than given
  // one, and the answer came back looking the same (#5212).
  if (p.type === "document") {
    return {
      type: "document",
      source: { type: "base64", media_type: p.mediaType, data: p.data },
      ...(p.filename !== undefined ? { title: p.filename } : {}),
    };
  }
  // Only tool-result audio reaches this wire: the input media guard refuses it in user content.
  // Messages has no audio block, so say that the clip was not delivered.
  if (p.type === "audio") {
    return { type: "text", text: `${p.text} (not delivered: this model cannot receive audio)` };
  }
  return { type: "text", text: p.text };
}

/** Default `max_tokens` when Codex omits `max_output_tokens`. */
export const DEFAULT_MAX_TOKENS = 8192;
/** Safe ceiling for `max_tokens` (thinking + visible output) across current Claude 4.x models. */
export const REASONING_MAX_TOKENS_CEILING = 32_000;
/** Adaptive-thinking ceiling: max effort budget (32k) + OUTPUT_HEADROOM (8k).
 *  Must exceed REASONING_MAX_TOKENS_CEILING so effort=max actually preserves visible-output room. */
export const ADAPTIVE_THINKING_CEILING = 40_192;
/** Anthropic's documented minimum `thinking.budget_tokens`. */
export const MIN_THINKING_BUDGET = 1024;
/** Visible-output room added above the thinking budget when sizing `max_tokens`. */
export const OUTPUT_HEADROOM = 8192;
/** Minimum visible-output room kept below `max_tokens` (so `max_tokens > budget_tokens` always holds). */
export const OUTPUT_FLOOR = 4096;
const COMPAT_TOOL_PREFIX = "cx_";
type CacheControl = { type: "ephemeral"; ttl?: "1h" | "5m" };
export const MAX_CACHE_BREAKPOINTS = 4;

/** Omitted retention follows the destination default (1h on first-party Anthropic, else 5m). */
export function resolveCacheControl(
  retention: AnthropicCacheRetention | undefined,
  provider: OcxProviderConfig,
): CacheControl | undefined {
  const r = resolveAnthropicCacheRetention(retention, provider);
  if (r === "none") return undefined;
  return r === "long" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
}
// ---------------------------------------------------------------------------
// Prompt-caching breakpoint placement (ported from jawcode)
//
// Strategy: place cache_control breakpoints on up to 4 locations in order
// of stability (most stable first), so Anthropic's cumulative prefix cuts
// maximise cache hits across turns:
//   1. tools (last block)          — changes rarely
//   2. system (last block)         — changes rarely
//   3. penultimate user message    — stable across the current turn
//   4. last user message           — the new turn's content
// ---------------------------------------------------------------------------

function applyCacheControlToLast<T extends Record<string, unknown>>(blocks: T[], cc: CacheControl): void {
  if (blocks.length === 0) return;
  const i = blocks.length - 1;
  blocks[i] = { ...blocks[i], cache_control: cc };
}

function applyCacheControlToLastText(blocks: Array<Record<string, unknown>>, cc: CacheControl): void {
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (blocks[i].type === "text") {
      blocks[i] = { ...blocks[i], cache_control: cc };
      return;
    }
  }
  applyCacheControlToLast(blocks, cc);
}

/** Mark the first text block, the head of a relocated caller system prefix. */
function applyCacheControlToLeadText(blocks: Array<Record<string, unknown>>, cc: CacheControl): void {
  for (let i = 0; i < blocks.length; i++) {
    if (blocks[i].type === "text") {
      blocks[i] = { ...blocks[i], cache_control: cc };
      return;
    }
  }
}

/**
 * Prepend caller instructions without inserting text into a tool-result turn. Assistant-leading
 * histories get a separate initial user turn, leaving existing call/result pairs adjacent.
 */
export function prependTextToFirstUserMessage(messages: unknown[], texts: string[]): void {
  const blocks = texts.map(text => ({ type: "text", text }));
  const first = messages[0] as Record<string, unknown> | undefined;
  if (!first || first.role !== "user") {
    messages.unshift({ role: "user", content: blocks });
    return;
  }
  if (typeof first.content === "string") {
    first.content = [...blocks, { type: "text", text: first.content }];
    return;
  }
  if (Array.isArray(first.content)) {
    first.content = [...blocks, ...(first.content as unknown[])];
    return;
  }
  messages.unshift({ role: "user", content: blocks });
}

type PromptCachingOptions = {
  maxExplicitBreakpoints?: number;
  skipLastUser?: boolean;
  /**
   * The caller's system prompt travels as the head of the first user turn (OAuth). Cache that
   * prefix instead of the single identity block in the top-level system array, so independent
   * requests that share the caller prompt can reuse it.
   */
  relocatedSystemPrefix?: boolean;
  /** The last system block is the caller's uncached per-turn tail; mark the block before it. */
  uncachedSystemTail?: boolean;
};

/** Place explicit cache_control breakpoints on the built Anthropic body. */
export function applyPromptCaching(
  body: Record<string, unknown>,
  cc: CacheControl | undefined,
  options: PromptCachingOptions = {},
): void {
  if (!cc) return;
  const explicitLimit = options.maxExplicitBreakpoints ?? MAX_CACHE_BREAKPOINTS;
  if (explicitLimit <= 0) return;

  const messages = body.messages as Array<Record<string, unknown>> | undefined;

  // Skip if external breakpoints are already present on messages.
  if (messages) {
    for (const msg of messages) {
      if (Array.isArray(msg.content)) {
        if ((msg.content as Array<Record<string, unknown>>).some(b => b.cache_control != null)) return;
      }
    }
  }

  let used = 0;

  // 1. tools
  const tools = body.tools as Array<Record<string, unknown>> | undefined;
  if (tools && tools.length > 0) {
    applyCacheControlToLast(tools, cc);
    used++;
  }
  if (used >= explicitLimit) return;

  // 2. system, or the caller prefix relocated to the first user turn
  const system = body.system as Array<Record<string, unknown>> | undefined;
  const relocated = options.relocatedSystemPrefix === true ? messages?.[0] : undefined;
  if (relocated !== undefined && relocated.role === "user") {
    if (typeof relocated.content === "string") {
      relocated.content = [{ type: "text", text: relocated.content, cache_control: cc }];
    } else if (Array.isArray(relocated.content) && relocated.content.length > 0) {
      applyCacheControlToLeadText(relocated.content as Array<Record<string, unknown>>, cc);
    }
    used++;
  } else if (system && system.length > 0) {
    const i = system.length - (options.uncachedSystemTail && system.length > 1 ? 2 : 1);
    system[i] = { ...system[i], cache_control: cc };
    used++;
  }
  if (used >= explicitLimit || !messages) return;

  // Locate user-role message indexes.
  const userIdxs: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === "user") userIdxs.push(i);
  }

  // 3. penultimate user message
  if (userIdxs.length >= 2) {
    const msg = messages[userIdxs[userIdxs.length - 2]];
    if (typeof msg.content === "string") {
      msg.content = [{ type: "text", text: msg.content, cache_control: cc }];
    } else if (Array.isArray(msg.content) && msg.content.length > 0) {
      applyCacheControlToLastText(msg.content as Array<Record<string, unknown>>, cc);
    }
    used++;
  }
  if (used >= explicitLimit || options.skipLastUser) return;

  // 4. last user message
  if (userIdxs.length >= 1) {
    const msg = messages[userIdxs[userIdxs.length - 1]];
    if (typeof msg.content === "string") {
      msg.content = [{ type: "text", text: msg.content, cache_control: cc }];
    } else if (Array.isArray(msg.content) && msg.content.length > 0) {
      applyCacheControlToLastText(msg.content as Array<Record<string, unknown>>, cc);
    }
  }
}

/**
 * The fast-mode wire this request should carry, if any. Only a settled `set` decision on a
 * declared `anthropic-speed` wire emits it, and only with the value that wire maps canonical
 * Fast to; everything else (drop, forwarded caller tiers, a declaration for another wire)
 * sends no `speed`, which is the API's standard speed.
 */
export function anthropicFastSpeed(
  parsed: OcxParsedRequest,
  provider: OcxProviderConfig,
): { value: string; betas: readonly string[] } | undefined {
  const decision = parsed.options.tierDecision;
  if (decision?.kind !== "set") return undefined;
  const wire = parsed.options.tierObservation?.fastWire ?? provider.fastWire ?? null;
  if (wire?.kind !== "anthropic-speed") return undefined;
  if (decision.value !== wire.canonicalToWire.priority) return undefined;
  return { value: decision.value, betas: wire.betas?.length ? wire.betas : [ANTHROPIC_FAST_MODE_BETA] };
}

/** Feed a `usage.speed` echo ("fast" | "standard") to the attempt's tier observer. */
export function observeAnthropicSpeed(usage: unknown, tierMetadata: AdapterTierMetadata | undefined): void {
  if (!tierMetadata || !usage || typeof usage !== "object" || Array.isArray(usage)) return;
  const speed = (usage as { speed?: unknown }).speed;
  if (speed !== undefined) tierMetadata.observeResponseServiceTier(speed);
}

// ---------------------------------------------------------------------------
// Breakpoint cap enforcement — strip excess beyond the 4-breakpoint limit
// ---------------------------------------------------------------------------

function countBreakpoints(body: Record<string, unknown>): number {
  let total = 0;
  const count = (blocks: Array<Record<string, unknown>> | undefined) => {
    if (!blocks) return;
    for (const b of blocks) if (b.cache_control) total++;
  };
  count(body.tools as Array<Record<string, unknown>> | undefined);
  count(body.system as Array<Record<string, unknown>> | undefined);
  const messages = body.messages as Array<Record<string, unknown>> | undefined;
  if (messages) {
    for (const msg of messages) {
      if (Array.isArray(msg.content)) count(msg.content as Array<Record<string, unknown>>);
    }
  }
  return total;
}

export function enforceCacheControlLimit(body: Record<string, unknown>, limit = MAX_CACHE_BREAKPOINTS): void {
  const total = countBreakpoints(body);
  if (total <= limit) return;
  let excess = total - limit;
  // Strip from messages first (least stable), then system, then tools.
  const messages = body.messages as Array<Record<string, unknown>> | undefined;
  if (messages) {
    for (const msg of messages) {
      if (excess <= 0) break;
      if (!Array.isArray(msg.content)) continue;
      for (const block of msg.content as Array<Record<string, unknown>>) {
        if (excess <= 0) break;
        if (block.cache_control) { delete block.cache_control; excess--; }
      }
    }
  }
  const stripBlocks = (blocks: Array<Record<string, unknown>> | undefined) => {
    if (!blocks) return;
    for (const b of blocks) {
      if (excess <= 0) break;
      if (b.cache_control) { delete b.cache_control; excess--; }
    }
  };
  if (excess > 0) stripBlocks(body.system as Array<Record<string, unknown>> | undefined);
  if (excess > 0) stripBlocks(body.tools as Array<Record<string, unknown>> | undefined);
}

// ---------------------------------------------------------------------------
// TTL ordering — Anthropic requires 1-hour breakpoints before 5-minute ones
// ---------------------------------------------------------------------------

export function normalizeTtlOrdering(body: Record<string, unknown>): void {
  const allBlocks: Array<Record<string, unknown>> = [];
  const collect = (blocks: Array<Record<string, unknown>> | undefined) => {
    if (!blocks) return;
    for (const b of blocks) if (b.cache_control) allBlocks.push(b);
  };
  collect(body.tools as Array<Record<string, unknown>> | undefined);
  collect(body.system as Array<Record<string, unknown>> | undefined);
  const messages = body.messages as Array<Record<string, unknown>> | undefined;
  if (messages) {
    for (const msg of messages) {
      if (Array.isArray(msg.content)) collect(msg.content as Array<Record<string, unknown>>);
    }
  }
  // Walk forward: once we see a 5-min (no ttl / ttl:"5m"), any subsequent 1h must be demoted.
  let seenShort = false;
  for (const b of allBlocks) {
    const cc = b.cache_control as CacheControl;
    if (cc.ttl !== "1h") {
      seenShort = true;
    } else if (seenShort) {
      // 1h after a short → demote to default (5m)
      delete cc.ttl;
    }
  }
}

export { isLikelyRealAnthropicThinkingSignature };

/**
 * Bridge error fidelity (web-search/images loops): extract a display-safe summary from an
 * Anthropic JSON error envelope so `Provider error <status>` carries the upstream reason.
 * JSON-only extraction — HTML/non-JSON bodies yield "" so raw markup is never echoed.
 */
export function formatAnthropicErrorBody(status: number, _headers: Headers, payloadText: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadText);
  } catch {
    return "";
  }
  const detail = extractAnthropicErrorDetail(parsed);
  if (!detail) return "";
  return redactSecretString(detail).slice(0, 400);
}

export function isAnthropicContentFilterStopReason(
  stopReason: string | undefined,
): stopReason is "refusal" | "content_filter" {
  return stopReason === "refusal" || stopReason === "content_filter";
}

/**
 * Anthropic `refusal` / `content_filter` is a permanent sampling decision, not a disconnect
 * (#4312). Codex does not read `incomplete_details.retryable`: it retries every
 * `response.incomplete`. The explicit `retryable: false` verdict here is the marker the bridge
 * uses to deliver the turn to a Responses client as a terminal `response.failed` instead
 * (`src/bridge/terminal-refusal.ts`); a `done` with that stopReason carries no verdict and
 * stays a plain incomplete. Usage is preserved: a filtered turn still consumed tokens.
 * `max_tokens` stays a `done` so the client can continue from a legitimate truncation.
 */
export function anthropicContentFilterIncomplete(
  stopReason: string,
  usage: OcxUsage | undefined,
): Extract<AdapterEvent, { type: "incomplete" }> {
  return {
    type: "incomplete",
    reason: "content_filter",
    retryable: false,
    message: `upstream ended the turn with stop_reason "${stopReason}"`,
    usage,
  };
}

export function isAnthropicRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function anthropicStructuralValueType(value: unknown): string {
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
}

interface InvalidAnthropicShapeDiagnostic {
  reason: "content_not_array" | "content_block_not_object";
  blockIndex?: number;
  valueType: string;
}

/**
 * Structured refusal for a malformed buffered response body, shaped like the google adapter's
 * `invalidGoogleShapeEvent` so an operator reading a log can tell which rung failed: the content
 * container, or one block inside an otherwise well-formed container.
 */
export function invalidAnthropicShapeEvent(
  diagnostic: InvalidAnthropicShapeDiagnostic,
): Extract<AdapterEvent, { type: "error" }> {
  const at = diagnostic.blockIndex !== undefined ? `; blockIndex=${diagnostic.blockIndex}` : "";
  const subject = diagnostic.reason === "content_not_array" ? "content" : "content block";
  return {
    type: "error",
    message: `anthropic response contained invalid ${subject} (${diagnostic.reason}${at}; valueType=${diagnostic.valueType})`,
    status: 502,
    errorType: "upstream_error",
  };
}

function extractAnthropicErrorDetail(parsed: unknown): string | undefined {
  if (typeof parsed === "string") return parsed.trim() || undefined;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const obj = parsed as Record<string, unknown>;
  // Anthropic envelope: { type: "error", error: { type, message } }; tolerate a bare
  // { error: { message } } and a string error field.
  const err = obj.error;
  if (typeof err === "string" && err.trim()) return err.trim();
  if (err !== null && typeof err === "object" && !Array.isArray(err)) {
    const e = err as Record<string, unknown>;
    const msg = e.message;
    if (typeof msg !== "string" || !msg.trim()) return undefined;
    const type = e.type;
    return typeof type === "string" && type.trim()
      ? `${type.trim()}: ${msg.trim()}`
      : msg.trim();
  }
  return undefined;
}

export function usesNativeAnthropicEndpoint(provider: OcxProviderConfig): boolean {
  try {
    return new URL(provider.baseUrl).hostname === "api.anthropic.com";
  } catch {
    throw new Error(`anthropic provider has malformed baseUrl: ${provider.baseUrl}`);
  }
}

/** Normalize provider baseUrl paths ending in `/`, `/v1`, or `/v1/messages` to `{origin}/v1/messages`. */
export function anthropicMessagesUrl(baseUrl: string): string {
  try {
    new URL(baseUrl);
  } catch {
    throw new Error(`anthropic provider has malformed baseUrl: ${baseUrl}`);
  }
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  const root = trimmed.replace(/\/v1\/messages\/?$/i, "").replace(/\/v1\/?$/i, "").replace(/\/+$/, "");
  return `${root}/v1/messages`;
}

function synthesizeToolUseId(): string {
  return `toolu_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

/**
 * A tool_use id that a client can actually echo back. `??` only catches a missing
 * field, so an Anthropic-compatible relay that sends `""` or `"   "` produced a
 * call whose id round-trips as blank — the next turn then cannot pair the result
 * with its call. Treat blank as absent and synthesize (#765).
 */
export function usableToolUseId(id: unknown): string {
  return typeof id === "string" && id.trim() ? id : synthesizeToolUseId();
}

/**
 * Bound repair for a malformed tool-arguments string under the compatibility profile (#658):
 * a gateway such as AgentRouter can concatenate JSON objects (`{}{"value":42}`). Find the
 * last parseable JSON object by scanning suffixes from each object-open brace and prefixes
 * ending at each object-close brace. Both scans walk backwards from the end trying at most
 * `maxCandidates` positions, so no offset index is ever materialized: a brace-dense hostile
 * input costs at most 2 × maxCandidates bounded JSON.parse attempts and no extra storage.
 * Inputs above MAX_REPAIRABLE_TOOL_ARGUMENT_BYTES are not repaired at all.
 */
const MAX_REPAIRABLE_TOOL_ARGUMENT_BYTES = 1024 * 1024;

/**
 * Whether `input` encodes to more than `max` UTF-8 bytes, with an early exit so the check
 * itself never allocates a copy of a hostile string. `string.length` counts UTF-16 code
 * units, which undercounts astral text by 2x against a byte budget.
 */
function utf8BytesExceed(input: string, max: number): boolean {
  let bytes = 0;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length
      && input.charCodeAt(i + 1) >= 0xdc00 && input.charCodeAt(i + 1) <= 0xdfff) {
      // A complete surrogate pair is one 4-byte scalar. Anything else — a high surrogate
      // followed by another high surrogate or a non-surrogate — encodes as two separate
      // U+FFFD replacements, so the next unit must NOT be skipped.
      bytes += 4;
      i++;
    } else bytes += 3; // lone surrogates encode as U+FFFD (3 bytes)
    if (bytes > max) return true;
  }
  return false;
}

function lastValidJsonObject(input: string, maxCandidates: number): string | undefined {
  const tryParseObject = (candidate: string): string | undefined => {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return candidate;
    } catch { /* keep scanning */ }
    return undefined;
  };
  let scanFrom = input.length - 1;
  for (let tried = 0; tried < maxCandidates && scanFrom >= 0; tried++) {
    const open = input.lastIndexOf("{", scanFrom);
    if (open === -1) break;
    const repaired = tryParseObject(input.slice(open));
    if (repaired !== undefined) return repaired;
    scanFrom = open - 1;
  }
  scanFrom = input.length - 1;
  for (let tried = 0; tried < maxCandidates && scanFrom >= 0; tried++) {
    const close = input.lastIndexOf("}", scanFrom);
    if (close === -1) break;
    const repaired = tryParseObject(input.slice(0, close + 1));
    if (repaired !== undefined) return repaired;
    scanFrom = close - 1;
  }
  return undefined;
}

export function toolUseArguments(input: unknown, lenient = false): string {
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) return "{}";
    try {
      JSON.parse(trimmed);
      return trimmed;
    } catch {
      if (lenient && !utf8BytesExceed(trimmed, MAX_REPAIRABLE_TOOL_ARGUMENT_BYTES)) {
        const repaired = lastValidJsonObject(trimmed, 32);
        if (repaired !== undefined) return repaired;
      }
      // A tool call's arguments must be a JSON object. Re-encoding an unparseable string as a
      // JSON *string* is the double-encoding #765 reports: the caller then receives
      // `"get weather"` where an object was required and the tool call is unusable either way.
      // An empty object at least fails in the tool's own argument validation.
      return "{}";
    }
  }
  return JSON.stringify(input ?? {});
}

/**
 * Whether arguments assembled from a stream's `input_json_delta` fragments are usable.
 * A tool block that sent no fragments at all is fine — that is a no-argument call. Anything
 * else has to parse, because unlike the non-stream path the fragments have already been
 * forwarded to the client and cannot be repaired after the fact.
 */
export function streamedToolArgumentsParse(assembled: string): boolean {
  const trimmed = assembled.trim();
  if (!trimmed) return true;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

/** A server tool's complete streamed input; undefined when it cannot be recovered. */
export function serverToolInput(json: string): Record<string, unknown> | undefined {
  try {
    const input = JSON.parse(json) as unknown;
    return isAnthropicRecord(input) ? input : undefined;
  } catch {
    return undefined;
  }
}

function anthropicKeyUsesBearer(provider: OcxProviderConfig): boolean {
  return provider.apiKeyTransport === "bearer";
}

/** The `anthropic-version` every Messages request from this proxy pins. */
export const ANTHROPIC_API_VERSION = "2023-06-01";

/**
 * The fixed headers of every Messages request this proxy builds, before credentials. Shared by
 * the adapter and the managed native lane so both pin the same version and client identity.
 */
export function anthropicBaseRequestHeaders(stream: boolean | undefined): Record<string, string> {
  return {
    "Content-Type": "application/json",
    "anthropic-version": ANTHROPIC_API_VERSION,
    "Accept": stream ? "text/event-stream" : "application/json",
    "User-Agent": `@anthropic-ai/sdk/${CLAUDE_CLI_SDK_PACKAGE_VERSION}`,
  };
}

/** The configured credential used by the non-OAuth Messages serializer. */
export function anthropicApiKeyForRequest(provider: OcxProviderConfig): string | undefined {
  return provider.authMode !== "oauth" && typeof provider.apiKey === "string" ? provider.apiKey : undefined;
}

/** Key-auth credential placement: `x-api-key`, or a bearer when the provider asks for one. */
export function applyAnthropicKeyAuth(headers: Record<string, string>, provider: OcxProviderConfig): void {
  const apiKey = anthropicApiKeyForRequest(provider);
  if (apiKey === undefined) return;
  if (anthropicKeyUsesBearer(provider)) headers["Authorization"] = `Bearer ${apiKey}`;
  else headers["x-api-key"] = apiKey;
}

export function resolveTranslatedAnthropicSessionKey(parsed: OcxParsedRequest, incoming?: IncomingMeta): string | undefined {
  return parsed._codexOwnThreadId?.trim()
    || parsed._clientThreadId?.trim()
    || (parsed.options.promptCacheKey?.trim() || undefined)
    || incoming?.headers?.get("x-claude-code-session-id")?.trim()
    || incoming?.headers?.get("session_id")?.trim()
    || incoming?.headers?.get("session-id")?.trim()
    || incoming?.headers?.get("thread-id")?.trim()
    || undefined;
}

/**
 * OAuth (Claude Pro/Max) credential placement: the bearer, the OAuth beta pair and the Claude
 * Code client fingerprint. Shared by the adapter and the managed native lane.
 */
export function applyAnthropicOAuthAuth(headers: Record<string, string>, accessToken: string, sessionKey?: string | null): void {
  headers["Authorization"] = `Bearer ${accessToken}`;
  headers["anthropic-beta"] = ANTHROPIC_OAUTH_BETA;
  headers["User-Agent"] = CLAUDE_CLI_USER_AGENT;
  // Match the real Claude Code CLI request fingerprint: a valid OAuth token with an empty
  // header set is a non-first-party signature. (cch billing-header signing is intentionally
  // out of scope — brittle and version-coupled.)
  Object.assign(headers, CLAUDE_CODE_HEADERS);
  headers["X-Claude-Code-Session-Id"] = claudeCodeSessionId(accessToken, sessionKey);
  headers["x-client-request-id"] = crypto.randomUUID();
}

/** The provider's Messages endpoint, refusing a base URL with an unresolved `{placeholder}`. */
export function resolveAnthropicMessagesUrl(provider: Pick<OcxProviderConfig, "baseUrl">): string {
  const url = anthropicMessagesUrl(provider.baseUrl);
  // indexOf instead of a regex: \{[^}]*\} is quadratic on brace-only input (CodeQL js/polynomial-redos).
  const openBrace = url.indexOf("{");
  const closeBrace = openBrace === -1 ? -1 : url.indexOf("}", openBrace);
  const unresolvedPlaceholder = closeBrace === -1 ? undefined : url.slice(openBrace, closeBrace + 1);
  if (unresolvedPlaceholder) {
    throw new Error(`anthropic baseUrl contains unresolved ${unresolvedPlaceholder}`);
  }
  return url;
}

/** Map a Responses reasoning effort to an Anthropic extended-thinking budget (tokens, >= 1024). */
export function reasoningBudget(effort: string): number {
  switch (effort) {
    case "minimal": return 1024;
    case "low": return 4096;
    case "high": return 16384;
    case "xhigh": return 24576;
    case "max": return 32000;
    case "medium":
    default: return 8192;
  }
}

/** `output_config.effort` accepts low|medium|high|xhigh|max — "minimal" is rejected with a 400. */
export function adaptiveEffort(effort: string): string {
  return effort === "minimal" ? "low" : effort;
}

export function defaultReasoningEffort(provider: OcxProviderConfig, modelId: string): string | undefined {
  const value = modelRecordValue(provider.modelDefaultReasoningEfforts, modelId);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  // `__omit__` means "send no reasoning field", not "an effort literally named
  // __omit__". Without this the sentinel reached the wire as
  // `output_config.effort: "__omit__"` on adaptive models, and enabled budget
  // thinking on the rest — the opposite of what it asks for (#2432).
  if (!trimmed || isReasoningEffortOmitted(trimmed)) return undefined;
  return trimmed;
}

export function usageFromAnthropic(usage: unknown): OcxUsage | undefined {
  if (!isAnthropicRecord(usage)) return undefined;
  const tokens = (key: string): number | undefined => {
    const value = usage[key];
    if (value === undefined) return 0;
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
  };
  const input = tokens("input_tokens");
  const output = tokens("output_tokens");
  const read = tokens("cache_read_input_tokens");
  const write = tokens("cache_creation_input_tokens");
  // Invalid upstream usage is unreported, not a measured zero or a string that
  // can pass through aggregation into a human-readable usage report.
  if (input === undefined || output === undefined || read === undefined || write === undefined) return undefined;
  const hasCache = usage.cache_read_input_tokens !== undefined || usage.cache_creation_input_tokens !== undefined;
  // Anthropic reports input_tokens EXCLUSIVE of cache read/write; normalize to the
  // canonical inclusive convention (types.ts OcxUsage / devlog 070).
  const inputTokens = input + read + write;
  if (!Number.isFinite(inputTokens)) return undefined;
  // Thinking is a reported subset of output, not extra billable output or an
  // estimate from visible summaries. Invalid optional detail leaves totals intact.
  const thinking = isAnthropicRecord(usage.output_tokens_details) ? usage.output_tokens_details.thinking_tokens : undefined;
  const reasoningOutputTokens = typeof thinking === "number" && Number.isFinite(thinking) && thinking >= 0 && thinking <= output ? thinking : undefined;
  const write1h = anthropicCacheWrite1hTokens(usage, write);
  return {
    inputTokens,
    outputTokens: output,
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
    ...(hasCache ? {
      cachedInputTokens: read,
      cacheReadInputTokens: read,
      cacheCreationInputTokens: write,
      ...(write1h !== undefined ? { cacheCreation1hInputTokens: write1h } : {}),
    } : {}),
  };
}

export type PendingAnthropicUsage = Record<string, unknown> | null | undefined;

export function mergeAnthropicUsage(base: PendingAnthropicUsage, next: unknown): PendingAnthropicUsage {
  // null remembers an invalid observation. A later partial cumulative frame
  // cannot re-establish the missing totals, while an absent update changes nothing.
  if (base === null) return null;
  if (next === undefined) return base;
  if (!isAnthropicRecord(next)) return null;
  // Anthropic `message_delta.usage` values are CUMULATIVE; adding them to the
  // message_start snapshot double-counted output tokens. Later frames win per key.
  const merged = { ...base, ...next };
  return usageFromAnthropic(merged) === undefined ? null : merged;
}

export function buildToolNameTransforms(provider: OcxProviderConfig): { toWire: (name: string) => string; fromWire: (name: string) => string } {
  if (provider.authMode === "oauth") {
    return { toWire: applyClaudeToolPrefix, fromWire: stripClaudeToolPrefix };
  }
  if (provider.escapeBuiltinToolNames === true) {
    return {
      toWire: (name) => name.startsWith(COMPAT_TOOL_PREFIX) ? name : COMPAT_TOOL_PREFIX + name,
      fromWire: (name) => name.startsWith(COMPAT_TOOL_PREFIX) ? name.slice(COMPAT_TOOL_PREFIX.length) : name,
    };
  }
  return { toWire: (name) => name, fromWire: (name) => name };
}

function toAnthropicToolResult(msg: OcxToolResultMessage, wireCallId: string): Record<string, unknown> {
  // Anthropic tool_result accepts a string OR content blocks — render images natively
  // (e.g. Codex view_image output) instead of dropping them.
  let content: string | unknown[];
  if (typeof msg.content === "string") {
    // Anthropic rejects tool_result with empty text content blocks.
    content = msg.content || "(empty tool output)";
  } else {
    const parts = (msg.content as OcxContentPart[])
      .map(toAnthropicContentPart)
      .filter(p => !((p as { type?: string }).type === "text" && !(p as { text?: string }).text));
    content = parts.length > 0 ? parts : "(empty tool output)";
  }
  return {
    type: "tool_result",
    tool_use_id: wireCallId,
    content,
    ...(msg.isError ? { is_error: true } : {}),
  };
}

function unrepresentableToolCallText(tc: OcxToolCall, wireName: string): string {
  const args = typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments);
  return `[tool_use without a usable id: ${wireName}]\n${args}`;
}

function orphanToolResultText(msg: OcxToolResultMessage): string {
  const label = msg.toolName ? `${msg.toolName} (${msg.toolCallId})` : msg.toolCallId;
  const content = typeof msg.content === "string"
    ? msg.content
    : JSON.stringify(msg.content);
  return `[tool_result without adjacent tool_use: ${label}]\n${content}`;
}

function conversationalContent(content: string | OcxContentPart[]): string | unknown[] {
  // Anthropic rejects empty string text content blocks.
  if (typeof content === "string") return content || "(empty)";
  const parts = content
    .map(toAnthropicContentPart)
    .filter(p => !((p as { type?: string }).type === "text" && !(p as { text?: string }).text));
  return parts.length > 0 ? parts : "(empty)";
}

function orphanToolResultContent(msg: OcxToolResultMessage): string | unknown[] {
  if (typeof msg.content === "string" || !msg.content.some(p => p.type === "image" || p.type === "audio")) {
    return orphanToolResultText(msg);
  }
  const label = msg.toolName ? `${msg.toolName} (${msg.toolCallId})` : msg.toolCallId;
  return [
    { type: "text", text: `[tool_result without adjacent tool_use: ${label}]` },
    ...msg.content
      .map(toAnthropicContentPart)
      .filter(p => !((p as { type?: string }).type === "text" && !(p as { text?: string }).text)),
  ];
}

/**
 * AgentRouter answers 400 `content-blocked` when the first user message is not in English
 * (#2074), while the same request in English returns 200. The gateway is inspecting the opening
 * user content, so an Anthropic `system` string cannot reach it — the framing has to sit in the
 * first user turn.
 */
export function messagesToAnthropicFormat(
  parsed: OcxParsedRequest,
  toolNames: { toWire: (name: string) => string },
  serverReplay?: ReadonlyMap<string, readonly Record<string, unknown>[]>,
  relocateCallerSystem = false,
): { system: string[]; callerSystem: string[]; messages: unknown[]; thinkingAfterSearchReplay: boolean } {
  // The client's server-tool exchanges go back ahead of the block they preceded. Their anchors are
  // unique in the caller's history (replayedAnthropicServerBlocks drops repeated ones); each is used once.
  const pendingReplay = new Map(serverReplay);
  const replayed = (anchor: string) => {
    const blocks = pendingReplay.get(anchor) ?? [];
    pendingReplay.delete(anchor);
    return blocks;
  };
  // One allocator for the whole request: a tool_result must resolve to the SAME wire id its
  // call got, and two distinct raw ids must never collapse into one. Conforming ids are claimed
  // first so a rewritten id can never squat on an id another call legitimately owns.
  const callIds = createToolCallIdAllocator();
  const replayIds = parsed._replayedWebSearchCells?.length
    ? new Set(parsed._replayedWebSearchCells.map(cell => cell.callId)) : undefined;
  let replayedSearchResult = false;
  let thinkingAfterSearchReplay = false;
  for (const message of parsed.context.messages) {
    if (message.role === "assistant") {
      for (const part of (message as OcxAssistantMessage).content) {
        if (part.type === "toolCall") callIds.reserve((part as OcxToolCall).id);
      }
    } else if (message.role === "toolResult") {
      callIds.reserve((message as OcxToolResultMessage).toolCallId);
    }
  }
  const toolCatalogNudge = buildNonOpenAIToolCatalogNudgeForTools(
    anthropicDeclaredTools(parsed),
    undefined,
    tool => toolNames.toWire(namespacedToolName(tool.namespace, tool.name)),
  );
  const { systemPrompt: originalSystem = [], proxySystemPrompt: originalOwned = [] } = parsed.context;
  // Translate only the name in the runtime-owned notice, using the same mapping as the tool catalog.
  const systemPrompt = [...originalSystem];
  const proxySystemPrompt = originalOwned.map(part => {
    if (part.advisorToolName === undefined || systemPrompt[part.blockIndex] !== part.suffix) return part;
    const wireName = toolNames.toWire(part.advisorToolName);
    const suffix = wireName === part.advisorToolName
      ? part.suffix
      : part.suffix
        .split("`" + part.advisorToolName + "`").join("`" + wireName + "`")
        .split("`tools." + part.advisorToolName + "`").join("`tools." + wireName + "`");
    systemPrompt[part.blockIndex] = suffix;
    return { ...part, suffix };
  });
  const promptParts = relocateCallerSystem && proxySystemPrompt.length > 0
    ? systemPrompt.flatMap((text, blockIndex) => {
      const owned = proxySystemPrompt.find(part => part.blockIndex === blockIndex);
      if (!owned) return [text];
      const caller = text.slice(0, -owned.suffix.length);
      return caller ? [caller] : [];
    })
    : systemPrompt;
  const toolGuidance = toolCatalogNudge ? [toolCatalogNudge] : [];
  const systemParts = relocateCallerSystem ? promptParts : [...promptParts, ...toolGuidance];
  // End a block at the caller's cached prefix so its breakpoint skips the per-turn tail.
  const prefix = parsed._anthropicSystemCachePrefix
    ? identifyRoutedModel(parsed._anthropicSystemCachePrefix, parsed.modelId) : undefined;
  const head = prefix && systemParts[0] ? identifyRoutedModel(systemParts[0], parsed.modelId) : systemParts[0];
  const texts = prefix && head?.startsWith(`${prefix}\n\n`)
    ? [prefix, [head.slice(prefix.length + 2), ...systemParts.slice(1)].join("\n\n")]
    : [systemParts.join("\n\n")];
  const normalized = texts.map(text => identifyRoutedModel(text, parsed.modelId)).filter(Boolean);
  const callerSystem = relocateCallerSystem ? normalized : [];
  const system = relocateCallerSystem
    ? [...proxySystemPrompt.map(({ suffix }) => suffix.trimStart()), ...toolGuidance]
      .map(text => identifyRoutedModel(text, parsed.modelId)).filter(Boolean)
    : normalized;
  const messages: unknown[] = [];

  for (let i = 0; i < parsed.context.messages.length; i++) {
    const msg = parsed.context.messages[i];
    switch (msg.role) {
      case "user":
      case "developer":
        messages.push({ role: "user", content: conversationalContent(msg.content) });
        break;
      case "assistant": {
        const aMsg = msg as OcxAssistantMessage;
        const preface: unknown[] = [];

        const toolUses: unknown[] = [];
        const originalOrder: unknown[] = [];
        const appendPreface = (block: unknown) => { preface.push(block); originalOrder.push(block); };
        let signed = false;
        const toolUseIds: string[] = [];
        for (const part of aMsg.content) {
          if (part.type === "text") {
            const text = (part as OcxTextContent).text;
            for (const b of replayed(`text:${text}`)) appendPreface(b);
            if (text) appendPreface({ type: "text", text });
          } else if (part.type === "thinking") {
            const t = part as OcxThinkingContent;
            // Server blocks that preceded this reasoning keep their place, even when it is dropped below.
            for (const data of t.redacted ?? []) for (const b of replayed(`redacted:${data}`)) appendPreface(b);
            for (const b of replayed(`thinking:${t.signature}`)) appendPreface(b);
            // History minted under another serving identity (or already rejected as opaque) is not
            // this destination's to verify: drop its opaque blocks, as the Responses passthrough does.
            if (parsed._stripReasoningEncryptedContent === true) continue;
            // Redacted blocks replay verbatim FIRST (they preceded the visible thinking block
            // in the original stream order preserved by the bridge envelope).
            for (const data of t.redacted ?? []) {
              appendPreface({ type: "redacted_thinking", data });
            }
            if (isLikelyRealAnthropicThinkingSignature(t.signature)) {
              signed = true;
              appendPreface({ type: "thinking", thinking: t.thinking, signature: t.signature });
            }
          } else if (part.type === "toolCall") {
            const tc = part as OcxToolCall;
            for (const b of replayed(`call:${tc.id}`)) appendPreface(b);
            const flatName = namespacedToolName(tc.namespace, tc.name);
            // Normalized here, and identically for the matching tool_result above, so a history
            // replayed from another provider path keeps its call/result pairing (#1767).
            // No raw fallback: restoring an empty/unusable id puts a value on the wire Anthropic
            // rejects. An unrepresentable call becomes text instead, and its result follows it there.
            const wireCallId = callIds.allocate(tc.id);
            if (wireCallId === undefined) {
              appendPreface({ type: "text", text: unrepresentableToolCallText(tc, toolNames.toWire(flatName)) });
              continue;
            }
            toolUseIds.push(wireCallId);
            const block = { type: "tool_use", id: wireCallId, name: toolNames.toWire(flatName), input: tc.arguments };
            toolUses.push(block);
            originalOrder.push(block);
          }
        }
        // Anthropic treats text/thinking after tool_use as ending the tool turn, which makes
        // earlier tool_use ids look unpaired (#620 / common multi-step history shape).
        const captured = anthropicReplayContent(aMsg);
        if (captured) {
          const expected = toolUses as Array<{ id: string; name: string }>;
          const actual = captured.filter(block => block.type === "tool_use");
          if (actual.length !== expected.length || actual.some((block, index) => block.id !== expected[index]?.id || block.name !== expected[index]?.name)) {
            throw new Error("Anthropic search replay tool identity changed");
          }
        }
        const content = (captured ?? (signed ? originalOrder : [...preface, ...toolUses])).filter(block => keepAnthropicReplayBlock(parsed, block as Record<string, unknown>));
        if (content.length === 0) break;
        // Only count thinking that survived the destination and rejection filters.
        if (replayedSearchResult && !thinkingAfterSearchReplay) {
          thinkingAfterSearchReplay = content.some(block => isAnthropicRecord(block)
            && (block.type === "thinking" || block.type === "redacted_thinking"));
        }
        messages.push({ role: "assistant", content });
        if (toolUseIds.length > 0) {
          const requiredIds = new Set(toolUseIds);
          const resultBlocks: Record<string, unknown>[] = [];
          const orphanBlocks: unknown[] = [];
          const seen = new Set<string>();
          // Codex records developer messages of a running turn (a PostToolUse hook note, a context
          // notice) between a call and that call's own result. Hold them and release them in order
          // after the last awaited result, as the openai-chat and ollama-native adapters do. A user
          // or assistant message still ends the search, so a result behind it stays an orphan.
          const awaited = new Set(toolUseIds);
          let end = i + 1;
          for (let k = end; k < parsed.context.messages.length; k++) {
            const next = parsed.context.messages[k];
            if (next.role === "developer") continue;
            if (next.role !== "toolResult") break;
            const id = callIds.lookup(next.toolCallId);
            if ((id !== undefined && awaited.delete(id)) || k === end) end = k + 1;
          }
          const deferred: unknown[] = [];
          for (let j = i + 1; j < end; j++) {
            const tr = parsed.context.messages[j];
            if (tr.role !== "toolResult") {
              if (tr.role === "developer") deferred.push({ role: "user", content: conversationalContent(tr.content) });
              continue;
            }
            // Match on the WIRE id. requiredIds holds normalized ids, so comparing the raw result id
            // made every rewritten pair lose its result to orphan text and gain a synthetic
            // missing-result block. lookup() never mints an id: a result with no call stays orphan.
            const wireResultId = callIds.lookup(tr.toolCallId);
            if (wireResultId !== undefined && requiredIds.has(wireResultId) && !seen.has(wireResultId)) {
              // Match the parser's raw ID only after the allocator has paired this result
              // on the wire. Long or colliding IDs may have been rewritten.
              if (replayIds?.has(tr.toolCallId)) replayedSearchResult = true;
              resultBlocks.push(toAnthropicToolResult(tr, wireResultId));
              seen.add(wireResultId);
            } else {
              const orphan = orphanToolResultContent(tr);
              // Behind a held message an unpaired output keeps its place there, as its own turn.
              if (deferred.length > 0) deferred.push({ role: "user", content: orphan });
              else orphanBlocks.push(...(typeof orphan === "string" ? [{ type: "text", text: orphan }] : orphan));
            }
          }
          for (const id of toolUseIds) {
            if (!seen.has(id)) {
              resultBlocks.push({
                type: "tool_result",
                tool_use_id: id,
                content: "[missing tool_result for this tool_use in history]",
                is_error: true,
              });
            }
          }
          messages.push({ role: "user", content: [...resultBlocks, ...orphanBlocks] }, ...deferred);
          i = end - 1;
        }
        break;
      }
      case "toolResult": {
        // A standalone Anthropic tool_result is invalid unless it immediately follows an
        // assistant tool_use. Preserve text and images as user content without fabricating a pairing.
        messages.push({ role: "user", content: orphanToolResultContent(msg as OcxToolResultMessage) });
        break;
      }
    }
  }

  // Newer Anthropic models reject assistant-tail histories as prefill:
  // "This model does not support assistant message prefill. The conversation must end with a user message."
  // previous_response_id expansion with empty new input, interrupted-turn replay, and web-search sidecar
  // first iterations can all reach this; Kiro uses the same "(continue)" nudge precedent (src/adapters/kiro.ts:283).
  if (messages.length === 0) {
    messages.push({ role: "user", content: "(continue)" });
  } else if ((messages[messages.length - 1] as { role?: string }).role === "assistant") {
    messages.push({ role: "user", content: "(continue)" });
  }

  return { system, callerSystem, messages, thinkingAfterSearchReplay };
}

export function toolsToAnthropicFormat(parsed: OcxParsedRequest, toolNames: { toWire: (name: string) => string }): unknown[] | undefined {
  if (!parsed.context.tools || parsed.context.tools.length === 0) return undefined;
  const tools = anthropicDeclaredTools(parsed);
  if (tools.length === 0) return undefined;
  const normalizeInputSchema = createAnthropicInputSchemaNormalizer();
  const converted = tools.map(t => ({
    name: toolNames.toWire(namespacedToolName(t.namespace, t.name)),
    description: t.description,
    input_schema: normalizeInputSchema(t.parameters),
    // Anthropic is the target that DEFINES both of these, and both were dropped while the
    // OpenAI Chat adapter already forwarded strict (#5210). Only an explicit `true` is
    // emitted: the Messages inbound records an absent strict as `false`, so a false here
    // cannot be distinguished from silence and must not become an opt-out on the wire.
    ...(t.strict === true ? { strict: true } : {}),
    ...(t.allowedCallers !== undefined ? { allowed_callers: [...t.allowedCallers] } : {}),
  }));
  return converted;
}

/**
 * Appends the Claude client's typed server tools this destination receives
 * (`planAnthropicServerTools`) so Anthropic runs them server-side. A same-named function tool
 * wins: the web-search sidecar's `web_search` and the proxy Advisor's `advisor` keep priority,
 * and Anthropic rejects duplicate tool names.
 */
export function withAnthropicServerTools(tools: unknown[] | undefined, parsed: OcxParsedRequest, declared: readonly Record<string, unknown>[]): unknown[] | undefined {
  const serverTools = declared.filter(t => !parsed.context.tools?.some(f => f.name === t.name));
  if (!serverTools.length) return tools;
  // The caller's breakpoints are dropped on this lane; applyPromptCaching places its own.
  // Deferral is dropped too: this lane sends every tool eagerly, and the last tool takes that
  // breakpoint, which Anthropic rejects on a `defer_loading` tool (Claude Code's Advisor).
  return [...(tools ?? []), ...serverTools.map(t => ({ ...t, cache_control: undefined, defer_loading: undefined }))];
}
