import { expandRetainedCompactionInput } from "../../responses/retained-compaction";
import { createHash } from "node:crypto";
import { COMPACT_PROMPT, appendCheckpointContinuationNote, compactionItemToText, decodeCompactionSummary, isCompactionItemType } from "../../responses/compaction";
import { debugProviderDiagnostic } from "../../lib/debug";
import { modelInList } from "../../types";
import { isPlainObject } from "./internal";
import { activateDeferredTool } from "./tool-schema";
import { stripOpenAiOnlyWebSearchFields } from "./web-search";

/**
 * Codex requests output.encrypted_content, which xAI, Meta, Azure and Kimi Code reject with HTTP 400.
 * OpenCode Go uses the same compatibility policy because some of its Responses backends reject it.
 */
export function stripUnsupportedOutputInclude(body: unknown): unknown {
  if (!isPlainObject(body) || !Array.isArray(body.include)) return body;
  const include = body.include.filter(item => item !== "output.encrypted_content");
  if (include.length === body.include.length) return body;
  if (include.length === 0) {
    const { include: _dropped, ...rest } = body;
    return rest;
  }
  return { ...body, include };
}

/** 仅移除已验证孤立边界中无摘要、未被引用的推理项密文，保留整条历史项。 */
export function stripArkKimiOrphanCipher(body: unknown): unknown {
  if (!isPlainObject(body) || !Array.isArray(body.input)) return body;
  const input = body.input;
  const isUser = (item: unknown) => isPlainObject(item) && item.role === "user"
    && (item.type === undefined || item.type === "message");
  const referenced = new Set(input.filter(item => isPlainObject(item) && item.type === "item_reference").map(item => item.id));
  let changed = false;
  const next = input.map((item, i) => {
    // A matching call/result pair is the other confirmed boundary before an orphan.
    const call = input[i - 2], result = input[i - 1];
    const afterTool = isPlainObject(call) && call.type === "function_call"
      && isPlainObject(result) && result.type === "function_call_output"
      && typeof call.call_id === "string" && call.call_id.length > 0 && result.call_id === call.call_id;
    // 仅放宽已配对工具结果之后的 developer 边界，其他角色仍保留密文。
    const following = input[i + 1];
    const developerAfterTool = afterTool && isPlainObject(following) && following.role === "developer"
      && (following.type === undefined || following.type === "message");
    if ((!isUser(result) && !afterTool) || (!isUser(following) && !developerAfterTool) || !isPlainObject(item)
      || item.type !== "reasoning" || !Array.isArray(item.summary) || item.summary.length
      || typeof item.encrypted_content !== "string" || !item.encrypted_content
      || (item.id !== undefined && referenced.has(item.id))
      // Codex can explicitly serialize the absent content channel as null.
      || !Object.keys(item).every(key => ["type", "id", "status", "summary", "encrypted_content"].includes(key)
        || (key === "content" && item.content === null))) return item;
    const { encrypted_content: _cipher, ...rest } = item;
    changed = true;
    return rest;
  });
  return changed ? { ...body, input: next } : body;
}

/** Provider-opaque replay metadata is client history, not an OpenAI input-item field. */
export function stripProviderInputItemMetadata(body: unknown): unknown {
  if (!isPlainObject(body) || !Array.isArray(body.input)) return body;
  let input: unknown[] | undefined;
  for (let index = 0; index < body.input.length; index += 1) {
    const item = body.input[index];
    if (!isPlainObject(item) || !Object.hasOwn(item, "extra_content")) continue;
    const next = { ...item };
    delete next.extra_content;
    input ??= [...body.input];
    input[index] = next;
  }
  return input ? { ...body, input } : body;
}

