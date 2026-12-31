import { useLayoutEffect, useRef, useState } from "react";
import { captureApiTarget, isApiTargetCaptureCurrent, supportsVerifiedApiTarget, targetFetch, type ApiTargetCapture } from "../api";
import { readJsonIfOk } from "../fetch-json";
import { useT } from "../i18n/translation-context";
import { isResetCreditAccountReceipt } from "./codex-account-pool-handlers";
import type { CodexAccountEntry } from "../hooks/useCodexAccountPool";
import type { CodexResetCredit } from "./codex-reset-credits";
import { CodexAccountResetPopup, type ResetCreditOpening, type ResetCreditRefresh, type ResetCreditFeedback } from "./codex-account-reset-popup";
import { pendingCountOnlySpend } from "./codex-count-only-spend";
import { readResetCreditHold, type ResetCreditHold } from "./codex-reset-credit-hold";
import { CodexResetCreditRecovery } from "./codex-reset-credit-recovery";
import { parseResetSessionPairing } from "../reset-session-pairing";

type Popup = ResetCreditOpening & { recovery?: ResetCreditHold };

/** An opening owns one account and transport capture until the dialog closes. */
export function useCodexResetCreditPopup(apiBase: string, capture: ApiTargetCapture, targetKey: string | undefined, load: ResetCreditRefresh, feedback: ResetCreditFeedback) {
  const t = useT();
  const holdScope = targetKey || (capture.transport === "relay" ? capture.targetKey : apiBase);
  const [popup, setPopup] = useState<Popup | null>(null);
  const nextOpening = useRef(0);
  const pendingRead = useRef<AbortController | null>(null);
  const activeCapture = useRef<ApiTargetCapture | null>(null);
  useLayoutEffect(() => {
    activeCapture.current = capture;
    return () => { activeCapture.current = null; pendingRead.current?.abort(); };
  }, [capture]);
  const poolCurrent = () => activeCapture.current === capture && isApiTargetCaptureCurrent(capture) && supportsVerifiedApiTarget(capture);
  const close = () => {
    // A new opening can already own the pending read before React commits its dialog.
    if (popup?.id !== nextOpening.current) return;
    pendingRead.current?.abort();
    setPopup(null);
  };
  if (popup && popup.capture !== capture) setPopup(null);
  const openResetPopup = async (account: CodexAccountEntry) => {
    if (!isApiTargetCaptureCurrent(capture)) return;
    pendingRead.current?.abort();
    const opening: ResetCreditOpening = { id: ++nextOpening.current, account, capture };
    // Older clients kept unresolved attempts under the relay URL without the hub identity.
    const legacyRelayBase = capture.transport === "same-origin" ? null
      : `${captureApiTarget("machine").apiBase}/api/machine/hub-relay`;
    const legacyHold = legacyRelayBase && holdScope !== legacyRelayBase ? readResetCreditHold(legacyRelayBase, account.id) : null;
    const hold = readResetCreditHold(holdScope, account.id);
    const unboundHold = legacyHold ?? (hold && (!isResetCreditAccountReceipt(hold.accountReceipt) || hold.accountReceipt !== account.upstreamAccountKey) ? hold : null);
    if (unboundHold) {
      setPopup({ ...opening, recovery: unboundHold });
      return;
    }
    if (!supportsVerifiedApiTarget(capture)) {
      feedback(t("codexAuth.resetCreditRelayUpgrade"), "err");
      return;
    }
    const abort = new AbortController();
    pendingRead.current = abort;
    setPopup(opening);
    const pending = pendingCountOnlySpend(holdScope, account.id);
    if (pending) await pending;
    if (abort.signal.aborted || !poolCurrent()) return;
    const loaded: Popup = { ...opening, details: null };
    try {
      const query = new URLSearchParams({ accountId: account.id, confirmAccount: "1" });
      const response = await targetFetch(capture,
        `${apiBase}/api/codex-auth/reset-credits?${query}`, { signal: abort.signal }, { requireVerifiedTarget: true });
      const data = await readJsonIfOk<{ credits?: CodexResetCredit[]; accountReceipt?: unknown; available_count?: unknown; sessionCanSpend?: unknown }>(response);
      if (Array.isArray(data?.credits) && supportsVerifiedApiTarget(capture)) {
        // The sign-in's right to spend does not depend on whether this account could be confirmed.
        loaded.sessionCanSpend = data.sessionCanSpend !== false;
        loaded.sessionPairing = parseResetSessionPairing(data);
        if (!isResetCreditAccountReceipt(data.accountReceipt) || data.accountReceipt !== account.upstreamAccountKey) {
          loaded.detailsError = t("codexAuth.resetCreditAccountUnverified");
          if (hold) loaded.recovery = hold;
        } else {
          loaded.details = data.credits.map(({ id, ...credit }) => typeof id === "string" ? { ...credit, id } : credit);
          loaded.accountReceipt = data.accountReceipt;
          if (typeof data.available_count === "number" && Number.isSafeInteger(data.available_count) && data.available_count >= 0) {
            loaded.availableCount = data.available_count;
          }
        }
      }
    } catch { /* A failed detail read leaves the spend disabled. */ }
    if (abort.signal.aborted || !isApiTargetCaptureCurrent(capture)) return;
    pendingRead.current = null;
    setPopup(current => current === opening ? loaded : current);
  };
  return {
    openResetPopup,
    resetDialog: popup && popup.capture === capture && (popup.recovery
      ? <CodexResetCreditRecovery key={popup.id} hold={popup.recovery} onClose={close} />
      : <CodexAccountResetPopup key={popup.id} popup={popup} apiBase={apiBase} holdScope={holdScope}
          poolCurrent={poolCurrent} load={load} feedback={feedback} onClose={close}
          onSessionPaired={() => { void openResetPopup(popup.account); }} />
    ),
  };
}
