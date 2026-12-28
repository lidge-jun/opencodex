import { useTargetOAuthState } from "./use-target-oauth-state";
import { readUsageResponseJson, usageSummary30dResourceKey } from "../usage-summary-resource";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import ProviderWorkspaceShell, { type AddProviderIntent } from "../components/provider-workspace/ProviderWorkspaceShell";
import ProviderDetails from "../components/provider-workspace/ProviderDetails";
import type { ProviderAuthHandlers } from "../components/provider-workspace/types";
import { matchingWorkspacePreset, type CatalogPreset } from "../components/provider-catalog/provider-presets";
import { isAccountProvider, type WorkspaceProvider } from "../provider-workspace/catalog";
import { ensureOpenAiProvider, openAiAccountProviderState, OpenAiEnableError } from "../provider-payload";
import { oauthTosRisk } from "../oauth-tos-risk";
import { ToastNotice, type NoticeTone } from "../ui";
import { IconPlus } from "../icons";
import { useT } from "../i18n/shared";
import { useProviderAccountPools, type AccountSelectionTarget } from "../hooks/useProviderAccountPools";
import { useCodexAccountPool } from "../hooks/useCodexAccountPool";
import { useJsonConfigEditor } from "../hooks/useJsonConfigEditor";
import { createProviderDraftStore, providerDraftTargetLabel } from "../provider-workspace/target-drafts";
import { useLegacyTargetPreflightNotice } from "./use-legacy-target-preflight-notice";
import { useKeyedClientResource } from "../client-resource";
import { readSessionListCache } from "../session-list-cache";
import type { ProvidersConfig } from "./providers-shared";
import { useProvidersOAuth } from "./use-providers-oauth";
import { useProvidersCrud } from "./use-providers-crud";
import { useProvidersFetch } from "./use-providers-fetch";
import { ProvidersPageModals } from "./providers-page-modals";
import { VllmAdapterDialog } from "../components/VllmAdapterWarning";
import { buildAccountLoginStatus, buildAddModalAccountRows } from "./providers-page-utils";
import type { CodexAccountMutationCompletion } from "../codex-account-mutation";
import { useProviderModelsNotice } from "./use-provider-models-notice";
import { navigateHash } from "../hash-routing";
import { jevAutoCreateHash } from "../app-routing";
import { canCreateJevAutoFrom } from "../jev-decision-service";
import { useProviderSettingsDeepLink } from "./providers-deep-link";
import { subscribeKiroDeviceFinal } from "../kiro-device-login-finalizer";
import { useColabEntry } from "../components/google-colab/entry";
import { GOOGLE_COLAB_PROVIDER_ID } from "../../../src/providers/login-only";
import type { BrowserLaunch } from "../oauth-browser-launch";
import { oauthCredentialSiblingsOf, oauthCredentialSlot } from "../../../src/oauth/credential-siblings";

/** The page's real refresh tickets: only the captured report epoch and account read can settle them. */
// oxlint-disable-next-line react/only-export-components -- keep the page-owned coordinator and its direct race tests in the authorized owner.
export function useQuotaRefreshCoordinator(apiBase: string) {
  const [quotaRefresh, setQuotaRefresh] = useState({ epoch: 0, force: false });
  const epochRef = useRef(0);
  const mountedRef = useRef(true);
  const ticketsRef = useRef(new Map<number, {
    resolve: (ok: boolean) => void;
    accounts?: boolean;
    report?: boolean;
  }>());
  const cancelTickets = useCallback(() => {
    for (const ticket of ticketsRef.current.values()) ticket.resolve(false);
    ticketsRef.current.clear();
  }, []);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; cancelTickets(); };
  }, [apiBase, cancelTickets]);
  const invalidateProviderQuotas = useCallback((force = false) => {
    cancelTickets();
    const epoch = ++epochRef.current;
    if (mountedRef.current) setQuotaRefresh({ epoch, force });
    return epoch;
  }, [cancelTickets]);
  const finish = useCallback((epoch: number, part: "accounts" | "report", ok: boolean) => {
    const ticket = ticketsRef.current.get(epoch);
    if (!ticket || !mountedRef.current) return;
    ticket[part] = ok;
    if (ticket.accounts !== undefined && ticket.report !== undefined) {
      ticketsRef.current.delete(epoch);
      ticket.resolve(ticket.accounts && ticket.report);
    }
  }, []);
  const settleQuotaRefresh = useCallback((ok: boolean, epoch: number) => finish(epoch, "report", ok), [finish]);
  const beginQuotaRefresh = useCallback((readAccounts?: () => Promise<boolean>): Promise<boolean> => {
    if (!mountedRef.current) return Promise.resolve(false);
    const epoch = invalidateProviderQuotas(true);
    const settled = new Promise<boolean>(resolve => {
      ticketsRef.current.set(epoch, { resolve, accounts: readAccounts ? undefined : true });
    });
    if (readAccounts) {
      void Promise.resolve().then(readAccounts).then(
        ok => finish(epoch, "accounts", ok),
        () => finish(epoch, "accounts", false),
      );
    }
    return settled;
  }, [finish, invalidateProviderQuotas]);
  return { quotaRefresh, invalidateProviderQuotas, settleQuotaRefresh, beginQuotaRefresh };
}

