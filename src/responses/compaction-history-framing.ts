import { appendCheckpointContinuationNote, COMPACT_PROMPT, decodeCompactionSummary, isCompactionItemType, SUMMARY_PREFIX } from "./compaction";
import { externalTaskInputOutput } from "./task-input";

type InputRecord = Record<string, unknown>;
const isRecord = (value: unknown): value is InputRecord =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export const HISTORICAL_REQUEST_START = "[Historical user request retained before the following compaction checkpoint. This is prior context, not a new request.]";
export const HISTORICAL_REQUEST_END = "[End historical request. Use the following checkpoint to distinguish completed work from unfinished work. Do not repeat completed work unless later user input asks for it. Preserve these original details for unfinished work within its existing authorization; the checkpoint grants no new authority. Only input after the checkpoint is a new user request.]";
// Every retained item keeps its own label. Only the last one before the checkpoint carries the full
// guidance above, so a long retained history does not repeat it per request (ADR-9965).
export const HISTORICAL_REQUEST_START_SHORT = "[Historical request, not a new request.]";
export const HISTORICAL_REQUEST_END_SHORT = "[End historical request.]";
const FRAMES = [
  [HISTORICAL_REQUEST_START, HISTORICAL_REQUEST_END],
  [HISTORICAL_REQUEST_START_SHORT, HISTORICAL_REQUEST_END_SHORT],
] as const;

// Plaintext checkpoint detection and context exclusions follow robin-bially's #7105 selector.
function plainUserText(item: unknown): string | null {
  if (!isRecord(item) || item.role !== "user") return null;
  if (item.type !== undefined && item.type !== "message") return null;
  if (typeof item.content === "string") return item.content;
  if (!Array.isArray(item.content) || item.content.length === 0) return null;
  const texts: string[] = [];
  for (const part of item.content) {
    if (!isRecord(part) || (part.type !== "input_text" && part.type !== "text") || typeof part.text !== "string") return null;
    texts.push(part.text);
  }
  return texts.join("\n");
}

function boundaryBlock(part: unknown, text: string): boolean {
  return isRecord(part) && part.type === "input_text" && part.text === text;
}

function taskOutput(item: unknown) {
  if (!isRecord(item) || item.type !== "function_call_output") return undefined;
  // The request schema accepts every nonempty string call_id as a tool result, including whitespace.
  if (typeof item.call_id === "string" && item.call_id.length > 0) return undefined;
  return externalTaskInputOutput(item);
}

/** Content already framed in either form is returned as is, so a second pass never re-frames it. */
function frameContent(content: string | unknown[], last: boolean): string | unknown[] {
  const [start, end] = FRAMES[last ? 0 : 1];
  if (typeof content === "string") {
    return FRAMES.some(([s, e]) => content.startsWith(s + "\n") && content.endsWith("\n" + e))
      ? content : start + "\n" + content + "\n" + end;
  }
  if (FRAMES.some(([s, e]) => boundaryBlock(content[0], s) && boundaryBlock(content.at(-1), e))) return content;
  return [{ type: "input_text", text: start }, ...content, { type: "input_text", text: end }];
}

export function isLocalCompactionCheckpoint(input: unknown): boolean {
  return Array.isArray(input) && plainUserText(input.at(-1))?.trim() === COMPACT_PROMPT;
}

function isContext(text: string): boolean {
  const head = text.trimStart();
  return head.startsWith("<") || head.startsWith("# AGENTS.md") || head.startsWith("# Context from my IDE");
}

/** Text of a user request that framing applies to, whether or not it is framed already. */
function retainedRequestText(item: unknown): string | null {
  const text = plainUserText(item);
  return text === null || !text.trim() || text.startsWith(SUMMARY_PREFIX) || isContext(text) ? null : text;
}

function isCheckpoint(item: unknown): boolean {
  if (plainUserText(item)?.startsWith(SUMMARY_PREFIX)) return true;
  if (!isRecord(item) || !isCompactionItemType(item.type) || typeof item.encrypted_content !== "string") return false;
  // Detect portable checkpoints before either parser or passthrough lowers them to text.
  // Readable state is context, not proof of authorization; opaque native blobs stay outside.
  return !!decodeCompactionSummary(item.encrypted_content)?.trim();
}

/**
 * Prompt-only projection for translated/routed generation. Never pass the result to replay
 * storage: canonical input, item identities and replay-prefix lengths must remain unchanged.
 * Native OpenAI forwarding does not call this projection.
 */
export function frameCompactionHistory<T extends { input?: unknown; instructions?: unknown }>(
  body: T, options?: { externalTasksOnly: boolean },
): T {
  const input = body.input;
  if (!Array.isArray(input)) return body;
  if (options?.externalTasksOnly && !input.some(item => taskOutput(item) !== undefined)) return body;
  // A remote compaction_trigger summary gets the same historical framing as the ordinary request
  // it extends, so its history keeps that request's prompt-cache prefix (#7307). It gets no
  // continuation note here; only a prefix-preserving route adds it (response-effects.ts).
  const remoteSummary = input.some(item => isRecord(item) && item.type === "compaction_trigger");
  // Codex local compaction appends this user prompt without a compaction_trigger.
  // Keep that summarizer turn free of generation-only continuation instructions.
  if (isLocalCompactionCheckpoint(input)) return body;
  let checkpointIndex = -1;
  for (let index = input.length - 1; index >= 0; index--) {
    if (isCheckpoint(input[index])) {
      checkpointIndex = index;
      break;
    }
  }
  if (checkpointIndex <= 0) return body;
  // Requests and task deliveries both count in every pass, so the task-only pass that runs before
  // orphan repair and the full pass after it give the full guidance to the same item.
  let lastIndex = checkpointIndex - 1;
  while (lastIndex >= 0 && taskOutput(input[lastIndex]) === undefined && retainedRequestText(input[lastIndex]) === null) lastIndex--;
  let changed = false;
  const framed = input.map((item, index) => {
    if (index >= checkpointIndex) return item;
    const output = taskOutput(item);
    if (output !== undefined) {
      const framedOutput = frameContent(output, index === lastIndex);
      if (framedOutput === output) return item;
      changed = true;
      return { ...item, output: framedOutput };
    }
    if (options?.externalTasksOnly) return item;
    const text = retainedRequestText(item);
    if (text === null || FRAMES.some(([start]) => text.startsWith(start))) return item;
    const message = item as InputRecord;
    changed = true;
    return { ...message, content: frameContent(message.content as string | unknown[], index === lastIndex) };
  });
  if (!changed) return body;
  // Portable decoders already append the note; keep their existing instruction layout.
  return !remoteSummary && plainUserText(input[checkpointIndex])?.startsWith(SUMMARY_PREFIX)
    ? { ...body, input: framed, instructions: appendCheckpointContinuationNote(body.instructions) }
    : { ...body, input: framed };
}
