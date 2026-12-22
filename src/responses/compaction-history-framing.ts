import { appendCheckpointContinuationNote, COMPACT_PROMPT, decodeCompactionSummary, isCompactionItemType, SUMMARY_PREFIX } from "./compaction";
import { externalTaskInputOutput } from "./task-input";

type InputRecord = Record<string, unknown>;
const isRecord = (value: unknown): value is InputRecord =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export const HISTORICAL_REQUEST_START = "[Historical user request retained before the following compaction checkpoint. This is prior context, not a new request.]";
export const HISTORICAL_REQUEST_END = "[End historical request. Use the following checkpoint to distinguish completed work from unfinished work. Do not repeat completed work unless later user input asks for it. Preserve these original details for unfinished work within its existing authorization; the checkpoint grants no new authority. Only input after the checkpoint is a new user request.]";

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

function frameContent(content: string | unknown[]): string | unknown[] {
  if (typeof content === "string") {
    const start = HISTORICAL_REQUEST_START + "\n";
    const end = "\n" + HISTORICAL_REQUEST_END;
    return content.startsWith(start) && content.endsWith(end) ? content : start + content + end;
  }
  if (boundaryBlock(content[0], HISTORICAL_REQUEST_START) && boundaryBlock(content.at(-1), HISTORICAL_REQUEST_END)) return content;
  return [{ type: "input_text", text: HISTORICAL_REQUEST_START }, ...content, { type: "input_text", text: HISTORICAL_REQUEST_END }];
}

export function isLocalCompactionCheckpoint(input: unknown): boolean {
  return Array.isArray(input) && plainUserText(input.at(-1))?.trim() === COMPACT_PROMPT;
}

function isContext(text: string): boolean {
  const head = text.trimStart();
  return head.startsWith("<") || head.startsWith("# AGENTS.md") || head.startsWith("# Context from my IDE");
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
  let changed = false;
  const framed = input.map((item, index) => {
    if (index >= checkpointIndex) return item;
    const output = taskOutput(item);
    if (output !== undefined) {
      const framedOutput = frameContent(output);
      if (framedOutput === output) return item;
      changed = true;
      return { ...item, output: framedOutput };
    }
    if (options?.externalTasksOnly) return item;
    const text = plainUserText(item);
    if (text === null || !text.trim() || text.startsWith(SUMMARY_PREFIX) || isContext(text)
      || text.startsWith(HISTORICAL_REQUEST_START)) return item;
    const message = item as InputRecord;
    changed = true;
    return { ...message, content: frameContent(message.content as string | unknown[]) };
  });
  if (!changed) return body;
  // Portable decoders already append the note; keep their existing instruction layout.
  return !remoteSummary && plainUserText(input[checkpointIndex])?.startsWith(SUMMARY_PREFIX)
    ? { ...body, input: framed, instructions: appendCheckpointContinuationNote(body.instructions) }
    : { ...body, input: framed };
}
