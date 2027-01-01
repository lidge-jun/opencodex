import { useCallback, useState } from "react";
import { invalidateClientResource } from "../../client-resource";
import ClientMark from "../../components/ClientMark";
import { INTEGRATION_MARKS } from "../../components/integration-marks";
import { StatusPill } from "../../components/shared/StatusPill";
import { useDataSurface } from "../../data-surface";
import { useT } from "../../i18n/translation-context";
import { Switch } from "../../ui";

interface Props {
  apiBase: string;
  active: boolean;
  onOpen?: (hash: string) => void;
}

type Message = "running" | "started" | "failed" | "changed";

// A launch preference is outside the client config journal, installation
// counts and bulk actions. Older servers retain the read-only shared route.
export default function OrcaRoute({ apiBase, active, onOpen }: Props) {
  const t = useT();
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const routeUrl = apiBase + "/api/orca/route";
  const key = `integration-orca:${apiBase}`;
  const read = useCallback(async (signal: AbortSignal): Promise<boolean | null> => {
    const response = await fetch(routeUrl, { signal, cache: "no-store" });
    if (response.status === 404) return null; // Predates the launcher.
    if (!response.ok) throw new Error("Orca route unavailable");
    const value = await response.json();
    if (value?.supported === false) return null;
    if (value?.supported !== true || typeof value.enabled !== "boolean") throw new Error("Invalid Orca route");
    return value.enabled;
  }, [routeUrl]);
  const route = useDataSurface(key, [apiBase], read, {
    enabled: active, isEmpty: value => value === null, staleAfterMs: 0,
  });
  const { showError, showSkeleton, refreshing, data } = route.state;
  const enabled = showError ? null : data ?? null;
  const busy = pending || refreshing;

  async function act(launch: boolean) {
    if (enabled === null || busy) return;
    setMessage(null);
    setPending(true);
    try {
      const next = launch ? enabled : !enabled;
      const response = await fetch(launch ? apiBase + "/api/orca/launch" : routeUrl, {
        method: launch ? "POST" : "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: next }),
      });
      const result = await response.json();
      if (!response.ok || result?.enabled !== next || (launch ? result?.started !== true : result?.supported !== true)) {
        if (result?.error === "running") setMessage("running");
        else if (result?.error === "changed") setMessage("changed");
        else setMessage("failed");
      } else if (launch) {
        setMessage("started");
        return;
      }
    } catch {
      setMessage("failed");
    } finally {
      setPending(false);
    }
    // The other surface may already have saved a newer value. Read back the
    // current setting after a save or failure, even if the first reply was late.
    invalidateClientResource(key);
  }

  const open = () => onOpen?.("integrations/orca");
  const retry = showError && (
    <button type="button" className="btn btn-ghost" disabled={refreshing} onClick={() => route.refresh()}>
      {t("common.retry")}
    </button>
  );
  const actions = <>
    {retry}
    {enabled !== null && <>
      <Switch on={enabled} onClick={() => void act(false)} disabled={busy} label={t("integrations.orca.toggle")} />
      <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void act(true)}>
        {t("integrations.orca.launch")}
      </button>
    </>}
    {onOpen && (
      <button type="button" className="btn btn-ghost" onClick={open} tabIndex={-1} aria-hidden="true">
        {t("integrations.action.settings")}
      </button>
    )}
  </>;
  const error = showError ? (
    <p role="alert" className={onOpen ? "integration-meta" : undefined}>{t("integrations.orca.failed")}</p>
  ) : null;
  const notice = enabled !== null && message && <p role="status" className="integration-meta">{t(`integrations.orca.${message}`)}</p>;
  const detail = enabled === null ? null : t(enabled ? "integrations.orca.proxy" : "integrations.orca.direct");

  if (!onOpen && showError) return <div className="mb-3">{error}{retry}</div>;
  if (!onOpen && showSkeleton) return <p role="status">{t("integrations.state.unknown")}</p>;
  if (!onOpen) return enabled === null ? <p>{t("integrations.orca.body")}</p> : <>
    <p>{t("integrations.orca.scope")}</p>
    {enabled && <p>{t("integrations.orca.local")}</p>}
    {enabled && <p>{t("integrations.orca.detail")}</p>}
    <p><strong>{detail}</strong></p>
    <div className="mb-3 flex flex-wrap items-center gap-2">{actions}</div>
    {notice}
  </>;

  return (
    <li className="integration-card" data-client="orca" data-tone={enabled === null ? "idle" : enabled ? "on" : "off"}>
      <div className="integration-card-head">
        <ClientMark src={INTEGRATION_MARKS.orca} label={t("integrations.tab.orca")} size={20} />
        <h4>
          <button type="button" className="integration-card-link" onClick={open}>
            {t("integrations.tab.orca")}
          </button>
        </h4>
        <StatusPill
          surface="legacy"
          tone={showError ? "err" : enabled ? "ok" : "muted"}
          dataState={enabled === null ? undefined : enabled ? "current" : "absent"}
        >
          {showError ? t("integrations.state.unsafe") : showSkeleton ? t("integrations.state.unknown")
            : enabled === null ? t("integrations.orca.shared") : t(enabled ? "startup.enabled" : "startup.disabled")}
        </StatusPill>
      </div>
      {error ?? <p className="integration-meta">{detail ?? t("integrations.orca.detail")}</p>}
      <div className="integration-card-actions">{actions}</div>
      {notice}
    </li>
  );
}
