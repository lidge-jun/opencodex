/**
 * Input and tools a `codex app-server` turn cannot hold, read from the caller's original body.
 *
 * Both the Chat projection and the Responses parser drop or flatten content blocks they have no
 * branch for: an image in an instruction message, a file-backed image, a path-based block, or a hosted
 * tool. The turn would then answer without the attachment or the tool. This check sees the body before that happens.
 * Only typed content blocks are inspected, never text, and no payload is decoded or returned.
 */
import { chatImageUrlFromPart } from "../../chat/image-parts";
import { audioContentFromRaw } from "../../responses/audio";
import { chatAudioToResponsesPart } from "../../responses/input-media";

type Rec = Record<string, unknown>;

const isRec = (value: unknown): value is Rec => value !== null && typeof value === "object" && !Array.isArray(value);

/** Fixed wording only: never a path, URL, filename or payload. */
export const CODEX_INPUT_REFUSALS = {
  imageReference: "Codex (App Server) accepts inline base64 images only. Send the image bytes as a data URL.",
  imageFormat: "Codex (App Server) accepts PNG, JPEG, WebP and GIF images whose bytes match the declared type.",
  imageRole: "Codex (App Server) accepts images in user messages only.",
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

function partRefusal(part: unknown, user: boolean, format: MediaFormat): string | undefined {
  if (!isRec(part) || typeof part.type !== "string") return undefined;
  if (LOCAL_REFERENCE_TYPES.has(part.type)) return CODEX_INPUT_REFUSALS.localReference;
  if (OTHER_MEDIA_TYPES.has(part.type)) return CODEX_INPUT_REFUSALS.otherPart;
  if (IMAGE_TYPES.has(part.type)) {
    if (!user) return CODEX_INPUT_REFUSALS.imageRole;
    return format.imageUrl(part) === null ? CODEX_INPUT_REFUSALS.imageReference : undefined;
  }
  if (AUDIO_TYPES.has(part.type)) {
    if (!user) return CODEX_INPUT_REFUSALS.audioRole;
    return format.readableAudio(part) ? undefined : CODEX_INPUT_REFUSALS.audioFormat;
  }
  return undefined;
}

function contentRefusal(content: unknown, user: boolean, format: MediaFormat): string | undefined {
  if (!Array.isArray(content)) return undefined;
  for (const part of content) {
    const refusal = partRefusal(part, user, format);
    if (refusal) return refusal;
  }
  return undefined;
}

/** A refusal for a Chat (`messages`) or Responses (`input`) body, or `undefined` when nothing is lost. */
export function codexTurnRawMediaRefusal(body: unknown, results?: ReadonlyMap<string, unknown>): string | undefined {
  if (!isRec(body)) return undefined;
  if (Array.isArray(body.messages)) {
    for (const message of body.messages) {
      if (!isRec(message)) continue;
      const refusal = contentRefusal(message.content, message.role === "user", CHAT_FORMAT);
      if (refusal) return refusal;
    }
  }
  if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (!isRec(item)) continue;
      // An `agent_message` reaches the model as a user turn. A bare block has no role to carry it.
      const user = item.role === "user" || item.type === "agent_message";
      const result = item.type === "function_call_output" && typeof item.call_id === "string" && results?.has(item.call_id);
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

/**
 * Whether the caller declared a tool the model may call. Hosted tools such as `file_search` never
 * reach the parsed catalog, so the declarations are read from the body.
 */
export function codexTurnDeclaresTools(body: unknown): boolean {
  if (!isRec(body)) return false;
  if (body.tool_choice === "none" || (body.tool_choice === undefined && body.function_call === "none")) return false;
  return declaresAny(body.tools) || declaresAny(body.functions)
    || (Array.isArray(body.input) && body.input.some(item => isRec(item) && item.type === "additional_tools" && declaresAny(item.tools)));
}

export interface CodexRawRefusal {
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
