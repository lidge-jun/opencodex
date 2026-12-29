import { ConnectPairingForm } from "../connect-pairing";
import type { TFn } from "../i18n/shared";
import { connectedToHub, inPagePairingTarget, sshForwardCommand, type ResetSessionPairing } from "../reset-session-pairing";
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

function OpenElsewhere({ origin, hub, t }: { origin: string; hub: boolean; t: TFn }) {
  // This browser already reaches the hub, so a forward to it would add nothing.
  const tunnel = hub ? null : sshForwardCommand(origin);
  return (
    <ol>
      {tunnel && <li>{t("resetSession.tunnel")}<Command command={tunnel} t={t} /></li>}
      <li>{t("resetSession.openAt")}<Command command={origin} t={t} /></li>
      <li>{t(hub ? "resetSession.thenPairHub" : "resetSession.thenPair")}<Command command={`ocx gui pair --origin "${origin}"`} t={t} /></li>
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
        {t("resetSession.required")} {t("resetSession.updateProxy")}
      </p>
    );
  }
  const target = pairing.state === "here" ? inPagePairingTarget(pairing.origin) : null;
  // Sending the reader to the address they are already on would repeat the same steps forever.
  const state = pairing.state === "open" && pairing.origin === window.location.origin ? "unavailable" : pairing.state;
  const blocked = state === "not-local" || state === "unavailable";
  const hub = connectedToHub() || (target !== null && target.serverOrigin !== window.location.origin);
  return (
    <div className="reset-session-notice" data-reset-session-required={state}>
      <div id={id} role="note">
        <p className="pws-status-warn">{t("resetSession.reason")}</p>
        {target && <p>{t(hub ? "resetSession.hereHub" : "resetSession.here")}</p>}
        {blocked && <p>{t(state === "not-local" ? "resetSession.notLocal" : "resetSession.unavailable")}</p>}
      </div>
      {blocked && <a href={GUIDE} target="_blank" rel="noreferrer">{t("resetSession.guide")}</a>}
      {/* The re-read replaces this notice, so it waits until the new session is committed. */}
      {target && <ConnectPairingForm local={!hub} target={target} onConnected={() => undefined} onCommitted={onPaired} />}
      {!target && !blocked && pairing.state !== "unavailable" && <OpenElsewhere origin={pairing.origin} hub={hub} t={t} />}
    </div>
  );
}
