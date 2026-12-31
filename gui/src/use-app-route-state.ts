import { useCallback, useEffect, useState } from "react";
import {
  readPageFromHash,
  resolveAppHashChange,
  type Page,
} from "./app-routing";
import { navigateHash, normalizeHashPath, replaceHash } from "./hash-routing";

/** localStorage keys written by the removed dashboard edition preference. */
const STALE_VIEW_KEYS = [
  "ocx-global-view",
  "ocx-view",
  "ocx-providers-view",
  "ocx-subagents-view",
  "ocx-storage-view",
  "ocx-codexauth-view",
  "ocx-apikeys-view",
  "ocx-claudecode-view",
  "ocx-usage-view",
  "ocx-logs-view",
  "ocx-models-view",
  "ocx-dashboard-view",
];

/**
 * One-shot cleanup of the layout-preference keys. There is a single layout now, so these
 * would otherwise sit in every user's storage forever.
 * TODO: delete this function (and its call) one release after 2.7.x.
 */
function clearStaleViewKeys(): void {
  try {
    for (const key of STALE_VIEW_KEYS) localStorage.removeItem(key);
  } catch {
    /* private mode / quota — nothing to clean up */
  }
}

export function useAppRouteState() {
  const [page, setPageState] = useState<Page>(readPageFromHash);

  useEffect(() => { clearStaleViewKeys(); }, []);

  const applyHashAction = useCallback((rawHash: string) => {
    const action = resolveAppHashChange(rawHash);
    if (action.replaceTo) replaceHash(action.replaceTo);
    setPageState(action.page);
  }, []);

  const navigateToPage = (id: Page, subPath?: string) => {
    const target = subPath ? `${id}/${subPath}` : id;
    navigateHash(target);
    setPageState(id);
  };

  useEffect(() => {
    const onRouteHash = () => {
      applyHashAction(normalizeHashPath(window.location.hash));
    };
    // hashchange covers location.hash assignment; popstate covers Back/Forward.
    window.addEventListener("hashchange", onRouteHash);
    window.addEventListener("popstate", onRouteHash);
    return () => {
      window.removeEventListener("hashchange", onRouteHash);
      window.removeEventListener("popstate", onRouteHash);
    };
  }, [applyHashAction]);

  useEffect(() => {
    const rawHash = normalizeHashPath(window.location.hash);
    const action = resolveAppHashChange(rawHash);
    if (action.replaceTo) replaceHash(action.replaceTo);
    // eslint-disable-next-line react-hooks/set-state-in-effect, react/react-compiler -- reconciles a hash changed before the listener existed; the equality check bounds it to one render
    if (action.page !== page) setPageState(action.page);
  }, [page]);

  return {
    page,
    setPageState,
    navigateToPage,
  };
}
