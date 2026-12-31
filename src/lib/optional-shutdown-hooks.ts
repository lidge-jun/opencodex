import { OPTIONAL_SHUTDOWN_GRACE_MS } from "./shutdown-budget";

type ShutdownHook = () => void;
type AsyncShutdownHook = { run: (deadlineMs: number) => Promise<void>; onIncomplete?: ShutdownHook };

const hooks = new Map<string, ShutdownHook>();
const asyncHooks = new Map<string, AsyncShutdownHook>();
let hooksRan = false;

export function registerOptionalShutdownHook(key: string, hook: ShutdownHook): () => void {
  hooks.set(key, hook);
  return () => {
    // Only detach our own registration: a later activation may have replaced it.
    if (hooks.get(key) === hook) hooks.delete(key);
  };
}

/** The async hook shares the absolute stop deadline. Its fallback must finish synchronously. */
export function registerAsyncOptionalShutdownHook(
  key: string,
  run: AsyncShutdownHook["run"],
  onIncomplete?: ShutdownHook,
): void {
  asyncHooks.set(key, { run, onIncomplete });
}

export function didRunOptionalShutdownHooks(): boolean {
  return hooksRan;
}

export async function runOptionalShutdownHooks(
  { deadlineMs = Date.now() + OPTIONAL_SHUTDOWN_GRACE_MS }: { deadlineMs?: number } = {},
): Promise<boolean> {
  hooksRan = true;
  for (const [key, hook] of [...hooks]) {
    try {
      hook();
    } catch (err) {
      console.warn(
        `[shutdown] optional subsystem "${key}" teardown failed:`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  if (asyncHooks.size === 0) return true;
  const incomplete = new Map(asyncHooks);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<null>(resolve => {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) resolve(null);
      else timer = setTimeout(() => resolve(null), remainingMs);
    });
    const cleanup = Promise.all([...incomplete].map(async ([key, hook]) => {
      try {
        await hook.run(deadlineMs);
        incomplete.delete(key);
        return true;
      } catch {
        console.warn(`[shutdown] optional subsystem "${key}" teardown failed`);
        return false;
      }
    }));
    const results = await Promise.race([deadline, cleanup]);
    if (results === null || Date.now() >= deadlineMs) {
      console.warn("[shutdown] optional subsystem teardown timed out");
      return false;
    }
    return results.every(Boolean);
  } finally {
    clearTimeout(timer);
    for (const [key, hook] of incomplete) {
      try {
        hook.onIncomplete?.();
      } catch {
        console.warn(`[shutdown] optional subsystem "${key}" emergency teardown failed`);
      }
    }
  }
}

/** Test-only reset so an isolated lifecycle test does not inherit registrations. */
export function resetOptionalShutdownHooksForTests(): void {
  hooks.clear();
  asyncHooks.clear();
  drainStartHooks.clear();
  drainStartHooksRan = false;
  hooksRan = false;
}

const drainStartHooks = new Map<string, ShutdownHook>();
let drainStartHooksRan = false;

/**
 * Register work that must run the moment a drain begins, before in-flight turns are awaited.
 * The service health sentinel (#6671) uses it: a deliberate stop whose drain stalls must stay a
 * stop, so the sentinel is withdrawn before the drain can look unresponsive. Same contract as
 * {@link registerOptionalShutdownHook}: keyed, synchronous, best-effort, detachable.
 */
export function registerDrainStartHook(key: string, hook: ShutdownHook): () => void {
  drainStartHooks.set(key, hook);
  return () => {
    if (drainStartHooks.get(key) === hook) drainStartHooks.delete(key);
  };
}

/** Run every drain-start hook. Never throws. */
export function runDrainStartHooks(): void {
  drainStartHooksRan = true;
  for (const [key, hook] of [...drainStartHooks]) {
    try {
      hook();
    } catch (err) {
      console.warn(`[shutdown] drain-start hook "${key}" failed:`, err instanceof Error ? err.message : err);
    }
  }
}

/** Whether a drain has begun in this process; work that must not start mid-drain checks this. */
export function didRunDrainStartHooks(): boolean {
  return drainStartHooksRan;
}
