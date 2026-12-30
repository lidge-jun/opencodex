/** The alert under a policy edit that did not save: a refusal with the server's reason, or a failure to retry. */
import { useT } from "../../i18n/translation-context";
import type { ApiKeyPolicySaveFailure } from "../../pages/api-key-policy";

export default function ApiKeyPolicySaveError({ failure }: { failure: ApiKeyPolicySaveFailure }) {
  const t = useT();
  if (failure.kind === "failed") return <p className="awi-delete-error" role="alert">{t("apiKeyPolicy.saveFailed")}</p>;
  return (
    <p className="awi-delete-error" role="alert">
      {t("apiKeyPolicy.saveRejected")}
      {failure.reason && <> <code className="mono">{failure.reason}</code></>}
    </p>
  );
}
