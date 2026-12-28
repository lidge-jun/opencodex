import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useI18n, type TFn } from "../i18n/shared";
import { IconAlert, IconTicket } from "../icons";
import type { CodexAccountEntry } from "./codex-account-pool-types";
import { CodexCreditItem, CreditExpiry } from "./codex-account-pool-helpers";
import type { ResetCreditRequest, ResetCreditResult } from "./codex-account-pool-handlers";
import { readResetCreditHold, writeResetCreditHold, type ResetCreditHold } from "./codex-reset-credit-hold";
import { expiryTime, formatCreditDate, usableResetCredits, type CodexResetCredit } from "./codex-account-pool-utils";
import { ResetSessionNotice } from "./reset-session-notice";
import type { ResetSessionPairing } from "../reset-session-pairing";

/** Rows without ids are keyed by grant and expiry; repeats of the same pair get an occurrence suffix. */
function keyedCredits(credits: readonly CodexResetCredit[]): { credit: CodexResetCredit; key: string }[] {
  const seen = new Map<string, number>();
  return credits.map(credit => {
    const base = `${credit.granted_at}:${credit.expires_at ?? "none"}`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return { credit, key: count === 0 ? base : `${base}#${count}` };
  });
}

function newOperationId(): string | undefined {
  const api = globalThis.crypto;
  if (api && typeof api.randomUUID === "function") return api.randomUUID();
  if (api && typeof api.getRandomValues === "function") {
    const bytes = api.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
  }
  return undefined;
}

function CreditDates({ credit, locale, t }: { credit: CodexResetCredit; locale: string; t: TFn }) {
  return (
    <div className="credit-item-dates">
      <span>{t("codexAuth.creditGranted", { date: formatCreditDate(credit.granted_at, locale) })}</span>
      {credit.expires_at === null
        ? <span>{t("codexAuth.creditNoExpiry")}</span>
        : <CreditExpiry expiresAt={credit.expires_at} template="codexAuth.creditExpires" locale={locale} t={t} />}
    </div>
  );
}

/**
 * Reset-credit dialog, shared by the current and the classic dashboard. When the proxy reports
 * credit ids it offers a picker and hands the chosen credit to `onRedeemCredit`; without ids it
 * is the count-only spend, says that OpenAI picks the credit, and never names one. A chosen-credit
 * spend with an unknown outcome is held per `holdScope` and account: reopening the dialog shows
 * only a retry of that same credit and operation id, never sent on open.
 */
