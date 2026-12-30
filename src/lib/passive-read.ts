import { AsyncLocalStorage } from "node:async_hooks";

const passive = new AsyncLocalStorage<{ onDiagnostic?: (message: string) => void }>();

export function runPassiveRead<T>(run: () => Promise<T>, options: { onDiagnostic?: (message: string) => void } = {}): Promise<T> {
  return passive.run(options, run);
}

/** The same boundary for synchronous cache projections. */
export function runPassiveReadSync<T>(run: () => T): T {
  return passive.run(passive.getStore() ?? {}, run);
}

export function isPassiveRead(): boolean {
  return passive.getStore() !== undefined;
}

/** Deliver an optional read-only diagnostic without affecting other passive callers. */
export function passiveReadDiagnostic(message: string): void {
  passive.getStore()?.onDiagnostic?.(message);
}
