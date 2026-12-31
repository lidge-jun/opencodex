import { useT } from "../i18n/translation-context";
import { IconInfo } from "../icons";
import { Select, Switch, Tooltip, type SelectOption } from "../ui";
import { SettingsRow } from "./models-settings-panel";
import { shadowBackgroundModelBadge, shadowSourceModelLabel } from "./shadow-call-source";
import { ShadowCallSourceToggles } from "./shadow-call-source-toggles";
import { ShadowCallFollowConversation } from "./shadow-call-follow-conversation";
import type { ModelInfo } from "./dashboard-settings";
import type { ShadowCallData } from "./model-options";

/** The Models workspace's shadow-call row, including the source toggles. */
export function ShadowCallSettingsRow({
  shadowCall,
  saving,
  modelOptions,
  followModels,
  followModelOptions,
  onSave,
}: {
  shadowCall: ShadowCallData | null;
  saving: boolean;
  modelOptions: SelectOption[];
  /** Active models and their picker options for the per-provider follow targets (#9096). */
  followModels: ModelInfo[];
  followModelOptions: SelectOption[];
  onSave: (patch: Partial<ShadowCallData>) => void;
}) {
  const t = useT();
  const hint = t("models.shadowCallInterceptHint", {
    models: shadowSourceModelLabel(shadowCall?.sourceModels),
  });
  return (
    <>
      <SettingsRow
        label={t("models.shadowCallIntercept")}
        hint={<Tooltip content={hint} side="top" maxWidth={320}><span style={{ cursor: "help" }} aria-label={hint}><IconInfo width={13} height={13} aria-hidden="true" /></span></Tooltip>}
        busy={!shadowCall}
      >
        <code className="text-caption models-shadow-warning" style={{ opacity: 0.6 }}>
          {t("models.shadowCallOriginal", {
            models: shadowBackgroundModelBadge(shadowCall?.sourceModels, t("shadowCall.memoryLabel")),
          })}
        </code>
        <Switch
          on={shadowCall?.enabled ?? false}
          onClick={() => onSave({ enabled: !shadowCall?.enabled })}
          disabled={!shadowCall || saving}
          label={t("models.shadowCallIntercept")}
        />
        <div className="models-shadow-model-slot">
          <Select
            value={shadowCall?.model ?? ""}
            options={modelOptions}
            onChange={model => onSave({ model })}
            disabled={!shadowCall || saving || !shadowCall.enabled}
            label={t("models.shadowCallIntercept")}
          />
        </div>
      </SettingsRow>
      <ShadowCallSourceToggles
        className="models-shadow-sources"
        options={shadowCall?.sourceModelOptions}
        sourceModels={shadowCall?.sourceModels}
        disabled={!shadowCall?.enabled}
        saving={saving}
        onChange={sourceModels => onSave({ sourceModels })}
      />
      <div className="models-shadow-sources">
        <ShadowCallFollowConversation
          followConversation={shadowCall?.followConversation}
          models={followModels}
          modelOptions={followModelOptions}
          disabled={!shadowCall?.enabled}
          saving={saving}
          onChange={followConversation => onSave({ followConversation })}
        />
      </div>
    </>
  );
}
