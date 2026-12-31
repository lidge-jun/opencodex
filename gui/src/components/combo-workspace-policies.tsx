import { useId } from "react";
import { JEV_QUOTA_DEFAULT_TIERS, normalizeJevQuotaTiers } from "../../../src/combos/jev-quota-config";
import {
  type ComboPolicies, invalidReprobe, REPROBE_DEFAULT_MS, REPROBE_MAX_MS, REPROBE_MIN_MS,
} from "../combo-policies";
import type { ComboItem } from "../combo-workspace-data";
import { useT } from "../i18n/translation-context";
import { Select, Switch } from "../ui";
import "./combo-policies.css";

const thresholds = ["moderate", "limited", "nearlyExhausted"] as const;

export function ComboPolicyFields({ draft, disabled, inDialog, onChange }: {
  draft: ComboItem;
  disabled: boolean;
  inDialog?: boolean;
  onChange: (patch: ComboPolicies) => void;
}) {
  const t = useT();
  const prefix = inDialog ? "cwi-new" : "cwi-edit";
  const windowHint = useId();
  const select = { disabled, portal: !inDialog, fullWidth: true };
  const probe = draft.cooldownReprobe;
  const tiers = draft.decisionQuotaTiers;
  const badProbe = invalidReprobe(probe);
  const badTiers = draft.strategy === "jev" && tiers != null && !normalizeJevQuotaTiers(tiers);

  return (
    <details className="cwi-policies">
      <summary>{t("cws.policy.advanced")}</summary>
      <div className="cwi-form-grid">
        <div className="cwi-policy-grid">
          <div className="cwi-field">
            <label htmlFor={`${prefix}-capability`}>{t("cws.policy.capabilities")}</label>
            <Select {...select} id={`${prefix}-capability`} label={t("cws.policy.capabilities")}
              value={draft.capabilityPolicy ?? "intersection"}
              options={[
                { value: "intersection", label: t("cws.policy.intersection") },
                { value: "union", label: t("cws.policy.union") },
              ]}
              onChange={value => onChange({ capabilityPolicy: value === "union" ? "union" : "intersection" })} />
          </div>
          <div className="cwi-field">
            <label htmlFor={`${prefix}-window`}>{t("cws.policy.window")}</label>
            <Select {...select} id={`${prefix}-window`} label={t("cws.policy.window")}
              value={draft.contextWindowPolicy ?? "min"} describedBy={windowHint}
              disabled={disabled || (draft.capabilityPolicy !== "union" && draft.contextWindowPolicy !== "max")}
              options={[
                { value: "min", label: t("cws.policy.min") },
                { value: "max", label: t("cws.policy.max") },
              ]}
              onChange={value => onChange({ contextWindowPolicy: value === "max" ? "max" : "min" })} />
          </div>
        </div>
        <p id={windowHint} className="muted text-label">{t("cws.policy.windowHint")}</p>
        <div className="cwi-policy-toggle">
          <span>{t("cws.policy.reprobe")}</span>
          <Switch disabled={disabled} label={t("cws.policy.reprobe")} on={!!probe?.enabled}
            onClick={() => onChange({ cooldownReprobe: { ...probe, enabled: !probe?.enabled } })} />
        </div>
        {probe?.enabled && <div className="cwi-field">
          <label htmlFor={`${prefix}-reprobe`}>{t("cws.policy.interval")}</label>
          <input id={`${prefix}-reprobe`} type="number" className="input mono" inputMode="numeric"
            disabled={disabled} min={REPROBE_MIN_MS} max={REPROBE_MAX_MS} step={1}
            placeholder={String(REPROBE_DEFAULT_MS)} value={Number.isNaN(probe.intervalMs) ? "" : probe.intervalMs ?? ""}
            aria-invalid={badProbe || undefined} aria-describedby={badProbe ? `${prefix}-reprobe-error` : undefined}
            onChange={({ currentTarget: input }) => onChange({ cooldownReprobe: {
              enabled: true, ...(input.value || input.validity.badInput ? { intervalMs: input.valueAsNumber } : {}),
            } })} />
          {badProbe && <p className="notice-err text-label" id={`${prefix}-reprobe-error`} role="alert">{t("cws.err.invalidReprobe")}</p>}
        </div>}
        {draft.strategy === "jev" && <>
          <div className="cwi-field">
            <label htmlFor={`${prefix}-jev-effort`}>{t("cws.policy.effort")}</label>
            <Select {...select} id={`${prefix}-jev-effort`} label={t("cws.policy.effort")}
              value={draft.jevEffortMode ?? "decide"} options={[
                { value: "decide", label: t("cws.policy.decide") },
                { value: "client", label: t("cws.policy.client") },
              ]}
              onChange={value => onChange({ jevEffortMode: value === "client" ? "client" : "decide" })} />
          </div>
          <div className="cwi-policy-toggle">
            <span>{t("cws.policy.fallback")}</span>
            <Switch disabled={disabled} label={t("cws.policy.fallback")} on={!!draft.jevSubscriptionFallback}
              onClick={() => onChange({ jevSubscriptionFallback: !draft.jevSubscriptionFallback })} />
          </div>
          <div className="cwi-policy-toggle">
            <span>{t("cws.policy.signals")}</span>
            <Switch disabled={disabled} label={t("cws.policy.signals")} on={!!draft.decisionQuotaSignals}
              onClick={() => onChange({ decisionQuotaSignals: !draft.decisionQuotaSignals })} />
          </div>
          <fieldset className="cwi-policy-tiers">
            <legend>{t("cws.policy.tiers")}</legend>
            <div className="cwi-policy-grid">
              {thresholds.map(key => (
                <div key={key} className="cwi-field">
                  <label htmlFor={`${prefix}-${key}`}>{t(`cws.policy.${key}`)}</label>
                  <input id={`${prefix}-${key}`} className="input mono" type="number" step="any"
                    min={0} max={100} inputMode="decimal" disabled={disabled}
                    placeholder={key === "moderate" ? t("cws.policy.optional") : String(JEV_QUOTA_DEFAULT_TIERS[key])}
                    value={Number.isNaN(tiers?.[key]) ? "" : tiers?.[key] ?? ""}
                    aria-invalid={badTiers || undefined}
                    aria-describedby={badTiers ? `${prefix}-tiers-error` : `${prefix}-tiers-hint`}
                    onChange={({ currentTarget: input }) => {
                      const next = { ...tiers };
                      if (input.value || input.validity.badInput) next[key] = input.valueAsNumber;
                      else delete next[key];
                      onChange({ decisionQuotaTiers: Object.keys(next).length ? next : null });
                    }} />
                </div>
              ))}
            </div>
            <p className="muted text-label" id={`${prefix}-tiers-hint`}>{t("cws.policy.tierHint")}</p>
            {badTiers && <p className="notice-err text-label" id={`${prefix}-tiers-error`} role="alert">{t("cws.err.invalidQuotaTiers")}</p>}
            <button type="button" className="btn btn-ghost btn-sm" disabled={disabled || !tiers}
              onClick={() => onChange({ decisionQuotaTiers: null })}>{t("cws.policy.resetTiers")}</button>
          </fieldset>
        </>}
        <div>
          <button type="button" className="btn btn-ghost btn-sm" disabled={disabled}
            onClick={() => onChange({
              capabilityPolicy: "intersection", contextWindowPolicy: "min", cooldownReprobe: { enabled: false },
              jevEffortMode: "decide", decisionQuotaSignals: null, decisionQuotaTiers: null, jevSubscriptionFallback: null,
            })}>{t("cws.policy.reset")}</button>
        </div>
      </div>
    </details>
  );
}
