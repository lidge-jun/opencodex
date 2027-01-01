import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { isApiTargetCaptureCurrent, targetFetch } from "../../api";
import { useT } from "../../i18n/translation-context";
import { useUnifiedPoolCopy } from "../../i18n/unified-pool-copy";
import {
  getPoolSettings,
  putPoolSettings,
  type ApiKeyCacheAffinityMode,
  type PoolCircuitState,
  type PoolSettingsWrite,
} from "../../pool-settings";
import { Select } from "../../ui";
import { useRenderTargetCapture } from "../../use-render-target-capture";
import PoolSettingsDisclosure from "../PoolSettingsDisclosure";
import CircuitBreakerPill from "./CircuitBreakerPill";
import "./unified-pool.css";

interface AccountPoolBarProps {
  apiBase: string;
  targetKey?: string;
  provider: string;
  kind: "generic" | "api-key";
  accountCount: number;
  /** Increment to trigger a lightweight re-read after external mutations (e.g. clear-cooldown). */
  refreshVersion?: number;
}

type BarState = {
  enabled: boolean;
  strategy: string;
  stickyLimit: number;
  threshold: number;
  maxConcurrentPerAccount: number | null;
  cacheAffinity: ApiKeyCacheAffinityMode;
  circuitState: PoolCircuitState;
  inert: boolean;
};

const GENERIC_STRATEGIES = ["quota", "round-robin", "fill-first", "reset-first", "sticky-cache"] as const;
const API_KEY_STRATEGIES = ["default", "fill-first", "round-robin", "quota"] as const;
const CACHE_AFFINITY_MODES: readonly ApiKeyCacheAffinityMode[] = ["auto", "session", "turn", "off"] as const;

