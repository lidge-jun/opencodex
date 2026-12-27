import type { AnthropicInstanceId } from "../../../../src/providers/anthropic-instance-id";
/**
 * Opt-in Anthropic OAuth account pool controls (#294).
 * Experimental. The conditions it is meant for are static helper text next to the toggle,
 * with the selection details behind a disclosure: the notice describes how to use the pool,
 * so it is not announced as a live alert. Load and save failures keep their own messages.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../../i18n/shared";
import { useUnifiedPoolCopy } from "../../i18n/unified-pool-copy";
import {
  getPoolSettings,
  putPoolSettings,
  PoolSettingsSaveStateUnknownError,
  type AnthropicModelRouteSummary,
  type PoolCircuitState,
} from "../../pool-settings";
import { isApiTargetCaptureCurrent, targetFetch } from "../../api";
import { useRenderTargetCapture } from "../../use-render-target-capture";
import "../../styles/anthropic-native-messages.css";
import {
  ACCOUNT_POOL_QUOTA_WINDOWS,
  DEFAULT_ACCOUNT_POOL_QUOTA_WINDOW,
  DEFAULT_ACCOUNT_POOL_STICKY_LIMIT,
  DEFAULT_ACCOUNT_POOL_STRATEGY,
  normalizeAccountPoolQuotaWindow,
  normalizeAccountPoolStickyLimit,
  normalizeAccountPoolStrategy,
  parseAccountPoolStickyLimitDraft,
  type AccountPoolQuotaWindow,
  type AccountPoolStrategy,
} from "../../account-pool-strategy";
import AccountPoolStrategyControls from "../AccountPoolStrategyControls";
import PoolSettingsDisclosure from "../PoolSettingsDisclosure";
import CircuitBreakerPill from "../pool/CircuitBreakerPill";
import { Select } from "../../ui";

/** The public guide section that explains pool selection, failover and its limits. */
const ANTHROPIC_POOL_GUIDE_URL = "https://opencodex.me/guides/claude-code/#claude-oauth-account-pool-experimental";

const QUOTA_WINDOW_LABEL_KEYS = {
  "five-hour": "accountPool.quotaWindowFiveHour",
  weekly: "accountPool.quotaWindowWeekly",
  "max-utilization": "accountPool.quotaWindowMaxUtilization",
} as const;

type PoolState = {
  enabled: boolean;
  threshold: number;
  strategy: AccountPoolStrategy;
  stickyLimit: number;
  quotaWindow: AccountPoolQuotaWindow;
  nativeMessages: boolean;
  routes: AnthropicModelRouteSummary[] | null;
  routesError?: string;
  circuitState: PoolCircuitState;
};

/**
 * The enabled status line names only what the selected strategy actually reads
 * (src/oauth/anthropic-routing.ts). Round-robin rotates new sessions and refusal recovery
 * through the ring and reads no usage, threshold or window. Fill-first drains the active
 * account to its threshold in the window, then advances in stable order; at threshold 0 it
 * stays until cooldown or sign-in. Quota keeps a healthy active account under the threshold
 * and otherwise, and during recovery, picks the lowest usage in the window.
 */
function enabledStatus(
  t: ReturnType<typeof useT>,
  strategy: AccountPoolStrategy,
  threshold: number,
  quotaWindow: AccountPoolQuotaWindow,
): string {
  if (strategy === "round-robin") return t("anthropicPool.enabledRoundRobinDesc");
  if (strategy === "reset-near-weighted") return t("accountPool.strategyHintResetNearWeighted");
  const window = t(QUOTA_WINDOW_LABEL_KEYS[quotaWindow]);
  if (strategy === "fill-first") {
    return threshold === 0
      ? t("anthropicPool.enabledFillFirstNoThresholdDesc")
      : t("anthropicPool.enabledFillFirstDesc", { threshold, window });
  }
  return threshold === 0
    ? t("anthropicPool.enabledNoProactiveDesc", { window })
    : t("anthropicPool.enabledDesc", { threshold, window });
}

