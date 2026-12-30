import { useEffect, useId, useRef } from "react";
import { useT } from "../i18n/translation-context";
import { IconAlert, IconX } from "../icons";

const exampleModel = "org/model";
const example = JSON.stringify({ modelAdapters: { [exampleModel]: "openai-responses" } }, null, 2);

function VllmExamples() {
  const t = useT();
  return (
    <details className="ppp-vllm-examples">
      <summary>{t("pws.vllm.examples")}</summary>
      <p>{t("pws.vllm.override", { path: "providers.vllm", model: exampleModel })}</p>
      <pre><code>{example}</code></pre>
      <p>{t("pws.vllm.custom", {
        id: "vllm-res", adapter: "openai-responses", network: t("modal.allowPrivateNetwork"),
      })}</p>
    </details>
  );
}

function VllmExplanation({ id }: { id?: string }) {
  const t = useT();
  return (
    <p id={id}>{t("pws.vllm.reason", {
      id: "vllm", saved: "openai-responses", effective: "openai-chat",
    })}</p>
  );
}

export function VllmAdapterNotice() {
  const t = useT();
  return (
    <div role="note" className="ppp-vllm-notice">
      <strong><IconAlert />{t("pws.vllm.title")}</strong>
      <VllmExplanation />
      <VllmExamples />
    </div>
  );
}

export function VllmAdapterDialog({ onBack, onConfirm }: { onBack: () => void; onConfirm: () => void }) {
  const t = useT();
  const titleId = useId();
  const descriptionId = useId();
  const ref = useRef<HTMLDialogElement>(null);
  const back = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    const trigger = document.activeElement as HTMLElement | null;
    if (dialog && !dialog.open) dialog.showModal();
    back.current?.focus({ preventScroll: true });
    return () => {
      if (dialog?.open) dialog.close();
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);

  return (
    <dialog ref={ref} className="modal-overlay" aria-labelledby={titleId} aria-describedby={descriptionId}
      onCancel={event => { event.preventDefault(); onBack(); }}>
      <button type="button" className="modal-backdrop-dismiss" aria-label={t("common.close")} tabIndex={-1} onClick={onBack} />
      <div className="modal-card ppp-vllm-dialog">
        <div className="modal-head">
          <h3 id={titleId}><IconAlert />{t("pws.vllm.title")}</h3>
          <button type="button" className="btn btn-ghost btn-icon" aria-label={t("common.close")} onClick={onBack}><IconX /></button>
        </div>
        <VllmExplanation id={descriptionId} />
        <VllmExamples />
        <div className="modal-actions">
          <button ref={back} type="button" className="btn btn-ghost" onClick={onBack}>{t("modal.back")}</button>
          <button type="button" className="btn btn-primary" onClick={onConfirm}>{t("pws.vllm.confirm")}</button>
        </div>
      </div>
    </dialog>
  );
}
