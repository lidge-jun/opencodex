import type { Window } from "happy-dom";

/** Make the DOM window use the same clock as bun:test's fake global timers. */
export function useWindowFakeTimers(window: Window): void {
  Object.defineProperties(window, {
    setTimeout: { configurable: true, value: (...args: Parameters<typeof globalThis.setTimeout>) => globalThis.setTimeout(...args) },
    clearTimeout: { configurable: true, value: (timer: ReturnType<typeof globalThis.setTimeout>) => globalThis.clearTimeout(timer) },
    setInterval: { configurable: true, value: (...args: Parameters<typeof globalThis.setInterval>) => globalThis.setInterval(...args) },
    clearInterval: { configurable: true, value: (timer: ReturnType<typeof globalThis.setInterval>) => globalThis.clearInterval(timer) },
  });
}
