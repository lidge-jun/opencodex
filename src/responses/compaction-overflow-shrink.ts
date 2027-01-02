/**
 * Same-route input shrink for a routed compaction whose provider reported a context overflow.
 *
 * codex-rs answers ContextWindowExceeded during local compaction by removing the oldest history
 * item and retrying (core/src/compact.rs). A routed compaction is this proxy's stand-in for that
 * summary, so when an operator opts in (`compactionOverflowShrink`) the recovery wrapper applies
 * the same remedy in one step instead of failing the whole compaction:
 *
 * 1. Oversized tool outputs keep their head and tail under one shared per-output cap.
 * 2. If that is not enough, the oldest model rounds leave, oldest first. A round is one model
 *    response (its reasoning, assistant text and tool calls) plus the outputs answering those
 *    calls, so a call never loses its output and signed reasoning never loses the tool use it
 *    precedes (Anthropic replay rejects a `tool_use` whose thinking block is gone).
 *
 * Reasoning items, assistant messages without text and Anthropic progress mirrors (the visible
 * copy of the reasoning item before it, which the parser skips) never count toward the budget and
 * never leave on their own. Whether a route sends them depends on local retention, the parser and
 * each adapter's replay policy, so they leave only with the round they belong to. A changed input
 * therefore always removes or shortens content the provider receives.
 *
 * Routed compaction replaces images that precede the latest non-empty final answer with a note
 * (`omitEarlierCompactionImages`). When such an image exists, the round holding that final answer
 * stays, so the retry keeps the same omission and never sends an image the first attempt left out.
 * Under `anthropicStableImageHistory` the first Anthropic attempt keeps those images and only the
 * retry omits them, which the same boundary makes possible.
 *
 * User, developer and system messages, earlier compaction items, the compaction trigger, Codex
 * external task input (a call-less `function_call_output` seed, see `task-input.ts`) and any item
 * type this module does not recognize are never removed or rewritten. The budget comes from the
 * provider's own overflow report when its wording carries both numbers, otherwise from a fixed
 * ratio. Items the caller marks as local-only (reasoning held by local retention) are neither
 * counted nor removed, and the caller may give the upstream size of an item whose serialized form
 * differs from what the provider receives. Pure: no I/O, no configuration reads; the caller
 * decides eligibility.
 */
import { anthropicProgressEnvelope, isAnthropicProgressMirror } from "./anthropic-progress";
import { externalTaskInputOutput } from "./task-input";

/** Tool results whose text may be trimmed. Client-owned shell/computer/patch outputs never reach here. */
const TOOL_OUTPUT_TYPES: ReadonlySet<string> = new Set(["function_call_output", "custom_tool_call_output", "tool_search_output"]);
/** Tool calls that pair with an output through `call_id`. */
const TOOL_CALL_TYPES: ReadonlySet<string> = new Set(["function_call", "custom_tool_call", "tool_search_call"]);
/** Items that may leave whole once trimming is not enough. */
const DROPPABLE_TYPES: ReadonlySet<string> = new Set([...TOOL_OUTPUT_TYPES, ...TOOL_CALL_TYPES, "reasoning", "web_search_call"]);
/** Item types the parser reads without starting or ending a turn, so they never split a model round. */
const NON_TURN_TYPES: ReadonlySet<string> = new Set(["additional_tools", "configuration_update", "compaction_trigger"]);

/** Smallest cap for one output, in UTF-16 units. Its text parts share the cap, and each may keep two units less to spare surrogate pairs. */
export const MIN_TOOL_OUTPUT_CHARS = 2_000;
/** Budget fraction when the provider gave no usable numbers. */
export const DEFAULT_SHRINK_RATIO = 0.5;
/** Headroom kept under a reported limit for the compaction prompt, the summary and tokenizer drift. */
export const REPORTED_LIMIT_SAFETY = 0.8;
const MIN_RATIO = 0.05;
const MAX_RATIO = 0.85;

export interface ContextOverflowTokens {
  readonly actual: number;
  readonly limit: number;
}

