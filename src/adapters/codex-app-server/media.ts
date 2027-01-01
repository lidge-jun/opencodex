import { fitAcpImages } from "../acp-core/images";
import type { OcxParsedRequest } from "../../types";
import { audioContentFromRaw } from "../../responses/audio";
import type { CodexUserInput } from "./protocol";
import { CODEX_INPUT_REFUSALS } from "./raw-media";

/** Decoded size caps. Base64 grows them by a third, which still fits the frame. */
export const MAX_CODEX_IMAGE_BYTES = 3 * 1024 * 1024;
export const MAX_CODEX_AUDIO_BYTES = 4 * 1024 * 1024;
export const MAX_CODEX_TOTAL_MEDIA_BYTES = 5 * 1024 * 1024;
export const MAX_CODEX_IMAGES = 16;

/** An unlisted model follows the CLI default. A listed model must declare the modality. */
export function modelModalityRefusal(kind: "image" | "audio", modalities: readonly string[] | undefined): string | undefined {
  if (modalities ? !modalities.includes(kind) : kind === "audio") return CODEX_INPUT_REFUSALS[`${kind}Model`];
  return undefined;
}

export type CodexInputRefusalCode = "unsupported_input_modality" | "unsupported_capability";

/** A request this provider cannot represent. The adapter answers it as a non-retryable 400. */
export class CodexAppServerInputError extends Error {
  constructor(readonly code: CodexInputRefusalCode, message: string) {
    super(message);
    this.name = "CodexAppServerInputError";
  }
}

export const refuseInput = (message: string): never => {
  throw new CodexAppServerInputError("unsupported_input_modality", message);
};

type MediaInput = Extract<CodexUserInput, { type: "image" | "audio" }>;
interface NativeMedia {
  readonly input: MediaInput;
  readonly bytes: number;
}

/** Largest base64 length that can decode to `maxBytes`. */
const maxBase64Length = (maxBytes: number): number => Math.ceil(maxBytes / 3) * 4;

export function decodedLength(base64: string): number {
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

// Details the CLI honors. It answers `low` by replacing the image with a text note, so that hint is left
// out and the image is sent at the default detail.
const IMAGE_DETAILS: ReadonlySet<string> = new Set(["auto", "high", "original"]);

function nativeImage(imageUrl: unknown, detail: unknown, allowFit = false): NativeMedia {
  if (typeof imageUrl !== "string" || !/^data:/i.test(imageUrl)) return refuseInput(CODEX_INPUT_REFUSALS.imageReference);
  const comma = imageUrl.indexOf(",");
  const header = comma < 0 ? null : /^data:([^;,]+)((?:;[^;,]*)*);base64$/i.exec(imageUrl.slice(0, comma));
  if (!header) return refuseInput(CODEX_INPUT_REFUSALS.imageReference);
  const declared = header[1]!.trim().toLowerCase();
  const data = imageUrl.slice(comma + 1).replace(/\s+/g, "");
  if (data.length === 0 || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    return refuseInput(CODEX_INPUT_REFUSALS.imageFormat);
  }
  const bytes = decodedLength(data);
  if (!allowFit && bytes > MAX_CODEX_IMAGE_BYTES) return refuseInput(CODEX_INPUT_REFUSALS.imageSize);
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

export class CodexMediaBudget {
  private readonly slots: { imageUrl: string; replace: (url: string) => void }[] = [];
  private imageBytes = 0;
  private audioBytes = 0;
  private oversized = false;

  get needsFit(): boolean {
    return this.oversized || this.imageBytes + this.audioBytes > MAX_CODEX_TOTAL_MEDIA_BYTES;
  }

  image(url: unknown, detail: unknown, replace?: (url: string) => void): NativeMedia {
    if (this.slots.length >= MAX_CODEX_IMAGES) return refuseInput(CODEX_INPUT_REFUSALS.imageCount);
    const image = nativeImage(url, detail, true);
    this.imageBytes += image.bytes;
    this.oversized ||= image.bytes > MAX_CODEX_IMAGE_BYTES;
    replace?.(image.input.url);
    this.slots.push({ imageUrl: image.input.url, replace: replace ?? (value => { image.input.url = value; }) });
    return image;
  }

  audio(data: unknown, format: unknown): NativeMedia {
    const audio = nativeAudio(data, format);
    this.audioBytes += audio.bytes;
    if (this.audioBytes > MAX_CODEX_TOTAL_MEDIA_BYTES) return refuseInput(CODEX_INPUT_REFUSALS.totalSize);
    return audio;
  }

  enforce(): void {
    if (this.oversized) refuseInput(CODEX_INPUT_REFUSALS.imageSize);
    if (this.needsFit) refuseInput(CODEX_INPUT_REFUSALS.totalSize);
  }

  async fit(signal?: AbortSignal): Promise<void> {
    const content = this.slots.map(({ imageUrl }) => ({ type: "image" as const, imageUrl }));
    const request: OcxParsedRequest = {
      modelId: "", stream: false, options: {}, context: { messages: [{ role: "user", content, timestamp: 0 }] },
    };
    const available = MAX_CODEX_TOTAL_MEDIA_BYTES - this.audioBytes;
    const fitted = await fitAcpImages(request, signal, {
      maxImageBytes: maxBase64Length(MAX_CODEX_IMAGE_BYTES),
      maxTotalBytes: Math.floor(available / 3) * 4,
    });
    const parts = fitted.context.messages[0]?.content;
    if (!Array.isArray(parts) || parts.length !== this.slots.length) return refuseInput(CODEX_INPUT_REFUSALS.totalSize);
    let total = this.audioBytes;
    for (const [index, part] of parts.entries()) {
      if (part.type !== "image") return refuseInput(CODEX_INPUT_REFUSALS.totalSize);
      const image = nativeImage(part.imageUrl, undefined);
      total += image.bytes;
      if (total > MAX_CODEX_TOTAL_MEDIA_BYTES) return refuseInput(CODEX_INPUT_REFUSALS.totalSize);
      this.slots[index]!.replace(image.input.url);
    }
  }
}
