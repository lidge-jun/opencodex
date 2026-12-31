import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n/translation-context";
import { createBoundedFetch, type BoundedFetch } from "../bounded-fetch";
import { CompatibilityApiError, CompatibilitySetupError, readCompatibilityCertificate, readCompatibilityRuntime, readCompatibilitySnapshot, runCompatibilityAction, runCompatibilitySetup, syncRoutedRuntime,
  type CompatibilityAction, type CompatibilitySnapshot } from "../desktop-compatibility-api";
import { setClientResourceData, useClientResource } from "../client-resource";
import DesktopCompatibilityStartupSetting from "./desktop-compatibility-startup-setting";
import DesktopCompatibilityAuthorization from "./desktop-compatibility-authorization";
import { readDesktopAuthorization, readCompatibilityStartupSettings } from "../desktop-compatibility-api";
import { SESSION_CHANGED_EVENT } from "../api";
import { InlineBanner, StatusDot } from "../components/v2-accounts/surface";

const label = { prepare: "desktopCompat.prepare", trust: "desktopCompat.trust", "remove-trust": "desktopCompat.remove", renew: "desktopCompat.renew",
  start: "desktopCompat.start", stop: "desktopCompat.stop", launch: "desktopCompat.launch", observe: "desktopCompat.observe", apply: "desktopCompat.apply",
  routed: "desktopCompat.routed", setup: "desktopCompat.setup" } as const;
type PanelAction = CompatibilityAction | { target: "setup"; action: "setup"; fingerprint?: string };
const confirmed = ["trust", "remove-trust", "renew", "apply", "routed", "setup"];
const errorLabel = { build_unverified: "desktopCompat.blockedByBuild", egress_proxy_invalid: "desktopCompat.blockedByProxy",
  desktop_authorization_required: "desktopCompat.authorizeHint",
  renewal_required: "desktopCompat.renew",
  native_routing_unverified: "desktopCompat.routingChanged",
  connection_unavailable: "desktopCompat.connectionUnavailable", connection_invalid: "desktopCompat.connectionUnavailable", connection_changed: "desktopCompat.connectionUnavailable",
  app_running: "desktopCompat.closeApp", local_dashboard_confirmation_required: "desktopCompat.localOnly" } as const;

function compatibilityActions(
  snapshot: CompatibilitySnapshot | null,
  { available, running, routingInvalid, routedActive, ready }: {
    available: boolean;
    running: boolean;
    routingInvalid: boolean;
    routedActive: boolean;
    ready: boolean;
  },
): PanelAction[] {
  const idle = snapshot?.runtime.phase === "off" && !snapshot.certificate.busy;
  const actions: PanelAction[] = [];
  if (snapshot && available) {
    const cert = snapshot.certificate;
    if (!ready && (idle || running && !snapshot.runtime.contextFailure) && ["missing", "prepared", "trusted"].includes(cert.state)) actions.push({ target: "setup", action: "setup", fingerprint: cert.fingerprint });
    if (idle && cert.state === "missing") actions.push({ target: "certificate", action: "prepare" });
    if (idle && cert.fingerprint) {
      if (cert.state === "prepared") actions.push({ target: "certificate", action: "trust", fingerprint: cert.fingerprint });
      // Unknown trust may still need fingerprint-verified cleanup; invalid keys cannot be acted on.
      if (["trusted", "expired", "renewal-required", "unknown"].includes(cert.state)) actions.push({ target: "certificate", action: "remove-trust", fingerprint: cert.fingerprint });
      if (["prepared", "trusted", "expired", "renewal-required"].includes(cert.state)) actions.push({ target: "certificate", action: "renew", fingerprint: cert.fingerprint });
    }
    if (idle && cert.state === "trusted") actions.push({ target: "runtime", action: "start" });
    if (running && !routingInvalid) actions.push({ target: "runtime", action: "launch" }, { target: "runtime", action: "observe" }, { target: "runtime", action: "apply" });
    if (running && !routingInvalid && !routedActive) actions.push({ target: "runtime", action: "routed" });
    if (running || snapshot.runtime.phase === "cleanup-required") actions.push({ target: "runtime", action: "stop" });
  }
  return actions;
}

