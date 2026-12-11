import { useLayoutEffect, useRef, useState } from "react";
import { captureApiTarget, isApiTargetCaptureCurrent, supportsVerifiedApiTarget, targetFetch, type ApiTargetCapture } from "../api";
import { readJsonIfOk } from "../fetch-json";
import { useT } from "../i18n/shared";
import type { CodexAccountEntry } from "./codex-account-pool-types";
import type { CodexResetCredit } from "./codex-account-pool-utils";
import { CodexAccountResetPopup, type ResetCreditOpening, type ResetCreditRefresh, type ResetCreditFeedback } from "./codex-account-reset-popup";
import { readResetCreditHold } from "./codex-reset-credit-hold";

/** An opening owns one account and transport capture until the dialog closes. */
export function useCodexResetCreditPopup(apiBase: string, capture: ApiTargetCapture, targetKey: string | undefined, load: ResetCreditRefresh, feedback: ResetCreditFeedback) {
  const t = useT();
  const holdScope = targetKey || (capture.transport === "relay" ? capture.targetKey : apiBase);
  const [popup, setPopup] = useState<ResetCreditOpening | null>(null);
  const pendingRead = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => { pendingRead.current?.abort(); }, [capture]);
  // A count-only POST has no idempotency key. Its lock must survive closing this dialog.
  const [pendingCountOnly, setPendingCountOnly] = useState<ReadonlySet<string>>(() => new Set());
  const spendKey = popup && JSON.stringify([holdScope, popup.account.id]);
  if (popup && popup.capture !== capture) setPopup(null);
  return {
    openResetPopup: async (account: CodexAccountEntry) => {
      if (!isApiTargetCaptureCurrent(capture)) return;
      // Older classic builds kept unresolved attempts under the relay URL without the hub identity.
      const legacyRelayBase = capture.transport === "same-origin" ? null
        : `${captureApiTarget("machine").apiBase}/api/machine/hub-relay`;
      if (legacyRelayBase && holdScope !== legacyRelayBase && readResetCreditHold(legacyRelayBase, account.id)) {
        feedback(t("codexAuth.resetCreditPreviousServerUnknown"), "err");
        return;
      }
      if (!supportsVerifiedApiTarget(capture)) {
        feedback(t("codexAuth.resetCreditRelayUpgrade"), "err");
        return;
      }
      pendingRead.current?.abort();
      const abort = new AbortController();
      pendingRead.current = abort;
      const opening: ResetCreditOpening = { account, capture };
      setPopup(opening);
      let details: CodexResetCredit[] | null = null;
      try {
        const response = await targetFetch(capture,
          `${apiBase}/api/codex-auth/reset-credits?accountId=${encodeURIComponent(account.id)}`, { signal: abort.signal }, { requireVerifiedTarget: true });
        const data = await readJsonIfOk<{ credits?: CodexResetCredit[] }>(response);
        if (Array.isArray(data?.credits) && supportsVerifiedApiTarget(capture)) {
          details = data.credits.map(({ id, ...credit }) => typeof id === "string" ? { ...credit, id } : credit);
        }
      } catch { /* A failed detail read leaves the spend disabled. */ }
      if (abort.signal.aborted || !isApiTargetCaptureCurrent(capture)) return;
      pendingRead.current = null;
      setPopup(current => current === opening ? { ...opening, details } : current);
    },
    resetDialog: popup && spendKey && popup.capture === capture && (
      <CodexAccountResetPopup key={popup.account.id} popup={popup} apiBase={apiBase} holdScope={holdScope}
        countOnlyBusy={pendingCountOnly.has(spendKey)}
        onCountOnlyBusy={busy => setPendingCountOnly(previous => {
          const next = new Set(previous);
          if (busy) next.add(spendKey);
          else next.delete(spendKey);
          return next;
        })}
        load={load} feedback={feedback} onClose={() => {
          pendingRead.current?.abort();
          setPopup(null);
        }} />
    ),
  };
}
