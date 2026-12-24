/** The way in: the client file while OpenCodex has no Google client, then the sign-in and the saved accounts. */
import { useRef, useState } from "react";
import type { ApiTargetCapture } from "../../api";
import { confirmAction } from "../../action-dialogs";
import { useT } from "../../i18n/shared";
import { IconExternal, IconLock, IconPlus, IconTrash } from "../../icons";
import { oauthAccountDisplayLabel } from "../../provider-workspace/auth";
import { LoginHint } from "../login-url-block";
import { colabRequest, GOOGLE_COLAB_PROVIDER_ID, planName, problemText, type ColabAccount, type ColabStatus } from "./colab-api";
import type { ColabNotify } from "./use-colab-sign-in-status";
import type { ColabSignIn } from "./use-colab-sign-in";

const PERSONAL_MODE_URL = "https://console.cloud.google.com/auth/overview/personal";
const COLAB_API_URL = "https://console.cloud.google.com/apis/library/colaboratory.googleapis.com";
/** The proxy refuses more. A client file from Google is under 1 KB. */
const CLIENT_FILE_MAX_BYTES = 64 * 1024;

function PageLink({ href, children }: { href: string; children: string }) {
  return (
    <a className="btn btn-ghost btn-sm" href={href} target="_blank" rel="noopener noreferrer">
      <IconExternal width={13} height={13} aria-hidden="true" /> {children}
    </a>
  );
}

