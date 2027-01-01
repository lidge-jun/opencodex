/** Native `turn/start` input for `codex app-server`. */
import { resolveAcpPromptBudgetBytes } from "../acp-core/budget";
import type { OcxContentPart, OcxMessage, OcxParsedRequest, OcxProviderConfig } from "../../types";
import {
  MAX_APP_SERVER_FRAME_BYTES,
  turnStartRequest,
  type CodexTurnOptions,
  type CodexTurnStartParams,
  type CodexUserInput,
} from "./protocol";
import { CODEX_INPUT_REFUSALS, codexTurnRawMediaRefusal } from "./raw-media";
import { parkedTurns } from "./parked-turn";
import { dynamicToolsFor, isCodexCallId, MIXED_INPUT_REFUSAL, type DynamicTools } from "./dynamic-tools";
import {
  CodexAppServerInputError, modelModalityRefusal, CodexMediaBudget, decodedLength, MAX_CODEX_IMAGES, MAX_CODEX_TOTAL_MEDIA_BYTES, refuseInput,
} from "./media";
export {
  CodexAppServerInputError, MAX_CODEX_AUDIO_BYTES, MAX_CODEX_IMAGE_BYTES,
} from "./media";

type Segment = string | ((media: CodexMediaBudget) => CodexUserInput);

/**
 * The thread id is assigned after the child starts, so the pre-spawn check measures the frame with
 * a placeholder this long and keeps a margin. The exact frame is measured again before it is written.
 */
export const CODEX_THREAD_ID_PLACEHOLDER_BYTES = 512;
const CODEX_FRAME_SAFETY_MARGIN_BYTES = 64 * 1024;
export const MAX_CODEX_PRE_SPAWN_FRAME_BYTES = MAX_APP_SERVER_FRAME_BYTES - CODEX_FRAME_SAFETY_MARGIN_BYTES;

export interface CodexTurnPlan {
  readonly tools?: DynamicTools;
  /** Everything `turn/start` needs except the thread id. */
  readonly params: Omit<CodexTurnStartParams, "threadId">;
  readonly carriesMedia: boolean;
  /** Media kinds the selected model has to accept. */
  readonly mediaKinds: ReadonlySet<"image" | "audio">;
  readonly carriesOptions: boolean;
}

export const CODEX_FRAME_REFUSAL = "The Codex (App Server) turn is too large: the encoded request exceeds the 8 MiB message limit. "
  + "Send smaller attachments, less text, or a smaller output schema.";

function contentSegments(content: string | readonly OcxContentPart[], user: boolean, allowImage = user): Segment[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return (content as readonly OcxContentPart[]).map((part): Segment => {
    if (part.type === "text") return part.text;
    if (part.type === "image") return media => allowImage ? media.image(part.imageUrl, part.detail).input : refuseInput(CODEX_INPUT_REFUSALS.imageRole);
    if (part.type === "audio") return media => user ? media.audio(part.data, part.format).input : refuseInput(CODEX_INPUT_REFUSALS.audioRole);
    return () => refuseInput(CODEX_INPUT_REFUSALS.otherPart);
  });
}

function messageSegments(message: OcxMessage, paired: boolean): Segment[] {
  if (message.role === "assistant") {
    const lines: string[] = [];
    for (const part of message.content) {
      if (part.type === "text") lines.push(part.text);
      else if (part.type === "toolCall") lines.push(`[tool call ${part.name} ${JSON.stringify(part.arguments)}]`);
      else if (part.type !== "thinking") return [() => refuseInput(CODEX_INPUT_REFUSALS.otherPart)];
    }
    return [lines.filter(Boolean).join("\n")];
  }
  if (message.role === "toolResult") {
    return [
      `[tool result ${message.toolName}${message.isError ? " (error)" : ""}]\n`,
      ...contentSegments(message.content, false, paired || isCodexCallId(message.toolCallId)),
    ];
  }
  return contentSegments(message.content, message.role === "user");
}

const ROLE_LABEL: Record<OcxMessage["role"], string> = {
  user: "User",
  assistant: "Assistant",
  developer: "Developer",
  toolResult: "Tool",
};

const MESSAGE_SEPARATOR = "\n\n";

const textBytes = (segments: readonly Segment[]): number =>
  segments.reduce((sum, segment) => sum + (typeof segment === "string" ? Buffer.byteLength(segment, "utf8") : 0), 0);

