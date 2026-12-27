/**
 * Native `turn/start` input for `codex app-server`.
 *
 * The app-server takes a chronological `UserInput[]`: text, inline images and inline audio. This module
 * turns a parsed request into that list plus the turn options the protocol names, and refuses
 * anything the protocol cannot hold. Every refusal is raised before a child process is started and
 * uses fixed wording, so no path, URL or payload reaches an error body.
 */
import { audioContentFromRaw } from "../../responses/audio";
import type { OcxContentPart, OcxMessage, OcxParsedRequest } from "../../types";
import {
  MAX_APP_SERVER_FRAME_BYTES,
  turnStartRequest,
  type CodexTurnOptions,
  type CodexTurnStartParams,
  type CodexUserInput,
} from "./protocol";
import { CODEX_INPUT_REFUSALS, CODEX_TOOLS_REFUSAL, codexTurnDeclaresTools, codexTurnRawMediaRefusal } from "./raw-media";

/** UTF-8 text budget of one turn. History beyond it is dropped oldest first. */
export const MAX_CODEX_PROMPT_BYTES = 180_000;
/** Decoded size caps. Base64 grows them by a third, which still fits the frame. */
export const MAX_CODEX_IMAGE_BYTES = 3 * 1024 * 1024;
export const MAX_CODEX_AUDIO_BYTES = 4 * 1024 * 1024;
export const MAX_CODEX_TOTAL_MEDIA_BYTES = 5 * 1024 * 1024;
export const MAX_CODEX_IMAGES = 16;

/**
 * The thread id is assigned after the child starts, so the pre-spawn check measures the frame with
 * a placeholder this long and keeps a margin. The exact frame is measured again before it is written.
 */
export const CODEX_THREAD_ID_PLACEHOLDER_BYTES = 512;
export const CODEX_FRAME_SAFETY_MARGIN_BYTES = 64 * 1024;
export const MAX_CODEX_PRE_SPAWN_FRAME_BYTES = MAX_APP_SERVER_FRAME_BYTES - CODEX_FRAME_SAFETY_MARGIN_BYTES;

export type CodexInputRefusalCode = "unsupported_input_modality" | "unsupported_capability";

/** A request this provider cannot represent. The adapter answers it as a non-retryable 400. */
export class CodexAppServerInputError extends Error {
  constructor(readonly code: CodexInputRefusalCode, message: string) {
    super(message);
    this.name = "CodexAppServerInputError";
  }
}

export interface CodexTurnPlan {
  /** Everything `turn/start` needs except the thread id. */
  readonly params: Omit<CodexTurnStartParams, "threadId">;
  readonly carriesMedia: boolean;
  /** Media kinds the selected model has to accept. */
  readonly mediaKinds: ReadonlySet<"image" | "audio">;
  readonly carriesOptions: boolean;
}

const refuseInput = (message: string): never => {
  throw new CodexAppServerInputError("unsupported_input_modality", message);
};

export const CODEX_FRAME_REFUSAL = "The Codex (App Server) turn is too large: the encoded request exceeds the 8 MiB message limit. "
  + "Send smaller attachments, less text, or a smaller output schema.";

type MediaInput = Extract<CodexUserInput, { type: "image" | "audio" }>;
interface NativeMedia {
  readonly input: MediaInput;
  readonly bytes: number;
}
/** One message as ordered text and media. */
type Segment = string | NativeMedia;

/** Largest base64 length that can decode to `maxBytes`. */
const maxBase64Length = (maxBytes: number): number => Math.ceil(maxBytes / 3) * 4;

function decodedLength(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return (base64.length / 4) * 3 - padding;
}

