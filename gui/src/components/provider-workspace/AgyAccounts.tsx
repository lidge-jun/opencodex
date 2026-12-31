import { useEffect, useId, useRef, useState } from "react";
import { validProfileName } from "../../../../src/adapters/agy-acp/profile-name";
import { ACCOUNT_POOL_STRATEGIES, type AccountPoolStrategy } from "../../../../src/providers/account-pool/selector";
import { isApiTargetCaptureCurrent, targetFetch } from "../../api";
import { setClientResourceData, useKeyedClientResource } from "../../client-resource";
import { useT, type TKey } from "../../i18n/translation-context";
import { Select } from "../../ui";
import { useRenderTargetCapture } from "../../use-render-target-capture";
import AcpAccountCard from "./AcpAccountCard";
import { agyAccountNote, canUseAccount, type AgyAccountList } from "./agy-account-view";
import "./agy-accounts.css";

const STRATEGY_COPY: Record<AccountPoolStrategy, { label: TKey; hint: TKey }> = {
  "sticky-cache": { label: "agyAccounts.strategySticky", hint: "agyAccounts.hintSticky" },
  "round-robin": { label: "accountPool.strategyRoundRobin", hint: "agyAccounts.hintRoundRobin" },
  "least-used": { label: "agyAccounts.strategyLeastUsed", hint: "agyAccounts.hintLeastUsed" },
  pinned: { label: "agyAccounts.strategyPinned", hint: "agyAccounts.hintPinned" },
};
/** The server reads each quota at most once a minute, so asking more often shows nothing new. */
const IDLE_POLL_MS = 60_000;
/** A login or a first quota reading is expected any moment. */
const WAITING_POLL_MS = 2_500;

