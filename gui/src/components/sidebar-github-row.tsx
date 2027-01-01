// Sidebar footer row: the GitHub link plus circular satellite buttons.
import { useState, type ReactNode } from "react";
import { useKeyedClientResource } from "../client-resource";
import { IconDownload, IconGithub, IconStar, IconTerminal } from "../icons";
import { useT } from "../i18n/translation-context";
import { isDesktopShell } from "../lib/desktop-shell";
import type { SidebarUpdateBadge } from "./use-sidebar-update-badge";

type StarState = "starred" | "not-starred" | "unauthenticated";

interface StarStatus {
  state?: StarState;
  url?: string;
}

const STAR_POLL_MS = 5 * 60_000;
const REPO_URL = "https://github.com/lidge-jun/opencodex";

async function readJson<T>(url: string, signal: AbortSignal): Promise<T | null> {
  const res = await fetch(url, { signal });
  if (!res.ok) return null;
  return await res.json() as T;
}

export function SidebarGithubRow({
  apiBase,
  updateBadge,
  onOpenUpdate,
  onOpenTerminalCommand,
  version,
}: {
  apiBase: string;
  /** Shared sidebar update-badge state owned by the app shell. */
  updateBadge: SidebarUpdateBadge;
  /** Opens desktop updates in the app shell, or the package update surface in a browser. */
  onOpenUpdate: () => void;
  /** Opens the local terminal-command settings in the desktop app shell. */
  onOpenTerminalCommand: () => void;
  /** The running version, shown right after the GitHub link. */
  version?: ReactNode;
}) {
  const t = useT();
  const [starring, setStarring] = useState(false);
  const [starOverride, setStarOverride] = useState<{ state: StarState; basedOn: StarState | null } | null>(null);

  const starPoll = useKeyedClientResource(
    `sidebar-star:${apiBase}`,
    [apiBase],
    (signal) => readJson<StarStatus>(`${apiBase}/api/github/star`, signal),
    { pollMs: STAR_POLL_MS },
  );
  const { updateAvailable, latestVersion } = updateBadge;

  const polledState = starPoll.data?.state ?? null;
  const overrideStillApplies = starOverride !== null && starOverride.basedOn === polledState;
  const starState: StarState = overrideStillApplies
    ? starOverride.state
    : polledState ?? "not-starred";
  const repoUrl = starPoll.data?.url ?? REPO_URL;
  const starred = starState === "starred";

  const openRepo = () => window.open(repoUrl, "_blank", "noopener,noreferrer");

  const handleStar = async () => {
    if (starred || starring) return;
    if (starState === "unauthenticated") { openRepo(); return; }
    setStarring(true);
    try {
      const res = await fetch(`${apiBase}/api/github/star`, { method: "POST" });
      // A proxy running older code has no such route. Falling through to the repo page
      // keeps the button useful instead of failing silently.
      const data = res.ok ? await res.json() as StarStatus & { ok?: boolean } : null;
      if (data?.ok === true) {
        setStarOverride({ state: "starred", basedOn: polledState });
        return;
      }
      if (data?.state) setStarOverride({ state: data.state, basedOn: polledState });
      openRepo();
    } catch {
      openRepo();
    } finally {
      setStarring(false);
      starPoll.refresh();
    }
  };

  const starLabel = starred
    ? t("sidebar.starred")
    : starState === "unauthenticated"
      ? t("sidebar.starUnauthenticated")
      : t("sidebar.star");

  // With an update pending the label names the version; otherwise it describes the
  // action, so the button never reads as "update available" when nothing is waiting.
  const updateLabel = updateAvailable && latestVersion
    ? t("sidebar.updateAvailable", { version: latestVersion })
    : isDesktopShell() ? t("sidebar.desktopUpdate") : t("sidebar.checkUpdate");

  return (
    <div className="sidebar-github-row">
      <a className="sidebar-link sidebar-github-link" href={repoUrl} target="_blank" rel="noreferrer">
        <IconGithub /> {t("common.github")}
      </a>
      {version}
      <div className="sidebar-github-actions">
        <button
          type="button"
          className={`sidebar-orb${starred ? " sidebar-orb--starred" : ""}`}
          onClick={() => { void handleStar(); }}
          disabled={starring || starred}
          aria-label={starLabel}
          aria-pressed={starred}
          title={starLabel}
        >
          <IconStar aria-hidden="true" {...(starred ? { fill: "currentColor" } : {})} />
        </button>
        <button
          type="button"
          className={`sidebar-orb${updateAvailable ? " sidebar-orb--update" : ""}`}
          onClick={onOpenUpdate}
          aria-label={updateLabel}
          title={updateLabel}
        >
          <IconDownload aria-hidden="true" />
          {updateAvailable && <span className="sidebar-orb-dot" aria-hidden="true" />}
        </button>
        {isDesktopShell() && (
          <button
            type="button"
            className="sidebar-orb"
            onClick={onOpenTerminalCommand}
            aria-label={t("sidebar.terminalCommand")}
            title={t("sidebar.terminalCommand")}
          >
            <IconTerminal aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
}
