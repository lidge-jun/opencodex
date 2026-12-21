import { normalizeClientDelivery } from "../../../../src/usage/client-delivery";
import type { TFn } from "../../i18n/shared";

/**
 * The client delivery section of the Logs detail dialog (#9692): the client's own `stream` value,
 * whether the proxy answered as an SSE stream or as collected JSON, and for SSE the visible text
 * deltas it queued with their request-relative first and last offsets. A Messages row without
 * the field says it was not recorded instead of reading as zero; other rows show nothing.
 */
export function ClientDeliveryPanel({ delivery, messages, t }: { delivery: unknown; messages: boolean; t: TFn }) {
  const facts = normalizeClientDelivery(delivery);
  if (!facts && !messages) return null;
  // An offset exists only with a positive count; an observed zero reads "no text", a missing count "not measured".
  const offset = (ms: number | undefined) => ms !== undefined ? `${ms}ms`
    : t(facts?.textDeltas === 0 ? "clientDelivery.noText" : "clientDelivery.notMeasured");
  return (
    <section className="log-detail-section" aria-labelledby="log-detail-client-delivery">
      <h4 id="log-detail-client-delivery" className="log-detail-section-title">{t("clientDelivery.section")}</h4>
      {facts ? (
        <>
          <div className="log-detail-grid" data-client-delivery-mode={facts.mode ?? "none"}>
            <span className="muted">{t("clientDelivery.stream")}</span>
            <span><code>{facts.stream}</code></span>
            <span className="muted">{t("clientDelivery.mode")}</span>
            <span>{t(facts.mode === "sse" ? "clientDelivery.modeSse" : facts.mode === "json" ? "clientDelivery.modeJson"
              : facts.mode === "buffered_sse" ? "clientDelivery.modeBufferedSse" : "clientDelivery.notMeasured")}</span>
            {facts.mode === "sse" && (
              <>
                <span className="muted">{t("clientDelivery.textDeltas")}</span>
                <span className="mono">{facts.textDeltas ?? t("clientDelivery.notMeasured")}</span>
                <span className="muted">{t("clientDelivery.firstText")}</span>
                <span className="mono">{offset(facts.firstTextMs)}</span>
                <span className="muted">{t("clientDelivery.lastText")}</span>
                <span className="mono">{offset(facts.lastTextMs)}</span>
              </>
            )}
          </div>
          {facts.mode === "sse" && <p className="log-detail-notes-line muted">{t("clientDelivery.note")}</p>}
        </>
      ) : (
        <p className="log-detail-notes-line muted">{t("clientDelivery.unrecorded")}</p>
      )}
    </section>
  );
}

