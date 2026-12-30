import { hostDocumentHidden, onHostVisibilityChange } from "./host-visibility";

type VisibilityPollOptions = {
  pauseWhenHidden?: boolean;
  /** Fire the callback once on start. Default false. */
  immediate?: boolean;
};

function hiddenNow(): boolean {
  return hostDocumentHidden();
}

function scheduleInterval(fn: () => void, ms: number): ReturnType<typeof setInterval> {
  if (typeof window !== "undefined" && typeof window.setInterval === "function") {
    return window.setInterval(fn, ms) as unknown as ReturnType<typeof setInterval>;
  }
  return setInterval(fn, ms);
}

function cancelInterval(handle: ReturnType<typeof setInterval>): void {
  if (typeof window !== "undefined" && typeof window.clearInterval === "function") {
    window.clearInterval(handle as unknown as number);
    return;
  }
  clearInterval(handle);
}

export function startVisibilityPoll(
  callback: () => void,
  intervalMs: number,
  options?: VisibilityPollOptions,
): () => void {
  const pauseWhenHidden = options?.pauseWhenHidden !== false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;

  // A synchronously throwing callback must not kill the poll: without the guard a
  // make-up tick that throws would skip arm() and never tick again.
  const tick = () => {
    try {
      callback();
    } catch (error) {
      console.error("[visibility-poll]", error);
    }
  };

  const arm = () => {
    if (timer !== null || stopped) return;
    timer = scheduleInterval(tick, intervalMs);
  };
  const disarm = () => {
    if (timer === null) return;
    cancelInterval(timer);
    timer = null;
  };

  const onVisibility = () => {
    if (!pauseWhenHidden) return;
    if (hiddenNow()) {
      disarm();
      return;
    }
    // Make-up tick: the user comes back to fresh data immediately, then cadence.
    tick();
    arm();
  };

  if (pauseWhenHidden && hiddenNow()) {
    // Mounted while already hidden: no timer, but the listener must still be there
    // or nothing would ever resume this poll.
  } else {
    arm();
  }
  const unsubscribeVisibility = pauseWhenHidden ? onHostVisibilityChange(onVisibility) : null;
  if (options?.immediate) tick();

  return () => {
    stopped = true;
    disarm();
    unsubscribeVisibility?.();
  };
}
