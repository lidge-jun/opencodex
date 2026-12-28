import { Buffer } from "node:buffer";

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_BRACKET = 0x5b;
const OPEN_BRACE = 0x7b;
const NEAR_BYTES = 64;

/** The most objects and arrays one client JSON body may contain. */
export const MAX_JSON_BODY_CONTAINERS = 1_000_000;

/**
 * Counts the objects and arrays in JSON text before it is parsed, over any split into chunks.
 *
 * Works on UTF-8 bytes: every byte of a multi-byte character is above 0x7f, so quotes, backslashes
 * and brackets are never part of one and a chunk may end inside a character. Strings are skipped by
 * searching for the closing quote, which keeps large text and image bodies cheap. It does not
 * validate: for text that is not JSON the count means nothing, and JSON.parse refuses it afterwards.
 */
export class JsonContainerCounter {
  #count = 0;
  #inString = false;
  /** The chunk ended on an odd run of backslashes, so the next byte is escaped. */
  #escaped = false;

  constructor(readonly limit: number = MAX_JSON_BODY_CONTAINERS) {}

  get count(): number { return this.#count; }

  /** Count one chunk. True once the total is above the limit; the rest of that chunk is not read. */
  add(chunk: Uint8Array): boolean {
    const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const end = bytes.length;
    let at = 0;
    while (at < end) {
      if (this.#inString) {
        if (this.#escaped) { this.#escaped = false; at++; continue; }
        // Escapes and quotes are often close together, where a native search per quote costs more than reading.
        const near = Math.min(end, at + NEAR_BYTES);
        while (at < near && this.#inString && !this.#escaped) {
          const byte = bytes[at++]!;
          if (byte === QUOTE) this.#inString = false;
          else if (byte === BACKSLASH) {
            if (at < end) at++;
            else this.#escaped = true;
          }
        }
        if (at < near || !this.#inString || this.#escaped || at >= end) continue;
        const quote = bytes.indexOf(QUOTE, at);
        const stop = quote === -1 ? end : quote;
        let run = stop;
        while (run > at && bytes[run - 1] === BACKSLASH) run--;
        const escaped = ((stop - run) & 1) === 1;
        if (quote === -1) { this.#escaped = escaped; return false; }
        at = quote + 1;
        if (!escaped) this.#inString = false;
        continue;
      }
      const byte = bytes[at++]!;
      if (byte === QUOTE) this.#inString = true;
      else if ((byte === OPEN_BRACKET || byte === OPEN_BRACE) && ++this.#count > this.limit) return true;
    }
    return false;
  }
}

/**
 * The containers in complete JSON text, or null above the limit. Text of at most uncountedLength
 * holds fewer than that and answers 0 unread.
 */
export function countJsonContainers(
  text: string | Uint8Array, uncountedLength: number, limit: number = MAX_JSON_BODY_CONTAINERS,
): number | null {
  if (text.length <= uncountedLength) return 0;
  const counter = new JsonContainerCounter(limit);
  return counter.add(typeof text === "string" ? Buffer.from(text, "utf8") : text) ? null : counter.count;
}

/** Whether complete JSON text has more containers than allowed. */
export function exceedsJsonContainerLimit(text: string | Uint8Array, limit: number = MAX_JSON_BODY_CONTAINERS): boolean {
  return countJsonContainers(text, limit, limit) === null;
}

export function jsonContainerLimitMessage(limit: number = MAX_JSON_BODY_CONTAINERS): string {
  return "OpenCodex refused this request before parsing it: its JSON body has more than " + limit + " objects and arrays. "
    + "This is a local proxy limit, not a provider refusal. Send fewer or simpler tool definitions, or start a shorter conversation.";
}