export default function AnthropicAccountPoolSettings({
  apiBase,
  targetKey,
  provider = "anthropic",
  accountCount,
  refreshVersion = 0,
  onThresholdChange,
}: {
  apiBase: string;
  targetKey?: string;
  provider?: AnthropicInstanceId;
  accountCount: number;
  refreshVersion?: number;
  onThresholdChange?: (threshold: number) => void;
}) {
  const t = useT();
  const tp = useUnifiedPoolCopy();
  // The card's render owns the target for its save.
  const renderCapture = useRenderTargetCapture(apiBase, targetKey);
  const [state, setState] = useState<PoolState | null>(null);
  const [draft, setDraft] = useState("80");
  const [stickyDraft, setStickyDraft] = useState(String(DEFAULT_ACCOUNT_POOL_STICKY_LIMIT));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [warning, setWarning] = useState(false);
  const [reloadRequired, setReloadRequired] = useState(false);
  const [reloadVersion, setReloadVersion] = useState(0);
  const [reloading, setReloading] = useState(false);
  const onThresholdChangeRef = useRef(onThresholdChange);
  const mountedRef = useRef(true);
  const apiBaseRef = useRef(apiBase);
  const providerRef = useRef(provider);
  const saveAbortRef = useRef<AbortController | null>(null);
  const saveRequestIdRef = useRef(0);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      saveRequestIdRef.current += 1;
      saveAbortRef.current?.abort();
      saveAbortRef.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    onThresholdChangeRef.current = onThresholdChange;
    apiBaseRef.current = apiBase;
    providerRef.current = provider;
  }, [apiBase, provider, onThresholdChange]);

  useEffect(() => {
    let cancelled = false;
    const ac = new AbortController();
    // Promise chain rather than async/await: every setter then lives in a `.then`
    // callback guarded by the same `cancelled` flag, which is the shape static analysis
    // (react-doctor no-set-state-after-await-in-effect) can actually verify. The
    // behaviour is unchanged — the guard and the abort controller were already here.
    //
    // Deferred by a microtask, not a timer: a timer had to be cancelled in cleanup, so a
    // mount-then-unmount dropped the request entirely. The abort controller already covers
    // in-flight cancellation, which is the part that actually needs to be cancellable.
    void Promise.resolve()
      // Through the shared pool client, which speaks the one contract every kind answers on.
      .then(() => getPoolSettings(apiBase, provider, (input, init) => fetch(input, init), { signal: ac.signal }))
      .then(settings => {
        if (!settings) throw new Error("load");
        return settings;
      })
      .then(json => {
        if (cancelled) return;
        const nextThreshold = typeof json.autoSwitchThreshold === "number" ? json.autoSwitchThreshold : 80;
        const nextSticky = normalizeAccountPoolStickyLimit(json.stickyLimit);
        setState({
          enabled: json.enabled === true,
          threshold: nextThreshold,
          strategy: normalizeAccountPoolStrategy(json.strategy),
          stickyLimit: nextSticky,
          quotaWindow: normalizeAccountPoolQuotaWindow(json.quotaWindow),
          nativeMessages: json.nativeMessages === true,
          routes: json.routes ?? null,
          routesError: json.routesError,
          circuitState: json.circuitState ?? "closed",
        });
        setDraft(String(nextThreshold));
        onThresholdChangeRef.current?.(nextThreshold);
        setStickyDraft(String(nextSticky));
        setLoadError(false);
        setReloadRequired(false);
        setError(null);
        setWarning(false);
        setReloading(false);
      })
      .catch(() => {
        if (cancelled || ac.signal.aborted) return;
        setLoadError(true);
        setReloading(false);
      });
    return () => {
      cancelled = true;
      ac.abort();
    };
  }, [apiBase, provider, reloadVersion, refreshVersion]);

  const save = useCallback(async (next: {
    enabled: boolean;
    threshold: number;
    strategy: AccountPoolStrategy;
    stickyLimit: number;
    quotaWindow: AccountPoolQuotaWindow;
    nativeMessages: boolean;
    routes?: AnthropicModelRouteSummary[] | null;
  }) => {
    const requestApiBase = apiBase;
    const requestProvider = provider;
    const capture = renderCapture;
    saveAbortRef.current?.abort();
    const controller = new AbortController();
    saveAbortRef.current = controller;
    const requestId = ++saveRequestIdRef.current;
    const previousState = state;
    setSaving(true);
    setError(null);
    setWarning(false);
    try {
      // The client owns the field mapping: `threshold` becomes `autoSwitchThreshold` and the
      // provider is always sent, so no call site can forget either.
      const json = await putPoolSettings(requestApiBase, requestProvider, {
        enabled: next.enabled,
        threshold: next.threshold,
        strategy: next.strategy,
        stickyLimit: next.stickyLimit,
        quotaWindow: next.quotaWindow,
        nativeMessages: next.nativeMessages,
        ...(next.routes !== undefined ? { routes: next.routes } : {}),
      }, (input, init) => targetFetch(capture, input, init), { signal: controller.signal });
      if (
        requestId !== saveRequestIdRef.current
        || !mountedRef.current
        || apiBaseRef.current !== requestApiBase
        || providerRef.current !== requestProvider
        || controller.signal.aborted
        || !isApiTargetCaptureCurrent(capture)
      ) return;
      if (!json) throw new Error("save");
      const savedThreshold = typeof json.autoSwitchThreshold === "number" ? json.autoSwitchThreshold : next.threshold;
      const savedStrategy = normalizeAccountPoolStrategy(json?.strategy ?? next.strategy);
      const savedSticky = normalizeAccountPoolStickyLimit(json?.stickyLimit ?? next.stickyLimit);
      const savedWindow = normalizeAccountPoolQuotaWindow(json?.quotaWindow ?? next.quotaWindow);
      setState({
        enabled: json.enabled ?? next.enabled,
        threshold: savedThreshold,
        strategy: savedStrategy,
        stickyLimit: savedSticky,
        quotaWindow: savedWindow,
        nativeMessages: json.nativeMessages === true,
        routes: next.routes === null ? null : (json.routes ?? previousState?.routes ?? null),
        routesError: next.routes === null ? undefined : json.routesError,
        circuitState: json.circuitState ?? previousState?.circuitState ?? "closed",
      });
      setDraft(String(savedThreshold));
      onThresholdChangeRef.current?.(savedThreshold);
      setStickyDraft(String(savedSticky));
      setWarning(json.warning === "config_bookkeeping_failed");
    } catch (failure) {
      if (
        requestId !== saveRequestIdRef.current
        || !mountedRef.current
        || apiBaseRef.current !== requestApiBase
        || providerRef.current !== requestProvider
        || controller.signal.aborted
      ) return;
      if (failure instanceof PoolSettingsSaveStateUnknownError) {
        setState(null);
        setReloadRequired(true);
        setLoadError(false);
        setError(null);
        return;
      }
      setError(t("anthropicPool.saveFailed"));
      if (previousState) {
        setState(previousState);
        setDraft(String(previousState.threshold));
        setStickyDraft(String(previousState.stickyLimit));
      }
    } finally {
      const ownsSave = saveRequestIdRef.current === requestId && saveAbortRef.current === controller;
      if (ownsSave) saveAbortRef.current = null;
      if (ownsSave && mountedRef.current && apiBaseRef.current === requestApiBase && providerRef.current === requestProvider) setSaving(false);
    }
  }, [apiBase, provider, renderCapture, state, t]);

  const enabled = state?.enabled === true;
  const threshold = state?.threshold ?? 80;
  const strategy = state?.strategy ?? DEFAULT_ACCOUNT_POOL_STRATEGY;
  const stickyLimit = state?.stickyLimit ?? DEFAULT_ACCOUNT_POOL_STICKY_LIMIT;
  const quotaWindow = state?.quotaWindow ?? DEFAULT_ACCOUNT_POOL_QUOTA_WINDOW;
  const nativeMessages = state?.nativeMessages ?? true;
  const usesConfigurableQuotaWindow = strategy !== "reset-near-weighted";
  // The window is inert ONLY under round-robin, which never scores a usage bar at any stage.
  //
  // A 0 threshold is not inertness: it disables PROACTIVE usage-based switching, but
  // new-session selection and 429 recovery still consult the configured window (see
  // pickLowestUsage / rotateAnthropicAccountOn429). Treating fill-first + threshold 0 as
  // inert told operators the window had no effect when it still governed two routing stages.
  const quotaWindowInert = strategy === "round-robin";
  const loading = reloading || (state === null && !loadError && !reloadRequired);
  // Always allow turning the pool off; only block enabling when fewer than 2 accounts.
  const controlsDisabled = loading || saving || loadError || reloadRequired;
  const toggleDisabled = controlsDisabled || (!enabled && accountCount < 2);
  // Collapsed, the card is its title and switch. A disabled switch still says why: a failed load,
  // or too few accounts to turn the pool on. The rest of the status line waits behind the title.
  const switchBlockedByLoad = loadError && !reloadRequired;
  const switchBlockedByAccounts = !controlsDisabled && !enabled && accountCount < 2;

  return (
    <div className="card anthropic-pool-card" aria-busy={loading || saving}>
      <PoolSettingsDisclosure
        cardId={provider}
        title={t("anthropicPool.title")}
        notice={(switchBlockedByLoad || switchBlockedByAccounts) && (
          <div className="card-sub anthropic-pool-card__blocked">
            {switchBlockedByLoad ? t("anthropicPool.loadFailed") : t("anthropicPool.needTwoAccounts")}
          </div>
        )}
        control={
          <span className="unified-pool-bar__head-controls">
            {state && state.circuitState !== "closed" && (
              <CircuitBreakerPill state={state.circuitState} showClosed={false} />
            )}
            <button
              type="button"
              className={`toggle ${enabled ? "on" : ""}`}
              disabled={toggleDisabled}
              aria-pressed={reloadRequired ? undefined : enabled}
              aria-label={t("anthropicPool.title")}
              title={enabled ? t("anthropicPool.on") : t("anthropicPool.off")}
              onClick={() => {
                void save({
                  enabled: !enabled,
                  threshold,
                  strategy,
                  stickyLimit,
                  quotaWindow,
                  nativeMessages,
                });
              }}
            >
              <span className="toggle-knob" />
            </button>
          </span>
        }
      >
        {!switchBlockedByLoad && (
          <div className="card-sub anthropic-pool-card__status">
            {reloadRequired
              ? t("anthropicPool.saveStateUnknown")
              : loading
                ? t("common.loading")
                : enabled
                  ? enabledStatus(t, strategy, threshold, quotaWindow)
                  : t("anthropicPool.disabledDesc")}
          </div>
        )}

        <p className="card-sub anthropic-pool-card__notice">
          {t("anthropicPool.experimentalWarning")}
        </p>

        {accountCount < 2 && !switchBlockedByAccounts && (
          <div className="card-sub" style={{ marginTop: 8 }}>{t("anthropicPool.needTwoAccounts")}</div>
        )}

        <details className="anthropic-pool-card__details">
          <summary>{t("anthropicPool.detailsSummary")}</summary>
          <p>{t("anthropicPool.detailsEnabling")}</p>
          <p>{t("anthropicPool.detailsFailover")}</p>
          <p>{t("anthropicPool.detailsActivity")}</p>
          <label className="anthropic-pool-card__native-messages">
            <input
              type="checkbox"
              checked={state ? nativeMessages : false}
              disabled={controlsDisabled || !state}
              aria-label={t("anthropicPool.nativeMessagesLabel")}
              aria-describedby="anthropic-pool-native-messages-help"
              onChange={(event) => {
                void save({ enabled, threshold, strategy, stickyLimit, quotaWindow, nativeMessages: event.target.checked });
              }}
            />
            <span className="anthropic-pool-card__native-messages-copy">
              <span className="field-label">{t("anthropicPool.nativeMessagesLabel")}</span>
              <span id="anthropic-pool-native-messages-help" className="card-sub">{t("anthropicPool.nativeMessagesHelp")}</span>
            </span>
          </label>
          <p>
            <a href={ANTHROPIC_POOL_GUIDE_URL} target="_blank" rel="noreferrer">{t("anthropicPool.detailsGuide")}</a>
          </p>
        </details>

        {enabled && state && (
          <>
            {usesConfigurableQuotaWindow && <label className="field anthropic-pool-card__field">
              <span className="field-label">{t("anthropicPool.threshold")}</span>
              <input
                className="input mono"
                type="number"
                min={0}
                max={100}
                step={1}
                value={draft}
                disabled={controlsDisabled}
                aria-label={t("anthropicPool.thresholdAria")}
                onChange={(event) => setDraft(event.target.value)}
                onBlur={() => {
                  const parsed = Number(draft);
                  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 100) {
                    setDraft(String(threshold));
                    setError(t("anthropicPool.thresholdInvalid"));
                    return;
                  }
                  if (parsed !== threshold) {
                    void save({
                      enabled: true,
                      threshold: parsed,
                      strategy,
                      stickyLimit,
                      quotaWindow,
                      nativeMessages,
                    });
                  }
                }}
              />
              <div className="card-sub" style={{ marginTop: 4 }}>{t("anthropicPool.thresholdHelp")}</div>
            </label>}

            <AccountPoolStrategyControls
              strategy={strategy}
              stickyDraft={stickyDraft}
              disabled={controlsDisabled}
              strategySelectId="anthropic-pool-strategy"
              stickyInputId="anthropic-pool-sticky-limit"
              onStrategyChange={(next) => {
                if (next === strategy) return;
                void save({
                  enabled: true,
                  threshold,
                  strategy: next,
                  stickyLimit,
                  quotaWindow,
                  nativeMessages,
                });
              }}
              onStickyDraftChange={setStickyDraft}
              onStickyCommit={(nextDraft) => {
                const parsed = parseAccountPoolStickyLimitDraft(nextDraft ?? stickyDraft);
                if (parsed === null) {
                  setStickyDraft(String(stickyLimit));
                  setError(t("accountPool.stickyLimitInvalid"));
                  return;
                }
                if (parsed === stickyLimit) {
                  setStickyDraft(String(parsed));
                  return;
                }
                void save({
                  enabled: true,
                  threshold,
                  strategy,
                  stickyLimit: parsed,
                  quotaWindow,
                  nativeMessages,
                });
              }}
            />

            {usesConfigurableQuotaWindow && <div className="field anthropic-pool-card__field anthropic-pool-card__field--quota-window">
              <span className="field-label">{t("accountPool.quotaWindow")}</span>
              <Select
                id="anthropic-pool-quota-window"
                value={quotaWindow}
                options={ACCOUNT_POOL_QUOTA_WINDOWS.map((value) => ({
                  value,
                  label: t(QUOTA_WINDOW_LABEL_KEYS[value]),
                }))}
                disabled={controlsDisabled || quotaWindowInert}
                label={t("accountPool.quotaWindow")}
                onChange={(next) => {
                  const parsed = normalizeAccountPoolQuotaWindow(next);
                  if (parsed === quotaWindow) return;
                  void save({
                    enabled: true,
                    threshold,
                    strategy,
                    stickyLimit,
                    quotaWindow: parsed,
                    nativeMessages,
                  });
                }}
              />
              <div className="card-sub" style={{ marginTop: 4 }}>{t("accountPool.quotaWindowDesc")}</div>
              <div className="card-sub" style={{ marginTop: 4 }}>
                {quotaWindowInert ? t("accountPool.quotaWindowInert") : t("accountPool.quotaWindowHint")}
              </div>
            </div>}

            <div className="anthropic-routes-box" data-testid="anthropic-pool-routes">
              <div className="anthropic-routes-box__head">
                <span className="field-label">{tp("anthropicRoutesTitle")}</span>
                {(Boolean(state.routes && state.routes.length > 0) || Boolean(state.routesError)) && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={controlsDisabled}
                    onClick={() => {
                      void save({
                        enabled: true,
                        threshold,
                        strategy,
                        stickyLimit,
                        quotaWindow,
                        nativeMessages,
                        routes: null,
                      });
                    }}
                  >
                    {tp("anthropicRoutesClear")}
                  </button>
                )}
              </div>
              {state.routesError && (
                <p role="alert" className="card-sub anthropic-routes-box__error">{tp("anthropicRoutesError")}</p>
              )}
              {state.routes && state.routes.length > 0 ? (() => {
                const seenKeys = new Map<string, number>();
                const routeRows = state.routes.map((route, pos) => {
                  const ruleLabel = route.name || `#${pos + 1}`;
                  const baseKey = `${route.name ?? "rule"}:${route.models.join(",")}:${route.accounts.join(",")}:${route.fallback ? "1" : "0"}`;
                  const occurrence = (seenKeys.get(baseKey) ?? 0) + 1;
                  seenKeys.set(baseKey, occurrence);
                  return {
                    key: occurrence === 1 ? baseKey : `${baseKey}#${occurrence}`,
                    ruleLabel,
                    route,
                  };
                });
                return (
                <ul className="anthropic-routes-box__list">
                  {routeRows.map(({ key, ruleLabel, route }) => (
                      <li key={key} className="anthropic-routes-box__item">
                        <span className="mono">
                          {tp("anthropicRoutesRuleSummary", {
                            label: ruleLabel,
                            models: route.models.join(", "),
                            accounts: route.accounts.join(", "),
                          })}
                        </span>
                        {route.fallback && (
                          <span className="badge badge-muted">{tp("anthropicRoutesFallbackTag")}</span>
                        )}
                      </li>
                  ))}
                </ul>
                );
              })() : !state.routesError ? (
                <div className="card-sub">{tp("anthropicRoutesEmpty")}</div>
              ) : null}
            </div>
          </>
        )}
      </PoolSettingsDisclosure>

      {reloadRequired && (
        <div role="alert" className="anthropic-pool-card__save-warning">
          <p>{t("anthropicPool.saveStateUnknown")}</p>
          {loadError && <p>{t("anthropicPool.loadFailed")}</p>}
          <button type="button" className="btn btn-ghost btn-sm" disabled={reloading} onClick={() => {
            setLoadError(false);
            setReloading(true);
            setReloadVersion(version => version + 1);
          }}>{t("anthropicPool.reloadSettings")}</button>
        </div>
      )}
      {warning && (
        <div role="status" className="anthropic-pool-card__save-warning">{t("anthropicPool.saveWarning")}</div>
      )}
      {error && (
        <div role="alert" className="card-sub" style={{ marginTop: 8, color: "var(--danger, #c44)" }}>
          {error}
        </div>
      )}
    </div>
  );
}