export function CodexAccountResetModal({
  resetPopup,
  resetConfirm,
  creditDetails,
  creditDetailsLoading,
  creditDetailsError,
  accountReceipt,
  availableCount,
  sessionCanSpend = true,
  sessionPairing,
  onSessionPaired,
  redeeming,
  onClose,
  onShowConfirm,
  onCancelConfirm,
  onRedeemCredit,
  holdScope,
}: {
  resetPopup: CodexAccountEntry;
  resetConfirm: boolean;
  creditDetails: CodexResetCredit[] | null;
  creditDetailsLoading: boolean;
  creditDetailsError?: string;
  accountReceipt?: string;
  availableCount?: number;
  sessionCanSpend?: boolean;
  sessionPairing?: ResetSessionPairing;
  /** The browser now holds a session that may spend; re-read the inventory under it. */
  onSessionPaired?: () => void;
  redeeming: boolean;
  onClose: () => void;
  onShowConfirm: () => void;
  onCancelConfirm: () => void;
  /** Spend the chosen credit, or count-only (`undefined`) when the proxy reports no ids. */
  onRedeemCredit: (request: ResetCreditRequest | undefined) => Promise<ResetCreditResult | undefined>;
  /** The dashboard target the pool belongs to; a held attempt is kept per target and account. */
  holdScope: string;
}) {
  const { locale, t } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const optionRefs = useRef(new Map<string, HTMLDivElement>());
  /** The credit the user picked; null follows the default (the earliest expiry). */
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [noOperationId, setNoOperationId] = useState(false);
  const [holdStorageFailed, setHoldStorageFailed] = useState(false);
  /** The confirmed attempt. A ref, so a second click in the same tick reuses the first id. */
  const intentRef = useRef<ResetCreditRequest | null>(null);
  /** Set once an attempt was sent: its outcome may be unknown, so the choice stays fixed. */
  const [sent, setSent] = useState(false);
  /** Latched once the proxy reported ids: this dialog never degrades to the count-only spend after. */
  const [sawIds, setSawIds] = useState(false);
  const [hold, setHold] = useState<ResetCreditHold | null>(() => readResetCreditHold(holdScope, resetPopup.id));

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  const handleCancel = useCallback((e: React.SyntheticEvent) => {
    e.preventDefault();
    onClose();
  }, [onClose]);

  const credits = creditDetails ?? [];
  const usable = usableResetCredits(credits);
  // A choice is offered only when the proxy reports ids; an older proxy keeps the count-only spend.
  const listedIds = credits.some(credit => typeof credit.id === "string");
  if (listedIds && !sawIds) setSawIds(true);
  // A dialog that ever listed ids stays in targeted mode, so rows vanishing before the final
  // click block the spend instead of turning a reviewed choice into "any credit".
  const picker = listedIds || sawIds;
  const count = (!picker ? availableCount : undefined) ?? resetPopup.quota?.resetCredits ?? 0;
  const chosen = selectedId === null ? usable[0] : usable.find(credit => credit.id === selectedId);
  // A picked credit that left the list is never swapped for another one.
  const chosenGone = selectedId !== null && chosen === undefined;
  const chosenIndex = chosen ? usable.indexOf(chosen) : -1;
  const showType = new Set(usable.flatMap(credit => credit.reset_type ? [credit.reset_type] : [])).size > 1;
  const listedCredits = keyedCredits(credits.filter(c => c.status === undefined || c.status === "available")
    .sort((a, b) => (expiryTime(a) ?? Infinity) - (expiryTime(b) ?? Infinity)));
  // A failed detail read (null) cannot tell an older proxy from a lost list, so it spends nothing.
  const canSpend = sessionCanSpend && !!accountReceipt && !creditDetailsLoading && !redeeming && creditDetails !== null && (picker ? chosen !== undefined : count > 0);

  const showConfirm = () => {
    if (!canSpend) return;
    // Pin the reviewed credit, the default included, so a reload cannot swap what confirm names.
    if (picker && chosen?.id) setSelectedId(chosen.id);
    onShowConfirm();
  };

  const select = (credit: CodexResetCredit, focus: boolean) => {
    if (redeeming || sent || !credit.id) return;
    setSelectedId(credit.id);
    if (focus) optionRefs.current.get(credit.id)?.focus();
  };

  const onOptionKey = (event: React.KeyboardEvent<HTMLDivElement>, index: number) => {
    const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1
      : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      select(usable[index]!, false);
    } else if (step !== 0 && usable.length > 0) {
      event.preventDefault();
      select(usable[(index + step + usable.length) % usable.length]!, true);
    }
  };

  /** Only a definite answer ends an attempt; an unknown one is held for a same-id retry. */
  const send = async (request: ResetCreditRequest) => {
    if (!sessionCanSpend || !accountReceipt || (hold && hold.accountReceipt !== accountReceipt)) return;
    const credit = credits.find(row => row.id === request.creditId) ?? hold?.credit;
    const next: ResetCreditHold = { creditId: request.creditId, operationId: request.operationId, accountReceipt, ...(credit ? { credit } : {}) };
    if (!writeResetCreditHold(holdScope, resetPopup.id, next)) {
      setHoldStorageFailed(true);
      return;
    }
    setHold(next);
    const result = await onRedeemCredit(request);
    // Refusing a retry before dispatch cannot settle the earlier, unanswered attempt.
    if (!result?.attempt || result.attempt === "unknown" || (result.attempt === "rejected" && hold)) return;
    writeResetCreditHold(holdScope, resetPopup.id, null);
    setHold(null);
    if (result.attempt === "rejected") return;
    intentRef.current = null;
    setSent(false);
    setSelectedId(null);
  };

  const redeem = () => {
    if (!canSpend || hold) return;
    if (!picker) {
      void onRedeemCredit(undefined);
      return;
    }
    if (!chosen?.id) return;
    // Keep the attempt for its retry: a new id would let an unanswered spend run twice.
    if (intentRef.current?.creditId !== chosen.id) {
      const operationId = newOperationId();
      if (!operationId) {
        setNoOperationId(true);
        return;
      }
      intentRef.current = { creditId: chosen.id, operationId };
    }
    setSelectedId(chosen.id);
    setSent(true);
    void send(intentRef.current);
  };

  const tabStopId = chosen?.id ?? usable[0]?.id;
  const noticeId = useId();
  const blockedBy = sessionCanSpend ? undefined : noticeId;
  const blockedNotice = !sessionCanSpend && (
    <ResetSessionNotice id={noticeId} t={t} pairing={sessionPairing} onPaired={() => onSessionPaired?.()} />
  );

  return (
    <dialog
      ref={dialogRef}
      className="modal-overlay"
      aria-labelledby="codex-reset-title"
      onCancel={handleCancel}
    >
      <button type="button" className="modal-backdrop-dismiss" aria-label={t("common.close")} tabIndex={-1} onClick={onClose} />
      <div className="modal-card" onClick={e => e.stopPropagation()} role="document">
        {hold ? (
          <>
            <div style={{ textAlign: "center", padding: "12px 0" }}>
              <div className="confirm-icon"><IconAlert width={22} /></div>
              <h3 id="codex-reset-title">{t("codexAuth.resetCreditsTitle")}</h3>
              <div className="card-sub">{resetPopup.email}{resetPopup.plan ? ` · ${resetPopup.plan}` : ""}</div>
              <p className="pws-status-warn" role="alert" style={{ marginTop: 12 }}>{t("codexAuth.resetCreditUnknown")}</p>
              <p className="faint text-label" data-codex-reset-held={hold.creditId}>
                {t("codexAuth.resetCreditHeldWhich")}
                {hold.credit?.reset_type ? ` · ${hold.credit.reset_type}` : ""}
              </p>
              {hold.credit && <CreditDates credit={hold.credit} locale={locale} t={t} />}
              {!creditDetailsLoading && !accountReceipt && (
                <p className="pws-status-warn" role="alert">{creditDetailsError ?? t("codexAuth.resetCreditDetailsFailed")}</p>
              )}
              {holdStorageFailed && <p className="pws-status-warn" role="alert">{t("codexAuth.resetCreditStorageFailed")}</p>}
              {blockedNotice}
            </div>
            <div className="modal-actions">
              <button type="button" className="btn btn-ghost" onClick={onClose}>{t("common.close")}</button>
              <button type="button" className="btn btn-primary" data-codex-reset-retry
                onClick={() => { if (!redeeming) void send(hold); }} disabled={redeeming || !sessionCanSpend || !accountReceipt || hold.accountReceipt !== accountReceipt} aria-describedby={blockedBy}>
                {redeeming ? t("codexAuth.redeeming") : t("codexAuth.resetCreditRetrySame")}
              </button>
            </div>
          </>
        ) : !resetConfirm ? (
          <>
            <h3 id="codex-reset-title"><IconTicket width={16} /> {t("codexAuth.resetCreditsTitle")}</h3>
            <div className="card-sub">{resetPopup.email}{resetPopup.plan ? ` · ${resetPopup.plan}` : ""}</div>
            <div style={{ margin: "16px 0" }}>
              <p className="modal-desc">{t("codexAuth.resetCreditsDesc")}</p>
              {count > 0 ? (
                <>
                  <p style={{ marginBottom: 12 }}>{t("codexAuth.resetCreditsAvailable", { count: String(count) })}</p>
                  {creditDetailsLoading && <p className="faint text-label">{t("common.loading")}</p>}
                  {!creditDetailsLoading && creditDetails === null && (
                    <p className="faint text-label">{creditDetailsError ?? t("codexAuth.resetCreditDetailsFailed")}</p>
                  )}
                  {picker ? (
                    <div className="credit-list" role="radiogroup" aria-label={t("codexAuth.resetCreditChoose")}>
                      {usable.map((credit, index) => {
                        const checked = credit === chosen;
                        return (
                          <div
                            key={credit.id}
                            ref={element => {
                              if (element) optionRefs.current.set(credit.id!, element);
                              else optionRefs.current.delete(credit.id!);
                            }}
                            role="radio"
                            aria-checked={checked}
                            tabIndex={credit.id === tabStopId ? 0 : -1}
                            className={`credit-item anthropic-grant-option${checked ? " credit-next" : ""}`}
                            data-codex-reset-credit={credit.id}
                            onClick={() => select(credit, true)}
                            onKeyDown={event => onOptionKey(event, index)}
                          >
                            <div className="credit-item-head">
                              <span className="anthropic-grant-radio" aria-hidden="true" />
                              <IconTicket width={13} />
                              <span className="credit-item-label">{credit.title || t("codexAuth.creditLabel", { n: String(index + 1) })}</span>
                              {showType && credit.reset_type && (
                                <span className="badge badge-muted text-micro anthropic-grant-count">{credit.reset_type}</span>
                              )}
                            </div>
                            <CreditDates credit={credit} locale={locale} t={t} />
                          </div>
                        );
                      })}
                    </div>
                  ) : credits.length > 0 && (
                    <div className="credit-list">
                      {listedCredits.map(({ credit: c, key }, i) => (
                        <CodexCreditItem key={key} index={i} resetTitle={c.title} grantedAt={c.granted_at} expiresAt={c.expires_at} isNext={false} locale={locale} t={t} />
                      ))}
                    </div>
                  )}
                  {picker && !creditDetailsLoading && usable.length === 0 && (
                    <p className="faint text-label">{t("codexAuth.resetNoCredit")}</p>
                  )}
                  {picker && chosenGone && (
                    <p className="pws-status-warn" role="alert" style={{ marginTop: 8 }}>{t("codexAuth.resetCreditGone")}</p>
                  )}
                  {picker && !chosenGone && usable.length > 1 && chosen === usable[0] && (
                    <p className="card-sub text-caption" style={{ marginTop: 8 }}>{t("codexAuth.resetCreditPickHint")}</p>
                  )}
                  {noOperationId && (
                    <p className="pws-status-warn" role="alert" style={{ marginTop: 8 }}>{t("codexAuth.resetCreditNoOperationId")}</p>
                  )}
                  {blockedNotice}
                  <button type="button" className="btn btn-primary" style={{ marginTop: 12, width: "100%" }}
                    onClick={showConfirm} disabled={!canSpend} aria-describedby={blockedBy}>
                    {t("codexAuth.useOneCredit")}
                  </button>
                  {!picker && (
                    <p className="card-sub text-caption" style={{ marginTop: 8, textAlign: "center" }}>{t("codexAuth.resetCreditServerPicks")}</p>
                  )}
                </>
              ) : (
                <>
                  <p className="faint">{t("codexAuth.noResetCredits")}</p>
                  <p className="modal-desc">{t("codexAuth.earnCreditsHint")}</p>
                </>
              )}
            </div>
          </>
        ) : (
          <>
            <div style={{ textAlign: "center", padding: "12px 0" }}>
              <div className="confirm-icon"><IconAlert width={22} /></div>
              <h3 id="codex-reset-title">{t("codexAuth.confirmResetTitle")}</h3>
              {/* A chosen credit may clear one window only, so it makes no all-limits claim. */}
              <p className="modal-desc">
                {t(picker ? "codexAuth.resetCreditsAvailable" : "codexAuth.confirmResetDesc", { count: String(count) })}
              </p>
              {picker && chosen ? (
                <>
                  <p className="faint text-label" data-codex-reset-confirm-which={chosen.id}>
                    {t("codexAuth.resetCreditConfirmWhich", { n: String(chosenIndex + 1) })}
                    {chosen.reset_type ? ` · ${chosen.reset_type}` : ""}
                  </p>
                  <CreditDates credit={chosen} locale={locale} t={t} />
                </>
              ) : picker ? (
                <p className="pws-status-warn" role="alert">{t("codexAuth.resetCreditGone")}</p>
              ) : (
                <p className="faint text-label">{t("codexAuth.resetCreditServerPicks")}</p>
              )}
              {noOperationId && (
                <p className="pws-status-warn" role="alert">{t("codexAuth.resetCreditNoOperationId")}</p>
              )}
              {holdStorageFailed && <p className="pws-status-warn" role="alert">{t("codexAuth.resetCreditStorageFailed")}</p>}
              <p className="faint text-label">{t("codexAuth.irreversible")}</p>
              {blockedNotice}
            </div>
            <div className="modal-actions">
              <button type="button" className="btn btn-ghost" onClick={onCancelConfirm}>{t("codexAuth.cancel")}</button>
              <button type="button" className="btn btn-primary" onClick={redeem} disabled={!canSpend} aria-describedby={blockedBy}>
                {redeeming ? t("codexAuth.redeeming") : t("codexAuth.useCredit")}
              </button>
            </div>
          </>
        )}
      </div>
    </dialog>
  );
}