export interface CompactionOverflowShrink {
  readonly input: unknown[];
  readonly changed: boolean;
  readonly trimmedOutputs: number;
  readonly omittedChars: number;
  readonly droppedItems: number;
  readonly beforeChars: number;
  readonly afterChars: number;
  readonly targetChars: number;
}

export interface CompactionOverflowShrinkOptions {
  /**
   * Items the retried dispatch keeps out of the upstream request and must keep in the input, such
   * as reasoning held by local reasoning retention. They stay in place, do not count toward the
   * size and never join a round.
   */
  readonly localOnly?: (item: unknown) => boolean;
  /**
   * Upstream size of an item whose serialized form differs from what the provider receives, such
   * as an earlier retained compaction envelope. Undefined keeps the serialized size.
   */
  readonly sentChars?: (item: unknown) => number | undefined;
}

type Item = Record<string, unknown>;
const isRecord = (value: unknown): value is Item => !!value && typeof value === "object" && !Array.isArray(value);
const isMessage = (item: Item, role: string): boolean => (item.type === "message" || item.type === undefined) && item.role === role;

/** An assistant message from which the parser builds no text, so no route sends content for it. */
function isTextlessAssistant(item: Item): boolean {
  if (!isMessage(item, "assistant")) return false;
  const content = item.content;
  if (typeof content === "string") return content.length === 0;
  if (!Array.isArray(content)) return true;
  // Mirrors outputTextOf: non-empty output_text/text parts carry text, and any refusal string becomes a note.
  return !content.some(part => isRecord(part) && (((part.type === "output_text" || part.type === "text")
    && typeof part.text === "string" && part.text.length > 0) || (part.type === "refusal" && typeof part.refusal === "string")));
}

/** Items that never count toward the budget and leave only with their round. */
const isWeightless = (value: unknown): boolean => isRecord(value) && (value.type === "reasoning" || isTextlessAssistant(value));

/** Tool catalogs, configuration updates, the trigger and system messages (lifted into the system prompt) are no turn. */
const isNonTurn = (item: Item): boolean => NON_TURN_TYPES.has(String(item.type)) || isMessage(item, "system");

/** A user message or tool output carrying an image part, the items whose images compaction may omit. */
function carriesImage(item: Item): boolean {
  const parts = isMessage(item, "user") ? item.content : TOOL_OUTPUT_TYPES.has(String(item.type)) ? item.output : undefined;
  return Array.isArray(parts) && parts.some(part => isRecord(part) && (part.type === "input_image" || part.type === "image"));
}

/** An assistant final answer with visible text, the boundary `omitEarlierCompactionImages` looks for. */
function isFinalAnswer(item: Item): boolean {
  if (!isMessage(item, "assistant") || item.phase !== "final_answer") return false;
  const content = item.content;
  if (typeof content === "string") return content.trim().length > 0;
  return Array.isArray(content) && content.some(part => isRecord(part) && (((part.type === "output_text" || part.type === "text")
    && typeof part.text === "string" && part.text.trim().length > 0) || (part.type === "refusal" && typeof part.refusal === "string")));
}

/** Index of the latest final answer when an image before it depends on it for omission, else -1. */
function imageOmissionBoundary(items: readonly unknown[]): number {
  let boundary = -1;
  for (let index = items.length - 1; index >= 0 && boundary < 0; index--) {
    const item = items[index];
    if (isRecord(item) && isFinalAnswer(item)) boundary = index;
  }
  if (boundary < 0) return -1;
  return items.slice(0, boundary).some(item => isRecord(item) && carriesImage(item)) ? boundary : -1;
}
const toInt = (text: string | undefined): number => (text ? Number.parseInt(text.replace(/[,_\s]/g, ""), 10) : Number.NaN);

/**
 * Read "actual > limit" token counts from a provider's overflow wording. Only definite numeric
 * shapes are accepted; anything else returns null and the caller falls back to a fixed ratio.
 */
