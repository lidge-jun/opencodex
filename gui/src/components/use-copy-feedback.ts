import { useCallback, useEffect, useRef, useState } from "react";
import { copyTextToClipboard } from "../oauth-health-display";

const FEEDBACK_MS = 2500;

type CopyOutcome = "copied" | "unavailable";

export function useCopyFeedback<Scope = void>(): {
  outcomeFor: (scope: Scope) => CopyOutcome | null;
  copy: (text: string, scope: Scope) => void;
} {
  const [feedback, setFeedback] = useState<{ scope: Scope; outcome: CopyOutcome } | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const generationRef = useRef(0);

  const clearTimer = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => clearTimer, [clearTimer]);

  const outcomeFor = useCallback(
    (scope: Scope) => (feedback && Object.is(feedback.scope, scope) ? feedback.outcome : null),
    [feedback],
  );

  const copy = useCallback((text: string, scope: Scope) => {
    const generation = ++generationRef.current;
    void copyTextToClipboard(text).then((ok) => {
      if (generationRef.current !== generation) return;
      clearTimer();
      setFeedback({ scope, outcome: ok ? "copied" : "unavailable" });
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (generationRef.current !== generation) return;
        setFeedback(null);
      }, FEEDBACK_MS);
    });
  }, [clearTimer]);

  return { outcomeFor, copy };
}
