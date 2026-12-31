import { useCallback, useEffect, useRef, useState } from "react";
import { createBoundedFetch } from "../bounded-fetch";
import { readJsonOrThrow } from "../fetch-json";
import { useT } from "../i18n/translation-context";
import { Select, Switch } from "../ui";
import { startVisibilityPoll } from "../visibility-poll";

type Speed = { enabled: boolean; defaultSpeed: "auto" | "inherit"; quotaReservePercent: number };
type Receipt = { ok?: boolean; autoSpeed?: Speed; catalogRefreshPending?: boolean };

async function settings(apiBase: string, change?: Partial<Speed>) {
  const timeout = createBoundedFetch(20_000);
  try {
    const response = await fetch(`${apiBase}/api/settings`, {
      signal: timeout.signal,
      ...(change && {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ autoSpeed: change }),
      }),
    });
    const data = await readJsonOrThrow<Receipt>(response);
    const current = data?.autoSpeed;
    if ((change && data?.ok !== true) || !current || typeof current.enabled !== "boolean"
        || !["inherit", "auto"].includes(current.defaultSpeed) || !Number.isInteger(current.quotaReservePercent)) {
      throw new Error("Unconfirmed Auto speed settings");
    }
    return { current, pending: data?.catalogRefreshPending === true };
  } finally {
    timeout.clear();
  }
}

export default function AutoSpeedSetting({ apiBase, onSaved }: { apiBase: string; onSaved: () => void }) {
  const t = useT();
  const [value, setValue] = useState<Speed>();
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<"ok" | "warn" | "err">();
  const generation = useRef(0);
  const busy = useRef(false);
  const load = useCallback(async () => {
    if (busy.current) return;
    const version = ++generation.current;
    try {
      const { current } = await settings(apiBase);
      if (generation.current !== version) return;
      setValue(current);
      setFailed(false);
    } catch {
      if (generation.current === version) setFailed(true);
    }
  }, [apiBase]);

  useEffect(() => {
    const cancel = () => { ++generation.current; };
    const timer = window.setTimeout(() => void load(), 0);
    const stop = startVisibilityPoll(() => void load(), 30_000);
    return () => { cancel(); window.clearTimeout(timer); stop(); };
  }, [load]);

  async function save(patch: Partial<Speed>) {
    if (busy.current || !value || failed) return;
    busy.current = true;
    const version = ++generation.current;
    setSaving(true);
    setMessage(undefined);
    try {
      const { current, pending } = await settings(apiBase, { enabled: value.enabled, ...patch });
      if (version !== generation.current) return;
      setValue(current);
      setMessage(pending ? "warn" : "ok");
      onSaved();
    } catch {
      if (version !== generation.current) return;
      setMessage("err");
      busy.current = false;
      await load();
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }

  const disabled = saving || failed;
  return (
    <section className="card card-row fast-rows-card" aria-label={t("models.autoSpeed.title")} aria-busy={saving}>
      <div className="fast-rows-copy">
        <strong>{t("models.autoSpeed.title")}</strong>
        <div className="card-sub">{t("models.autoSpeed.desc")}</div>
      </div>
      <div className="fast-rows-controls">
        {failed ? <>
          <span role="alert">{t("models.pickerOrder.loadFailed")}</span>
          <button className="btn btn-ghost btn-sm" type="button" onClick={() => void load()}>{t("common.retry")}</button>
        </> : value ? <Switch on={value.enabled} disabled={disabled} label={t("models.autoSpeed.title")}
          onClick={() => void save({ enabled: !value.enabled })} /> : <span>{t("common.loading")}</span>}
      </div>
      {value?.enabled && <div className="row auto-speed-options">
        <Switch on={value.defaultSpeed === "auto"} showLabel label={t("models.autoSpeed.default")} disabled={disabled}
          onClick={() => void save({ defaultSpeed: value.defaultSpeed === "auto" ? "inherit" : "auto" })} />
        <div className="row">
          <span className="text-label muted">{t("models.autoSpeed.reserve")}</span>
          <Select label={t("models.autoSpeed.reserve")} value={String(value.quotaReservePercent)} disabled={disabled}
            options={[...new Set([0, 5, 10, 15, 20, 25, 30, 50, value.quotaReservePercent])].sort((a, b) => a - b)
              .map(n => ({ value: String(n), label: `${n}%` }))}
            onChange={s => void save({ quotaReservePercent: Number(s) })} />
        </div>
      </div>}
      {message && <div className={`fast-rows-feedback is-${message}`} role={message === "err" ? "alert" : "status"}>
        {t(message === "err" ? "models.saveFailed" : message === "warn" ? "models.fastRows.refreshHint" : "models.autoSpeed.saved")}
      </div>}
    </section>
  );
}
