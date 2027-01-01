/** Input and tools a `codex app-server` turn cannot hold, read from the caller's original body. */
import type { OcxMessage } from "../../types";
import { chatImageUrlFromPart } from "../../chat/image-parts";
import { audioContentFromRaw } from "../../responses/audio";
import { chatAudioToResponsesPart } from "../../responses/input-media";

type Rec = Record<string, unknown>;

const isRec = (value: unknown): value is Rec => value !== null && typeof value === "object" && !Array.isArray(value);

/** Fixed wording only: never a path, URL, filename or payload. */
export const CODEX_INPUT_REFUSALS = {
  imageReference: "Codex (App Server) accepts inline base64 images only. Send the image bytes as a data URL.",
  imageFormat: "Codex (App Server) accepts PNG, JPEG, WebP and GIF images whose bytes match the declared type.",
  imageRole: "Codex (App Server) accepts images in user messages or paired tool results only.",
  imageSize: "An image exceeds the Codex (App Server) limit of 3 MiB per image.",
  imageCount: "Codex (App Server) accepts at most 16 images in one turn.",
  imageModel: "The selected Codex (App Server) model does not accept image input.",
  audioModel: "The selected Codex (App Server) model does not accept audio input.",
  audioFormat: "Codex (App Server) accepts inline base64 WAV or MP3 audio only.",
  audioRole: "Codex (App Server) accepts audio in user messages only.",
  audioSize: "An audio clip exceeds the Codex (App Server) limit of 4 MiB per clip.",
  totalSize: "The attachments exceed the Codex (App Server) limit of 5 MiB in one turn.",
  localReference: "Codex (App Server) input cannot reference local files, skills or mentions.",
  otherPart: "Codex (App Server) accepts text, image and audio input only.",
} as const;

const LOCAL_REFERENCE_TYPES: ReadonlySet<string> = new Set([
  "localImage", "local_image", "localAudio", "local_audio", "skill", "mention",
]);
const IMAGE_TYPES: ReadonlySet<string> = new Set(["image", "image_url", "image_file", "input_image"]);
const AUDIO_TYPES: ReadonlySet<string> = new Set(["audio", "input_audio"]);
const OTHER_MEDIA_TYPES: ReadonlySet<string> = new Set(["file", "input_file", "document", "input_video", "video_url"]);

export const CODEX_TOOLS_REFUSAL = "Codex (App Server) cannot run client tools on this route. "
  + "Remove tools, set tool_choice to \"none\", or use a provider that supports tool calls.";

/** How one request format spells inline media in a user turn. */
interface MediaFormat {
  imageUrl(part: Rec): string | null;
  /** Whether the parser keeps this clip's bytes. */
  readableAudio(part: Rec): boolean;
}

const CHAT_FORMAT: MediaFormat = {
  imageUrl: chatImageUrlFromPart,
  readableAudio: part => chatAudioToResponsesPart(part) !== undefined,
};

const RESPONSES_FORMAT: MediaFormat = {
  imageUrl: part => part.type === "input_image" && typeof part.image_url === "string" && part.image_url.length > 0
    ? part.image_url : null,
  readableAudio: part => part.type === "input_audio" && audioContentFromRaw(part.audio_url, part.format) !== undefined,
};

function partRefusal(part: unknown, user: boolean, format: MediaFormat, result = false): string | undefined {
  if (!isRec(part) || typeof part.type !== "string") return undefined;
  if (LOCAL_REFERENCE_TYPES.has(part.type)) return CODEX_INPUT_REFUSALS.localReference;
  if (OTHER_MEDIA_TYPES.has(part.type)) return CODEX_INPUT_REFUSALS.otherPart;
  if (IMAGE_TYPES.has(part.type)) {
    if (!user && !result) return CODEX_INPUT_REFUSALS.imageRole;
    return format.imageUrl(part) === null ? CODEX_INPUT_REFUSALS.imageReference : undefined;
  }
  if (AUDIO_TYPES.has(part.type)) {
    if (!user) return CODEX_INPUT_REFUSALS.audioRole;
    return format.readableAudio(part) ? undefined : CODEX_INPUT_REFUSALS.audioFormat;
  }
  return undefined;
}

function contentRefusal(content: unknown, user: boolean, format: MediaFormat, result = false): string | undefined {
  if (!Array.isArray(content)) return undefined;
  for (const part of content) {
    const refusal = partRefusal(part, user, format, result);
    if (refusal) return refusal;
  }
  return undefined;
}

function chatMediaRefusal(messages: unknown[], resultIds?: ReadonlySet<string>): string | undefined {
  const declared = new Set<string>();
  for (const message of messages) {
    if (!isRec(message)) continue;
    if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        if (isRec(call) && typeof call.id === "string" && call.id.trim()) declared.add(call.id);
      }
    }
    const id = typeof message.tool_call_id === "string" ? message.tool_call_id : message.tool_use_id;
    const result = message.role === "tool" && typeof id === "string"
      && (resultIds?.has(id) || declared.has(id) || /^ocx_cas_[a-f0-9]{32}$/.test(id));
    const refusal = contentRefusal(message.content, message.role === "user", CHAT_FORMAT, result);
    if (refusal) return refusal;
  }
  return;
}

