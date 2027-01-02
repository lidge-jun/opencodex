import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { RetryNotice } from "../../../components/shared/FeedbackBanner";
import { Button } from "../../../components/ui-v2/button";
import {
  HubApiError,
  listHubItemsApi,
  shareHubItemApi,
  type HubApplyResultView,
  type HubImportResultView,
  type HubItemKind,
  type HubItemView,
} from "../../../hub-api";
import { IconDownload, IconRefresh, IconSearch } from "../../../icons";
import { useT, type TKey } from "../../../i18n/translation-context";
import { Notice, type NoticeTone } from "../../../ui";
import HubDeleteDialog from "./HubDeleteDialog";
import HubDiscoverDialog from "./HubDiscoverDialog";
import HubItemCard from "./HubItemCard";
import HubPlanConfirmDialog from "./HubPlanConfirmDialog";
import { HubTargetStateBadge } from "./HubTargetStateBadge";
import { HUB_KINDS, HUB_TARGET_STATE_ORDER } from "./hub-target-state";

const KIND_LABELS: Record<HubItemKind, TKey> = {
  mcp: "clientHub.kindMcp",
  skill: "clientHub.kindSkill",
  prompt: "clientHub.kindPrompt",
};

async function writeClipboardText(value: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    await navigator.clipboard.writeText(value);
    return true;
  }
  return false;
}

