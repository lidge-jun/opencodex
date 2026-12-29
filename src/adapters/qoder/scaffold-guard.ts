/** Vendor-scaffolding guard for the qoder route. */

/** Error code for a turn refused because vendor scaffolding reached the text channel. */
export const QODER_SCAFFOLD_ERROR_CODE = "vendor_scaffold_detected";

const REMINDER_OPEN = "<system-reminder";
const REMINDER_CLOSE = "</system-reminder>";

/** Scaffolding signatures that are never repaired. */
const UNREPAIRABLE_MARKERS = ["<functions.", "<invoke name=", "<invoke>", "</invoke>", REMINDER_CLOSE] as const;

/** Markers that end a block rather than start one; their prefix is never an answer. */
const CLOSING_MARKERS = new Set<string>(["</invoke>", REMINDER_CLOSE]);

/** Every marker the scanner must be able to recognize mid-split. */
const ALL_MARKERS = [REMINDER_OPEN, ...UNREPAIRABLE_MARKERS] as const;

const MAX_MARKER_LENGTH = Math.max(...ALL_MARKERS.map(marker => marker.length));

/** True when `<system-reminder` at `at` is the tag rather than the start of a longer word. */
function reminderOpensHere(text: string, at: number): boolean {
  const after = text[at + REMINDER_OPEN.length];
  return after === undefined || /[\s/>]/.test(after);
}

/** Fold one UTF-16 code unit the way `toLowerCase()` does, when that yields one code unit. */
function foldCodeUnit(code: number): number {
  if (code >= 65 && code <= 90) return code + 32;
  if (code < 128) return code;
  const lowered = String.fromCharCode(code).toLowerCase();
  return lowered.length === 1 ? lowered.charCodeAt(0) : code;
}

function indexOfMarker(text: string, marker: string, from = 0): number {
  const last = text.length - marker.length;
  outer: for (let at = Math.max(0, from); at <= last; at++) {
    for (let offset = 0; offset < marker.length; offset++) {
      if (foldCodeUnit(text.charCodeAt(at + offset)) !== marker.charCodeAt(offset)) continue outer;
    }
    return at;
  }
  return -1;
}

/** Ceiling on a suppressed block before it is treated as unterminated. */
const MAX_SUPPRESSED_CHARS = 64 * 1024;

/** Result of feeding one chunk: the text safe to forward, and a refusal reason once tripped. */
export interface ScaffoldFilterResult {
  /** Text cleared for the client. Empty when everything in the chunk was held or dropped. */
  text: string;
  /** Non-null exactly once, on the chunk that trips the guard. */
  fail: string | null;
}

/** Longest suffix of `text` that could still grow into one of the markers. */
function heldSuffixLength(text: string): number {
  const limit = Math.min(MAX_MARKER_LENGTH - 1, text.length);
  for (let length = limit; length > 0; length--) {
    for (const marker of ALL_MARKERS) {
      if (marker.length > length && indexOfMarker(text, marker.slice(0, length), text.length - length) >= 0) {
        return length;
      }
    }
  }
  return 0;
}

/** Streaming scaffolding filter for one channel (text or reasoning). */
export class QoderScaffoldFilter {
  private mode: "pass" | "suppress" = "pass";
  private pending = "";
  private suppressedTail = "";
  private suppressedChars = 0;
  private failed = false;
  /** True once a reminder block has been suppressed on this channel. */
  private suppressedBlock = false;
  /** Open reminder blocks; only the closer that unwinds the last one ends suppression. */
  private suppressDepth = 0;

  /** Unpublished marker-prefix characters; excludes suppressed block content. */
  get pendingTextLength(): number {
    return this.pending.length;
  }

