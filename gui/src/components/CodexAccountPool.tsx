import { QuotaPolicy } from "./v2-accounts/quota-policy";
import { QuotaDiagnostics } from "./v2-accounts/quota-diagnostics";
import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../i18n/shared";
import { IconPlus } from "../icons";
import type { NoticeTone } from "../ui";
import { Panel } from "./v2-accounts/surface";
import { confirmAction, requestTextValue } from "../action-dialogs";
import { credentialAliasRejection, CREDENTIAL_ALIAS_MAX_LENGTH } from "../credential-alias";
import AddCodexAccountModal from "./AddCodexAccountModal";
import { hardLockThresholds, useCodexAccountPool, type CodexAccountPoolController } from "../hooks/useCodexAccountPool";
import { useCodexCreditsVisibility } from "../hooks/useCodexCreditsVisibility";
import { useMainDeviceReauth } from "./use-main-device-reauth";
import NativeMainProfiles from "./NativeMainProfiles";
import type { ReactNode } from "react";
import type { CodexAccountModeState } from "../codex-multi-state";
import CodexAutoSwitchSetting from "./CodexAutoSwitchSetting";
import CodexPoolStrategySetting from "./CodexPoolStrategySetting";
import CodexAuthAdvancedSettings from "./CodexAuthAdvancedSettings";
import { useCodexAutoSwitch } from "../hooks/useCodexAutoSwitch";
import { CodexAccountPoolCards, CodexAccountPoolReauthBanner } from "./codex-account-pool-cards";
import { CodexAccountSwitchModal } from "./codex-account-switch-modal";
import { useCodexResetCreditPopup } from "./use-codex-reset-credit-popup";
import { CodexAccountPoolActions, CodexAccountPoolAddButton, CodexAccountPoolLoadStates, CodexAccountPoolMainCard, CodexAccountPoolPageHead } from "./codex-account-pool-main-card";
import type { CodexAccountEntry } from "./codex-account-pool-types";
import { accountNeedsReauth, oauthHealthIsCooldown } from "../oauth-health-display";
import CircuitBreakerPill from "./pool/CircuitBreakerPill";
import type { PoolCircuitState } from "../pool-settings";
import { useCopyFeedback } from "./use-copy-feedback";
import type { AccountPoolStrategy } from "../account-pool-strategy";
import type { CodexAccountMutationCompletion } from "../codex-account-mutation";
import { createBoundedFetch, type BoundedFetch } from "../bounded-fetch";
import { isApiTargetCaptureCurrent, targetFetch } from "../api";
import { useRenderTargetCapture } from "../use-render-target-capture";
import CodexQuotaAutoRefreshSetting from "./CodexQuotaAutoRefreshSetting";
import { CodexCreditSpendSwitch } from "./CodexCreditSpend";
import { creditSpendSummary } from "../codex-credit-spend";
import { quotaActivationWindows, readQuotaActivationSettings, type QuotaAutoRefreshSettings } from "../codex-quota-activation";

// Single definition lives with the controller that owns this data (WP3).
export type { CodexAccountEntry } from "../hooks/useCodexAccountPool";
import ProviderModelsNotice from "./ProviderModelsNotice";
import { navigateHash } from "../hash-routing";

const DOCTOR_CMD = "ocx doctor";

function accountIdentity(account: CodexAccountEntry) {
  return JSON.stringify([account.id, account.upstreamAccountKey, account.email]);
}

/**
 * Global ChatGPT / Codex account pool (main + extras), extracted from the Codex
 * Auth page (WP060). `accountModeState` arrives as a prop (the parent owns the
 * /api/config fetch); `banner` is an optional slot rendered above the main card
 * (the Codex Auth page passes its mode banner); `embedded` (WP090) omits page
 * title chrome while retaining the shared account actions in the Providers workspace.
 */
