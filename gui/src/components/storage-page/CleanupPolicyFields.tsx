import type { TFn } from "../../i18n/translation-context";
import { NumberStepper } from "../NumberStepper";
import { clampNumberDraft } from "../../clamp-draft";
import type { CachedCleanupPolicy } from "./storage-cleanup-types";

type FieldProps = {
  t: TFn;
  saving: boolean;
  running: boolean;
  markDirty: () => void;
  setEditing: (editing: boolean) => void;
  savePolicy: () => Promise<void>;
};

export function CleanupPolicyTrigger({
  t, saving, running, markDirty, setEditing, savePolicy, thresholdGb, setThresholdGb,
}: FieldProps & {
  thresholdGb: string;
  setThresholdGb: (value: string) => void;
}) {
  return (
    <div className="field storage-policy-trigger">
      <label className="field-label" htmlFor="storage-policy-threshold">
        {t("storage.policy.trigger")}
      </label>
      <div className="storage-policy-trigger-row">
        <span className="storage-policy-trigger-hint">{t("storage.policy.threshold")}</span>
        <span
          className="codex-auto-switch-input-wrap"
          onBlur={(event) => {
            if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
            setEditing(false);
            void savePolicy();
          }}
        >
          <input
            id="storage-policy-threshold"
            className="input mono codex-auto-switch-input"
            type="number"
            min={0}
            step={0.1}
            inputMode="decimal"
            value={thresholdGb}
            disabled={saving || running}
            aria-label={t("storage.policy.threshold")}
            onFocus={() => setEditing(true)}
            onChange={e => {
              markDirty();
              setThresholdGb(e.target.value);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || saving || running) return;
              if (event.key === "Enter") {
                event.preventDefault();
                void savePolicy();
              }
            }}
          />
          <span className="codex-auto-switch-unit" aria-hidden="true">GiB</span>
          <NumberStepper
            disabled={saving || running}
            incrementLabel={t("storage.policy.thresholdInc")}
            decrementLabel={t("storage.policy.thresholdDec")}
            onIncrement={() => {
              markDirty();
              setThresholdGb(clampNumberDraft(thresholdGb, 0.1, 0, 10_000, 0.1));
            }}
            onDecrement={() => {
              markDirty();
              setThresholdGb(clampNumberDraft(thresholdGb, -0.1, 0, 10_000, 0.1));
            }}
          />
        </span>
      </div>
    </div>
  );
}

export function CleanupPolicyTarget({
  t, saving, running, markDirty, setEditing, savePolicy,
  targetMode, setTargetMode, percent, setPercent, reduceGb, setReduceGb,
}: FieldProps & {
  targetMode: CachedCleanupPolicy["targetMode"];
  setTargetMode: (mode: CachedCleanupPolicy["targetMode"]) => void;
  percent: string;
  setPercent: (value: string) => void;
  reduceGb: string;
  setReduceGb: (value: string) => void;
}) {
  return (
    <fieldset className="field storage-policy-target">
      <legend className="field-label">{t("storage.policy.target")}</legend>
      <label className="storage-policy-target-row">
        <input
          type="radio"
          name="storage-policy-target"
          checked={targetMode === "percent"}
          disabled={saving || running}
          onChange={() => {
            markDirty();
            setTargetMode("percent");
          }}
        />
        <span className="storage-policy-target-label">{t("storage.policy.targetPercent")}</span>
        {targetMode === "percent" && (
          <span
            className="codex-auto-switch-input-wrap"
            onBlur={(event) => {
              if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
              setEditing(false);
              void savePolicy();
            }}
          >
            <input
              id="storage-policy-percent"
              className="input mono codex-auto-switch-input"
              type="number"
              min={1}
              max={100}
              step={1}
              inputMode="numeric"
              value={percent}
              disabled={saving || running}
              aria-label={t("storage.policy.targetPercent")}
              onFocus={() => setEditing(true)}
              onChange={e => {
                markDirty();
                setPercent(e.target.value);
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || saving || running) return;
                if (event.key === "Enter") {
                  event.preventDefault();
                  void savePolicy();
                }
              }}
            />
            <span className="codex-auto-switch-unit" aria-hidden="true">%</span>
            <NumberStepper
              disabled={saving || running}
              incrementLabel={t("storage.policy.percentInc")}
              decrementLabel={t("storage.policy.percentDec")}
              onIncrement={() => {
                markDirty();
                setPercent(clampNumberDraft(percent, 1, 1, 100));
              }}
              onDecrement={() => {
                markDirty();
                setPercent(clampNumberDraft(percent, -1, 1, 100));
              }}
            />
          </span>
        )}
      </label>
      <label className="storage-policy-target-row">
        <input
          type="radio"
          name="storage-policy-target"
          checked={targetMode === "reduce"}
          disabled={saving || running}
          onChange={() => {
            markDirty();
            setTargetMode("reduce");
          }}
        />
        <span className="storage-policy-target-label">{t("storage.policy.targetReduce")}</span>
        {targetMode === "reduce" && (
          <span
            className="codex-auto-switch-input-wrap"
            onBlur={(event) => {
              if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
              setEditing(false);
              void savePolicy();
            }}
          >
            <input
              id="storage-policy-reduce"
              className="input mono codex-auto-switch-input"
              type="number"
              min={0}
              step={0.1}
              inputMode="decimal"
              value={reduceGb}
              disabled={saving || running}
              aria-label={t("storage.policy.targetReduce")}
              onFocus={() => setEditing(true)}
              onChange={e => {
                markDirty();
                setReduceGb(e.target.value);
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || saving || running) return;
                if (event.key === "Enter") {
                  event.preventDefault();
                  void savePolicy();
                }
              }}
            />
            <span className="codex-auto-switch-unit" aria-hidden="true">GiB</span>
            <NumberStepper
              disabled={saving || running}
              incrementLabel={t("storage.policy.reduceInc")}
              decrementLabel={t("storage.policy.reduceDec")}
              onIncrement={() => {
                markDirty();
                setReduceGb(clampNumberDraft(reduceGb, 0.1, 0, 10_000, 0.1));
              }}
              onDecrement={() => {
                markDirty();
                setReduceGb(clampNumberDraft(reduceGb, -0.1, 0, 10_000, 0.1));
              }}
            />
          </span>
        )}
      </label>
    </fieldset>
  );
}