function CompatibilityPanel({ apiBase, active }: { apiBase: string; active: boolean }) {
  const { t, locale } = useI18n();
  const [needsRefresh, setNeedsRefresh] = useState(false), [mutating, setMutating] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null), [done, setDone] = useState(false);
  const [notSent, setNotSent] = useState(false);
  const [doneAction, setDoneAction] = useState<PanelAction["action"] | null>(null);
  // Setup stopped after saving the startup preferences: they and the running service are shown apart.
  const [partialSetup, setPartialSetup] = useState(false);
  const [choice, setChoice] = useState<PanelAction | null>(null), [acknowledged, setAcknowledged] = useState(false);
  const [authorizationCurrent, setAuthorizationCurrent] = useState(true);
  const authorizationKey = `desktop-authorization:${apiBase}`;
  const authorization = useClientResource(authorizationKey, signal => readDesktopAuthorization(apiBase, signal), { enabled: active, deadlineMs: 10000, staleAfterMs: 0, pollMs: 5000 });
  const scopeAuthorized = authorization.lastAttemptOk && authorization.data?.authorized === true;
  const [previousAuthorization, setPreviousAuthorization] = useState(scopeAuthorized);
  if (previousAuthorization !== scopeAuthorized) {
    setPreviousAuthorization(scopeAuthorized); setChoice(null); setAcknowledged(false);
  }
  const lifecycle = useRef({ alive: true, pending: false, generation: 0, operations: new Set<BoundedFetch>() });
  const certificateKey = `desktop-compatibility-certificate:${apiBase}`, runtimeKey = `desktop-compatibility-runtime:${apiBase}`, startupKey = `desktop-compatibility-startup:${apiBase}`;
  const certificate = useClientResource(certificateKey, signal => readCompatibilityCertificate(apiBase, signal), { enabled: active, deadlineMs: 15000, staleAfterMs: 0 });
  const runtime = useClientResource(runtimeKey, signal => readCompatibilityRuntime(apiBase, signal), { enabled: active, deadlineMs: 10000, staleAfterMs: 0, pollMs: 5000 });
  // Shared with the startup setting row: readiness also needs both saved startup preferences.
  const startup = useClientResource(`desktop-compatibility-startup:${apiBase}`, signal => readCompatibilityStartupSettings(apiBase, signal), { enabled: active, deadlineMs: 15000, staleAfterMs: 0 });
  const refreshStartup = startup.refresh;
  const snapshot: CompatibilitySnapshot | null = certificate.data && runtime.data ? { certificate: certificate.data, runtime: runtime.data } : null;
  const fresh = !needsRefresh && certificate.lastAttemptOk && runtime.lastAttemptOk && !certificate.refreshing && !runtime.refreshing;
  const busy = mutating || certificate.loading || runtime.loading;
  const readError = certificate.error ?? runtime.error;
  const error = actionError ?? (readError ? readError instanceof CompatibilityApiError ? readError.code : "connection_unconfirmed" : null);
  const authorized = scopeAuthorized && authorizationCurrent;
  useEffect(() => {
    const current = lifecycle.current; current.alive = true;
    const expire = (event: Event) => {
      if ((event as CustomEvent<{ plane?: string }>).detail?.plane !== "machine") return;
      current.generation++; current.pending = false;
      for (const op of current.operations) { op.controller.abort(); op.clear(); } current.operations.clear();
      setMutating(false); setAuthorizationCurrent(false); setNeedsRefresh(true); setChoice(null); setAcknowledged(false); setDone(false);
    };
    window.addEventListener(SESSION_CHANGED_EVENT, expire);
    return () => { window.removeEventListener(SESSION_CHANGED_EVENT, expire); current.alive = false; current.generation++; current.pending = false;
      for (const op of current.operations) { op.controller.abort(); op.clear(); } current.operations.clear(); };
  }, []);
  const execute = useCallback(async (action?: PanelAction) => {
    const current = lifecycle.current;
    if (current.pending || (action && !authorized)) return;
    current.pending = true; const generation = ++current.generation;
    setMutating(true); setActionError(null); setNotSent(false); setDone(false); setNeedsRefresh(true);
    if (action) setPartialSetup(false);
    const op = createBoundedFetch(action ? 140000 : 15000); current.operations.add(op);
    try {
      if (action?.target === "setup") setClientResourceData(`desktop-compatibility-startup:${apiBase}`, await runCompatibilitySetup(apiBase, op.signal, action.fingerprint));
      // syncRoutedRuntime ends a running trial first; the server accepts routed activation only from observation.
      else if (action?.target === "runtime" && action.action === "routed") {
        const result = await syncRoutedRuntime(apiBase, true, op.signal);
        if (result.phase !== "running" || result.usage?.mode !== "routed") throw new CompatibilityApiError("routed_not_active");
      }
      else if (action) await runCompatibilityAction(apiBase, action, op.signal);
      const value = await readCompatibilitySnapshot(apiBase, op.signal);
      if (current.alive && current.generation === generation) {
        setClientResourceData(certificateKey, value.certificate); setClientResourceData(runtimeKey, value.runtime);
        setNeedsRefresh(false); setAuthorizationCurrent(true); setDone(!!action); setDoneAction(action?.action ?? null); setChoice(null); setAcknowledged(false);
      }
      // Re-read the startup preferences through their shared resource: a failed setup may have
      // committed them, and a stale revision would make the next toggle write fail. The resource
      // records a read failure (disabling the switches) without blocking this status. No POST is replayed.
      if (action?.target !== "setup" && current.alive && current.generation === generation) refreshStartup();
    } catch (cause) {
      if (current.alive && current.generation === generation) {
        setActionError(cause instanceof CompatibilityApiError ? cause.code : "connection_unconfirmed"); setChoice(null); setAcknowledged(false);
        if (cause instanceof CompatibilityApiError && cause.unsent) { setNotSent(true); setNeedsRefresh(false); }
        if (cause instanceof CompatibilitySetupError) {
          // Publish what the server confirmed and what it reports now. Nothing is replayed, and
          // the action buttons stay disabled until a status refresh.
          setClientResourceData(startupKey, cause.settings);
          if (cause.status) { setClientResourceData(certificateKey, cause.status.certificate); setClientResourceData(runtimeKey, cause.status.runtime); }
          setPartialSetup(true);
        }
        if (cause instanceof CompatibilityApiError && cause.code === "desktop_authorization_required") setClientResourceData(authorizationKey, { supported: true, authorized: false });
      }
    } finally {
      current.operations.delete(op); op.clear();
      if (current.generation === generation) { current.pending = false; if (current.alive) setMutating(false); }
    }
  }, [apiBase, certificateKey, runtimeKey, startupKey, authorizationKey, authorized, refreshStartup]);

  async function authorizedFresh() {
    setChoice(null); setAcknowledged(false); setDone(false); setNeedsRefresh(true);
    const op = createBoundedFetch(15000); lifecycle.current.operations.add(op);
    try {
      const settings = await readCompatibilityStartupSettings(apiBase, op.signal);
      if (!lifecycle.current.alive) return;
      setClientResourceData(`desktop-compatibility-startup:${apiBase}`, settings);
      await execute();
      const scope = await readDesktopAuthorization(apiBase, op.signal);
      if (lifecycle.current.alive) setClientResourceData(authorizationKey, scope);
    } finally { op.clear(); lifecycle.current.operations.delete(op); }
  }

  const available = !!snapshot?.certificate.supported && !!snapshot.runtime.supported;
  const running = snapshot?.runtime.phase === "running";
  const routingInvalid = running && snapshot?.runtime.contextFailure === "native_routing_unverified";
  // Drop confirmations when the action can no longer run.
  if (snapshot && (choice?.target === "runtime" && (!running || routingInvalid)
    || choice?.target === "setup" && running && snapshot.runtime.contextFailure)) { setChoice(null); setAcknowledged(false); }
  const routedActive = running && !snapshot?.runtime.contextFailure && snapshot?.runtime.usage?.mode === "routed";
  // Ready: routed now and saved to resume at the next proxy start, so the pairing card can fold away.
  const ready = available && snapshot?.certificate.state === "trusted" && routedActive
    && startup.data?.startOnProxyStart === true && startup.data.routedProviderUnlock;
  if (partialSetup && ready) setPartialSetup(false);
  const actions = compatibilityActions(snapshot, { available, running, routingInvalid, routedActive, ready });
  const certTone = snapshot?.certificate.state === "trusted" ? "ok" : snapshot?.certificate.state === "missing" ? "idle" : "warn";
  const runtimeTone = running ? "ok" : "idle";
  return <section className="panel acc-desktop relative flex flex-col gap-4">
    {/* Header: what this is, in plain words; the refresh sits in the corner (and stays a direct
        child of the panel, which is how the session-change tests reach it). */}
    <div className="acc-desktop__intro flex flex-col gap-1 sm:pr-36">
      <h2>{t("desktopCompat.title")}</h2>
      <p className="muted text-body">{t("desktopCompat.description")}</p>
      <p className="muted text-control">{t("desktopCompat.localOnly")}</p>
    </div>
    <button type="button" className="btn btn-ghost btn-sm acc-desktop__refresh" disabled={busy} onClick={() => void execute()}>{busy ? t("common.loading") : t("desktopCompat.refresh")}</button>
    {authorization.data?.supported === false && <p className="notice-warn" role="status">{t("desktopCompat.authorizationUnavailable")}</p>}
    {authorization.data?.supported && authorization.data.rememberedSession && <p className="notice-warn" role="status">{t("desktopCompat.rememberedSession")}</p>}
    {ready && <InlineBanner tone="ok" role="status">{t("desktopCompat.ready")}</InlineBanner>}
    {authorization.data?.supported && !authorization.data.rememberedSession && (ready && !authorized
      ? <details className="acc-desktop__card"><summary>{t("desktopCompat.changeSettings")}</summary>
        <DesktopCompatibilityAuthorization apiBase={apiBase} authorized={authorized} onAuthorized={authorizedFresh} /></details>
      : <div className="acc-desktop__card">
        <DesktopCompatibilityAuthorization apiBase={apiBase} authorized={authorized} onAuthorized={authorizedFresh} />
      </div>)}
    <DesktopCompatibilityStartupSetting apiBase={apiBase} active={active} authorized={authorized && !needsRefresh} />
    {error && <InlineBanner tone="err" role="alert"><p className="m-0">{t(actionError && notSent ? "runtimeCompat.blocked" : error in errorLabel ? errorLabel[error as keyof typeof errorLabel] : "desktopCompat.error")}</p><code className="text-[12px] text-fg-muted">{error}</code></InlineBanner>}
    {partialSetup && snapshot && <InlineBanner tone="warn" role="status">
      {startup.data?.startOnProxyStart && startup.data.routedProviderUnlock && <p className="m-0">{t("desktopCompat.setupSaved")}</p>}
      <p className="m-0">{t("desktopCompat.setupRuntime", { state: snapshot.runtime.phase + (snapshot.runtime.usage ? " · " + snapshot.runtime.usage.mode : "") })}</p>
    </InlineBanner>}
    {/* The setup message names the startup resume, so it only stays while that is still saved (ready). */}
    {done && (doneAction !== "setup" || ready) && <InlineBanner tone="ok" role="status">{t(doneAction === "setup" ? "desktopCompat.setupDone" : "desktopCompat.done")}</InlineBanner>}
    {snapshot && <>
      {!available && <InlineBanner tone="warn">{t("desktopCompat.unsupported")}</InlineBanner>}
      {/* Status as a short stat list: plain label, the state word, and its detail underneath. */}
      <dl className="acc-desktop__status">
        <div className="acc-desktop__stat">
          <dt>{t("desktopCompat.certificate")}</dt>
          <dd><span className="acc-desktop__state"><StatusDot tone={certTone} /><code>{snapshot.certificate.state}</code></span></dd>
          {snapshot.certificate.fingerprint && <dd className="mono text-label acc-desktop__detail" style={{ overflowWrap: "anywhere" }}>{snapshot.certificate.fingerprint}</dd>}
        </div>
        {snapshot.certificate.expiresAt !== undefined && <div className="acc-desktop__stat"><dt>{t("desktopCompat.expiry")}</dt><dd>{new Date(snapshot.certificate.expiresAt).toLocaleString(locale)}</dd></div>}
        <div className="acc-desktop__stat">
          <dt>{t("desktopCompat.runtime")}</dt>
          <dd><span className="acc-desktop__state"><StatusDot tone={runtimeTone} /><code>{snapshot.runtime.phase}</code>{snapshot.runtime.usage && <> · <code>{snapshot.runtime.usage.mode}</code></>}</span></dd>
        </div>
        {snapshot.runtime.buildAssessment && <>
          <div className="acc-desktop__stat"><dt>{t("desktopCompat.assessedPackage")}</dt><dd><code>{snapshot.runtime.buildAssessment.assessedVersion}</code></dd></div>
          <div className="acc-desktop__stat"><dt>{t("desktopCompat.observedPackage")}</dt><dd><code>{snapshot.runtime.buildAssessment.observedVersion ?? t("desktopCompat.noObservedPackage")}</code></dd></div>
          <div className="acc-desktop__stat"><dt>{t("desktopCompat.lastObservedAt")}</dt><dd>{new Date(snapshot.runtime.buildAssessment.completedAt).toLocaleString(locale)}</dd></div>
        </>}
      </dl>
      {snapshot.certificate.renewalDue && <InlineBanner tone="warn">{t("desktopCompat.renewalDue")}</InlineBanner>}
      {snapshot.runtime.usage?.mode === "apply" && <InlineBanner tone="warn">{t("desktopCompat.trialRisk")}</InlineBanner>}
      {snapshot.runtime.usage?.mode === "observe" && snapshot.runtime.usage.phase.endsWith("awaiting-original-response") && <InlineBanner tone="warn" role="status">{t("desktopCompat.cacheRefreshHint")}</InlineBanner>}
      {snapshot.runtime.contextFailure && <InlineBanner tone="warn" role="status">{t(errorLabel[snapshot.runtime.contextFailure])}</InlineBanner>}
      {running && !routingInvalid && <p className="muted text-control">{t("desktopCompat.reconnectHint")}</p>}
      {snapshot.runtime.usage?.observation && <p className="muted text-control" role="status">{t("desktopCompat.observation", {
        json: snapshot.runtime.usage.observation.jsonSnapshots, sse: snapshot.runtime.usage.observation.streamSnapshots,
        streams: snapshot.runtime.usage.observation.validatedActiveStreams,
      })}</p>}
    </>}
    {actions.length > 0 && <div className="acc-desktop__actions flex flex-wrap gap-2">
      {actions.map(action => <button key={action.action} type="button" className={`btn btn-sm ${action.action === "setup" ? "btn-primary" : action.action === "remove-trust" || action.action === "stop" ? "btn-danger" : "btn-ghost"}`} disabled={busy || !fresh || !authorized}
        onClick={() => {
          if (confirmed.includes(action.action)) { setChoice(action); setAcknowledged(false); setDone(false); }
          else void execute(action);
        }}>{t(label[action.action])}</button>)}
    </div>}
    {choice && <fieldset className="acc-desktop__confirm" disabled={busy || !authorized}>
      <legend>{t(label[choice.action])}</legend>
      {choice.action !== "apply" && choice.action !== "routed" && <InlineBanner tone="warn">{t("desktopCompat.risk")}</InlineBanner>}
      {choice.action === "apply" && <InlineBanner tone="warn">{t("desktopCompat.trialRisk")}</InlineBanner>}
      {(choice.action === "routed" || choice.action === "setup") && <InlineBanner tone="warn">{t("desktopCompat.routedRisk")}</InlineBanner>}
      {choice.action === "apply" && <p className="muted text-control">{t("desktopCompat.cacheRefreshHint")}</p>}
      {choice.target !== "runtime" && choice.fingerprint && <code style={{ overflowWrap: "anywhere" }}>{choice.fingerprint}</code>}
      <label className="row"><input type="checkbox" checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)} />{t("desktopCompat.acknowledge")}</label>
      <div className="row" style={{ gap: "var(--space-2)", width: "100%", justifyContent: "flex-end", flexWrap: "wrap" }}>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setChoice(null); setAcknowledged(false); }}>{t("common.cancel")}</button>
        <button type="button" className={`btn ${choice.action === "remove-trust" || choice.action === "stop" ? "btn-danger" : "btn-primary"} btn-sm`} disabled={!acknowledged || !fresh || !authorized} onClick={() => void execute(choice)}>{t("desktopCompat.confirm")}</button>
      </div>
    </fieldset>}
  </section>;
}

export default function CodexDesktopCompatibility(props: { apiBase: string; active: boolean; connected?: boolean }) {
  const { t } = useI18n();
  if (props.connected) return <section className="panel acc-desktop flex flex-col gap-4"><h2>{t("desktopCompat.title")}</h2><InlineBanner tone="warn">{t("desktopCompat.connectedUnavailable")}</InlineBanner></section>;
  // Never carry a certificate fingerprint or outstanding confirmation to another host.
  return <CompatibilityPanel key={props.apiBase} {...props} />;
}
