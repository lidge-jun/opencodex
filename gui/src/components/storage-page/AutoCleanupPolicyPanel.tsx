import { useCallback, useEffect, useRef, useState } from "react";
import type { Locale, TFn } from "../../i18n/shared";
import { Notice, Select } from "../../ui";
import { formatBytes } from "../../format-bytes";
import { formatTimestamp } from "../../intl-formatters";
import { NumberStepper } from "../NumberStepper";
import { clampNumberDraft } from "../../clamp-draft";
import { readSessionListCache, writeSessionListCache } from "../../session-list-cache";
import {
  draftsFromPolicyResponse,
  type CachedCleanupPolicy,
  type CleanupPolicy,
} from "./storage-cleanup-types";
import { buildCleanupPolicyBody, executeCleanupPolicyRun } from "./cleanup-policy-runner";

export function AutoCleanupPolicyPanel({
  apiBase,
  locale,
  t,
  onDone,
}: {
  apiBase: string;
  locale: Locale;
  t: TFn;
  onDone: () => void;
}) {
  const cacheKey = `ocx.storage.cleanup-policy.v1:${apiBase}`;
  const cached = readSessionListCache<CachedCleanupPolicy>(cacheKey);
  const hasCacheRef = useRef(Boolean(cached));
  const [policy, setPolicy] = useState<CleanupPolicy | null>(() => cached?.policy ?? null);
  const [loading, setLoading] = useState(() => !cached);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [targetMode, setTargetMode] = useState<"percent" | "reduce">(() => cached?.targetMode ?? "percent");
  const [percent, setPercent] = useState(() => cached?.percent ?? "25");
  const [reduceGb, setReduceGb] = useState(() => cached?.reduceGb ?? "4");
  const [thresholdGb, setThresholdGb] = useState(() => cached?.thresholdGb ?? "5");
  const runAbortRef = useRef<AbortController | null>(null);
  const dirtyRef = useRef(false);
  const editingRef = useRef(false);
  const loadGenerationRef = useRef(0);

  const applyPolicy = useCallback((json: CleanupPolicy) => {
    const next = draftsFromPolicyResponse(json);
    setPolicy(next.policy);
    setThresholdGb(next.thresholdGb);
    setTargetMode(next.targetMode);
    setPercent(next.percent);
    setReduceGb(next.reduceGb);
    hasCacheRef.current = true;
    writeSessionListCache(cacheKey, next);
    dirtyRef.current = false;
  }, [cacheKey]);

  const markDirty = useCallback(() => {
    dirtyRef.current = true;
  }, []);

  const setEditing = useCallback((editing: boolean) => {
    editingRef.current = editing;
  }, []);

  const loadPolicy = useCallback(async (signal?: AbortSignal) => {
    const generation = ++loadGenerationRef.current;
    if (!hasCacheRef.current) setLoading(true);
    setError(null);
    try {
      const res = await fetch(`${apiBase}/api/storage/cleanup-policy`, { signal });
      if (!res.ok) throw new Error("load_failed");
      const json = await res.json() as CleanupPolicy;
      if (signal?.aborted || generation !== loadGenerationRef.current) return;
      if (dirtyRef.current || editingRef.current) return;
      applyPolicy(json);
    } catch {
      if (signal?.aborted || generation !== loadGenerationRef.current) return;
      if (!hasCacheRef.current) {
        setPolicy(null);
        setError(t("storage.policy.loadFailed"));
      }
    } finally {
      if (!signal?.aborted && generation === loadGenerationRef.current) setLoading(false);
    }
  }, [apiBase, applyPolicy, t]);

  useEffect(() => {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => {
      void loadPolicy(controller.signal);
    }, 0);
    return () => {
      window.clearTimeout(timeout);
      loadGenerationRef.current += 1;
      controller.abort();
    };
  }, [loadPolicy]);

  useEffect(() => {
    return () => {
      runAbortRef.current?.abort();
      runAbortRef.current = null;
    };
  }, []);

  const savePolicy = async (patch?: Partial<CleanupPolicy>) => {
    const base = buildCleanupPolicyBody(policy, thresholdGb, targetMode, percent, reduceGb);
    if (!base) {
      setError(t("storage.policy.invalid"));
      return;
    }
    const body = { ...base, ...patch };
    setSaving(true);
    setError(null);
    setStatus(null);
    try {
      const res = await fetch(`${apiBase}/api/storage/cleanup-policy`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        setError(t("storage.policy.saveFailed"));
        return;
      }
      const json = await res.json() as { ok?: boolean; policy?: CleanupPolicy; error?: string };
      if (!json.policy) {
        setError(t("storage.policy.saveFailed"));
        return;
      }
      applyPolicy(json.policy);
      setStatus(t("storage.policy.saved"));
    } catch {
      setError(t("storage.policy.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const runNow = async () => {
    runAbortRef.current?.abort();
    const controller = new AbortController();
    runAbortRef.current = controller;
    const { signal } = controller;

    setRunning(true);
    setError(null);
    setStatus(null);
    try {
      const base = buildCleanupPolicyBody(policy, thresholdGb, targetMode, percent, reduceGb);
      if (!base) {
        setError(t("storage.policy.invalid"));
        return;
      }
      await executeCleanupPolicyRun({
        apiBase,
        base,
        locale,
        t,
        signal,
        applyPolicy,
        setError,
        setStatus,
        onDone,
      });
    } catch (err) {
      if (signal.aborted || (err instanceof DOMException && err.name === "AbortError")) return;
      setError(t("storage.policy.runFailed"));
    } finally {
      if (runAbortRef.current === controller) runAbortRef.current = null;
      if (!signal.aborted) setRunning(false);
    }
  };

  if (loading && !policy) {
    return (
      <section className="storage-cleanup-pane">
        <p className="muted storage-policy-help">{t("storage.policy.loading")}</p>
      </section>
    );
  }

  if (!policy) {
    return (
      <section className="storage-cleanup-pane">
        {error && <Notice tone="err" role="alert">{error}</Notice>}
      </section>
    );
  }

  return (
    <section className="storage-cleanup-pane">
      <p className="muted storage-policy-help">{t("storage.policy.help")}</p>

      <div className="storage-policy-enable">
        <div className="storage-policy-enable-row">
          <button
            type="button"
            className={`toggle${policy.enabled ? " on" : ""}`}
            disabled={saving || running}
            aria-pressed={policy.enabled}
            aria-label={t("storage.policy.enabled")}
            title={t("storage.policy.enabledHint")}
            onClick={() => void savePolicy({ enabled: !policy.enabled })}
          >
            <span className="toggle-knob" />
          </button>
          <span>{t("storage.policy.enabled")}</span>
        </div>
      </div>

      <div className="storage-policy-fields">
        <div className="field storage-policy-trigger">
          <label className="field-label" htmlFor="storage-policy-threshold">
            {t("storage.policy.trigger")}
          </label>
          <div className="storage-policy-trigger-row">
            <span className="storage-policy-trigger-hint">{t("storage.policy.threshold")}</span>
            <span
              className="codex-auto-switch-input-wrap"
              onBlur={(event) => {
                if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                setEditing(false);
                void savePolicy();
              }}
            >
              <input
                id="storage-policy-threshold"
                className="input mono codex-auto-switch-input"
                type="number"
                min={0}
                step={0.1}
                inputMode="decimal"
                value={thresholdGb}
                disabled={saving || running}
                aria-label={t("storage.policy.threshold")}
                onFocus={() => setEditing(true)}
                onChange={e => {
                  markDirty();
                  setThresholdGb(e.target.value);
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || saving || running) return;
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void savePolicy();
                  }
                }}
              />
              <span className="codex-auto-switch-unit" aria-hidden="true">GiB</span>
              <NumberStepper
                disabled={saving || running}
                incrementLabel={t("storage.policy.thresholdInc")}
                decrementLabel={t("storage.policy.thresholdDec")}
                onIncrement={() => {
                  markDirty();
                  setThresholdGb(clampNumberDraft(thresholdGb, 0.1, 0, 10_000, 0.1));
                }}
                onDecrement={() => {
                  markDirty();
                  setThresholdGb(clampNumberDraft(thresholdGb, -0.1, 0, 10_000, 0.1));
                }}
              />
            </span>
          </div>
        </div>

        <fieldset className="field storage-policy-target">
          <legend className="field-label">{t("storage.policy.target")}</legend>
          <label className="storage-policy-target-row">
            <input
              type="radio"
              name="storage-policy-target"
              checked={targetMode === "percent"}
              disabled={saving || running}
              onChange={() => {
                markDirty();
                setTargetMode("percent");
              }}
            />
            <span className="storage-policy-target-label">{t("storage.policy.targetPercent")}</span>
            {targetMode === "percent" && (
              <span
                className="codex-auto-switch-input-wrap"
                onBlur={(event) => {
                  if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                  setEditing(false);
                  void savePolicy();
                }}
              >
                <input
                  id="storage-policy-percent"
                  className="input mono codex-auto-switch-input"
                  type="number"
                  min={1}
                  max={100}
                  step={1}
                  inputMode="numeric"
                  value={percent}
                  disabled={saving || running}
                  aria-label={t("storage.policy.targetPercent")}
                  onFocus={() => setEditing(true)}
                  onChange={e => {
                    markDirty();
                    setPercent(e.target.value);
                  }}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || saving || running) return;
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void savePolicy();
                    }
                  }}
                />
                <span className="codex-auto-switch-unit" aria-hidden="true">%</span>
                <NumberStepper
                  disabled={saving || running}
                  incrementLabel={t("storage.policy.percentInc")}
                  decrementLabel={t("storage.policy.percentDec")}
                  onIncrement={() => {
                    markDirty();
                    setPercent(clampNumberDraft(percent, 1, 1, 100));
                  }}
                  onDecrement={() => {
                    markDirty();
                    setPercent(clampNumberDraft(percent, -1, 1, 100));
                  }}
                />
              </span>
            )}
          </label>
          <label className="storage-policy-target-row">
            <input
              type="radio"
              name="storage-policy-target"
              checked={targetMode === "reduce"}
              disabled={saving || running}
              onChange={() => {
                markDirty();
                setTargetMode("reduce");
              }}
            />
            <span className="storage-policy-target-label">{t("storage.policy.targetReduce")}</span>
            {targetMode === "reduce" && (
              <span
                className="codex-auto-switch-input-wrap"
                onBlur={(event) => {
                  if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                  setEditing(false);
                  void savePolicy();
                }}
              >
                <input
                  id="storage-policy-reduce"
                  className="input mono codex-auto-switch-input"
                  type="number"
                  min={0}
                  step={0.1}
                  inputMode="decimal"
                  value={reduceGb}
                  disabled={saving || running}
                  aria-label={t("storage.policy.targetReduce")}
                  onFocus={() => setEditing(true)}
                  onChange={e => {
                    markDirty();
                    setReduceGb(e.target.value);
                  }}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || saving || running) return;
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void savePolicy();
                    }
                  }}
                />
                <span className="codex-auto-switch-unit" aria-hidden="true">GiB</span>
                <NumberStepper
                  disabled={saving || running}
                  incrementLabel={t("storage.policy.reduceInc")}
                  decrementLabel={t("storage.policy.reduceDec")}
                  onIncrement={() => {
                    markDirty();
                    setReduceGb(clampNumberDraft(reduceGb, 0.1, 0, 10_000, 0.1));
                  }}
                  onDecrement={() => {
                    markDirty();
                    setReduceGb(clampNumberDraft(reduceGb, -0.1, 0, 10_000, 0.1));
                  }}
                />
              </span>
            )}
          </label>
        </fieldset>

        <div className="storage-policy-selects">
          <label className="field" htmlFor="storage-policy-schedule">
            <span className="field-label">{t("storage.policy.schedule")}</span>
            <Select
              id="storage-policy-schedule"
              fullWidth
              value={policy.schedule}
              disabled={saving || running}
              onChange={value => { if (value !== policy.schedule) void savePolicy({ schedule: value as CleanupPolicy["schedule"] }); }}
              options={[
                { value: "manual", label: t("storage.policy.schedule.manual") },
                { value: "startup", label: t("storage.policy.schedule.startup") },
                { value: "daily", label: t("storage.policy.schedule.daily") },
                { value: "weekly", label: t("storage.policy.schedule.weekly") },
              ]}
            />
          </label>

          <label className="field" htmlFor="storage-policy-mode">
            <span className="field-label">{t("storage.policy.mode")}</span>
            <Select
              id="storage-policy-mode"
              fullWidth
              value={policy.mode}
              disabled={saving || running}
              onChange={value => { if (value !== policy.mode) void savePolicy({ mode: value as CleanupPolicy["mode"] }); }}
              options={[
                { value: "quarantine", label: t("storage.policy.mode.quarantine") },
                { value: "permanent", label: t("storage.policy.mode.permanent") },
              ]}
            />
          </label>
        </div>
        {policy.mode === "permanent" && (
          <Notice tone="warn">{t("storage.policy.permanentWarn")}</Notice>
        )}
      </div>

      <div className="storage-policy-meta">
        <div className="storage-policy-meta-item">
          <span className="muted">{t("storage.policy.lastRun")}</span>
          <span className="storage-policy-meta-value">
            {formatTimestamp(policy.lastRun?.at, locale, t("storage.policy.never"))}
            {policy.lastRun
              ? ` · ${t("storage.policy.lastRunDetail", {
                count: String(policy.lastRun.removed),
                size: formatBytes(policy.lastRun.freedBytes, locale),
              })}`
              : ""}
          </span>
        </div>
        <div className="storage-policy-meta-item">
          <span className="muted">{t("storage.policy.nextRun")}</span>
          <span className="storage-policy-meta-value">{formatTimestamp(policy.nextRun, locale, t("storage.policy.never"))}</span>
        </div>
      </div>

      <div className="storage-policy-actions">
        <button type="button" className="btn btn-ghost btn-sm" disabled={saving || running} onClick={() => void runNow()}>
          {running ? t("storage.policy.running") : t("storage.policy.runNow")}
        </button>
        <button type="button" className="btn btn-primary btn-sm" disabled={saving || running} onClick={() => void savePolicy()}>
          {t("storage.policy.save")}
        </button>
        <span
          className={`storage-policy-actions__status${error ? " is-error" : ""}`}
          role={error ? "alert" : "status"}
          aria-live="polite"
        >
          {error ?? status ?? ""}
        </span>
      </div>
    </section>
  );
}
