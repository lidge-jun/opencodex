import type { TFn } from "../i18n/shared";

/** Shown in place of a late 403 when the proxy says this dashboard sign-in cannot spend resets. */
export function ResetSessionNotice({ t }: { t: TFn }) {
  return (
    <p className="pws-status-warn" role="note" data-reset-session-required style={{ marginTop: 12 }}>
      {t("resetSession.required")}
    </p>
  );
}
