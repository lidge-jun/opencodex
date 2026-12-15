import { namespacedToolName, type AdapterEvent, type OcxParsedRequest, type OcxProviderConfig, type OcxUsage, type TierDecision } from "../../types";
import { catalogModelSupportsReasoningSummaries, nativeEffortClamp } from "../../codex/catalog";
import { decodeReasoningEnvelope, OCX_REASONING_PREFIX } from "../../responses/reasoning-envelope";
import type { TranslatorBudget } from "../../lib/translator-budget";
import { configuredReasoningEfforts, isPersistentReasoningEffort, mapReasoningEffort, modelRecordValue } from "../../reasoning-effort";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-forward-destination";
import { isPlainObject } from "./internal";
import { isModelToolCallType } from "../../responses/client-tool-items";

/** Drop only replayed Responses reasoning items; all other continuation input stays untouched. */
export function dropResponsesReasoningInputItems(body: unknown): unknown {
  if (!isPlainObject(body) || !Array.isArray(body.input)) return body;
  const input = body.input.filter(item => !isPlainObject(item) || item.type !== "reasoning");
  return input.length === body.input.length ? body : { ...body, input };
}

/** Whether the item already carries a non-empty `reasoning_text` content part. */
function hasPlaintextReasoningContent(content: unknown): boolean {
  return Array.isArray(content) && content.some(part =>
    isPlainObject(part)
    && part.type === "reasoning_text"
    && typeof part.text === "string"
    && part.text.length > 0
  );
}

/** Put relabeled bridge output back on the raw channel before applying native replay policy. */
function restoreRawReasoningChannel(rec: Record<string, unknown>, budget?: TranslatorBudget): Record<string, unknown> {
  if (typeof rec.encrypted_content !== "string" || !rec.encrypted_content.startsWith(OCX_REASONING_PREFIX)
    || !Array.isArray(rec.summary) || rec.summary.length === 0) return rec;
  const envelope = decodeReasoningEnvelope(rec.encrypted_content, budget);
  if (envelope?.txt === undefined) return rec;
  // Older bridge output used a txt-only envelope and a single verbatim display part.
  const [part] = rec.summary;
  const legacyDisplayCopy = rec.summary.length === 1 && isPlainObject(part)
    && part.type === "summary_text" && part.text === envelope.txt
    && Object.keys(envelope).length === 1;
  if (envelope.rawSummary !== true && !legacyDisplayCopy) return rec;
  const content = hasPlaintextReasoningContent(rec.content)
    ? rec.content : [{ type: "reasoning_text", text: envelope.txt }];
  return { ...rec, summary: [], content };
}

/**
 * Backfill for a reasoning item that would reach a plaintext-required wire with no
 * `reasoning_text`: its text lived only in ciphertext the provider cannot read and was
 * stripped, so replay the item's `summary_text` as `reasoning_text` — real model output,
 * unlike a fabricated chain — and fall back to the same minimal placeholder the chat
 * adapter emits for `requiresReasoningPlaceholderModels` (#5421). DeepSeek's thinking
 * mode answers a bare emptied item with `The reasoning_text in the thinking mode must
 * be passed back to the API` and aborts the turn.
 */
function plaintextReasoningBackfill(rec: Record<string, unknown>): unknown[] {
  const fromSummary = Array.isArray(rec.summary)
    ? rec.summary
        .filter(part => isPlainObject(part)
          && part.type === "summary_text"
          && typeof part.text === "string"
          && part.text.length > 0)
        .map(part => ({ type: "reasoning_text", text: part.text }))
    : [];
  return fromSummary.length > 0 ? fromSummary : [{ type: "reasoning_text", text: " " }];
}

/**
 * Sanitize reasoning input by field policy, not by preserving each item's shape. Retaining a
 * native `encrypted_content` guarantees only that blob value: `status` is always removed;
 * proxy-owned `ocxr1:` envelopes are always removed; and native blobs are removed when the caller
 * requests stripping after a route-identity change or opaque-blob recovery. On routed/non-OpenAI
 * destinations, a present non-array `content` field is omitted. Otherwise non-empty array content
 * is blanked unless raw reasoning preservation is enabled; removing an `ocxr1:` envelope selects
 * the same blanking path when non-array omission is not active.
 *
 * A reasoning item that arrives with no `summary` key at all also gets an empty one. The field is
 * required on a reasoning input item by the Responses API — a missing one is refused with
 * `Missing required parameter: 'input[N].summary'` before inference — while
 * responsesRequestSchema marks it optional, so such an item passes every local gate and fails only
 * on the wire. This is not gated on the destination, because it reshapes nothing a canonical
 * backend issued: every reasoning item Codex and this proxy emit already carries `summary`, so an
 * item missing the key came from a translated ingress (`/v1/chat/completions`, `/v1/messages`) or
 * a third-party client, and injecting the empty array is the whole shape it was missing.
 */