export default function AccountPoolBar({
  apiBase,
  targetKey,
  provider,
  kind,
  accountCount,
  refreshVersion = 0,
}: AccountPoolBarProps) {
  const t = useT();
  const tp = useUnifiedPoolCopy();
  const renderCapture = useRenderTargetCapture(apiBase, targetKey);
  const [state, setState] = useState<BarState | null>(null);
  const [kindMismatch, setKindMismatch] = useState(false);
  const [stickyDraft, setStickyDraft] = useState("1");
  const [thresholdDraft, setThresholdDraft] = useState("80");
  const [capDraft, setCapDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState(false);
  const mountedRef = useRef(true);
  const saveAbortRef = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      saveAbortRef.current?.abort();
      saveAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const capture = renderCapture;
    const ac = new AbortController();
    void Promise.resolve()
      .then(() => getPoolSettings(apiBase, provider, (input, init) => targetFetch(capture, input, init), { signal: ac.signal }))
      .then(settings => {
        if (cancelled || !isApiTargetCaptureCurrent(capture)) return;
        if (!settings) {
          setLoadError(true);
          return;
        }
        // Defense-in-depth: never mutate a mismatched pool kind (e.g. an anthropic OAuth pool
        // when rendered in an API-key surface).
        if (settings.kind !== kind) {
          setKindMismatch(true);
          setState(null);
          return;
        }
        const nextSticky = settings.stickyLimit ?? 1;
        const nextThreshold = settings.autoSwitchThreshold ?? 80;
        const nextCap = settings.maxConcurrentPerAccount ?? null;
        setKindMismatch(false);
        setState({
          enabled: settings.enabledEffective,
          strategy: settings.rawStrategy ?? (kind === "api-key" ? "default" : "quota"),
          stickyLimit: nextSticky,
          threshold: nextThreshold,
          maxConcurrentPerAccount: nextCap,
          cacheAffinity: settings.cacheAffinity ?? "auto",
          circuitState: settings.circuitState ?? "closed",
          inert: settings.inert === true,
        });
        setStickyDraft(String(nextSticky));
        setThresholdDraft(String(nextThreshold));
        setCapDraft(nextCap === null ? "" : String(nextCap));
        setLoadError(false);
        setError(null);
      })
      .catch(() => {
        if (cancelled || ac.signal.aborted || !isApiTargetCaptureCurrent(capture)) return;
        setLoadError(true);
      });
    return () => {
      cancelled = true;
      ac.abort();
    };
  }, [apiBase, provider, kind, renderCapture, refreshVersion]);

  const save = useCallback(async (patch: PoolSettingsWrite) => {
    const capture = renderCapture;
    saveAbortRef.current?.abort();
    const ac = new AbortController();
    saveAbortRef.current = ac;
    setSaving(true);
    setError(null);
    try {
      const saved = await putPoolSettings(
        apiBase,
        provider,
        patch,
        (input, init) => targetFetch(capture, input, init),
        { signal: ac.signal },
      );
      if (!mountedRef.current || ac.signal.aborted || !isApiTargetCaptureCurrent(capture)) return;
      if (!saved) {
        setError(tp("saveFailed"));
        return;
      }
      const nextSticky = saved.stickyLimit ?? 1;
      const nextThreshold = saved.autoSwitchThreshold ?? 80;
      const nextCap = saved.maxConcurrentPerAccount ?? null;
      setState({
        enabled: saved.enabledEffective,
        strategy: saved.rawStrategy ?? (kind === "api-key" ? "default" : "quota"),
        stickyLimit: nextSticky,
        threshold: nextThreshold,
        maxConcurrentPerAccount: nextCap,
        cacheAffinity: saved.cacheAffinity ?? "auto",
        circuitState: saved.circuitState ?? "closed",
        inert: saved.inert === true,
      });
      setStickyDraft(String(nextSticky));
      setThresholdDraft(String(nextThreshold));
      setCapDraft(nextCap === null ? "" : String(nextCap));
    } catch {
      if (mountedRef.current && !ac.signal.aborted && isApiTargetCaptureCurrent(capture)) setError(tp("saveFailed"));
    } finally {
      if (saveAbortRef.current === ac) saveAbortRef.current = null;
      if (mountedRef.current && !ac.signal.aborted && isApiTargetCaptureCurrent(capture)) setSaving(false);
    }
  }, [apiBase, provider, kind, renderCapture, tp]);

  if (kindMismatch) return null;

  const loading = state === null && !loadError;
  const controlsDisabled = loading || saving || loadError;
  const enabled = state?.enabled === true;
  const strategy = state?.strategy ?? (kind === "api-key" ? "default" : "quota");
  const circuitState: PoolCircuitState = state?.circuitState ?? "closed";
  const toggleDisabled = controlsDisabled || (!enabled && accountCount < 2);

  const strategyLabel = (value: string): string => {
    if (value === "default") return tp("strategyApiKeyDefault");
    if (value === "round-robin") return tp("strategyRoundRobin");
    if (value === "fill-first") return tp("strategyFillFirst");
    if (value === "reset-first") return tp("strategyResetFirst");
    if (value === "least-loaded") return tp("strategyLeastLoaded");
    if (value === "sticky-cache") return tp("strategyStickyCache");
    return tp("strategyQuota");
  };

  const affinityLabel = (value: ApiKeyCacheAffinityMode): string => {
    if (value === "session") return tp("cacheAffinitySession");
    if (value === "turn") return tp("cacheAffinityTurn");
    if (value === "off") return tp("cacheAffinityOff");
    return tp("cacheAffinityAuto");
  };

  const commitSticky = () => {
    if (!state) return;
    const parsed = Number(stickyDraft);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
      setStickyDraft(String(state.stickyLimit));
      setError(tp("invalidNumber"));
      return;
    }
    setError(null);
    if (parsed !== state.stickyLimit) void save({ stickyLimit: parsed });
  };

  const commitThreshold = () => {
    if (!state) return;
    const parsed = Number(thresholdDraft);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 100) {
      setThresholdDraft(String(state.threshold));
      setError(tp("invalidNumber"));
      return;
    }
    setError(null);
    if (parsed !== state.threshold) void save({ threshold: parsed });
  };

  const commitKiroCap = () => {
    if (!state) return;
    const trimmed = capDraft.trim();
    if (!trimmed) {
      setError(null);
      if (state.maxConcurrentPerAccount !== null) void save({ maxConcurrentPerAccount: null });
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
      setCapDraft(state.maxConcurrentPerAccount === null ? "" : String(state.maxConcurrentPerAccount));
      setError(tp("invalidNumber"));
      return;
    }
    setError(null);
    if (parsed !== state.maxConcurrentPerAccount) void save({ maxConcurrentPerAccount: parsed });
  };

  const strategyValues: readonly string[] = kind === "api-key"
    ? API_KEY_STRATEGIES
    : provider === "kiro"
      ? [...GENERIC_STRATEGIES, "least-loaded"]
      : GENERIC_STRATEGIES;

  return (
    <div className="card unified-pool-bar" data-testid={`unified-pool-bar-${kind}`} aria-busy={loading || saving}>
      <PoolSettingsDisclosure
        cardId={`unified-pool:${kind}:${provider}`}
        title={kind === "api-key" ? tp("apiKeyPoolTitle") : tp("genericPoolTitle")}
        notice={loadError ? (
          <div className="card-sub unified-pool-bar__status" role="alert">{tp("loadFailed")}</div>
        ) : (kind === "generic" && !enabled && accountCount < 2) ? (
          <div className="card-sub unified-pool-bar__status">{tp("poolNeedTwoAccounts")}</div>
        ) : undefined}
        control={
          <span className="unified-pool-bar__head-controls">
            <CircuitBreakerPill state={circuitState} showClosed={circuitState !== "closed"} />
            {kind === "generic" && (
              <button
                type="button"
                className={`toggle ${enabled ? "on" : ""}`}
                disabled={toggleDisabled}
                aria-pressed={enabled}
                aria-label={tp("genericPoolTitle")}
                title={enabled ? t("anthropicPool.on") : t("anthropicPool.off")}
                onClick={() => { void save({ enabled: !enabled }); }}
              >
                <span className="toggle-knob" />
              </button>
            )}
          </span>
        }
      >
        {!loadError && (
          <div className="card-sub unified-pool-bar__status">
            {loading
              ? t("common.loading")
              : kind === "generic"
                ? (enabled ? tp("poolEnabledDesc", { count: accountCount }) : tp("poolDisabledDesc"))
                : tp("apiKeyPoolEnabledDesc", { count: accountCount })}
          </div>
        )}

        {state?.inert && (
          <div className="card-sub unified-pool-bar__status" role="note">{tp("poolKernelInert")}</div>
        )}

        {state && (
          <div className="unified-pool-bar__grid">
            <div className="unified-pool-bar__field">
              <span className="field-label">{tp("strategyLabel")}</span>
              <Select
                id={`pool-strategy-${kind}-${provider}`}
                value={strategy}
                options={strategyValues.map(value => ({ value, label: strategyLabel(value) }))}
                disabled={controlsDisabled}
                label={tp("strategyLabel")}
                onChange={next => {
                  if (next === strategy) return;
                  if (kind === "api-key" && next === "default") {
                    void save({ strategy: null });
                    return;
                  }
                  void save({ strategy: next });
                }}
              />
            </div>

            {kind === "api-key" && (
              <div className="unified-pool-bar__field">
                <span className="field-label">{tp("cacheAffinityLabel")}</span>
                <Select
                  id={`pool-affinity-${provider}`}
                  value={state.cacheAffinity}
                  options={CACHE_AFFINITY_MODES.map(value => ({ value, label: affinityLabel(value) }))}
                  disabled={controlsDisabled}
                  label={tp("cacheAffinityLabel")}
                  onChange={next => {
                    const mode = next as ApiKeyCacheAffinityMode;
                    if (mode !== state.cacheAffinity) void save({ cacheAffinity: mode });
                  }}
                />
              </div>
            )}

            {kind === "generic" && strategy === "round-robin" && (
              <label className="unified-pool-bar__field">
                <span className="field-label">{tp("stickyLimitLabel")}</span>
                <input
                  className="input mono"
                  type="number"
                  min={1}
                  max={100}
                  step={1}
                  value={stickyDraft}
                  disabled={controlsDisabled}
                  aria-label={tp("stickyLimitLabel")}
                  onChange={event => setStickyDraft(event.target.value)}
                  onBlur={commitSticky}
                  onKeyDown={event => {
                    if (event.key === "Enter" && !event.nativeEvent.isComposing && !controlsDisabled) {
                      event.preventDefault();
                      commitSticky();
                    }
                  }}
                />
                <span className="card-sub">{tp("stickyLimitHelp")}</span>
              </label>
            )}

            {kind === "generic" && strategy === "fill-first" && (
              <label className="unified-pool-bar__field">
                <span className="field-label">{tp("thresholdLabel")}</span>
                <input
                  className="input mono"
                  type="number"
                  min={0}
                  max={100}
                  step={1}
                  value={thresholdDraft}
                  disabled={controlsDisabled}
                  aria-label={tp("thresholdLabel")}
                  onChange={event => setThresholdDraft(event.target.value)}
                  onBlur={commitThreshold}
                  onKeyDown={event => {
                    if (event.key === "Enter" && !event.nativeEvent.isComposing && !controlsDisabled) {
                      event.preventDefault();
                      commitThreshold();
                    }
                  }}
                />
                <span className="card-sub">{tp("thresholdHelp")}</span>
              </label>
            )}

            {kind === "generic" && provider === "kiro" && (
              <label className="unified-pool-bar__field">
                <span className="field-label">{tp("kiroCapLabel")}</span>
                <input
                  className="input mono"
                  type="number"
                  min={1}
                  max={100}
                  step={1}
                  value={capDraft}
                  disabled={controlsDisabled}
                  aria-label={tp("kiroCapLabel")}
                  onChange={event => setCapDraft(event.target.value)}
                  onBlur={commitKiroCap}
                  onKeyDown={event => {
                    if (event.key === "Enter" && !event.nativeEvent.isComposing && !controlsDisabled) {
                      event.preventDefault();
                      commitKiroCap();
                    }
                  }}
                />
                <span className="card-sub">{tp("kiroCapHelp")}</span>
              </label>
            )}
          </div>
        )}
      </PoolSettingsDisclosure>

      {error && (
        <div role="alert" className="card-sub unified-pool-bar__error">{error}</div>
      )}
    </div>
  );
}