export function parseContextOverflowTokens(text: string | undefined): ContextOverflowTokens | null {
  if (!text) return null;
  const shapes: Array<{ pattern: RegExp; actual: number; limit: number }> = [
    // oMLX, vLLM and Anthropic: "Prompt is too long: 65618 tokens > 65536 maximum context length".
    { pattern: /(\d[\d,]*)\s*tokens?\s*>\s*(\d[\d,]*)/i, actual: 1, limit: 2 },
    // OpenAI-compatible: "maximum context length is 8192 tokens. However, your messages resulted in 9000 tokens".
    { pattern: /maximum context length is\s+(\d[\d,]*)\s+tokens?[^\d]{1,80}?(\d[\d,]*)\s+tokens?/i, actual: 2, limit: 1 },
    // llama.cpp: "request (9000 tokens) exceeds the available context size (8192 tokens)".
    { pattern: /\((\d[\d,]*)\s+tokens?\)\s+exceeds the available context size\s+\((\d[\d,]*)\s+tokens?\)/i, actual: 1, limit: 2 },
  ];
  for (const shape of shapes) {
    const match = shape.pattern.exec(text);
    if (!match) continue;
    const actual = toInt(match[shape.actual]);
    const limit = toInt(match[shape.limit]);
    if (Number.isSafeInteger(actual) && Number.isSafeInteger(limit) && limit > 0 && actual > limit) return { actual, limit };
  }
  return null;
}

/** The fraction of the current serialized input the retry may keep. */
export function compactionOverflowShrinkRatio(text: string | undefined): number {
  const tokens = parseContextOverflowTokens(text);
  if (!tokens) return DEFAULT_SHRINK_RATIO;
  return Math.min(MAX_RATIO, Math.max(MIN_RATIO, (tokens.limit / tokens.actual) * REPORTED_LIMIT_SAFETY));
}

function itemChars(item: unknown): number {
  return JSON.stringify(item ?? null).length;
}

/** Only assistant messages and known reasoning/tool items may leave; user, developer and system turns stay. */
function isDroppable(item: unknown): boolean {
  if (!isRecord(item)) return false;
  if (item.type === "message" || (item.type === undefined && typeof item.role === "string")) {
    return item.role === "assistant";
  }
  return DROPPABLE_TYPES.has(String(item.type)) && !isExternalTaskInput(item);
}

/** A sub-agent's delegated task arrives as a call-less tool output; it is user input, not a result. */
function isExternalTaskInput(item: Item): boolean {
  return externalTaskInputOutput(item) !== undefined;
}

/** Text carried by a tool output, as one string or as a list of input_text/output_text parts. */
function outputTextLength(item: Item): number {
  const output = item.output;
  if (typeof output === "string") return output.length;
  if (!Array.isArray(output)) return 0;
  let total = 0;
  for (const part of output) if (isRecord(part) && typeof part.text === "string") total += part.text.length;
  return total;
}

/** How many omission markers trimming this output can insert: one per non-empty text part. */
function outputTextParts(item: Item): number {
  const output = item.output;
  if (typeof output === "string") return 1;
  if (!Array.isArray(output)) return 0;
  return output.filter(part => isRecord(part) && typeof part.text === "string" && part.text.length > 0).length;
}

/**
 * The identity that pairs a tool call with its output. A tool search call may carry it as `id`
 * instead of `call_id` (the parser accepts both), while its output always uses `call_id`.
 */
function pairingKey(item: Item): string | undefined {
  if (typeof item.call_id === "string" && item.call_id) return item.call_id;
  return item.type === "tool_search_call" && typeof item.id === "string" && item.id ? item.id : undefined;
}

function omissionMarker(omitted: number): string {
  return "\n[... " + omitted + " characters omitted by OpenCodeX so this compaction request fits the model's context window ...]\n";
}
/** Upper bound of the marker a trimmed text gains, as serialized JSON (its newlines escape to two characters). */
const MARKER_CHARS = JSON.stringify(omissionMarker(Number.MAX_SAFE_INTEGER)).length - 2;

function trimText(text: string, keep: number): { text: string; omitted: number } {
  if (text.length <= keep) return { text, omitted: 0 };
  let head = Math.ceil(keep * 0.6);
  let tailStart = text.length - (keep - head);
  // Move a cut off a lone surrogate half so the kept text stays well-formed.
  if (text.charCodeAt(head - 1) >= 0xd800 && text.charCodeAt(head - 1) <= 0xdbff) head -= 1;
  if (text.charCodeAt(tailStart) >= 0xdc00 && text.charCodeAt(tailStart) <= 0xdfff) tailStart += 1;
  const omitted = tailStart - head;
  return { text: text.slice(0, head) + omissionMarker(omitted) + text.slice(tailStart), omitted };
}