export function sanitizeReasoningInputContent(
  body: unknown,
  opts?: {
    preserveRawReasoningContent?: boolean;
    translatorBudget?: TranslatorBudget;
    dropNullContentChannel?: boolean;
    stripEncryptedContent?: boolean;
    /**
     * Remove `id` from every reasoning item, with or without a blob, because the ids name items in a
     * store this destination cannot read; see `OcxParsedRequest._dropForeignReasoningItemIds`.
     */
    dropForeignItemId?: boolean;
    /**
     * The destination documents a strict plaintext-replay contract (DeepSeek's Responses
     * thinking mode): every reasoning input item must carry `reasoning_text` content.
     * An item left with none is backfilled from its summary, or with a minimal
     * placeholder, rather than emitted in the shape the upstream 400s on.
     */
    requirePlaintextReasoning?: boolean;
    /**
     * Called once per sanitized body when a reasoning item that carried nonempty plaintext
     * `reasoning_text` was blanked. Observability only; it never changes the body (#6675).
     */
    onPlaintextReasoningBlanked?: () => void;
  },
): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const raw = body as Record<string, unknown>;
  if (!Array.isArray(raw.input)) return body;

  let changed = false;
  let blankedPlaintext = false;
  const input = raw.input.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const original = item as Record<string, unknown>;
    if (original.type !== "reasoning") return item;
    const rec = restoreRawReasoningChannel(original, opts?.translatorBudget);
    const hasRawContent = Array.isArray(rec.content) && rec.content.length > 0;
    // ocxr1 envelopes are proxy-minted (Anthropic signatures), not OpenAI encryption — the native
    // backend cannot decrypt them and would reject the request. Strip regardless of content shape.
    const hasOcxEnvelope = typeof rec.encrypted_content === "string" && rec.encrypted_content.startsWith(OCX_REASONING_PREFIX);
    const hasOutputStatus = Object.prototype.hasOwnProperty.call(rec, "status");
    const hasEncryptedContent = Object.prototype.hasOwnProperty.call(rec, "encrypted_content");
    const missingSummary = !Object.prototype.hasOwnProperty.call(rec, "summary");
    const stripEncryptedContent = hasOcxEnvelope
      || (opts?.stripEncryptedContent === true && hasEncryptedContent);
    // An id-only item is as foreign as one with a blob: a stateful destination still resolves it
    // against its own store.
    const dropItemId = opts?.dropForeignItemId === true
      && Object.prototype.hasOwnProperty.call(rec, "id");
    // Codex serializes an absent reasoning content channel as `"content": null`. The field is
    // optional and null carries nothing, but a strict gateway rejects the item on its declared type
    // — xAI answers `Could not decode the compaction blob`, naming the sibling `encrypted_content`
    // rather than the field it actually refused, which is why this reads as a blob failure. Drop the
    // key so the item matches the shape the upstream issued.
    //
    // Gated to routed destinations. An OpenAI-operated backend rejects a blob-bearing item when its
    // null `content` channel is deleted (`The encrypted content ... could not be verified`); that
    // live result establishes this channel constraint, not whole-item shape preservation. The gate
    // is also why this drop may touch an item that keeps its blob: xAI demonstrably accepts its own
    // blob without the null channel. This is independent of the output-only status removal below.
    const dropNullContentChannel = opts?.dropNullContentChannel === true
      && "content" in rec && !Array.isArray(rec.content);
    // `status` is output-only. Measured OpenAI reasoning items never contain it, and Grok accepts
    // its own encrypted_content with status removed. Keeping a foreign status beside a retained
    // blob makes OpenAI reject the field before blob validation, starving the provenance recovery
    // of the opaque-blob error it needs. Content blanking remains the separate pre-existing rule.
    const stripOutputStatus = hasOutputStatus;
    const blankContent = !dropNullContentChannel
      && !opts?.preserveRawReasoningContent
      && (hasRawContent || hasOcxEnvelope);
    // A strict plaintext-replay destination cannot consume a reasoning item emptied of its
    // `reasoning_text` — the resumed-subagent shape (#5421), where the text lived only in
    // ciphertext the provider cannot read. Backfill after every other strip has run.
    const missingPlaintextReasoning = opts?.requirePlaintextReasoning === true
      && !hasPlaintextReasoningContent(rec.content);
    if (
      !blankContent && !stripOutputStatus && !stripEncryptedContent && !dropNullContentChannel
      && !missingSummary && !dropItemId && !missingPlaintextReasoning
    ) {
      return item;
    }
    changed = true;
    const next: Record<string, unknown> = { ...rec };
    if (missingSummary) next.summary = [];
    if (dropNullContentChannel) delete next.content;
    if (stripOutputStatus) delete next.status;
    if (stripEncryptedContent) delete next.encrypted_content;
    if (dropItemId) delete next.id;
    // Routed models can produce raw `reasoning_text` output items. Codex echoes those in later
    // native GPT requests, but ChatGPT's Responses backend accepts reasoning input only with empty
    // `content`; keep summaries/ids and drop the raw content so native passthrough does not 400.
    // DeepSeek's Responses API instead ACCEPTS plaintext reasoning replay (its compatibility
    // guide merges reasoning items into the adjacent assistant message), so providers flagged
    // `preserveResponsesReasoningContent` keep it — deleting valid replay content there breaks
    // continuations after tool calls (issue #875 family).
    if (blankContent) {
      if (hasPlaintextReasoningContent(rec.content)) blankedPlaintext = true;
      next.content = [];
    }
    if (missingPlaintextReasoning) next.content = plaintextReasoningBackfill(next);
    return next;
  });

  if (blankedPlaintext) opts?.onPlaintextReasoningBlanked?.();
  // Runs after the per-item pass so an item it emptied has already been backfilled, and a
  // placeholder is only invented for a turn that carries no reasoning item at all.
  const withTurnReasoning = opts?.requirePlaintextReasoning === true
    ? backfillBareToolCallTurnReasoning(input)
    : input;
  if (withTurnReasoning !== input) changed = true;
  return changed ? { ...raw, input: withTurnReasoning } : body;
}