export default function CodexAccountPool({ apiBase, targetKey, accountModeState = null, banner = null, embedded = false, onActiveNeedsReauthChange, controller: injectedController, advancedExtras = null, mainHardLockSetting = null, hasMainHardLockSetting = false }: {
  apiBase: string;
  /** Logical dashboard target; the pool and its auto-switch belong to it. */
  targetKey?: string;
  accountModeState?: CodexAccountModeState | null;
  banner?: ReactNode;
  embedded?: boolean;
  onActiveNeedsReauthChange?: (needs: boolean) => void;
  /** Whole boxes rendered inside Advanced settings. Never fold these internally. */
  advancedExtras?: ReactNode;
  mainHardLockSetting?: ReactNode;
  /** This surface supplies the protection setting; manage focuses it locally. */
  hasMainHardLockSetting?: boolean;
  /**
   * WP3: when Providers owns the controller, every surface shares one instance so a
   * mutation on Overview is immediately visible on the Accounts tab. The standalone
   * Codex Auth page passes nothing and gets its own.
   */
  controller?: CodexAccountPoolController;
}) {
  const t = useT();
  // The component's render owns the target for its own settings mutations.
  const renderCapture = useRenderTargetCapture(apiBase, targetKey);
  const autoSwitch = useCodexAutoSwitch(apiBase, {
    updated: t("codexAuth.autoSwitchUpdated"),
    updateFailed: t("codexAuth.autoSwitchUpdateFailed"),
    invalid: t("codexAuth.autoSwitchThresholdInvalid"),
  }, targetKey);
  const [poolStrategy, setPoolStrategy] = useState<AccountPoolStrategy | null>(null);
  const { beginServerRead, acceptServerRead, rejectServerRead, hydrateServerValue } = autoSwitch;
  // A hook cannot be called conditionally, so the fallback instance is always created
  // but stays inert (no load, no polling) whenever a shared controller was injected.
  const ownController = useCodexAccountPool(apiBase, !injectedController, targetKey);
  const controller = injectedController ?? ownController;
  const { accounts, activeId, loadState, refreshFailed, switchingId, pauseUpdatingId, priorityUpdatingId, autoSwitchUpdatingId, pausingExhausted, activePinnedId, load } = controller;
  // #3898: the native-main device reauth drives the dedicated namespace; a
  // completed flow refreshes the account list so the card leaves reauth state.
  const mainReauth = useMainDeviceReauth(apiBase, () => { void load(); }, targetKey);
  const mainReauthActive = mainReauth.state.phase === "starting"
    || mainReauth.state.phase === "pending"
    || mainReauth.state.phase === "committing";
  const [confirm, setConfirm] = useState<CodexAccountEntry | null>(null);
  // The pinned card whose badge was selected again: the release goes through the same
  // /active write as a switch, just with a null id, which the server reads as unpin.
  const [unpinFor, setUnpinFor] = useState<CodexAccountEntry | null>(null);
  // A confirmation whose row left the current target is not rendered or actionable.
  const present = (entry: CodexAccountEntry) => accounts.some(account =>
    account.id === entry.id || (entry.isMain && account.isMain));
  const activeConfirm = confirm && present(confirm) ? confirm : null;
  const activeUnpinFor = unpinFor && present(unpinFor) ? unpinFor : null;
  const [showAdd, setShowAdd] = useState(false);
  const [modelsNotice, setModelsNotice] = useState<{ catalogRefreshPending: boolean } | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const focusHardLockSetting = useCallback(() => {
    const target = document.getElementById("codex-main-hard-lock-setting");
    target?.focus();
    target?.scrollIntoView({ block: "nearest" });
  }, []);
  const manageMainHardLock = focusHardLockSetting;
  const [reauthId, setReauthId] = useState<string | null>(null);
  const [resume, setResume] = useState<{
    identity: string;
    notice?: { id: string; message: string; ok: boolean };
  } | null>(null);
  // Retire the request as well as its notice on slot replacement. A routine
  // poll returns new row objects but keeps the same identity.
  if (resume && !accounts.some(row => accountIdentity(row) === resume.identity)) setResume(null);
  const resumeNotice = resume?.notice;
  useEffect(() => {
    if (!resumeNotice) return;
    const timer = setTimeout(() => setResume(null), 10_000);
    return () => clearTimeout(timer);
  }, [resumeNotice]);
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);
  const [actionFeedbackTone, setActionFeedbackTone] = useState<NoticeTone | null>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [refreshingQuota, setRefreshingQuota] = useState(false);
  const [quotaBusyScope, setQuotaBusyScope] = useState<string | null>(null);
  const [quotaState, setQuotaState] = useState<{
    apiBase: string; revision: number; settings: QuotaAutoRefreshSettings | null; error: boolean;
  } | null>(null);
  const quotaAutoRefreshMutationRevisionRef = useRef(0);
  const quotaScopeRef = useRef<AbortController | null>(null);
  const quotaMutationRef = useRef<BoundedFetch | null>(null);
  const [quotaReadRevision, setQuotaReadRevision] = useState(0);
  const [quotaOrigin, setQuotaOrigin] = useState(apiBase);
  const [quotaFeedback, setQuotaFeedback] = useState<{ apiBase: string; message: string; failed: boolean } | null>(null);
  const failedQuotaTarget = useRef<{ apiBase: string; identity: string; enabled: boolean } | null>(null);
  const quotaCurrent = quotaState?.apiBase === apiBase && quotaState.revision === quotaReadRevision ? quotaState : null;
  const quotaAutoRefreshSettings = quotaCurrent?.settings ?? null;
  const quotaLoadError = quotaCurrent?.error ?? false;
  const quotaAutoRefreshBusy = quotaBusyScope === apiBase;
  // Adjust the snapshot at the prop boundary, not in an effect: returning to a
  // previously visited proxy must not revive its old settings before the new GET.
  if (quotaOrigin !== apiBase) {
    setQuotaOrigin(apiBase);
    setQuotaReadRevision(value => value + 1);
    setQuotaState(null);
    setQuotaBusyScope(null);
    setQuotaFeedback(null);
  }
  const doctorCopy = useCopyFeedback<string>();
  // A modal, a reauth, a confirmation or a catalog notice belongs to the target that
  // opened it. A relay keeps the same apiBase across a re-pair, so the logical target is
  // the identity: close them at the prop boundary rather than reviving A's frame under B.
  const targetIdentity = targetKey ?? apiBase;
  const [frameIdentity, setFrameIdentity] = useState(targetIdentity);
  if (frameIdentity !== targetIdentity) {
    setFrameIdentity(targetIdentity);
    setShowAdd(false);
    setReauthId(null);
    setModelsNotice(null);
    setConfirm(null);
    setUnpinFor(null);
    setActionFeedback(null);
    setActionFeedbackTone(null);
    setResume(null);
    // The activation settings and their retry belong to the target that read them.
    setQuotaReadRevision(value => value + 1);
    setQuotaState(null);
    setQuotaBusyScope(null);
    setQuotaFeedback(null);
  }

  const showActionFeedback = useCallback((text: string, tone: NoticeTone = "ok") => {
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    setActionFeedback(text);
    setActionFeedbackTone(tone);
    feedbackTimerRef.current = setTimeout(() => {
      setActionFeedback(null);
      setActionFeedbackTone(null);
      feedbackTimerRef.current = null;
    }, 5000);
  }, []);

  useEffect(() => () => {
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
  }, []);

  const credits = useCodexCreditsVisibility(apiBase, load, showActionFeedback, t, {
    revision: quotaReadRevision,
    onRead: (read, signal) => {
      const mutationRevision = quotaAutoRefreshMutationRevisionRef.current;
      read.then(payload => {
        if (signal.aborted || quotaAutoRefreshMutationRevisionRef.current !== mutationRevision) return;
        setQuotaState({ apiBase, revision: quotaReadRevision, settings: readQuotaActivationSettings(payload), error: false });
        setQuotaBusyScope(null);
      }).catch(() => {
        if (signal.aborted || quotaAutoRefreshMutationRevisionRef.current !== mutationRevision) return;
        setQuotaState({ apiBase, revision: quotaReadRevision, settings: null, error: true });
        setQuotaBusyScope(null);
      });
    },
  });

  const copyDoctor = useCallback((accountId: string) => {
    doctorCopy.copy(DOCTOR_CMD, accountId);
  }, [doctorCopy]);

  // The controller owns loading and polling. This surface only feeds the auto-switch
  // threshold observer and leases a pause while an OAuth modal is open.
  // Depend on the stable subscribe callback, not the controller object: the hook
  // returns a fresh object every render, which would resubscribe on every render.
  const { subscribeLoadObserver, readLastThreshold } = controller;

  useEffect(() => subscribeLoadObserver({
    beginActiveRead: beginServerRead,
    acceptActiveRead: acceptServerRead,
    rejectActiveRead: rejectServerRead,
  }), [subscribeLoadObserver, beginServerRead, acceptServerRead, rejectServerRead]);

  // Seed from a value an earlier load already fetched. Tabs mount and unmount their
  // panels, so a panel appearing after that load would otherwise show "Loading" until
  // the next poll. Hydration applies only while uninitialized, so it cannot disturb a
  // draft or a pending save.
  useEffect(() => {
    const cached = readLastThreshold();
    if (cached !== undefined) hydrateServerValue(cached);
  }, [readLastThreshold, hydrateServerValue]);

  useEffect(() => {
    if (!showAdd && !mainReauthActive) return;
    const token = controller.pauseRefresh();
    return () => controller.resumeRefresh(token);
  }, [controller, showAdd, mainReauthActive]);

  const activePoolAccount = activeId && activeId !== "__main__"
    ? accounts.find(a => a.id === activeId)
    : null;
  const activePoolNeedsReauth = !activePoolAccount?.paused && accountNeedsReauth(activePoolAccount);

  useEffect(() => {
    onActiveNeedsReauthChange?.(activePoolNeedsReauth);
  }, [activePoolNeedsReauth, onActiveNeedsReauthChange]);

  const openReauth = useCallback((id: string) => {
    setReauthId(id);
    setShowAdd(true);
  }, []);

  const closeAddModal = useCallback(() => {
    setShowAdd(false);
    setReauthId(null);
  }, []);

  const handleAccountAdded = useCallback((completion: CodexAccountMutationCompletion) => {
    void controller.syncAfterAccountAdded();
    showActionFeedback(
      t(completion.validationPending
        ? "pws.healthLabel.validationPending"
        : completion.catalogRefreshPending
        ? "codexAuth.catalogRefreshPending"
        : "codexAuth.accountAdded"),
      completion.validationPending || completion.catalogRefreshPending ? "warn" : "ok",
    );
    closeAddModal();
    setModelsNotice(completion.validationPending ? null : { catalogRefreshPending: completion.catalogRefreshPending });
  }, [closeAddModal, controller, showActionFeedback, t]);

  const setActive = async (id: string | null) => {
    const result = await controller.switchAccount(id);
    if (!result.ok) {
      if (result.reason === "busy" || result.reason === "stale") return;
      showActionFeedback(t("codexAuth.switchFailed"), "err");
      return;
    }
    setConfirm(null);
    const selectedId = result.activeId;
    const label = selectedId && selectedId !== "__main__"
      ? accounts.find(account => account.id === selectedId)?.email ?? t("pws.accountOrdinal", { count: "1" })
      : t("codexAuth.mainAccount");
    showActionFeedback(accountModeState === "direct"
      ? t("codexAuth.poolPreparedToast", { email: label })
      : t("codexAuth.switched", { email: label }));
  };

  const unpinAccount = async () => {
    if (!activeUnpinFor) return;
    const result = await controller.switchAccount(null, { expectedPinnedAccountId: activeUnpinFor.id });
    if (!result.ok) {
      if (result.reason === "busy" || result.reason === "stale") return;
      // The confirmation described an old pin, or the saved result is uncertain.
      // A fresh attempt must start from the refreshed card and a new confirmation.
      setUnpinFor(null);
      showActionFeedback(t(result.reason === "pin_changed" ? "codexAuth.unpinChanged" : "codexAuth.unpinFailed"), "err");
      return;
    }
    setUnpinFor(null);
    showActionFeedback(t("codexAuth.unpinned"), "ok");
  };

  const editAlias = async (account: CodexAccountEntry) => {
    const entered = await requestTextValue({
      message: t("prov.aliasPrompt"),
      initialValue: account.alias ?? "",
      maxLength: CREDENTIAL_ALIAS_MAX_LENGTH,
      validate: value => credentialAliasRejection(value, t),
    });
    if (entered === null) return;
    const result = await controller.saveAlias(account.id, entered);
    // The alias write belongs to the target that started it; a stale or busy refusal is
    // silent here, the same as the pause, order, threshold and credits actions above.
    if (!result.ok && (result.reason === "busy" || result.reason === "stale")) return;
    showActionFeedback(t(result.ok ? "prov.aliasSaved" : "prov.aliasSaveFailed"), result.ok ? "ok" : "err");
  };

  const guardedResume = async (account: CodexAccountEntry) => {
    const request = { identity: accountIdentity(account) };
    setResume(request);
    const result = await controller.setAccountPaused(account.id, false, true);
    if (!result.ok && (result.reason === "busy" || result.reason === "stale")) return;
    const name = account.alias ?? account.email;
    const message = result.ok
      ? result.unchanged ? t("accountsV2.unchanged", { name }) : t("codexAuth.resumeSucceeded", { email: name })
      : t(result.reason === "guard" ? result.message : "accountsV2.unconfirmed", { name });
    setResume(current => current === request
      ? { ...request, notice: { id: account.id, message, ok: result.ok } } : current);
  };

  const togglePaused = async (account: CodexAccountEntry) => {
    setResume(null);
    const paused = !account.paused;
    const result = await controller.setAccountPaused(account.id, paused);
    if (!result.ok && (result.reason === "busy" || result.reason === "stale")) return;
    setConfirm(current => current?.id === account.id ? null : current);
    showActionFeedback(t(result.ok
      ? paused ? "codexAuth.pauseSucceeded" : "codexAuth.resumeSucceeded"
      : paused ? "codexAuth.pauseFailed" : "codexAuth.resumeFailed", {
      email: account.alias ?? account.email,
    }), result.ok ? "ok" : "err");
  };

  const toggleAllCreditsAfterLimit = async (enabled: boolean) => {
    const result = await controller.setAllCreditsAfterLimit(enabled);
    if (!result.ok && (result.reason === "busy" || result.reason === "stale")) return;
    showActionFeedback(t(result.ok
      ? enabled ? "codexAuth.creditsAllOnSucceeded" : "codexAuth.creditsAllOffSucceeded"
      : "codexAuth.creditsAllUpdateFailed"), result.ok ? "ok" : "err");
  };

  const changePriority = async (account: CodexAccountEntry, priority: number) => {
    // Same guard as the pool strategy control (CodexPoolStrategySetting.tsx), and here it is
    // load-bearing rather than just thrift: `Select` calls onChange for the clicked option
    // even when it was already selected, and commits the highlighted one on Tab-out. The
    // route releases the pin on every accepted write — deliberately, since an explicit write
    // is a newer statement of intent — so without this a mis-click would unpin the account
    // the operator chose and still report success. Suppressing the no-op belongs here, at
    // the widget, not at the route, where a same-value write really is a statement.
    if (priority === account.priority) return;
    const result = await controller.setAccountPriority(account.id, priority);
    if (!result.ok && (result.reason === "busy" || result.reason === "stale")) return;
    showActionFeedback(t(result.ok ? "accountPool.priorityUpdated" : "accountPool.priorityUpdateFailed", {
      email: account.alias ?? account.email,
    }), result.ok ? "ok" : "err");
  };

  const changeAccountAutoSwitchThreshold = async (
    account: CodexAccountEntry,
    threshold: number | null,
  ) => {
    if (threshold === account.autoSwitchThresholdOverride) return true;
    const result = await controller.setAccountAutoSwitchThreshold(account.id, threshold);
    if (!result.ok && (result.reason === "busy" || result.reason === "stale")) return false;
    showActionFeedback(t(result.ok
      ? "accountPool.autoSwitchUpdated"
      : "accountPool.autoSwitchUpdateFailed", {
      email: account.alias ?? account.email,
    }), result.ok ? "ok" : "err");
    return result.ok;
  };

  const toggleCreditsAfterLimit = async (account: CodexAccountEntry, enabled: boolean) => {
    const result = await controller.setAccountCreditsAfterLimit(account.id, enabled);
    if (!result.ok && (result.reason === "busy" || result.reason === "stale")) return;
    showActionFeedback(t(result.ok
      ? enabled ? "codexAuth.creditsOnSucceeded" : "codexAuth.creditsOffSucceeded"
      : "codexAuth.creditsUpdateFailed", {
      email: account.alias ?? account.email,
    }), result.ok ? "ok" : "err");
  };

  const remove = async (id: string) => {
    const label = accounts.find(account => account.id === id)?.email ?? t("pws.accountOrdinal", { count: "1" });
    if (!(await confirmAction({ message: t("codexAuth.removeConfirm", { id: label }), confirmLabel: t("common.remove"), tone: "danger" }))) return;
    const result = await controller.removeAccount(id);
    if (!result.ok && (result.reason === "busy" || result.reason === "stale")) return;
    if (!result.ok) {
      showActionFeedback(t("codexAuth.removeFailed"), "err");
    } else if (result.catalogRefreshPending) {
      showActionFeedback(t("codexAuth.catalogRefreshPending"), "warn");
    }
  };

  const refreshQuotas = async () => {
    setRefreshingQuota(true);
    try {
      const ok = await load(true, { validatePending: true });
      showActionFeedback(t(ok ? "codexAuth.quotaRefreshed" : "codexAuth.quotaRefreshFailed"), ok ? "ok" : "err");
    } finally {
      setRefreshingQuota(false);
    }
  };

  const toggleQuotaAutoRefresh = async (enabled: boolean) => {
    const scope = quotaScopeRef.current;
    if (quotaMutationRef.current || !scope || scope.signal.aborted || quotaAutoRefreshSettings === null || loadState !== "ready") return;
    // The write belongs to the target this render read the settings from. A relay keeps
    // the same apiBase across a re-pair, so only the capture can tell A from B.
    const capture = { ...renderCapture };
    const pending = createBoundedFetch(30_000);
    quotaMutationRef.current = pending;
    quotaAutoRefreshMutationRevisionRef.current += 1;
    const current = () => quotaScopeRef.current === scope && !scope.signal.aborted
      && isApiTargetCaptureCurrent(capture);
    const windows = quotaActivationWindows(accounts, quotaAutoRefreshSettings);
    setQuotaBusyScope(apiBase);
    setQuotaFeedback(null);
    let failed = false;
    try {
      for (const target of windows) {
        // Missing quota can be transient. ON must not revoke an existing opt-in;
        // only an explicit OFF action clears flags for unavailable windows.
        if (enabled && !target.available) continue;
        const requested = enabled;
        if (target.enabled === requested) continue;
        if (!current()) return;
        if (pending.signal.aborted) { failed = true; break; }
        try {
          // Ordered field-patches to shared settings; stop unsent writes on proxy
          // changes. Parallel dispatch would spend the rest of the batch before
          // cancellation can take effect (covered by the deferred-write test).
          // react-doctor-disable-next-line react-doctor/async-await-in-loop -- intentional sequential settings mutations
          const response = await targetFetch(capture, `${capture.apiBase}/api/settings`, {
            method: "PUT", headers: { "content-type": "application/json" }, signal: pending.signal,
            body: JSON.stringify({ codexQuotaAutoRefresh: { id: target.id, window: target.window, enabled: requested } }),
          });
          if (!response.ok) throw new Error("save");
        } catch { failed = true; }
      }
      if (!current()) return;
      // Granular writes can partially commit (including a lost response). Read back
      // the authoritative map; never claim that a failed batch rolled back.
      pending.clear();
      const read = createBoundedFetch(15_000);
      quotaMutationRef.current = read;
      try {
        const response = await targetFetch(capture, `${capture.apiBase}/api/settings`, { signal: read.signal });
        if (!response.ok) throw new Error("read");
        const saved = readQuotaActivationSettings(await response.json());
        if (!current()) return;
        failed ||= windows.some(target => (!enabled || target.available)
          && (saved[target.id]?.[target.window] === true) !== enabled);
        setQuotaState({ apiBase, revision: quotaReadRevision, settings: saved, error: false });
      } catch {
        if (!current()) return;
        failed = true;
        setQuotaState({ apiBase, revision: quotaReadRevision, settings: null, error: true });
      } finally { read.clear(); }
      if (!current()) return;
      failedQuotaTarget.current = failed ? { apiBase, identity: targetIdentity, enabled } : null;
      setQuotaFeedback({ apiBase, message: t(failed ? "codexAuth.quotaAutoRefreshPartial" : "codexAuth.quotaAutoRefreshUpdated"), failed });
    } finally {
      pending.clear();
      if (current()) {
        quotaMutationRef.current = null;
        setQuotaBusyScope(null);
      }
    }
  };

  useEffect(() => {
    // The credits hook shares the parsed settings GET above; this scope still
    // owns teardown for the quota activation writes and their reconciliation.
    const abort = new AbortController();
    quotaScopeRef.current = abort;
    return () => {
      abort.abort();
      quotaMutationRef.current?.controller.abort();
      quotaMutationRef.current?.clear();
      quotaMutationRef.current = null;
    };
  }, [apiBase, quotaReadRevision]);

  const pauseExhausted = async () => {
    const result = await controller.pauseExhaustedAccounts();
    if (!result.ok && (result.reason === "busy" || result.reason === "stale")) return;
    showActionFeedback(result.ok
      ? result.pausedCount > 0
        ? t("codexAuth.pauseExhaustedSucceeded", { count: String(result.pausedCount) })
        : t("codexAuth.pauseExhaustedNone")
      : t("codexAuth.pauseExhaustedFailed"), result.ok ? "ok" : "err");
  };

  const { openResetPopup, resetDialog } = useCodexResetCreditPopup(apiBase, renderCapture, targetKey, load, showActionFeedback);

  const quotaScope = JSON.stringify([targetIdentity, apiBase]);
  const quotaSettings = (account: CodexAccountEntry) => (
    <>
      <QuotaPolicy key={JSON.stringify([quotaScope, accountIdentity(account)])}
        capture={renderCapture} account={account} reload={load} />
      {!account.isMain && !showAdd && <QuotaDiagnostics key={quotaScope} capture={renderCapture} account={account} />}
    </>
  );
  const main = accounts.find(a => a.isMain);
  const pool = accounts.filter(a => !a.isMain);
  // The rows the global credit switch covers: the main login once it has a credential, then the pool.
  const creditRows = [...(main?.hasCredential ? [main] : []), ...pool];
  const creditSummary = creditSpendSummary(creditRows);
  const isMainActive = !main?.paused && (!activeId || activeId === "__main__");
  const switchActionLabel = t(accountModeState === "direct" ? "codexAuth.prepareForPool" : "codexAuth.setAsNext");
  const pauseBusy = pauseUpdatingId !== null || pausingExhausted;
  const autoSwitchThreshold = autoSwitch.threshold;
  const accountAutoSwitchDisabled = !autoSwitch.hydrated || autoSwitchUpdatingId !== null;
  // The standalone Codex Auth page keeps the doctor-copy affordance; the embedded
  // Providers workspace account surface does not.
  const showDoctorCopy = !embedded;

  return (
    <div className={`acc-v2 flex flex-col ${embedded ? "gap-3" : "gap-4"}`}>
      <CodexAccountPoolPageHead
        t={t}
        embedded={embedded}
        creditsVisible={credits.visible}
        creditsBusy={credits.busy}
        onToggleCredits={() => { void credits.toggle(); }}
        creditSpendControl={loadState === "loading" && accounts.length === 0 ? undefined : (
          <CodexCreditSpendSwitch
            summary={creditSummary}
            busy={controller.creditsAfterLimitUpdatingId !== null}
            onToggleAll={enabled => { void toggleAllCreditsAfterLimit(enabled); }}
          />
        )}
        refreshingQuota={refreshingQuota}
        actionFeedback={actionFeedback}
        actionFeedbackTone={actionFeedbackTone}
        pausingExhausted={pausingExhausted}
        pauseBusy={pauseBusy}
        onRefresh={() => { void refreshQuotas(); }}
        onPauseExhausted={() => { void pauseExhausted(); }}
      />

      {banner}

      {/*
        Same order as before the redesign: pause/refresh below the mode banner, the main
        account, the native main login, then the pool under its own heading with Add.
      */}
      {!embedded && (
        <CodexAccountPoolActions
          t={t}
          refreshingQuota={refreshingQuota}
          pausingExhausted={pausingExhausted}
          pauseBusy={pauseBusy}
          onRefresh={() => { void refreshQuotas(); }}
          onPauseExhausted={() => { void pauseExhausted(); }}
        />
      )}

      {/* Skeleton must sit where main/pool cards will be — never above the account-mode
          banner, or the strip collapses on ready and shoves the whole page up (CLS). */}
      <CodexAccountPoolLoadStates
        t={t}
        loadState={loadState}
        refreshFailed={refreshFailed}
        accountsCount={accounts.length}
        onRetry={() => { void load(); }}
      />

      {!(loadState === "loading" && accounts.length === 0) && (
        <>
          <Panel className="acc-accounts acc-accounts--main">
            <CodexAccountPoolMainCard
              apiBase={apiBase}
              targetKey={targetKey}
              onHardLockChanged={load}
              t={t}
              main={main}
              quotaSettings={quotaSettings}
              creditsVisible={credits.visible}
              loading={loadState === "loading"}
              isMainActive={isMainActive}
              accountModeState={accountModeState}
              threshold={autoSwitchThreshold}
              switchActionLabel={switchActionLabel}
              onSwitch={setConfirm}
              onUnpin={setUnpinFor}
              onTogglePause={togglePaused}
              pauseUpdatingId={pauseUpdatingId}
              pauseBusy={pauseBusy}
              onPriorityChange={(entry, priority) => { void changePriority(entry, priority); }}
              priorityUpdatingId={priorityUpdatingId}
              onAutoSwitchThresholdChange={changeAccountAutoSwitchThreshold}
              autoSwitchDisabled={accountAutoSwitchDisabled}
              onToggleCreditsAfterLimit={(entry, enabled) => { void toggleCreditsAfterLimit(entry, enabled); }}
              creditsAfterLimitUpdatingId={controller.creditsAfterLimitUpdatingId}
              switchingId={switchingId}
              pinnedId={activePinnedId}
              onOpenReset={openResetPopup}
              onCopyDoctor={showDoctorCopy ? copyDoctor : undefined}
              doctorCopyOutcomeFor={showDoctorCopy ? doctorCopy.outcomeFor : undefined}
              onManageMainHardLock={hasMainHardLockSetting ? manageMainHardLock : undefined}
              mainReauth={mainReauth}
            />
          </Panel>

          <div className="acc-native-main">
            <NativeMainProfiles
              apiBase={apiBase}
              disabled={mainReauthActive}
              onChanged={() => load(false)}
            />
          </div>

          {(() => {
            const usable = accounts.filter(account => !account.paused && !accountNeedsReauth(account));
            const cooledCount = usable.filter(account => oauthHealthIsCooldown(account.health?.status)).length;
            const codexCircuitState: PoolCircuitState = usable.length === 0 || cooledCount === 0
              ? "closed"
              : cooledCount === usable.length ? "open" : "half-open";
            return (
          <Panel
            className="acc-accounts"
            title={t("codexAuth.accountPool")}
            meta={pool.length > 0 ? String(pool.length) : undefined}
            actions={
              <span className="unified-pool-bar__head-controls">
                <CircuitBreakerPill state={codexCircuitState} showClosed={false} />
                <CodexAccountPoolAddButton t={t} onAdd={() => setShowAdd(true)} />
              </span>
            }
          >
            {activePoolNeedsReauth && activePoolAccount && (
              <CodexAccountPoolReauthBanner onReauth={() => openReauth(activePoolAccount.id)} />
            )}

            {pool.length === 0 && (
              <div className="acc-pool-empty">
                <p className="acc-pool-empty__title">{t("codexAuth.noPool")}</p>
                <p className="acc-pool-empty__hint">{t("accountsV2.emptyPoolHint")}</p>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowAdd(true)}>
                  <IconPlus width={14} /> {t("codexAuth.add")}
                </button>
              </div>
            )}

            <CodexAccountPoolCards
              pool={pool}
              quotaSettings={quotaSettings}
              onGuardedResume={guardedResume}
              resumeNotice={resumeNotice}
              creditsVisible={credits.visible}
              loading={loadState === "loading"}
              activeId={activeId}
              accountModeState={accountModeState}
              switchActionLabel={switchActionLabel}
              threshold={autoSwitchThreshold}
              onOpenReset={openResetPopup}
              onSwitch={setConfirm}
              onUnpin={setUnpinFor}
              onTogglePause={togglePaused}
              pauseUpdatingId={pauseUpdatingId}
              pauseBusy={pauseBusy}
              onPriorityChange={(entry, priority) => { void changePriority(entry, priority); }}
              priorityUpdatingId={priorityUpdatingId}
              onAutoSwitchThresholdChange={changeAccountAutoSwitchThreshold}
              autoSwitchDisabled={accountAutoSwitchDisabled}
              onToggleCreditsAfterLimit={(entry, enabled) => { void toggleCreditsAfterLimit(entry, enabled); }}
              creditsAfterLimitUpdatingId={controller.creditsAfterLimitUpdatingId}
              switchingId={switchingId}
              pinnedId={activePinnedId}
              onReauth={openReauth}
              onEditAlias={editAlias}
              onRemove={remove}
              onCopyDoctor={showDoctorCopy ? copyDoctor : undefined}
              doctorCopyOutcomeFor={showDoctorCopy ? doctorCopy.outcomeFor : undefined}
            />
            {!showAdd && <QuotaDiagnostics key={quotaScope} capture={renderCapture} accounts={accounts} />}
          </Panel>
            );
          })()}
        </>
      )}

      <CodexPoolStrategySetting
        apiBase={apiBase}
        subscribeLoadObserver={controller.subscribeLoadObserver}
        readLastActive={controller.readLastActive}
        onStrategyResolved={setPoolStrategy}
        threshold={autoSwitch.threshold}
      />

      {mainHardLockSetting}
      <CodexAuthAdvancedSettings
        t={t}
        open={advancedOpen}
        onToggle={() => setAdvancedOpen(open => !open)}
      >
        <QuotaPolicy key={quotaScope} capture={renderCapture} accounts={accounts} reload={load} />
        <CodexQuotaAutoRefreshSetting
          windows={quotaActivationWindows(accounts, quotaAutoRefreshSettings ?? {})}
          ready={quotaAutoRefreshSettings !== null && loadState === "ready"}
          busy={quotaAutoRefreshBusy}
          loadError={quotaLoadError || loadState === "error"}
          feedback={quotaFeedback?.apiBase === apiBase ? quotaFeedback : null}
          onToggle={enabled => { void toggleQuotaAutoRefresh(enabled); }}
          onRetry={() => {
            if (quotaLoadError || quotaAutoRefreshSettings === null || loadState !== "ready") {
              setQuotaReadRevision(value => value + 1);
              void load();
            } else if (failedQuotaTarget.current?.identity === targetIdentity) {
              void toggleQuotaAutoRefresh(failedQuotaTarget.current.enabled);
            }
          }}
        />
        {poolStrategy !== null && (
          <CodexAutoSwitchSetting
            threshold={autoSwitch.threshold}
            draft={autoSwitch.draft}
            strategy={poolStrategy}
            hydrated={autoSwitch.hydrated}
            saving={autoSwitch.saving}
            loadError={autoSwitch.loadError}
            feedback={autoSwitch.feedback}
            onDraftChange={autoSwitch.setDraft}
            onEditingChange={autoSwitch.setEditing}
            onCommit={autoSwitch.commit}
            onCancel={autoSwitch.cancel}
            onToggle={autoSwitch.toggle}
            mainHardLockThresholds={main?.mainAccountHardLock?.enabled === true ? hardLockThresholds(main.mainAccountHardLock.thresholds) : null}
            onRetry={() => {
              autoSwitch.retry();
              void load();
            }}
          />
        )}
        {advancedExtras}
      </CodexAuthAdvancedSettings>

      {activeConfirm && (
        <CodexAccountSwitchModal
          confirm={activeConfirm}
          mainEmail={main?.email}
          accountModeState={accountModeState}
          switchingId={switchingId}
          orderBusy={priorityUpdatingId !== null}
          threshold={poolStrategy && poolStrategy !== "round-robin" ? autoSwitchThreshold : undefined}
          onCancel={() => setConfirm(null)}
          onConfirm={() => { void setActive(activeConfirm.id === "__main__" ? "__main__" : activeConfirm.id); }}
        />
      )}

      {activeUnpinFor && (
        <CodexAccountSwitchModal
          unpin
          confirm={activeUnpinFor}
          mainEmail={main?.email}
          accountModeState={accountModeState}
          switchingId={switchingId}
          orderBusy={priorityUpdatingId !== null}
          onCancel={() => setUnpinFor(null)}
          onConfirm={() => { void unpinAccount(); }}
        />
      )}

      {resetDialog}

      {showAdd && (
        <AddCodexAccountModal
          apiBase={apiBase}
          targetKey={targetKey}
          reauthAccountId={reauthId ?? undefined}
          onClose={closeAddModal}
          onAdded={handleAccountAdded}
        />
      )}
      {modelsNotice && <ProviderModelsNotice
        provider="openai" loading={false} failed={false} providerKnown initialRegistration={false}
        catalogRefreshPending={modelsNotice.catalogRefreshPending}
        onClose={() => setModelsNotice(null)}
        onOpenModels={() => { setModelsNotice(null); navigateHash("models"); }}
      />}
    </div>
  );
}