/** Trim one tool output to at most `cap` characters of its own text, spread over its text parts. */
function trimOutput(item: Item, cap: number): { item: Item; omitted: number } {
  const output = item.output;
  if (typeof output === "string") {
    const trimmed = trimText(output, cap);
    return { item: trimmed.omitted ? { ...item, output: trimmed.text } : item, omitted: trimmed.omitted };
  }
  if (!Array.isArray(output)) return { item, omitted: 0 };
  const total = outputTextLength(item);
  if (total <= cap) return { item, omitted: 0 };
  let omitted = 0;
  const parts = output.map(part => {
    if (!isRecord(part) || typeof part.text !== "string" || part.text.length === 0) return part;
    const share = Math.max(1, Math.floor(cap * (part.text.length / total)));
    const trimmed = trimText(part.text, share);
    omitted += trimmed.omitted;
    return trimmed.omitted ? { ...part, text: trimmed.text } : part;
  });
  return { item: omitted ? { ...item, output: parts } : item, omitted };
}

/**
 * The largest per-output cap that brings the input under `target`, never below
 * {@link MIN_TOOL_OUTPUT_CHARS}. Water-filling keeps every output's share even instead of
 * erasing the single largest one.
 */
function chooseOutputCap(lengths: number[], markers: number[], fixedChars: number, target: number): number {
  const largest = Math.max(0, ...lengths);
  if (largest <= MIN_TOOL_OUTPUT_CHARS) return largest;
  // A multipart output gains one marker per trimmed part, so reserve one per text part.
  const fits = (cap: number) => fixedChars
    + lengths.reduce((sum, length, index) => sum + (length > cap ? cap + MARKER_CHARS * Math.max(1, markers[index]!) : length), 0) <= target;
  if (!fits(MIN_TOOL_OUTPUT_CHARS)) return MIN_TOOL_OUTPUT_CHARS;
  let low = MIN_TOOL_OUTPUT_CHARS;
  let high = largest;
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid;
  }
  return low;
}

/**
 * Group droppable items into model rounds, oldest first. A model item (reasoning, assistant text,
 * a tool call) joins the open round until that round has received a tool output; the next model
 * item then starts a new response. A tool output joins the round of the call it answers, wherever
 * that call is. Protected items close the open round, while tool catalogs, configuration updates,
 * the trigger and system messages do not, matching the parser's turn boundaries. An output whose
 * call is not in this history forms its own round. Linear in the history length.
 */
function droppableRounds(items: readonly unknown[], localOnly: (item: unknown) => boolean): number[][] {
  const rounds: number[][] = [];
  const roundOfCall = new Map<string, number[]>();
  const unmatchedOutputs: Array<{ index: number; key: string | undefined }> = [];
  let open: number[] | null = null;
  let answered = false;
  items.forEach((item, index) => {
    // The upstream request never sees a local-only item, so it neither joins nor splits a round.
    if (localOnly(item)) return;
    if (isRecord(item) && isNonTurn(item)) return;
    if (!isRecord(item) || !isDroppable(item)) {
      open = null;
      return;
    }
    const key = pairingKey(item);
    if (TOOL_OUTPUT_TYPES.has(String(item.type))) {
      const owner = key !== undefined ? roundOfCall.get(key) : undefined;
      if (!owner) unmatchedOutputs.push({ index, key });
      else {
        owner.push(index);
        if (owner === open) answered = true;
      }
      return;
    }
    if (open === null || answered) {
      open = [];
      rounds.push(open);
      answered = false;
    }
    open.push(index);
    if (key !== undefined && TOOL_CALL_TYPES.has(String(item.type))) roundOfCall.set(key, open);
  });
  // An output that precedes its call still leaves with that call.
  for (const { index, key } of unmatchedOutputs) {
    const owner = key !== undefined ? roundOfCall.get(key) : undefined;
    if (owner) owner.push(index);
    else rounds.push([index]);
  }
  for (const round of rounds) round.sort((a, b) => a - b);
  return rounds.sort((a, b) => a[0]! - b[0]!);
}