  push(chunk: string): ScaffoldFilterResult {
    if (this.failed || !chunk) return { text: "", fail: null };
    let cleared = "";
    let buffer = this.mode === "pass" ? this.pending + chunk : chunk;
    this.pending = "";

    for (;;) {
      if (this.mode === "suppress") {
        const scan = this.suppressedTail + buffer;
        // Unwind nesting rather than ending at the first closer.
        let cursor = 0;
        let close = -1;
        for (;;) {
          const nextClose = indexOfMarker(scan, REMINDER_CLOSE, cursor);
          if (nextClose < 0) break;
          let nextOpen = indexOfMarker(scan, REMINDER_OPEN, cursor);
          while (nextOpen >= 0 && !reminderOpensHere(scan, nextOpen)) {
            nextOpen = indexOfMarker(scan, REMINDER_OPEN, nextOpen + 1);
          }
          if (nextOpen >= 0 && nextOpen < nextClose) {
            this.suppressDepth += 1;
            cursor = nextOpen + REMINDER_OPEN.length;
            continue;
          }
          this.suppressDepth -= 1;
          cursor = nextClose + REMINDER_CLOSE.length;
          if (this.suppressDepth === 0) {
            close = nextClose;
            break;
          }
        }
        if (close < 0) {
          this.suppressedChars += buffer.length;
          if (this.suppressedChars > MAX_SUPPRESSED_CHARS) {
            return this.fail(cleared, `an unterminated ${REMINDER_OPEN}> block`);
          }
          // The block is discarded as it arrives; only enough tail to spot a split closer is kept.
          // The tail must cover a split opener too, now that nesting is counted.
          this.suppressedTail = scan.slice(Math.max(0, scan.length - (MAX_MARKER_LENGTH - 1)));
          return { text: cleared, fail: null };
        }
        buffer = scan.slice(close + REMINDER_CLOSE.length);
        this.mode = "pass";
        this.suppressedTail = "";
        this.suppressedChars = 0;
        continue;
      }

      let earliest = -1;
      let found = "";
      for (const marker of ALL_MARKERS) {
        let at = indexOfMarker(buffer, marker);
        while (at >= 0 && marker === REMINDER_OPEN && !reminderOpensHere(buffer, at)) {
          at = indexOfMarker(buffer, marker, at + 1);
        }
        if (at < 0) continue;
        // A closer sitting exactly where an opener starts cannot happen, so ties are impossible.
        if (earliest < 0 || at < earliest) {
          earliest = at;
          found = marker;
        }
      }

      if (earliest < 0) {
        const held = heldSuffixLength(buffer);
        cleared += held > 0 ? buffer.slice(0, buffer.length - held) : buffer;
        this.pending = held > 0 ? buffer.slice(buffer.length - held) : "";
        return { text: cleared, fail: null };
      }

      // Text produced before the scaffolding is the model's own answer, and it is kept — but only while
      // this channel has not already suppressed a block.
      if (!CLOSING_MARKERS.has(found) && (found === REMINDER_OPEN || !this.suppressedBlock)) {
        cleared += buffer.slice(0, earliest);
      }
      if (found !== REMINDER_OPEN) return this.fail(cleared, `vendor tool-call markup (${found})`);
      this.suppressedBlock = true;
      this.mode = "suppress";
      this.suppressDepth = 1;
      this.suppressedTail = "";
      this.suppressedChars = 0;
      buffer = buffer.slice(earliest + REMINDER_OPEN.length);
    }
  }

  /** Release the held tail. Call before forwarding a terminal event, never mid-stream. */
  flush(): ScaffoldFilterResult {
    if (this.failed) return { text: "", fail: null };
    if (this.mode === "suppress") return this.fail("", `an unterminated ${REMINDER_OPEN}> block`);
    const text = this.pending;
    this.pending = "";
    return { text, fail: null };
  }

  private fail(cleared: string, reason: string): ScaffoldFilterResult {
    this.failed = true;
    this.pending = "";
    this.suppressedTail = "";
    return { text: cleared, fail: reason };
  }
}

/** Message for a refused turn. */
export function qoderScaffoldErrorMessage(reason: string): string {
  return `Qoder CLI emitted ${reason} in the assistant text channel. This route runs the CLI with`
    + " its own tools and MCP servers disabled and Codex owns tool control, so the turn was refused"
    + " rather than forwarding vendor agent scaffolding to the client.";
}
