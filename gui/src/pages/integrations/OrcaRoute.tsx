import { useEffect, useState } from "react";
import ClientMark from "../../components/ClientMark";
import { INTEGRATION_MARKS } from "../../components/integration-marks";
import { useT } from "../../i18n/shared";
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
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const [revision, setRevision] = useState(0);
  const routeUrl = apiBase + "/api/orca/route";

  useEffect(() => {
    if (!active) return;
    const abort = new AbortController();
    void (async () => {
      let mode: boolean | null = null;
      try {
        const response = await fetch(routeUrl, { signal: abort.signal, cache: "no-store" });
        const value = response.ok && await response.json();
        if (value?.supported === true && typeof value.enabled === "boolean") mode = value.enabled;
      } catch { /* The shared route remains usable when the launcher is unavailable. */ }
      if (!abort.signal.aborted) setEnabled(mode);
    })();
    return () => abort.abort();
  }, [active, routeUrl, revision]);

  async function act(launch: boolean) {
    if (enabled === null || pending) return;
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
        setRevision(n => n + 1);
      } else if (launch) setMessage("started");
      else setEnabled(next);
    } catch {
      setMessage("failed");
      setRevision(n => n + 1);
    } finally {
      setPending(false);
    }
  }

  const open = () => onOpen?.("integrations/orca");
  const actions = <>
    {enabled !== null && <>
      <Switch on={enabled} onClick={() => void act(false)} disabled={pending} label={t("integrations.orca.toggle")} />
      <button type="button" className="btn btn-ghost" disabled={pending} onClick={() => void act(true)}>
        {t("integrations.orca.launch")}
      </button>
    </>}
    {onOpen && (
      <button type="button" className="btn btn-ghost" onClick={open} tabIndex={-1}>
        {t("integrations.action.settings")}
      </button>
    )}
  </>;
  const notice = message && <p role="status" className="integration-meta">{t(`integrations.orca.${message}`)}</p>;
  const detail = enabled === null ? null : t(enabled ? "integrations.orca.proxy" : "integrations.orca.direct");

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
        <span className={enabled ? "badge badge-green" : "badge badge-muted"}
          data-integration-state={enabled === null ? undefined : enabled ? "current" : "absent"}>
          {enabled === null ? t("integrations.orca.shared") : t(enabled ? "startup.enabled" : "startup.disabled")}
        </span>
      </div>
      <p className="integration-meta">{detail ?? t("integrations.orca.detail")}</p>
      <div className="integration-card-actions">{actions}</div>
      {notice}
    </li>
  );
}
