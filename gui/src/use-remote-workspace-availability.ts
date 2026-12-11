import { useEffect, useMemo, useState } from "react";
import type { Page } from "./app-routing";

/** A relay URL may stay the same when discovery selects another server. */
export function useRemoteWorkspaceAvailability(apiBase: string, targetKey: string, sessionReady: boolean, page: Page) {
  const target = useMemo(() => sessionReady ? { apiBase, targetKey } : null, [apiBase, targetKey, sessionReady]);
  const [availableOn, setAvailableOn] = useState<typeof target>(null);

  useEffect(() => {
    if (!target) return;
    const controller = new AbortController();
    void fetch(`${target.apiBase}/api/remote-workspace`, { signal: controller.signal, cache: "no-store" })
      .then(response => response.ok ? response.json() as Promise<{ available?: unknown }> : null)
      .then(value => { if (!controller.signal.aborted) setAvailableOn(value?.available === true ? target : null); })
      .catch(() => { if (!controller.signal.aborted) setAvailableOn(null); });
    return () => controller.abort();
  }, [page, target]);

  return target !== null && availableOn === target;
}