/** Cut to a UTF-8 byte budget without splitting a character. */
function truncateUtf8(text: string, maxBytes: number): string {
  const encoded = Buffer.from(text, "utf8");
  if (encoded.length <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end--;
  return encoded.subarray(0, end).toString("utf8");
}

/** Spend a text budget in order. Media is never dropped here. */
function truncateSegments(segments: readonly Segment[], maxBytes: number): Segment[] {
  let remaining = Math.max(0, maxBytes);
  return segments.map(segment => {
    if (typeof segment !== "string") return segment;
    const text = truncateUtf8(segment, remaining);
    remaining -= Buffer.byteLength(text, "utf8");
    // A cut text ends the message: later text would otherwise follow a gap.
    if (text.length < segment.length) remaining = 0;
    return text;
  });
}

interface InputGroup {
  role: OcxMessage["role"];
  segments: Segment[];
  atomic: boolean;
  images: number;
  audioBytes: number;
  members: OcxMessage[];
}

function groupMessages(messages: readonly OcxMessage[]): InputGroup[] {
  const groups: InputGroup[] = [];
  let batch: { group: InputGroup; ids: Set<string> } | undefined;
  for (const message of messages) {
    const paired = message.role === "toolResult" && !!batch?.ids.delete(message.toolCallId);
    const segments = messageSegments(message, paired);
    if (messages.length > 1 || message.role !== "user") segments.unshift(`${ROLE_LABEL[message.role]}:\n`);
    const ids = message.role === "assistant" ? message.content.flatMap(part => part.type === "toolCall" ? [part.id] : []) : [];
    const images = message.role !== "assistant" && typeof message.content !== "string"
      ? message.content.filter(part => part.type === "image").length : 0;
    if (batch && (paired || batch.ids.size && (message.role === "developer" || message.role === "assistant"))) {
      for (const id of ids) batch.ids.add(id);
      batch.group.images += images;
      batch.group.members.push(message);
      for (const segment of [MESSAGE_SEPARATOR, ...segments]) batch.group.segments.push(segment);
      continue;
    }
    const audioBytes = message.role === "user" && Array.isArray(message.content)
      ? message.content.reduce((sum, part) => part.type === "audio" && typeof part.data === "string"
        ? sum + decodedLength(part.data.replace(/\s+/g, "")) : sum, 0) : 0;
    const group = { role: message.role, segments, images, audioBytes, atomic: ids.length > 0, members: [message] };
    groups.push(group);
    batch = ids.length ? { group, ids: new Set(ids) } : undefined;
  }
  return groups;
}

function retainMessages(groups: InputGroup[], maxTextBytes: number, selected?: Set<OcxMessage>): Segment[][] {
  const newest = groups.length - 1;
  const lastUser = groups.findLastIndex(group => group.role === "user");
  const anchor = lastUser < 0 ? newest : lastUser;
  const kept = new Map<number, Segment[]>();
  let remaining = maxTextBytes;
  let imageSlots = MAX_CODEX_IMAGES;
  let audioRoom = MAX_CODEX_TOTAL_MEDIA_BYTES;
  const keep = (index: number, truncate: boolean): boolean => {
    const { segments, atomic, images, audioBytes } = groups[index]!;
    if (!truncate && audioBytes > audioRoom) return false;
    if (images > imageSlots) {
      if (truncate) refuseInput(CODEX_INPUT_REFUSALS.imageCount);
      return false;
    }
    const separator = kept.size > 0 ? MESSAGE_SEPARATOR.length : 0;
    const cost = textBytes(segments) + separator;
    if (cost <= remaining) {
      kept.set(index, segments);
      imageSlots -= images;
      audioRoom -= audioBytes;
      remaining -= cost;
      return true;
    }
    if (truncate && atomic) {
      throw new CodexAppServerInputError("unsupported_capability", "The current tool batch exceeds the Codex (App Server) prompt budget.");
    }
    if (truncate && remaining > separator) kept.set(index, truncateSegments(segments, remaining - separator));
    return false;
  };
  const latestBatch = groups.findLastIndex(group => group.atomic);
  if (newest > anchor && groups[newest]!.role === "developer") {
    if (!keep(newest, false)) {
      throw new CodexAppServerInputError("unsupported_capability", "The developer task exceeds the Codex (App Server) prompt budget.");
    }
  }
  if (latestBatch > anchor) keep(latestBatch, true);
  if (kept.size > 0) {
    const minimum = Math.min(textBytes(groups[anchor]!.segments), 1024);
    if (remaining < MESSAGE_SEPARATOR.length + minimum) {
      throw new CodexAppServerInputError("unsupported_capability", "The current context leaves no room for the user request.");
    }
  }
  let complete = keep(anchor, true);
  if (complete && !kept.has(newest)) complete = keep(newest, true);
  if (complete) {
    if (latestBatch >= 0 && !kept.has(latestBatch)) keep(latestBatch, false);
    for (const [index, group] of groups.entries()) {
      if (kept.has(index)) continue;
      if (group.segments.some(part => typeof part === "string" && /\b(?:skill\.md|playbooks?|instructions\.md|agents\.md)\b/i.test(part))) {
        keep(index, false);
      }
    }
    for (let index = newest; index >= 0; index--) {
      if (!kept.has(index)) keep(index, false);
    }
  }
  if (selected) for (const index of kept.keys()) for (const member of groups[index]!.members) selected.add(member);
  return [...kept.entries()].sort(([a], [b]) => a - b).map(([, segments]) => segments);
}

export function buildCodexUserInput(
  messages: readonly OcxMessage[], maxTextBytes = resolveAcpPromptBudgetBytes({}, ""), budget?: CodexMediaBudget, selected?: Set<OcxMessage>,
): CodexUserInput[] {
  const retained = messages.length === 0 ? [] : retainMessages(groupMessages(messages), maxTextBytes, selected);
  const media = budget ?? new CodexMediaBudget();
  const input: CodexUserInput[] = [];
  let text = "";
  const flush = (): void => {
    if (text) input.push({ type: "text", text, text_elements: [] });
    text = "";
  };
  retained.forEach((segments, index) => {
    if (index > 0) text += MESSAGE_SEPARATOR;
    for (const segment of segments) {
      if (typeof segment === "string") {
        text += segment;
        continue;
      }
      flush();
      input.push(segment(media));
    }
  });
  flush();
  if (!budget) media.enforce();
  return input.length > 0 ? input : [{ type: "text", text: "", text_elements: [] }];
}

/** Caller tiers to the ids the CLI's catalog uses. It ignores `fast`, its display name for `priority`. */
const TURN_SERVICE_TIERS: ReadonlyMap<string, string> = new Map([
  ["fast", "priority"], ["priority", "priority"], ["flex", "flex"], ["default", "default"],
]);

function turnOptions(options: OcxParsedRequest["options"]): CodexTurnOptions {
  const format = options.textFormat;
  const schema = format?.type === "json_schema" ? format.schema : undefined;
  const tier = options.serviceTier === undefined ? undefined : TURN_SERVICE_TIERS.get(options.serviceTier);
  return {
    ...(schema !== null && typeof schema === "object" && !Array.isArray(schema) ? { outputSchema: schema } : {}),
    ...(tier ? { serviceTierForTurn: tier } : {}),
    ...(options.hideThinkingSummary === true ? { summary: "none" as const } : {}),
  };
}

/**
 * The CLI accepts media a model cannot read and then replaces it with a text note, so the turn is
 * checked against `model/list` first.
 */
export function modelMediaRefusal(plan: CodexTurnPlan, modalities: readonly string[] | undefined): string | undefined {
  for (const kind of plan.mediaKinds) {
    const refusal = modelModalityRefusal(kind, modalities);
    if (refusal) return refusal;
  }
  return undefined;
}

/** Encoded size of the exact line that would be written, including its newline. */
export function codexTurnFrameBytes(params: CodexTurnStartParams, id: number): number {
  return Buffer.byteLength(`${JSON.stringify(turnStartRequest(id, params))}\n`, "utf8");
}

/** Largest single-digit request id. A turn sends at most nine requests, so the real id is never longer. */
const PRE_SPAWN_REQUEST_ID = 9;

export function prepareCodexTurn(parsed: OcxParsedRequest, provider: OcxProviderConfig | undefined) {
  const media = new CodexMediaBudget();
  const tools = dynamicToolsFor(parsed, media);
  // Check custody before raw media validation, so a pending result with an image also
  // gets the mixed-input refusal on both HTTP preflight and direct adapter dispatch.
  const resultIds = new Set<string>();
  for (const message of parsed.context.messages) {
    if (message.role !== "toolResult" || !message.toolCallId) continue;
    if (!tools?.results.has(message.toolCallId) && parkedTurns.hasOutstanding(message.toolCallId)) {
      throw new CodexAppServerInputError("unsupported_capability", MIXED_INPUT_REFUSAL);
    }
    resultIds.add(message.toolCallId);
  }
  // Results return over the open RPCs. They must never become a new prompt.
  const limit = resolveAcpPromptBudgetBytes(provider ?? {}, parsed.modelId);
  const selected = new Set<OcxMessage>();
  const input = tools?.results.size ? [] : buildCodexUserInput(parsed.context.messages, limit, media, selected);
  const raw = codexTurnRawMediaRefusal(parsed._rawBody, resultIds, {
    messages: parsed.context.messages, selected, active: tools?.results, currentNotes: tools?.results.size ? tools.currentNotes : undefined,
  });
  if (raw) refuseInput(raw);
  const options = turnOptions(parsed.options);
  const params: CodexTurnPlan["params"] = {
    input,
    ...(parsed.modelId ? { model: parsed.modelId } : {}),
    ...(parsed.options.reasoning ? { effort: parsed.options.reasoning } : {}),
    ...options,
  };
  const mediaKinds = new Set(input.flatMap(item => item.type === "text" ? [] : [item.type]));
  const plan: CodexTurnPlan = {
    params, tools,
    carriesMedia: mediaKinds.size > 0,
    mediaKinds,
    carriesOptions: params.effort !== undefined || Object.keys(options).length > 0,
  };
  return { media, plan };
}

export function checkCodexFrame(plan: CodexTurnPlan): void {
  const threadId = "0".repeat(CODEX_THREAD_ID_PLACEHOLDER_BYTES);
  if (codexTurnFrameBytes({ threadId, ...plan.params }, PRE_SPAWN_REQUEST_ID) > MAX_CODEX_PRE_SPAWN_FRAME_BYTES) {
    refuseInput(CODEX_FRAME_REFUSAL);
  }
}

export function buildCodexTurnPlan(parsed: OcxParsedRequest, provider?: OcxProviderConfig): CodexTurnPlan {
  const { media, plan } = prepareCodexTurn(parsed, provider);
  if (!media.needsFit) checkCodexFrame(plan);
  return plan;
}