function HubKindTabs({
  kind,
  items,
  onKindChange,
}: {
  readonly kind: HubItemKind;
  readonly items: readonly HubItemView[];
  readonly onKindChange: (next: HubItemKind) => void;
}) {
  const t = useT();
  const tabRefs = useRef<Map<HubItemKind, HTMLButtonElement>>(new Map());

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const idx = HUB_KINDS.indexOf(kind);
    let nextIdx: number | null = null;
    if (event.key === "ArrowLeft") nextIdx = (idx - 1 + HUB_KINDS.length) % HUB_KINDS.length;
    else if (event.key === "ArrowRight") nextIdx = (idx + 1) % HUB_KINDS.length;
    else if (event.key === "Home") nextIdx = 0;
    else if (event.key === "End") nextIdx = HUB_KINDS.length - 1;
    if (nextIdx === null) return;
    event.preventDefault();
    const nextKind = HUB_KINDS[nextIdx]!;
    onKindChange(nextKind);
    tabRefs.current.get(nextKind)?.focus();
  };

  return (
    <div
      className="inline-flex w-fit flex-wrap items-center gap-1 rounded-[10px] bg-surface p-1 ring-1 ring-inset ring-line"
      role="tablist"
      aria-label={t("clientHub.kindTabsLabel")}
    >
      {HUB_KINDS.map(candidate => {
        const selected = kind === candidate;
        const count = items.filter(entry => entry.kind === candidate).length;
        return (
          <button
            key={candidate}
            ref={node => {
              if (node) tabRefs.current.set(candidate, node);
              else tabRefs.current.delete(candidate);
            }}
            type="button"
            role="tab"
            id={`hub-kind-tab-${candidate}`}
            aria-selected={selected}
            aria-controls={`hub-kind-panel-${candidate}`}
            tabIndex={selected ? 0 : -1}
            className={selected
              ? "inline-flex min-h-[var(--ocx-control-h-sm)] cursor-pointer items-center gap-1.5 rounded-[8px] bg-raised px-3 text-[13px] font-medium text-fg shadow-sm ring-1 ring-inset ring-line focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-highlight"
              : "inline-flex min-h-[var(--ocx-control-h-sm)] cursor-pointer items-center gap-1.5 rounded-[8px] px-3 text-[13px] font-medium text-fg-muted hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-highlight"}
            onClick={() => onKindChange(candidate)}
            onKeyDown={handleTabKeyDown}
          >
            <span>{t(KIND_LABELS[candidate])}</span>
            <span className="rounded-full bg-surface-2 px-1.5 py-0.5 text-[11px] tabular-nums text-fg-subtle">
              {count}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export default function HubWorkspace({
  apiBase,
  active,
  kind,
  refreshNonce = 0,
  onKindChange,
  onOpenImport,
}: {
  readonly apiBase: string;
  readonly active: boolean;
  readonly kind: HubItemKind;
  readonly refreshNonce?: number;
  readonly onKindChange: (next: HubItemKind) => void;
  readonly onOpenImport: () => void;
}) {
  const t = useT();
  const headingId = useId();
  const abortRef = useRef<AbortController | null>(null);
  const shareAbortRef = useRef<AbortController | null>(null);
  const shareGenRef = useRef(0);
  const mountedRef = useRef(true);

  const [items, setItems] = useState<HubItemView[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: NoticeTone; text: string } | null>(null);
  const [sharingId, setSharingId] = useState<string | null>(null);
  const [planTarget, setPlanTarget] = useState<{ item: HubItemView; desiredEnabled: boolean } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<HubItemView | null>(null);
  const [discoverOpen, setDiscoverOpen] = useState(false);

  const reloadItems = useCallback(async () => {
    const controller = new AbortController();
    abortRef.current?.abort();
    abortRef.current = controller;
    setLoading(true);
    setLoadError(null);
    try {
      const next = await listHubItemsApi(apiBase, { signal: controller.signal });
      if (!controller.signal.aborted) setItems(next);
    } catch (error) {
      if (controller.signal.aborted) return;
      setLoadError(error instanceof HubApiError ? error.message : t("clientHub.loadError"));
    } finally {
      if (!controller.signal.aborted) {
        abortRef.current = null;
        setLoading(false);
      }
    }
  }, [apiBase, t]);

  useEffect(() => {
    if (!active) return;
    const timer = window.setTimeout(() => { void reloadItems(); }, 0);
    return () => {
      window.clearTimeout(timer);
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [active, refreshNonce, reloadItems]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      shareGenRef.current += 1;
      shareAbortRef.current?.abort();
      shareAbortRef.current = null;
    };
  }, []);

  const handleShare = async (item: HubItemView) => {
    if (sharingId !== null) return;
    const controller = new AbortController();
    const generation = shareGenRef.current + 1;
    shareGenRef.current = generation;
    shareAbortRef.current?.abort();
    shareAbortRef.current = controller;
    setSharingId(item.id);
    setFeedback(null);
    try {
      const exported = await shareHubItemApi(apiBase, item.id, controller.signal);
      if (controller.signal.aborted || !mountedRef.current || generation !== shareGenRef.current) return;
      const copied = await writeClipboardText(exported.link);
      if (!mountedRef.current || generation !== shareGenRef.current) return;
      if (!copied) {
        setFeedback({ tone: "err", text: t("clientHub.shareFailed") });
      } else if (exported.strippedSecretCount > 0) {
        setFeedback({
          tone: "ok",
          text: t("clientHub.shareCopiedStripped", { name: item.name, count: String(exported.strippedSecretCount) }),
        });
      } else {
        setFeedback({ tone: "ok", text: t("clientHub.shareCopied", { name: item.name }) });
      }
    } catch (error) {
      if (controller.signal.aborted || !mountedRef.current || generation !== shareGenRef.current) return;
      setFeedback({ tone: "err", text: error instanceof HubApiError ? error.message : t("clientHub.shareFailed") });
    } finally {
      if (mountedRef.current && generation === shareGenRef.current) {
        shareAbortRef.current = null;
        setSharingId(null);
      }
    }
  };

  const handlePlanApplied = (result: HubApplyResultView) => {
    setFeedback({
      tone: "ok",
      text: t("clientHubPlan.appliedSuccess", {
        executed: String(result.executed.length),
        skipped: String(result.skipped.length),
      }),
    });
    void reloadItems();
  };

  const handleDiscoveredImport = (result: HubImportResultView) => {
    setFeedback({
      tone: "ok",
      text: t("clientHubPlan.discoverSuccess", {
        imported: String(result.importedCount),
        updated: String(result.updatedCount),
        skipped: String(result.skippedCount),
      }),
    });
    void reloadItems();
  };

  const handleDeleted = (deletedItem: HubItemView) => {
    setFeedback({ tone: "ok", text: t("clientHub.deleteSuccess", { name: deletedItem.name }) });
    void reloadItems();
  };

  const filteredItems = items.filter(entry => entry.kind === kind);

  return (
    <section className="ui-v2 flex min-w-0 flex-col gap-4" aria-labelledby={headingId}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h3 id={headingId} className="m-0 text-base font-semibold text-fg">{t("clientHub.heading")}</h3>
          <p className="m-0 mt-1 text-[13px] leading-5 text-fg-muted">{t("clientHub.subtitle")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" size="sm" onClick={onOpenImport}>
            <IconDownload aria-hidden="true" />
            <span>{t("clientHub.actionImportLink")}</span>
          </Button>
          <Button variant="outline" size="sm" onClick={() => setDiscoverOpen(true)}>
            <IconSearch aria-hidden="true" />
            <span>{t("clientHub.actionDiscover")}</span>
          </Button>
          <Button variant="ghost" size="sm" aria-label={t("clientHub.actionRefresh")} onClick={() => void reloadItems()} disabled={loading}>
            <IconRefresh aria-hidden="true" />
            <span>{t("clientHub.actionRefresh")}</span>
          </Button>
        </div>
      </div>

      <div className="flex flex-col gap-2 rounded-[12px] bg-surface p-3.5 ring-1 ring-inset ring-line">
        <p className="m-0 text-xs leading-5 text-fg-muted">{t("clientHub.stateSeparationNotice")}</p>
        <div className="flex flex-wrap items-center gap-1.5">
          {HUB_TARGET_STATE_ORDER.map(state => <HubTargetStateBadge key={state} state={state} />)}
        </div>
      </div>

      <HubKindTabs kind={kind} items={items} onKindChange={onKindChange} />

      <div role="status" aria-live="polite" aria-atomic="true">
        {feedback && <Notice tone={feedback.tone}>{feedback.text}</Notice>}
      </div>

      <div role="tabpanel" id={`hub-kind-panel-${kind}`} aria-labelledby={`hub-kind-tab-${kind}`} className="flex min-w-0 flex-col gap-3">
        {loading && <p className="m-0 text-[13px] text-fg-muted" role="status">{t("clientHub.loading")}</p>}
        {!loading && loadError && <RetryNotice message={loadError} onRetry={() => void reloadItems()} />}
        {!loading && !loadError && filteredItems.length === 0 && (
          <div className="flex flex-col items-start gap-2 rounded-[12px] bg-surface p-5 ring-1 ring-inset ring-line">
            <h4 className="m-0 text-[14px] font-semibold text-fg">{t("clientHub.emptyTitle")}</h4>
            <p className="m-0 text-[13px] text-fg-muted">{t("clientHub.emptyBody")}</p>
            <div className="mt-1 flex flex-wrap gap-2">
              <Button variant="primary" size="sm" onClick={onOpenImport}>{t("clientHub.actionImportLink")}</Button>
              <Button variant="outline" size="sm" onClick={() => setDiscoverOpen(true)}>{t("clientHub.actionDiscover")}</Button>
            </div>
          </div>
        )}
        {!loading && !loadError && filteredItems.length > 0 && (
          <div className="grid grid-cols-1 gap-3">
            {filteredItems.map(item => (
              <HubItemCard
                key={item.id}
                item={item}
                sharing={sharingId !== null}
                onPlanToggle={(targetItem, desiredEnabled) => setPlanTarget({ item: targetItem, desiredEnabled })}
                onShare={targetItem => void handleShare(targetItem)}
                onDelete={targetItem => setDeleteTarget(targetItem)}
              />
            ))}
          </div>
        )}
      </div>

      {planTarget && (
        <HubPlanConfirmDialog
          apiBase={apiBase}
          item={planTarget.item}
          desiredEnabled={planTarget.desiredEnabled}
          onApplied={handlePlanApplied}
          onClose={() => setPlanTarget(null)}
        />
      )}
      {deleteTarget && (
        <HubDeleteDialog
          apiBase={apiBase}
          item={deleteTarget}
          onDeleted={handleDeleted}
          onClose={() => setDeleteTarget(null)}
        />
      )}
      {discoverOpen && (
        <HubDiscoverDialog
          apiBase={apiBase}
          onImported={handleDiscoveredImport}
          onClose={() => setDiscoverOpen(false)}
        />
      )}
    </section>
  );
}
