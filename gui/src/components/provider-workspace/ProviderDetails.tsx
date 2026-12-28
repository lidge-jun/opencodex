/**
 * ProviderDetails — the detail header + tab shell (WP090+091). Owns tab state
 * and composes the Overview/Models/Usage/Settings panels.
 */
import { useCallback, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n/shared";
import type { WorkspaceItem } from "../../provider-workspace/catalog";
import { formatProviderDisplayName } from "../../provider-icons";
import { isAccountProvider, isFreeProvider } from "../../provider-workspace/catalog";
import { isLocalProvider } from "../../provider-workspace/kind";
import { oauthAccountDisplayLabel, providerAuthSurface } from "../../provider-workspace/auth";
import { ProviderIcon } from "./ProviderRail";
import { Switch } from "../../ui";
import { IconChevron, IconTrash } from "../../icons";
import ProviderOverview from "./ProviderOverview";
import { useProviderProbeState } from "./use-provider-probe-state";
import type { CatalogPreset } from "../provider-catalog/provider-presets";
import type { ModelRow } from "../../pages/models-shared";
import ProviderModels from "./ProviderModels";
import type { ProviderModelVisibility } from "../../provider-workspace/use-provider-model-visibility";
import ProviderUsage from "./ProviderUsage";
import AgyAccounts from "./AgyAccounts";
import ProviderAuthPanel from "./ProviderAuthPanel";
import type { CodexAccountPoolController } from "../../hooks/useCodexAccountPool";
import ProviderSettings from "./ProviderSettings";
import type { ProviderDeepLinkFocus } from "../../protocol-deep-links";
import { UnsavedLeaveDialog } from "./ProviderDialogs";
import type { ProviderQuotaReportView } from "../../provider-workspace/report";
import type { AccountLoadState, ProviderModelUsageRow, ProviderUsageTotals, OAuthAccountRow, ApiKeyRow, LoginHint, ProviderAuthHandlers, ProviderUpdatePatch, ProviderUpdateResult, ProviderUpdateCallback } from "./types";
import { createProviderDraftStore, providerDraftTargetLabel, type ProviderDraftStore } from "../../provider-workspace/target-drafts";
import { useRenderTargetCapture } from "../../use-render-target-capture";
import { oauthCredentialSlot } from "../../../../src/oauth/credential-siblings";

type Tab = "overview" | "models" | "usage" | "accounts" | "settings";

export default function ProviderDetails({
  item,
  preset,
  usageTotals,
  modelUsage,
  quotaReport,
  availableModels,
  hasLiveModels,
  selectedModels,
  modelRows,
  modelRevision,
  modelRowsReady,
  onOpenModels,
  onOpenConnect,
  onCreateJevAuto,
  modelsLoading,
  modelsLoadFailed,
  onRetryModels,
  modelVisibility,
  oauthEmail,
  onDeselect,
  apiBase,
  oauth,
  accounts,
  accountLoadState,
  accountsFocusToken = 0,
  accountsFocusProvider = null,
  accountsFocusAdd = false,
  settingsFocusToken = 0,
  settingsFocusProvider = null,
  settingsFocusField = null,
  switchingAccountId,
  pausingAccountId,
  keys,
  busyProvider,
  loginHint,
  loginCapture,
  authHandlers,
  onCodexActiveNeedsReauthChange,
  codexController,
  onUpdateProvider,
  targetKey,
  targetLabel,
  draftStore,
  isDefault,
  onRemoveProvider,
  onSetDisabled,
  onSetDefault,
  onRefreshQuota,
}: {
  item: WorkspaceItem;
  preset?: CatalogPreset;
  usageTotals?: ProviderUsageTotals;
  modelUsage?: ProviderModelUsageRow[];
  quotaReport?: ProviderQuotaReportView;
  availableModels: string[];
  /** Server-reported live-catalog provenance; see filterModels(). */
  hasLiveModels: boolean;
  selectedModels: string[];
  modelRows: ModelRow[] | null;
  modelRevision: string;
  modelRowsReady: boolean;
  onOpenModels: () => void;
  onOpenConnect?: () => void;
  onCreateJevAuto?: () => void;
  modelsLoading?: boolean;
  modelsLoadFailed?: boolean;
  onRetryModels?: () => void;
  modelVisibility?: ProviderModelVisibility;
  oauthEmail?: string;
  onDeselect: () => void;
  apiBase: string;
  oauth?: { loggedIn: boolean; email?: string; error?: string; needsReauth?: boolean };
  accounts?: OAuthAccountRow[];
  accountLoadState?: AccountLoadState;
  /** When this token increases for accountsFocusProvider, switch to the Accounts tab. */
  accountsFocusToken?: number;
  /** Provider that owns the current accountsFocusToken; other providers ignore it. */
  accountsFocusProvider?: string | null;
  /** The same request also asks for the add-account field (Antigravity CLI accounts). */
  accountsFocusAdd?: boolean;
  /** When this token increases for settingsFocusProvider, switch to the Settings tab (deep link). */
  settingsFocusToken?: number;
  settingsFocusProvider?: string | null;
  /** The Settings field the same deep link asks to focus (the Codex account mode, #8501). */
  settingsFocusField?: ProviderDeepLinkFocus | null;
  switchingAccountId?: string | null;
  pausingAccountId?: string | null;
  keys?: ApiKeyRow[];
  busyProvider?: string | null;
  loginHint?: LoginHint | null;
  loginCapture?: import("../../api").ApiTargetCapture;
  authHandlers?: ProviderAuthHandlers;
  onCodexActiveNeedsReauthChange?: (needs: boolean) => void;
  /** Shared Codex account state owned by Providers (WP3). */
  codexController?: CodexAccountPoolController;
  onUpdateProvider?: ProviderUpdateCallback;
  /** Dashboard server identity; provider names are only unique within one target. */
  targetKey?: string;
  /** Nonsecret logical target label; never the machine key id. */
  targetLabel?: string;
  /** Page-owned in-memory drafts, scoped by target and provider. */
  draftStore?: ProviderDraftStore;
  isDefault?: boolean;
  onRemoveProvider?: (name: string) => void;
  onSetDisabled?: (name: string, disabled: boolean) => void;
  onSetDefault?: (name: string) => void;
  /** Force a fresh quota read for this provider; resolves with whether it succeeded. */
  onRefreshQuota?: () => Promise<boolean>;
}) {
  const t = useT();
  // A shared-login row (Kimi (Responses)) signs in through its owner: its busy state is the owner's.
  const loginOwner = oauthCredentialSlot(item.name);
  const settingsTargetKey = targetKey ?? "";
  const settingsTargetLabel = targetLabel ?? providerDraftTargetLabel(settingsTargetKey);
  const localDraftStore = useMemo(() => draftStore ?? createProviderDraftStore(), [draftStore]);
  const [tab, setTab] = useState<Tab>("overview");
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [pendingLeave, setPendingLeave] = useState<{ next: Tab | "deselect"; targetKey: string } | null>(null);
  const [leaveSaving, setLeaveSaving] = useState(false);
  const settingsSaveRef = useRef<(() => Promise<boolean>) | null>(null);
  const settingsDiscardRef = useRef<(() => void) | null>(null);
  const registerSettingsDiscard = useCallback((discard: (() => void) | null) => {
    settingsDiscardRef.current = discard;
  }, []);
  // A leave confirmation belongs to the target that opened it. Close it when the
  // logical target changes so its Discard/Save cannot act on the new target.
  const [leaveTarget, setLeaveTarget] = useState(settingsTargetKey);
  if (leaveTarget !== settingsTargetKey) {
    setLeaveTarget(settingsTargetKey);
    setPendingLeave(null);
  }
  // Seed 0 so a mount-time token from revealProviderAccounts stays pending until
  // authSurface exists; seeding with the prop would treat it as already seen.
  const [seenAccountsFocusToken, setSeenAccountsFocusToken] = useState(0);
  const [seenSettingsFocusToken, setSeenSettingsFocusToken] = useState(0);
  // Pending until ProviderSettings has focused the control, so reopening Settings later does not
  // pull focus back to it.
  const [accountModeFocusToken, setAccountModeFocusToken] = useState(0);
  const [addAccountFocusToken, setAddAccountFocusToken] = useState(0);
  const [mutationRevision, setMutationRevision] = useState(0);
  const registerSettingsSave = useCallback((save: (() => Promise<boolean>) | null) => {
    settingsSaveRef.current = save;
  }, []);
  const isDisabled = item.disabled === true;
  const free = useMemo(() => isFreeProvider(item), [item]);
  const local = useMemo(() => isLocalProvider(item), [item]);
  const authSurface = useMemo(() => providerAuthSurface(item), [item]);
  const activeOAuthAccount = accounts?.find(account => account.active);
  const currentQuotaReading = authSurface === "oauth-accounts"
    ? accounts?.find(account => account.active)
    : authSurface === "api-keys" ? keys?.find(entry => entry.active) : undefined;
  // Global counter from Providers — only honor it for the reveal target.
  const scopedAccountsFocusToken = accountsFocusProvider === item.name ? accountsFocusToken : 0;
  const usesCodexPool = isAccountProvider(item.name, item);
  const connectionIdentity = JSON.stringify([
    usesCodexPool ? (codexController?.activeId ?? "") : "",
    usesCodexPool
      ? (codexController?.accounts ?? []).map(account => [
          account.id,
          account.isMain === true,
          account.paused === true,
          account.priority ?? 0,
          account.hasCredential === true,
        ])
      : [],
    accounts?.find(account => account.active)?.id ?? "",
    (accounts ?? []).map(account => [
      account.id,
      account.active,
      account.paused === true,
      account.needsReauth === true,
      account.expiresAt ?? null,
    ]),
    keys?.find(entry => entry.active)?.id ?? "",
    (keys ?? []).map(entry => [
      entry.id,
      entry.active,
      entry.disabled === true,
    ]),
    oauth?.loggedIn === undefined ? "" : String(oauth.loggedIn),
    oauth?.needsReauth === undefined ? "" : String(oauth.needsReauth),
    oauthEmail ?? "",
  ]);
  const probeController = useProviderProbeState(item, apiBase, connectionIdentity, availableModels, mutationRevision);
  if (tab !== "overview" && probeController.completionProbe?.status === "testing") {
    probeController.clearIfTesting();
  }
  // The detail pane's render owns the target for every child update. A module-level
  // target change that has not re-rendered this pane cannot retarget a stale form.
  const updateCapture = useRenderTargetCapture(apiBase, targetKey);
  const handleUpdateProvider = useMemo(
    () => onUpdateProvider
      ? async (name: string, patch: ProviderUpdatePatch, capture?: import("../../api").ApiTargetCapture): Promise<ProviderUpdateResult> => {
          // A form that owns its capture keeps it; this pane only supplies one when the
          // caller did not. Replacing a form capture here would reintroduce the gap.
          const result = await onUpdateProvider(name, patch, capture ?? updateCapture);
          const affectsConnection = Object.keys(patch).some(key => key !== "note" && key !== "setDefault");
          if (result.ok && affectsConnection) setMutationRevision(revision => revision + 1);
          return result;
        }
      : undefined,
    [onUpdateProvider, updateCapture],
  );
  const wrappedAuthHandlers = useMemo<ProviderAuthHandlers | undefined>(() => {
    if (!authHandlers) return undefined;
    const bump = () => setMutationRevision(revision => revision + 1);
    // Void-returning handlers (such as removeApiKey or login launchers) resolve normally when
    // confirmation is cancelled or a dialog opens; confirmed roster changes already flow through
    // accounts/keys/oauth in connectionIdentity above. Only explicit boolean/outcome receipts
    // bump mutationRevision directly.
    return {
      ...authHandlers,
      async onAddApiKey(provider, key) {
        const ok = await authHandlers.onAddApiKey(provider, key);
        if (ok) bump();
        return ok;
      },
      ...(authHandlers.onNativeLoginSettled
        ? {
            async onNativeLoginSettled(provider, outcome) {
              await authHandlers.onNativeLoginSettled?.(provider, outcome);
              if (outcome === "added") bump();
            },
          }
        : {}),
    };
  }, [authHandlers]);
  const tabs = useMemo<{ id: Tab; label: string }[]>(() => [
    { id: "overview", label: t("pws.tab.overview") },
    { id: "models", label: t("pws.tab.models") },
    { id: "usage", label: t("pws.tab.usage") },
    ...(authSurface ? [{ id: "accounts" as const, label: authSurface === "api-keys" ? t("pws.apiKeys") : t("pws.tab.accounts") }] : []),
    { id: "settings", label: t("pws.tab.settings") },
  ], [authSurface, t]);

  const switchTab = useCallback((next: Tab) => {
    if (settingsDirty && tab === "settings" && next !== "settings") {
      setPendingLeave({ next, targetKey: settingsTargetKey });
      return;
    }
    setTab(next);
  }, [tab, settingsDirty, settingsTargetKey]);

  // Adjust related state when accountsFocusToken changes during render (not in an
  // effect) so the Accounts tab is selected without a one-frame stale paint.
  // https://react.dev/learn/you-might-not-need-an-effect#adjusting-some-state-when-a-prop-changes
  // Hold a non-zero token until authSurface exists so mount-time focus from
  // revealProviderAccounts is not marked seen before Accounts can open.
  if (scopedAccountsFocusToken !== seenAccountsFocusToken && !(scopedAccountsFocusToken && !authSurface)) {
    setSeenAccountsFocusToken(scopedAccountsFocusToken);
    if (scopedAccountsFocusToken && authSurface) {
      setAddAccountFocusToken(accountsFocusAdd ? scopedAccountsFocusToken : 0);
      if (settingsDirty && tab === "settings") {
        setPendingLeave({ next: "accounts", targetKey: settingsTargetKey });
      } else {
        setTab("accounts");
      }
    }
  }

  // Same render-time adjustment for a `#providers?provider=<name>` deep link. Leaving Settings
  // is what needs the unsaved-changes guard, so opening it needs none.
  const scopedSettingsFocusToken = settingsFocusProvider === item.name ? settingsFocusToken : 0;
  if (scopedSettingsFocusToken !== seenSettingsFocusToken) {
    setSeenSettingsFocusToken(scopedSettingsFocusToken);
    if (scopedSettingsFocusToken) {
      setTab("settings");
      setAccountModeFocusToken(settingsFocusField === "account-mode" ? scopedSettingsFocusToken : 0);
    }
  }
  const clearAccountModeFocus = useCallback(() => setAccountModeFocusToken(0), []);
  const clearAddAccountFocus = useCallback(() => setAddAccountFocusToken(0), []);

  const requestDeselect = useCallback(() => {
    if (settingsDirty && tab === "settings") {
      setPendingLeave({ next: "deselect", targetKey: settingsTargetKey });
      return;
    }
    onDeselect();
  }, [settingsDirty, tab, onDeselect, settingsTargetKey]);

  const onTabKeyDown = useCallback((event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number;
    if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    else return;
    event.preventDefault();
    switchTab(tabs[next]!.id);
    event.currentTarget.parentElement
      ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]
      ?.focus();
  }, [switchTab, tabs]);

  const activeTabId = `pws-tab-${tab}`;
  const activePanelId = `pws-panel-${tab}`;
  const displayName = formatProviderDisplayName(item.name, t);

  return (
    <div className={`pws-detail${tab === "accounts" && authSurface === "oauth-accounts" ? " pws-detail--oauth-accounts" : ""}`}>
      <div className="pws-detail-head">
        <button type="button" className="pws-detail-back-link" onClick={requestDeselect}>
          <IconChevron className="pws-detail-back-chevron" aria-hidden="true" />
          {t("pws.allProviders")}
        </button>
      </div>
      <div className="pws-detail-head-main">
        <ProviderIcon name={item.name} adapter={item.adapter} baseUrl={item.baseUrl} cls="pws-detail-icon" />
        <div className="pws-detail-title-wrap">
          <h2 className="pws-detail-title">
            {displayName}
            {displayName !== item.name && <code className="pws-detail-id">{item.name}</code>}
            {local && <span className="pwi-rail-badge pwi-rail-badge--local">{t("modal.badge.local")}</span>}
            {!local && free && <span className="pwi-rail-badge pwi-rail-badge--free">{t("modal.badge.free")}</span>}
          </h2>
        </div>
        <div className="pws-detail-actions">
          {!isDefault && !isDisabled && onSetDefault && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => onSetDefault(item.name)}>
              {t("prov.setDefault")}
            </button>
          )}
          {onRemoveProvider && (
            <button
              type="button"
              className="btn btn-ghost btn-sm btn-icon-only"
              onClick={() => onRemoveProvider(item.name)}
              aria-label={t("pws.removeConfirmTitle")}
              title={t("pws.removeConfirmTitle")}
            >
              <IconTrash style={{ width: 15, height: 15 }} aria-hidden="true" />
            </button>
          )}
          {onSetDisabled && (
            <div className="pws-detail-toggle">
              <span className="pws-detail-toggle-label">{t("pws.enabledLabel")}</span>
              <Switch
                on={!isDisabled}
                onClick={() => onSetDisabled(item.name, !isDisabled)}
                disabled={isDefault}
                label={t("pws.enabledLabel")}
              />
            </div>
          )}
        </div>
      </div>
      <div className="pws-detail-tabs" role="tablist">
        {tabs.map((candidate, index) => (
          <button
            key={candidate.id}
            type="button"
            role="tab"
            id={`pws-tab-${candidate.id}`}
            aria-controls={`pws-panel-${candidate.id}`}
            aria-selected={tab === candidate.id}
            tabIndex={tab === candidate.id ? 0 : -1}
            className={`pws-detail-tab${tab === candidate.id ? " pws-detail-tab--active" : ""}`}
            onClick={() => switchTab(candidate.id)}
            onKeyDown={event => onTabKeyDown(event, index)}
          >
            {candidate.label}
          </button>
        ))}
      </div>
      <div
        className="pws-detail-panel"
        role="tabpanel"
        id={activePanelId}
        aria-labelledby={activeTabId}
        tabIndex={0}
      >
        {tab === "overview" && (
          <ProviderOverview
            item={item}
            preset={preset}
            apiBase={apiBase}
            connectionIdentity={connectionIdentity}
            probeController={probeController}
            availableModels={availableModels}
            selectedModels={selectedModels}
            modelRows={modelRows}
            modelRowsReady={modelRowsReady}
            modelsLoading={modelsLoading}
            modelsLoadFailed={modelsLoadFailed}
            onRetryModels={onRetryModels}
            onOpenAccounts={authSurface ? () => switchTab("accounts") : undefined}
            onOpenModelsTab={() => switchTab("models")}
            onOpenModels={onOpenModels}
            onOpenConnect={onOpenConnect}
            usageTotals={usageTotals}
            quotaReport={quotaReport}
            currentQuotaReading={currentQuotaReading}
            onRefreshQuota={onRefreshQuota}
            oauthEmail={oauthEmail}
            currentAccountLabel={authSurface === "oauth-accounts" && accountLoadState === "ready" && activeOAuthAccount
              ? oauthAccountDisplayLabel(accounts ?? [], activeOAuthAccount, t) : undefined}
            oauth={oauth}
            onEditSettings={() => switchTab("settings")}
            onViewUsage={() => switchTab("usage")}
            onCreateJevAuto={onCreateJevAuto}
            onUpdateProvider={handleUpdateProvider}
            reauthBusy={busyProvider === loginOwner}
            onCancelLogin={authHandlers?.onCancelLogin ? () => void authHandlers.onCancelLogin?.(loginOwner) : undefined}
            onReauthenticate={
              item.activeNeedsReauth
                ? () => {
                    if (item.authMode === "oauth") {
                      const rows = accounts ?? [];
                      const active = rows.find(a => a.active && a.needsReauth)
                        ?? rows.find(a => a.needsReauth);
                      void authHandlers?.onReauth(item.name, active?.id);
                      return;
                    }
                    // Codex / forward: Accounts tab owns the pool reauth CTA.
                    switchTab("accounts");
                  }
                : undefined
            }
          />
        )}
        {tab === "models" && (
          <ProviderModels
            key={item.name}
            item={item}
            apiBase={apiBase}
            availableModels={availableModels}
            hasLiveModels={hasLiveModels}
            selectedModels={selectedModels}
            modelRows={modelRows}
            modelRevision={modelRevision}
            modelRowsReady={modelRowsReady}
            onOpenModels={onOpenModels}
            modelsLoading={modelsLoading}
            modelsLoadFailed={modelsLoadFailed}
            needsReauth={
              (accounts ?? []).some(account => account.active && account.needsReauth)
              || oauth?.needsReauth === true
            }
            onRetryModels={onRetryModels}
            onOpenAccounts={authSurface ? () => switchTab("accounts") : undefined}
            modelVisibility={modelVisibility}
          />
        )}
        {tab === "usage" && (
          <ProviderUsage
            item={item}
            usageTotals={usageTotals}
            quotaReport={quotaReport}
            currentQuotaReading={currentQuotaReading}
            quotaIdentity={connectionIdentity}
            modelUsage={modelUsage}
            {...(onRefreshQuota ? { onRefreshQuota } : {})}
          />
        )}
        {tab === "accounts" && authSurface === "agy-accounts" && <AgyAccounts key={JSON.stringify([targetKey, apiBase, item.name])} apiBase={apiBase} provider={item.name} targetKey={targetKey}
          addFocusToken={addAccountFocusToken} onAddFocused={clearAddAccountFocus} />}
        {tab === "accounts" && authSurface !== "agy-accounts" && (
          <ProviderAuthPanel
            key={JSON.stringify([targetKey, apiBase, item.name])}
            item={item}
            apiBase={apiBase}
            targetKey={targetKey}
            oauth={oauth}
            accounts={accounts}
            keys={keys}
            accountLoadState={accountLoadState}
            switchingAccountId={switchingAccountId}
            pausingAccountId={pausingAccountId}
            busy={busyProvider === loginOwner}
            loginHint={loginHint}
            loginCapture={loginCapture}
            authHandlers={wrappedAuthHandlers}
            onUpdateProvider={handleUpdateProvider}
            onCodexActiveNeedsReauthChange={onCodexActiveNeedsReauthChange}
            codexController={codexController}
          />
        )}
        {tab === "settings" && (
          <ProviderSettings
            key={`${settingsTargetKey}\u0000${item.name}`}
            item={item}
            apiBase={apiBase}
            targetKey={settingsTargetKey}
            targetLabel={settingsTargetLabel}
            draftStore={localDraftStore}
            availableModels={availableModels}
            onUpdateProvider={handleUpdateProvider}
            onDirtyChange={setSettingsDirty}
            onRegisterSave={registerSettingsSave}
            onRegisterDiscard={registerSettingsDiscard}
            accountModeFocusToken={accountModeFocusToken}
            onAccountModeFocused={clearAccountModeFocus}
          />
        )}
      </div>
      {pendingLeave && (
        <UnsavedLeaveDialog
          saving={leaveSaving}
          onCancel={() => { if (!leaveSaving) setPendingLeave(null); }}
          onDiscard={() => {
            if (leaveSaving) return;
            const pending = pendingLeave;
            setPendingLeave(null);
            setSettingsDirty(false);
            // The confirmation belongs to the target that opened it. A stale confirmation
            // must not clear the new target's draft or navigate under it.
            if (!pending || pending.targetKey !== settingsTargetKey) return;
            // Discard means the parked draft must not come back when Settings is reopened.
            if (settingsDiscardRef.current) settingsDiscardRef.current();
            else localDraftStore.clear(pending.targetKey, item.name);
            if (pending.next === "deselect") onDeselect();
            else setTab(pending.next);
          }}
          onSave={() => {
            void (async () => {
              if (leaveSaving) return;
              const pending = pendingLeave;
              if (!pending || pending.targetKey !== settingsTargetKey) {
                setPendingLeave(null);
                return;
              }
              setLeaveSaving(true);
              try {
                const ok = await settingsSaveRef.current?.() ?? false;
                if (!ok) return;
                setPendingLeave(null);
                setSettingsDirty(false);
                if (pending.next === "deselect") onDeselect();
                else setTab(pending.next);
              } finally {
                setLeaveSaving(false);
              }
            })();
          }}
        />
      )}
    </div>
  );
}
