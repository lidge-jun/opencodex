/**
 * Fit retained inline images to the ACP encoded byte caps before the prompt is built.
 *
 * Long Codex conversations replay earlier image results every turn; one valid screenshot over the
 * per-image cap, or several that add up past the aggregate cap, used to abort the whole turn. Images
 * that already fit are left byte-identical. Oversized ones are re-encoded with the shared image codec
 * (its deterministic encode cache only) behind the normalizer's pre-decode guards; this module never
 * touches the normalizer's shared emitted-position store, so ACP preparation cannot change how another
 * adapter tiers the same image. Malformed images and developer-role images stay untouched so
 * `acpPromptBlocks` keeps rejecting them with its existing error. When an image that needs fitting cannot
 * be decoded safely, the request is returned unchanged and the existing cap error still applies.
 */
import {
  bunImageEncode, bunImageValidate, MAX_INPUT_BASE64_LENGTH, MAX_INPUT_PIXELS, processAt, TERMINAL_POS,
  type EncodeFn, type ValidateFn,
} from "../anthropic-image-codec";
import { sniffImageDimensions } from "../anthropic-image-guard";
import { enterImageDecode } from "../anthropic-image-normalize";
import type { OcxContentPart, OcxParsedRequest } from "../../types";
import { MAX_ACP_IMAGE_ENCODED_BYTES, MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES, parseAcpInlineImage } from "./acp";

export const ACP_IMAGE_TOO_LARGE_NOTE = "[image omitted: exceeds the ACP per-image encoded byte limit]";
export const ACP_IMAGE_BUDGET_NOTE = "[image omitted: inline images exceeded the ACP total image budget; older images were dropped]";

export interface FitAcpImagesOptions {
  /** Test seam for the encode step. */
  encode?: EncodeFn;
  /** Test seam for pass-through decode validation. */
  validate?: ValidateFn;
}

interface Slot {
  message: number;
  part: number;
  source: string;
  mediaType: string;
  /** Ladder position the current bytes came from; -1 while the original bytes are untouched. */
  pos: number;
  /** Encoded bytes currently planned for the wire. */
  size: number;
  replacement?: { data: string; mediaType: string };
  note?: string;
}

function aborted(signal?: AbortSignal): never {
  throw signal?.reason ?? new DOMException("Aborted", "AbortError");
}

/** An image that needs fitting but cannot be decoded safely: leave the request to the existing caps. */
class Unfittable extends Error {}

/** Return `parsed` itself when every retained image fits; otherwise a copy whose images fit both caps. */
export async function fitAcpImages(
  parsed: OcxParsedRequest,
  signal?: AbortSignal,
  options: FitAcpImagesOptions = {},
): Promise<OcxParsedRequest> {
  const slots: Slot[] = [];
  for (const [message, entry] of parsed.context.messages.entries()) {
    if ((entry.role !== "user" && entry.role !== "toolResult") || typeof entry.content === "string") continue;
    for (const [part, content] of entry.content.entries()) {
      if (content.type !== "image") continue;
      const image = parseAcpInlineImage(content.imageUrl);
      if (!image) continue;
      slots.push({ message, part, source: image.base64, mediaType: image.mediaType.toLowerCase(), pos: -1, size: image.base64.length });
    }
  }
  const live = () => slots.filter(slot => slot.note === undefined);
  const total = () => live().reduce((sum, slot) => sum + slot.size, 0);
  if (slots.every(slot => slot.size <= MAX_ACP_IMAGE_ENCODED_BYTES) && total() <= MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES) return parsed;

  try {
    await fit(slots, signal, options);
  } catch (error) {
    if (error instanceof Unfittable) return parsed;
    throw error;
  }

  const messages = [...parsed.context.messages];
  for (const slot of slots) {
    if (slot.note === undefined && !slot.replacement) continue;
    const entry = messages[slot.message]!;
    if (entry.role !== "user" && entry.role !== "toolResult") continue;
    const content = [...(entry.content as OcxContentPart[])];
    const original = content[slot.part]!;
    content[slot.part] = slot.note !== undefined
      ? { type: "text", text: slot.note }
      : { ...original, imageUrl: `data:${slot.replacement!.mediaType};base64,${slot.replacement!.data}` } as OcxContentPart;
    messages[slot.message] = { ...entry, content };
  }
  return { ...parsed, context: { ...parsed.context, messages } };
}

async function fit(slots: Slot[], signal: AbortSignal | undefined, options: FitAcpImagesOptions): Promise<void> {
  const live = () => slots.filter(slot => slot.note === undefined);
  const total = () => live().reduce((sum, slot) => sum + slot.size, 0);
  const encode = options.encode ?? bunImageEncode;
  const validate = options.validate ?? bunImageValidate;
  const reencode = async (slot: Slot, pos: number): Promise<void> => {
    // Mirror the normalizer's pre-decode guards: never decode an absurd payload or pixel count.
    if (slot.pos < 0) {
      const dims = sniffImageDimensions(slot.source);
      if (slot.source.length > MAX_INPUT_BASE64_LENGTH || (dims && dims.width * dims.height > MAX_INPUT_PIXELS)) throw new Unfittable();
    }
    if (signal?.aborted) aborted(signal);
    const leave = await enterImageDecode(signal);
    try {
      if (signal?.aborted) aborted(signal);
      const result = await processAt(slot.source, pos, slot.mediaType, encode, validate);
      if (signal?.aborted) aborted(signal);
      if (result.kind === "failed") throw new Unfittable();
      slot.pos = result.pos;
      if (result.kind === "encoded") {
        slot.replacement = { data: result.data, mediaType: result.mediaType };
        slot.size = result.data.length;
      } else {
        slot.replacement = undefined;
        slot.size = slot.source.length;
      }
    } finally {
      leave();
    }
  };

  // 1. Re-encode every image over the per-image cap, starting at the highest-fidelity position.
  for (const slot of slots) {
    if (slot.size > MAX_ACP_IMAGE_ENCODED_BYTES) await reencode(slot, 0);
  }
  // 2. Demote the oldest still-shrinkable image one position at a time until the total fits.
  while (total() > MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES) {
    const slot = live().find(candidate => candidate.pos < TERMINAL_POS);
    if (!slot) break;
    await reencode(slot, slot.pos + 1);
  }
  // 3. The terminal position accepts its measured size, so enforce the per-image cap explicitly.
  for (const slot of live()) if (slot.size > MAX_ACP_IMAGE_ENCODED_BYTES) slot.note = ACP_IMAGE_TOO_LARGE_NOTE;
  // 4. Still over the total: omit the oldest images.
  for (const slot of live()) {
    if (total() <= MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES) break;
    slot.note = ACP_IMAGE_BUDGET_NOTE;
  }
}
