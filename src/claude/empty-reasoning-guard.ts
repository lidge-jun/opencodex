/**
 * Stops a translated Messages turn that streams only empty signed thinking blocks (#9962).
 *
 * A provider's opaque reasoning item becomes one empty `thinking` block whose signature carries the
 * item back on the next request. That block is valid and must be delivered. The reported turns held
 * 708 to 4,388 of them with no text or tool call until the user cancelled, and the client kept them
 * all in its history. No other recorded response had 100 or more, so a run this long is a stuck turn.
 */
export const MAX_CONSECUTIVE_EMPTY_REASONING_BLOCKS = 256;

export const EMPTY_REASONING_LOOP_CODE = "empty_reasoning_loop_detected";

export class EmptyReasoningLoopError extends Error {
  readonly code = EMPTY_REASONING_LOOP_CODE;

  constructor() {
    super("consecutive empty reasoning blocks exceeded the limit");
    this.name = "EmptyReasoningLoopError";
  }
}

export interface EmptyReasoningGuard {
  /** The turn produced something other than opaque reasoning; the next run starts from zero. */
  progress(): void;
  /** Same, for streamed text: whitespace alone is not progress. */
  text(value: string): void;
  /** Call before emitting a block without visible text. Throws once the run is already at the limit. */
  emptyBlock(): void;
}

export function createEmptyReasoningGuard(limit = MAX_CONSECUTIVE_EMPTY_REASONING_BLOCKS): EmptyReasoningGuard {
  let run = 0;
  return {
    progress() { run = 0; },
    text(value) { if (run > 0 && /\S/.test(value)) run = 0; },
    emptyBlock() {
      if (run >= limit) throw new EmptyReasoningLoopError();
      run++;
    },
  };
}
