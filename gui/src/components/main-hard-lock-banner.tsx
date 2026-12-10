import { useEffect, useRef, useState } from "react";
import { isApiTargetCaptureCurrent, targetFetch } from "../api";
import { navigateHash } from "../hash-routing";
import { useRenderTargetCapture } from "../use-render-target-capture";
import { parseHardLockOverrides } from "../main-hard-lock-parse";
import { useI18n } from "../i18n/shared";
import { hardLockThresholds, type MainAccountHardLockStatus } from "../hooks/useCodexAccountPool";

type Kind = "short" | "long" | "both";
type Props = { policy: MainAccountHardLockStatus; apiBase: string; targetKey?: string; onChanged: () => Promise<boolean>; onManage?: () => void };

export function MainHardLockBanner({ policy, apiBase, targetKey, onChanged, onManage }: Props) {
  const { t, locale } = useI18n();
  const capture = useRenderTargetCapture(apiBase, targetKey);
  const [overrides, setOverrides] = useState<NonNullable<MainAccountHardLockStatus["overrides"]>>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState<Kind | null>(null);
  const busy = useRef(false);
  const readGeneration = useRef(0);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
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
  const windows = policy.windows ?? [];
  const blocked = windows.filter(window => window.state === "blocked");
  const time = (value: number) => new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(new Date(value));
  const act = async (body: Record<string, string | boolean>) => {
    if (busy.current) return;
    busy.current = true; readGeneration.current++; setPending(true); setError("");
    try {
      const response = await targetFetch(capture, `${capture.apiBase}/api/settings`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const payload = await response.json().catch(() => ({})) as { error?: unknown; mainAccountHardLockOverrides?: MainAccountHardLockStatus["overrides"] };
      if (!response.ok) throw new Error(typeof payload.error === "string" ? payload.error : t("hardLockBanner.error"));
      if (!isApiTargetCaptureCurrent(capture)) return;
      setOverrides(parseHardLockOverrides(payload.mainAccountHardLockOverrides));
      setConfirm(null);
      if (!await onChanged()) throw new Error(t("hardLockBanner.error"));
    } catch (e) {
      if (mounted.current && isApiTargetCaptureCurrent(capture)) setError(e instanceof Error ? e.message : t("hardLockBanner.error"));
    } finally { busy.current = false; if (mounted.current && isApiTargetCaptureCurrent(capture)) setPending(false); }
  };
  const unlock = (kind: Kind) => {
    const selected = blocked.filter(window => kind === "both" || window.kind === kind);
    if (selected.some(window => window.resetAt === undefined)) setConfirm(kind);
    else void act({ codexMainAccountHardLockUnlock: kind });
  };
  return <div className={`codex-main-hard-lock-status${windows.length ? " codex-main-hard-lock-banner" : ""}${blocked.length ? " is-blocked" : ""}`} aria-busy={pending || undefined}>
    {windows.length === 0 && <p role="status">{t(policy.state === "blocked" ? "codexAuth.mainHardLockBlocked" : policy.state === "ready" ? "codexAuth.mainHardLockMonitoring" : "codexAuth.mainHardLockUnknown", hardLockThresholds(policy.thresholds))}</p>}
    {windows.map(window => {
      const name = t(window.period === "short" ? "hardLockBanner.short" : window.period === "weekly" ? "hardLockBanner.weekly" : "hardLockBanner.monthly");
      const override = overrides.find(item => item.window === window.kind);
      const deadline = window.resetAt ?? override?.expiresAt;
      return <div key={window.kind} className="codex-main-hard-lock-window">
        {window.state === "blocked" && <><p>{t("hardLockBanner.reading", { window: name, percent: window.percent ?? "?", threshold: window.threshold, reset: window.resetAt !== undefined ? t("hardLockBanner.reset", { time: time(window.resetAt) }) : t("hardLockBanner.unknownReset") })}</p>
          <button type="button" className="link-btn" disabled={pending} onClick={() => unlock(window.kind)}>{t("hardLockBanner.unlock")}</button></>}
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
    {confirm && <div role="group" aria-label={t("hardLockBanner.unknownConfirm")}><p>{t("hardLockBanner.unknownConfirm")}</p><button type="button" className="link-btn" disabled={pending} onClick={() => void act({ codexMainAccountHardLockUnlock: confirm })}>{t("hardLockBanner.confirm")}</button><button type="button" className="link-btn" disabled={pending} onClick={() => setConfirm(null)}>{t("codexAuth.cancel")}</button></div>}
    {pending && <p role="status">{t("common.saving")}</p>}
    {error && <p role="alert">{error}</p>}
    <div className="codex-main-hard-lock-actions">
      {overrides.some(item => item.window === "short") && overrides.some(item => item.window === "long") && <button type="button" className="link-btn" disabled={pending} onClick={() => void act({ codexMainAccountHardLockResume: "both" })}>{t("hardLockBanner.resumeBoth")}</button>}
      {blocked.length === 2 && <button type="button" className="link-btn" disabled={pending} onClick={() => unlock("both")}>{t("hardLockBanner.both")}</button>}
      <button type="button" className="link-btn" disabled={pending} onClick={() => void act({ codexMainAccountHardLock: false })}>{t("hardLockBanner.off")}</button>
      <button type="button" className="link-btn codex-main-hard-lock-manage" onClick={onManage ?? (() => navigateHash("codex-set"))}>{t("codexAuth.mainHardLockManage")}</button>
    </div>
  </div>;
}
