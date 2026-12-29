import { AsyncLocalStorage } from "node:async_hooks";

export type TurnReplaySealReason =
  /** The upstream answered with x-should-retry: false. */
  | "header-veto"
  /** The upstream body carried an explicit retryable:false or a replay-refusal code. */
  | "body-veto"
  /** Code in this turn settled a response as non-replayable (ambiguous send, committed output, refusal). */
  | "non-replayable";

export interface TurnReplayState {
  seal?: TurnReplaySealReason;
  /** False while an ingress scope waits for the budget that will own it. */
  bound: boolean;
}

const scope = new AsyncLocalStorage<TurnReplayState>();

export function createTurnReplayState(): TurnReplayState {
  return { bound: true };
}

export function runInTurnReplayScope<T>(state: TurnReplayState | undefined, run: () => T): T {
  return state === undefined || scope.getStore() === state ? run() : scope.run(state, run);
}

export function runInTurnReplayIngress<T>(run: () => T): T {
  return scope.getStore() !== undefined ? run() : scope.run({ bound: false }, run);
}

export function adoptIngressTurnReplayState(): TurnReplayState {
  const current = scope.getStore();
  if (current && !current.bound) {
    current.bound = true;
    return current;
  }
  return createTurnReplayState();
}

export function runOutsideTurnReplay<T>(run: () => T): T {
  return scope.getStore() === undefined ? run() : scope.exit(run);
}

export function currentTurnReplayState(): TurnReplayState | undefined {
  return scope.getStore();
}

export function sealTurnReplay(reason: TurnReplaySealReason, state: TurnReplayState | undefined = scope.getStore()): void {
  if (state !== undefined) state.seal ??= reason;
}

/** THE gate. Returns why the turn may not be sent again, or undefined while it may. */
export function turnReplayRefusal(state: TurnReplayState | undefined = scope.getStore()): TurnReplaySealReason | undefined {
  return state?.seal;
}

