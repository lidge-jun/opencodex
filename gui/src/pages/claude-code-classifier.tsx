import { buildModelSelectOptions } from "../components/shared/model-picker-options";
import { SettingRow } from "../components/shared/SettingRow";
import { useT } from "../i18n/translation-context";
import { Select } from "../ui";
import type { ClaudeClassifierEffort, ClaudeCodeState } from "./claude-code-types";

const CLASSIFIER_EFFORT_VALUES: readonly ClaudeClassifierEffort[] = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

function parseEffort(raw: string): ClaudeClassifierEffort | null {
  return CLASSIFIER_EFFORT_VALUES.includes(raw as ClaudeClassifierEffort)
    ? (raw as ClaudeClassifierEffort)
    : null;
}

export function ClaudeCodeClassifierSection({
  state,
  availableModels,
  onChange,
}: {
  state: ClaudeCodeState;
  availableModels: readonly string[];
  onChange: (next: ClaudeCodeState) => void;
}) {
  const t = useT();
  const stage1Value = state.classifierStage1 ?? "";
  const stage2Value = state.classifierModel ?? "";

  const stage1Options = buildModelSelectOptions(availableModels, {
    unsetLabel: t("claude.classifier.stage1Default"),
    extraPrefix: [{ value: "native", label: t("claude.classifier.stage1Native") }],
    current: stage1Value === "native" ? "" : stage1Value,
  });

  const stage2Options = buildModelSelectOptions(availableModels, {
    unsetLabel: t("claude.classifier.defaultUnset"),
    current: stage2Value,
  });

  const effortOptions: { value: string; label: string }[] = [
    { value: "", label: t("claude.classifier.effortDefault") },
    ...CLASSIFIER_EFFORT_VALUES.map(effort => ({
      value: effort,
      label: t(`claude.classifier.effort.${effort}`),
    })),
  ];

  return (
    <div className="card" style={{ overflow: "hidden" }}>
      <SettingRow
        variant="legacy"
        label={t("claude.classifier.stage1")}
        hint={t("claude.classifier.stage1Desc")}
        control={
          <Select
            value={stage1Value}
            options={stage1Options}
            onChange={v => onChange({ ...state, classifierStage1: v })}
            label={t("claude.classifier.stage1")}
            style={{ minWidth: 240 }}
            align="right"
            portal
          />
        }
      />

      <SettingRow
        variant="legacy"
        label={t("claude.classifier.stage1Effort")}
        hint={t("claude.classifier.stage1EffortDesc")}
        control={
          <Select
            value={state.classifierStage1Effort ?? ""}
            options={effortOptions}
            onChange={v => onChange({ ...state, classifierStage1Effort: parseEffort(v) })}
            label={t("claude.classifier.stage1Effort")}
            style={{ minWidth: 180 }}
            align="right"
            portal
          />
        }
      />

      <SettingRow
        variant="legacy"
        label={t("claude.classifier.stage2")}
        hint={t("claude.classifier.stage2Desc")}
        control={
          <Select
            value={stage2Value}
            options={stage2Options}
            onChange={v => onChange({ ...state, classifierModel: v })}
            label={t("claude.classifier.stage2")}
            style={{ minWidth: 240 }}
            align="right"
            portal
          />
        }
      />

      <SettingRow
        variant="legacy"
        label={t("claude.classifier.effort")}
        hint={t("claude.classifier.effortDesc")}
        control={
          <Select
            value={state.classifierEffort ?? ""}
            options={effortOptions}
            onChange={v => onChange({ ...state, classifierEffort: parseEffort(v) })}
            label={t("claude.classifier.effort")}
            style={{ minWidth: 180 }}
            align="right"
            portal
          />
        }
      />
    </div>
  );
}
