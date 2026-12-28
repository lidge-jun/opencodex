import { usageSessionSnapshot } from "../api";
import { homeSessionCurrent } from "../home-session-cache";
import { useEffect, useMemo, useState } from "react";
import { isConnectedRuntime } from "../api-targets";
import { setClientResourceData, useKeyedClientResource } from "../client-resource";
import {
  clearTelemetryProfileRankCache,
  clearTelemetryProfileStatusCache,
  readTelemetryProfileRankCache,
  readTelemetryProfileStatusCache,
  writeTelemetryProfileRankCache,
  writeTelemetryProfileStatusCache,
} from "../home-session-cache";
import { getActiveLocale, useT } from "../i18n/shared";
import { Button } from "@/components/ui-v2/button";
import { inlineAction } from "@/components/shared/classes";
import { IconSpinner } from "../icons";
import { cn } from "@/lib/utils";
import { TELEMETRY_STATUS_CHANGED_EVENT } from "../telemetry-api";
import {
  PROFILE_AVATARS,
  PROFILE_GUIDE_URL,
  ProfileRequestError,
  connectProfile,
  disconnectProfile,
  fetchProfileRank,
  fetchProfileStatus,
  isValidProfileHandle,
  profileLeaderboardUrl,
  type ProfileAvatar,
  type ProfileRank,
  type ProfileStatus,
} from "../telemetry-profile-api";

/*
 * Home card for the opt-in public leaderboard profile. Shown while anonymous telemetry is on, and
 * whenever a profile exists so it can always be disconnected. Connecting is the user's own choice:
 * nothing is pre-filled or pre-checked, and the server accepts it only from a human session.
 */

const AVATAR_HEX: Readonly<Record<ProfileAvatar, string>> = {
  slate: "#64748b", red: "#ef4444", orange: "#f97316", amber: "#f59e0b", lime: "#84cc16", green: "#22c55e",
  teal: "#14b8a6", cyan: "#06b6d4", blue: "#3b82f6", indigo: "#6366f1", violet: "#8b5cf6", pink: "#ec4899",
};

const PERIODS = ["day", "week", "month"] as const;

function initial(name: string): string {
  return [...name.trim()][0]?.toUpperCase() ?? "?";
}

function errorKey(error: unknown) {
  const code = error instanceof ProfileRequestError ? error.code : null;
  if (code === "handle_taken") return "telemetryProfile.errTaken" as const;
  if (code === "invalid") return "telemetryProfile.errInvalid" as const;
  if (code === "rate_limited") return "telemetryProfile.errRateLimited" as const;
  if (code === "telemetry_off") return "telemetryProfile.errTelemetryOff" as const;
  if (code === "agent_consent_required") return "telemetryProfile.errSession" as const;
  return "telemetryProfile.errUnavailable" as const;
}

