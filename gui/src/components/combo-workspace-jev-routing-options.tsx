import type { ComboItem } from "../combo-workspace-data";
import { useT, type TKey } from "../i18n/shared";
import { Switch } from "../ui";

type JevRoutingOptions = Pick<ComboItem, "jevSubscriptionFallback" | "jevQuotaPacing" | "jevEffortMode">;
type JevRoutingDraft = JevRoutingOptions & Pick<ComboItem, "id">;

const options = [
  { field: "jevSubscriptionFallback", label: "cws.jev.subscriptionFallback", hint: "cws.jev.subscriptionFallbackHint" },
  { field: "jevQuotaPacing", label: "cws.jev.quotaPacing", hint: "cws.jev.quotaPacingHint" },
] as const satisfies ReadonlyArray<{ field: keyof JevRoutingOptions; label: TKey; hint: TKey }>;

export function ComboJevRoutingOptions({ draft, disabled, onChange }: {
  draft: JevRoutingDraft;
  disabled: boolean;
  onChange: (patch: JevRoutingOptions) => void;
}) {
  const t = useT();
  const dedicatedPicker = draft.id.trim() === "jev-auto";
  return (
    <fieldset className="cwi-field cwi-jev-decision">
      <legend className="field-label">{t("cws.jev.routingControls")}</legend>
      {dedicatedPicker ? <p className="muted text-label">{t("cws.jev.effortAutoHint")}</p> : <div className="cwi-field">
        <Switch showLabel label={t("cws.jev.clientEffort")} on={draft.jevEffortMode === "client"} disabled={disabled}
          onClick={() => onChange({ jevEffortMode: draft.jevEffortMode === "client" ? "decide" : "client" })} />
        <p className="muted text-label">{t(draft.jevEffortMode === "client" ? "cws.jev.effortClientHint" : "cws.jev.effortAutoHint")}</p>
      </div>}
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
          <p className="muted text-label">{t(field !== "jevQuotaPacing" ? hint
            : dedicatedPicker ? (draft[field] === true ? "cws.jev.picker.quotaPacingHint" : "cws.jev.picker.speedClientHint")
            : (draft[field] === true ? hint : "cws.jev.speedClientHint"))}</p>
        </div>
      ))}
    </fieldset>
  );
}
