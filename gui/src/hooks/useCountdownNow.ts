import { useEffect, useRef, useState } from "react";

/**
 * Milliseconds until a countdown with `remaining` ms left should re-read the clock, or null when
 * it has nothing left to count. Every second in the final minute, where the text counts seconds;
 * before that every 30 s at most, but never past the start of the final minute, so the
 * second-by-second part is not skipped.
 */
export function countdownTickDelay(remaining: number): number | null {
  if (!Number.isFinite(remaining) || remaining <= 0) return null;
  if (remaining <= 61_000) return 1_000;
  return Math.max(1_000, Math.min(30_000, remaining - 60_000));
}

/**
 * The current time for a countdown to `targetMs`, re-read as often as `countdownTickDelay` asks.
 * A changed target re-reads the clock on the next task, so a new expiry is not left measured
 * against a sample taken while an earlier one had stopped ticking. Without a future target it does not tick.
 * Each read is a new sample object, so a read within the same millisecond still schedules the next tick.
 */
export function useCountdownNow(targetMs: number | null): number {
  const [sample, setSample] = useState(() => ({ now: Date.now() }));
  const sampledFor = useRef(targetMs);
  const delay = targetMs === null ? null : countdownTickDelay(targetMs - sample.now);
  useEffect(() => {
    const retargeted = sampledFor.current !== targetMs;
    sampledFor.current = targetMs;
    const wait = retargeted ? 0 : delay;
    if (wait === null) return;
    const id = window.setTimeout(() => setSample({ now: Date.now() }), wait);
    return () => window.clearTimeout(id);
  }, [sample, delay, targetMs]);
  return sample.now;
}