interface RetainedInput {
  messages: readonly OcxMessage[];
  selected: ReadonlySet<OcxMessage>;
  active?: ReadonlyMap<string, unknown>;
  currentNotes?: ReadonlySet<OcxMessage>;
}

function omittedItems(input: unknown[], retained: RetainedInput, resultIds?: ReadonlySet<string>): Set<unknown> {
  const omitted = new Set<unknown>();
  const { messages, selected, active } = retained;
  for (const role of ["user", "developer", "assistant"] as const) {
    const raw = input.filter(item => isRec(item) && (item.type === "message" || !item.type) && item.role === role);
    const parsed = messages.filter(message => message.role === role);
    if (raw.length !== parsed.length) continue;
    parsed.forEach((message, index) => { if (!selected.has(message) && !retained.currentNotes?.has(message)) omitted.add(raw[index]); });
  }
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.role === "toolResult" && (selected.has(message) || active?.has(message.toolCallId))) ids.add(message.toolCallId);
  }
  for (const item of input) {
    if (isRec(item) && item.type === "function_call_output" && typeof item.call_id === "string"
      && !ids.has(item.call_id) && resultIds?.has(item.call_id)) omitted.add(item);
  }
  return omitted;
}

/** A refusal for a Chat (`messages`) or Responses (`input`) body, or `undefined` when nothing is lost. */
export function codexTurnRawMediaRefusal(
  body: unknown, resultIds?: ReadonlySet<string>, retained?: RetainedInput,
): string | undefined {
  if (!isRec(body)) return undefined;
  if (Array.isArray(body.messages)) {
    const refusal = chatMediaRefusal(body.messages, resultIds);
    if (refusal) return refusal;
  }
  if (Array.isArray(body.input)) {
    const omitted = retained && omittedItems(body.input, retained, resultIds);
    for (const item of body.input) {
      if (!isRec(item) || omitted?.has(item)) continue;
      // An `agent_message` reaches the model as a user turn. A bare block has no role to carry it.
      const user = item.role === "user" || item.type === "agent_message";
      if (retained?.currentNotes?.size && item.role === "developer" && typeof item.content !== "string"
        && (!Array.isArray(item.content) || item.content.some(part => !isRec(part)
          || (part.type !== "input_text" && part.type !== "text") || typeof part.text !== "string"))) {
        return CODEX_INPUT_REFUSALS.otherPart;
      }
      const result = item.type === "function_call_output" && typeof item.call_id === "string" && resultIds?.has(item.call_id);
      if (result && typeof item.output !== "string" && !Array.isArray(item.output)) return CODEX_INPUT_REFUSALS.otherPart;
      if (result && Array.isArray(item.output)) {
        for (const part of item.output) {
          if (!isRec(part) || !(part.type === "input_image" && !part.file_id && RESPONSES_FORMAT.imageUrl(part)
            || (part.type === "input_text" || part.type === "text" || part.type === "output_text") && typeof part.text === "string")) {
            return CODEX_INPUT_REFUSALS.otherPart;
          }
        }
      }
      const refusal = partRefusal(item, false, RESPONSES_FORMAT)
        ?? contentRefusal(item.content, user, RESPONSES_FORMAT)
        ?? (result ? undefined : contentRefusal(item.output, false, RESPONSES_FORMAT));
      if (refusal) return refusal;
    }
  }
  return undefined;
}

const declaresAny = (tools: unknown): boolean => Array.isArray(tools) && tools.length > 0;

/** Whether the caller declared a tool the model may call. */
export function codexTurnDeclaresTools(body: unknown): boolean {
  if (!isRec(body)) return false;
  if (body.tool_choice === "none" || (body.tool_choice === undefined && body.function_call === "none")) return false;
  return declaresAny(body.tools) || declaresAny(body.functions)
    || (Array.isArray(body.input) && body.input.some(item => isRec(item) && item.type === "additional_tools" && declaresAny(item.tools)));
}

interface CodexRawRefusal {
  code: "unsupported_input_modality" | "unsupported_capability";
  message: string;
}

/** Everything a Chat body loses when it is projected for this provider. */
export function codexTurnRawRefusal(body: unknown): CodexRawRefusal | undefined {
  if (codexTurnDeclaresTools(body) && isRec(body) && (declaresAny(body.functions)
    || !Array.isArray(body.tools) || body.tools.some(tool => !isRec(tool) || tool.type !== "function" || !isRec(tool.function)))) {
    return { code: "unsupported_capability", message: CODEX_TOOLS_REFUSAL };
  }
  const media = codexTurnRawMediaRefusal(body);
  return media ? { code: "unsupported_input_modality", message: media } : undefined;
}
