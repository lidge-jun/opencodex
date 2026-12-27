import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../i18n/shared";
import { useUiShellFixesCopy } from "../i18n/ui-shell-fixes-copy";
import { confirmAction } from "../action-dialogs";
import { IconChevron, IconFilter, IconRefresh } from "../icons";
import { Notice, Switch } from "../ui";
import { cn } from "@/lib/utils";
import { LiveToggle } from "../components/v2-logs/live-toggle";
import { quietButton, quietIconButton } from "../components/v2-logs/classes";
import {
  clearAllSessions,
  SessionClearUnsupported,
  deleteSessionById,
  fetchSessionDetail,
  fetchSessionList,
  updateSessionSettings,
  type CapturedTurn,
  type SessionDetailResponse,
  type SessionInspectorSettings,
  type SessionInspectorSettingsState,
  type SessionSummary,
} from "../components/session-inspector/api";
import { SessionSettingsPanel } from "../components/session-inspector/SessionSettingsPanel";
import { SessionList } from "../components/session-inspector/SessionList";
import { SessionCompactSidebar } from "../components/session-inspector/SessionCompactSidebar";
import { SessionTurnTree } from "../components/session-inspector/SessionTurnTree";
import { PromptInspector } from "../components/session-inspector/PromptInspector";
import { PromptOutline } from "../components/session-inspector/PromptOutline";
import { FormattingOptionsMenu } from "../components/session-inspector/FormattingOptionsMenu";
import { useSessionFormatting } from "../components/session-inspector/formatting";
import {
  applyScrollAction,
  captureScrollAnchor,
  decideTurnSwitchScroll,
  clearSessionViewStates,
  deleteSessionViewState,
  loadSessionsRailCollapsed,
  loadSessionViewState,
  saveSessionsRailCollapsed,
  saveSessionViewState,
  type TurnSwitchScrollAction,
} from "../components/session-inspector/scroll-memory";
import { normalizeHashPath, replaceHash, splitHashQuery } from "../hash-routing";
import "./sessions.css";

const POLL_INTERVAL_MS = 2500;

/** Schedule the next poll only after its predecessor finishes. Manual refresh replaces both polls. */
function pollSessions(run: (signal: AbortSignal) => Promise<void>, live: boolean): () => void {
  const controller = new AbortController();
  let timer: number | undefined;
  async function poll() {
    await run(controller.signal);
    if (live && !controller.signal.aborted) timer = window.setTimeout(poll, POLL_INTERVAL_MS);
  }
  void poll();
  return () => {
    controller.abort();
    window.clearTimeout(timer);
  };
}

function readSessionIdFromHash(): string | null {
  if (typeof window === "undefined") return null;
  const { path, query } = splitHashQuery(normalizeHashPath(window.location.hash));
  if (path !== "sessions" || !query) return null;
  const id = new URLSearchParams(query).get("session")?.trim();
  return id || null;
}

function replaceSessionHash(sessionId: string | null): void {
  if (typeof window === "undefined") return;
  const next = sessionId ? `#sessions?session=${encodeURIComponent(sessionId)}` : "#sessions";
  replaceHash(next);
}

function defaultCollapsedForTurn(turn: CapturedTurn): Set<string> {
  const initialCollapsed = new Set<string>();
  const divIdx = turn.divergence.status === "diverged"
    ? turn.divergence.firstDivergentBlockIndex
    : undefined;
  for (const blk of turn.blocks) {
    if ((blk.kind === "tool-definitions" && (blk.toolCount ?? 0) > 4 && blk.index !== divIdx) || blk.volatileHeader) {
      initialCollapsed.add(blk.id);
    }
  }
  return initialCollapsed;
}

