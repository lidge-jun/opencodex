/**
 * One Accounts-tab login row with unified single-row anatomy:
 * fixed icon slot | flexible identity column | flush-right action cluster.
 */
import { useT } from "../../i18n/translation-context";
import { LoginHint } from "../login-url-block";
import { ProviderIcon } from "../provider-workspace/ProviderRail";
import { shouldShowLoginHint, type CatalogLoginHint } from "./login-hint-visibility";
import { parseCatalogAccountLabel, type AccountLoginRow, type AccountLoginStatus } from "./account-row-types";

function accountStatus(row: AccountLoginRow, status: AccountLoginStatus | undefined, t: ReturnType<typeof useT>) {
  const loggedIn = !!status?.loggedIn;
  const hasError = !loggedIn && Boolean(status?.error);
  const statusText = loggedIn
    ? (status?.email ?? row.statusLabel ?? t("modal.accountLoggedIn"))
    : (status?.error ?? row.statusLabel ?? t("modal.accountLoggedOut"));
  return { loggedIn, hasError, statusText };
}

export default function CatalogAccountRow({
  row,
  status,
  busyProvider,
  loginHint,
  paste,
  onLogin,
  onCancelLogin,
  onLogout,
  onManage,
}: {
  row: AccountLoginRow;
  status?: AccountLoginStatus;
  busyProvider: string | null;
  loginHint: CatalogLoginHint | null;
  paste?: {
    value: string;
    busy: boolean;
    message: string;
    ok: boolean;
    onChange: (value: string) => void;
    onSubmit: (provider: string) => void;
  };
  onLogin?: (provider: string, addAccount?: boolean) => void;
  onCancelLogin?: (provider: string) => void;
  onLogout?: (provider: string) => void;
  onManage?: (provider: string) => void;
}) {
  const t = useT();
  const busy = busyProvider === row.id;
  const { loggedIn, hasError, statusText } = accountStatus(row, status, t);
  const { primary, qualifier } = parseCatalogAccountLabel(row.label);
  const showHint = shouldShowLoginHint(row, busyProvider, loginHint);

  return (
    <div
      className={`list-row provider-catalog-account-row${showHint ? " provider-catalog-account-row--waiting" : ""}`}
      data-account-provider={row.id}
      data-account-state={loggedIn ? "connected" : hasError ? "error" : "disconnected"}
    >
      <div className="provider-catalog-account-row-head">
        <ProviderIcon name={row.id} cls="provider-icon provider-icon-sm" />
        <div className="provider-catalog-row-identity">
          <div className="title" title={row.label}>
            <span className="provider-catalog-row-name">{primary}</span>
            {qualifier && (
              <span className="provider-catalog-row-qualifier">
                {" "}<span className="provider-catalog-row-sep" aria-hidden="true">·</span>{" "}
                {qualifier}
              </span>
            )}
          </div>
          <div
            className={`sub provider-catalog-account-status${loggedIn ? " is-connected" : hasError ? " is-error" : ""}`}
            title={statusText}
          >
            {(loggedIn || hasError) && <span className="provider-catalog-status-dot" aria-hidden="true" />}
            <span className="provider-catalog-status-text">{statusText}</span>
          </div>
        </div>
        <div className="provider-catalog-account-actions">
          {row.kind === "colab" ? (
            onManage && (
              <button type="button" className={loggedIn ? "btn btn-sm btn-ghost" : "btn btn-sm btn-primary"} onClick={() => onManage(row.id)}>
                {t(loggedIn ? "modal.accountManage" : "modal.accountLogin")}
              </button>
            )
          ) : row.kind === "key" ? null : row.kind === "codex" ? (
            <>
              {loggedIn && (
                <a className="btn btn-sm btn-ghost" href={row.href ?? "#codex-set"}>{t("modal.accountManage")}</a>
              )}
              {onLogin && (
                <button
                  type="button"
                  className={loggedIn ? "btn btn-sm btn-ghost" : "btn btn-sm btn-primary"}
                  disabled={busy}
                  onClick={() => { if (!busy) onLogin(row.id); }}
                >
                  {busy ? t("codexAuth.enablingOpenai") : loggedIn ? t("modal.accountAdd") : t("modal.accountLogin")}
                </button>
              )}
            </>
          ) : loggedIn ? (
            <>
              {onManage && (
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => onManage(row.id)}>
                  {t("modal.accountManage")}
                </button>
              )}
              {onLogin && (
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  disabled={busy}
                  onClick={() => { if (!busy) onLogin(row.id, true); }}
                >
                  {busy ? t("prov.waitingBrowser") : t("modal.accountAdd")}
                </button>
              )}
              {busy && onCancelLogin && (
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => onCancelLogin(row.id)}>
                  {t("common.cancel")}
                </button>
              )}
              {onLogout && !busy && (
                <button
                  type="button"
                  className="btn btn-sm btn-ghost provider-catalog-logout-btn"
                  onClick={() => onLogout(row.id)}
                >
                  {t("modal.accountLogout")}
                </button>
              )}
            </>
          ) : busy ? (
            onCancelLogin && (
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => onCancelLogin(row.id)}>
                {t("common.cancel")}
              </button>
            )
          ) : (
            onLogin && (
              <button type="button" className="btn btn-sm btn-primary" onClick={() => onLogin(row.id)}>
                {t("modal.accountLogin")}
              </button>
            )
          )}
        </div>
      </div>
      {showHint && loginHint && (
        <LoginHint
          providerId={row.id}
          hint={{ url: loginHint.url, deviceCode: loginHint.deviceCode, instructions: loginHint.instructions, browserLaunch: loginHint.browserLaunch }}
          {...(paste
            ? {
              paste: {
                value: paste.value,
                busy: paste.busy,
                message: paste.message,
                ok: paste.ok,
                onChange: paste.onChange,
                onSubmit: () => paste.onSubmit(row.id),
              },
            }
            : {})}
        />
      )}
    </div>
  );
}
