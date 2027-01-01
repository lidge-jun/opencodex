import { collectImageRefs, TOTAL_IMAGE_BASE64_BUDGET } from "../anthropic-image-guard";
import { normalizeImageTargets, STABLE_IMAGE_DEMOTION_RATIO, type NormalizeTarget } from "../anthropic-image-normalize";

const OVERFLOW_DROP_NOTE = "[image omitted: total image payload exceeded the provider request budget; older images were dropped]";

/**
 * Normalize and bound base64 images in framed stdin lines; undecodable or over-budget images are omitted.
 */
export async function fitConversationImages(lines: readonly string[], abortSignal?: AbortSignal): Promise<string[]> {
  return Promise.all(lines.map(async line => {
    if (!line.includes('"type":"base64"')) return line;
    const frame = JSON.parse(line) as { message: unknown };
    const targets = collectImageRefs([frame.message]).flatMap((ref): NormalizeTarget[] => {
      if (ref.base64 === null) return [];
      const block = ref.container[ref.index] as { source: { media_type: string } };
      return [{
        base64: ref.base64,
        mediaType: block.source.media_type,
        retainsBytesOnDrop: false,
        replace: (data, mediaType) => {
          ref.container[ref.index] = { type: "image", source: { type: "base64", media_type: mediaType, data } };
        },
        drop: note => {
          ref.container[ref.index] = { type: "text", text: note };
        },
      }];
    });
    if (targets.length === 0) return line;
    await normalizeImageTargets(targets, {
      abortSignal,
      overflowAction: "drop",
      startAtFullSize: true,
      demotionTarget: Math.floor(TOTAL_IMAGE_BASE64_BUDGET * STABLE_IMAGE_DEMOTION_RATIO),
    });
    const remaining = collectImageRefs([frame.message]).filter(ref => ref.base64 !== null);
    let total = remaining.reduce((sum, ref) => sum + (ref.base64?.length ?? 0), 0);
    for (const ref of remaining) {
      if (total <= TOTAL_IMAGE_BASE64_BUDGET) break;
      total -= ref.base64?.length ?? 0;
      ref.container[ref.index] = { type: "text", text: OVERFLOW_DROP_NOTE };
    }
    return JSON.stringify(frame);
  }));
}