/** The file's text goes from the picker to the proxy. It is neither kept nor shown here. */
function ClientFileButton({ capture, label, primary, notify, onImported }: {
  capture: ApiTargetCapture;
  label: string;
  primary?: boolean;
  notify: ColabNotify;
  onImported: () => void;
}) {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const importFile = async (file: File | undefined) => {
    if (!file || busy) return;
    if (file.size > CLIENT_FILE_MAX_BYTES) { notify(t("colab.error.file"), false); return; }
    setBusy(true);
    try {
      const clientFile = await file.text();
      const answer = await colabRequest(capture, "/api/colab/client", "PUT", { clientFile });
      notify(answer.ok ? t("colab.setup.done") : problemText(t, answer), answer.ok);
      if (answer.ok) onImported();
    } catch {
      notify(t("colab.error.readFile"), false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <input ref={input} type="file" accept="application/json,.json" className="sr-only" tabIndex={-1} aria-label={label} disabled={busy}
        onChange={event => {
          const field = event.currentTarget;
          void importFile(field.files?.[0]);
          // The same file can be picked again after a correction.
          field.value = "";
        }} />
      <button type="button" className={`btn ${primary ? "btn-primary" : "btn-ghost"} btn-sm`} disabled={busy} onClick={() => input.current?.click()}>
        {busy ? t("colab.setup.importing") : label}
      </button>
    </>
  );
}

export function ColabSetup({ capture, notify, onImported }: { capture: ApiTargetCapture; notify: ColabNotify; onImported: () => void }) {
  const t = useT();
  return (
    <section className="pws-section colab-block" aria-labelledby="colab-setup-title">
      <h3 id="colab-setup-title" className="pws-section-title">{t("colab.setup.title")}</h3>
      <ol className="colab-steps">
        <li>
          <p>{t("colab.setup.project")}</p>
          <PageLink href={PERSONAL_MODE_URL}>{t("colab.setup.projectLink")}</PageLink>
        </li>
        <li>
          <p>{t("colab.setup.api")}</p>
          <PageLink href={COLAB_API_URL}>{t("colab.setup.apiLink")}</PageLink>
        </li>
        <li>
          <p>{t("colab.setup.file")}</p>
          <ClientFileButton primary capture={capture} label={t("colab.setup.fileButton")} notify={notify} onImported={onImported} />
        </li>
      </ol>
      <p className="colab-note">{t("colab.setup.org")}</p>
    </section>
  );
}

function SignInWait({ signIn }: { signIn: ColabSignIn }) {
  const t = useT();
  return (
    <div className="pwi-auth-wait">
      <div className="pwi-auth-wait-title"><span className="pwi-spin-inline" aria-hidden="true" /> {t("prov.waitingBrowser")}</div>
      {signIn.hint && <LoginHint providerId={GOOGLE_COLAB_PROVIDER_ID} hint={signIn.hint} paste={signIn.paste} />}
      <div className="pwi-auth-actions">
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => { void signIn.cancel(); }}>{t("common.cancel")}</button>
      </div>
    </div>
  );
}

export function ColabAccounts({ capture, client, accounts, loadFailed, signIn, notify, onChanged }: {
  capture: ApiTargetCapture;
  client: ColabStatus["client"]["source"];
  /** Undefined until the proxy answered. */
  accounts: ColabAccount[] | undefined;
  loadFailed: boolean;
  signIn: ColabSignIn;
  notify: ColabNotify;
  onChanged: () => Promise<ColabAccount[] | undefined>;
}) {
  const t = useT();
  const [changing, setChanging] = useState<string | null>(null);
  const label = (account: ColabAccount, among = accounts ?? []) => oauthAccountDisplayLabel(among, account, t);

  const switchAccount = async (account: ColabAccount) => {
    setChanging(account.id);
    const answer = await colabRequest<{ needsReauth?: boolean }>(capture, "/api/oauth/accounts/active", "PUT", { provider: GOOGLE_COLAB_PROVIDER_ID, accountId: account.id });
    await onChanged();
    setChanging(null);
    if (!answer.ok) { notify(problemText(t, answer), false); return; }
    const switched = t("colab.accounts.switched", { email: label(account) });
    const ended = answer.data.needsReauth === true;
    notify(ended ? `${switched} ${t("colab.error.signInAgain")}` : switched, !ended);
  };

  const remove = async (account: ColabAccount) => {
    const email = label(account);
    if (!await confirmAction({ message: t("colab.accounts.removeConfirm", { email }), confirmLabel: t("common.remove"), tone: "danger" })) return;
    setChanging(account.id);
    const query = new URLSearchParams({ provider: GOOGLE_COLAB_PROVIDER_ID, id: account.id });
    const answer = await colabRequest<{ warning?: string }>(capture, `/api/oauth/accounts?${query}`, "DELETE");
    if (!answer.ok) {
      setChanging(null);
      notify(problemText(t, answer), false);
      void onChanged();
      return;
    }
    // Only the list after deletion can tell us which account replaced this one.
    const left = await onChanged();
    setChanging(null);
    const next = account.active ? left?.find(candidate => candidate.active) : undefined;
    const text = next ? t("colab.accounts.removedNext", { email, next: label(next, left) }) : t("colab.accounts.removed", { email });
    // The warning names runtimes that Google did not confirm to be gone.
    notify(answer.data.warning ? `${text} ${answer.data.warning}` : text, !answer.data.warning);
  };

  const locked = changing !== null || signIn.starting || signIn.waiting === true;
  const signedOut = accounts?.length === 0;
  return (
    <section className="pws-section colab-block" aria-labelledby="colab-accounts-title">
      <h3 id="colab-accounts-title" className="pws-section-title">{t("colab.accounts.title")}</h3>
      {accounts === undefined && !loadFailed && <p className="muted" role="status">{t("pws.accountsLoading")}</p>}
      {loadFailed && <p className="pwi-auth-state pwi-auth-state--error" role="alert">{t("pws.accountsLoadFailed")}</p>}
      {accounts && accounts.length > 0 && (
        <ul className="pwi-auth-list">
          {accounts.map(account => {
            const name = label(account);
            const address = account.accountLabel ?? account.maskedLabel;
            return (
              <li key={account.id} className={`pwi-auth-acct${account.active ? " pwi-auth-acct--active" : ""}`} aria-current={account.active ? "true" : undefined}>
                <div className="colab-row">
                  <span className={`pwi-auth-dot ${account.needsReauth ? "pwi-auth-dot--warn" : account.active ? "pwi-auth-dot--ok" : "pwi-auth-dot--off"}`} aria-hidden="true" />
                  <span className="pwi-auth-row-copy colab-row-copy">
                    <span className="pwi-auth-row-label">{name}</span>
                    {address && address !== name && <span className="pwi-auth-row-secondary">{address}</span>}
                  </span>
                  <span className="colab-row-actions">
                    {account.plan && <span className="badge badge-muted">{planName(account.plan, t)}</span>}
                    {account.active && <span className="badge badge-primary">{t("colab.accounts.inUse")}</span>}
                    {account.needsReauth && <span className="badge badge-amber">{t("colab.accounts.expired")}</span>}
                    {account.needsReauth
                      ? <button type="button" className="btn btn-primary btn-sm" disabled={locked} aria-label={`${t("colab.accounts.renew")} — ${name}`}
                          onClick={() => { void signIn.start(account.id); }}>{t("colab.accounts.renew")}</button>
                      : !account.active && <button type="button" className="btn btn-primary btn-sm" disabled={locked} aria-label={`${t("prov.accountSwitchTitle")} — ${name}`}
                          onClick={() => { void switchAccount(account); }}>{changing === account.id ? t("pws.accountSwitching") : t("colab.accounts.use")}</button>}
                    <button type="button" className="btn btn-ghost btn-sm btn-icon-only pwi-auth-row-remove" disabled={locked}
                      aria-label={`${t("common.remove")} — ${name}`} title={`${t("common.remove")} — ${name}`}
                      onClick={() => { void remove(account); }}>
                      <IconTrash width={14} height={14} aria-hidden="true" />
                    </button>
                  </span>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {signedOut && !signIn.waiting && (
        <div className="colab-sign-in">
          <p className="colab-note">{t("colab.signIn.hint")}</p>
          <button type="button" className="btn btn-primary" disabled={locked} onClick={() => { void signIn.start(); }}>
            <IconLock width={14} height={14} aria-hidden="true" /> {t("colab.signIn.button")}
          </button>
        </div>
      )}
      {accounts && !signedOut && !signIn.waiting && client !== "none" && (
        <div className="pwi-auth-actions">
          <button type="button" className="btn btn-ghost btn-sm" disabled={locked} onClick={() => { void signIn.start(); }}>
            <IconPlus width={13} height={13} aria-hidden="true" /> {t("pws.addAccount")}
          </button>
        </div>
      )}
      {signIn.waiting && <SignInWait signIn={signIn} />}
      {client === "imported" && (signedOut || signIn.waiting) && (
        // Google limits who may use an app the user made: to an organization, or to the one who made it.
        <details className="colab-details">
          <summary>{t("colab.signIn.refused")}</summary>
          <p className="colab-note">{t(signedOut ? "colab.setup.org" : "colab.accounts.clientLimit")}</p>
          {signedOut && !signIn.waiting && <ClientFileButton capture={capture} label={t("colab.signIn.otherFile")} notify={notify} onImported={() => { void onChanged(); }} />}
        </details>
      )}
    </section>
  );
}
