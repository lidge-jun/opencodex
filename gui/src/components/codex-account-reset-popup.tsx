import { useLayoutEffect, useRef, useState } from "react";
import { isApiTargetCaptureCurrent, supportsVerifiedApiTarget, targetFetch, type ApiTargetCapture } from "../api";
import { readJsonIfOk } from "../fetch-json";
import { useT } from "../i18n/shared";
import { redeemResetCredit, type ResetCreditRequest, type ResetCreditResult } from "./codex-account-pool-handlers";
import type { CodexAccountEntry } from "./codex-account-pool-types";
import type { CodexResetCredit } from "./codex-account-pool-utils";
import { CodexAccountResetModal } from "./codex-account-reset-modal";

export type ResetCreditOpening = { account: CodexAccountEntry; capture: ApiTargetCapture };
export type ResetCreditRefresh = (refresh?: boolean) => Promise<boolean>;
export type ResetCreditFeedback = (message: string, tone: "ok" | "err") => void;

export function CodexAccountResetPopup({ popup, apiBase, holdScope, countOnlyBusy, onCountOnlyBusy, load, feedback, onClose }: {
  popup: ResetCreditOpening; apiBase: string; holdScope: string; load: ResetCreditRefresh; feedback: ResetCreditFeedback; onClose: () => void;
  countOnlyBusy: boolean; onCountOnlyBusy: (busy: boolean) => void;
}) {
  const { account, capture } = popup;
  const t = useT();
  const [confirm, setConfirm] = useState(false);
  const [details, setDetails] = useState<CodexResetCredit[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [redeeming, setRedeeming] = useState(false);
  const busy = useRef(false);
  const mounted = useRef(false);
  const current = () => mounted.current && isApiTargetCaptureCurrent(capture) && supportsVerifiedApiTarget(capture);

  useLayoutEffect(() => {
    mounted.current = true;
    const abort = new AbortController();
    async function readDetails() {
      try {
        const response = await targetFetch(capture,
          `${apiBase}/api/codex-auth/reset-credits?accountId=${encodeURIComponent(account.id)}`, { signal: abort.signal }, { requireVerifiedTarget: true });
        const data = await readJsonIfOk<{ credits?: CodexResetCredit[] }>(response);
        if (!abort.signal.aborted && isApiTargetCaptureCurrent(capture) && supportsVerifiedApiTarget(capture) && Array.isArray(data?.credits)) {
          setDetails(data.credits.map(({ id, ...credit }) => typeof id === "string" ? { ...credit, id } : credit));
        }
      } catch { /* Failed reads leave the spend disabled. */ }
      finally {
        if (!abort.signal.aborted && isApiTargetCaptureCurrent(capture)) setLoading(false);
      }
    }
    void readDetails();
    return () => { mounted.current = false; abort.abort(); };
  }, [account.id, apiBase, capture]);

  async function redeem(request: ResetCreditRequest | undefined): Promise<ResetCreditResult | undefined> {
    if (busy.current || countOnlyBusy) return;
    if (!mounted.current || !isApiTargetCaptureCurrent(capture)) return { ok: false, attempt: "rejected" };
    if (!supportsVerifiedApiTarget(capture)) {
      feedback(t("codexAuth.resetCreditRelayUpgrade"), "err");
      onClose();
      return { ok: false, attempt: "rejected" };
    }
    busy.current = true;
    setRedeeming(true);
    if (!request) onCountOnlyBusy(true);
    try {
      const result = await redeemResetCredit(apiBase, account.id, t,
        (refresh) => current() ? load(refresh) : Promise.resolve(false), request,
        (input, init) => targetFetch(capture, input, init, { requireVerifiedTarget: true }));
      if (!current()) return;
      if (result.toast) feedback(result.toast, result.ok ? "ok" : "err");
      if (result.close) onClose();
      return result;
    } finally {
      if (!request) onCountOnlyBusy(false);
      busy.current = false;
      if (current()) setRedeeming(false);
    }
  }

  return <CodexAccountResetModal resetPopup={account} resetConfirm={confirm} creditDetails={details}
    creditDetailsLoading={loading} redeeming={redeeming || countOnlyBusy} holdScope={holdScope} onClose={onClose}
    onShowConfirm={() => setConfirm(true)} onCancelConfirm={() => setConfirm(false)} onRedeemCredit={redeem} />;
}