function isUrlCitationIndex(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Coerce a replayed citation index to a non-negative safe integer, falling back to 0. */
function repairUrlCitationIndex(value: unknown): number {
  if (isUrlCitationIndex(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const index = Number(value);
    if (isUrlCitationIndex(index)) return index;
  }
  return 0;
}

/**
 * OpenAI Responses requires `title` (string) and integer `start_index`/`end_index` on every
 * `url_citation` annotation of a replayed `output_text` part.
 */
export function repairUrlCitationAnnotations(body: unknown): unknown {
  if (!isPlainObject(body) || !Array.isArray(body.input)) return body;
  let input: unknown[] | undefined;
  for (let itemIndex = 0; itemIndex < body.input.length; itemIndex += 1) {
    const item = body.input[itemIndex];
    if (!isPlainObject(item) || !Array.isArray(item.content)) continue;
    let content: unknown[] | undefined;
    for (let partIndex = 0; partIndex < item.content.length; partIndex += 1) {
      const part = item.content[partIndex];
      if (!isPlainObject(part) || part.type !== "output_text" || !Array.isArray(part.annotations)) continue;
      let annotations: unknown[] | undefined;
      for (let annIndex = 0; annIndex < part.annotations.length; annIndex += 1) {
        const ann = part.annotations[annIndex];
        if (!isPlainObject(ann) || ann.type !== "url_citation") continue;
        const titleOk = typeof ann.title === "string";
        const startOk = isUrlCitationIndex(ann.start_index);
        const endOk = isUrlCitationIndex(ann.end_index);
        if (titleOk && startOk && endOk) continue;
        const next: Record<string, unknown> = { ...ann };
        if (!titleOk) next.title = typeof ann.url === "string" ? ann.url : "";
        if (!startOk) next.start_index = repairUrlCitationIndex(ann.start_index);
        if (!endOk) next.end_index = repairUrlCitationIndex(ann.end_index);
        annotations ??= [...part.annotations];
        annotations[annIndex] = next;
      }
      if (!annotations) continue;
      content ??= [...item.content];
      content[partIndex] = { ...part, annotations };
    }
    if (!content) continue;
    input ??= [...body.input];
    input[itemIndex] = { ...item, content };
  }
  return input ? { ...body, input } : body;
}

export function stripInvalidItemIds(body: unknown): unknown {
  if (!isPlainObject(body) || !Array.isArray(body.input)) return body;

  const validPrefixes: Record<string, string> = {
    message: "msg_",
    agent_message: "amsg_",
    reasoning: "rs_",
    function_call: "fc_",
    custom_tool_call: "ctc_",
    tool_search_call: "tsc_",
    web_search_call: "ws_",
  };
  let changed = false;
  const input = body.input.map(item => {
    if (!isPlainObject(item) || typeof item.type !== "string") return item;
    const validPrefix = validPrefixes[item.type];
    if (!validPrefix) return item;
    if (typeof item.id === "string" && item.id.startsWith(validPrefix)) return item;
    if (!("id" in item)) return item;
    changed = true;
    const next = { ...item };
    delete next.id;
    return next;
  });

  return changed ? { ...body, input } : body;
}

// Codex-private tool fields that only the ChatGPT backend understands. Each private bit Codex attaches
// has so far arrived as its own bespoke strip with its own traversal, and the traversals disagreed about
// which containers they covered; a new one should be a row here instead.
const CANONICAL_ONLY_TOOL_FIELDS: readonly { field: string; toolTypes?: ReadonlySet<string>; capabilityGated?: boolean }[] = [
  // ChatGPT's browsing policy bit.
  { field: "external_web_access", toolTypes: new Set(["web_search", "web_search_preview"]), capabilityGated: true },
  // Deferred-discovery marker. `activateDeferredTool` clears it only for tools a `tool_search_output`
  // already loaded, so a still-deferred declaration — including one promoted out of a namespace
  // group — otherwise reaches the wire carrying it.
  { field: "defer_loading" },
];

export function stripCanonicalOnlyToolFields(body: unknown, includeCapabilityGated: boolean): unknown {
  if (!isPlainObject(body)) return body;

  const rewriteTools = (tools: unknown[]): unknown[] => {
    let changed = false;
    const rewritten = tools.map(tool => {
      if (!isPlainObject(tool)) return tool;
      let next = tool;
      for (const { field, toolTypes, capabilityGated } of CANONICAL_ONLY_TOOL_FIELDS) {
        if (capabilityGated && !includeCapabilityGated) continue;
        if (!Object.hasOwn(next, field)) continue;
        if (toolTypes && (typeof next.type !== "string" || !toolTypes.has(next.type))) continue;
        const { [field]: _private, ...rest } = next;
        next = rest;
      }
      if (next === tool) return tool;
      changed = true;
      return next;
    });
    return changed ? rewritten : tools;
  };

  let rewrittenBody = body;
  if (Array.isArray(body.tools)) {
    const tools = rewriteTools(body.tools);
    if (tools !== body.tools) rewrittenBody = { ...rewrittenBody, tools };
  }
  if (!Array.isArray(body.input)) return rewrittenBody;

  let input: unknown[] | undefined;
  for (let index = 0; index < body.input.length; index += 1) {
    const item = body.input[index];
    if (!isPlainObject(item) || item.type !== "additional_tools" || !Array.isArray(item.tools)) continue;
    const tools = rewriteTools(item.tools);
    if (tools === item.tools) continue;
    input ??= [...body.input];
    input[index] = { ...item, tools };
  }
  return input ? { ...rewrittenBody, input } : rewrittenBody;
}

/** Codex keeps this ChatGPT-internal item metadata when its configured provider name is `openai`. */
export function stripInternalChatMessageMetadataPassthrough(body: unknown): unknown {
  if (!isPlainObject(body) || !Array.isArray(body.input)) return body;

  let changed = false;
  const input = body.input.map(item => {
    if (!isPlainObject(item) || !Object.hasOwn(item, "internal_chat_message_metadata_passthrough")) {
      return item;
    }
    changed = true;
    const next = { ...item };
    delete next.internal_chat_message_metadata_passthrough;
    return next;
  });

  return changed ? { ...body, input } : body;
}

/** OpenAI-private TOP-LEVEL request keys, the sibling of `CANONICAL_ONLY_TOOL_FIELDS` one level up. */
const CANONICAL_ONLY_TOP_LEVEL_FIELDS: readonly string[] = [
  // Cyber access program selector, new in Codex 0.155. codex-rs mints it from
  // `cyber_access_program::for_auth`, which filters on ChatGPT auth alone and never on the destination
  // base URL, and serializes it on the Responses request, the compaction input and the WebSocket
  // `response.create` envelope.
  "access_programs",
];

/** Remove the OpenAI-private top-level keys. */
export function stripCanonicalOnlyTopLevelFields(body: unknown): unknown {
  if (!isPlainObject(body)) return body;
  if (!CANONICAL_ONLY_TOP_LEVEL_FIELDS.some(field => Object.hasOwn(body, field))) return body;

  const next = { ...body };
  for (const field of CANONICAL_ONLY_TOP_LEVEL_FIELDS) delete next[field];
  return next;
}

// Top-level keys emitted only by the ChatGPT Codex client (`chatgpt.com/backend-api/codex`) that neither
// third-party Responses gateways nor the public OpenAI API (`api.openai.com/v1/responses`) accept.
const CANONICAL_CHATGPT_ONLY_TOP_LEVEL_FIELDS: readonly string[] = [
  "request_country",
  "client_metadata",
];

/** Remove ChatGPT-Codex-only top-level keys without mutating the caller-owned body. */
export function stripCanonicalOnlyChatgptTopLevelFields(body: unknown): unknown {
  if (!isPlainObject(body)) return body;
  if (!CANONICAL_CHATGPT_ONLY_TOP_LEVEL_FIELDS.some(field => Object.hasOwn(body, field))) return body;

  const next = { ...body };
  for (const field of CANONICAL_CHATGPT_ONLY_TOP_LEVEL_FIELDS) delete next[field];
  return next;
}

/** OpenAI-private input item TYPES, the item-level sibling of the two tables above. */
const CANONICAL_ONLY_INPUT_ITEM_TYPES: ReadonlySet<string> = new Set([
  // Codex 0.164 `ResponseItem::ConfigurationUpdate` ({type, reasoning: {effort}}): a durable
  // reasoning-effort change recorded at its position in history. codex-rs sends it only for a catalog row
  // with `supports_reasoning_effort_updates`, and keeps it in saved history after a model switch.
  "configuration_update",
]);

/** Remove OpenAI-private input items. */
export function isCanonicalOnlyInputItem(item: unknown): boolean {
  return isPlainObject(item)
    && typeof item.type === "string" && CANONICAL_ONLY_INPUT_ITEM_TYPES.has(item.type);
}

export function stripCanonicalOnlyInputItems(body: unknown): unknown {
  if (!isPlainObject(body) || !Array.isArray(body.input)) return body;
  if (!body.input.some(isCanonicalOnlyInputItem)) return body;
  return { ...body, input: body.input.filter(item => !isCanonicalOnlyInputItem(item)) };
}

/** Sampling fields a model on the provider's `noStopModels` / `noPenaltyModels` list rejects on every wire. */
export function stripRejectedSamplingParams(
  body: unknown,
  provider: { noStopModels?: string[]; noPenaltyModels?: string[] },
  modelId: string,
): unknown {
  if (!isPlainObject(body)) return body;
  const dropStop = Object.hasOwn(body, "stop") && modelInList(provider.noStopModels, modelId);
  const penalties = ["presence_penalty", "frequency_penalty"].filter(field => Object.hasOwn(body, field));
  const dropPenalties = penalties.length > 0 && modelInList(provider.noPenaltyModels, modelId);
  if (!dropStop && !dropPenalties) return body;
  const next = { ...body };
  if (dropStop) delete next.stop;
  if (dropPenalties) for (const field of penalties) delete next[field];
  return next;
}

const UNSTORED_ID_KEEPING_TYPES: ReadonlySet<string> = new Set(["web_search_call", "video_metadata_call", "video_read_call"]);

/** When `store: false`, the upstream cannot retrieve stored turns by ID. */
export function stripItemIdsWhenUnstored(
  body: unknown,
  requireCustomCallIds = false,
  preserveIds = false,
): unknown {
  const repairCustomCallIds = requireCustomCallIds === true;
  if (!isPlainObject(body) || (body.store !== false && !repairCustomCallIds)) return body;
  if (!Array.isArray(body.input)) return body;

  let changed = false;
  const input = body.input.map(item => {
    if (!isPlainObject(item)) return item;
    if (repairCustomCallIds && item.type === "custom_tool_call") {
      try {
        if (typeof item.id === "string" && item.id.startsWith("ctc_")) return item;
        if (
          typeof item.call_id !== "string"
          || typeof item.name !== "string"
          || typeof item.input !== "string"
        ) return item;
        const digest = createHash("sha256")
          .update(JSON.stringify([item.call_id, item.name, item.input]))
          .digest("hex")
          .slice(0, 40);
        changed = true;
        debugProviderDiagnostic("openai-responses", "xai-custom-tool-call-id-repaired", {
          hadId: typeof item.id === "string",
        });
        return { ...item, id: `ctc_${digest}` };
      } catch {
        debugProviderDiagnostic("openai-responses", "xai-custom-tool-call-id-unrepaired", {});
        return item;
      }
    }
    if (preserveIds || body.store !== false || !("id" in item) || UNSTORED_ID_KEEPING_TYPES.has(String(item.type))) return item;
    changed = true;
    const next = { ...item };
    delete next.id;
    return next;
  });

  return changed ? { ...body, input } : body;
}

/** Normalize replayed compaction items for the destination backend. */
export function scrubOcxCompactionItems(
  body: unknown,
  destinationDecodesNativeBlob: boolean,
  threadServingIdentityChanged: boolean,
  addContinuationNote = false,
): unknown {
  if (!isPlainObject(body) || !Array.isArray(body.input)) return body;

  const expanded = expandRetainedCompactionInput(body.input) as unknown[];
  let changed = expanded !== body.input;
  let decodedCheckpoint = false;
  const input = expanded.map(item => {
    if (!isPlainObject(item) || !isCompactionItemType(item.type)) return item;
    const encrypted = typeof item.encrypted_content === "string" ? item.encrypted_content : undefined;
    if (encrypted === undefined) return item;
    if (
      decodeCompactionSummary(encrypted) === null
      && destinationDecodesNativeBlob
      && !threadServingIdentityChanged
    ) return item;
    changed = true;
    if (decodeCompactionSummary(encrypted) !== null) decodedCheckpoint = true;
    return {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: compactionItemToText(encrypted) }],
    };
  });

  if (!changed) return body;
  // #6764: a decoded checkpoint is plain user text from here on, so name its role in the
  // instructions. Compaction requests skip this; the summarizer must not be told to continue.
  return addContinuationNote && decodedCheckpoint
    ? { ...body, input, instructions: appendCheckpointContinuationNote(body.instructions) }
    : { ...body, input };
}
