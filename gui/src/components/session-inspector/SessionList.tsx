import { useI18n } from "../../i18n/translation-context";
import { formatTokens } from "../../format-tokens";
import { IconSearch, IconTrash, IconX } from "../../icons";
import { cn } from "@/lib/class-names";
import { panel, panelBody, quietIconButton } from "../v2-logs/classes";
import { sessionRows } from "./tree-layout";
import { relativeAgeParts, type SessionSummary } from "./api";

interface SessionListProps {
  sessions: SessionSummary[];
  query: string;
  activeOnly: boolean;
  captureEnabled: boolean;
  onQueryChange: (q: string) => void;
  onActiveOnlyChange: (activeOnly: boolean) => void;
  onSelectSession: (sessionId: string) => void;
  onDeleteSession: (sessionId: string) => void;
  onEnableCapture: () => void;
}

function wireBadgeLabel(wire: string): string {
  if (wire === "anthropic") return "Anthropic";
  if (wire === "openai-responses") return "Responses";
  if (wire === "openai-chat") return "Chat";
  if (wire === "google") return "Gemini";
  return "JSON";
}

function hitRateTone(rate: number | undefined): string {
  if (rate === undefined) return "text-fg-subtle";
  if (rate >= 0.7) return "text-success";
  if (rate >= 0.3) return "text-warning";
  return "text-danger";
}

