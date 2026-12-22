/**
 * Reads single ledger lines by the byte spans a derived index recorded.
 *
 * A span is only an address. The file must still be the one the spans came from, and the bytes on
 * both sides of each span must still be line ends, otherwise the read fails as a whole. The caller
 * compares the hash and request id it recorded on top, so an index can be stale but never answers
 * with another row or with a row that changed after it was indexed.
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { exactFileIdentity, type UsageLogRevision } from "./log";

export interface UsageLedgerSpan {
  /** Absolute offset of the line's first byte. */
  offset: number;
  /** Line length without its LF. */
  length: number;
}

export type UsageLedgerSource = Pick<UsageLogRevision, "path" | "dev" | "ino" | "birthtimeMs">;

/** The ledger no longer holds the recorded lines at the recorded places. */
export class UsageLedgerSpanError extends Error {
  readonly code = "usage_ledger_span_mismatch";
  constructor(message: string) {
    super(message);
    this.name = "UsageLedgerSpanError";
  }
}

const LF = 0x0a;

/** Recorded with each span, to notice a line that was rewritten in place. */
export function usageLedgerLineHash(line: Uint8Array): number {
  return Bun.hash.xxHash32(line);
}

/** Spans closer than this are read together. */
const COALESCE_GAP_BYTES = 64 * 1024;
const MAX_WINDOW_BYTES = 1024 * 1024;
const MAX_SLICE_MS = 8;

/**
 * Calls `onLine` once per span, in file order, with the span's position in `spans`. The buffer is
 * only valid during the call. Yields to the event loop, so a large selection does not block it.
 */
export async function readUsageLedgerLines(
  source: UsageLedgerSource,
  spans: readonly UsageLedgerSpan[],
  onLine: (line: Buffer, index: number) => void,
): Promise<void> {
  if (spans.length === 0) return;
  let fd: number;
  try {
    fd = openSync(source.path, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new UsageLedgerSpanError("usage log is missing");
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    const opened = exactFileIdentity(fd);
    if (opened.dev !== source.dev || opened.ino !== source.ino || Number(stat.birthtimeMs) !== source.birthtimeMs) {
      throw new UsageLedgerSpanError("usage log was replaced");
    }
    const order = spans.map((_, index) => index).sort((a, b) => spans[a]!.offset - spans[b]!.offset);
    let window = Buffer.alloc(0);
    let windowStart = 0;
    let lastYieldAt = performance.now();
    for (let at = 0; at < order.length; at += 1) {
      const span = spans[order[at]!]!;
      const start = span.offset;
      const end = start + span.length;
      if (!Number.isSafeInteger(start) || start < 0 || span.length <= 0 || end + 1 > stat.size) {
        throw new UsageLedgerSpanError("usage log is shorter than a recorded row");
      }
      // One byte before the line and its LF prove the span still frames a whole line.
      const from = Math.max(0, start - 1);
      if (from < windowStart || end + 1 > windowStart + window.length) {
        let to = end + 1;
        for (let next = at + 1; next < order.length; next += 1) {
          const ahead = spans[order[next]!]!;
          const aheadEnd = ahead.offset + ahead.length + 1;
          if (ahead.offset - to > COALESCE_GAP_BYTES || aheadEnd - from > MAX_WINDOW_BYTES) break;
          to = Math.max(to, aheadEnd);
        }
        window = Buffer.allocUnsafe(Math.min(to, stat.size) - from);
        windowStart = from;
        for (let filled = 0; filled < window.length;) {
          const read = readSync(fd, window, filled, window.length - filled, from + filled);
          if (read <= 0) throw new UsageLedgerSpanError("usage log shrank while it was read");
          filled += read;
        }
      }
      const lineStart = start - windowStart;
      if ((start > 0 && window[lineStart - 1] !== LF) || window[lineStart + span.length] !== LF) {
        throw new UsageLedgerSpanError("a recorded row no longer starts or ends at a line end");
      }
      onLine(window.subarray(lineStart, lineStart + span.length), order[at]!);
      if (performance.now() - lastYieldAt >= MAX_SLICE_MS) {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        lastYieldAt = performance.now();
      }
    }
  } finally {
    closeSync(fd);
  }
}
