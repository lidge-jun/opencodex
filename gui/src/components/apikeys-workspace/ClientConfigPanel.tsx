import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../../i18n/translation-context";
import { CopyableExample } from "../../pages/api-keys-copy";
import { CLIENTS, CLIENT_LABEL_KEYS, type ClientConfigEnvelope, type ExportClientId } from "./client-config-clients";
import ClientConfigRow from "./ClientConfigRow";
import ClientConfigDialog from "./ClientConfigDialog";

/** The open dialog. The trigger to restore focus to lives in a ref, not here. */
interface OpenDetails {
  client: ExportClientId;
  envelope: ClientConfigEnvelope;
  json: string;
}

export default function ClientConfigPanel({
  apiBase,
  baseUrl,
  hasKeys,
}: {
  apiBase: string;
  /** Known independently of the catalog, so it survives every row failing (003 §4). */
  baseUrl: string;
  hasKeys: boolean;
}) {
  const t = useT();
  const [open, setOpen] = useState<OpenDetails | null>(null);
  /** One live region in the active surface, including when the page is inert behind Details. */
  const [announcement, setAnnouncement] = useState("");
  const restoreFocusRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (open !== null) return;
    const trigger = restoreFocusRef.current;
    if (!trigger) return;
    restoreFocusRef.current = null;
    // `isConnected` guards the case where the row was replaced while the dialog
    // was open; focusing a detached node silently sends focus to <body>.
    if (trigger.isConnected) trigger.focus();
  }, [open]);

  const copyJson = useCallback(async (client: ExportClientId, json: string, qualified: boolean) => {
    try {
      await navigator.clipboard.writeText(json);
      setAnnouncement(qualified
        ? t("api.clientConfig.copiedAnnounceClient", { client: t(CLIENT_LABEL_KEYS[client]) })
        : t("api.clientConfig.copiedAnnounce"));
    } catch {
      setAnnouncement(t("api.clientConfig.copyFailed"));
    }
  }, [t]);

  const downloadJson = useCallback((client: ExportClientId, envelope: ClientConfigEnvelope, json: string) => {
    // Mechanics per ClaudeDesktop.exportProfile: the anchor is an implementation
    // detail of a real <button>, and the filename comes from the envelope so it
    // matches the destination file's own name.
    const url = URL.createObjectURL(new Blob([json], { type: envelope.mediaType }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = envelope.filename;
    anchor.click();
    URL.revokeObjectURL(url);
    // "Downloaded", never "applied": a file in ~/Downloads changed nothing yet.
    setAnnouncement(client === "github-copilot-app" || client === "dsh-tui" ? t("api.clientConfig.copilotDownloaded", {
      filename: envelope.filename,
      warning: t(client === "dsh-tui" ? "api.clientConfig.dshTuiWarning" : "api.clientConfig.copilotReferenceWarning"),
    }) : t(client === "cline" ? "api.clientConfig.clineDownloaded" : "api.clientConfig.downloadedAnnounce", {
      filename: envelope.filename,
      destination: envelope.destination,
    }));
  }, [t]);

  const closeDialog = useCallback(() => {
    setOpen(null);
    setAnnouncement("");
  }, []);

  const openDetails = useCallback((
    client: ExportClientId,
    envelope: ClientConfigEnvelope,
    json: string,
    trigger: HTMLButtonElement | null,
  ) => {
    // Record restoreFocusRef on open, not in the close updater: StrictMode's second updater invocation
    // sees null and drops focus to <body>.
    restoreFocusRef.current = trigger;
    setAnnouncement("");
    setOpen({ client, envelope, json });
  }, []);

  return (
    <section className="panel api-panel awi-clientconfig-panel">
      <div className="api-panel-head awi-clientconfig-head">
        <h3 className="panel-title">{t("api.clientConfig.title")}</h3>
      </div>

      <ul className="awi-clientconfig-rows" aria-label={t("api.clientConfig.rowsLabel")}>
        {CLIENTS.map(client => (
          <ClientConfigRow
            key={client}
            client={client}
            apiBase={apiBase}
            onOpenDetails={openDetails}
            onCopy={(c, json) => { void copyJson(c, json, true); }}
            onDownload={downloadJson}
          />
        ))}
      </ul>

      <div className="awi-clientconfig-line">
        {/* Known without the catalog, so it survives every row failing. */}
        <span className="muted text-label">{t("api.baseUrl")}</span>
        <CopyableExample text={baseUrl} />
      </div>

      {open ? (
        <ClientConfigDialog
          client={open.client}
          envelope={open.envelope}
          json={open.json}
          hasKeys={hasKeys}
          announcement={announcement}
          onClose={closeDialog}
          onCopy={() => { void copyJson(open.client, open.json, false); }}
          onDownload={() => downloadJson(open.client, open.envelope, open.json)}
        />
      ) : (
        <div className="sr-only" aria-live="polite" aria-atomic="true">{announcement}</div>
      )}
    </section>
  );
}
