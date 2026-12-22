import { useId } from "react";
import { useT } from "../i18n/shared";
import { Select, type SelectOption } from "../ui";
import type { ModelInfo } from "./dashboard-shared";

/**
 * One helper-model choice per provider for `shadowCallIntercept.followConversation` (#9096).
 * "Fixed target" removes the provider from the map, so its chats keep the replacement model.
 */
export function ShadowCallFollowConversation({
  followConversation,
  models,
  modelOptions,
  disabled = false,
  saving = false,
  onChange,
}: {
  followConversation?: Record<string, string> | null;
  models: ModelInfo[];
  modelOptions: SelectOption[];
  disabled?: boolean;
  saving?: boolean;
  onChange: (followConversation: Record<string, string> | null) => void;
}) {
  const t = useT();
  const hintId = useId();
  const current = followConversation ?? {};
  const offered = new Set(modelOptions.map(option => option.value));
  const providers = [...new Set([
    // Combo rows use the synthetic provider "combo"; they stay selectable as values, not as keys.
    ...models.filter(model => offered.has(model.namespaced) && model.provider !== "combo").map(model => model.provider),
    ...Object.keys(current),
  ])].sort((a, b) => a.localeCompare(b));
  if (providers.length === 0) return null;

  const choose = (provider: string, model: string) => {
    const next = { ...current };
    if (model === "") delete next[provider];
    else next[provider] = model;
    onChange(Object.keys(next).length > 0 ? next : null);
  };

  return (
    <div className="shadow-follow" role="group" aria-label={t("shadowCall.follow")} aria-describedby={hintId}>
      <span className="text-caption shadow-follow-title">{t("shadowCall.follow")}</span>
      <div className="shadow-follow-list">
        {providers.map(provider => {
          const value = current[provider] ?? "";
          const options = [{ value: "", label: t("shadowCall.followFixed") }, ...modelOptions];
          if (value && !offered.has(value)) options.push({ value, label: value });
          return (
            <span className="shadow-follow-row" key={provider}>
              <code className="shadow-follow-provider">{provider}</code>
              <Select
                value={value}
                options={options}
                onChange={model => choose(provider, model)}
                disabled={disabled || saving}
                label={`${t("shadowCall.follow")}: ${provider}`}
                size="sm"
              />
            </span>
          );
        })}
      </div>
      <span id={hintId} className="muted text-caption shadow-source-hint">{t("shadowCall.followHint")}</span>
    </div>
  );
}
