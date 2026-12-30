export interface ColabClock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal, background?: boolean): Promise<void>;
}

export const systemClock: ColabClock = {
  now: () => Date.now(),
  sleep: (ms, signal, background = false) => new Promise(resolve => {
    if (signal?.aborted) return resolve();
    const end = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", end);
      resolve();
    };
    const timer = setTimeout(end, ms);
    if (background) timer.unref();
    signal?.addEventListener("abort", end, { once: true });
  }),
};

export function idleDeadline(ms: number) {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), ms);
  return {
    signal: stop.signal,
    progress() { stop.signal.throwIfAborted(); timer.refresh(); },
    close() { clearTimeout(timer); },
  };
}