/** Assistant-authored history items: what DeepSeek merges into one assistant message. */
function isAssistantTurnItem(item: unknown): boolean {
  if (!isPlainObject(item)) return false;
  // Responses input accepts the message shorthand without `type`. ZCode sends its assistant
  // text that way, directly ahead of the same turn's function calls; reading only a typed
  // `message` would split the turn and place the placeholder backfill after the text, which
  // DeepSeek refuses with the same reasoning_text 400.
  const type = typeof item.type === "string" ? item.type : "role" in item ? "message" : undefined;
  if (type === "reasoning") return true;
  if (type === "message") return item.role === "assistant";
  return type?.endsWith("_call") === true;
}

function isClientToolCallItem(item: unknown): boolean {
  return isPlainObject(item) && typeof item.type === "string" && isModelToolCallType(item.type);
}

/**
 * Give every assistant tool-call turn that has NO reasoning item a minimal plaintext one (#7298).
 *
 * A Combo can serve the turn that issued a tool call on one model and the continuation on
 * another. When the issuing model was a GPT turn that produced no reasoning item (or the item
 * was dropped upstream), the strict destination sees a bare `function_call` and DeepSeek's
 * thinking mode refuses the whole request with `The reasoning_text in the thinking mode must be
 * passed back to the API`. The per-item backfill above cannot help, because there is no item to
 * backfill. This is the Responses-wire twin of the Chat adapter's `reasoning_content: " "`
 * placeholder (#5421): the same single-space text, never fabricated reasoning, inserted at the
 * head of the turn so it precedes the call exactly where a native turn's reasoning would be.
 *
 * A turn is a maximal run of assistant-authored items; any user message or tool output ends it.
 * Turns that already carry a reasoning item, and turns with no client tool call, are untouched.
 */