export default function AgyAccounts({ apiBase, provider, targetKey, addFocusToken = 0, onAddFocused }: {
  apiBase: string;
  /** The provider row whose strategy and quota settings this tab shows and changes. */
  provider: string;
  targetKey?: string;
  /** A non-zero value moves focus to the add-account field once the list is shown. */
  addFocusToken?: number;
  /** Called after that, so reopening the tab does not take focus again. */
  onAddFocused?: () => void;
}) {
  const t = useT();
  const strategyHintId = useId();
  const nameId = useId();
  const capture = useRenderTargetCapture(apiBase, targetKey);
  const endpoint = `${apiBase}/api/antigravity-acp/accounts?provider=${encodeURIComponent(provider)}`;
  const key = JSON.stringify(["agy-accounts", apiBase, targetKey, provider]);
  const [name, setName] = useState("");
  const [pending, setPending] = useState("");
  const [removeName, setRemoveName] = useState("");
  /** The account whose sign-in this dashboard cannot open, so its card shows the command to run. */
  const [manualRelogin, setManualRelogin] = useState("");
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const addInput = useRef<HTMLInputElement>(null);
  /** Moves on every change, so a slow refresh that started before one cannot undo it on screen. */
  const changes = useRef(0);
  const { data, loading, lastAttemptOk, refresh } = useKeyedClientResource(key, [capture], async signal => {
    const res = await targetFetch(capture, endpoint, { signal, cache: "no-store" });
    if (!res.ok) throw new Error("Account list unavailable");
    return await res.json() as AgyAccountList;
  }, { pollMs: pending || checking ? WAITING_POLL_MS : IDLE_POLL_MS, staleAfterMs: 0 });

  const waiting = data?.accounts.some(account => account.checking === true || account.quota.detail === "checking" || account.relogin === "running") === true;
  if (waiting !== checking) setChecking(waiting);
  if (manualRelogin && data?.accounts.some(account => account.name === manualRelogin && account.relogin === "running")) setManualRelogin("");
  const signedIn = !!pending && data?.names.includes(pending);
  if (signedIn) {
    setPending("");
    setName("");
  }
  useEffect(() => {
    if (!pending) return;
    const timer = window.setTimeout(() => setPending(""), 10 * 60 * 1000);
    return () => window.clearTimeout(timer);
  }, [pending]);
  // Reset times and cooldowns count down between reads.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const ready = data !== undefined;
  useEffect(() => {
    if (!ready || !addFocusToken) return;
    addInput.current?.scrollIntoView?.({ block: "center" });
    addInput.current?.focus();
    onAddFocused?.();
  }, [addFocusToken, onAddFocused, ready]);

  /** Reads every quota again, also when automatic checks are off. */
  async function readQuotas() {
    if (reading || !isApiTargetCaptureCurrent(capture)) return;
    const started = changes.current;
    setReading(true);
    setError("");
    try {
      const res = await targetFetch(capture, endpoint + "&refresh=1", { cache: "no-store" });
      if (!isApiTargetCaptureCurrent(capture)) return;
      const list = res.ok ? await res.json() as AgyAccountList : null;
      if (list && changes.current === started) setClientResourceData(key, list);
      else refresh();
    } catch { refresh(); }
    finally { setReading(false); }
  }

  async function change(action: "add" | "use" | "remove", label: string) {
    if (busy || !isApiTargetCaptureCurrent(capture)) return;
    changes.current++;
    setBusy(true);
    setError("");
    try {
      const res = await targetFetch(capture, endpoint, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, name: label }) });
      if (!isApiTargetCaptureCurrent(capture)) return;
      if (!res.ok) {
        setError(action === "remove" ? t("prov.accountRemoveUnverified", { email: label })
          : action === "use" ? t("prov.accountSwitchFail") : t("agyAccounts.manual"));
        if (action === "remove") refresh();
        return;
      }
      // The server names an account added without a nickname.
      if (action === "add") setPending((await res.json() as { pending: string }).pending);
      else {
        setClientResourceData(key, await res.json() as AgyAccountList);
        if (action === "remove") setRemoveName("");
      }
    } catch {
      setError(t("prov.networkError"));
      if (action === "remove") refresh();
    }
    finally { changes.current++; setBusy(false); }
  }

  /** Independent of the other actions, so one open sign-in holds up no other account. Rejects when it could not start. */
  async function relogin(action: "relogin" | "cancel_relogin", label: string) {
    if (!isApiTargetCaptureCurrent(capture)) return;
    if (action === "relogin" && data?.canOpenTerminal === false) { setManualRelogin(label); return; }
    changes.current++;
    setManualRelogin("");
    setError("");
    try {
      const res = await targetFetch(capture, endpoint, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, name: label }) });
      if (!isApiTargetCaptureCurrent(capture)) return;
      if (res.ok) { setClientResourceData(key, await res.json() as AgyAccountList); return; }
      refresh();
      // Another tab or a terminal already opened it, and the new list shows that.
      if (res.status === 409) return;
      if (res.status === 403 || res.status === 503) setManualRelogin(label);
      else throw new Error("Sign-in unavailable");
    }
    finally { changes.current++; }
  }

  async function chooseStrategy(saved: AgyAccountList["strategy"], accountPoolStrategy: string) {
    if (busy || accountPoolStrategy === saved || !isApiTargetCaptureCurrent(capture)) return;
    changes.current++;
    setBusy(true);
    setError("");
    try {
      const res = await targetFetch(capture, `${apiBase}/api/providers?name=${encodeURIComponent(provider)}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ accountPoolStrategy }) });
      if (!isApiTargetCaptureCurrent(capture)) return;
      if (res.ok) refresh();
      else setError(t("prov.updateFail"));
    } catch { setError(t("prov.networkError")); }
    finally { changes.current++; setBusy(false); }
  }

  const current = new Set(data?.current);
  const label = name.trim();
  const duplicate = data?.names.includes(label) === true;
  const invalid = label !== "" && !validProfileName(label);
  const manual = error === t("agyAccounts.manual");
  return (
    <section className="pwi-auth-section">
      <div className="pwi-auth-head">
        <h3>{t("agyAccounts.title")}</h3>
        <button type="button" className="btn btn-ghost" disabled={reading} aria-busy={reading}
          onClick={() => void readQuotas()}>{reading ? t("agyAccounts.statusChecking") : t("startup.refresh")}</button>
      </div>
      {loading ? <p role="status">{t("common.loading")}</p> : !lastAttemptOk && <p role="alert">{t("agyAccounts.unavailable")}</p>}
      {data && <>
        <div className="agy-strategy">
          <div className="agy-strategy-row">
            <span className="agy-strategy-title">{t("agyAccounts.strategy")}</span>
            <Select value={data.strategy} label={t("agyAccounts.strategy")} describedBy={strategyHintId} disabled={busy || !lastAttemptOk}
              options={ACCOUNT_POOL_STRATEGIES.map(value => ({ value, label: t(STRATEGY_COPY[value].label) }))}
              onChange={value => void chooseStrategy(data.strategy, value)} />
          </div>
          <p id={strategyHintId} className="agy-strategy-hint">{t(STRATEGY_COPY[data.strategy].hint)}</p>
        </div>
        <ul className="agy-cards">
          {data.accounts.map(account => (
            <AcpAccountCard key={account.name} account={account} current={current.has(account.name)} now={now}
              defaultNickname={t("agyAccounts.default")} noteFor={agyAccountNote} reloginDisabled={!lastAttemptOk}
              onRelogin={label => relogin("relogin", label)} onCancelRelogin={label => relogin("cancel_relogin", label).catch(() => { setError(t("prov.networkError")); refresh(); })}
              reloginHelp={manualRelogin === account.name && <><p>{t("agyAccounts.manual")}</p><code>ocx account agy login {account.name}</code></>}
              actions={<>
              {canUseAccount(data, account) && <button type="button" className="btn btn-ghost" disabled={busy || !lastAttemptOk}
                onClick={() => void change("use", account.name)}>{t("prov.accountSwitchTitle")}</button>}
              {account.name !== "default" && <button type="button" className="btn btn-ghost" disabled={busy || !lastAttemptOk}
                aria-label={t("prov.accountRemoveAria", { email: account.name })} onClick={() => setRemoveName(account.name)}>{t("common.delete")}</button>}
            </>} />
          ))}
        </ul>
        {removeName && data.names.includes(removeName) && (
          <div className="pwi-auth-wait" role="group" aria-label={t("prov.accountRemoveAria", { email: removeName })}>
            <p>{t("agyAccounts.removeConfirm", { name: removeName })}</p>
            <div className="pwi-auth-actions">
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setRemoveName("")}>{t("common.cancel")}</button>
              <button type="button" className="btn btn-danger" disabled={busy || !lastAttemptOk}
                onClick={() => void change("remove", removeName)}>{t("common.delete")}</button>
            </div>
          </div>
        )}
        <form className="agy-add" onSubmit={event => {
          event.preventDefault();
          if (!invalid && !duplicate && data.canOpenTerminal && !pending && lastAttemptOk) void change("add", label);
        }}>
          <label className="agy-add-label" htmlFor={nameId}>{t("agyAccounts.label")}</label>
          <div className="agy-add-row">
            <input ref={addInput} id={nameId} className="input" value={name} maxLength={32} disabled={busy || !!pending}
              autoCapitalize="none" autoComplete="off" spellCheck={false}
              onChange={event => { setName(event.target.value); setError(""); }} />
            {data.canOpenTerminal && <button type="submit" className="btn btn-primary" disabled={invalid || duplicate || busy || !!pending || !lastAttemptOk}>
              {t("pws.addAccount")}
            </button>}
          </div>
        </form>
        {(invalid || duplicate) && <p role="status">{t(duplicate ? "agyAccounts.exists" : "agyAccounts.format")}</p>}
        {pending && <p role="status">{t("agyAccounts.pending")}</p>}
        {(!data.canOpenTerminal || error) && <div role={error && !manual ? "alert" : "status"}>
          <p>{error || t("agyAccounts.manual")}</p>
          {(!data.canOpenTerminal || manual) && <code>ocx account agy add{label && !invalid && !duplicate ? " " + label : ""}</code>}
        </div>}
      </>}
    </section>
  );
}
