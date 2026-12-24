/** Time as the Colab feature sees it, so that a test can let hours pass at once. */
export interface ColabClock {
  now(): number;
  /**
   * Resolves after `ms`, or as soon as `signal` aborts. It never rejects: the caller looks at the
   * signal. A `background` wait does not keep the process running.
   */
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
