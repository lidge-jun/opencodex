import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { confirmAction } from "../../action-dialogs";
import { isApiTargetCaptureCurrent, type ApiTargetCapture } from "../../api";
import type { CodexAccountEntry } from "../../hooks/useCodexAccountPool";
import { useT, type TKey } from "../../i18n/translation-context";
import { displayAccountId } from "../../lib/privacy";
import { Switch } from "../../ui";
import { QuotaConflict, quotaRequest, record } from "./quota-request";

type Preservation = {
  enabled: boolean;
  affectedAccountIds: string[];
  nextAccountId: string | null;
  pinnedAccountId: string | null;
  identityKnown: boolean;
  priorityFailbackEnabled: boolean;
  releasedPin: boolean;
};

function parsePreservation(data: Record<string, unknown>, release: boolean): Preservation {
  const { enabled, affectedAccountIds, nextAccountId, pinnedAccountId, identityKnown, priorityFailbackEnabled, releasedPin } = data;
  if (data.ok !== true || typeof enabled !== "boolean" || !Array.isArray(affectedAccountIds)
    || !affectedAccountIds.every(id => typeof id === "string")
    || !(nextAccountId === null || typeof nextAccountId === "string")
    || !(pinnedAccountId === null || typeof pinnedAccountId === "string")
    || typeof identityKnown !== "boolean" || typeof priorityFailbackEnabled !== "boolean"
    || typeof releasedPin !== "boolean" || (releasedPin && !release)
    || data.bindings !== (release ? "released-for-next-request" : "retained")) {
    throw new Error("Invalid preservation receipt");
  }
  return { enabled, affectedAccountIds, nextAccountId, pinnedAccountId, identityKnown, priorityFailbackEnabled, releasedPin };
}

function parseRemaining(data: Record<string, unknown>, id: string) {
  const { useRemainingQuota, autoSwitchThreshold, mainAccountHardLock: lock } = data;
  if (data.ok !== true || data.id !== id || typeof useRemainingQuota !== "boolean"
    || typeof autoSwitchThreshold !== "number" || !Number.isInteger(autoSwitchThreshold)
    || autoSwitchThreshold < 0 || autoSwitchThreshold > 100 || (useRemainingQuota && autoSwitchThreshold !== 0)) {
    throw new Error("Invalid quota policy receipt");
  }
  if (id === "__main__" && useRemainingQuota && (!record(lock) || typeof lock.enabled !== "boolean"
    || (lock.enabled ? lock.state !== "unknown" && lock.state !== "ready" : lock.state !== "off")
    || !Array.isArray(lock.windows) || lock.windows.some(window => !record(window)
      || !["ready", "unknown", "reset-passed", "unlocked"].includes(String(window.state))
      || (window.state === "unlocked" && !["override", "use-remaining", "credits"].includes(String(window.unlockedBy)))))) {
    throw new Error("Unconfirmed main lock bypass");
  }
  return { enabled: useRemainingQuota };
}

type Props = { capture: ApiTargetCapture; reload(): Promise<boolean> } & (
  { account: CodexAccountEntry; accounts?: never } | { accounts: CodexAccountEntry[]; account?: never }
);

