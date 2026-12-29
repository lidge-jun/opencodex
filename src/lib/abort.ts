export interface LinkedAbortSignal {
  signal: AbortSignal;
  cleanup: () => void;
}

export interface ClearableDeadline {
  /** Parent-linked signal passed to fetch; remains parent-linked after clear(). */
  signal: AbortSignal;
  /** Stable reason object used when this deadline wins the abort race. */
  timeoutReason: DOMException;
  /** True only when this deadline, rather than the parent, fired first. */
  didExpire: () => boolean;
  /** Clear only the timer. Never aborts the deadline controller or detaches the parent. */
  clear: () => void;
}

const responseHeaderPauses = new WeakMap<AbortSignal, () => () => void>();

/** Let a bounded post-header body probe suspend its caller's still-live header clock. */
export function registerResponseHeaderPause(signal: AbortSignal, pause: () => () => void): () => void {
  responseHeaderPauses.set(signal, pause);
  return () => { if (responseHeaderPauses.get(signal) === pause) responseHeaderPauses.delete(signal); };
}

export async function withPausedResponseHeaderDeadline<T>(signal: AbortSignal | undefined, inspect: () => Promise<T>): Promise<T> {
  const resume = signal ? responseHeaderPauses.get(signal)?.() : undefined;
  try { return await inspect(); }
  finally { resume?.(); }
}

export interface IdleDeadline {
  /** (Re-)arm the timer for one idle window. Call when a wait for progress BEGINS. No-op after fire/cancel. */
  reset: () => void;
  /** Disarm the timer WITHOUT retiring the deadline (call when the awaited progress arrives). No-op after fire/cancel. */
  pause: () => void;
  /** Retire permanently (success/teardown paths). Idempotent. */
  cancel: () => void;
}

export function idleDeadline(idleMs: number, onIdle: () => void): IdleDeadline {
  if (idleMs <= 0) return { reset: () => {}, pause: () => {}, cancel: () => {} };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let done = false;
  const disarm = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  return {
    reset: () => {
      if (done) return;
      disarm();
      timer = setTimeout(() => {
        if (done) return;
        done = true;
        timer = undefined;
        onIdle();
      }, idleMs);
    },
    pause: () => {
      if (done) return;
      disarm();
    },
    cancel: () => {
      if (done) return;
      done = true;
      disarm();
    },
  };
}

/** Response-header deadline whose timer can be cleared without severing body-lifetime cancellation. */
export function clearableDeadline(timeoutMs: number, parent?: AbortSignal): ClearableDeadline {
  const deadline = new AbortController();
  const timeoutReason = new DOMException("Timeout elapsed", "TimeoutError");
  // A non-positive budget disables the deadline: the caller asked for no header clock (e.g. a
  // local upstream whose prefill can stay silent for minutes). Only `parent` can then abort.
  let remainingMs = timeoutMs;
  let armedAt = performance.now();
  let cleared = false;
  let paused = 0;
  const arm = () => remainingMs > 0
    ? setTimeout(() => {
        timer = undefined;
        if (!deadline.signal.aborted) deadline.abort(timeoutReason);
      }, remainingMs)
    : undefined;
  let timer: ReturnType<typeof setTimeout> | undefined = arm();
  const signal = parent ? AbortSignal.any([parent, deadline.signal]) : deadline.signal;
  const unregister = registerResponseHeaderPause(signal, () => {
    if (timeoutMs <= 0 || cleared || signal.aborted) return () => {};
    if (paused++ === 0) {
      remainingMs = Math.max(0, remainingMs - (performance.now() - armedAt));
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      if (remainingMs === 0) deadline.abort(timeoutReason);
    }
    let resumed = false;
    return () => {
      if (resumed) return;
      resumed = true;
      if (--paused > 0 || cleared || signal.aborted) return;
      armedAt = performance.now();
      timer = arm();
    };
  });

  return {
    signal,
    timeoutReason,
    didExpire: () => signal.aborted && signal.reason === timeoutReason,
    clear: () => {
      cleared = true;
      unregister();
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
  };
}

export function signalWithTimeout(timeoutMs: number, parent?: AbortSignal): LinkedAbortSignal {
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    if (!controller.signal.aborted) controller.abort(new DOMException("Timeout elapsed", "TimeoutError"));
  }, timeoutMs);

  const abortFromParent = () => {
    if (!controller.signal.aborted) controller.abort(parent?.reason);
  };

  if (parent?.aborted) {
    abortFromParent();
  } else {
    parent?.addEventListener("abort", abortFromParent, { once: true });
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timeout);
      parent?.removeEventListener("abort", abortFromParent);
    },
  };
}

export function cancelBodyOnAbort(body: ReadableStream<Uint8Array> | null, signal?: AbortSignal): () => void {
  if (!body || !signal) return () => {};
  const onAbort = () => { void body.cancel().catch(() => {}); };
  if (signal.aborted) {
    onAbort();
    return () => {};
  }
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

/** Compose multiple AbortSignals into a single signal that aborts when ANY input aborts. */
export function anySignal(signals: AbortSignal[]): { signal: AbortSignal; cleanup: () => void } {
  const builtin = (AbortSignal as unknown as { any?: (s: AbortSignal[]) => AbortSignal }).any;
  if (typeof builtin === "function") return { signal: builtin(signals), cleanup: () => {} };
  const controller = new AbortController();
  const listeners: Array<[AbortSignal, () => void]> = [];
  const cleanup = (): void => {
    for (const [source, handler] of listeners.splice(0)) source.removeEventListener("abort", handler);
  };
  const onAbort = (reason: unknown): void => {
    if (!controller.signal.aborted) controller.abort(reason);
    cleanup();
  };
  for (const s of signals) {
    if (s.aborted) {
      onAbort(s.reason);
      break;
    }
    const handler = () => onAbort(s.reason);
    listeners.push([s, handler]);
    s.addEventListener("abort", handler);
  }
  return { signal: controller.signal, cleanup };
}