export default function Sessions({ apiBase }: { apiBase: string }) {
  const { t, locale } = useI18n();
  const copy = useUiShellFixesCopy();
  const [formatting, updateFormatting] = useSessionFormatting();
  const [sessionsRailCollapsed, setSessionsRailCollapsed] = useState<boolean>(() => loadSessionsRailCollapsed());
  const [settingsState, setSettingsState] = useState<SessionInspectorSettingsState | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [query, setQuery] = useState("");
  const [activeOnly, setActiveOnly] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [clearFailure, setClearFailure] = useState<{ apiBase: string; error: Error } | null>(null);
  const failure = clearFailure?.apiBase === apiBase ? clearFailure.error : null;
  const clearError = failure instanceof SessionClearUnsupported ? t("sessions.clearUnsupported") : failure?.message;
  const [error, setError] = useState<string | null>(null);
  const [notFoundSessionId, setNotFoundSessionId] = useState<string | null>(null);

  const initialSessionId = readSessionIdFromHash();
  const initialSaved = initialSessionId ? loadSessionViewState(initialSessionId) : null;

  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(initialSessionId);
  const [detail, setDetail] = useState<SessionDetailResponse | null>(null);
  const [selectedTurn, setSelectedTurn] = useState<CapturedTurn | null>(null);
  const [selectedTurnId, setSelectedTurnId] = useState<string | null>(initialSaved?.selectedTurnId ?? null);
  const [followLatestTurn, setFollowLatestTurn] = useState<boolean>(initialSaved ? initialSaved.followLatestTurn : true);
  const [refresh, setRefresh] = useState(0);
  const [listError, setListError] = useState<string | null>(null);
  const pinnedTurnId = followLatestTurn ? null : selectedTurnId;

  const [collapsedBlocks, setCollapsedBlocks] = useState<Set<string>>(
    () => (initialSaved ? new Set(initialSaved.collapsedBlocks) : new Set()),
  );
  const [activeAnchorId, setActiveAnchorId] = useState<string | null>(initialSaved?.anchorId ?? null);
  const [highlightedBlockId, setHighlightedBlockId] = useState<string | null>(null);
  const promptScrollRef = useRef<HTMLDivElement | null>(null);

  // Refs for synchronous view-state persistence & scroll restoration without triggering render loops
  const sessionIdRef = useRef<string | null>(selectedSessionId);
  const turnRef = useRef<CapturedTurn | null>(selectedTurn);
  const followLatestRef = useRef<boolean>(followLatestTurn);
  const collapsedRef = useRef<Set<string>>(collapsedBlocks);
  const restoredCollapsedFromMemoryRef = useRef<boolean>(Boolean(initialSaved));
  const pendingScrollRef = useRef<{ turnId: string; action: TurnSwitchScrollAction } | null>(
    initialSaved
      ? {
          turnId: initialSaved.selectedTurnId ?? "*",
          action: {
            kind: "preserve",
            anchorId: initialSaved.anchorId,
            anchorOffsetTop: initialSaved.anchorOffsetTop,
            scrollTop: initialSaved.scrollTop,
          },
        }
      : null,
  );
  const flashTimerRef = useRef<number | null>(null);
  const confirmControllerRef = useRef<AbortController | null>(null);
  const confirmPendingRef = useRef(false);

  useEffect(() => () => {
    confirmControllerRef.current?.abort();
    confirmControllerRef.current = null;
  }, [apiBase]);

  useEffect(() => { sessionIdRef.current = selectedSessionId; }, [selectedSessionId]);
  useEffect(() => { turnRef.current = selectedTurn; }, [selectedTurn]);
  useEffect(() => { followLatestRef.current = followLatestTurn; }, [followLatestTurn]);
  useEffect(() => { collapsedRef.current = collapsedBlocks; }, [collapsedBlocks]);

  const flashBlock = useCallback((blockId: string) => {
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    setHighlightedBlockId(blockId);
    flashTimerRef.current = window.setTimeout(() => {
      setHighlightedBlockId(null);
      flashTimerRef.current = null;
    }, 1800);
  }, []);

  const persistCurrentSessionView = useCallback(() => {
    const sid = sessionIdRef.current;
    if (!sid || !turnRef.current) return;
    const snap = captureScrollAnchor(promptScrollRef.current);
    saveSessionViewState(sid, {
      selectedTurnId: turnRef.current.id,
      followLatestTurn: followLatestRef.current,
      scrollTop: snap.scrollTop,
      anchorId: snap.anchorId,
      anchorOffsetTop: snap.anchorOffsetTop,
      collapsedBlocks: [...collapsedRef.current],
    });
  }, []);

  // Save current session view state on unmount (navigating away to Logs/Dashboard/etc.)
  useEffect(() => {
    return () => {
      persistCurrentSessionView();
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    };
  }, [persistCurrentSessionView]);

  const openSession = useCallback((sessionId: string, syncHash = true) => {
    if (sessionId === sessionIdRef.current) return;
    persistCurrentSessionView();
    const saved = loadSessionViewState(sessionId);
    restoredCollapsedFromMemoryRef.current = Boolean(saved);
    pendingScrollRef.current = saved
      ? {
          turnId: saved.selectedTurnId ?? "*",
          action: {
            kind: "preserve",
            anchorId: saved.anchorId,
            anchorOffsetTop: saved.anchorOffsetTop,
            scrollTop: saved.scrollTop,
          },
        }
      : null;

    setSelectedSessionId(sessionId);
    setDetail(null);
    setSelectedTurn(null);
    setSelectedTurnId(saved?.selectedTurnId ?? null);
    setFollowLatestTurn(saved ? saved.followLatestTurn : true);
    setCollapsedBlocks(saved ? new Set(saved.collapsedBlocks) : new Set());
    setActiveAnchorId(saved?.anchorId ?? null);
    setHighlightedBlockId(null);
    setNotFoundSessionId(null);
    setError(null);
    if (syncHash) replaceSessionHash(sessionId);
  }, [persistCurrentSessionView]);

  const closeSession = useCallback((save = true) => {
    if (save) persistCurrentSessionView();
    pendingScrollRef.current = null;
    restoredCollapsedFromMemoryRef.current = false;
    setSelectedSessionId(null);
    setDetail(null);
    setSelectedTurn(null);
    setSelectedTurnId(null);
    setFollowLatestTurn(true);
    setCollapsedBlocks(new Set());
    setActiveAnchorId(null);
    setHighlightedBlockId(null);
    setNotFoundSessionId(null);
    setError(null);
    replaceSessionHash(null);
  }, [persistCurrentSessionView]);

  const applyDetailPayload = useCallback((data: SessionDetailResponse, pinned: string | null) => {
    setDetail(data);
    if (data.selectedTurn) {
      const incoming = data.selectedTurn;
      // The server returns the latest turn if retention evicted a pinned turn.
      if (pinned && incoming.id !== pinned) {
        setFollowLatestTurn(true);
        pendingScrollRef.current = null;
      }
      const prevTurn = turnRef.current;
      if (!prevTurn) {
        if (!restoredCollapsedFromMemoryRef.current) {
          setCollapsedBlocks(defaultCollapsedForTurn(incoming));
        }
        restoredCollapsedFromMemoryRef.current = false;
      } else if (prevTurn.id !== incoming.id) {
        const snap = captureScrollAnchor(promptScrollRef.current);
        const action = decideTurnSwitchScroll(prevTurn, incoming, snap);
        pendingScrollRef.current = { turnId: incoming.id, action };
        if (action.kind === "jump-to-change") {
          setCollapsedBlocks(prev => {
            if (!prev.has(action.blockId)) return prev;
            const next = new Set(prev);
            next.delete(action.blockId);
            return next;
          });
          flashBlock(action.blockId);
        }
      }
      setSelectedTurn(incoming);
      setSelectedTurnId(incoming.id);
    } else {
      setSelectedTurn(null);
      setSelectedTurnId(null);
    }
    setError(null);
    setNotFoundSessionId(null);
  }, [flashBlock]);

  // Apply queued scroll restoration / context-change jump as soon as the turn renders into the DOM
  useLayoutEffect(() => {
    const pending = pendingScrollRef.current;
    if (!pending || !selectedTurn) return;
    if (pending.turnId !== "*" && pending.turnId !== selectedTurn.id) return;
    pendingScrollRef.current = null;
    const container = promptScrollRef.current;
    if (!container) return;
    applyScrollAction(container, pending.action);
    const raf = window.requestAnimationFrame(() => {
      applyScrollAction(promptScrollRef.current, pending.action);
      persistCurrentSessionView();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [selectedTurn, selectedSessionId, persistCurrentSessionView]);

  // Sync deep-link `#sessions?session=<id>` changes (e.g. jumping from Logs)
  useEffect(() => {
    const onHashChange = () => {
      const target = readSessionIdFromHash();
      if (target && target !== sessionIdRef.current) openSession(target, false);
      if (!target && normalizeHashPath(window.location.hash) === "sessions") closeSession();
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [openSession, closeSession]);

  // A list filter must not hide a selected session's parent or children in the inspector.
  const listQuery = selectedSessionId ? "" : query;
  const listActive = !selectedSessionId && activeOnly;
  useEffect(() => {
    if (settingsBusy) return;
    return pollSessions(async signal => {
      try {
        const data = await fetchSessionList(apiBase, { query: listQuery, activeOnly: listActive, signal });
        if (signal.aborted) return;
        setSettingsState(data.settings);
        setSessions(data.sessions);
        setListError(null);
      } catch (err) {
        if (!signal.aborted) setListError(err instanceof Error ? err.message : String(err));
      }
    }, autoRefresh);
  }, [apiBase, listQuery, listActive, autoRefresh, refresh, settingsBusy]);

  // The detail endpoint already includes the selected turn. A second, uncancelled fetch
  // could replace the new prompt with a late response from another session.
  useEffect(() => {
    if (!selectedSessionId || settingsBusy) return;
    return pollSessions(async signal => {
      try {
        const data = await fetchSessionDetail(apiBase, selectedSessionId, { turnId: pinnedTurnId ?? undefined, signal });
        if (!signal.aborted) applyDetailPayload(data, pinnedTurnId);
      } catch (err) {
        if (signal.aborted) return;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.startsWith("404")) {
          setNotFoundSessionId(selectedSessionId);
          setDetail(null);
          setSelectedTurn(null);
          setSelectedTurnId(null);
          setFollowLatestTurn(true);
          setError(null);
        } else {
          setError(msg);
        }
      }
    }, autoRefresh);
  }, [apiBase, selectedSessionId, pinnedTurnId, autoRefresh, refresh, settingsBusy, applyDetailPayload]);

  // Scroll-spy for center prompt pane -> right-hand outline + debounced scroll-position persistence
  useEffect(() => {
    const container = promptScrollRef.current;
    if (!container || !selectedTurn) return;

    const updateActive = () => {
      const anchors = container.querySelectorAll<HTMLElement>("[data-si-anchor]");
      if (anchors.length === 0) return;
      const topLine = container.getBoundingClientRect().top + 96;
      let current: string | null = anchors[0]!.dataset.siAnchor ?? null;
      for (const el of anchors) {
        const rect = el.getBoundingClientRect();
        if (rect.top <= topLine) {
          current = el.dataset.siAnchor ?? current;
        } else {
          break;
        }
      }
      setActiveAnchorId(current);
    };

    updateActive();
    let raf = 0;
    let saveTimer = 0;
    const onScroll = () => {
      if (!raf) {
        raf = window.requestAnimationFrame(() => {
          raf = 0;
          updateActive();
        });
      }
      if (saveTimer) window.clearTimeout(saveTimer);
      saveTimer = window.setTimeout(() => {
        saveTimer = 0;
        persistCurrentSessionView();
      }, 150);
    };
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      container.removeEventListener("scroll", onScroll);
      if (raf) window.cancelAnimationFrame(raf);
      if (saveTimer) window.clearTimeout(saveTimer);
    };
  }, [selectedTurn, collapsedBlocks, persistCurrentSessionView]);

  const handleSelectTurn = (turnId: string) => {
    if (turnId === selectedTurnId && !error) return;
    if (turnId === selectedTurnId) setRefresh(value => value + 1);
    setFollowLatestTurn(turnId === detail?.turns.at(-1)?.id);
    setSelectedTurnId(turnId);
  };

  const handleToggleBlock = useCallback((blockId: string) => {
    // collapsedRef mirrors the state, so the next set is computed outside the updater.
    const next = new Set(collapsedRef.current);
    if (next.has(blockId)) next.delete(blockId);
    else next.add(blockId);
    collapsedRef.current = next;
    setCollapsedBlocks(next);
    window.requestAnimationFrame(() => { persistCurrentSessionView(); });
  }, [persistCurrentSessionView]);

  const handleJumpToAnchor = useCallback((anchorId: string, parentBlockId?: string) => {
    const expandId = parentBlockId ?? anchorId;
    setCollapsedBlocks(prev => {
      if (!prev.has(expandId)) return prev;
      const next = new Set(prev);
      next.delete(expandId);
      return next;
    });
    setActiveAnchorId(anchorId);
    window.requestAnimationFrame(() => {
      const container = promptScrollRef.current;
      let target: HTMLElement | null;
      try {
        target = container?.querySelector<HTMLElement>(`#${CSS.escape(anchorId)}`) ?? document.getElementById(anchorId);
      } catch {
        target = document.getElementById(anchorId);
      }
      if (!target) return;
      if (container) {
        // Count ancestor scopes so the target lands cleanly below any docked parent sticky rows
        let ancestorScopes = 0;
        let cur = target.parentElement;
        while (cur && cur !== container) {
          if (cur.dataset.siScopeKind) ancestorScopes++;
          cur = cur.parentElement;
        }
        const stickyPad = ancestorScopes * 26 + 8;
        const containerTop = container.getBoundingClientRect().top;
        const targetTop = target.getBoundingClientRect().top;
        const nextTop = Math.max(0, targetTop - containerTop + container.scrollTop - stickyPad);
        container.scrollTo({ top: nextTop, behavior: "smooth" });
      } else {
        target.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    });
  }, []);

  const handleUpdateSettings = async (patch: Partial<SessionInspectorSettings>) => {
    setSettingsBusy(true);
    try {
      const next = await updateSessionSettings(apiBase, patch);
      setSettingsState(next);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSettingsBusy(false);
    }
  };

  const confirmDestructive = async (message: string, confirmLabel: string): Promise<boolean> => {
    if (confirmPendingRef.current) return false;
    confirmPendingRef.current = true;
    confirmControllerRef.current?.abort();
    const controller = new AbortController();
    confirmControllerRef.current = controller;
    try {
      return await confirmAction({
        message,
        confirmLabel,
        tone: "danger",
        signal: controller.signal,
        locale,
      });
    } finally {
      if (confirmControllerRef.current === controller) confirmControllerRef.current = null;
      confirmPendingRef.current = false;
    }
  };

  const handleDeleteSession = async (sessionId: string) => {
    const title = sessions.find(s => s.id === sessionId)?.title ?? sessionId.slice(0, 12);
    const consented = await confirmDestructive(
      copy("sessionsDeleteConfirm", { title }),
      t("sessions.deleteSession"),
    );
    if (!consented) return;
    setSettingsBusy(true);
    try {
      const res = await deleteSessionById(apiBase, sessionId);
      deleteSessionViewState(sessionId);
      setSettingsState(res.settings);
      setSessions(prev => prev.filter(s => s.id !== sessionId));
      if (sessionIdRef.current === sessionId) closeSession(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSettingsBusy(false);
    }
  };

  const handleClearAll = async () => {
    const consented = await confirmDestructive(
      copy("sessionsClearAllConfirm"),
      t("sessions.clearAll"),
    );
    if (!consented) return;
    setSettingsBusy(true);
    try {
      const res = await clearAllSessions(apiBase);
      setClearFailure(null);
      clearSessionViewStates();
      setSettingsState(res.settings);
      setSessions([]);
      closeSession(false);
    } catch (err) {
      setClearFailure({ apiBase, error: err instanceof Error ? err : new Error(String(err)) });
    } finally {
      setSettingsBusy(false);
    }
  };

  const handleToggleSessionsRail = () => {
    const next = !sessionsRailCollapsed;
    setSessionsRailCollapsed(next);
    saveSessionsRailCollapsed(next);
  };

  const captureOn = settingsState?.effectiveEnabled ?? false;

  return (
    <div className={cn("sessions-page flex min-w-0 flex-col gap-4 font-sans text-fg", selectedSessionId && "sessions-page--inspector")}>
      {/* Top Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          {selectedSessionId ? (
            <>
              <button
                type="button"
                className={quietButton}
                onClick={() => closeSession()}
              >
                <IconChevron className="size-3.5 rotate-180" />
                <span>{t("sessions.backToList")}</span>
              </button>
              <div className="flex min-w-0 flex-col">
                <h2 className="m-0 truncate text-[17px] leading-6 font-semibold tracking-[-0.02em]">
                  {detail?.summary.title ?? selectedSessionId.slice(0, 12)}
                </h2>
                {detail && (
                  <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-fg-subtle">
                    <code>{detail.summary.id.slice(0, 12)}</code>
                    {detail.summary.client && detail.summary.client !== "unknown" && (
                      <span>· {detail.summary.client}</span>
                    )}
                    <span>· {t(detail.summary.turnCount === 1 ? "sessions.oneTurn" : "sessions.turnCount", { count: detail.summary.turnCount })}</span>
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="flex flex-col gap-0.5">
              <h2 className="m-0 text-title font-semibold tracking-[-0.025em]">{t("nav.sessions")}</h2>
              <p className="m-0 text-[13px] text-fg-muted">{t("sessions.subtitle")}</p>
            </div>
          )}
        </div>

        {/* Unobtrusive Capture Switch, Auto-Refresh, Formatting & Settings Toggle */}
        <div className="flex flex-wrap items-center gap-2">
          {settingsState && (
            <div className="si-capture-pill">
              <span
                aria-hidden
                className={cn("size-1.5 rounded-full", captureOn ? "bg-success" : "bg-fg-subtle/50")}
              />
              <span className="text-[12.5px] font-medium text-fg">
                {captureOn ? t("sessions.captureOn") : t("sessions.captureOff")}
              </span>
              <Switch
                on={captureOn}
                disabled={settingsBusy || settingsState.envForced}
                label={t("sessions.settingCapture")}
                onClick={() => { void handleUpdateSettings({ enabled: !settingsState.settings.enabled }); }}
              />
            </div>
          )}

          <LiveToggle
            checked={autoRefresh}
            onChange={setAutoRefresh}
            label={t("logs.autoRefresh")}
            title={t("logsV2.liveHint")}
          />

          <button
            type="button"
            className={quietIconButton}
            onClick={() => setRefresh(value => value + 1)}
            aria-label={t("sessions.refresh")}
            title={t("sessions.refresh")}
          >
            <IconRefresh />
          </button>

          <FormattingOptionsMenu options={formatting} onChange={updateFormatting} />

          <button
            type="button"
            className={quietButton}
            aria-expanded={settingsOpen}
            onClick={() => setSettingsOpen(o => !o)}
          >
            <IconFilter />
            <span>{t("sessions.settingsButton")}</span>
          </button>
        </div>
      </div>

      {clearError && <Notice tone="err">{clearError}</Notice>}
      {(error || listError) && <Notice tone="err">{error || listError}</Notice>}

      {notFoundSessionId && (
        <Notice tone="warn">
          {t("sessions.notCapturedNotice", { id: notFoundSessionId })}
        </Notice>
      )}

      {settingsOpen && settingsState && (
        <SessionSettingsPanel
          state={settingsState}
          busy={settingsBusy}
          retryClear={!!clearError}
          onUpdate={patch => { void handleUpdateSettings(patch); }}
          onClearAll={() => { void handleClearAll(); }}
        />
      )}

      {!selectedSessionId ? (
        <SessionList
          sessions={sessions}
          query={query}
          activeOnly={activeOnly}
          captureEnabled={captureOn}
          onQueryChange={setQuery}
          onActiveOnlyChange={setActiveOnly}
          onSelectSession={id => openSession(id)}
          onDeleteSession={id => { void handleDeleteSession(id); }}
          onEnableCapture={() => { void handleUpdateSettings({ enabled: true }); }}
        />
      ) : (
        <div className={cn("si-workspace", sessionsRailCollapsed && "si-workspace--rail-collapsed")}>
          <SessionCompactSidebar
            sessions={sessions}
            selectedSessionId={selectedSessionId}
            collapsed={sessionsRailCollapsed}
            onToggleCollapse={handleToggleSessionsRail}
            onSelectSession={id => openSession(id)}
          />

          {detail && (
            <SessionTurnTree
              session={detail.summary}
              sessions={sessions}
              onSelectSession={openSession}
              turns={detail.turns}
              selectedTurnId={selectedTurn?.id ?? null}
              onSelectTurn={handleSelectTurn}
            />
          )}

          {selectedTurn ? (
            <PromptInspector
              turn={selectedTurn}
              scrollContainerRef={promptScrollRef}
              collapsedBlocks={collapsedBlocks}
              onToggleBlock={handleToggleBlock}
              onJumpToAnchor={handleJumpToAnchor}
              formatting={formatting}
              highlightedBlockId={highlightedBlockId}
            />
          ) : (
            <div className="si-col si-col-main flex items-center justify-center p-10 text-[13px] text-fg-muted">
              {!detail && !error && !notFoundSessionId ? t("common.loading") : t("sessions.selectTurnHint")}
            </div>
          )}

          {selectedTurn && (
            <PromptOutline
              turn={selectedTurn}
              activeAnchorId={activeAnchorId}
              onJumpToAnchor={handleJumpToAnchor}
            />
          )}
        </div>
      )}
    </div>
  );
}
