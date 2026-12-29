/**
 * Let shutdown wait for exchanges that are under way. Stopping between a token request and its answer
 * would cost the user a login. The hook registry bounds the wait.
 */
import { trackBackgroundWork } from "../../lib/background-work";
import { didRunOptionalShutdownHooks, registerAsyncOptionalShutdownHook } from "../../lib/optional-shutdown-hooks";

const running = new Set<Promise<unknown>>();
const paused = new Set<() => void>();

/** Shutdown no longer waits for new exchanges, so none may start. */
export function credentialShutdownStarted(): boolean {
  return didRunOptionalShutdownHooks();
}

async function settleExchanges(): Promise<void> {
  for (const resume of [...paused]) resume();
  while (running.size > 0) await Promise.allSettled([...running]);
}

/** Tracked from the start: the answer can arrive after shutdown has collected its hooks. */
export function settleBeforeShutdown(exchange: Promise<unknown>): void {
  registerAsyncOptionalShutdownHook("credential-exchanges", settleExchanges);
  running.add(exchange);
  const forget = (): void => { running.delete(exchange); };
  exchange.then(forget, forget);
  // It keeps the lease, the lock files and the claim on the native login open. Whoever removes the home has to wait.
  void trackBackgroundWork("credential-exchange", exchange);
}

/** A retry pause that shutdown ends early. A background pause does not keep a finished process alive. */
export function pauseUntilRetry(ms: number, background = false): Promise<void> {
  return new Promise(resolve => {
    const resume = (): void => { clearTimeout(timer); paused.delete(resume); resolve(); };
    const timer = setTimeout(resume, ms);
    if (background) timer.unref?.();
    paused.add(resume);
  });
}
