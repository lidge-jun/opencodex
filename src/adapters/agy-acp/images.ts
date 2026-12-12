/**
 * Fit retained inline images to the ACP encoded byte caps before the prompt is built.
 *
 * Long Codex conversations replay earlier image results every turn; one valid screenshot over the
 * per-image cap, or several that add up past the aggregate cap, used to abort the whole turn. Images
 * that already fit are left byte-identical. Oversized ones are re-encoded with the shared image codec
 * (its deterministic encode cache only) behind the normalizer's pre-decode guards; this module never
 * touches the normalizer's shared emitted-position store, so ACP preparation cannot change how another
 * adapter tiers the same image. Image-part admission is bounded before parsing or codec work. Malformed
 * images and developer-role images stay untouched so
 * `acpPromptBlocks` keeps rejecting them with its existing error. When an image that needs fitting cannot
 * be decoded safely, the request is returned unchanged and the existing cap error still applies.
 */
import {
  bunImageEncode, bunImageValidate, MAX_INPUT_BASE64_LENGTH, MAX_INPUT_PIXELS, processAt, TERMINAL_POS, TIER_SPECS,
  type EncodeFn, type ValidateFn,
} from "../anthropic-image-codec";
import { sniffImageDimensions } from "../anthropic-image-guard";
import { enterImageDecode } from "../anthropic-image-normalize";
import type { OcxContentPart, OcxParsedRequest } from "../../types";
import {
  MAX_ACP_IMAGE_ENCODED_BYTES, MAX_ACP_IMAGES, MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES,
  parseAcpInlineImage, UnsupportedAcpMedia,
} from "./acp";

export const ACP_IMAGE_TOO_LARGE_NOTE = "[image omitted: exceeds the ACP per-image encoded byte limit]";
export const ACP_IMAGE_BUDGET_NOTE = "[image omitted: inline images exceeded the ACP total image budget; older images were dropped]";
/** One delta plus one full-replay fallback, with at most one call per image and ladder position. */
export const MAX_ACP_IMAGE_PROCESS_CALLS_PER_REQUEST = MAX_ACP_IMAGES * TIER_SPECS.length * 2;

export interface AcpImageWorkBudget {
  remaining: number;
}

export function createAcpImageWorkBudget(): AcpImageWorkBudget {
  return { remaining: MAX_ACP_IMAGE_PROCESS_CALLS_PER_REQUEST };
}

export interface FitAcpImagesOptions {
  /** Test seam for the encode step. */
  encode?: EncodeFn;
  /** Test seam for pass-through decode validation. */
  validate?: ValidateFn;
  /** Shared by the delta and a possible full replay so one request has a fixed codec-work ceiling. */
  workBudget?: AcpImageWorkBudget;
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
  dimensions?: ReturnType<typeof sniffImageDimensions>;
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
  const imageParts: Array<{ message: number; part: number; imageUrl: string }> = [];
  for (const [message, entry] of parsed.context.messages.entries()) {
    if ((entry.role !== "user" && entry.role !== "toolResult") || typeof entry.content === "string") continue;
    for (const [part, content] of entry.content.entries()) {
      if (content.type !== "image") continue;
      if (imageParts.length >= MAX_ACP_IMAGES) {
        throw new UnsupportedAcpMedia(`An ACP prompt supports at most ${MAX_ACP_IMAGES} inline images.`);
      }
      imageParts.push({ message, part, imageUrl: content.imageUrl });
    }
  }

  const slots: Slot[] = [];
  let totalSize = 0;
  for (const { message, part, imageUrl } of imageParts) {
    const image = parseAcpInlineImage(imageUrl);
    if (!image) continue;
    slots.push({ message, part, source: image.base64, mediaType: image.mediaType.toLowerCase(), pos: -1, size: image.base64.length });
    totalSize += image.base64.length;
  }
  if (slots.every(slot => slot.size <= MAX_ACP_IMAGE_ENCODED_BYTES) && totalSize <= MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES) return parsed;

  try {
    await fit(slots, totalSize, signal, options, options.workBudget ?? createAcpImageWorkBudget());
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

async function fit(
  slots: Slot[],
  initialTotal: number,
  signal: AbortSignal | undefined,
  options: FitAcpImagesOptions,
  workBudget: AcpImageWorkBudget,
): Promise<void> {
  let totalSize = initialTotal;
  const encode = options.encode ?? bunImageEncode;
  const validate = options.validate ?? bunImageValidate;
  const reencode = async (slot: Slot, pos: number): Promise<void> => {
    // Mirror the normalizer's pre-decode guards: never decode an absurd payload or pixel count.
    if (slot.pos < 0) {
      const dims = sniffImageDimensions(slot.source);
      if (slot.source.length > MAX_INPUT_BASE64_LENGTH || (dims && dims.width * dims.height > MAX_INPUT_PIXELS)) throw new Unfittable();
      slot.dimensions = dims;
    }
    if (signal?.aborted) aborted(signal);
    if (workBudget.remaining <= 0) {
      throw new UnsupportedAcpMedia("The inline images require too much ACP image fitting.");
    }
    workBudget.remaining--;
    const leave = await enterImageDecode(signal);
    try {
      if (signal?.aborted) aborted(signal);
      const result = await processAt(slot.source, pos, slot.mediaType, encode, validate, signal);
      if (signal?.aborted) aborted(signal);
      if (result.kind === "failed") throw new Unfittable();
      const previousSize = slot.size;
      const finalPass = result.kind === "pass" && !!slot.dimensions
        && TIER_SPECS.slice(result.pos + 1).every(spec =>
          slot.dimensions!.width <= spec.maxEdge
          && slot.dimensions!.height <= spec.maxEdge
          && slot.source.length <= spec.hardCap);
      slot.pos = finalPass ? TERMINAL_POS : result.pos;
      if (result.kind === "encoded") {
        slot.replacement = { data: result.data, mediaType: result.mediaType };
        slot.size = result.data.length;
      } else if (!slot.replacement) {
        // A later terminal pass describes the original source. Keep an already-smaller encoding.
        slot.replacement = undefined;
        slot.size = slot.source.length;
      }
      totalSize += slot.size - previousSize;
    } finally {
      leave();
    }
  };

  // 1. Re-encode every image over the per-image cap, starting at the highest-fidelity position.
  for (const slot of slots) {
    if (slot.size > MAX_ACP_IMAGE_ENCODED_BYTES) await reencode(slot, 0);
  }
  // 2. Demote the oldest still-shrinkable image one position at a time until the total fits.
  let shrinkIndex = 0;
  while (totalSize > MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES) {
    while (shrinkIndex < slots.length && slots[shrinkIndex]!.pos >= TERMINAL_POS) shrinkIndex++;
    const slot = slots[shrinkIndex];
    if (!slot) break;
    await reencode(slot, slot.pos + 1);
  }
  // 3. The terminal position accepts its measured size, so enforce the per-image cap explicitly.
  for (const slot of slots) {
    if (slot.note === undefined && slot.size > MAX_ACP_IMAGE_ENCODED_BYTES) {
      slot.note = ACP_IMAGE_TOO_LARGE_NOTE;
      totalSize -= slot.size;
    }
  }
  // 4. Still over the total: omit the oldest images.
  for (const slot of slots) {
    if (totalSize <= MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES) break;
    if (slot.note !== undefined) continue;
    slot.note = ACP_IMAGE_BUDGET_NOTE;
    totalSize -= slot.size;
  }
}
