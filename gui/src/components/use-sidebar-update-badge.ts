import { useKeyedClientResource } from "../client-resource";
import { isDesktopShell, updateBadgeUrl } from "../lib/desktop-shell";

interface UpdateBadge {
  updateAvailable?: boolean;
  latestVersion?: string | null;
  installer?: "bun" | "mise" | "npm" | "pnpm" | "source" | "desktop";
  /** True when no cached registry answer exists, so "no update" is unproven. */
  unknown?: boolean;
}

const BADGE_POLL_MS = 10 * 60_000;

async function readUpdateBadge(url: string, signal: AbortSignal): Promise<UpdateBadge | null> {
  const res = await fetch(url, { signal });
  if (!res.ok) return null;
  return await res.json() as UpdateBadge;
}

export interface SidebarUpdateBadge {
  updateAvailable: boolean;
  latestVersion: string | null;
}

export function useSidebarUpdateBadge(apiBase: string): SidebarUpdateBadge {
  const badgeUrl = updateBadgeUrl(apiBase);
  const badgePoll = useKeyedClientResource(
    "sidebar-update-badge:" + badgeUrl,
    [badgeUrl],
    (signal) => readUpdateBadge(badgeUrl, signal),
    { pollMs: isDesktopShell() ? 60_000 : BADGE_POLL_MS },
  );
  const badge = badgePoll.data;
  return {
    updateAvailable: badge?.updateAvailable === true,
    latestVersion: badge?.latestVersion ?? null,
  };
}
