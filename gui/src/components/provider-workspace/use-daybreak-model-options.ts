import { useEffect, useMemo, useState } from "react";
import { withFetchDeadline } from "../../bounded-fetch";
import { readJsonOrThrow } from "../../fetch-json";

/** Only the open Settings tab reads the bound target's authenticated Daybreak model roster. */
export function useDaybreakModelOptions(apiBase: string, accountMode: string, enabled: boolean) {
  const source = useMemo(() => enabled ? { apiBase, accountMode } : undefined, [apiBase, accountMode, enabled]);
  const [result, setResult] = useState<{ source: NonNullable<typeof source>; models: string[] }>();
  useEffect(() => {
    if (!source) return;
    const owner = new AbortController();
    void withFetchDeadline(10_000, owner.signal, async signal => {
      const response = await fetch(`${source.apiBase}/api/providers/daybreak-models`, { signal });
      const body = await readJsonOrThrow<{ models?: unknown }>(response);
      return Array.isArray(body?.models) ? body.models.filter((id): id is string => typeof id === "string" && id.length > 0) : [];
    }).then(models => {
      if (!owner.signal.aborted) setResult({ source, models });
    }).catch(() => {
      if (!owner.signal.aborted) setResult({ source, models: [] });
    });
    return () => { owner.abort(); };
  }, [source]);
  return result && result.source === source ? result.models : undefined;
}