/** One authenticated SSE connection, with bounded reconnect backoff and scheduler recovery. */
function useAccountSelectionEvents(
  apiBase: string,
  enabled: boolean,
  refresh: (target?: AccountSelectionTarget) => Promise<boolean>,
) {
  const refreshRef = useRef(refresh);
  useLayoutEffect(() => { refreshRef.current = refresh; });
  const recoverRef = useRef<() => void>(() => {});
  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let retryTimer: ReturnType<typeof window.setTimeout> | null = null;
    let retryDelay = 250;
    type Connection = { controller: AbortController; reader?: ReadableStreamDefaultReader<Uint8Array>; lastActivity: number; openedAt?: number };
    let connection: Connection | null = null;
    const clearRetry = () => {
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      retryTimer = null;
    };
    const close = (current: Connection) => {
      current.controller.abort();
      void current.reader?.cancel().catch(() => {});
    };
    const connect = () => {
      if (stopped || connection) return;
      clearRetry();
      const current: Connection = { controller: new AbortController(), lastActivity: Date.now() };
      connection = current;
      void (async () => {
        try {
          // Native EventSource cannot send the session/relay headers installed by api.ts.
          const response = await fetch(`${apiBase}/api/accounts/events`, {
            signal: current.controller.signal, credentials: "same-origin", headers: { Accept: "text/event-stream" },
          });
          if (!response.ok || !response.headers.get("content-type")?.includes("text/event-stream") || !response.body) {
            throw new Error("Account selection stream unavailable");
          }
          if (stopped || current.controller.signal.aborted) { await response.body.cancel(); return; }
          const reader = response.body.getReader();
          current.reader = reader;
          current.openedAt = Date.now();
          const decoder = new TextDecoder();
          const revisions = new Map<string, number>();
          const pending = new Map<string, AccountSelectionTarget>();
          let refreshAll = false;
          let queued = false;
          const flush = () => {
            if (queued) return;
            queued = true;
            void Promise.resolve().then(async () => {
              queued = false;
              if (stopped || current.controller.signal.aborted) return;
              const targets = refreshAll ? [undefined] : [...pending.values()];
              refreshAll = false;
              pending.clear();
              await Promise.all(targets.map(target => refreshRef.current(target)));
            }).catch(() => { /* The recovery tick retries failed invalidation reads. */ });
          };
          let buffer = "";
          let event = "";
          let data: string[] = [];
          let frameSize = 0;
          const dispatch = () => {
            let value: { provider?: unknown; kind?: unknown; revision?: unknown };
            try { value = JSON.parse(data.join("\n")) as typeof value; } catch { return; }
            if (!value || typeof value !== "object" || typeof value.revision !== "number" || !Number.isSafeInteger(value.revision) || value.revision < 0) return;
            if (event === "ready") {
              revisions.clear();
              refreshAll = true;
              flush();
            } else if (event === "account-selection" && typeof value.provider === "string" && value.provider
              && (value.kind === "oauth" || value.kind === "api-key")) {
              const key = `${value.kind}:${value.provider}`;
              if (value.revision <= (revisions.get(key) ?? -1)) return;
              revisions.set(key, value.revision);
              pending.set(key, { provider: value.provider, kind: value.kind });
              // One login can serve several rows (kimi, kimi-responses); the event names the slot.
              if (value.kind === "oauth") {
                const slot = oauthCredentialSlot(value.provider);
                for (const row of [slot, ...oauthCredentialSiblingsOf(slot)]) {
                  if (row !== value.provider) pending.set(`${value.kind}:${row}`, { provider: row, kind: value.kind });
                }
              }
              flush();
            }
          };
          while (!stopped && !current.controller.signal.aborted) {
            const chunk = await reader.read();
            if (chunk.done) break;
            current.lastActivity = Date.now();
            buffer += decoder.decode(chunk.value, { stream: true });
            let end: number;
            while ((end = buffer.indexOf("\n")) !== -1) {
              const line = buffer.slice(0, end).replace(/\r$/, "");
              buffer = buffer.slice(end + 1);
              frameSize += line.length;
              if (frameSize > 16_384) throw new Error("Account selection event too large");
              if (!line) { dispatch(); event = ""; data = []; frameSize = 0; }
              else if (line.startsWith("event:")) event = line.slice(6).replace(/^ /, "");
              else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
            }
            if (buffer.length + frameSize > 16_384) throw new Error("Account selection event too large");
          }
        } catch {
          // api.ts owns authentication. Transport failures follow the same retry path as EOF.
        } finally {
          close(current);
          if (connection === current) {
            connection = null;
            if (!stopped) {
              // Only a stable connection resets backoff; repeated ready-then-EOF cannot spin.
              if (current.openedAt !== undefined && Date.now() - current.openedAt >= 10_000) retryDelay = 250;
              const delay = retryDelay;
              retryDelay = Math.min(retryDelay * 2, 5_000);
              retryTimer = window.setTimeout(() => { retryTimer = null; connect(); }, delay);
            }
          }
        }
      })();
    };
    const recover = () => {
      // Also retire a hung handshake or a silent connection that lost its heartbeat.
      if (connection && Date.now() - connection.lastActivity > 60_000) { close(connection); connection = null; }
      connect();
    };
    recoverRef.current = recover;
    connect();
    return () => {
      stopped = true;
      recoverRef.current = () => {};
      clearRetry();
      if (connection) close(connection);
    };
  }, [apiBase, enabled]);
  return useCallback(() => recoverRef.current(), []);
}

