import { useEffect, useRef, useState } from "react";
import { isApiTargetCaptureCurrent, targetFetch } from "../../api";
import { setClientResourceData, useKeyedClientResource } from "../../client-resource";
import { useT } from "../../i18n/shared";
import { useRenderTargetCapture } from "../../use-render-target-capture";
import { LoginUrlBlock } from "../login-url-block";

type CliStatus = {
  installed: boolean;
  version: string;
  installing: boolean;
  starting: boolean;
  signedIn: boolean | null;
  pending?: { url: string; expiresAt: number };
  error?: "install_failed" | "override_invalid" | "login_start_failed" | "login_failed" | "logout_failed";
};

function QwenCliChildNote() {
  const t = useT();
  return (
    <section className="pwi-section pwi-auth-section pwi-qwen-cli" aria-label={t("qwenCli.title")}>
      <h3 className="pwi-section-title">{t("qwenCli.title")}</h3>
      <p>{t("qwenCli.child")}</p>
    </section>
  );
}

export default function QwenCliSetup({ apiBase, targetKey, onRefreshQuota, readOnly = false }: {
  apiBase: string;
  targetKey?: string;
  onRefreshQuota?: () => Promise<boolean>;
  /** Remote Link child: the relay cannot install or sign in, so say so instead of calling the route. */
  readOnly?: boolean;
}) {
  if (readOnly) return <QwenCliChildNote />;
  return <QwenCliSetupPanel apiBase={apiBase} targetKey={targetKey} onRefreshQuota={onRefreshQuota} />;
}

function QwenCliSetupPanel({ apiBase, targetKey, onRefreshQuota }: {
  apiBase: string;
  targetKey?: string;
  onRefreshQuota?: () => Promise<boolean>;
}) {
  const t = useT();
  const capture = useRenderTargetCapture(apiBase, targetKey);
  const endpoint = apiBase + "/api/qwen-cloud/cli";
  const key = JSON.stringify(["qwen-cli", apiBase, targetKey]);
  const [busy, setBusy] = useState(false);
  const [requestFailed, setRequestFailed] = useState(false);
  const [polling, setPolling] = useState(false);
  const { data, loading, lastAttemptOk, refresh } = useKeyedClientResource(key, [capture], async signal => {
    const res = await targetFetch(capture, endpoint, { signal, cache: "no-store" });
    if (!res.ok) throw new Error("CLI status unavailable");
    return await res.json() as CliStatus;
  }, { pollMs: polling ? 2500 : undefined, staleAfterMs: 0 });

  const waiting = data?.installing === true || data?.starting === true || data?.pending !== undefined;
  if (data && waiting !== polling) setPolling(waiting);

  // A sign-in or sign-out changes what the quota report can say, so ask for it again.
  const signedIn = data?.signedIn ?? null;
  const previous = useRef<boolean | null>(null);
  useEffect(() => {
    if (signedIn === null) return;
    const prior = previous.current;
    previous.current = signedIn;
    // Remounting on the Accounts tab loses the false→true edge. A first signed-in reading still
    // needs a quota refresh, including when approval finished on another tab.
    if (prior === null ? signedIn === true : prior !== signedIn) void onRefreshQuota?.();
  }, [signedIn, onRefreshQuota]);
  useEffect(() => {
    if (lastAttemptOk) setRequestFailed(false);
  }, [data, lastAttemptOk]);

  async function act(action: "install" | "login" | "cancel" | "logout") {
    if (busy || !isApiTargetCaptureCurrent(capture)) return;
    setBusy(true);
    setRequestFailed(false);
    try {
      const res = await targetFetch(capture, endpoint, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action }),
      });
      if (!isApiTargetCaptureCurrent(capture)) return;
      if (!res.ok) setRequestFailed(true);
      else setClientResourceData(key, await res.json() as CliStatus);
    } catch {
      setRequestFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="pwi-section pwi-auth-section pwi-qwen-cli" aria-label={t("qwenCli.title")}>
      <div className="pwi-auth-head">
        <h3 className="pwi-section-title">{t("qwenCli.title")}</h3>
        <button type="button" className="btn btn-ghost" onClick={() => { void refresh(); }}>{t("startup.refresh")}</button>
      </div>
      <p className="pwi-auth-wait-copy">{t("qwenCli.hint")}</p>
      {loading ? <p role="status">{t("common.loading")}</p>
        : !lastAttemptOk && <p role="alert">{t("qwenCli.unavailable")}</p>}
      {requestFailed && <p role="alert">{t("prov.networkError")}</p>}
      {data?.error && <p role="alert">{t(`qwenCli.error.${data.error}`)}</p>}
      {data && (data.installing ? <p role="status">{t("qwenCli.installing")}</p>
        : data.starting ? <p role="status">{t("common.loading")}</p>
        : !data.installed ? <>
          <p>{t("qwenCli.notInstalled")}</p>
          <p className="pwi-auth-wait-copy">{t("qwenCli.installNote", { version: data.version })}</p>
          <div className="pwi-auth-actions">
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void act("install")}>{t("qwenCli.install")}</button>
          </div>
        </>
          : data.pending ? <div className="pwi-auth-wait">
            <p role="status">{t("qwenCli.approve")}</p>
            <LoginUrlBlock url={data.pending.url} openLabel={t("prov.openSignInPage")} />
            <div className="pwi-auth-actions">
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void act("cancel")}>{t("common.cancel")}</button>
            </div>
          </div>
            : <>
              <p role="status">{t(data.signedIn === true ? "qwenCli.signedIn" : data.signedIn === false ? "qwenCli.signedOut" : "qwenCli.unknown")}</p>
              <div className="pwi-auth-actions">
                {data.signedIn === true
                  ? <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void act("logout")}>{t("qwenCli.signOut")}</button>
                  : <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void act("login")}>{t("qwenCli.signIn")}</button>}
              </div>
            </>)}
    </section>
  );
}
