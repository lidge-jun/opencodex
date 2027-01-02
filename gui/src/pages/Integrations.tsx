import { Fragment, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { navigateHash } from "../hash-routing";
import { canonicalHashPath, type Page } from "../app-routing";
import { useT } from "../i18n/translation-context";
import ClientMark from "../components/ClientMark";
import { INTEGRATION_MARKS } from "../components/integration-marks";
import ApiKeys from "./ApiKeys";
import Claude from "./Claude";
import ClaudeDesktop from "./ClaudeDesktop";
import Grok from "./Grok";
import CursorIntegrationPage from "./integrations/CursorIntegrationPage";
import GatewayClientsPage from "./integrations/GatewayClientsPage";
import IntegrationsOverview from "./integrations/IntegrationsOverview";
import OrcaRoute from "./integrations/OrcaRoute";
import AsideProfilesPage from "./integrations/AsideProfilesPage";
import HermesProfilesPage from "./integrations/HermesProfilesPage";
import LazyCodexRoleModels from "./integrations/LazyCodexRoleModels";
import FileIntegrationPage, {
  type FileIntegrationClientId,
} from "./integrations/FileIntegrationPage";
import { FILE_CLIENTS, TABS, type IntegrationTab } from "./integrations/integration-tabs";
import type { HubItemKind, HubLinkConfirmResultView } from "../hub-api";
import HubWorkspace from "./integrations/hub/HubWorkspace";
import ImportPreviewDialog from "./integrations/hub/ImportPreviewDialog";
import { consumePendingHubImport, subscribeHubImportHandoff } from "./integrations/hub/hub-handoff";
import { isHubItemKind } from "./integrations/hub/hub-target-state";
import { Notice } from "../ui";

const ORCA_ACTIVITY_PAGES = ["usage", "logs"] as const satisfies readonly Page[];

function readHistoryHubState(): { tab: IntegrationTab | null; kind: HubItemKind } {
  const state = typeof window !== "undefined" && window.history?.state && typeof window.history.state === "object"
    ? window.history.state as { integrationsTab?: unknown; hubKind?: unknown }
    : null;
  const tab = state?.integrationsTab === "hub" ? "hub" : null;
  const kind = typeof state?.hubKind === "string" && isHubItemKind(state.hubKind) ? state.hubKind : "mcp";
  return { tab, kind };
}

function writeHistoryHubState(tab: IntegrationTab, kind: HubItemKind): void {
  if (typeof window === "undefined" || !window.history?.replaceState) return;
  const prev = window.history.state && typeof window.history.state === "object"
    ? window.history.state as Record<string, unknown>
    : {};
  const next = { ...prev, integrationsTab: tab === "hub" ? "hub" : undefined, hubKind: kind };
  window.history.replaceState(next, "");
}

function readIntegrationTab(hash = window.location.hash): IntegrationTab {
  // Read the destination, not a legacy spelling the route hook is about to replace.
  const raw = canonicalHashPath(hash);
  // Claude Desktop keeps #claude/desktop; the rest of #claude/* is the Claude tab, whose
  // sub-tab is Claude's own business.
  if (raw === "claude/desktop") return "claudeDesktop";
  if (raw === "claude" || raw.startsWith("claude/")) return "claude";
  if (raw === "integrations" && readHistoryHubState().tab === "hub") return "hub";
  const match = TABS.find(tab => tab.hash === raw);
  return match?.id ?? "overview";
}

function tabDomId(tab: IntegrationTab): string {
  return `integrations-tab-${tab}`;
}

function panelDomId(tab: IntegrationTab): string {
  return `integrations-panel-${tab}`;
}

// Page-level tabs have no client behind them, so they stay text-only rather than borrowing a client mark.
function tabMark(tab: IntegrationTab): string | null {
  if (tab === "overview" || tab === "keys" || tab === "hub") return null;
  return INTEGRATION_MARKS[tab] ?? null;
}

function IntegrationPanelBody({
  id,
  apiBase,
  active,
  hubKind,
  hubRefreshNonce,
  importNotice,
  onOpenOverviewLink,
  onSelectTab,
  onHubKindChange,
  onOpenImport,
}: {
  readonly id: IntegrationTab;
  readonly apiBase: string;
  readonly active: boolean;
  readonly hubKind: HubItemKind;
  readonly hubRefreshNonce: number;
  readonly importNotice: string | null;
  readonly onOpenOverviewLink: (hash: string) => void;
  readonly onSelectTab: (next: IntegrationTab, moveFocus: boolean) => void;
  readonly onHubKindChange: (next: HubItemKind) => void;
  readonly onOpenImport: () => void;
}) {
  const t = useT();
  if (id === "overview") return <IntegrationsOverview apiBase={apiBase} active={active} onOpen={onOpenOverviewLink} />;
  if (id === "keys") return <ApiKeys apiBase={apiBase} active={active} />;
  if (id === "hub") {
    return (
      <div className="flex flex-col gap-3">
        <div role="status" aria-live="polite" aria-atomic="true">
          {importNotice && <Notice tone="ok">{importNotice}</Notice>}
        </div>
        <HubWorkspace
          apiBase={apiBase}
          active={active}
          kind={hubKind}
          refreshNonce={hubRefreshNonce}
          onKindChange={onHubKindChange}
          onOpenImport={onOpenImport}
        />
      </div>
    );
  }
  if (id === "codex") {
    return (
      <section className="integration-native-page" aria-labelledby="codex-integration-title">
        <h3 id="codex-integration-title">{t("integrations.codex.title")}</h3>
        <p>{t("integrations.codex.body")}</p>
        <button type="button" className="btn btn-ghost" onClick={() => navigateHash("startup")}>
          {t("integrations.codex.openService")}
        </button>
      </section>
    );
  }
  if (id === "orca") {
    return (
      <section className="integration-native-page" aria-labelledby="orca-integration-title">
        <h3 id="orca-integration-title">{t("integrations.tab.orca")}</h3>
        <OrcaRoute apiBase={apiBase} active={active} />
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn btn-ghost" onClick={() => onSelectTab("codex", true)}>
            {t("integrations.tab.codex")}
          </button>
          {ORCA_ACTIVITY_PAGES.map(page => (
            <a key={page} className="btn btn-ghost" href={`#${page}`}>{t(`nav.${page}`)}</a>
          ))}
        </div>
      </section>
    );
  }
  if (id === "grok") return <Grok apiBase={apiBase} active={active} />;
  if (id === "claude") return <Claude apiBase={apiBase} active={active} embedded />;
  if (id === "claudeDesktop") {
    return (
      <div className="claude-page claude-page--embedded">
        <ClaudeDesktop key={apiBase} apiBase={apiBase} active={active} />
      </div>
    );
  }
  if (id === "cursor") return <CursorIntegrationPage apiBase={apiBase} active={active} />;
  if (id === "antigravity") return <GatewayClientsPage apiBase={apiBase} active={active} />;
  if (!FILE_CLIENTS.has(id as FileIntegrationClientId)) return null;
  const body = id === "aside"
    ? <AsideProfilesPage apiBase={apiBase} active={active} />
    : id === "hermes"
      ? <HermesProfilesPage apiBase={apiBase} active={active} />
      : <FileIntegrationPage apiBase={apiBase} client={id as FileIntegrationClientId} active={active} />;
  return id === "omo" ? <>{body}<LazyCodexRoleModels apiBase={apiBase} active={active} /></> : body;
}

export default function Integrations({ apiBase, machineApiBase = apiBase, connected = false }: { apiBase: string; machineApiBase?: string; connected?: boolean }) {
  const t = useT();
  const [tab, setTab] = useState<IntegrationTab>(readIntegrationTab);
  const [hubKind, setHubKind] = useState<HubItemKind>(() => readHistoryHubState().kind);
  const hubKindRef = useRef<HubItemKind>(hubKind);
  const [hubRefreshNonce, setHubRefreshNonce] = useState(0);
  const [importModal, setImportModal] = useState<{ open: boolean; initialLink: string | null }>({
    open: false,
    initialLink: null,
  });
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [mounted, setMounted] = useState<ReadonlySet<IntegrationTab>>(
    () => new Set([readIntegrationTab()]),
  );
  const tabRefs = useRef<Map<IntegrationTab, HTMLButtonElement> | null>(null);
  const [machineClients, setMachineClients] = useState<string[]>([]);
  const [machineSyncing, setMachineSyncing] = useState(false);
  if (tabRefs.current === null) tabRefs.current = new Map();

  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    void fetch(`${machineApiBase}/api/machine/clients`, { signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then((value: { selectedClients?: unknown } | null) => {
        if (!controller.signal.aborted && Array.isArray(value?.selectedClients)) {
          setMachineClients(value.selectedClients.filter((item): item is string => typeof item === "string"));
        }
      }).catch(() => {});
    return () => controller.abort();
  }, [connected, machineApiBase]);

  const syncMachine = async () => {
    setMachineSyncing(true);
    try {
      await fetch(`${machineApiBase}/api/machine/sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
    } finally { setMachineSyncing(false); }
  };

  const activateTab = (next: IntegrationTab) => {
    setTab(next);
    setMounted(current => (current.has(next) ? current : new Set([...current, next])));
  };

  useEffect(() => {
    const syncFromHash = () => {
      setHubKind(readHistoryHubState().kind);
      activateTab(readIntegrationTab());
    };
    window.addEventListener("hashchange", syncFromHash);
    window.addEventListener("popstate", syncFromHash);
    return () => {
      window.removeEventListener("hashchange", syncFromHash);
      window.removeEventListener("popstate", syncFromHash);
    };
  }, []);

  useEffect(() => {
    hubKindRef.current = hubKind;
  }, [hubKind]);

  useEffect(() => {
    const openHandoff = (link: string) => {
      writeHistoryHubState("hub", hubKindRef.current);
      navigateHash("integrations");
      writeHistoryHubState("hub", hubKindRef.current);
      activateTab("hub");
      setImportModal({ open: true, initialLink: link });
    };
    const timer = window.setTimeout(() => {
      const pendingLink = consumePendingHubImport();
      if (pendingLink) openHandoff(pendingLink);
    }, 0);
    const unsubscribe = subscribeHubImportHandoff(openHandoff);
    return () => {
      window.clearTimeout(timer);
      unsubscribe();
    };
  }, []);

  const selectTab = (next: IntegrationTab, moveFocus: boolean) => {
    const definition = TABS.find(candidate => candidate.id === next);
    if (!definition) return;
    writeHistoryHubState(next, hubKindRef.current);
    navigateHash(definition.hash);
    writeHistoryHubState(next, hubKindRef.current);
    activateTab(next);
    if (moveFocus) {
      window.requestAnimationFrame(() => {
        tabRefs.current!.get(next)?.focus({ preventScroll: true });
      });
    }
  };

  const handleHubKindChange = (nextKind: HubItemKind) => {
    setHubKind(nextKind);
    writeHistoryHubState("hub", nextKind);
  };

  const handleImportConfirmed = (result: HubLinkConfirmResultView) => {
    setImportNotice(t("clientHubImport.successSummary", {
      imported: String(result.importedCount),
      updated: String(result.updatedCount),
      skipped: String(result.skippedCount),
    }));
    setHubRefreshNonce(prev => prev + 1);
  };

  const openOverviewLink = (hash: string) => {
    const target = TABS.find(candidate => candidate.hash === hash);
    if (target) selectTab(target.id, true);
    else navigateHash(hash);
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const index = TABS.findIndex(candidate => candidate.id === tab);
    let nextIndex: number | null = null;
    if (event.key === "ArrowLeft") nextIndex = (index - 1 + TABS.length) % TABS.length;
    else if (event.key === "ArrowRight") nextIndex = (index + 1) % TABS.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = TABS.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    selectTab(TABS[nextIndex].id, true);
  };

  return (
    <section className="integrations-page">
      <div className="page-head">
        <h2>{t("nav.connect")}</h2>
      </div>
      <p className="page-sub">{t("connectV2.subtitle")}</p>
      {connected && (
        <section className="notice" aria-label={t("connection.clients.title")}>
          <strong>{t("connection.clients.title")}</strong>
          <span>{machineClients.length > 0 ? machineClients.join(", ") : t("connection.clients.none")}</span>
          <button type="button" className="btn btn-ghost btn-sm" disabled={machineSyncing} onClick={() => void syncMachine()}>{t(machineSyncing ? "connection.clients.syncing" : "connection.clients.sync")}</button>
        </section>
      )}

      <div className="page-tabs connect-tabs" role="tablist" aria-label={t("integrations.tabsLabel")}>
        {TABS.map(definition => (
          <Fragment key={definition.id}>
          <button
            ref={node => {
              if (node) tabRefs.current!.set(definition.id, node);
              else tabRefs.current!.delete(definition.id);
            }}
            type="button"
            role="tab"
            id={tabDomId(definition.id)}
            aria-selected={tab === definition.id}
            aria-controls={panelDomId(definition.id)}
            tabIndex={tab === definition.id ? 0 : -1}
            className={`page-tab${tab === definition.id ? " page-tab--active" : ""}`}
            onClick={() => selectTab(definition.id, true)}
            onKeyDown={handleTabKeyDown}
          >
            {definition.id !== "overview" && definition.id !== "keys" && definition.id !== "hub" && (
              <ClientMark src={tabMark(definition.id)} label={t(definition.labelKey)} size={14} />
            )}
            {t(definition.labelKey)}
          </button>
          {/* The page-level tabs come first; a hairline sets them apart from the apps. */}
          {definition.id === "hub" && <span className="connect-tabs-divider" role="presentation" />}
          </Fragment>
        ))}
      </div>

      {TABS.map(definition => {
        if (!mounted.has(definition.id)) return null;
        const active = tab === definition.id;
        return (
          <div
            key={definition.id}
            role="tabpanel"
            id={panelDomId(definition.id)}
            aria-labelledby={tabDomId(definition.id)}
            hidden={!active}
          >
            <IntegrationPanelBody
              id={definition.id}
              apiBase={apiBase}
              active={active}
              hubKind={hubKind}
              hubRefreshNonce={hubRefreshNonce}
              importNotice={importNotice}
              onOpenOverviewLink={openOverviewLink}
              onSelectTab={selectTab}
              onHubKindChange={handleHubKindChange}
              onOpenImport={() => setImportModal({ open: true, initialLink: null })}
            />
          </div>
        );
      })}
      {importModal.open && (
        <ImportPreviewDialog
          apiBase={apiBase}
          initialLink={importModal.initialLink}
          onConfirmed={handleImportConfirmed}
          onClose={() => setImportModal({ open: false, initialLink: null })}
        />
      )}
    </section>
  );
}
