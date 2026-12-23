import { AsyncLocalStorage } from "node:async_hooks";

/**
 * One turn, one dispatch after a replay seal.
 *
 * Every automatic resend in this proxy used to ask a marker on one Response object, or re-read the
 * final error body. Any local step that built a new Response for its own error (a buffered fold,
 * a required-tool guard, a display limit, a deadline) dropped that marker, and the plain 502 it
 * produced was replayed by a Combo hop or a key rotation: the same turn reached a second upstream
 * after the first upstream had already received it and had said not to retry.
 *
 * The fact that a turn may no longer be sent again therefore lives here, on the logical request,
 * and it is recorded where it is observed -- when an upstream answer arrives, as its bytes are
 * read, and when code in the turn settles a response as non-replayable -- never derived from
 * whatever error a later step returns. Every replay site asks {@link turnReplayRefusal}, and the
 * physical send boundary asks it again before anything leaves. A sealed turn also sends no later
 * loop iteration: a refused iteration must not send its context back to the model (#7148).
 *
 * Helper requests that are not the turn (search, image and vision sidecars, the advisor) run
 * outside the turn with {@link runOutsideTurnReplay}, so their own refusals never seal it.
 *
 * Leaf module: no imports beyond node built-ins.
 */
export type TurnReplaySealReason =
  /** The upstream answered with x-should-retry: false. */
  | "header-veto"
  /** The upstream body carried an explicit retryable:false or a replay-refusal code. */
  | "body-veto"
  /** Code in this turn settled a response as non-replayable (ambiguous send, committed output, refusal). */
  | "non-replayable";

export interface TurnReplayState {
  /** Set once by the first seal of any dispatch in this logical request. */
  seal?: TurnReplaySealReason;
  /** False while an ingress scope waits for the budget that will own it. */
  bound: boolean;
}

const scope = new AsyncLocalStorage<TurnReplayState>();

export function createTurnReplayState(): TurnReplayState {
  return { bound: true };
}

/** Run a request's work with its turn state visible to code that only holds a Response. */
export function runInTurnReplayScope<T>(state: TurnReplayState | undefined, run: () => T): T {
  return state === undefined || scope.getStore() === state ? run() : scope.run(state, run);
}

/**
 * Open a lane's turn before its send budget exists. The first ingress budget created inside
 * adopts this state ({@link adoptIngressTurnReplayState}); a budget made later for a separate
 * logical request (a nested model call) gets its own. Inside an open turn (a Combo child) the
 * work joins that turn.
 */
export function runInTurnReplayIngress<T>(run: () => T): T {
  return scope.getStore() !== undefined ? run() : scope.run({ bound: false }, run);
}

/** The state an ingress-owned budget should carry. */
export function adoptIngressTurnReplayState(): TurnReplayState {
  const current = scope.getStore();
  if (current && !current.bound) {
    current.bound = true;
    return current;
  }
  return createTurnReplayState();
}

/** Run a helper request that is not this turn's content; it neither reads nor seals the turn. */
export function runOutsideTurnReplay<T>(run: () => T): T {
  return scope.getStore() === undefined ? run() : scope.exit(run);
}

export function currentTurnReplayState(): TurnReplayState | undefined {
  return scope.getStore();
}

/** Record that this turn may not be dispatched again. Idempotent; the first reason is kept. */
export function sealTurnReplay(reason: TurnReplaySealReason, state: TurnReplayState | undefined = scope.getStore()): void {
  if (state !== undefined) state.seal ??= reason;
}

/** THE gate. Returns why the turn may not be sent again, or undefined while it may. */
export function turnReplayRefusal(state: TurnReplayState | undefined = scope.getStore()): TurnReplaySealReason | undefined {
  return state?.seal;
}

