type UploadFormat = { extension: string; type: string };

/** How many leading bytes the checks below read. */
export const AUDIO_SIGNATURE_BYTES = 12;

const ascii = (head: Uint8Array, start: number, text: string) =>
  [...text].every((char, index) => head[start + index] === char.charCodeAt(0));

/** HEIF, AVIF and Canon raw photos share the `ftyp` box with M4A; the major brand tells them apart. */
export const isPhotoFile = (head: Uint8Array) => ascii(head, 4, "ftyp")
  && /^(?:hei[cxms]|hev[cxms]|mif[12]|miaf|msf1|avi[fos]|crx )$/.test(String.fromCharCode(...head.subarray(8, 12)));

/**
 * The container a file's leading bytes declare. openai/codex names its upload from the clip's MIME
 * type (backend-client client.rs transcribe_audio), but Bun's multipart parser drops a part's
 * Content-Type, so the bytes are the only type evidence that survives ingress here.
 */
export function sniffAudioFormat(head: Uint8Array): UploadFormat | undefined {
  if (ascii(head, 0, "RIFF") && ascii(head, 8, "WAVE")) return { extension: ".wav", type: "audio/wav" };
  if (ascii(head, 0, "OggS")) return { extension: ".ogg", type: "audio/ogg" };
  if (ascii(head, 0, "fLaC")) return { extension: ".flac", type: "audio/flac" };
  if (ascii(head, 4, "ftyp") && !isPhotoFile(head)) return { extension: ".m4a", type: "audio/mp4" };
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return { extension: ".webm", type: "audio/webm" };
  // ID3 tag, or an MPEG audio frame sync whose layer bits are set (ADTS AAC leaves them zero).
  if (ascii(head, 0, "ID3") || (head[0] === 0xff && (head[1]! & 0xe0) === 0xe0 && ((head[1]! >> 1) & 3) !== 0)) {
    return { extension: ".mp3", type: "audio/mpeg" };
  }
  return undefined;
}

/** Gemini's MIME type for a file. It also takes ADTS AAC and AIFF, which OpenAI's list leaves out. */
export async function geminiAudioType(file: Blob): Promise<string | undefined> {
  const signature = async (start: number) =>
    new Uint8Array(await file.slice(start, start + AUDIO_SIGNATURE_BYTES).arrayBuffer());
  const head = await signature(0);
  if (!ascii(head, 0, "ID3")) return geminiSignatureType(head);
  // An ID3 tag can lead AAC or FLAC as well as MP3, so the bytes after it decide. Text can start with
  // "ID3" too: a real tag has version 2 to 4, a size with 7 bits a byte, and something behind it.
  const size = head.subarray(6, 10);
  const footer = (head[5]! & 0x10) === 0 ? 0 : 10;
  const end = 10 + size.reduce((total, byte) => total * 128 + byte, 0) + footer;
  if (![2, 3, 4].includes(head[3]!) || size.some(byte => byte > 0x7f) || end >= file.size) return undefined;
  return geminiSignatureType(await signature(end)) ?? "audio/mpeg";
}

function geminiSignatureType(head: Uint8Array): string | undefined {
  const type = sniffAudioFormat(head)?.type;
  if (type) return type === "audio/mp4" ? "audio/m4a" : type;
  if (head[0] === 0xff && (head[1]! & 0xf6) === 0xf0) return "audio/aac";
  return ascii(head, 0, "FORM") && (ascii(head, 8, "AIFF") || ascii(head, 8, "AIFC")) ? "audio/aiff" : undefined;
}
