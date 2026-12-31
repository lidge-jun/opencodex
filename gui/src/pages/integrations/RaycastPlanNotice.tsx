import { useT } from "../../i18n/translation-context";
import { Notice } from "../../ui";
import type { RaycastInstall } from "./integration-api";

export default function RaycastPlanNotice({ install }: { install: RaycastInstall }) {
  const t = useT();
  return (
    <>
      {install.plan === "free" && (
        <Notice tone="warn">{t("integrations.raycast.proRequired")}</Notice>
      )}
      {install.plan === "unknown" && (
        <p className="page-sub" data-raycast-plan="unknown">{t("integrations.raycast.planUnknown")}</p>
      )}
      {!install.aiDirPresent && (
        <p className="page-sub" data-raycast-ai-dir="absent">{t("integrations.raycast.revealConfig")}</p>
      )}
    </>
  );
}
