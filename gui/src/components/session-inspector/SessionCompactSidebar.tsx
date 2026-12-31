import { useState } from "react";
import { useI18n, type TFn } from "../../i18n/translation-context";
import { IconChevron, IconPanelLeft, IconSearch } from "../../icons";
import { cn } from "@/lib/class-names";
import { sessionRows } from "./tree-layout";
import { relativeAgeParts, type SessionSummary } from "./api";

interface SessionCompactSidebarProps {
  sessions: SessionSummary[];
  selectedSessionId: string | null;
  collapsed: boolean;
  onToggleCollapse: () => void;
  onSelectSession: (sessionId: string) => void;
}

function formatCompactAge(ts: number, t: TFn): string {
  const age = relativeAgeParts(ts);
  if (age.unit === "now") return t("sessions.ageNow");
  if (age.unit === "sec") return t("sessions.ageSec", { value: age.value });
  if (age.unit === "min") return t("sessions.ageMin", { value: age.value });
  if (age.unit === "hour") return t("sessions.ageHour", { value: age.value });
  return t("sessions.ageDay", { value: age.value });
}

export function SessionCompactSidebar({
  sessions,
  selectedSessionId,
  collapsed,
  onToggleCollapse,
  onSelectSession,
}: SessionCompactSidebarProps) {
  const { t } = useI18n();
  const [filter, setFilter] = useState("");

  if (collapsed) {
    return (
      <aside className="si-col si-col-sessions si-col-sessions--collapsed" aria-label={t("sessions.railTitle")}>
        <button
          type="button"
          className="si-rail-expand-btn"
          onClick={onToggleCollapse}
          aria-expanded={false}
          aria-label={t("sessions.railExpand")}
          title={t("sessions.railExpand")}
        >
          <IconPanelLeft className="size-4 shrink-0" aria-hidden />
          <span className="si-rail-count-pill">{sessions.length}</span>
          <IconChevron className="size-3.5 shrink-0" aria-hidden />
        </button>
      </aside>
    );
  }

  const trimmed = filter.trim().toLowerCase();
  const visible = trimmed
    ? sessions.filter(s =>
      s.title.toLowerCase().includes(trimmed)
      || s.id.toLowerCase().includes(trimmed)
      || s.models.some(m => m.toLowerCase().includes(trimmed)))
    : sessions;

  return (
    <aside className="si-col si-col-sessions" aria-label={t("sessions.railTitle")}>
      <div className="si-col-head">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="si-col-title truncate">{t("sessions.railTitle")}</span>
          <span className="si-rail-count-pill">{sessions.length}</span>
        </div>
        <button
          type="button"
          className="si-rail-collapse-btn"
          onClick={onToggleCollapse}
          aria-expanded
          aria-label={t("sessions.railCollapse")}
          title={t("sessions.railCollapse")}
        >
          <IconChevron className="size-3.5 rotate-180" aria-hidden />
        </button>
      </div>

      {sessions.length > 5 && (
        <div className="si-rail-search-wrap">
          <IconSearch className="si-rail-search-icon size-3.5" aria-hidden />
          <input
            type="text"
            className="input h-[28px] w-full pl-7 pr-2 text-[11.5px] text-fg"
            value={filter}
            onChange={e => setFilter(e.target.value)}
            placeholder={t("sessions.searchPlaceholder")}
            aria-label={t("sessions.searchPlaceholder")}
          />
        </div>
      )}

      <div className="si-col-scroll si-rail-scroll">
        {visible.length === 0 ? (
          <div className="px-3 py-6 text-center text-[11.5px] text-fg-subtle">
            {t("sessions.emptyWaitingTitle")}
          </div>
        ) : (
          <ul className="si-rail-list">
            {sessionRows(visible).map(({ session, depth }) => {
              const selected = session.id === selectedSessionId;
              const streaming = session.inFlightCount > 0;
              const primaryModel = session.models[0] ?? "";
              return (
                <li key={session.id} style={{ marginInlineStart: Math.min(depth, 3) * 0.5 + "rem" }}>
                  <button
                    type="button"
                    aria-current={selected ? "page" : undefined}
                    onClick={() => onSelectSession(session.id)}
                    className={cn("si-rail-row", selected && "si-rail-row--selected")}
                    title={session.title}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span
                        aria-hidden
                        className={cn(
                          "size-1.5 shrink-0 rounded-full",
                          streaming
                            ? "bg-success"
                            : session.active
                              ? "bg-success/80"
                              : "bg-fg-subtle/40",
                        )}
                      />
                      <span className="truncate text-[12px] font-medium text-fg">
                        {session.title}
                      </span>
                      {session.isSubagent && (
                        <span className="si-pill si-pill--subtle si-pill--xs shrink-0">
                          {t("sessions.subagentBadge")}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 flex items-center justify-between gap-1.5 pl-3 text-[10.5px] text-fg-subtle tabular-nums">
                      <span className="truncate font-mono">
                        {primaryModel || session.id.slice(0, 8)}
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5">
                        {session.cacheBreakCount > 0 && (
                          <span
                            className="size-1.5 rounded-full bg-danger"
                            title={t(session.cacheBreakCount === 1 ? "sessions.oneCacheBreak" : "sessions.cacheBreakCount", { count: session.cacheBreakCount })}
                          />
                        )}
                        <span>{t(session.turnCount === 1 ? "sessions.oneTurn" : "sessions.turnCount", { count: session.turnCount })}</span>
                        <span>· {formatCompactAge(session.lastActivityAt, t)}</span>
                      </span>
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </aside>
  );
}