export default function Providers({ apiBase, targetKey, targetLabel }: { apiBase: string; targetKey?: string; targetLabel?: string }) {
  const t = useT();
  const draftTargetKey = targetKey ?? apiBase;
  const draftTargetLabel = targetLabel ?? providerDraftTargetLabel(draftTargetKey);
  const target = useMemo(() => ({ apiBase, targetKey: draftTargetKey }), [apiBase, draftTargetKey]);
  const configCacheKey = `ocx.providers.config.v1:${encodeURIComponent(draftTargetKey)}`;
  const seededConfig = useMemo(() => readSessionListCache<ProvidersConfig>(configCacheKey), [configCacheKey]);
  // Config belongs to the target that answered it. A late response from the previous
  // target is ignored, and the first paint after a switch never renders the old server's
  // providers under the new server's save callbacks.
  const [configSnapshot, setConfigSnapshot] = useState<{ target: object; config: ProvidersConfig | null }>(
    () => ({ target, config: seededConfig }),
  );
  const config = configSnapshot.target === target ? configSnapshot.config : seededConfig;
  const currentTargetRef = useRef(target);
  useLayoutEffect(() => { currentTargetRef.current = target; }, [target]);
  const setConfig = useCallback<React.Dispatch<React.SetStateAction<ProvidersConfig | null>>>((next) => {
    if (currentTargetRef.current !== target) return;
    setConfigSnapshot(current => {
      const base = current.target === target ? current.config : seededConfig;
      return { target, config: typeof next === "function" ? next(base) : next };
    });
  }, [seededConfig, target]);
  /** In-memory only; a target switch parks its drafts here for the return trip. */
  const draftStore = useMemo(() => createProviderDraftStore(), []);
  const [adding, setAdding] = useState(false);
  const [status, setStatus] = useState("");
  const [statusOk, setStatusOk] = useState(false);
  const [statusTone, setStatusTone] = useState<NoticeTone>("err");
  /** Bumped on every notify so repeated identical success toasts restart the dismiss timer. */
  const [statusRevision, setStatusRevision] = useState(0);
  const { oauthProviders, setOauthProviders, oauthStatus, setOauthStatus } = useTargetOAuthState(apiBase, draftTargetKey);
  const [busy, setBusy] = useState<string | null>(null);
  const [loginInfo, setLoginInfo] = useState<{ provider: string; url?: string; instructions?: string; deviceCode?: string; browserLaunch?: BrowserLaunch } | null>(null);
  const [workspaceSelected, setWorkspaceSelected] = useState<string | null>(null);
  const [addIntent, setAddIntent] = useState<AddProviderIntent | null>(null);
  const [removeConfirmName, setRemoveConfirmName] = useState<string | null>(null);
  /** Kiro has no browser OAuth: Add Provider → Accounts opens the same sign-in chooser as the workspace. */
  const [kiroLogin, setKiroLogin] = useState<{ addAccount: boolean } | null>(null);
  const kiroLoginTriggerRef = useRef<HTMLButtonElement | null>(null);
  // A destructive confirmation and the Kiro sign-in chooser belong to the target that opened
  // them. Close them when the logical target changes so the next confirm cannot delete a
  // same-named provider on the new server and the chooser cannot reopen against it. This runs
  // here because a target without cached config renders the loading state, which unmounts the modals.
  const [removeConfirmIdentity, setRemoveConfirmIdentity] = useState(draftTargetKey);
  if (removeConfirmIdentity !== draftTargetKey) {
    setRemoveConfirmIdentity(draftTargetKey);
    setRemoveConfirmName(null);
    setKiroLogin(null);
  }
  /** ChatGPT/Codex login from Add Provider → Accounts (uses /api/codex-auth, not /api/oauth). */
  const [codexLoginOpen, setCodexLoginOpen] = useState(false);
  const [modelsRefreshToken, setModelsRefreshToken] = useState(0);
  // `accountId` rides along so acknowledging the warning continues the SAME operation.
  // Without it, a reauth that reached the modal would resume as a plain login and target
  // the active account instead of the one the user clicked.
  const [oauthTosPending, setOauthTosPending] = useState<
    { provider: string; addAccount: boolean; accountId?: string } | null
  >(null);
  /** Bumped after OAuth login so ProviderDetails switches to the Accounts tab. */
  const [accountsFocus, setAccountsFocus] = useState<{ token: number; provider: string | null; add?: boolean }>({
    token: 0,
    provider: null,
  });
  const aliveRef = useRef(true);
  // Which apiBase this instance has already bootstrapped. StrictMode double-invokes the mount
  // effect and its deferred load is deliberately uncancellable, so the guard lives here.
  const bootstrapKeyRef = useRef<string | null>(null);
  const removeBusyRef = useRef(false);

  const notify = useCallback((msg: string, ok: boolean = true, tone?: NoticeTone) => {
    setStatus(msg);
    setStatusOk(ok);
    setStatusTone(tone ?? (ok ? "ok" : "err"));
    setStatusRevision(revision => revision + 1);
  }, []);

  const clearStatus = useCallback(() => {
    setStatus("");
    setStatusOk(false);
    setStatusTone("err");
  }, []);

  useLegacyTargetPreflightNotice(draftTargetKey, () => notify(t("prov.legacyTargetPreflight"), false, "warn"));

  const notifyCodexCompletion = useCallback((completion: CodexAccountMutationCompletion) => {
    if (completion.validationPending || completion.catalogRefreshPending) {
      setStatus(t(completion.validationPending ? "pws.healthLabel.validationPending" : "codexAuth.catalogRefreshPending"));
      setStatusOk(false);
      setStatusTone("warn");
      setStatusRevision(revision => revision + 1);
      return;
    }
    notify(t("codexAuth.accountAdded"), true);
  }, [notify, t]);

  useEffect(() => { aliveRef.current = true; return () => { aliveRef.current = false; }; }, []);

  // Success toasts are transient; errors stay until the next notify or dismiss.
  useEffect(() => {
    if (!status || !statusOk) return;
    const timer = window.setTimeout(clearStatus, 4500);
    return () => window.clearTimeout(timer);
  }, [status, statusOk, statusRevision, clearStatus]);

  const revealProviderAccounts = useCallback((provider: string, add = false) => {
    setAdding(false);
    setAddIntent(null);
    setWorkspaceSelected(provider);
    setAccountsFocus(previous => ({ token: previous.token + 1, provider, add }));
  }, []);
  // Providers hash sync is owned by App (passive replaceHash / deliberate navigateHash).
  // The one query it keeps here, `#providers?provider=<name>`, opens that provider's settings;
  // with `&tab=accounts` (the header quota strip) it opens the provider's Accounts tab instead.
  const settingsFocus = useProviderSettingsDeepLink(
    config ? [...Object.keys(config.providers), GOOGLE_COLAB_PROVIDER_ID] : null,
    workspaceSelected,
    setWorkspaceSelected,
    revealProviderAccounts,
  );

  const colab = useColabEntry({
    apiBase, targetKey: draftTargetKey, open: workspaceSelected === GOOGLE_COLAB_PROVIDER_ID,
    onClose: () => setWorkspaceSelected(null), notify,
  });

  // Warm the Add Provider catalog cache while the page is open so opening the
  // modal does not wait on a cold /api/provider-presets round-trip (~same key as
  // AddProviderModal). Prefetch usage too so the catalog does not paint alpha then
  // re-rank when the slow usage probe (~5s cold) finally returns.
  const presetResource = useKeyedClientResource(
    `add-provider-presets:${draftTargetKey}`,
    [apiBase, draftTargetKey],
    async (signal) => {
      const res = await fetch(`${apiBase}/api/provider-presets`, { signal });
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json() as { providers?: CatalogPreset[] };
      return Array.isArray(data.providers) && data.providers.length > 0 ? data.providers : null;
    },
  );
  useKeyedClientResource(
    usageSummary30dResourceKey(apiBase, "all", draftTargetKey),
    [apiBase],
    async (signal) => {
      const res = await fetch(`${apiBase}/api/usage?range=30d`, { signal });
      return await readUsageResponseJson<{ providers?: Array<{ provider: string; requests: number }> }>(res);
    },
    { deadlineMs: 60_000 }, // shared usage-summary key: all four subscribers raise the deadline together
  );
  /*
   * Quota revalidation is driven by an explicit revision, not by anything derived from
   * `accountSets`.
   *
   * The derived key was a sorted `provider:activeAccountId` string, which looked stable but
   * is not: on a cold load each provider's account response arrives separately and fills in
   * its own `activeAccountId`, so the joined string changed once per provider and the shell's
   * quota effect re-ran with it. Measured on this checkout: six `/api/provider-quotas` reads
   * inside 15ms where one answers the question.
   *
   * A counter only moves when something actually invalidates the quotas, so account arrival
   * is silent while every real mutation path still forces a re-read.
   */
  const { quotaRefresh, invalidateProviderQuotas, settleQuotaRefresh, beginQuotaRefresh } = useQuotaRefreshCoordinator(apiBase);
  const { fetchConfig: refreshConfigResult, fetchOauth, fetchProviderQuotas, invalidateOauthStatusReads, captureOauthStatusRead } = useProvidersFetch({
    apiBase, targetKey: draftTargetKey, t, setConfig, setOauthProviders, setOauthStatus, notify,
    invalidateProviderQuotas,
    configCacheKey,
  });
  const fetchConfig = useCallback(async () => { await refreshConfigResult(); }, [refreshConfigResult]);
  const modelsNotice = useProviderModelsNotice(apiBase, refreshConfigResult);
  const openModelsNotice = modelsNotice.open;
  const onProviderLoginSettled = useCallback((provider: string) => {
    revealProviderAccounts(provider);
    openModelsNotice(provider, false);
  }, [revealProviderAccounts, openModelsNotice]);

  // WP3: one Codex account controller for the whole Providers page, shared by the
  // Overview tab and the Accounts tab so a mutation on either is instantly visible on
  // both. Mounting CodexAccountPool twice used to fork this state.
  const codexPool = useCodexAccountPool(apiBase, true, draftTargetKey);
  // Single source for Codex reauth health: the controller derives it from the same
  // accounts/active pair this page used to poll on its own 30s timer.
  const codexActiveNeedsReauth = codexPool.activeNeedsReauth;

  // Derive openai login status from the shared Codex controller (no duplicate /accounts).
  const oauthStatusWithCodex = useMemo(() => {
    const accounts = codexPool.accounts;
    if (accounts.length === 0 && codexPool.loadState === "loading") return oauthStatus;
    const main = accounts.find(a => a.isMain) ?? accounts[0];
    const mainIsReal = !!main && !!main.email && main.email !== "Codex App login";
    const poolLoggedIn = accounts.some(a => !a.isMain && (a.hasCredential || a.email));
    const codexLoggedIn = mainIsReal || poolLoggedIn;
    const codexEmail = mainIsReal
      ? main?.email
      : (accounts.find(a => !a.isMain && a.email)?.email ?? undefined);
    return {
      ...oauthStatus,
      openai: {
        loggedIn: codexLoggedIn,
        ...(codexEmail ? { email: codexEmail } : {}),
        ...(codexActiveNeedsReauth ? { needsReauth: true } : {}),
      },
    };
  }, [oauthStatus, codexPool.accounts, codexPool.loadState, codexActiveNeedsReauth]);

  const pools = useProviderAccountPools({
    apiBase, targetKey: draftTargetKey, t: t as unknown as Parameters<typeof useProviderAccountPools>[0]["t"],
    config, oauthStatus: oauthStatusWithCodex, aliveRef,
    notify,
    fetchConfig, fetchOauth, fetchProviderQuotas, codexActiveNeedsReauth, invalidateOauthStatusReads, setOauthStatus,
    liveQuotaProvider: workspaceSelected,
  });
  const {
    accountSets, setAccountSets, accountLoadStates, switchingAccounts, pausingAccounts, keyPools, fetchAccountSets, fetchKeyPools, beginAccountLogout,
    refreshAccountRosters, oauthCardProviders, keyCardProviders,
    switchAccount, pauseAccount, setAccountPoolThreshold, setAccountThreshold, setAccountPriority, switchApiKey, pauseApiKey, removeApiKey, addApiKeyValue, editCredentialAlias,
    removeAccount, activeAccountNeedsReauth,
  } = pools;
  const refreshSelection = useCallback((target?: AccountSelectionTarget) => {
    if (target && !(target.kind === "oauth" ? oauthCardProviders : keyCardProviders).includes(target.provider)) return Promise.resolve(true);
    return refreshAccountRosters(target);
  }, [refreshAccountRosters, oauthCardProviders, keyCardProviders]);
  const recoverSelectionStream = useAccountSelectionEvents(apiBase, config !== null, refreshSelection);
  const rosterKey = JSON.stringify([draftTargetKey, apiBase, oauthCardProviders.toSorted(), keyCardProviders.toSorted()]);
  const rosterRecoveryKeyRef = useRef<string | null>(null);
  useKeyedClientResource(`provider-rosters:${rosterKey}`, [rosterKey], async signal => {
    // Existing bootstrap effects own the first enriched reads. This resource is recovery only.
    if (rosterRecoveryKeyRef.current !== rosterKey) { rosterRecoveryKeyRef.current = rosterKey; return true; }
    recoverSelectionStream();
    return refreshAccountRosters(undefined, signal);
  }, { enabled: config !== null, pollMs: 30_000 });
  const jsonEditor = useJsonConfigEditor({
    apiBase, targetKey: draftTargetKey, config,
    vllmCatalogAdapter: presetResource.data?.find(p => p.id === "vllm")?.adapter,
    notify,
    fetchConfig, fetchProviderQuotas, onSaved: added => {
      if (added.length) {
        if (added.length === 1) setWorkspaceSelected(current => current ?? added[0]!);
        modelsNotice.open(added, true);
      }
      setModelsRefreshToken(n => n + 1);
    },
    t: t as unknown as Parameters<typeof useJsonConfigEditor>[0]["t"],
  });
  const {
    draft, setDraft, jsonEditorOpen, jsonSaving, jsonLeaveOpen,
    saveConfig, openJsonEditor, discardJsonEditor, requestCloseJsonEditor, restoreJsonEditor,
    jsonIsDirty, jsonConflict, jsonConflicts, useSavedJsonValues, keepJsonDraft, setJsonLeaveOpen,
  } = jsonEditor;

  /**
   * Force a fresh quota read for one provider and resolve with what actually happened.
   *
   * Declared here because it needs `fetchAccountSets` from the account-pool hook above.
   * Per-account bars come from a different read (`&quota=1` inside `fetchAccountSets`),
   * so both must fire or the rows beside each account keep their old numbers. That read's
   * forced enrichment must settle as well as the matching provider-report epoch.
   */
  const refreshProviderQuota = useCallback((provider: string): Promise<boolean> => {
    const configured = config?.providers[provider];
    const mode = configured?.authMode;
    const readAccounts = configured && isAccountProvider(provider, configured)
      ? () => codexPool.load(true, { validatePending: true })
      : mode === "oauth"
        ? () => fetchAccountSets([provider], true)
        : mode === "forward" || mode === "local"
          ? undefined
          : () => fetchKeyPools([provider], true);
    return beginQuotaRefresh(readAccounts);
  }, [config, codexPool, fetchAccountSets, fetchKeyPools, beginQuotaRefresh]);

  /**
   * Force a fresh read of EVERY provider's quota, for the overview where no provider
   * is selected.
   *
   * Deliberately without `fetchAccountSets`: that is the per-account enrichment read
   * the account panels use, it costs two upstream requests per OAuth provider, and the
   * overview renders provider-level bars from `quotaReports` rather than account sets.
   * `/api/provider-quotas?refresh=1` already fans out across every configured provider
   * server-side, so this is one request that answers exactly what the overview shows.
   */
  const refreshAllProviderQuotas = useCallback((): Promise<boolean> => {
    return beginQuotaRefresh();
  }, [beginQuotaRefresh]);

  useEffect(() => {
    // Deferred by a microtask, not a timer. A timer had to be cancelled in cleanup, so navigating
    // away within the same tick dropped both requests with nothing to retry them and the page came
    // back empty on the next visit. A microtask cannot be cancelled, so the requests always go out.
    // Guarded per identity because StrictMode double-invokes this effect on mount and an
    // uncancellable microtask would otherwise bootstrap the page twice.
    // Quotas: the workspace shell owns this page's /api/provider-quotas read, including the
    // forced ?refresh=1 fan-out — do not double-fetch on mount. The header QuotaSummaryBar
    // keeps its own separate, passive 60s read of the same endpoint.
    if (bootstrapKeyRef.current === draftTargetKey) return;
    bootstrapKeyRef.current = draftTargetKey;
    void Promise.resolve().then(() => {
      void fetchConfig();
      void fetchOauth();
    });
  }, [apiBase, draftTargetKey, fetchConfig, fetchOauth]);

  const bumpModelsRefresh = () => setModelsRefreshToken(n => n + 1);

  const { cancelLoginOAuth, loginOAuth, logoutOAuth, onNativeLoginSettled, loginCapture, loginEndedCapture } = useProvidersOAuth({
    apiBase, targetKey: draftTargetKey, t, aliveRef, accountSets, setAccountSets,
    setBusy, setStatus, setLoginInfo, setOauthStatus, invalidateOauthStatusReads, captureOauthStatusRead, beginAccountLogout, notify,
    fetchConfig, fetchOauth, fetchAccountSets, fetchProviderQuotas, bumpModelsRefresh,
    onLoginSettled: onProviderLoginSettled,
  });
  const nativeSettledRef = useRef(onNativeLoginSettled);
  useEffect(() => { nativeSettledRef.current = onNativeLoginSettled; }, [onNativeLoginSettled]);
  useEffect(() => subscribeKiroDeviceFinal(apiBase, outcome => {
    void nativeSettledRef.current("kiro", outcome).catch(() => {
      // The handler owns the outcome notice and catches expected roster errors;
      // an unexpected callback failure must not become an unhandled rejection.
    });
  }), [apiBase]);

  const { removeProvider, confirmRemoveProvider, setProviderDisabled, setDefaultProvider, updateProvider } = useProvidersCrud({
    apiBase, targetKey: draftTargetKey, t, removeBusyRef, workspaceSelected, setWorkspaceSelected, setRemoveConfirmName,
    notify, fetchConfig, fetchOauth, fetchProviderQuotas,
    onProviderRemoved: name => draftStore.clear(draftTargetKey, name),
    // Mode PATCHes clear quota caches and thread affinity; the shared controller
    // must re-read /active (with quota) so both tabs show the post-switch state.
    refreshCodexAccount: () => codexPool.load(true),
  });

  /**
   * The single warning-aware entry point for every OAuth login.
   *
   * Reauthentication used to call `loginOAuth` directly, so a user who had already logged
   * in could refresh a high-risk credential without ever seeing the ToS modal — the map
   * gated the first login and nothing after it.
   */
  const requestLoginOAuth = (name: string, addAccount = false, accountId?: string) => {
    // A shared-login row (Kimi (Responses)) signs in through its owner and republishes only itself.
    const provider = oauthCredentialSlot(name);
    const row = provider !== name ? name : undefined;
    if (busy === provider) return;
    if (oauthTosRisk(provider)) {
      setOauthTosPending({ provider, addAccount, ...(accountId ? { accountId } : {}) });
      return;
    }
    void loginOAuth(provider, addAccount, accountId, false, row);
  };

  if (!config) {
    return (
      <>
        <div className="page-head">
          <h2>{t("nav.providers")}</h2>
        </div>
        {status
          ? <ToastNotice tone={statusTone} onDismiss={clearStatus} dismissLabel={t("common.close")}>{status}</ToastNotice>
          : (
            <div className="providers-workspace providers-workspace--boot" aria-busy="true">
              <div className="providers-workspace-rail providers-workspace-rail--boot" aria-hidden="true" />
              <div className="providers-workspace-main">
                <p className="muted"><span className="spin" aria-hidden="true" /> {t("prov.loadingConfig")}</p>
              </div>
            </div>
          )}
      </>
    );
  }

  const addModalAccountRows = buildAddModalAccountRows(config, oauthProviders, t, colab.available);
  const accountLoginStatus: ReturnType<typeof buildAccountLoginStatus> = {
    ...buildAccountLoginStatus(config, oauthStatusWithCodex),
    ...(colab.status ? { [GOOGLE_COLAB_PROVIDER_ID]: colab.status } : {}),
  };
  const isForwardProvider = (name: string) => config.providers[name]?.authMode === "forward";

  const onAccountLogin = async (provider: string, addAccount = false) => {
    if (provider === "openai") {
      if (busy === "openai") return;
      const configured = config.providers.openai;
      const state = openAiAccountProviderState(configured);
      if (state === "invalid") {
        notify(t("codexAuth.openaiMissing"), false);
        return;
      }
      if (state === "absent" || state === "disabled") {
        setBusy("openai");
        try {
          await ensureOpenAiProvider(apiBase, state);
          await fetchConfig();
        } catch (error) {
          if (error instanceof OpenAiEnableError) {
            notify(t(error.i18nKey), false);
          } else {
            notify(error instanceof Error ? error.message : t("prov.saveFailed"), false);
          }
          return;
        } finally {
          if (aliveRef.current) setBusy(current => current === "openai" ? null : current);
        }
      }
      setCodexLoginOpen(true);
      return;
    }
    if (isForwardProvider(provider)) {
      setCodexLoginOpen(true);
      return;
    }
    // The Antigravity CLI owns its login: its Accounts tab asks for a label and opens the sign-in.
    if (config.providers[provider]?.adapter === "agy-acp") {
      revealProviderAccounts(provider, true);
      return;
    }
    // API-key rows have no OAuth login path (catalog hides the button).
    if (config.providers[provider]?.authMode === "oauth" || oauthProviders.includes(provider)) {
      if (provider === "kiro") {
        // The generic login only imports a local kiro-cli token or asks for a pasted one, which
        // leaves a remote dashboard with no way to sign in. Offer the device-code methods instead.
        const active = document.activeElement;
        kiroLoginTriggerRef.current = active?.tagName === "BUTTON" ? active as HTMLButtonElement : null;
        setKiroLogin({ addAccount });
        return;
      }
      requestLoginOAuth(provider, addAccount);
    }
  };

  const onAccountManage = (provider: string) => {
    revealProviderAccounts(provider);
  };

  const authHandlers: ProviderAuthHandlers = {
    onLogin: requestLoginOAuth,
    onNativeLoginSettled,
    onCancelLogin: cancelLoginOAuth,
    onLogout: logoutOAuth,
    onReauth: (provider, accountId) => requestLoginOAuth(provider, true, accountId),
    onSwitchAccount: switchAccount,
    onPauseAccount: pauseAccount,
    pendingAffinityResets: pools.pendingAffinityResets,
    onRetryAffinityReset: pools.retryAffinityReset,
    onAccountPoolThreshold: setAccountPoolThreshold,
    onAccountThreshold: setAccountThreshold,
    onAccountPriority: setAccountPriority,
    onRemoveAccount: removeAccount,
    onRetryAccounts: async provider => { await fetchAccountSets([provider]); },
    onAddApiKey: addApiKeyValue,
    onSwitchApiKey: switchApiKey,
    onPauseApiKey: pauseApiKey,
    onRemoveApiKey: removeApiKey,
    onEditAlias: editCredentialAlias,
    onRefreshQuota: refreshProviderQuota,
  };

  return (
    <>
      <div className="page-head">
        <h2>{t("nav.providers")}</h2>
        <div className="row">
          <button type="button" className="btn btn-primary" onClick={() => setAdding(true)}><IconPlus />{t("prov.add")}</button>
        </div>
      </div>
      {status && (
        <ToastNotice tone={statusTone} onDismiss={clearStatus} dismissLabel={t("common.close")}>{status}</ToastNotice>
      )}
      <ProviderWorkspaceShell
        key={draftTargetKey}
        onRemoveProvider={removeProvider}
        providers={config.providers as Record<string, WorkspaceProvider>}
        apiBase={apiBase}
        targetKey={draftTargetKey}
        targetLabel={draftTargetLabel}
        defaultProvider={config.defaultProvider}
        selectedName={workspaceSelected}
        onSelect={setWorkspaceSelected}
        onAddProvider={intent => { setAddIntent(intent ?? null); setAdding(true); }}
        onEditConfig={openJsonEditor}
        jsonEditor={{
          open: jsonEditorOpen,
          draft,
          isDirty: jsonIsDirty,
          onDraftChange: setDraft,
          onSave: () => saveConfig(),
          onClose: requestCloseJsonEditor,
          onRestore: restoreJsonEditor,
          conflict: jsonConflict,
          conflicts: jsonConflicts,
          onUseSaved: useSavedJsonValues,
          onKeepDraft: keepJsonDraft,
        }}
        jsonSaving={jsonSaving}
        modelsRefreshToken={modelsRefreshToken}
        fetchDiscovery
        onModelsSettled={modelsNotice.modelsSettled}
        activeAccountNeedsReauth={activeAccountNeedsReauth}
        quotaRefreshEpoch={quotaRefresh.epoch}
        quotaForceRefresh={quotaRefresh.force}
        onQuotaRefreshSettled={settleQuotaRefresh}
        onRefreshAllQuotas={refreshAllProviderQuotas}
        signInOnly={colab.workspace}
        detail={(item, data) => {
          const loginStatus = accountLoginStatus[item.name] ?? oauthStatus[item.name] ?? oauthStatus[oauthCredentialSlot(item.name)];
          return (
          <ProviderDetails
            key={item.name}
            item={item}
            preset={matchingWorkspacePreset(item, presetResource.data ?? [])}
            usageTotals={data.usageTotals}
            modelUsage={data.modelUsage}
            quotaReport={data.quotaReport}
            availableModels={data.availableModels}
            hasLiveModels={data.hasLiveModels}
            selectedModels={data.selectedModels}
            modelRows={data.modelRows}
            modelRevision={data.modelRevision}
            modelRowsReady={data.modelRowsReady}
            onOpenModels={() => navigateHash("models")}
            onOpenConnect={() => navigateHash("integrations")}
            onCreateJevAuto={canCreateJevAutoFrom(item)
              ? () => navigateHash(jevAutoCreateHash(item.name))
              : undefined}
            modelsLoading={data.modelsLoading}
            modelsLoadFailed={data.modelsLoadFailed}
            onRetryModels={data.onRetryModels}
            modelVisibility={data.modelVisibility}
            oauthEmail={loginStatus?.email}
            onDeselect={() => setWorkspaceSelected(null)}
            apiBase={apiBase}
            oauth={loginStatus}
            accounts={accountSets[item.name]?.accounts ?? []}
            keys={keyPools[item.name] ?? []}
            accountLoadState={accountLoadStates[item.name] ?? (item.authMode === "oauth" ? "idle" : "ready")}
            accountsFocusToken={accountsFocus.token}
            accountsFocusProvider={accountsFocus.provider}
            accountsFocusAdd={accountsFocus.add === true}
            settingsFocusToken={settingsFocus.token}
            settingsFocusProvider={settingsFocus.provider}
            settingsFocusField={settingsFocus.field}
            switchingAccountId={switchingAccounts[item.name]?.accountId ?? null}
            pausingAccountId={pausingAccounts[item.name]?.accountId ?? null}
            busyProvider={busy}
            loginHint={loginInfo}
            loginCapture={loginCapture(oauthCredentialSlot(item.name))}
            authHandlers={authHandlers}
            onRefreshQuota={() => refreshProviderQuota(item.name)}
            isDefault={item.name === config.defaultProvider}
            onRemoveProvider={removeProvider}
            onSetDisabled={setProviderDisabled}
            onSetDefault={name => { void setDefaultProvider(name); }}
            onUpdateProvider={updateProvider}
            targetKey={draftTargetKey}
            targetLabel={draftTargetLabel}
            draftStore={draftStore}
            codexController={codexPool}
          />
          );
        }}
      />
      {jsonEditor.vllmConfirmation && <VllmAdapterDialog {...jsonEditor.vllmConfirmation} />}
      <ProvidersPageModals
        apiBase={apiBase}
        targetKey={draftTargetKey}
        config={config}
        adding={adding}
        modelsNotice={modelsNotice.notice ? {
          provider: modelsNotice.notice.context.provider,
          initialRegistration: modelsNotice.notice.context.initialRegistration,
          catalogRefreshPending: modelsNotice.notice.context.catalogRefreshPending,
          loading: modelsNotice.notice.loading,
          failed: modelsNotice.notice.failed,
          providerKnown: modelsNotice.notice.context.providers.every(name => !!config.providers[name]),
          selection: modelsNotice.notice.context.providers.length === 1
            ? config.providers[modelsNotice.notice.context.provider]?.initialModelSelection
            : modelsNotice.notice.context.providers.some(name => config.providers[name]?.initialModelSelection?.status === "pending")
              ? { status: "pending" } : undefined,
          onClose: modelsNotice.close,
          onOpenModels: () => { modelsNotice.close(); navigateHash("models"); },
          onRetry: () => {
            const current = modelsNotice.notice!.context;
            modelsNotice.open(current.providers, current.initialRegistration, current.catalogRefreshPending);
            bumpModelsRefresh();
          },
        } : null}
        addIntent={addIntent}
        busy={busy}
        addModalAccountRows={addModalAccountRows}
        accountLoginStatus={accountLoginStatus}
        accountLoginHint={loginInfo}
        accountLoginCaptures={{ active: loginCapture, ended: loginEndedCapture }}
        removeConfirmName={removeConfirmName}
        removeDefaultProvider={removeConfirmName === config.defaultProvider
          ? Object.entries(config.providers).find(([name, provider]) => name !== removeConfirmName && provider.disabled !== true)?.[0] ?? null
          : null}
        codexLoginOpen={codexLoginOpen}
        kiroLogin={kiroLogin}
        kiroLoginTriggerRef={kiroLoginTriggerRef}
        jsonLeaveOpen={jsonLeaveOpen}
        jsonSaving={jsonSaving}
        oauthTosPending={oauthTosPending}
        onCloseAdd={() => {
          if (busy) void cancelLoginOAuth(busy);
          setAdding(false);
          setAddIntent(null);
        }}
        onAdded={(name) => {
          setAdding(false);
          setAddIntent(null);
          clearStatus();
          setWorkspaceSelected(current => current ?? name);
          modelsNotice.open(name, !config.providers[name]);
          fetchConfig();
          fetchOauth();
          fetchProviderQuotas(true);
          bumpModelsRefresh();
        }}
        onAccountLogin={onAccountLogin}
        onAccountCancelLogin={(provider) => { void cancelLoginOAuth(provider); }}
        onAccountLogout={(provider) => { void logoutOAuth(provider); }}
        onAccountManage={onAccountManage}
        onOpenAdd={fetchOauth}
        onCloseCodexLogin={() => setCodexLoginOpen(false)}
        onCloseKiroLogin={() => setKiroLogin(null)}
        onKiroCli={addAccount => requestLoginOAuth("kiro", addAccount)}
        onKiroSettled={onNativeLoginSettled}
        onCodexAdded={(completion) => {
          setCodexLoginOpen(false);
          notifyCodexCompletion(completion);
          if (!completion.validationPending) {
            setWorkspaceSelected(current => current ?? "openai");
            modelsNotice.open("openai", !config.providers.openai, completion.catalogRefreshPending);
          }
          void fetchConfig();
          void fetchOauth();
          void fetchProviderQuotas(true);
          bumpModelsRefresh();
        }}
        onCancelRemove={() => setRemoveConfirmName(null)}
        onConfirmRemove={() => { void confirmRemoveProvider(removeConfirmName); }}
        onCancelJsonLeave={() => { if (!jsonSaving) setJsonLeaveOpen(false); }}
        onDiscardJson={discardJsonEditor}
        onSaveJson={() => { void saveConfig(); }}
        onCancelOauthTos={() => setOauthTosPending(null)}
        onContinueOauthTos={() => {
          const pending = oauthTosPending;
          if (!pending) return;
          setOauthTosPending(null);
          void loginOAuth(pending.provider, pending.addAccount, pending.accountId, true);
        }}
      />
    </>
  );
}