/** Shrink a compaction input to roughly `ratio` of its serialized size. Never mutates `input`. */
export function shrinkCompactionInputForOverflow(
  input: readonly unknown[], ratio: number, options: CompactionOverflowShrinkOptions = {},
): CompactionOverflowShrink {
  const safeRatio = Number.isFinite(ratio) ? Math.min(MAX_RATIO, Math.max(MIN_RATIO, ratio)) : DEFAULT_SHRINK_RATIO;
  const localOnly = options.localOnly ?? (() => false);
  // The same adjacency test parseRequest uses to skip a progress mirror.
  const mirrors = new Set<unknown>(input.filter((item, index) =>
    index > 0 && isAnthropicProgressMirror(item, anthropicProgressEnvelope(input[index - 1]))));
  const weightless = (item: unknown) => isWeightless(item) || mirrors.has(item);
  const sizeOf = (item: unknown) => localOnly(item) || weightless(item) ? 0 : options.sentChars?.(item) ?? itemChars(item);
  const totalChars = (list: readonly unknown[]) => list.reduce<number>((sum, item) => sum + sizeOf(item), 0);
  const items = [...input];
  const beforeChars = totalChars(items);
  const targetChars = Math.floor(beforeChars * safeRatio);
  let trimmedOutputs = 0;
  let omittedChars = 0;

  // 1. Trim oversized tool outputs under one shared cap.
  const outputIndexes = items.flatMap((item, index) =>
    isRecord(item) && TOOL_OUTPUT_TYPES.has(String(item.type)) && !isExternalTaskInput(item) && !localOnly(item) ? [index] : []);
  if (outputIndexes.length > 0) {
    const lengths = outputIndexes.map(index => outputTextLength(items[index] as Item));
    const markers = outputIndexes.map(index => outputTextParts(items[index] as Item));
    const textTotal = lengths.reduce((sum, length) => sum + length, 0);
    const cap = chooseOutputCap(lengths, markers, beforeChars - textTotal, targetChars);
    outputIndexes.forEach((index, position) => {
      if (lengths[position]! <= cap) return;
      const trimmed = trimOutput(items[index] as Item, cap);
      if (trimmed.omitted === 0) return;
      items[index] = trimmed.item;
      trimmedOutputs += 1;
      omittedChars += trimmed.omitted;
    });
  }

  // 2. Drop the oldest model rounds until the input fits.
  let current = totalChars(items);
  const removed = new Set<number>();
  const boundary = imageOmissionBoundary(items);
  for (const round of droppableRounds(items, localOnly)) {
    if (current <= targetChars) break;
    // Removing only weightless items may leave the upstream request unchanged on this route.
    if (round.every(member => weightless(items[member]))) continue;
    // Removing the image-omission boundary would make the retry send earlier images again.
    if (round.includes(boundary)) continue;
    for (const member of round) {
      removed.add(member);
      current -= sizeOf(items[member]);
    }
  }
  const kept = items.filter((_, index) => !removed.has(index));
  const afterChars = totalChars(kept);
  return {
    input: kept,
    changed: trimmedOutputs > 0 || removed.size > 0,
    trimmedOutputs, omittedChars, droppedItems: removed.size,
    beforeChars, afterChars, targetChars,
  };
}

/** One line appended to the recovered summary so the next model knows detail was cut before summarizing. */
export function compactionOverflowShrinkNotice(shrink: CompactionOverflowShrink): string {
  const parts: string[] = [];
  if (shrink.trimmedOutputs > 0) parts.push(shrink.trimmedOutputs + " oversized tool output(s) were shortened");
  if (shrink.droppedItems > 0) parts.push(shrink.droppedItems + " older item(s) were left out");
  return "[OpenCodeX note: the first compaction attempt exceeded the model's context window, so " + parts.join(" and ")
    + " before this summary was written. Details from those parts may be missing.]";
}
