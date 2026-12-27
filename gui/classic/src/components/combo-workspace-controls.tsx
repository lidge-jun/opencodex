import { useState } from "react";
import type { ComboEffort, ComboStrategy, ComboTarget, ProviderQuotaStates } from "../combo-workspace-data";
import { comboImageBlockedTargets, comboImagesSupported, comboVisionSidecarTargets } from "../combo-capabilities";
import {
  COMBO_EFFORTS,
  COMBO_STRATEGIES,
  COMBO_STRATEGY_LABEL_KEYS,
  newComboTarget,
  retargetComboTarget,
  withTargetSpeedRules,
} from "../combo-workspace-data";
import { IconArrowDown, IconArrowUp, IconGrip, IconPlus, IconTrash } from "../icons";
import { navigateHash } from "../hash-routing";
import { useT } from "../i18n/shared";
import { Switch } from "../ui";
import { formatProviderDisplayName } from "../provider-icons";
import type { ModelOption, ProviderOption } from "./combo-workspace-types";
import { clampedNumberInput, enabledProviders, modelsForProvider } from "./combo-workspace-utils";

export function StrategySeg({
  value,
  onChange,
  disabled,
}: {
  value: ComboStrategy;
  onChange: (next: ComboStrategy) => void;
  disabled?: boolean;
}) {
  const t = useT();
  return (
    <div className="cwi-strategy-seg" role="radiogroup" aria-label={t("cws.strategy")}>
      {COMBO_STRATEGIES.map((id) => (
        <button
          key={id}
          type="button"
          role="radio"
          aria-checked={value === id}
          className={`btn btn-sm${value === id ? " btn-primary" : " btn-ghost"}`}
          disabled={disabled}
          onClick={() => onChange(id)}
        >
          {t(COMBO_STRATEGY_LABEL_KEYS[id])}
        </button>
      ))}
    </div>
  );
}

export function EffortSelect({
  id,
  value,
  onChange,
  disabled,
  allowedEfforts,
  unionEffort,
}: {
  id: string;
  value: ComboEffort | null;
  onChange: (next: ComboEffort | null) => void;
  disabled?: boolean;
  /** When set, only these efforts (plus None) are offered. */
  allowedEfforts?: readonly ComboEffort[];
  unionEffort?: boolean;
}) {
  const t = useT();
  const options = allowedEfforts ?? COMBO_EFFORTS;
  const unsupported = value !== null && !options.includes(value);
  return (
    <>
      <select
        id={id}
        className="input"
        value={value ?? ""}
        disabled={disabled}
        aria-label={t("cws.field.defaultEffort")}
        onChange={(e) => onChange(e.target.value === "" ? null : e.target.value as ComboEffort)}
      >
        <option value="">{t("cws.field.defaultEffortNone")}</option>
        {unsupported && value ? (
          <option value={value}>{value} ({t(unionEffort ? "cws.policy.unsupported" : "cws.field.defaultEffortUnsupportedOption")})</option>
        ) : null}
        {options.map((effort) => (
          <option key={effort} value={effort}>{effort}</option>
        ))}
      </select>
      {unsupported ? (
        <p className="muted" style={{ fontSize: 12, margin: "4px 0 0", color: "var(--danger, #b42318)" }}>
          {t(unionEffort ? "cws.policy.unsupportedHint" : "cws.field.defaultEffortUnsupported")}
        </p>
      ) : null}
    </>
  );
}


