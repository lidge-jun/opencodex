import { useI18n } from "../i18n/translation-context";
import type { CodexRestartController } from "../use-codex-restart";
import type { AppServerStateOutcome } from "../codex-app-server-state";
import type { Ref } from "react";

export function CodexStaleBanner({ state, controller, actionRef }: {
  state: AppServerStateOutcome["state"];
  controller: CodexRestartController;
  actionRef?: Ref<HTMLButtonElement>;
}) {
  const { t } = useI18n();
  if (state !== "stale") return null;
  return (
    <div className="codex-stale-banner" role="status">
      <span className="codex-stale-banner-text">{t("models.staleBanner")}</span>
      <button
        data-models-reload-action
        ref={actionRef}
        type="button"
        className="btn btn-sm"
        disabled={controller.restarting}
        onClick={() => { void controller.restart(); }}
      >
        {controller.restarting ? t("dash.codexRestarting") : t("dash.codexRestart")}
      </button>
    </div>
  );
}