export function backfillBareToolCallTurnReasoning(input: unknown[]): unknown[] {
  const bareTurnStarts = new Set<number>();
  let turnStart = -1;
  let turnHasReasoning = false;
  let turnHasToolCall = false;
  const closeTurn = (): void => {
    if (turnStart >= 0 && turnHasToolCall && !turnHasReasoning) bareTurnStarts.add(turnStart);
    turnStart = -1;
    turnHasReasoning = false;
    turnHasToolCall = false;
  };
  for (let index = 0; index < input.length; index++) {
    const item = input[index];
    if (!isAssistantTurnItem(item)) {
      closeTurn();
      continue;
    }
    if (turnStart < 0) turnStart = index;
    if ((item as Record<string, unknown>).type === "reasoning") turnHasReasoning = true;
    if (isClientToolCallItem(item)) turnHasToolCall = true;
  }
  closeTurn();
  if (bareTurnStarts.size === 0) return input;
  const result: unknown[] = [];
  for (let index = 0; index < input.length; index++) {
    if (bareTurnStarts.has(index)) {
      result.push({ type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: " " }] });
    }
    result.push(input[index]);
  }
  return result;
}

/**
 * `reasoning.summary: "none"` is an internal "hide the thinking summary" marker: Claude's
 * `thinking.display: "omitted"` maps to it, and the parser reads it into
 * `options.hideThinkingSummary`. It is not a Responses API value (valid: auto, concise,
 * detailed), so drop it from the body that is serialized to the upstream.
 */
export function stripNoneReasoningSummary(body: unknown): unknown {
  if (!isPlainObject(body) || !isPlainObject(body.reasoning) || body.reasoning.summary !== "none") return body;
  const { summary: _summary, ...rest } = body.reasoning;
  const next = { ...body };
  if (Object.keys(rest).length > 0) next.reasoning = rest;
  else delete next.reasoning;
  return next;
}

export function stripUnsupportedReasoningSummaryDelivery(body: unknown, modelId: string): unknown {
  if (catalogModelSupportsReasoningSummaries(modelId) !== false) return body;
  if (!isPlainObject(body) || !isPlainObject(body.stream_options)) return body;
  if (!("reasoning_summary_delivery" in body.stream_options)) return body;

  const streamOptions = { ...body.stream_options };
  delete streamOptions.reasoning_summary_delivery;
  const next = { ...body };
  if (Object.keys(streamOptions).length > 0) next.stream_options = streamOptions;
  else delete next.stream_options;
  return next;
}

/**
 * A false model capability prevents Codex from emitting summary fields after the catalog refresh.
 * Strip them here as well so an already-running client with a stale catalog cannot keep sending an
 * upstream-rejected `reasoning_summary_delivery` value (issue #323).
 */
export function stripDisabledReasoningSummaries(
  body: unknown,
  provider: OcxProviderConfig,
  modelId: string,
): unknown {
  if (modelRecordValue(provider.modelSupportsReasoningSummaries, modelId) !== false || !isPlainObject(body)) {
    return body;
  }

  let changed = false;
  let streamOptions = body.stream_options;
  if (isPlainObject(streamOptions) && Object.hasOwn(streamOptions, "reasoning_summary_delivery")) {
    const { reasoning_summary_delivery: _delivery, ...rest } = streamOptions;
    streamOptions = rest;
    changed = true;
  }

  let reasoning = body.reasoning;
  if (isPlainObject(reasoning)) {
    const { summary: _summary, generate_summary: _generateSummary, ...rest } = reasoning;
    if (_summary !== undefined || _generateSummary !== undefined) {
      reasoning = rest;
      changed = true;
    }
  }

  if (!changed) return body;
  return {
    ...body,
    ...(isPlainObject(streamOptions) && Object.keys(streamOptions).length > 0
      ? { stream_options: streamOptions }
      : { stream_options: undefined }),
    ...(isPlainObject(reasoning) && Object.keys(reasoning).length > 0
      ? { reasoning }
      : { reasoning: undefined }),
  };
}

/**
 * Hide a no-op Responses verbosity control from the wire as well as the catalog. This runs at
 * final serialization so a stale catalog or direct caller cannot bypass the capability. Other
 * `text` settings (notably structured-output `format`) remain untouched.
 */
