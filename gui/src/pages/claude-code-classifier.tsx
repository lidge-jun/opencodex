import type { ReactNode } from "react";
import { useT } from "../i18n/shared";
import { modelLabel } from "../model-display";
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

function appendSavedOption(
  options: { value: string; label: ReactNode }[],
  current: string,
): { value: string; label: ReactNode }[] {
  if (!current || options.some(option => option.value === current)) return options;
  return [...options, { value: current, label: modelLabel(current) }];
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
  const modelChoices = availableModels.map(model => ({ value: model, label: modelLabel(model) }));
  const stage1Value = state.classifierStage1 ?? "";
  const stage2Value = state.classifierModel ?? "";

  const stage1Options = appendSavedOption([
    { value: "", label: t("claude.classifier.stage1Default") },
    { value: "native", label: t("claude.classifier.stage1Native") },
    ...modelChoices,
  ], stage1Value);

  const stage2Options = appendSavedOption([
    { value: "", label: t("claude.classifier.defaultUnset") },
    ...modelChoices,
  ], stage2Value);

  const effortOptions: { value: string; label: string }[] = [
    { value: "", label: t("claude.classifier.effortDefault") },
    ...CLASSIFIER_EFFORT_VALUES.map(effort => ({
      value: effort,
      label: t(`claude.classifier.effort.${effort}`),
    })),
  ];

  const parseEffort = (raw: string): ClaudeClassifierEffort | null => (
    CLASSIFIER_EFFORT_VALUES.includes(raw as ClaudeClassifierEffort)
      ? (raw as ClaudeClassifierEffort)
      : null
  );

  return (
    <div className="card" style={{ overflow: "hidden" }}>
      <div className="setting-row">
        <div className="setting-label">
          <span className="title">{t("claude.classifier.stage1")}</span>
          <span className="desc">{t("claude.classifier.stage1Desc")}</span>
        </div>
        <div className="setting-controls">
          <Select
            value={stage1Value}
            options={stage1Options}
            onChange={v => onChange({ ...state, classifierStage1: v })}
            label={t("claude.classifier.stage1")}
            style={{ minWidth: 240 }}
            align="right"
            portal
          />
        </div>
      </div>

      <div className="setting-row">
        <div className="setting-label">
          <span className="title">{t("claude.classifier.stage1Effort")}</span>
          <span className="desc">{t("claude.classifier.stage1EffortDesc")}</span>
        </div>
        <div className="setting-controls">
          <Select
            value={state.classifierStage1Effort ?? ""}
            options={effortOptions}
            onChange={v => onChange({ ...state, classifierStage1Effort: parseEffort(v) })}
            label={t("claude.classifier.stage1Effort")}
            style={{ minWidth: 180 }}
            align="right"
            portal
          />
        </div>
      </div>

      <div className="setting-row">
        <div className="setting-label">
          <span className="title">{t("claude.classifier.stage2")}</span>
          <span className="desc">{t("claude.classifier.stage2Desc")}</span>
        </div>
        <div className="setting-controls">
          <Select
            value={stage2Value}
            options={stage2Options}
            onChange={v => onChange({ ...state, classifierModel: v })}
            label={t("claude.classifier.stage2")}
            style={{ minWidth: 240 }}
            align="right"
            portal
          />
        </div>
      </div>

      <div className="setting-row">
        <div className="setting-label">
          <span className="title">{t("claude.classifier.effort")}</span>
          <span className="desc">{t("claude.classifier.effortDesc")}</span>
        </div>
        <div className="setting-controls">
          <Select
            value={state.classifierEffort ?? ""}
            options={effortOptions}
            onChange={v => onChange({ ...state, classifierEffort: parseEffort(v) })}
            label={t("claude.classifier.effort")}
            style={{ minWidth: 180 }}
            align="right"
            portal
          />
        </div>
      </div>
    </div>
  );
}