export function QuotaPolicy({ capture, reload, account, accounts }: Props) {
  const t = useT();
  const hintId = useId();
  const id = account?.isMain ? "__main__" : account?.id;
  const label = t(account ? "accountsV2.remaining" : "accountsV2.preserve");
  const hint = account ? [t("accountsV2.remainingHint"), ...(account.isMain ? [t("accountsV2.remainingMain")] : [])].join(" ")
    : t("accountsV2.preserveHint");
  const path = id ? "accounts/use-remaining" : "preserve-signed-in";
  const [policy, setPolicy] = useState<{ enabled: boolean } | Preservation>();
  const [error, setError] = useState<TKey>();
  const [saved, setSaved] = useState<{ refreshed: boolean; release: boolean; releasedPin: boolean }>();
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState(true);
  const [revision, setRevision] = useState(0);
  const source = account ?? accounts;
  const [snapshot, setSnapshot] = useState(source);
  // Retain a replacement snapshot until the write settles. The release receipt
  // describes that one operation, independently of the next live routing preview.
  if (snapshot !== source && !busy) {
    setSnapshot(source);
    if (!error && (!account || account.useRemainingQuota !== undefined && account.useRemainingQuota !== policy?.enabled)) {
      setRevision(value => value + 1);
      setReading(true);
    }
  }
  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(undefined), 8_000);
    return () => clearTimeout(timer);
  }, [saved]);
  const scope = useRef<AbortController | null>(null);
  const writing = useRef(false);
  useLayoutEffect(() => {
    const controller = new AbortController();
    scope.current = controller;
    return () => controller.abort();
  }, [capture, id, revision]);
  useEffect(() => {
    const signal = scope.current!.signal;
    const current = () => !signal.aborted && isApiTargetCaptureCurrent(capture);
    void quotaRequest(capture, id ? path + "?id=" + encodeURIComponent(id) : path, signal).then(data => {
      if (!current()) return;
      setPolicy(id ? parseRemaining(data, id) : parsePreservation(data, false));
      setReading(false);
    }).catch(reason => {
      if (!current()) return;
      setPolicy(undefined);
      setReading(false);
      setError(reason instanceof QuotaConflict ? "accountsV2.conflict" : "accountsV2.loadError");
    });
  }, [capture, path, id, revision]);

  const update = async (enabled: boolean, release = false) => {
    const signal = scope.current!.signal;
    const current = () => !signal.aborted && isApiTargetCaptureCurrent(capture);
    if (!policy || reading || busy || writing.current || !current()) return;
    writing.current = true;
    try {
      if (release || (account && enabled)) {
        const message = account ? (account.isMain ? t("accountsV2.remainingSlotAsk")
          : t("accountsV2.remainingAsk", { name: account.alias ?? account.email })) + "\n\n" + hint
          : t("accountsV2.releaseAsk");
        if (!await confirmAction({ message, signal, confirmLabel: release ? t("accountsV2.release") : label,
          tone: release ? "danger" : "default" }) || !current()) return;
      }
      setSaved(undefined);
      setBusy(true);
      const data = await quotaRequest(capture, path, signal, id ? { id, useRemainingQuota: enabled } : { enabled, applyToBound: release });
      if (!current()) return;
      const receipt = id ? parseRemaining(data, id) : parsePreservation(data, release);
      if (receipt.enabled !== enabled) throw new Error("Unconfirmed quota policy");
      setPolicy(receipt);
      const refreshed = await reload().catch(() => false);
      if (current()) setSaved({ refreshed, release, releasedPin: "releasedPin" in receipt && receipt.releasedPin === true });
    } catch (reason) {
      if (!current()) return;
      setPolicy(undefined);
      setError(reason instanceof QuotaConflict ? "accountsV2.conflict" : release ? "accountsV2.releaseUnknown" : "accountsV2.saveError");
    } finally {
      writing.current = false;
      if (current()) setBusy(false);
    }
  };

  const preview = policy && "affectedAccountIds" in policy ? policy : null;
  const name = (key: string | null) => {
    if (key === null) return t("routing.none");
    if (key === "__main__") return t("codexAuth.mainAccount");
    const row = accounts?.find(entry => entry.id === key);
    return row?.alias || row?.email || displayAccountId(key);
  };
  return (
    <div className={account ? "acc-setting" : "card"}>
      <div className="flex w-full min-w-0 flex-col gap-1 text-[13px] leading-5 [overflow-wrap:anywhere]">
        <div className="flex items-center justify-between gap-3">
          <strong className="font-medium">{label}</strong>
          {policy && <Switch on={policy.enabled} busy={busy || reading} label={account ? `${label} — ${account.alias ?? account.email}` : label}
            describedBy={hintId} onClick={() => void update(!policy.enabled)} />}
        </div>
        <div className="text-fg-muted" id={hintId}>{hint}</div>
        {preview && <>
          {!preview.identityKnown && <div className="text-warning">{t("accountsV2.identityUnknown")}</div>}
          <div className="text-fg-muted">{t("accountsV2.preview", {
            accounts: preview.affectedAccountIds.map(name).join(", "), next: name(preview.nextAccountId), pin: name(preview.pinnedAccountId),
          })}</div>
          {preview.priorityFailbackEnabled && <div className="text-fg-muted">{t("accountsV2.failback")}</div>}
          {preview.enabled && <button type="button" className="btn btn-ghost btn-sm self-start" aria-disabled={busy || reading} aria-busy={busy || reading}
            onClick={() => void update(true, true)}>{t("accountsV2.release")}</button>}
        </>}
        {saved && <span role="status" className={saved.refreshed ? "text-success" : "text-warning"}>
          {t("pws.orRouting.savedShort")}{!account && <> · {t(saved.release ? "accountsV2.released" : "accountsV2.retained")}</>}
          {saved.releasedPin && <> {t("accountsV2.unpinDone")}</>}
          {!saved.refreshed && <> {t("pws.accountsLoadFailed")}</>}
        </span>}
        {error ? <div role="alert" className="flex flex-wrap items-center gap-2 text-danger">
          {t(error)}
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => {
            setReading(true);
            setError(undefined);
            setRevision(value => value + 1);
          }}>{t("common.retry")}</button>
        </div> : (reading || busy) && <span role="status">{t(busy ? "common.saving" : "common.loading")}</span>}
      </div>
    </div>
  );
}
