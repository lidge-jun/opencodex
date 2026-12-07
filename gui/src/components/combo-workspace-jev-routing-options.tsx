import type { ComboItem } from "../combo-workspace-data";
import { useT, type TKey } from "../i18n/shared";
import { Switch } from "../ui";

type JevRoutingOptions = Pick<ComboItem, "jevSubscriptionFallback" | "jevQuotaPacing">;

const options = [
  { field: "jevSubscriptionFallback", label: "cws.jev.subscriptionFallback", hint: "cws.jev.subscriptionFallbackHint" },
  { field: "jevQuotaPacing", label: "cws.jev.quotaPacing", hint: "cws.jev.quotaPacingHint" },
] as const satisfies ReadonlyArray<{ field: keyof JevRoutingOptions; label: TKey; hint: TKey }>;

export function ComboJevRoutingOptions({ draft, disabled, onChange }: {
  draft: JevRoutingOptions;
  disabled: boolean;
  onChange: (patch: JevRoutingOptions) => void;
}) {
  const t = useT();
  return (
    <fieldset className="cwi-field cwi-jev-decision">
      <legend className="field-label">{t("cws.jev.quotaRules")}</legend>
      {options.map(({ field, label, hint }) => (
        <div key={field} className="cwi-field">
          <Switch
            showLabel
            label={t(label)}
            title={t(hint)}
            on={draft[field] === true}
            disabled={disabled}
            onClick={() => onChange({ [field]: draft[field] !== true })}
          />
          <p className="muted text-label">{t(hint)}</p>
        </div>
      ))}
    </fieldset>
  );
}