export function TelemetryProfileCard({ apiBase }: { apiBase: string }) {
  const t = useT();
  const compact = new Intl.NumberFormat(getActiveLocale(), { notation: "compact", maximumFractionDigits: 1 });
  const number = new Intl.NumberFormat(getActiveLocale());
  const connectedRuntime = isConnectedRuntime();
  const cachedStatus = useMemo(
    () => (connectedRuntime ? null : readTelemetryProfileStatusCache(apiBase)),
    [apiBase, connectedRuntime],
  );
  const statusKey = `telemetry-profile:${apiBase}`;
  const [confirmedForBase, setConfirmedForBase] = useState<{ apiBase: string; handle: string } | null>(null);
  const status = useKeyedClientResource(statusKey, [apiBase],
    async (signal) => {
      const sessionGeneration = usageSessionSnapshot().generation;
      try {
        const next = await fetchProfileStatus(apiBase, signal);
        if (!signal.aborted && homeSessionCurrent(sessionGeneration)) {
          writeTelemetryProfileStatusCache(apiBase, next);
          const nextHandle = next.profile && !next.profile.pendingDelete && !next.profile.revoked
            ? next.profile.handle
            : "";
          setConfirmedForBase({ apiBase, handle: nextHandle });
        }
        return next;
      } catch (error) {
        if (!signal.aborted && homeSessionCurrent(sessionGeneration) && error instanceof ProfileRequestError && error.status === 403) {
          clearTelemetryProfileStatusCache(apiBase);
          setConfirmedForBase({ apiBase, handle: "" });
        }
        throw error;
      }
    },
    { pollMs: 60_000, enabled: !connectedRuntime, ...(cachedStatus ? { initialData: cachedStatus } : {}) });
  const profile = status.data?.profile ?? null;
  const rankHandle = profile && !profile.pendingDelete && !profile.revoked ? profile.handle : "";
  const confirmedRankHandle = confirmedForBase?.apiBase === apiBase && confirmedForBase.handle === rankHandle
    ? rankHandle
    : "";
  const cachedRank = useMemo(
    () => (rankHandle ? readTelemetryProfileRankCache(apiBase, rankHandle) : null),
    [apiBase, rankHandle],
  );
  const rankKey = `telemetry-profile-rank:${apiBase}:${rankHandle}`;
  const rank = useKeyedClientResource<ProfileRank | null>(rankKey, [apiBase, rankHandle],
    async (signal) => {
      const sessionGeneration = usageSessionSnapshot().generation;
      if (!confirmedRankHandle) return null;
      try {
        const next = await fetchProfileRank(apiBase, signal);
        if (!signal.aborted && homeSessionCurrent(sessionGeneration)) writeTelemetryProfileRankCache(apiBase, confirmedRankHandle, next);
        return next;
      } catch (error) {
        if (!signal.aborted && homeSessionCurrent(sessionGeneration)) clearTelemetryProfileRankCache(apiBase, confirmedRankHandle);
        throw error;
      }
    },
    { pollMs: 300_000, enabled: Boolean(confirmedRankHandle), ...(cachedRank ? { initialData: cachedRank } : {}) });
  const displayRank = confirmedRankHandle ? rank.data : cachedRank;
  const rankError = confirmedRankHandle ? rank.error : undefined;
  const refreshStatus = status.refresh;

  // Turning anonymous telemetry on or off elsewhere changes whether this card shows or pauses.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onChange = () => refreshStatus();
    window.addEventListener(TELEMETRY_STATUS_CHANGED_EVENT, onChange);
    return () => window.removeEventListener(TELEMETRY_STATUS_CHANGED_EVENT, onChange);
  }, [refreshStatus]);

  const [formOpen, setFormOpen] = useState(false);
  const [handle, setHandle] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [avatar, setAvatar] = useState<ProfileAvatar | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ReturnType<typeof errorKey> | null>(null);
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);
  const [deletionPending, setDeletionPending] = useState(false);

  const refused = status.error instanceof ProfileRequestError && status.error.status === 403;
  if (connectedRuntime || refused || !status.data) return null;
  const s = status.data;
  if (!profile && !s.unreadable && !s.telemetryEffective) return null;

  const normalizedHandle = handle.trim().toLowerCase();
  const canConnect = isValidProfileHandle(normalizedHandle) && displayName.trim().length > 0
    && [...displayName.trim()].length <= 32 && avatar !== null && acknowledged && !busy;

  const submit = async () => {
    if (!canConnect || !avatar) return;
    const sessionGeneration = usageSessionSnapshot().generation;
    setBusy(true);
    setFailure(null);
    try {
      await connectProfile(apiBase, { handle: normalizedHandle, displayName: displayName.trim(), avatar });
      if (!homeSessionCurrent(sessionGeneration)) return;
      setClientResourceData<ProfileStatus>(statusKey, {
        connected: true,
        unreadable: false,
        profile: {
          handle: normalizedHandle,
          displayName: displayName.trim(),
          avatar,
          connectedAt: "",
          lastSentDay: null,
          pendingDelete: false,
          revoked: false,
        },
        telemetryEffective: s.telemetryEffective,
        nextDay: s.nextDay,
      });
      clearTelemetryProfileStatusCache(apiBase);
      setConfirmedForBase({ apiBase, handle: normalizedHandle });
      setFormOpen(false);
      status.refresh();
    } catch (error) {
      setFailure(errorKey(error));
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    const sessionGeneration = usageSessionSnapshot().generation;
    setBusy(true);
    setFailure(null);
    try {
      const outcome = await disconnectProfile(apiBase);
      if (!homeSessionCurrent(sessionGeneration)) return;
      if (outcome === "deletion_pending" && profile) {
        setClientResourceData<ProfileStatus>(statusKey, {
          ...s,
          profile: { ...profile, pendingDelete: true },
        });
      } else {
        setClientResourceData<ProfileStatus>(statusKey, {
          connected: false,
          unreadable: false,
          profile: null,
          telemetryEffective: s.telemetryEffective,
          nextDay: s.nextDay,
        });
      }
      clearTelemetryProfileStatusCache(apiBase);
      setConfirmedForBase({ apiBase, handle: "" });
      if (rankHandle) {
        setClientResourceData<ProfileRank | null>(rankKey, null);
        clearTelemetryProfileRankCache(apiBase, rankHandle);
      }
      // Show what the server answered, even if the refresh below cannot reach it.
      setDeletionPending(outcome === "deletion_pending");
      setConfirmingDisconnect(false);
    } catch (error) {
      setFailure(errorKey(error));
    } finally {
      setBusy(false);
      status.refresh();
    }
  };

  const leaderboardUrl = profile ? profileLeaderboardUrl(profile.handle) : null;

  return (
    <section className="flex flex-col gap-4 rounded-card bg-surface p-5" aria-labelledby="telemetry-profile-title" data-testid="telemetry-profile-card">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 id="telemetry-profile-title" className="m-0 text-[15px] font-semibold">{t("telemetryProfile.title")}</h2>
        <a href={PROFILE_GUIDE_URL} target="_blank" rel="noreferrer" className={cn(inlineAction, "text-highlight hover:underline")}>
          {t("telemetryProfile.learnMore")}
        </a>
      </div>

      {s.unreadable && !profile && (
        <>
          <p className="m-0 text-[14px] text-fg-muted">{t("telemetryProfile.unreadable")}</p>
          <div><Button variant="outline" disabled={busy} onClick={() => { void disconnect(); }}>{t("telemetryProfile.disconnect")}</Button></div>
        </>
      )}

      {!profile && !s.unreadable && (
        <>
          <p className="m-0 text-[14px] text-fg-muted">{t("telemetryProfile.lede")}</p>
          <ul className="m-0 flex list-none flex-col gap-1 p-0 text-[13px] text-fg-muted">
            <li>{t("telemetryProfile.publicWhat")}</li>
            <li>{t("telemetryProfile.neverWhat")}</li>
          </ul>
          {!formOpen ? (
            <div><Button variant="primary" onClick={() => setFormOpen(true)}>{t("telemetryProfile.connect")}</Button></div>
          ) : (
            <form className="flex flex-col gap-3" onSubmit={event => { event.preventDefault(); void submit(); }}>
              <label className="flex flex-col gap-1 text-[13px]">
                <span className="font-medium">{t("telemetryProfile.handleLabel")}</span>
                <input name="handle" value={handle} onChange={event => setHandle(event.target.value)} autoComplete="off" spellCheck={false}
                  maxLength={24} className="rounded-control border border-line bg-raised px-2.5 py-1.5 font-mono text-[14px]" />
                <span className="text-xs text-fg-subtle">{t("telemetryProfile.handleHint")}</span>
              </label>
              <label className="flex flex-col gap-1 text-[13px]">
                <span className="font-medium">{t("telemetryProfile.nameLabel")}</span>
                <input name="displayName" value={displayName} onChange={event => setDisplayName(event.target.value)} autoComplete="off"
                  maxLength={32} className="rounded-control border border-line bg-raised px-2.5 py-1.5 text-[14px]" />
              </label>
              <fieldset className="m-0 flex flex-col gap-1 border-0 p-0 text-[13px]">
                <legend className="mb-1 font-medium">{t("telemetryProfile.colourLabel")}</legend>
                <div className="flex flex-wrap gap-1.5">
                  {PROFILE_AVATARS.map(colour => (
                    <button key={colour} type="button" aria-label={colour} aria-pressed={avatar === colour} onClick={() => setAvatar(colour)}
                      className={cn(
                        "size-6 cursor-pointer rounded-full border-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-highlight",
                        avatar === colour ? "border-fg" : "border-transparent",
                      )}
                      style={{ backgroundColor: AVATAR_HEX[colour] }} />
                  ))}
                </div>
              </fieldset>
              <label className="flex items-start gap-2 text-[13px]">
                <input type="checkbox" name="acknowledgePublic" checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)} />
                <span>{t("telemetryProfile.acknowledge")}</span>
              </label>
              <div className="flex flex-wrap gap-2">
                <Button variant="primary" type="submit" disabled={!canConnect} aria-busy={busy}>
                  {busy && <IconSpinner aria-hidden className="animate-spin motion-reduce:animate-none" />}
                  {t(busy ? "telemetryProfile.connecting" : "telemetryProfile.connect")}
                </Button>
                <Button variant="outline" onClick={() => { setFormOpen(false); setFailure(null); }}>{t("telemetryProfile.cancel")}</Button>
              </div>
            </form>
          )}
        </>
      )}

      {profile && (
        <>
          <div className="flex items-center gap-3">
            <span aria-hidden className="grid size-9 shrink-0 place-items-center rounded-full text-[15px] font-semibold text-white"
              style={{ backgroundColor: AVATAR_HEX[profile.avatar] }}>{initial(profile.displayName)}</span>
            <span className="flex min-w-0 flex-col">
              <span className="truncate text-[14px] font-semibold">{profile.displayName}</span>
              <span className="truncate font-mono text-xs text-fg-subtle">@{profile.handle}</span>
            </span>
          </div>
          {profile.pendingDelete || deletionPending ? (
            <p className="m-0 text-[14px] text-warning">{t("telemetryProfile.deletionPending")}</p>
          ) : profile.revoked ? (
            <p className="m-0 text-[14px] text-warning">{t("telemetryProfile.revoked")}</p>
          ) : (
            <>
              {!s.telemetryEffective && <p className="m-0 text-[13px] text-fg-muted">{t("telemetryProfile.paused")}</p>}
              {rankError ? (
                <p className="m-0 text-[13px] text-fg-muted">{t("telemetryProfile.rankUnavailable")}</p>
              ) : displayRank ? (
                <>
                  <div className="grid grid-cols-3 gap-2">
                    {PERIODS.map(period => {
                      const entry = displayRank.periods[period];
                      return (
                        <div key={period} className="flex min-w-0 flex-col gap-0.5 rounded-control bg-surface-2 px-3 py-2">
                          <span className="text-xs font-medium text-fg-subtle">{t(`telemetryProfile.${period}`)}</span>
                          <span className="truncate text-[15px] font-semibold tabular-nums">
                            {entry.rank === null ? t("telemetryProfile.notRanked")
                              : t("telemetryProfile.rankOf", { rank: number.format(entry.rank), of: number.format(entry.of) })}
                          </span>
                          <span className="truncate text-xs text-fg-muted tabular-nums">
                            {t("telemetryProfile.totals", { tokens: compact.format(entry.tokens), requests: number.format(entry.requests) })}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                  {PERIODS.every(period => displayRank.periods[period].rank === null) && (
                    <p className="m-0 text-[13px] text-fg-muted">{t("telemetryProfile.firstRank")}</p>
                  )}
                  {displayRank.families.length > 0 && (
                    <p className="m-0 text-[13px] text-fg-muted">
                      {t("telemetryProfile.topModels")}: {displayRank.families.slice(0, 3).map(row => row.family).join(", ")}
                    </p>
                  )}
                </>
              ) : null}
            </>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {leaderboardUrl && !profile.pendingDelete && (
              <a href={leaderboardUrl} target="_blank" rel="noreferrer" className={cn(inlineAction, "text-highlight hover:underline")}>
                {t("telemetryProfile.viewLeaderboard")}
              </a>
            )}
            {profile.pendingDelete || deletionPending ? (
              <Button variant="outline" disabled={busy} aria-busy={busy} onClick={() => { void disconnect(); }}>
                {busy && <IconSpinner aria-hidden className="animate-spin motion-reduce:animate-none" />}{t("telemetryProfile.retry")}
              </Button>
            ) : confirmingDisconnect ? (
              <>
                <span className="text-[13px]">{t("telemetryProfile.disconnectConfirm")}</span>
                <Button variant="outline" disabled={busy} aria-busy={busy} onClick={() => { void disconnect(); }}>
                  {busy && <IconSpinner aria-hidden className="animate-spin motion-reduce:animate-none" />}{t("telemetryProfile.disconnectYes")}
                </Button>
                <Button variant="outline" onClick={() => setConfirmingDisconnect(false)}>{t("telemetryProfile.cancel")}</Button>
              </>
            ) : (
              <Button variant="outline" onClick={() => setConfirmingDisconnect(true)}>{t("telemetryProfile.disconnect")}</Button>
            )}
          </div>
        </>
      )}

      {failure && <p role="alert" className="m-0 text-[13px] text-danger">{t(failure)}</p>}
    </section>
  );
}

export default TelemetryProfileCard;