export function stripDisabledVerbosity(
  body: unknown,
  provider: OcxProviderConfig,
  modelId: string,
): unknown {
  if (modelRecordValue(provider.modelSupportsVerbosity, modelId) !== false || !isPlainObject(body)) {
    return body;
  }
  if (!isPlainObject(body.text) || !Object.hasOwn(body.text, "verbosity")) return body;
  const { verbosity: _verbosity, ...rest } = body.text;
  return {
    ...body,
    ...(Object.keys(rest).length > 0 ? { text: rest } : { text: undefined }),
  };
}

/**
 * `reasoning.enabled` is an OCX inbound compatibility extension, not an OpenAI Responses
 * parameter. Strip it at Responses egress unless a custom destination explicitly declares
 * the gateway-object wire; thinking capability alone does not declare a wire format.
 */
export function stripInternalReasoningEnabled(body: unknown): unknown {
  if (!isPlainObject(body) || !isPlainObject(body.reasoning) || !Object.hasOwn(body.reasoning, "enabled")) {
    return body;
  }
  const { enabled: _enabled, ...reasoning } = body.reasoning;
  return { ...body, ...(Object.keys(reasoning).length > 0 ? { reasoning } : { reasoning: undefined }) };
}

/**
 * Normalize only the delivery enum Codex already emitted. Do not inject a field into callers that
 * did not request summaries, and leave every unconfigured provider/model byte-for-byte unchanged.
 */
export function normalizeConfiguredReasoningSummaryDelivery(
  body: unknown,
  provider: OcxProviderConfig,
  modelId: string,
): unknown {
  const delivery = modelRecordValue(provider.modelReasoningSummaryDelivery, modelId);
  if (delivery === undefined || !isPlainObject(body) || !isPlainObject(body.stream_options)) return body;
  if (!Object.hasOwn(body.stream_options, "reasoning_summary_delivery")) return body;
  if (body.stream_options.reasoning_summary_delivery === delivery) return body;
  return {
    ...body,
    stream_options: {
      ...body.stream_options,
      reasoning_summary_delivery: delivery,
    },
  };
}

/**
 * Apply the routed provider's real effort ladder to an existing Responses reasoning field.
 * Native forward requests keep the server-owned native clamp; unknown third-party ladders stay
 * byte-equivalent instead of acquiring a policy from this adapter.
 */
export function mapRoutedResponsesReasoningEffort(
  body: unknown,
  provider: OcxProviderConfig,
  modelId: string,
): unknown {
  if (!isPlainObject(body) || !isPlainObject(body.reasoning)) return body;
  // Forward-auth endpoints keep their effort untouched, except Codex Persistent. On the canonical
  // ChatGPT destination it takes the native clamp here too, because a provider entry under another
  // name skips the server's native clamp; elsewhere only a routed per-model opt-in receives it.
  if (provider.authMode === "forward") {
    if (!isPersistentReasoningEffort(body.reasoning.effort)) return body;
    if (isCanonicalOpenAiForwardProvider(provider)) {
      const clamped = nativeEffortClamp(modelId, body.reasoning.effort);
      return clamped ? { ...body, reasoning: { ...body.reasoning, effort: clamped } } : body;
    }
  }
  const declaredEfforts = modelRecordValue(provider.modelReasoningEfforts, modelId) ?? provider.reasoningEfforts;
  // An explicitly empty ladder means no effort control, not no reasoning output.
  // Omit only effort so the upstream default applies; unknown/non-rankable ladders stay untouched.
  if (declaredEfforts?.length === 0 && Object.hasOwn(body.reasoning, "effort")) {
    const { effort: _effort, ...reasoning } = body.reasoning;
    return { ...body, reasoning: Object.keys(reasoning).length > 0 ? reasoning : undefined };
  }
  const requested = body.reasoning.effort;
  if (typeof requested !== "string") return body;
  if (configuredReasoningEfforts(provider, modelId) === undefined && !isPersistentReasoningEffort(requested)) return body;

  const mapped = mapReasoningEffort(provider, modelId, requested);
  if (!mapped && isPersistentReasoningEffort(requested)) {
    const { effort: _effort, ...reasoning } = body.reasoning;
    return { ...body, reasoning: Object.keys(reasoning).length > 0 ? reasoning : undefined };
  }
  if (!mapped || mapped === requested) return body;
  return { ...body, reasoning: { ...body.reasoning, effort: mapped } };
}
