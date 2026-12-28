/**
 * The two Antigravity CLI (ACP) options in a provider's Settings tab. Like the auto-review panel,
 * they sit outside the settings draft: each switch is one PATCH that is saved at once.
 */
import { useId, useState } from "react";
import { useT, type TKey } from "../../i18n/shared";
import { formatProviderDisplayName } from "../../provider-icons";
import { Switch } from "../../ui";
import { useRenderTargetCapture } from "../../use-render-target-capture";
import type { ProviderUpdateCallback, WorkspaceItem } from "./types";
import "./agy-accounts.css";

type Field = "restrictToLocalInteractive" | "quotaPolling";
const FIELDS: { field: Field; title: TKey; desc: TKey }[] = [
  { field: "restrictToLocalInteractive", title: "agyAccounts.restrict", desc: "agyAccounts.restrictDesc" },
  { field: "quotaPolling", title: "agyAccounts.polling", desc: "agyAccounts.pollingDesc" },
];

export default function AgyProviderSettings({ item, apiBase, targetKey, onUpdateProvider }: {
  item: WorkspaceItem;
  apiBase: string;
  targetKey?: string;
  onUpdateProvider?: ProviderUpdateCallback;
}) {
  const t = useT();
  const id = useId();
  const capture = useRenderTargetCapture(apiBase, targetKey);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const saved: Record<Field, boolean> = {
    restrictToLocalInteractive: item.restrictToLocalInteractive === true,
    quotaPolling: item.quotaPolling !== false,
  };

  async function toggle(field: Field): Promise<void> {
    if (saving) return;
    if (!onUpdateProvider) { setError(t("pws.updatesUnavailable")); return; }
    setSaving(true);
    setError("");
    try {
      const result = await onUpdateProvider(item.name, { [field]: !saved[field] }, capture);
      if (!result.ok) setError(result.error || t("prov.updateFail"));
    } finally { setSaving(false); }
  }

  return (
    <section className="pwi-pacing-card" aria-label={formatProviderDisplayName(item.name, t)}>
      {FIELDS.map(({ field, title, desc }) => (
        <div key={field} className="agy-setting">
          <div className="agy-setting-copy">
            <span className="agy-setting-title">{t(title)}</span>
            <span id={`${id}-${field}`} className="pwi-settings-hint">{t(desc)}</span>
          </div>
          <Switch on={saved[field]} disabled={saving} label={t(title)} describedBy={`${id}-${field}`} onClick={() => void toggle(field)} />
        </div>
      ))}
      {error && <p role="alert" className="pwi-settings-msg pwi-settings-msg--err">{error}</p>}
    </section>
  );
}
