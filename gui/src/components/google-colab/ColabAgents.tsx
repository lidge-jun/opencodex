/** Who may use Colab: the switch for agents, the coding clients that have the tools, and optional limits. */
import { useId, useState } from "react";
import type { ApiTargetCapture } from "../../api";
import { invalidateClientResource, setClientResourceData, useKeyedClientResource } from "../../client-resource";
import { useT, type TKey } from "../../i18n/shared";
import { Switch } from "../../ui";
import { colabRequest, problemText, readColab, type ColabClient, type ColabLimits, type ColabStatus } from "./colab-api";
import type { ColabNotify } from "./use-colab-sign-in-status";

interface PartProps {
  capture: ApiTargetCapture;
  notify: ColabNotify;
}

export function ColabAgentSwitch({ capture, notify, on, onSaved }: PartProps & { on: boolean; onSaved: (agentAccess: boolean) => void }) {
  const t = useT();
  const [saving, setSaving] = useState(false);
  const toggle = async () => {
    setSaving(true);
    const answer = await colabRequest<{ agentAccess: boolean }>(capture, "/api/colab/settings", "PUT", { agentAccess: !on });
    setSaving(false);
    if (answer.ok) onSaved(answer.data.agentAccess);
    else notify(problemText(t, answer), false);
  };
  return (
    <section className="pws-section colab-block" aria-labelledby="colab-agents-title">
      <h3 id="colab-agents-title" className="pws-section-title">{t("colab.agents.title")}</h3>
      <div className="pwi-auth-optin-row">
        <div className="pwi-auth-optin-copy">
          <span className="pwi-auth-optin-label">{t("colab.agents.access")}</span>
          <span className="colab-note">{t("colab.agents.hint")}</span>
        </div>
        <Switch on={on} disabled={saving} label={t("colab.agents.access")} onClick={() => { void toggle(); }} />
      </div>
    </section>
  );
}

const CLIENT_STATE_KEYS = {
  connected: "gatewayClients.connected", outdated: "colab.clients.outdated", not_connected: "gatewayClients.notConnected",
  foreign_entry: "colab.clients.foreign", unreadable: "colab.clients.unreadable",
} as const satisfies Record<ColabClient["state"], TKey>;

