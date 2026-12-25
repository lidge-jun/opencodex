import { useEffect, useState } from "react";

/**
 * The current time for a countdown to `targetMs`, re-read often enough for its text: every
 * second in the final minute, where the text counts seconds, and every 30 s before that, where
 * it counts minutes at most. Without a future target it does not tick at all.
 */
export function useCountdownNow(targetMs: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  const remaining = targetMs === null || !Number.isFinite(targetMs) ? null : targetMs - now;
  const period = remaining === null || remaining <= 0 ? null : remaining <= 61_000 ? 1_000 : 30_000;
  useEffect(() => {
    if (period === null) return;
    const id = window.setTimeout(() => setNow(Date.now()), period);
    return () => window.clearTimeout(id);
  }, [now, period]);
  return now;
}