export function ComboCapabilities({
  targets,
  models,
  capabilityPolicy,
  imageInput,
  reasoningEffortMode,
  visionEnabled,
  disabled,
  onChange,
}: {
  targets: ComboTarget[];
  models: ModelOption[];
  capabilityPolicy?: "intersection" | "union";
  imageInput: "auto" | "disabled";
  reasoningEffortMode: "strict" | "adaptive";
  /** Vision Sidecar enabled state; undefined = unknown, renders no warning. */
  visionEnabled?: boolean;
  disabled?: boolean;
  onChange: (patch: { imageInput?: "auto" | "disabled"; reasoningEffortMode?: "strict" | "adaptive" }) => void;
}) {
  const t = useT();
  const imagesSupported = comboImagesSupported(targets, models, capabilityPolicy);
  const blockedTargets = comboImageBlockedTargets(targets, models);
  const effectiveOn = imagesSupported && imageInput !== "disabled";
  const sidecarTargets = comboVisionSidecarTargets(targets, models, capabilityPolicy);
  // Enrollment wording only while image input is enabled: a disabled combo is not
  // enrolling anything, so it gets the plain hint instead of save-time promises.
  const imageHint = !imagesSupported
    ? blockedTargets.length > 0
      ? t("cws.capability.imageInputBlockedHint", {
        models: blockedTargets.map(({ provider, model }) => `${provider}/${model}`).join(", "),
      })
      : t("cws.capability.imageInputUnavailable")
    : sidecarTargets.length > 0 && imageInput !== "disabled"
      ? t("cws.capability.imageInputSidecarHint", {
        models: sidecarTargets.map(({ provider, model }) => `${provider}/${model}`).join(", "),
      })
      : t(capabilityPolicy === "union" ? "cws.policy.unionImages" : "cws.capability.imageInputHint");

  return (
    <section className="cwi-capabilities" aria-label={t("cws.capabilities")}>
      <span className="field-label">{t("cws.capabilities")}</span>
      <div className="cwi-capability-row">
        <div>
          <span className="cwi-capability-label">{t("cws.capability.imageInput")}</span>
          <p className="muted cwi-capability-hint">
            {imageHint}
          </p>
          {sidecarTargets.length > 0 && effectiveOn && visionEnabled === false ? (
            <p className="cwi-capability-hint cwi-capability-hint--warn">
              {t("cws.capability.imageInputSidecarDisabled", {
                models: sidecarTargets.map(({ provider, model }) => `${provider}/${model}`).join(", "),
              })}{" "}
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => navigateHash("dashboard")}>
                {t("nav.dashboard")}
              </button>
            </p>
          ) : null}
        </div>
        <Switch
          on={effectiveOn}
          onClick={() => {
            if (!imagesSupported) return;
            onChange({ imageInput: imageInput === "auto" ? "disabled" : "auto" });
          }}
          disabled={disabled || !imagesSupported}
          label={t("cws.capability.imageInput")}
        />
      </div>
      <div className="cwi-capability-row">
        <div>
          <span className="cwi-capability-label">{t("cws.capability.adaptiveEffort")}</span>
          <p className="muted cwi-capability-hint">{t(capabilityPolicy === "union" ? "cws.policy.unionAdaptive" : "cws.capability.adaptiveEffortHint")}</p>
        </div>
        <Switch
          on={reasoningEffortMode === "adaptive"}
          onClick={() => {
            onChange({ reasoningEffortMode: reasoningEffortMode === "adaptive" ? "strict" : "adaptive" });
          }}
          disabled={disabled}
          label={t("cws.capability.adaptiveEffort")}
        />
      </div>
    </section>
  );
}

