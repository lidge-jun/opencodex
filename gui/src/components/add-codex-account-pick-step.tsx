import { useId, useState } from "react";
import { IconChevron, IconGlobe, IconLink } from "../icons";
import { useT } from "../i18n/translation-context";

export function AddCodexAccountPickStep({
  id,
  error,
  onIdChange,
  onStartOAuth,
  onStartDeviceOAuth,
  onClose,
}: {
  id: string;
  error: string;
  onIdChange: (value: string) => void;
  onStartOAuth: () => void;
  onStartDeviceOAuth: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const [customIdOpen, setCustomIdOpen] = useState(() => id.length > 0);
  const customIdPanelId = useId();
  const trimmedId = id.trim();

  return (
    <>
      <h3 style={{ marginBottom: 4 }}>{t("codexAuth.addTitle")}</h3>
      <p className="modal-desc">{t("codexAuth.addPickDesc")}</p>

      <button type="button" className="list-row" onClick={onStartOAuth} style={{ marginBottom: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <IconGlobe width={20} />
          <div>
            <div className="title">{t("codexAuth.oauthLogin")}</div>
            <div className="sub">{t("codexAuth.oauthDesc")}</div>
          </div>
        </div>
      </button>

      <button type="button" className="list-row" onClick={onStartDeviceOAuth} style={{ marginBottom: 10 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <IconLink width={20} />
          <div>
            <div className="title">{t("codexAuth.deviceLogin")}</div>
            <div className="sub">{t("codexAuth.deviceDesc")}</div>
          </div>
        </div>
      </button>

      <div style={{ marginBottom: 12 }}>
        <button
          type="button"
          aria-expanded={customIdOpen}
          aria-controls={customIdPanelId}
          onClick={() => setCustomIdOpen(open => !open)}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            border: 0,
            background: "transparent",
            padding: "4px 0",
            cursor: "pointer",
            fontSize: 12.5,
            fontWeight: 500,
            color: "var(--ocx-fg-muted, var(--muted))",
          }}
        >
          <IconChevron
            width={14}
            height={14}
            aria-hidden
            style={{
              flexShrink: 0,
              transition: "transform 150ms ease",
              transform: customIdOpen ? "rotate(90deg)" : undefined,
            }}
          />
          <span>{t("codexAuth.customNicknameToggle")}</span>
          {!customIdOpen && trimmedId.length > 0 && (
            <code
              data-testid="codex-custom-nickname-badge"
              style={{
                padding: "1px 6px",
                borderRadius: 6,
                fontSize: 11.5,
                background: "var(--ocx-surface, var(--raised))",
                color: "var(--ocx-fg, var(--text))",
              }}
            >
              {trimmedId}
            </code>
          )}
        </button>

        {customIdOpen && (
          <div id={customIdPanelId} style={{ marginTop: 8 }}>
            <label className="field-label" htmlFor="codex-account-id-input">{t("codexAuth.addIdLabel")}</label>
            <input
              id="codex-account-id-input"
              className="input"
              placeholder={t("codexAuth.addIdPlaceholder")}
              value={id}
              onChange={e => onIdChange(e.target.value)}
            />
            <p
              style={{
                marginTop: 4,
                marginBottom: 0,
                fontSize: 12,
                lineHeight: "16px",
                color: "var(--ocx-fg-subtle, var(--faint))",
              }}
            >
              {t("codexAuth.customNicknameHint")}
            </p>
          </div>
        )}
      </div>

      {error && <div className="notice notice-err" style={{ marginTop: 8 }}>{error}</div>}

      <button type="button" className="btn btn-ghost" onClick={onClose} style={{ width: "100%" }}>
        {t("codexAuth.cancel")}
      </button>
    </>
  );
}
