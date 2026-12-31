import { useLayoutEffect, useRef, useState } from "react";
import { isApiTargetCaptureCurrent, supportsVerifiedApiTarget, targetFetch, type ApiTargetCapture } from "../api";
import { useT } from "../i18n/translation-context";
import { redeemResetCredit, type ResetCreditRequest, type ResetCreditResult } from "./codex-account-pool-handlers";
import type { CodexAccountEntry } from "../hooks/useCodexAccountPool";
import type { CodexResetCredit } from "./codex-reset-credits";
import { CodexAccountResetModal } from "./codex-account-reset-modal";
import { runCountOnlySpend } from "./codex-count-only-spend";
import type { ResetSessionPairing } from "../reset-session-pairing";

/** Missing details are pending, null is a failed read, and an array is a verified inventory. */
export type ResetCreditOpening = {
  id: number; account: CodexAccountEntry; capture: ApiTargetCapture;
  details?: CodexResetCredit[] | null; detailsError?: string; accountReceipt?: string; availableCount?: number;
  /** False only when the proxy says this sign-in cannot spend; older proxies omit it. */
  sessionCanSpend?: boolean;
  sessionPairing?: ResetSessionPairing;
};
export type ResetCreditRefresh = (refresh?: boolean) => Promise<boolean>;
export type ResetCreditFeedback = (message: string, tone: "ok" | "err") => void;

export function CodexAccountResetPopup({ popup, apiBase, holdScope, poolCurrent, load, feedback, onClose, onSessionPaired }: {
  popup: ResetCreditOpening; apiBase: string; holdScope: string; load: ResetCreditRefresh; feedback: ResetCreditFeedback; onClose: () => void;
  poolCurrent: () => boolean;
  /** Reopen the account under the browser's new session. */
  onSessionPaired: () => void;
}) {
  const { account, capture } = popup;
  const t = useT();
  const [confirm, setConfirm] = useState(false);
  const [redeeming, setRedeeming] = useState(false);
  const busy = useRef(false);
  const mounted = useRef(false);
  const current = () => mounted.current && isApiTargetCaptureCurrent(capture) && supportsVerifiedApiTarget(capture);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function redeem(request: ResetCreditRequest | undefined): Promise<ResetCreditResult | undefined> {
    if (busy.current || !popup.accountReceipt) return;
    if (!mounted.current || !isApiTargetCaptureCurrent(capture)) return { ok: false, attempt: "rejected" };
    if (!supportsVerifiedApiTarget(capture)) {
      feedback(t("codexAuth.resetCreditRelayUpgrade"), "err");
      onClose();
      return { ok: false, attempt: "rejected" };
    }
    busy.current = true;
    setRedeeming(true);
    const send = async () => {
      // A count-only result belongs to the pool even after dismissal. Only the opening
      // that sent the request may close itself or settle its selected-credit hold.
      const mayReport = request ? current : poolCurrent;
      const result = await redeemResetCredit(apiBase, account.id, t,
        (refresh) => mayReport() ? load(refresh) : Promise.resolve(false), request,
        (input, init) => targetFetch(capture, input, init, { requireVerifiedTarget: true }), popup.accountReceipt);
      if (result.accountChanged && poolCurrent()) {
        // Retire the stale confirmation immediately; a slow account-list refresh must
        // not keep its controls or delay the classification of an existing hold.
        void load(true).catch(() => false);
      }
      if ((result.accountChanged ? current() : mayReport()) && result.toast) feedback(result.toast, result.ok ? "ok" : "err");
      if (!current()) return;
      if (result.close) onClose();
      return result;
    };
    try {
      return request ? await send() : await runCountOnlySpend(holdScope, account.id, send);
    } finally {
      busy.current = false;
      if (mounted.current) setRedeeming(false);
    }
  }

  return <CodexAccountResetModal resetPopup={account} resetConfirm={confirm} creditDetails={popup.details ?? null}
    creditDetailsLoading={popup.details === undefined} creditDetailsError={popup.detailsError}
    accountReceipt={popup.accountReceipt} availableCount={popup.availableCount} sessionCanSpend={popup.sessionCanSpend} redeeming={redeeming} holdScope={holdScope} onClose={onClose}
    sessionPairing={popup.sessionPairing} onSessionPaired={onSessionPaired} onShowConfirm={() => setConfirm(true)} onCancelConfirm={() => setConfirm(false)} onRedeemCredit={redeem} />;
}
