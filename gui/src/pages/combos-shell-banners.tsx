import { RetryNotice } from "../components/shared/FeedbackBanner";
import { useT } from "../i18n/translation-context";
import { Notice, type NoticeTone } from "../ui";

type Props = {
  outcomeUnknown: boolean;
  status: { message: string; tone: NoticeTone } | null;
  loadFailed: boolean;
  onVerify: () => void;
};

export function CombosShellBanners({ outcomeUnknown, status, loadFailed, onVerify }: Props) {
  const t = useT();
  return (
    <>
      {outcomeUnknown && (
        <div className="combos-workspace-shell-banner">
          <RetryNotice
            message={t("cws.saveOutcomeUnknownBanner")}
            onRetry={onVerify}
            retryLabel={t("common.retry")}
            tone="warn"
          />
        </div>
      )}
      {status && (
        <div className="combos-workspace-shell-banner">
          <Notice tone={status.tone}>{status.message}</Notice>
        </div>
      )}
      {loadFailed && (
        <div className="combos-workspace-shell-banner">
          <Notice tone="err">{t("cws.loadFailed")}</Notice>
        </div>
      )}
    </>
  );
}
