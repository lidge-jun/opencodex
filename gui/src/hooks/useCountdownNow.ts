import { useEffect, useRef, useState } from "react";

export function countdownTickDelay(remaining: number): number | null {
  if (!Number.isFinite(remaining) || remaining <= 0) return null;
  if (remaining <= 61_000) return 1_000;
  return Math.max(1_000, Math.min(30_000, remaining - 60_000));
}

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
