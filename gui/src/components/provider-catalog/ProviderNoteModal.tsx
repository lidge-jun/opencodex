import { useCallback, useEffect, useId, useRef } from "react";
import { useT } from "../../i18n/translation-context";
import { IconX } from "../../icons";
import { ProviderIcon } from "../provider-workspace/ProviderRail";

export default function ProviderNoteModal({
  providerId,
  label,
  adapter,
  note,
  onClose,
}: {
  providerId: string;
  label: string;
  adapter: string;
  note: string;
  onClose: () => void;
}) {
  const t = useT();
  const titleId = useId();
  const bodyId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    const trigger = document.activeElement as HTMLElement | null;
    if (dialog && !dialog.open) dialog.showModal();
    return () => {
      if (dialog?.open) dialog.close();
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);

  // Native <dialog> fires "cancel" on Escape — forward it so this popup closes first
  // and the add-provider modal underneath stays open.
  const handleCancel = useCallback((e: React.SyntheticEvent) => {
    e.preventDefault();
    onClose();
  }, [onClose]);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      aria-describedby={bodyId}
      className="modal-overlay"
      onCancel={handleCancel}
    >
      <button type="button" className="modal-backdrop-dismiss" aria-label={t("common.close")} tabIndex={-1} onClick={onClose} />
      <div className="modal-card provider-note-card" onClick={e => e.stopPropagation()}>
        <div className="modal-head">
          <h3 id={titleId} className="provider-note-title">
            <ProviderIcon name={providerId} adapter={adapter} cls="provider-icon provider-icon-sm" />
            {label}
          </h3>
          <button type="button" className="btn btn-ghost btn-icon" aria-label={t("common.close")} onClick={onClose}>
            <IconX />
          </button>
        </div>
        <div id={bodyId} className="provider-note-body">
          <code className="chip">{adapter}</code>
          <p className="modal-desc provider-note-text">{note}</p>
        </div>
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>{t("common.close")}</button>
        </div>
      </div>
    </dialog>
  );
}
