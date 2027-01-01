import { IconExternal, IconLink } from "../icons";
import { useT } from "../i18n/translation-context";
import { useCopyFeedback } from "./use-copy-feedback";
import type { BrowserLaunch } from "../oauth-browser-launch";

/** Whether a login URL is something a browser can be asked to open. */
function isOpenableUrl(url: string): boolean {
  try {
    const protocol = new URL(url).protocol;
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

export function LoginUrlBlock({ url, openLabel }: { url: string; openLabel?: string }) {
  const t = useT();
  const { outcomeFor, copy } = useCopyFeedback<string>();

  if (!url) return null;

  const outcome = outcomeFor(url);

  const label = outcome === "copied"
    ? t("prov.linkCopied")
    : outcome === "unavailable"
      ? t("prov.linkCopyUnavailable")
      : t("prov.copyLink");
  const canOpen = isOpenableUrl(url);

  return (
    <div className="login-url-block">
      <code className="login-url-block-text">{url}</code>
      <div className="login-url-block-actions">
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => copy(url, url)}>
          <IconLink style={{ width: 13, height: 13 }} aria-hidden="true" />
          <span aria-live="polite">{label}</span>
        </button>
        {canOpen && (
          <a href={url} target="_blank" rel="noreferrer" className="login-url-block-open">
            <IconExternal style={{ width: 13, height: 13 }} aria-hidden="true" /> {openLabel ?? t("prov.didntOpen")}
          </a>
        )}
      </div>
    </div>
  );
}

/** What a login-in-progress knows about how the user should finish it. */
export type LoginHintData = {
  url?: string;
  deviceCode?: string;
  instructions?: string;
  browserLaunch?: BrowserLaunch;
};

export type LoginHintPaste = {
  value: string;
  busy: boolean;
  message: string;
  ok: boolean;
  /** Extra submit-only gating (a missing flow id, a preset with no provider). */
  disabled?: boolean;
  /** Surface-specific "submitting" copy; defaults to the shared paste label. */
  submittingLabel?: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
};

export function LoginHint({ hint, paste, providerId }: { hint: LoginHintData; paste?: LoginHintPaste; providerId?: string }) {
  const t = useT();
  const deviceCopy = useCopyFeedback<string>();

  const deviceCode = hint.deviceCode ?? "";
  const url = hint.url ?? "";
  // A device flow may carry no URL at all, so this must not reuse LoginUrlBlock's
  // "empty url means render nothing" rule: the code alone is still actionable.
  if (!deviceCode && !url && !hint.instructions && !paste) return null;

  const deviceOutcome = deviceCopy.outcomeFor(deviceCode);
  const deviceCopyLabel = deviceOutcome === "copied"
    ? t("prov.codeCopied")
    : deviceOutcome === "unavailable"
      ? t("prov.linkCopyUnavailable")
      : t("prov.copyCode");
  // Nothing tried to open a browser for a device grant or a declined launch, so
  // the link is labelled as the way in rather than as a recovery.
  const openLabel = deviceCode || hint.browserLaunch === "skipped" ? t("prov.openSignInPage") : undefined;
  const copyAndOpen = deviceCode && isOpenableUrl(url)
    ? () => {
      deviceCopy.copy(deviceCode, deviceCode);
      window.open(url, "_blank", "noopener,noreferrer");
    }
    : null;

  return (
    <div className="login-hint">
      {hint.browserLaunch === "failed" && url && (
        <div className="notice-warn login-hint-launch-failed" role="status">
          {t("prov.browserLaunchFailed")}
        </div>
      )}
      {deviceCode && (
        <div className="login-hint-device pwi-device-code-wrap">
          <span className="text-label">{t("prov.deviceCode")}</span>
          <code className="login-hint-device-code pwi-device-code">{deviceCode}</code>
          <button type="button" className={copyAndOpen ? "btn btn-ghost btn-sm" : "btn btn-primary btn-sm"}
            onClick={() => deviceCopy.copy(deviceCode, deviceCode)}>
            <span aria-live="polite">{deviceCopyLabel}</span>
          </button>
          {copyAndOpen && (
            <button type="button" className="btn btn-primary btn-sm login-hint-copy-open" onClick={copyAndOpen}>
              {t("prov.copyCodeAndOpen")}
            </button>
          )}
        </div>
      )}
      <LoginUrlBlock url={url} openLabel={openLabel} />
      {hint.instructions && <div className="muted text-label">{hint.instructions}</div>}
      {paste && !deviceCode && providerId !== "m365-copilot" && (
        <div className="login-hint-paste">
          <div className="muted text-label">{t("prov.pasteRedirectHint")}</div>
          <div className="login-hint-paste-row">
            <input
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={paste.value}
              onChange={e => paste.onChange(e.target.value)}
              onKeyDown={e => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  paste.onSubmit();
                }
              }}
              placeholder={t("prov.pasteRedirect")}
              aria-label={t("prov.pasteRedirect")}
              disabled={paste.busy}
              className="input text-label login-hint-paste-input"
            />
            <button
              type="button"
              className="btn btn-ghost"
              disabled={paste.busy || paste.disabled === true || !paste.value.trim()}
              onClick={paste.onSubmit}
            >
              {paste.busy ? (paste.submittingLabel ?? t("prov.pasteSubmitting")) : t("prov.pasteSubmit")}
            </button>
          </div>
          {paste.message && (
            <div className="text-label" aria-live="polite" style={{ color: paste.ok ? "var(--accent-hover)" : "var(--amber)" }}>
              {paste.message}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
