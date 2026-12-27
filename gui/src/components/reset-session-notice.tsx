import { ConnectPairingForm } from "../connect-pairing";
import type { TFn } from "../i18n/shared";
import { inPagePairingTarget, sshForwardCommand, type ResetSessionPairing } from "../reset-session-pairing";
import { useCopyFeedback } from "./use-copy-feedback";
import "../styles/reset-session-notice.css";

const GUIDE = "https://opencodex.me/guides/web-dashboard/#use-resets-when-the-proxy-listens-on-every-interface";

function Command({ command, t }: { command: string; t: TFn }) {
  const feedback = useCopyFeedback<string>();
  const copied = feedback.outcomeFor(command);
  return (
    <>
      <span className="reset-session-command">
        <code>{command}</code>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => feedback.copy(command, command)}>
          {t(copied === "copied" ? "startup.copied" : "startup.copy")}
        </button>
      </span>
      {copied === "unavailable" && <span role="status">{t("prov.linkCopyUnavailable")}</span>}
    </>
  );
}

function OpenElsewhere({ origin, t }: { origin: string; t: TFn }) {
  const tunnel = sshForwardCommand(origin);
  return (
    <ol>
      {tunnel && <li>{t("resetSession.tunnel")}<Command command={tunnel} t={t} /></li>}
      <li>{t("resetSession.openAt")}<Command command={origin} t={t} /></li>
      <li>{t("resetSession.thenPair")}<Command command={`ocx gui pair --origin "${origin}"`} t={t} /></li>
    </ol>
  );
}

/**
 * Shown in place of a late 403 when the proxy says this dashboard sign-in cannot spend resets.
 * `id` lets the disabled button name this text as its description. An older proxy sends no
 * `pairing`, so the general guidance stays.
 */
export function ResetSessionNotice({ id, t, pairing, onPaired }: {
  id: string;
  t: TFn;
  pairing: ResetSessionPairing | undefined;
  /** Re-read the account once the browser holds a session that can spend. */
  onPaired: () => void;
}) {
  if (!pairing) {
    return (
      <p id={id} className="pws-status-warn" role="note" data-reset-session-required style={{ marginTop: 12 }}>
        {t("resetSession.required")}
      </p>
    );
  }
  const target = pairing.state === "here" ? inPagePairingTarget(pairing.origin) : null;
  const blocked = pairing.state === "not-local" || pairing.state === "unavailable";
  return (
    <div className="reset-session-notice" data-reset-session-required={pairing.state}>
      <div id={id} role="note">
        <p className="pws-status-warn">{t("resetSession.reason")}</p>
        {target && <p>{t("resetSession.here")}</p>}
        {blocked && <p>{t(pairing.state === "not-local" ? "resetSession.notLocal" : "resetSession.unavailable")}</p>}
      </div>
      {blocked && <a href={GUIDE} target="_blank" rel="noreferrer">{t("resetSession.guide")}</a>}
      {/* The re-read replaces this notice, so it waits until the new session is committed. */}
      {target && <ConnectPairingForm local target={target} onConnected={() => undefined} onCommitted={onPaired} />}
      {!target && !blocked && <OpenElsewhere origin={pairing.origin} t={t} />}
    </div>
  );
}
