import { useMemo } from "react";
import { useI18n } from "../../i18n/translation-context";
import { formatTokens } from "../../format-tokens";
import { cn } from "@/lib/class-names";
import type { CapturedTurnSummary, SessionSummary } from "./api";
import {
  buildTreeConnectorPath,
  computeSwimlaneLayout,
  TREE_BASE_X,
  TREE_LANE_COLORS,
  TREE_LANE_SPACING,
  TREE_ROW_HEIGHT,
} from "./tree-layout";

interface SessionTurnTreeProps {
  turns: CapturedTurnSummary[];
  session: SessionSummary;
  sessions: SessionSummary[];
  onSelectSession: (id: string) => void;
  selectedTurnId: string | null;
  onSelectTurn: (turnId: string) => void;
}

function formatClock(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return "";
  }
}

export function SessionTurnTree({ turns, selectedTurnId, onSelectTurn, session, sessions, onSelectSession }: SessionTurnTreeProps) {
  const { t, locale } = useI18n();
  const { laneByIndex, parentIdxByIndex, maxLane } = useMemo(
    () => computeSwimlaneLayout(turns),
    [turns],
  );
  const parent = sessions.find(s => s.id !== session.id && s.id === session.parentSessionId);
  const children = sessions.filter(s => s.id !== session.id && s.parentSessionId === session.id);
  // Keep the text column readable even on a large fan-out.
  const spacing = Math.min(TREE_LANE_SPACING, 70 / Math.max(1, maxLane));
  const railWidth = TREE_BASE_X + maxLane * spacing + 12;
  const totalHeight = Math.max(TREE_ROW_HEIGHT, turns.length * TREE_ROW_HEIGHT);

  return (
    <aside className="si-col si-col-tree" aria-label={t("sessions.treeTitle")}>
      <div className="si-col-head">
        <span className="si-col-title">{t("sessions.treeTitle")}</span>
        <span className="text-[11.5px] text-fg-subtle tabular-nums">
          {t(turns.length === 1 ? "sessions.oneTurn" : "sessions.turnCount", { count: turns.length })}
        </span>
      </div>

      {parent && (
        <button type="button" className="si-mini-btn mx-2 my-1 min-w-0" onClick={() => onSelectSession(parent.id)}
          title={parent.title}>
          <span className="shrink-0">{t("sessions.parentSession")}</span>
          <span className="truncate text-fg">{parent.title}</span>
        </button>
      )}
      {children.length > 0 && (
        <details className="mx-2 my-1 max-h-40 overflow-auto text-label" key={session.id}>
          <summary className="cursor-pointer py-1 text-fg-muted">
            {t("nav.subagents")} ({children.length})
          </summary>
          {children.map(child => (
            <button type="button" key={child.id}
              className="si-mini-btn mb-1 w-full min-w-0 text-left"
              title={child.title} onClick={() => onSelectSession(child.id)}>
              <span className="truncate text-fg">{child.title}</span>
              <span className="ml-auto font-mono">{child.id.slice(-6)}</span>
            </button>
          ))}
        </details>
      )}
      <div className="si-col-scroll">
        <div className="si-tree-wrap" style={{ minHeight: `${totalHeight}px` }}>
          <svg
            className="si-tree-svg"
            width={railWidth}
            height={totalHeight}
            aria-hidden
          >
            {/* Layer 1: Edges underneath nodes */}
            <g>
              {turns.map((turn, idx) => {
                const parentIdx = parentIdxByIndex[idx];
                if (parentIdx === undefined) return null;
                const lane = laneByIndex[idx] ?? 0;
                const parentLane = laneByIndex[parentIdx] ?? 0;
                const x = TREE_BASE_X + lane * spacing;
                const y = idx * TREE_ROW_HEIGHT + TREE_ROW_HEIGHT / 2;
                const px = TREE_BASE_X + parentLane * spacing;
                const py = parentIdx * TREE_ROW_HEIGHT + TREE_ROW_HEIGHT / 2;
                const isDiverged = turn.divergence.status === "diverged"
                  && turn.tree.branchReason !== "compacted";
                const strokeColor = isDiverged
                  ? "var(--ocx-danger, #dc2626)"
                  : TREE_LANE_COLORS[lane % TREE_LANE_COLORS.length];

                return (
                  <path
                    key={`e-${turn.id}`}
                    d={buildTreeConnectorPath(px, py, x, y)}
                    fill="none"
                    stroke={strokeColor}
                    strokeWidth={lane === 0 && !isDiverged ? 1.75 : 2}
                    strokeLinecap="round"
                    strokeOpacity={isDiverged ? 0.9 : lane === 0 ? 0.55 : 0.82}
                  />
                );
              })}
            </g>

            {/* Layer 2: Node dots on top with surface halo */}
            <g>
              {turns.map((turn, idx) => {
                const lane = laneByIndex[idx] ?? 0;
                const x = TREE_BASE_X + lane * spacing;
                const y = idx * TREE_ROW_HEIGHT + TREE_ROW_HEIGHT / 2;
                const selected = turn.id === selectedTurnId;
                const isDiverged = turn.divergence.status === "diverged"
                  && turn.tree.branchReason !== "compacted";
                const laneColor = TREE_LANE_COLORS[lane % TREE_LANE_COLORS.length];

                return (
                  <g key={`n-${turn.id}`}>
                    <circle
                      cx={x}
                      cy={y}
                      r={selected ? 7 : 5.5}
                      className="si-tree-node-halo"
                    />
                    <circle
                      cx={x}
                      cy={y}
                      r={selected ? 4.8 : 3.6}
                      style={!selected && !isDiverged && !turn.inFlight && lane > 0 ? { stroke: laneColor } : undefined}
                      className={cn(
                        "si-tree-node-dot",
                        selected && "si-tree-node-dot--selected",
                        isDiverged && "si-tree-node-dot--diverged",
                        turn.inFlight && "si-tree-node-dot--inflight",
                      )}
                    />
                  </g>
                );
              })}
            </g>
          </svg>

          <div className="si-tree-rows" style={{ paddingLeft: `${railWidth + 4}px` }}>
            {turns.map(turn => {
              const selected = turn.id === selectedTurnId;
              const diverged = turn.divergence.status === "diverged";
              const isCompacted = turn.tree.branchReason === "compacted";
              const hitPct = turn.cacheHitRate !== undefined ? Math.round(turn.cacheHitRate * 100) : null;
              const ctxTokens = turn.inputTokens ?? turn.totalEstimatedTokens;

              // Show at most one high-priority compact status badge in Row 1 so it never collides with the timestamp.
              let statusBadge = null;
              if (turn.inFlight) {
                statusBadge = (
                  <span className="si-pill si-pill--active si-pill--xs si-tree-badge">
                    {t("sessions.statusStreaming")}
                  </span>
                );
              } else if (isCompacted) {
                statusBadge = (
                  <span className="si-pill si-pill--subtle si-pill--xs si-tree-badge">
                    {t("sessions.treeCompacted")}
                  </span>
                );
              } else if (diverged) {
                statusBadge = (
                  <span className="si-pill si-pill--danger si-pill--xs si-tree-badge">
                    {t("sessions.treeCacheBreak")}
                  </span>
                );
              } else if (turn.tree.branchReason === "fork") {
                statusBadge = (
                  <span className="si-pill si-pill--warn si-pill--xs si-tree-badge">
                    {t("sessions.treeFork")}
                  </span>
                );
              }

              return (
                <button
                  key={turn.id}
                  type="button"
                  aria-current={selected ? "step" : undefined}
                  onClick={() => onSelectTurn(turn.id)}
                  className={cn(
                    "si-tree-row",
                    selected && "si-tree-row--selected",
                    diverged && !isCompacted && "si-tree-row--diverged",
                  )}
                  style={{ height: `${TREE_ROW_HEIGHT}px` }}
                >
                  <div className="si-tree-row-top">
                    <div className="si-tree-row-left">
                      <span className="shrink-0 font-mono text-[11.5px] font-semibold text-fg tabular-nums">
                        #{turn.turnNumber}
                      </span>
                      {statusBadge}
                    </div>
                    <span className="si-tree-row-time">
                      {formatClock(turn.timestamp)}
                    </span>
                  </div>

                  <div className="mt-0.5 flex min-w-0 items-center justify-between gap-2 text-[11px] text-fg-muted tabular-nums">
                    <span className="min-w-0 truncate font-mono">{turn.model}</span>
                    <span className="shrink-0">
                      {formatTokens(ctxTokens, locale)}
                      {hitPct !== null && (
                        <span
                          className={cn(
                            "ml-1.5 font-semibold",
                            hitPct >= 70 ? "text-success" : hitPct >= 30 ? "text-warning" : "text-danger",
                          )}
                        >
                          {hitPct}%
                        </span>
                      )}
                    </span>
                  </div>

                  {turn.lastUserPreview && (
                    <div className="mt-0.5 truncate text-[11px] text-fg-subtle">
                      {turn.lastUserPreview}
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </aside>
  );
}