/** `always` shows the list to a user without an account too; otherwise only while a client is connected. */
export function ColabClients({ capture, notify, targetKey, always }: PartProps & { targetKey: string; always: boolean }) {
  const t = useT();
  const [changing, setChanging] = useState<string | null>(null);
  const key = `google-colab-clients:${targetKey}`;
  const { data, loading, lastAttemptOk } = useKeyedClientResource(key, [capture],
    signal => readColab<{ clients: ColabClient[] }>(capture, "/api/colab/clients", signal), { staleAfterMs: 0 });
  const clients = data?.clients ?? [];
  const found = clients.filter(client => client.detected);
  const missing = clients.filter(client => !client.detected).map(client => client.label);
  if (!always && !clients.some(client => client.state === "connected" || client.state === "outdated")) return null;

  const change = async (client: ColabClient, connect: boolean) => {
    setChanging(client.id);
    const answer = await colabRequest<{ client: ColabClient }>(capture, `/api/colab/clients/${client.id}`, connect ? "PUT" : "DELETE");
    setChanging(null);
    // A refusal often means that the file is not what the list says.
    if (!answer.ok) { invalidateClientResource(key); notify(problemText(t, answer), false); return; }
    setClientResourceData(key, { clients: clients.map(row => row.id === client.id ? answer.data.client : row) });
    // Removing the last owner also changes rows which used to share its file.
    invalidateClientResource(key);
    const message = connect ? "colab.clients.connected" : answer.data.client.shared ? "colab.clients.shared" : "colab.clients.disconnected";
    notify(t(message, { client: client.label }));
  };

  return (
    <section className="pws-section colab-block" aria-labelledby="colab-clients-title">
      <h3 id="colab-clients-title" className="pws-section-title">{t("colab.clients.title")}</h3>
      <p className="colab-note">{t("colab.clients.hint")}</p>
      {!data && loading && <p className="muted" role="status">{t("common.loading")}</p>}
      {!data && !loading && !lastAttemptOk && <p className="pwi-auth-state pwi-auth-state--error" role="alert">{t("colab.clients.failed")}</p>}
      {found.length > 0 && (
        <ul className="pwi-auth-list">
          {found.map(client => {
            const connected = client.state === "connected";
            const connectable = client.state === "not_connected" || client.state === "outdated";
            return (
              <li key={client.id} className="colab-row colab-row--card">
                <span className={`pwi-auth-dot ${connected ? "pwi-auth-dot--ok" : client.state === "not_connected" ? "pwi-auth-dot--off" : "pwi-auth-dot--warn"}`} aria-hidden="true" />
                <span className="pwi-auth-row-copy colab-row-copy">
                  <span className="pwi-auth-row-label">{client.label}</span>
                  <span className="pwi-auth-row-secondary">{client.shared && client.state === "not_connected"
                    ? t("colab.clients.shared", { client: client.label })
                    : t(CLIENT_STATE_KEYS[client.state])}</span>
                </span>
                <span className="colab-row-actions">
                  {connectable && (
                    <button type="button" className="btn btn-primary btn-sm" disabled={changing !== null} aria-label={`${t("gatewayClients.connect")} — ${client.label}`}
                      onClick={() => { void change(client, true); }}>{t(client.state === "outdated" ? "colab.clients.renew" : "gatewayClients.connect")}</button>
                  )}
                  {(connected || client.state === "outdated") && (
                    <button type="button" className="btn btn-ghost btn-sm" disabled={changing !== null} aria-label={`${t("gatewayClients.disconnect")} — ${client.label}`}
                      onClick={() => { void change(client, false); }}>{t("gatewayClients.disconnect")}</button>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {missing.length > 0 && <p className="colab-note">{t("colab.clients.missing", { list: missing.join(", ") })}</p>}
    </section>
  );
}

const LIMITS = [["maxRuntimes", "colab.limits.runtimes"], ["maxRuntimeMinutes", "colab.limits.minutes"]] as const satisfies readonly (readonly [keyof ColabLimits, TKey])[];

type LimitDraft = Record<keyof ColabLimits, string>;

function draftOf(limits: ColabLimits): LimitDraft {
  return { maxRuntimes: String(limits.maxRuntimes ?? ""), maxRuntimeMinutes: String(limits.maxRuntimeMinutes ?? "") };
}

function validLimit(text: string): boolean {
  return text.trim() === "" || /^[1-9]\d{0,8}$/.test(text.trim());
}

export function ColabAdvanced({ capture, notify, limits, onSaved }: PartProps & { limits: ColabStatus["limits"]; onSaved: (limits: ColabLimits) => void }) {
  const t = useT();
  const id = useId();
  // Null follows the saved limits; typing starts a draft.
  const [draft, setDraft] = useState<LimitDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const values = draft ?? draftOf(limits);
  const allValid = LIMITS.every(([name]) => validLimit(values[name]));

  const save = async () => {
    setSaving(true);
    const change = Object.fromEntries(LIMITS.map(([name]) => [name, values[name].trim() === "" ? null : Number(values[name])]));
    const answer = await colabRequest<{ limits: ColabLimits }>(capture, "/api/colab/settings", "PUT", { limits: change });
    setSaving(false);
    notify(answer.ok ? t("colab.limits.saved") : problemText(t, answer), answer.ok);
    if (answer.ok) { onSaved(answer.data.limits); setDraft(null); }
  };

  return (
    <details className="colab-details">
      <summary>{t("colab.limits.title")}</summary>
      <form className="colab-limits" onSubmit={event => { event.preventDefault(); if (draft && allValid && !saving) void save(); }}>
        <p className="colab-note">{t("colab.limits.hint")}</p>
        {LIMITS.map(([name, text]) => (
          <label key={name} className="colab-limit" htmlFor={`${id}-${name}`}>
            <span>{t(text)}</span>
            <input id={`${id}-${name}`} className="input" inputMode="numeric" autoComplete="off" value={values[name]} placeholder={t("colab.limits.none")}
              aria-invalid={!validLimit(values[name])} aria-describedby={allValid ? undefined : `${id}-error`} disabled={saving}
              onChange={event => setDraft({ ...values, [name]: event.target.value })} />
          </label>
        ))}
        {!allValid && <p id={`${id}-error`} className="pwi-auth-optin-error" role="alert">{t("colab.limits.invalid")}</p>}
        <button type="submit" className="btn btn-ghost btn-sm" disabled={!draft || !allValid || saving}>{saving ? t("common.saving") : t("common.save")}</button>
      </form>
    </details>
  );
}
