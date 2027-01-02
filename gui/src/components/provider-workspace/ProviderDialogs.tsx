import { useEffect, useRef, type RefObject } from "react";
import { useT } from "../../i18n/translation-context";
import { isTopmostOverlayLayer } from "../overlay-layers";

function useEscapeToCancel(layer: RefObject<HTMLElement | null>, onCancel: () => void, enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (!isTopmostOverlayLayer(layer.current)) return;
      event.preventDefault();
      onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [layer, onCancel, enabled]);
}

export function RemoveConfirmDialog({
  providerName, defaultProviderName, onConfirm, onCancel,
}: {
  providerName: string;
  /** The automatic replacement when deleting the current default provider. */
  defaultProviderName: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  const layer = useRef<HTMLDivElement>(null);
  useEscapeToCancel(layer, onCancel);
  return (
    <div ref={layer} className="dialog-backdrop">
      <button type="button" className="modal-backdrop-dismiss" aria-label={t("common.close")} tabIndex={-1} onClick={onCancel} />
      <div className="dialog" role="alertdialog" aria-label={t("pws.removeConfirmTitle")}>
        <h3>{t("pws.removeConfirmTitle")}</h3>
        <p>{defaultProviderName
          ? t("pws.removeDefaultConfirmBody", { name: providerName, defaultProvider: defaultProviderName })
          : t("pws.removeConfirmBody", { name: providerName })}</p>
        <div className="dialog-actions">
          <button type="button" className="btn btn-ghost" onClick={onCancel}>{t("common.cancel")}</button>
          <button type="button" className="btn btn-danger" onClick={onConfirm}>{t("pws.removeConfirm")}</button>
        </div>
      </div>
    </div>
  );
}

export function UnsavedLeaveDialog({
  onSave, onDiscard, onCancel, saving = false,
}: {
  onSave: () => void;
  onDiscard: () => void;
  onCancel: () => void;
  saving?: boolean;
}) {
  const t = useT();
  const layer = useRef<HTMLDivElement>(null);
  // A save in flight cannot be abandoned from the keyboard, as the Save button is disabled too.
  useEscapeToCancel(layer, onCancel, !saving);
  return (
    <div ref={layer} className="dialog-backdrop">
      <button type="button" className="modal-backdrop-dismiss" aria-label={t("common.close")} tabIndex={-1} disabled={saving} onClick={onCancel} />
      <div className="dialog" role="alertdialog" aria-label={t("pws.unsavedLeaveTitle")}>
        <h3>{t("pws.unsavedLeaveTitle")}</h3>
        <p>{t("pws.unsavedLeaveBody")}</p>
        <div className="dialog-actions">
          <button type="button" className="btn btn-ghost" onClick={onCancel}>{t("common.cancel")}</button>
          <button type="button" className="btn btn-danger" onClick={onDiscard}>{t("pws.discardSettings")}</button>
          <button type="button" className="btn btn-primary" onClick={onSave} disabled={saving}>
            {saving ? t("pws.saving") : t("pws.saveSettings")}
          </button>
        </div>
      </div>
    </div>
  );
}
