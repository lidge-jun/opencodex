import { useEffect, useId, useRef, useState } from "react";
import { isApiTargetCaptureCurrent, targetFetch } from "../api";
import { formatQuotaPercent } from "../quota-summary";
import { navigateHash } from "../hash-routing";
import { useRenderTargetCapture } from "../use-render-target-capture";
import { parseHardLockOverrides } from "../main-hard-lock-parse";
import { useI18n } from "../i18n/translation-context";
import { hardLockThresholds, type MainAccountHardLockStatus } from "../hooks/useCodexAccountPool";
import { isValidDateTimestampMs } from "../../../src/codex/quota-types";

type Kind = "short" | "long" | "both";
type Props = { policy: MainAccountHardLockStatus; apiBase: string; targetKey?: string; onChanged: () => Promise<boolean>; onManage?: () => void; identity?: string };

export function MainHardLockBanner({ policy, apiBase, targetKey, onChanged, onManage, identity }: Props) {
  const { t, locale } = useI18n();
  const capture = useRenderTargetCapture(apiBase, targetKey);
  const [overrides, setOverrides] = useState<NonNullable<MainAccountHardLockStatus["overrides"]>>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState<{ kind: Kind; policy: string; capture: typeof capture; targetKey?: string; identity?: string } | null>(null);
  const policySignature = JSON.stringify(policy);
  const activeConfirm = confirm && confirm.policy === policySignature && confirm.capture === capture && confirm.targetKey === targetKey && confirm.identity === identity ? confirm : null;
  const confirmFocus = useRef(false);
  const confirmId = useId();
  const confirmButton = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const manage = useRef<HTMLButtonElement>(null);
  const restore = useRef(false);
  if (confirm && !activeConfirm) {
    setConfirm(null);
  }
  useEffect(() => { if (activeConfirm) confirmButton.current?.focus(); }, [activeConfirm]);
  useEffect(() => { if (!pending && restore.current) { restore.current = false; (trigger.current?.isConnected ? trigger.current : manage.current)?.focus(); } }, [pending, activeConfirm]);
  // A confirmation that disappears while focused (cancel, submit or a stale state) hands focus to a
  // surviving control, unless the user has already moved it elsewhere.
  useEffect(() => {
    if (activeConfirm || !confirmFocus.current) return;
    confirmFocus.current = false;
    const doc = manage.current?.ownerDocument;
    if (doc?.activeElement && doc.activeElement !== doc.body) return;
    (trigger.current?.isConnected && !trigger.current.disabled ? trigger.current : manage.current)?.focus();
  }, [activeConfirm]);
  const busy = useRef(false);
  const readGeneration = useRef(0);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // The post-await write checks effect disposal, the read generation and the render target.
  // react-doctor-disable-next-line react-doctor/no-set-state-after-await-in-effect
  useEffect(() => {
    let live = true;
    const generation = ++readGeneration.current;
    void targetFetch(capture, `${capture.apiBase}/api/settings`).then(async response => {
      if (!response.ok) throw new Error();
      const payload = await response.json() as { mainAccountHardLock?: MainAccountHardLockStatus };
      if (live && generation === readGeneration.current && isApiTargetCaptureCurrent(capture)) setOverrides(parseHardLockOverrides(payload.mainAccountHardLock?.overrides));
    }).catch(() => { /* Keep the last observed override state on a failed refresh. */ });
    return () => { live = false; };
  }, [capture, policy]);
  const limit = new Intl.NumberFormat(locale, { style: "percent", maximumSignificantDigits: 15 });
  const windows = policy.windows ?? [];
  const blocked = windows.filter(window => window.state === "blocked");
  const time = (value: number) => {
    const date = new Date(value), now = new Date();
    const today = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
    return new Intl.DateTimeFormat(locale, { ...(!today ? { month: "short", day: "numeric" } as const : {}), hour: "2-digit", minute: "2-digit" }).format(date);
  };
  const act = async (body: Record<string, string | boolean>) => {
    if (busy.current) return;
    busy.current = true; readGeneration.current++; setPending(true); setError("");
    try {
      const response = await targetFetch(capture, `${capture.apiBase}/api/settings`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const payload = await response.json().catch(() => ({})) as { error?: unknown; mainAccountHardLockOverrides?: MainAccountHardLockStatus["overrides"] };
      if (!response.ok) throw new Error(typeof payload.error === "string" ? payload.error : t("hardLockBanner.error"));
      if (!isApiTargetCaptureCurrent(capture)) return;
      setOverrides(parseHardLockOverrides(payload.mainAccountHardLockOverrides));
      if (activeConfirm) restore.current = true;
      setConfirm(null);
      if (!await onChanged()) throw new Error(t("hardLockBanner.error"));
    } catch (e) {
      if (mounted.current && isApiTargetCaptureCurrent(capture)) setError(e instanceof Error ? e.message : t("hardLockBanner.error"));
    } finally { busy.current = false; if (mounted.current && isApiTargetCaptureCurrent(capture)) setPending(false); }
  };
  const unlock = (kind: Kind, button: HTMLButtonElement) => {
    const selected = blocked.filter(window => kind === "both" || window.kind === kind);
    if (selected.some(window => !isValidDateTimestampMs(window.resetAt))) { trigger.current = button; setConfirm({ kind, policy: policySignature, capture, targetKey, identity }); }
    else void act({ codexMainAccountHardLockUnlock: kind });
  };
  return <div className={`codex-main-hard-lock-status${windows.length ? " codex-main-hard-lock-banner" : ""}${blocked.length ? " is-blocked" : ""}`} aria-busy={pending || undefined}>
    {windows.length === 0 && <p role="status">{t(policy.state === "blocked" ? "codexAuth.mainHardLockBlocked" : policy.state === "ready" ? "codexAuth.mainHardLockMonitoring" : "codexAuth.mainHardLockUnknown", hardLockThresholds(policy.thresholds))}</p>}
    {windows.map(window => {
      const name = t(window.period === "short" ? "hardLockBanner.short" : window.period === "weekly" ? "hardLockBanner.weekly" : "hardLockBanner.monthly");
      const override = overrides.find(item => item.window === window.kind);
      const resetAt = isValidDateTimestampMs(window.resetAt) ? window.resetAt : undefined;
      const overrideExpiresAt = override?.expiresAt;
      const deadline = resetAt ?? (isValidDateTimestampMs(overrideExpiresAt) ? overrideExpiresAt : undefined);
      return <div key={window.kind} className="codex-main-hard-lock-window">
        {window.state === "blocked" && <><p>{name} {formatQuotaPercent(window.percent, t)} · {t("quotaSummary.limitOnly", { count: limit.format(window.threshold / 100) })} · {resetAt !== undefined ? t("hardLockBanner.reset", { time: time(resetAt) }) : t("hardLockBanner.unknownReset")}</p>
          <button type="button" className="link-btn" disabled={pending} onClick={event => unlock(window.kind, event.currentTarget)}>{t("hardLockBanner.unlock")}</button></>}
        {(window.state === "ready" || window.state === "unknown") && !override?.suspended && <p role="status">{name}: {t(window.state === "ready" ? "codexAuth.mainHardLockMonitoring" : "codexAuth.mainHardLockUnknown", hardLockThresholds(policy.thresholds))}</p>}
        {window.state === "reset-passed" && <p role="status">{name}: {t("hardLockBanner.rechecking")}</p>}
        {override?.suspended && <p role="status">{name}: {t("hardLockBanner.waiting")}</p>}
        {window.state === "unlocked" && <><p>{name}: {window.unlockedBy === "use-remaining" ? t("hardLockBanner.remaining") : window.unlockedBy === "credits" ? t("hardLockBanner.credits") : deadline !== undefined ? t("hardLockBanner.override", { time: time(deadline) }) : t("hardLockBanner.waiting")}</p>
          {window.unlockedBy === "override" && <button type="button" className="link-btn" disabled={pending} onClick={() => void act({ codexMainAccountHardLockResume: window.kind })}>{t("hardLockBanner.resume")}</button>}</>}
        {override?.suspended && window.state !== "unlocked" && <button type="button" className="link-btn" disabled={pending} onClick={() => void act({ codexMainAccountHardLockResume: window.kind })}>{t("hardLockBanner.resume")}</button>}
      </div>;
    })}
    {overrides.filter(item => item.suspended && !windows.some(window => window.kind === item.window)).map(item => <div key={item.window}><p role="status">{t("hardLockBanner.waiting")}</p><button type="button" className="link-btn" disabled={pending} onClick={() => void act({ codexMainAccountHardLockResume: item.window })}>{t("hardLockBanner.resume")}</button></div>)}
    {(blocked.length > 0 || overrides.length > 0) && <><p>{t("hardLockBanner.warning")}</p><p>{t("hardLockBanner.ends")}</p></>}
    {activeConfirm && <div role="group" onFocus={() => { confirmFocus.current = true; }} onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) confirmFocus.current = false; }} aria-labelledby={confirmId}><p id={confirmId}>{t("hardLockBanner.unknownConfirm")}</p><button ref={confirmButton} type="button" className="link-btn" disabled={pending} onClick={() => void act({ codexMainAccountHardLockUnlock: activeConfirm.kind })}>{t("hardLockBanner.confirm")}</button><button type="button" className="link-btn" disabled={pending} onClick={() => { restore.current = true; setConfirm(null); }}>{t("codexAuth.cancel")}</button></div>}
    {pending && <p role="status">{t("common.saving")}</p>}
    {error && <p role="alert">{error}</p>}
    <div className="codex-main-hard-lock-actions">
      {overrides.some(item => item.window === "short") && overrides.some(item => item.window === "long") && <button type="button" className="link-btn" disabled={pending} onClick={() => void act({ codexMainAccountHardLockResume: "both" })}>{t("hardLockBanner.resumeBoth")}</button>}
      {blocked.length === 2 && <button type="button" className="link-btn" disabled={pending} onClick={event => unlock("both", event.currentTarget)}>{t("hardLockBanner.both")}</button>}
      <button type="button" className="link-btn" disabled={pending} onClick={() => void act({ codexMainAccountHardLock: false })}>{t("hardLockBanner.off")}</button>
      <button ref={manage} type="button" className="link-btn codex-main-hard-lock-manage" onClick={onManage ?? (() => navigateHash("codex-set"))}>{t("codexAuth.mainHardLockManage")}</button>
    </div>
  </div>;
}
