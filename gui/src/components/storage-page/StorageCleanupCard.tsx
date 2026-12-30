import { useRef, useState, type KeyboardEvent } from "react";
import type { Locale, TFn } from "../../i18n/translation-context";
import { ArchivedCleanupPanel } from "./ArchivedCleanupPanel";
import { AutoCleanupPolicyPanel } from "./AutoCleanupPolicyPanel";
import { QuarantineTrashPanel } from "./QuarantineTrashPanel";
import type { TrashEntry } from "./storage-cleanup-types";

type StorageCleanupTab = "policy" | "quarantine";

export function StorageCleanupCard({
  apiBase,
  locale,
  t,
  archivedCount,
  showQuarantine,
  trashReloadToken,
  onDone,
  onTrashEntriesChange,
}: {
  apiBase: string;
  locale: Locale;
  t: TFn;
  archivedCount: number;
  showQuarantine: boolean;
  trashReloadToken: number;
  onDone: () => void;
  onTrashEntriesChange: (entries: TrashEntry[]) => void;
}) {
  const [tab, setTab] = useState<StorageCleanupTab>("policy");
  const policyTabRef = useRef<HTMLButtonElement>(null);
  const quarantineTabRef = useRef<HTMLButtonElement>(null);
  const tabs: Array<{ id: StorageCleanupTab; label: string; ref: typeof policyTabRef }> = [
    { id: "policy", label: t("storage.cleanupCard.tab.policy"), ref: policyTabRef },
    { id: "quarantine", label: t("storage.cleanupCard.tab.quarantine"), ref: quarantineTabRef },
  ];

  const selectTab = (next: StorageCleanupTab) => {
    setTab(next);
    window.requestAnimationFrame(() => (next === "policy" ? policyTabRef : quarantineTabRef).current?.focus());
  };

  const handleTabKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      selectTab(tab === "policy" ? "quarantine" : "policy");
    } else if (event.key === "Home") {
      event.preventDefault();
      selectTab("policy");
    } else if (event.key === "End") {
      event.preventDefault();
      selectTab("quarantine");
    }
  };

  return (
    <section className="panel storage-cleanup-card" aria-labelledby="storage-cleanup-card-title">
      <div className="page-tabs storage-cleanup-card__tabs" role="tablist" aria-label={t("storage.cleanupCard.tabs")}>
        {tabs.map(({ id, label, ref }) => (
          <button
            key={id}
            type="button"
            role="tab"
            ref={ref}
            id={`storage-cleanup-tab-${id}`}
            aria-selected={tab === id}
            aria-controls={`storage-cleanup-panel-${id}`}
            tabIndex={tab === id ? 0 : -1}
            className={`page-tab${tab === id ? " page-tab--active" : ""}`}
            onKeyDown={handleTabKey}
            onClick={() => selectTab(id)}
          >
            {label}
          </button>
        ))}
      </div>
      <h3 id="storage-cleanup-card-title" className="panel-title">{t("storage.cleanupCard.title")}</h3>

      <div className="storage-cleanup-card__stack">
        <div
          id="storage-cleanup-panel-policy"
          role="tabpanel"
          aria-labelledby="storage-cleanup-tab-policy"
          className="storage-cleanup-card__body storage-cleanup-policy-split"
          data-active={tab === "policy" ? "true" : "false"}
          aria-hidden={tab !== "policy"}
          {...(tab !== "policy" ? { inert: true } : {})}
        >
          <AutoCleanupPolicyPanel apiBase={apiBase} locale={locale} t={t} onDone={onDone} />
          <aside className="storage-cleanup-manual" aria-labelledby="storage-cleanup-manual-title">
            <h4 id="storage-cleanup-manual-title" className="storage-cleanup-manual__title">{t("storage.cleanup.title")}</h4>
            {archivedCount > 0
              ? <ArchivedCleanupPanel apiBase={apiBase} locale={locale} t={t} onDone={onDone} />
              : <p className="muted storage-manual-panel__status">{t("storage.cleanup.noArchives")}</p>}
          </aside>
        </div>

        <div
          id="storage-cleanup-panel-quarantine"
          role="tabpanel"
          aria-labelledby="storage-cleanup-tab-quarantine"
          className="storage-cleanup-card__body"
          data-active={tab === "quarantine" ? "true" : "false"}
          aria-hidden={tab !== "quarantine"}
          {...(tab !== "quarantine" ? { inert: true } : {})}
        >
          {showQuarantine ? (
            <QuarantineTrashPanel
              apiBase={apiBase}
              locale={locale}
              t={t}
              onDone={onDone}
              reloadToken={trashReloadToken}
              onEntriesChange={onTrashEntriesChange}
            />
          ) : (
            <p className="muted storage-manual-panel__status">{t("storage.trash.empty")}</p>
          )}
        </div>
      </div>
    </section>
  );
}
