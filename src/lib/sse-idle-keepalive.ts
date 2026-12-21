/** Idle interval for client-facing SSE comments. */
export const SSE_IDLE_KEEPALIVE_MS = 15_000;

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

/** Add comments only between complete events, on demand, without reading ahead. */
export function withSseIdleKeepalive(
  source: ReadableStream<Uint8Array>,
  options: { idleMs?: number; clock?: SseKeepaliveClock } = {},
): ReadableStream<Uint8Array> {
  const clock = options.clock ?? defaultClock;
  const idleMs = options.idleMs ?? SSE_IDLE_KEEPALIVE_MS;
  if (!Number.isFinite(idleMs) || idleMs <= 0) throw new RangeError("idleMs must be positive");
  const reader = source.getReader();
  let pending: ReturnType<typeof reader.read> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;
  let lastEmit = clock.now();
  let tail = "\n\n";
  let line = "";
  let terminal = false;
  const clearTimer = () => {
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
  };
  const observe = (chunk: Uint8Array) => {
    for (const byte of chunk) {
      const char = String.fromCharCode(byte);
      tail = (tail + char).slice(-4);
      if (char === "\n") {
        if (line.replace(/\r$/, "") === "data: [DONE]") terminal = true;
        line = "";
      } else if (line.length < 32) {
        line += char;
      } else {
        // Keep an overlong line from matching the terminal prefix.
        line = "!".repeat(32);
      }
    }
  };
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
            if (tail.endsWith("\n\n") || tail.endsWith("\r\n\r\n")) {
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
