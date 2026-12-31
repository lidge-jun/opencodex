import { useSyncExternalStore } from "react";
import { IconAlert, IconRefresh } from "../icons";
import { useT, type TKey } from "../i18n/translation-context";
import { isDashboardPartMissing, subscribeDashboardParts } from "../lib/chunk-recovery";
import {
  isReadOnlyState, refreshDashboard, refreshDidNotHelp, type RuntimeCompatibilitySnapshot, type ServerStatus,
} from "../runtime-compatibility";

interface BannerCopy { title: TKey; body: TKey; refresh: boolean }

const PART_COPY: BannerCopy = { title: "runtimeCompat.partTitle", body: "runtimeCompat.partBody", refresh: true };

function servingCopy(status: ServerStatus): BannerCopy | null {
  if (refreshDidNotHelp(status)) return { title: "runtimeCompat.stuckTitle", body: "runtimeCompat.stuckBody", refresh: true };
  switch (status.state) {
    case "newer-server": return { title: "runtimeCompat.refreshTitle", body: "runtimeCompat.newerBody", refresh: true };
    case "rebuilt-server": return { title: "runtimeCompat.refreshTitle", body: "runtimeCompat.rebuiltBody", refresh: true };
    case "unsupported": return { title: "runtimeCompat.refreshTitle", body: "runtimeCompat.unsupportedBody", refresh: true };
    case "older-server": return { title: "runtimeCompat.olderTitle", body: "runtimeCompat.olderBody", refresh: true };
    default: return null;
  }
}

function bannerCopy({ serving, hub, blocked }: RuntimeCompatibilitySnapshot): BannerCopy | null {
  const own = servingCopy(serving);
  if (own) return own;
  if (hub && isReadOnlyState(hub.state)) return { title: "runtimeCompat.hubTitle", body: "runtimeCompat.hubBody", refresh: false };
  if (hub && blocked === "hub") return { title: "runtimeCompat.hubTitle", body: "runtimeCompat.hubOlderBody", refresh: false };
  if (blocked === "older-server") return { title: "runtimeCompat.olderTitle", body: "runtimeCompat.legacyBody", refresh: false };
  return null;
}

/** Tells the user that this page and the running opencodex are different builds, and offers the refresh. */
export function RuntimeCompatibilityBanner({ compatibility }: { compatibility: RuntimeCompatibilitySnapshot }) {
  const t = useT();
  const partMissing = useSyncExternalStore(subscribeDashboardParts, isDashboardPartMissing);
  const mismatch = bannerCopy(compatibility);
  const copy = mismatch ?? (partMissing ? PART_COPY : null);
  if (!copy) return null;
  // A version warning does not explain why the page is in English or does not move.
  const alsoMissing = mismatch !== null && partMissing;
  const refresh = copy.refresh || alsoMissing;
  const about = copy.title === "runtimeCompat.hubTitle" ? compatibility.hub! : compatibility.serving;
  const versions = { dashboard: compatibility.dashboard.version ?? "?", server: about.server.version ?? "?" };
  return (
    <section className={compatibility.blocked ? "runtime-banner runtime-banner--blocked" : "runtime-banner"} aria-label={t(copy.title)} data-draft-neutral>
      <IconAlert aria-hidden="true" />
      <div className="runtime-banner-text">
        <div role="status">
          <strong>{t(copy.title)}</strong>
          <p>{t(copy.body, versions)}</p>
          {alsoMissing && <p>{t(PART_COPY.body)}</p>}
          {/* Always shown: a line that appears on mouse-down would move the page under the click. */}
          {refresh && <p>{t("runtimeCompat.unsaved")}</p>}
        </div>
        <div role="alert">
          {compatibility.blocked && <p className="runtime-banner-blocked">{t("runtimeCompat.blocked")}</p>}
        </div>
      </div>
      {refresh && (
        <button type="button" className="btn btn-sm runtime-banner-refresh" onClick={() => refreshDashboard(compatibility.serving)}>
          <IconRefresh aria-hidden="true" /> {t("runtimeCompat.refresh")}
        </button>
      )}
    </section>
  );
}
