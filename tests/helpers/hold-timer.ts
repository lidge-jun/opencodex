import { onTestFinished, spyOn } from "bun:test";

/**
 * Takes hold of the timer that is armed with exactly `delayMs`, so a test can expire it at a
 * chosen moment instead of racing a short real deadline against work in its own process. Pick a
 * delay no other timer uses. The real timers return when the test ends, even after a timeout.
 * `expire()` does nothing once the code under test cleared the timer.
 */
export function holdTimer(delayMs: number) {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const live = new Map<unknown, () => void>();
  let armed = 0;
  const setSpy = spyOn(globalThis, "setTimeout").mockImplementation(((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const timer = realSetTimeout(callback, ms, ...args);
    if (ms === delayMs) { armed += 1; live.set(timer, () => callback(...args)); }
    return timer;
  }) as typeof setTimeout);
  const clearSpy = spyOn(globalThis, "clearTimeout").mockImplementation(((timer?: ReturnType<typeof setTimeout>) => {
    live.delete(timer);
    realClearTimeout(timer);
  }) as typeof clearTimeout);
  onTestFinished(() => { setSpy.mockRestore(); clearSpy.mockRestore(); });
  return {
    armedCount: () => armed,
    expire(): void {
      for (const [timer, fire] of [...live]) {
        live.delete(timer);
        realClearTimeout(timer as ReturnType<typeof setTimeout>);
        fire();
      }
    },
  };
}
