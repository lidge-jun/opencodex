import { useEffect, useRef, useState } from "react";
import { useT } from "../i18n/shared";
import { Switch } from "../ui";
import { setClientResourceData, useClientResource } from "../client-resource";
import { createBoundedFetch, type BoundedFetch } from "../bounded-fetch";
import { CompatibilityApiError, readCompatibilityRuntime, readCompatibilityStartupSettings, saveCompatibilityStartupSettings, syncRoutedRuntime } from "../desktop-compatibility-api";
import { SESSION_CHANGED_EVENT } from "../api";
import { InlineBanner } from "../components/v2-accounts/surface";

export default function DesktopCompatibilityStartupSetting({ apiBase, active, authorized }: { apiBase: string; active: boolean; authorized: boolean }) {
  const t = useT(), key = `desktop-compatibility-startup:${apiBase}`;
  const resource = useClientResource(key, signal => readCompatibilityStartupSettings(apiBase, signal), { enabled: active, deadlineMs: 15000, staleAfterMs: 0 });
  const [busy, setBusy] = useState(false), [uncertain, setUncertain] = useState(false), [error, setError] = useState<string | null>(null);
  const [notSent, setNotSent] = useState(false);
  const [confirmRouted, setConfirmRouted] = useState(false), [acknowledged, setAcknowledged] = useState(false);
  // The routed preference was saved but the running service did not confirm the matching mode.
  const [runtimeRetry, setRuntimeRetry] = useState<boolean | null>(null);
  const retryRef = useRef<boolean | null>(null);
  useEffect(() => { retryRef.current = runtimeRetry; }, [runtimeRetry]);
  const ownership = useRef({ alive: true, pending: false, generation: 0, refreshRequired: false, operation: null as BoundedFetch | null });
  useEffect(() => { const owned = ownership.current; owned.alive = true;
    const invalidate = () => {
      owned.generation++; owned.pending = false;
      owned.operation?.controller.abort(); owned.operation?.clear(); owned.operation = null;
    };
    const expire = (event: Event) => {
      if ((event as CustomEvent<{ plane?: string }>).detail?.plane !== "machine") return;
      const interrupted = owned.pending;
      if (interrupted) owned.refreshRequired = true;
      invalidate(); setBusy(false); setConfirmRouted(false); setAcknowledged(false);
      // A pending routed activation is consent too: drop it so it needs a fresh acknowledgment.
      if (retryRef.current === true) { retryRef.current = null; setRuntimeRetry(null); setError(null); }
      if (interrupted) { setUncertain(true); setNotSent(false); setError("connection_unconfirmed"); }
    };
    window.addEventListener(SESSION_CHANGED_EVENT, expire);
    return () => { window.removeEventListener(SESSION_CHANGED_EVENT, expire); owned.alive = false; invalidate(); }; }, []);
  /**
   * `routed` saves the routed preference too and moves a running service into (or out of) that policy now.
   * `runtimeOnly` retries just that runtime step after a saved preference; the settings POST is never replayed.
   */
  async function run(toggle: boolean, routed?: boolean, runtimeOnly = false) {
    const owner = ownership.current;
    if (!owner.alive || owner.pending || (toggle && !runtimeOnly && (owner.refreshRequired || !resource.data || !authorized))
      || (runtimeOnly && !authorized)) return;
    owner.pending = true; const generation = ++owner.generation; setBusy(true); setError(null); setNotSent(false);
    setConfirmRouted(false); setAcknowledged(false);
    const op = createBoundedFetch(routed === undefined ? 15000 : 140000); owner.operation = op;
    const current = () => owner.alive && owner.generation === generation && owner.operation === op;
    let saved = runtimeOnly;
    try {
      if (toggle && routed !== undefined) {
        if (!runtimeOnly) await saveCompatibilityStartupSettings(apiBase, resource.data!, routed || resource.data!.startOnProxyStart, op.signal, routed);
        saved = true;
        if (!current()) return;
        setClientResourceData(`desktop-compatibility-runtime:${apiBase}`, await syncRoutedRuntime(apiBase, routed, op.signal));
        setRuntimeRetry(null);
      } else if (toggle) await saveCompatibilityStartupSettings(apiBase, resource.data!, !resource.data!.startOnProxyStart, op.signal);
      if (!current()) return; op.signal.throwIfAborted();
      const actual = await readCompatibilityStartupSettings(apiBase, op.signal);
      if (!current()) return; op.signal.throwIfAborted();
      if (!toggle && runtimeRetry !== null) {
        // Recovery reads both sides: a saved preference with a service still in the other mode keeps the warning.
        const runtime = await readCompatibilityRuntime(apiBase, op.signal);
        if (!current()) return;
        setClientResourceData(`desktop-compatibility-runtime:${apiBase}`, runtime);
        const mismatch = runtime.phase === "running" && (runtime.usage?.mode === "routed") !== actual.routedProviderUnlock;
        setClientResourceData(key, actual);
        if (mismatch) { owner.refreshRequired = false; setRuntimeRetry(actual.routedProviderUnlock); setUncertain(false); setError("runtime_mode_pending"); return; }
        setRuntimeRetry(null);
      }
      owner.refreshRequired = false; setClientResourceData(key, actual); setUncertain(false);
    } catch (cause) {
      if (current() && !saved && cause instanceof CompatibilityApiError && cause.unsent) {
        // Refused before the settings POST left: the saved preference is still the one shown.
        setNotSent(true); setError(cause.code);
      } else if (current()) {
        if (saved && routed !== undefined) setRuntimeRetry(routed);
        owner.refreshRequired = true; setUncertain(true); setError(cause instanceof CompatibilityApiError ? cause.code : "connection_unconfirmed");
        if (cause instanceof CompatibilityApiError && cause.code === "desktop_authorization_required") setClientResourceData(`desktop-authorization:${apiBase}`, { supported: true, authorized: false });
      }
    } finally {
      op.clear();
      if (owner.operation === op) owner.operation = null;
      if (owner.generation === generation) { owner.pending = false; if (owner.alive) setBusy(false); }
    }
  }
  const readError = resource.error instanceof CompatibilityApiError ? resource.error.code : resource.error ? "connection_unconfirmed" : null;
  const locked = !authorized || busy || uncertain || !resource.lastAttemptOk || resource.refreshing;
  const routedOn = resource.data?.routedProviderUnlock === true;
  // A settings row (React Bits `settings-form-3`): the switch and its label, the consequence
  // under it, and a recovery only when the saved state is uncertain.
  return <div className="panel acc-desktop__setting">
    <Switch on={resource.data?.startOnProxyStart === true} label={t("desktopCompat.autoStart")} showLabel
      disabled={locked} onClick={() => void run(true)} />
    <p className="muted text-control">{t("desktopCompat.autoStartHint")}</p>
    <Switch on={routedOn} label={t("desktopCompat.routedUnlock")} showLabel
      disabled={locked} onClick={() => { if (routedOn) void run(true, false); else { setConfirmRouted(true); setAcknowledged(false); } }} />
    <p className="muted text-control">{t("desktopCompat.routedUnlockHint")}</p>
    {confirmRouted && (!routedOn || runtimeRetry === true) && <fieldset className="acc-desktop__confirm" disabled={locked && runtimeRetry !== true}>
      <legend>{t("desktopCompat.routedUnlock")}</legend>
      <InlineBanner tone="warn">{t("desktopCompat.routedRisk")}</InlineBanner>
      <label className="row"><input type="checkbox" checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)} />{t("desktopCompat.acknowledge")}</label>
      <div className="row" style={{ gap: "var(--space-2)" }}>
        <button type="button" className="btn btn-primary btn-sm" disabled={!acknowledged || busy || !authorized}
          onClick={() => void run(true, true, routedOn && runtimeRetry === true)}>{t("desktopCompat.confirm")}</button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setConfirmRouted(false); setAcknowledged(false); }}>{t("common.cancel")}</button>
      </div>
    </fieldset>}
    {(error || readError) && <InlineBanner tone="err" role="alert">{t(notSent ? "runtimeCompat.blocked" : "desktopCompat.error")} <code>{error ?? readError}</code></InlineBanner>}
    {(uncertain || readError) && <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void run(false)}>{t("desktopCompat.refresh")}</button>}
    {runtimeRetry !== null && !uncertain && error === "runtime_mode_pending" && <button type="button" className="btn btn-ghost btn-sm" disabled={busy || !authorized}
      onClick={() => { if (runtimeRetry) { setConfirmRouted(true); setAcknowledged(false); } else void run(true, false, true); }}>{t(runtimeRetry ? "desktopCompat.routed" : "desktopCompat.observe")}</button>}
  </div>;
}
