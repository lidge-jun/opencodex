import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useManagedDialog } from "../../../components/shared/use-managed-dialog";
import { Button } from "../../../components/ui-v2/button";
import { HubApiError, deleteHubItemApi, type HubItemView } from "../../../hub-api";
import { useT } from "../../../i18n/translation-context";
import { Notice } from "../../../ui";
import { trapDialogTabKey } from "./hub-target-state";

export default function HubDeleteDialog({
  apiBase,
  item,
  onDeleted,
  onClose,
}: {
  readonly apiBase: string;
  readonly item: HubItemView;
  readonly onDeleted: (item: HubItemView) => void;
  readonly onClose: () => void;
}) {
  const t = useT();
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  const onDeletedRef = useRef(onDeleted);
  const [pending, setPending] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    onCloseRef.current = onClose;
    onDeletedRef.current = onDeleted;
  }, [onClose, onDeleted]);

  useManagedDialog(dialogRef, cancelRef);

  const dismiss = useCallback(() => {
    if (!pending) onCloseRef.current();
  }, [pending]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault();
      dismiss();
      return;
    }
    trapDialogTabKey(event, cardRef.current);
  };

  const submitDelete = async () => {
    if (pending) return;
    setPending(true);
    setErrorText(null);
    try {
      await deleteHubItemApi(apiBase, item.id);
      onDeletedRef.current(item);
      onCloseRef.current();
    } catch (error) {
      if (error instanceof HubApiError && error.code === "HUB_ITEM_DELETE_BLOCKED") {
        const targets = error.blockingTargets
          .map(entry => `${entry.clientId}/${entry.profileId} (${entry.state})`)
          .join(", ");
        setErrorText(t("clientHub.deleteBlocked", { name: item.name, targets: targets || error.message }));
      } else {
        setErrorText(error instanceof HubApiError ? error.message : t("clientHub.deleteFailed"));
      }
      setPending(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="modal-overlay"
      aria-labelledby={titleId}
      aria-busy={pending}
      onCancel={event => { event.preventDefault(); dismiss(); }}
      onKeyDown={handleKeyDown}
    >
      <button
        type="button"
        className="modal-backdrop-dismiss"
        aria-label={t("common.close")}
        tabIndex={-1}
        onClick={dismiss}
      />
      <div ref={cardRef} className="modal-card ui-v2 flex max-w-lg flex-col gap-3" role="document">
        <div className="modal-head mb-0">
          <h3 id={titleId} className="m-0 text-base font-semibold text-fg">{t("clientHub.deleteTitle")}</h3>
          <Button ref={cancelRef} variant="ghost" size="sm" onClick={dismiss} disabled={pending}>
            {t("common.close")}
          </Button>
        </div>
        <p className="m-0 text-[13px] leading-5 text-fg-muted">
          {t("clientHub.deleteBody", { name: item.name })}
        </p>
        {errorText && <Notice tone="err" role="alert">{errorText}</Notice>}
        <div className="modal-actions mt-1 flex justify-end gap-2">
          <Button variant="outline" onClick={dismiss} disabled={pending}>
            {t("common.cancel")}
          </Button>
          <Button variant="danger" onClick={() => void submitDelete()} disabled={pending}>
            {t("clientHub.deleteConfirm")}
          </Button>
        </div>
      </div>
    </dialog>
  );
}