/** Raster formats the app-server accepts, keyed by their magic bytes. SVG has none and is refused. */
function sniffRasterType(head: Buffer): string | undefined {
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  const ascii = head.toString("latin1");
  if (ascii.startsWith("GIF87a") || ascii.startsWith("GIF89a")) return "image/gif";
  if (ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP") return "image/webp";
  return undefined;
}

/**
 * Details the CLI honors. It answers `low` by replacing the image with a text note, so that hint is
 * left out and the image is sent at the default detail.
 */
const IMAGE_DETAILS: ReadonlySet<string> = new Set(["auto", "high", "original"]);

function nativeImage(imageUrl: unknown, detail: unknown): NativeMedia {
  if (typeof imageUrl !== "string" || !/^data:/i.test(imageUrl)) return refuseInput(CODEX_INPUT_REFUSALS.imageReference);
  const comma = imageUrl.indexOf(",");
  const header = comma < 0 ? null : /^data:([^;,]+)((?:;[^;,]*)*);base64$/i.exec(imageUrl.slice(0, comma));
  if (!header) return refuseInput(CODEX_INPUT_REFUSALS.imageReference);
  const declared = header[1]!.trim().toLowerCase();
  const data = imageUrl.slice(comma + 1).replace(/\s+/g, "");
  if (data.length > maxBase64Length(MAX_CODEX_IMAGE_BYTES)) return refuseInput(CODEX_INPUT_REFUSALS.imageSize);
  if (data.length === 0 || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    return refuseInput(CODEX_INPUT_REFUSALS.imageFormat);
  }
  const bytes = decodedLength(data);
  if (bytes > MAX_CODEX_IMAGE_BYTES) return refuseInput(CODEX_INPUT_REFUSALS.imageSize);
  const mime = sniffRasterType(Buffer.from(data.slice(0, 16), "base64"));
  if (!mime || mime !== (declared === "image/jpg" ? "image/jpeg" : declared)) {
    return refuseInput(CODEX_INPUT_REFUSALS.imageFormat);
  }
  return {
    bytes,
    input: {
      type: "image",
      url: `data:${mime};base64,${data}`,
      ...(typeof detail === "string" && IMAGE_DETAILS.has(detail) ? { detail } : {}),
    },
  };
}

function nativeAudio(data: unknown, format: unknown): NativeMedia {
  if (typeof data !== "string" || data.startsWith("data:")) return refuseInput(CODEX_INPUT_REFUSALS.audioFormat);
  if (data.length > maxBase64Length(MAX_CODEX_AUDIO_BYTES)) return refuseInput(CODEX_INPUT_REFUSALS.audioSize);
  const audio = audioContentFromRaw(data, format);
  if (!audio) return refuseInput(CODEX_INPUT_REFUSALS.audioFormat);
  const bytes = decodedLength(audio.data);
  if (bytes > MAX_CODEX_AUDIO_BYTES) return refuseInput(CODEX_INPUT_REFUSALS.audioSize);
  return {
    bytes,
    input: { type: "audio", url: `data:audio/${audio.format === "mp3" ? "mpeg" : "wav"};base64,${audio.data}` },
  };
}

function contentSegments(content: string | readonly OcxContentPart[], user: boolean): Segment[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return (content as readonly OcxContentPart[]).map((part): Segment => {
    if (part.type === "text") return part.text;
    if (part.type === "image") return user ? nativeImage(part.imageUrl, part.detail) : refuseInput(CODEX_INPUT_REFUSALS.imageRole);
    if (part.type === "audio") return user ? nativeAudio(part.data, part.format) : refuseInput(CODEX_INPUT_REFUSALS.audioRole);
    return refuseInput(CODEX_INPUT_REFUSALS.otherPart);
  });
}

function messageSegments(message: OcxMessage): Segment[] {
  if (message.role === "assistant") {
    const lines: string[] = [];
    for (const part of message.content) {
      if (part.type === "text") lines.push(part.text);
      else if (part.type === "toolCall") lines.push(`[tool call ${part.name} ${JSON.stringify(part.arguments)}]`);
      else if (part.type !== "thinking") refuseInput(CODEX_INPUT_REFUSALS.otherPart);
    }
    return [lines.filter(Boolean).join("\n")];
  }
  if (message.role === "toolResult") {
    return [
      `[tool result ${message.toolName}${message.isError ? " (error)" : ""}]\n`,
      ...contentSegments(message.content, false),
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

/**
 * Pick the messages that fit the text budget. The latest user message is charged first, so its text
 * and media always survive, then whatever follows it, then older history from the newest back.
 * History is dropped as whole messages.
 */
function retainMessages(rendered: readonly Segment[][], roles: readonly OcxMessage["role"][], maxTextBytes: number): Segment[][] {
  const newest = rendered.length - 1;
  const lastUser = roles.lastIndexOf("user");
  const anchor = lastUser < 0 ? newest : lastUser;
  const kept = new Map<number, Segment[]>();
  let remaining = maxTextBytes;
  const keep = (index: number, truncate: boolean): boolean => {
    const segments = rendered[index]!;
    const separator = kept.size > 0 ? MESSAGE_SEPARATOR.length : 0;
    const cost = textBytes(segments) + separator;
    if (cost <= remaining) {
      kept.set(index, segments);
      remaining -= cost;
      return true;
    }
    if (truncate && remaining > separator) {
      kept.set(index, truncateSegments(segments, remaining - separator));
      remaining = 0;
    }
    return false;
  };
  let complete = keep(anchor, true);
  for (let index = newest; complete && index > anchor; index--) complete = keep(index, index === newest);
  for (let index = anchor - 1; complete && index >= 0; index--) complete = keep(index, false);
  return [...kept.entries()].sort(([a], [b]) => a - b).map(([, segments]) => segments);
}

/** Chronological native input. Adjacent text is joined, so a text-only turn stays one text item. */
export function buildCodexUserInput(messages: readonly OcxMessage[], maxTextBytes = MAX_CODEX_PROMPT_BYTES): CodexUserInput[] {
  // Every message is validated, including history the text budget then leaves out.
  const rendered = messages.map(messageSegments);
  const single = messages.length === 1 && messages[0]!.role === "user";
  const labelled = single ? rendered : rendered.map((segments, index) => [`${ROLE_LABEL[messages[index]!.role]}:\n`, ...segments]);
  const retained = messages.length === 0 ? [] : retainMessages(labelled, messages.map(message => message.role), maxTextBytes);

  const input: CodexUserInput[] = [];
  let text = "";
  let images = 0;
  let mediaBytes = 0;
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
      if (segment.input.type === "image" && ++images > MAX_CODEX_IMAGES) refuseInput(CODEX_INPUT_REFUSALS.imageCount);
      mediaBytes += segment.bytes;
      if (mediaBytes > MAX_CODEX_TOTAL_MEDIA_BYTES) refuseInput(CODEX_INPUT_REFUSALS.totalSize);
      flush();
      input.push(segment.input);
    }
  });
  flush();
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
 * checked against `model/list` first. `modalities` is `undefined` for a model the whole list omits.
 *
 * - Listed: image and audio each have to be in the entry's `inputModalities`.
 * - Unlisted: audio is refused and images are allowed. codex-cli 0.180.0 omits several models this
 *   provider offers, `gpt-5.4` among them, still sends their images upstream, and drops their audio.
 */
export function modelMediaRefusal(plan: CodexTurnPlan, modalities: readonly string[] | undefined): string | undefined {
  for (const kind of plan.mediaKinds) {
    if (modalities ? !modalities.includes(kind) : kind === "audio") return CODEX_INPUT_REFUSALS[`${kind}Model`];
  }
  return undefined;
}

/** Encoded size of the exact line that would be written, including its newline. */
export function codexTurnFrameBytes(params: CodexTurnStartParams, id: number): number {
  return Buffer.byteLength(`${JSON.stringify(turnStartRequest(id, params))}\n`, "utf8");
}

/** Largest single-digit request id. A turn sends at most nine requests, so the real id is never longer. */
const PRE_SPAWN_REQUEST_ID = 9;

/** Build and check the whole turn. Throws `CodexAppServerInputError` before anything is spawned. */
export function buildCodexTurnPlan(parsed: OcxParsedRequest): CodexTurnPlan {
  // A compaction summary never runs the tools it was sent with.
  const mayCallTools = parsed.options.toolChoice !== "none" && parsed._compactionRequest !== true;
  if (mayCallTools && ((parsed.context.tools?.length ?? 0) > 0 || codexTurnDeclaresTools(parsed._rawBody))) {
    throw new CodexAppServerInputError("unsupported_capability", CODEX_TOOLS_REFUSAL);
  }
  // The parser drops blocks it has no branch for, so the original body is checked as well.
  const raw = codexTurnRawMediaRefusal(parsed._rawBody);
  if (raw) refuseInput(raw);

  const input = buildCodexUserInput(parsed.context.messages);
  const options = turnOptions(parsed.options);
  const params: CodexTurnPlan["params"] = {
    input,
    ...(parsed.modelId ? { model: parsed.modelId } : {}),
    ...(parsed.options.reasoning ? { effort: parsed.options.reasoning } : {}),
    ...options,
  };
  const threadId = "0".repeat(CODEX_THREAD_ID_PLACEHOLDER_BYTES);
  if (codexTurnFrameBytes({ threadId, ...params }, PRE_SPAWN_REQUEST_ID) > MAX_CODEX_PRE_SPAWN_FRAME_BYTES) {
    refuseInput(CODEX_FRAME_REFUSAL);
  }
  const mediaKinds = new Set(input.flatMap(item => item.type === "text" ? [] : [item.type]));
  return {
    params,
    carriesMedia: mediaKinds.size > 0,
    mediaKinds,
    carriesOptions: params.effort !== undefined || Object.keys(options).length > 0,
  };
}