export function SessionList({
  sessions,
  query,
  activeOnly,
  captureEnabled,
  onQueryChange,
  onActiveOnlyChange,
  onSelectSession,
  onDeleteSession,
  onEnableCapture,
}: SessionListProps) {
  const { t, locale } = useI18n();
  const activeCount = sessions.filter(s => s.active).length;

  return (
    <section className={panel} aria-labelledby="si-sessions-title">
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 pt-3.5 pb-3">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
          <h3 id="si-sessions-title" className="m-0 text-[15px] leading-5 font-semibold tracking-[-0.01em] text-fg">
            {t("sessions.listTitle")}
          </h3>
          <span className="text-[13px] text-fg-subtle tabular-nums">
            {t("sessions.listCounts", { total: sessions.length, active: activeCount })}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex items-center">
            <IconSearch className="pointer-events-none absolute left-2.5 size-3.5 text-fg-subtle" aria-hidden />
            <input
              type="text"
              className="input h-[var(--ocx-control-h-sm)] w-56 pl-8 pr-7 text-[12.5px] text-fg"
              value={query}
              onChange={e => onQueryChange(e.target.value)}
              placeholder={t("sessions.searchPlaceholder")}
              aria-label={t("sessions.searchPlaceholder")}
            />
            {query && (
              <button
                type="button"
                className="absolute right-1.5 inline-grid size-5 cursor-pointer place-items-center rounded text-fg-subtle hover:text-fg"
                onClick={() => onQueryChange("")}
                aria-label={t("sessions.clearSearch")}
              >
                <IconX className="size-3" />
              </button>
            )}
          </div>

          <button
            type="button"
            aria-pressed={activeOnly}
            onClick={() => onActiveOnlyChange(!activeOnly)}
            className={cn(
              "ui-v2 inline-flex h-[var(--ocx-control-h-sm)] cursor-pointer items-center gap-1.5 rounded-[8px] px-2.5 text-[12.5px] font-medium transition-colors",
              activeOnly
                ? "bg-accent text-on-accent shadow-sm"
                : "bg-raised text-fg-muted ring-1 ring-inset ring-line hover:text-fg",
            )}
          >
            <span className={cn("size-1.5 rounded-full", activeOnly ? "bg-current" : "bg-success")} aria-hidden />
            <span>{t("sessions.filterActiveOnly")}</span>
          </button>
        </div>
      </div>

      <div className={panelBody}>
        {sessions.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-3 px-6 py-14 text-center">
            <p className="m-0 text-[14px] font-medium text-fg">
              {captureEnabled ? t("sessions.emptyWaitingTitle") : t("sessions.emptyDisabledTitle")}
            </p>
            <p className="m-0 max-w-md text-[13px] leading-5 text-fg-muted">
              {captureEnabled ? t("sessions.emptyWaitingBody") : t("sessions.emptyDisabledBody")}
            </p>
            {!captureEnabled && (
              <button
                type="button"
                className="btn btn-primary mt-1"
                onClick={onEnableCapture}
              >
                {t("sessions.enableCaptureCta")}
              </button>
            )}
          </div>
        ) : (
          <div className="divide-y divide-line">
            {sessionRows(sessions).map(({ session, depth }) => {
              const hitPct = session.avgCacheHitRate !== undefined ? Math.round(session.avgCacheHitRate * 100) : null;
              return (
                <div
                  key={session.id}
                  style={{ paddingInlineStart: (1 + Math.min(depth, 4)) + "rem" }}
                  className="si-session-row group flex items-center gap-3 px-4 py-3 transition-colors hover:bg-surface/70"
                >
                  <button
                    type="button"
                    className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-4 border-0 bg-transparent p-0 text-left"
                    onClick={() => onSelectSession(session.id)}
                  >
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          aria-hidden
                          className={cn(
                            "size-2 shrink-0 rounded-full",
                            session.inFlightCount > 0
                              ? "bg-success ring-2 ring-success/25"
                              : session.active
                                ? "bg-success"
                                : "bg-fg-subtle/40",
                          )}
                        />
                        <span className="truncate text-[13.5px] font-semibold text-fg">
                          {session.title}
                        </span>
                        {session.isSubagent && (
                          <span className="si-pill si-pill--subtle si-pill--xs shrink-0">
                            {t("sessions.subagentBadge")}
                          </span>
                        )}
                        {session.active && (
                          <span className="si-pill si-pill--active">
                            {session.inFlightCount > 0 ? t("sessions.statusStreaming") : t("sessions.statusActive")}
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 text-[12px] text-fg-muted">
                        <code className="text-[11px] text-fg-subtle">{session.id.slice(0, 10)}</code>
                        {session.client && session.client !== "unknown" && (
                          <span className="si-pill">{session.client}</span>
                        )}
                        {session.models.slice(0, 2).map(m => (
                          <span key={m} className="si-pill si-pill--mono">{m}</span>
                        ))}
                        {session.wireFormats.map(w => (
                          <span key={w} className="si-pill si-pill--subtle">{wireBadgeLabel(w)}</span>
                        ))}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-4 text-right tabular-nums">
                      <div className="flex flex-col items-end gap-0.5">
                        <span className="text-[12.5px] font-medium text-fg">
                          {t(session.turnCount === 1 ? "sessions.oneTurn" : "sessions.turnCount", { count: session.turnCount })}
                          {session.branchCount > 1 && (
                            <span className="ml-1.5 text-[11.5px] text-fg-subtle">
                              · {t("sessions.branchCount", { count: session.branchCount })}
                            </span>
                          )}
                        </span>
                        <span className="text-[11.5px] text-fg-subtle">
                          {session.latestInputTokens !== undefined
                            ? t("sessions.ctxTokens", { tokens: formatTokens(session.latestInputTokens, locale) })
                            : t("sessions.noUsageYet")}
                        </span>
                      </div>

                      <div className="flex min-w-[76px] flex-col items-end gap-0.5">
                        <span className={cn("text-[12.5px] font-semibold", hitRateTone(session.avgCacheHitRate))}>
                          {hitPct !== null ? `${hitPct}%` : "—"}
                        </span>
                        <span className="text-[11px] text-fg-subtle">{t("sessions.cacheHitShort")}</span>
                      </div>

                      {session.cacheBreakCount > 0 && (
                        <span className="si-pill si-pill--danger">
                          {t(session.cacheBreakCount === 1 ? "sessions.oneCacheBreak" : "sessions.cacheBreakCount", { count: session.cacheBreakCount })}
                        </span>
                      )}

                      <span className="min-w-[36px] text-[12px] text-fg-subtle">
                        {(() => {
                          const age = relativeAgeParts(session.lastActivityAt);
                          if (age.unit === "now") return t("sessions.ageNow");
                          if (age.unit === "sec") return t("sessions.ageSec", { value: age.value });
                          if (age.unit === "min") return t("sessions.ageMin", { value: age.value });
                          if (age.unit === "hour") return t("sessions.ageHour", { value: age.value });
                          return t("sessions.ageDay", { value: age.value });
                        })()}
                      </span>
                    </div>
                  </button>

                  <button
                    type="button"
                    className={cn(quietIconButton, "opacity-60 group-hover:opacity-100")}
                    onClick={() => onDeleteSession(session.id)}
                    aria-label={t("sessions.deleteSession")}
                    title={t("sessions.deleteSession")}
                  >
                    <IconTrash />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
