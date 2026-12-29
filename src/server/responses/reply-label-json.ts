import { cap, decoder, type Find, patchTop, prose, snapshot, topMatches, wholeText } from "./reply-label-message";
import { adverseTargets } from "./reply-label-notices";
import type { Stage } from "./reply-label-pump";

function nonstream(buf: Buffer, find: Find) {
  const r = JSON.parse(decoder.decode(buf)),
    item = snapshot(r) ?? undefined,
    part = prose(item);
  if (!item || !part) return;
  // Only the selected message is read for decisions. The response echoes the
  // request, whose tool schemas may name the same fields.
  if (adverseTargets(item, 0).length) return;
  const whole = wholeText(item);
  if (!topMatches(r, whole)) return;
  const suffix = find();
  if (!suffix) return;
  patchTop(r, whole, suffix);
  part.text += suffix;
  return Buffer.from(JSON.stringify(r));
}

export function jsonBody(find: Find): Stage {
  const parts: Uint8Array[] = [];
  let size = 0;
  return {
    transform(chunk, c) {
      size += chunk.length;
      if (parts.length >= 4096) size = cap + 1;
      if (size <= cap) {
        parts.push(chunk);
        return;
      }
      for (const raw of parts.splice(0)) c.enqueue(raw);
      c.enqueue(chunk);
    },
    flush(c) {
      if (!parts.length) return;
      const original = Buffer.concat(parts);
      let out;
      try {
        out = nonstream(original, find);
      } catch {
        // Invalid JSON or missing evidence must never truncate the answer.
        out = original;
      }
      c.enqueue(out ?? original);
    },
    release(c) {
      for (const raw of parts.splice(0)) c.enqueue(raw);
    },
    stop() {},
  };
}
