/** Idle interval for client-facing SSE comments. */
export const SSE_IDLE_KEEPALIVE_MS = 15_000;

let defaultIdleMs = SSE_IDLE_KEEPALIVE_MS;

/** Shortens the default interval only for tests that drive a real server; null restores it. */
export function setSseIdleKeepaliveMsForTests(value: number | null): void {
  defaultIdleMs = value ?? SSE_IDLE_KEEPALIVE_MS;
}

export type SseKeepaliveClock = {
  now(): number;
  setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
};

const defaultClock: SseKeepaliveClock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: timer => clearTimeout(timer),
};
const comment = new TextEncoder().encode(": opencodex keepalive\n\n");
const LF = 10;
const CR = 13;
const DONE_LINE = Buffer.from("\ndata: [DONE]");
const LF_BOUNDARY = Buffer.from("\n\n");
const CRLF_BOUNDARY = Buffer.from("\r\n\r\n");
/** The longest terminal line that can still be waiting for its final line feed. */
const TAIL_BYTES = DONE_LINE.length + 1;

/** Add comments only between complete events, on demand, without reading ahead. */
export function withSseIdleKeepalive(
  source: ReadableStream<Uint8Array>,
  options: { idleMs?: number; clock?: SseKeepaliveClock } = {},
): ReadableStream<Uint8Array> {
  const clock = options.clock ?? defaultClock;
  const idleMs = options.idleMs ?? defaultIdleMs;
  if (!Number.isFinite(idleMs) || idleMs <= 0) throw new RangeError("idleMs must be positive");
  const reader = source.getReader();
  let pending: ReturnType<typeof reader.read> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;
  let lastEmit = clock.now();
  // The end of the forwarded bytes, starting as if a blank line preceded the stream. Long enough to
  // hold a split "[DONE]" line and the terminator that decides whether a comment may follow.
  let tail: Buffer = Buffer.from("\n\n");
  let terminal = false;
  const clearTimer = () => {
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
  };
  const observe = (chunk: Uint8Array) => {
    const bytes = Buffer.concat([tail, chunk]);
    for (let at = bytes.indexOf(DONE_LINE); !terminal && at !== -1; at = bytes.indexOf(DONE_LINE, at + 1)) {
      const end = at + DONE_LINE.length;
      terminal = bytes[end] === LF || (bytes[end] === CR && bytes[end + 1] === LF);
    }
    tail = Buffer.from(bytes.subarray(-TAIL_BYTES));
  };
  const atEventBoundary = () => tail.subarray(-2).equals(LF_BOUNDARY) || tail.subarray(-4).equals(CRLF_BOUNDARY);
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const read = pending ??= reader.read();
        while (!cancelled) {
          if (terminal) {
            const result = await read;
            pending = undefined;
            if (cancelled) return;
            if (result.done) controller.close();
            else { observe(result.value); controller.enqueue(result.value); lastEmit = clock.now(); }
            return;
          }
          const delay = Math.max(0, idleMs - (clock.now() - lastEmit));
          const timeout = new Promise<"timer">(resolve => { timer = clock.setTimeout(() => resolve("timer"), delay); });
          const result = await Promise.race([read, timeout]);
          clearTimer();
          if (cancelled) return;
          if (result === "timer") {
            if (atEventBoundary()) {
              controller.enqueue(comment);
              lastEmit = clock.now();
              return;
            }
            // A partial event cannot accept comments; wait another interval.
            lastEmit = clock.now();
            continue;
          }
          pending = undefined;
          if (result.done) controller.close();
          else { observe(result.value); controller.enqueue(result.value); lastEmit = clock.now(); }
          return;
        }
      } catch (error) {
        clearTimer();
        if (!cancelled) controller.error(error);
      }
    },
    async cancel(reason) {
      cancelled = true;
      clearTimer();
      await reader.cancel(reason);
    },
  }, { highWaterMark: 0 });
}
