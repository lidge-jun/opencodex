import { useEffect, useRef } from "react";
import { useT } from "../i18n/translation-context";
import type { ResetCreditHold } from "./codex-reset-credit-hold";

const RESET_CREDIT_OUTCOME_GUIDE = "https://opencodex.me/reference/management-api/#check-a-previous-credit-redemption";

export function CodexResetCreditRecovery({ hold, onClose }: { hold: ResetCreditHold; onClose: () => void }) {
  const t = useT();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);

  return (
    <dialog ref={dialog} className="modal-overlay" aria-labelledby="codex-reset-recovery-title"
      onCancel={event => { event.preventDefault(); onClose(); }}>
      <button type="button" className="modal-backdrop-dismiss" aria-label={t("common.close")} tabIndex={-1} onClick={onClose} />
      <div className="modal-card">
        <h3 id="codex-reset-recovery-title">{t("codexAuth.resetCreditsTitle")}</h3>
        <p className="modal-desc">{t("codexAuth.resetCreditPreviousServerUnknown")}</p>
        <dl style={{ overflowWrap: "anywhere" }}>
          <dt><code>operationId</code></dt><dd><code>{hold.operationId}</code></dd>
          <dt><code>creditId</code></dt><dd><code>{hold.creditId}</code></dd>
        </dl>
        <a href={RESET_CREDIT_OUTCOME_GUIDE} target="_blank" rel="noreferrer">{t("codexAuth.resetCreditOutcomeGuide")}</a>
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>{t("common.close")}</button>
        </div>
      </div>
    </dialog>
  );
}