export function TargetEditor({
  targets,
  strategy,
  providers,
  models,
  capabilityModels = models,
  providerQuotaStates,
  onChange,
}: {
  targets: ComboTarget[];
  strategy: ComboStrategy;
  providers: ProviderOption[];
  models: ModelOption[];
  capabilityModels?: ModelOption[];
  providerQuotaStates: ProviderQuotaStates;
  onChange: (next: ComboTarget[]) => void;
}) {
  const t = useT();
  const provs = enabledProviders(providers);
  const targetSpeedRules = targets.some(target => target.speedTiers !== undefined);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [overIndex, setOverIndex] = useState<number | null>(null);
  const failOpenIndex = strategy === "jev"
    ? targets.findIndex((target) => {
        const provider = providers.find(candidate => candidate.name === target.provider.trim());
        return !!target.provider.trim()
          && !!target.model.trim()
          && provider !== undefined
          && provider.disabled !== true
          && provider.adapter !== "jev-decision"
          && providerQuotaStates[target.provider.trim()] !== "exhausted";
      })
    : -1;

  const update = (index: number, patch: Partial<ComboTarget>) => {
    onChange(targets.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };

  const replaceModel = (index: number, patch: Pick<ComboTarget, "provider" | "model">) => {
    onChange(targets.map((row, i) => i === index ? retargetComboTarget(row, patch) : row));
  };

  const reorder = (from: number, to: number) => {
    if (from === to || from < 0 || to < 0 || from >= targets.length || to >= targets.length) return;
    const copy = [...targets];
    const [moved] = copy.splice(from, 1);
    copy.splice(to, 0, moved!);
    onChange(copy);
  };

  return (
    <div className="cwi-target-list">
      {targets.map((row, index) => {
        const currentProvider = providers.find((provider) => provider.name === row.provider);
        const providerOptions = currentProvider && !provs.some((provider) => provider.name === row.provider)
          ? [...provs, currentProvider]
          : provs;
        const modelIds = modelsForProvider(models, row.provider, providers);
        const options = row.model && !modelIds.includes(row.model)
          ? [row.model, ...modelIds]
          : modelIds;
        const modelSelectDisabled = !row.provider;
        const dragging = dragIndex === index;
        const dropTarget = overIndex === index && dragIndex !== null && dragIndex !== index;
        const quotaState = providerQuotaStates[row.provider.trim()] ?? "unknown";
        const advertisedReasoningEfforts = capabilityModels.find(
          model => model.provider === row.provider && model.id === row.model,
        )?.reasoningEfforts;
        const advertisedEffortSet = advertisedReasoningEfforts === undefined ? undefined : new Set(advertisedReasoningEfforts);
        const selectableReasoningEfforts = advertisedEffortSet === undefined
          ? undefined
          : COMBO_EFFORTS.filter(effort => advertisedEffortSet.has(effort));
        const selectableEffortSet = new Set(selectableReasoningEfforts ?? []);
        const selectedReasoningEfforts = selectableReasoningEfforts === undefined
          ? []
          : row.reasoningEfforts === undefined
            ? selectableReasoningEfforts
            : row.reasoningEfforts.filter(effort => selectableEffortSet.has(effort));
        const selectedEffortSet = new Set(selectedReasoningEfforts);
        return (
          <div key={row.clientKey ?? `${row.provider}:${row.model}`} className="cwi-target-entry">
          <div
            className={[
              "cwi-target-row",
              strategy === "failover" || strategy === "jev" ? "cwi-target-row--failover" : "",
              dragging ? "cwi-target-row--dragging" : "",
              dropTarget ? "cwi-target-row--drop" : "",
            ].filter(Boolean).join(" ")}
            onDragOver={(e) => {
              if (dragIndex === null) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              if (overIndex !== index) setOverIndex(index);
            }}
            onDrop={(e) => {
              e.preventDefault();
              if (dragIndex !== null) reorder(dragIndex, index);
              setDragIndex(null);
              setOverIndex(null);
            }}
            onDragEnd={() => {
              setDragIndex(null);
              setOverIndex(null);
            }}
          >
            <button
              type="button"
              className="cwi-target-grip"
              draggable
              aria-label={t("cws.target.drag")}
              title={t("cws.target.drag")}
              onDragStart={(e) => {
                setDragIndex(index);
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", String(index));
              }}
            >
              <IconGrip width={14} height={14} aria-hidden="true" />
            </button>
            <div className="cwi-target-reorder">
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={index === 0}
                aria-label={t("cws.target.moveUp")}
                onClick={() => reorder(index, index - 1)}
              >
                <IconArrowUp width={14} height={14} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={index === targets.length - 1}
                aria-label={t("cws.target.moveDown")}
                onClick={() => reorder(index, index + 1)}
              >
                <IconArrowDown width={14} height={14} aria-hidden="true" />
              </button>
            </div>
            <select
              className="input"
              value={row.provider}
              aria-label={t("cws.target.provider")}
              onChange={(e) => {
                const provider = e.target.value;
                const first = modelsForProvider(models, provider, providers)[0] ?? "";
                replaceModel(index, { provider, model: first });
              }}
            >
              <option value="">{t("cws.target.pickProvider")}</option>
              {providerOptions.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.disabled ? t("cws.target.disabled", { name: formatProviderDisplayName(p.name, t) }) : formatProviderDisplayName(p.name, t)}
                </option>
              ))}
            </select>
            <select
              className="input"
              value={row.model}
              disabled={modelSelectDisabled}
              aria-label={t("cws.target.model")}
              onChange={(e) => replaceModel(index, { provider: row.provider, model: e.target.value })}
            >
              <option value="">
                {modelSelectDisabled
                  ? t("cws.target.pickProviderFirst")
                  : options.length === 0
                    ? t("cws.target.noModels")
                    : t("cws.target.pickModel")}
              </option>
              {options.map((id) => (
                <option key={id} value={id}>{id}</option>
              ))}
            </select>
            {(strategy === "round-robin" || strategy === "random") && (
              <input
                className="input mono"
                type="number"
                min={1}
                max={10000}
                value={row.weight ?? 1}
                aria-label={t("cws.target.weight")}
                onChange={(e) => {
                  const weight = clampedNumberInput(e.target.value, 1, 10000);
                  if (weight === undefined) return;
                  update(index, { weight });
                }}
              />
            )}
            <span
              className={`cwi-quota-badge cwi-quota-badge--${quotaState}`}
              aria-label={t(`cws.quota.${quotaState}`)}
            >
              {t(`cws.quota.${quotaState}`)}
            </span>
            <div className="cwi-target-actions">
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={targets.length <= 1}
                onClick={() => onChange(withTargetSpeedRules(targets.filter((_, i) => i !== index), targetSpeedRules))}
                aria-label={t("common.remove")}
              >
                <IconTrash width={14} height={14} />
              </button>
            </div>
          </div>
          {strategy === "jev" && (
            <div className="cwi-jev-target-meta">
              {index === failOpenIndex && <span className="chip">{t("cws.jev.failOpen")}</span>}
              {selectableReasoningEfforts === undefined
                ? <span className="muted">{t("cws.jev.effortsUnknown")}</span>
                : selectableReasoningEfforts.length === 0
                  ? <span className="muted">{t("cws.jev.effortsNone")}</span>
                  : (
                    <fieldset className="cwi-jev-efforts">
                      <legend>{t("cws.jev.allowedEfforts")}</legend>
                      {selectableReasoningEfforts.map((effort) => {
                        const checked = selectedEffortSet.has(effort);
                        return (
                          <label key={effort} className="cwi-jev-effort">
                            <input
                              type="checkbox"
                              data-jev-effort
                              value={effort}
                              checked={checked}
                              disabled={checked && selectedReasoningEfforts.length === 1}
                              onChange={(event) => {
                                const nextSet = new Set(selectedReasoningEfforts);
                                if (event.target.checked) nextSet.add(effort);
                                else nextSet.delete(effort);
                                update(index, {
                                  reasoningEfforts: selectableReasoningEfforts.filter(candidate => nextSet.has(candidate)),
                                });
                              }}
                            />
                            <span>{effort}</span>
                          </label>
                        );
                      })}
                    </fieldset>
                  )}
              <label className="cwi-field">
                <span className="field-label">{t("cws.jev.modelProfile")}</span>
                <textarea
                  className="input"
                  rows={3}
                  maxLength={512}
                  value={row.modelProfile ?? ""}
                  placeholder={t("cws.jev.modelProfilePlaceholder")}
                  onChange={(event) => update(index, { modelProfile: event.target.value })}
                />
                <span className="muted">{t("cws.jev.modelProfileHint")}</span>
              </label>
            </div>
          )}
          </div>
        );
      })}
      <button
        type="button"
        className="btn btn-ghost btn-sm"
        style={{ alignSelf: "flex-start" }}
        onClick={() => onChange([...targets, newComboTarget()])}
      >
        <IconPlus width={14} height={14} /> {t("cws.target.add")}
      </button>
    </div>
  );
}
