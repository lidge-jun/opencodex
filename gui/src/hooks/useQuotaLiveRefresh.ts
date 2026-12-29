import { useEffect, useLayoutEffect, useRef } from "react";
import { useQuotaLiveRefreshPref } from "../quota-live-refresh-pref";
import { startVisibilityPoll } from "../visibility-poll";

export function useQuotaLiveRefresh(tick: () => void): void {
  const { enabled, intervalSeconds } = useQuotaLiveRefreshPref();
  const tickRef = useRef(tick);
  useLayoutEffect(() => { tickRef.current = tick; });
  useEffect(() => {
    if (!enabled) return;
    return startVisibilityPoll(() => tickRef.current(), intervalSeconds * 1000);
  }, [enabled, intervalSeconds]);
}
