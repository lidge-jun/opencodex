import { useEffect, useMemo, useState } from "react";
import { withFetchDeadline } from "../../bounded-fetch";
import { readJsonOrThrow } from "../../fetch-json";

/** Only the open Settings tab reads the bound target's authenticated Daybreak model roster. */
export function useDaybreakModelOptions(apiBase: string, accountMode: string, enabled: boolean) {
  const [attempt, setAttempt] = useState(0);
  const source = useMemo(() => enabled ? { apiBase, accountMode, attempt } : undefined, [apiBase, accountMode, enabled, attempt]);
  const [result, setResult] = useState<{ source: NonNullable<typeof source>; models: string[] | null }>();
  useEffect(() => {
    if (!source) return;
    const owner = new AbortController();
    void withFetchDeadline(10_000, owner.signal, async signal => {
      const response = await fetch(`${source.apiBase}/api/providers/daybreak-models`, { signal });
      const body = await readJsonOrThrow<{ models?: unknown }>(response);
      if (!Array.isArray(body?.models) || !body.models.every((id): id is string => typeof id === "string" && id.length > 0)) {
        throw new Error("Invalid Daybreak model roster");
      }
      return body.models;
    }).then(models => {
      if (!owner.signal.aborted) setResult({ source, models });
    }).catch(() => {
      if (!owner.signal.aborted) setResult({ source, models: null });
    });
    return () => { owner.abort(); };
  }, [source]);
  const current = result?.source === source ? result?.models : undefined;
  return {
    models: current ?? undefined,
    failed: current === null,
    retry: () => setAttempt(value => value + 1),
  };
}
