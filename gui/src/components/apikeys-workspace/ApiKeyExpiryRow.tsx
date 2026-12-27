/**
 * The expiry row of the key details: when the key stops being admitted, and an inline editor.
 * A chosen date means the key works through that whole local day.
 */
import { useId, useState } from "react";
import { useT } from "../../i18n/shared";
import type { ApiKeyEntry, ApiKeyPolicyPatch, ApiKeyPolicySaveFailure, ApiKeyPolicySaveResult } from "../../pages/api-keys-utils";
import ApiKeyPolicySaveError from "./ApiKeyPolicySaveError";

/** `YYYY-MM-DD` of a local calendar day, as a date input reads and writes it. */
function localDayValue(iso: string): string {
  const date = new Date(iso);
  date.setMilliseconds(date.getMilliseconds() - 1);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The first instant after the chosen local day. */
function endOfLocalDay(value: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + 1).toISOString();
}

export default function ApiKeyExpiryRow({
  entry,
  localeTag,
  onUpdatePolicy,
}: {
  entry: ApiKeyEntry;
  localeTag?: string;
  onUpdatePolicy?: (id: string, patch: ApiKeyPolicyPatch) => Promise<ApiKeyPolicySaveResult>;
}) {
  const t = useT();
  const inputId = useId();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<ApiKeyPolicySaveFailure | null>(null);

  const save = async (expiresAt: string | null) => {
    if (!onUpdatePolicy || pending) return;
    setPending(true);
    setFailure(null);
    try {
      const result = await onUpdatePolicy(entry.id, { expiresAt });
      if (result.ok) setEditing(false);
      else setFailure(result);
    } finally {
      setPending(false);
    }
  };

  const startEdit = () => {
    setDraft(entry.expiresAt ? localDayValue(entry.expiresAt) : "");
    setFailure(null);
    setEditing(true);
  };

  const chosen = endOfLocalDay(draft);
  const expiresAt = entry.expiresAt ? new Date(entry.expiresAt) : null;
  return (
    <div className="awi-kv-row">
      <dt>{t("apiKeyPolicy.expiry.label")}</dt>
      <dd>
        {editing ? (
          <div className="akp-expiry-edit">
            <label className="sr-only" htmlFor={inputId}>{t("apiKeyPolicy.expiry.label")}</label>
            <input
              id={inputId}
              className="input"
              type="date"
              value={draft}
              disabled={pending}
              onChange={event => setDraft(event.target.value)}
            />
            <button type="button" className="btn btn-primary btn-sm" disabled={pending || !chosen} onClick={() => { void save(chosen); }}>
              {pending ? t("apiKeyPolicy.saving") : t("apiKeyPolicy.expiry.save")}
            </button>
            {entry.expiresAt && (
              <button type="button" className="btn btn-ghost btn-sm" disabled={pending} onClick={() => { void save(null); }}>
                {t("apiKeyPolicy.expiry.never")}
              </button>
            )}
            <button type="button" className="btn btn-ghost btn-sm" disabled={pending} onClick={() => setEditing(false)}>
              {t("common.cancel")}
            </button>
            {failure && <ApiKeyPolicySaveError failure={failure} />}
          </div>
        ) : (
          <span className="akp-expiry-value">
            {expiresAt && !Number.isNaN(expiresAt.getTime())
              ? expiresAt.toLocaleString(localeTag, { dateStyle: "medium", timeStyle: "short" })
              : t("apiKeyPolicy.expiry.none")}
            {onUpdatePolicy && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={startEdit}>
                {entry.expiresAt ? t("apiKeyPolicy.expiry.change") : t("apiKeyPolicy.expiry.set")}
              </button>
            )}
          </span>
        )}
      </dd>
    </div>
  );
}

