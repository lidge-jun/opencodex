import { useCallback, useEffect, useRef, useState } from "react";
import { CURSOR_SEEN_WINDOW_MS } from "../../../../src/integrations/client-contract";
import { useDataSurface } from "../../data-surface";
import { DataSurfaceSkeleton } from "../../components/data-surface";
import { StatusPill } from "../../components/shared/StatusPill";
import { formatTokens } from "../../format-tokens";
import { navigateHash } from "../../hash-routing";
import { useI18n, useT, type TKey } from "../../i18n/shared";
import { Notice } from "../../ui";
import { formatRelativeTime, relativeTimeLabelsFromT } from "../../provider-workspace/usage";
import { loadCursorIntegrationStatus, loadCursorLocalInstaller, type CursorIntegrationStatus, type CursorLocalInstaller } from "./cursor-api";

/**
 * The Cursor tab is a read-only companion, not a switch.
 *
 * Cursor Private Inference keeps its gateway settings in a SQLite database the running app
 * rewrites and its API key in the OS keychain, both out of bounds for this proxy. So the page
 * does the three things it can do honestly: say which Cursor builds are installed, hand the
 * user the two values Cursor's own form wants, and report whether a Cursor client has called
 * us since the proxy started. Everything shown is a GET of one status route, except the
 * installer lookup, which runs only when the user asks for it.
 */

function CopyValue({ value, label }: { value: string; label: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => { if (timer.current !== null) window.clearTimeout(timer.current); }, []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="cursor-gateway-row">
      <span className="cursor-gateway-label">{label}</span>
      <code className="cursor-gateway-value">{value}</code>
      <button type="button" className="btn btn-ghost btn-sm" onClick={() => void copy()} aria-label={`${t("integrations.cursor.copy")} ${label}`}>
        {t(copied ? "integrations.cursor.copied" : "integrations.cursor.copy")}
      </button>
      <span className="sr-only" role="status" aria-live="polite">
        {copied ? t("integrations.cursor.copied") : ""}
      </span>
    </div>
  );
}

function DetectionRow({ labelKey, installed, path, version }: { labelKey: TKey; installed: boolean; path: string | null; version: string | null }) {
  const t = useT();
  return (
    <div className="cursor-detect-row" data-installed={installed ? "true" : "false"}>
      <span className="cursor-detect-name">{t(labelKey)}</span>
      <StatusPill surface="legacy" tone={installed ? "ok" : "muted"}>
        {t(installed ? "integrations.cursor.detected" : "integrations.cursor.notFound")}
      </StatusPill>
      {installed && path && (
        <span className="cursor-detect-path muted">{version ? `${version} · ` : ""}{path}</span>
      )}
    </div>
  );
}

/**
 * The regular-only notice for #5679: instead of a dead end, offer to ask Cursor's cursor-local
 * update channel for the Private Inference installer. The lookup is a remote request made by the
 * hub, so it runs only when the user presses the button — never on page load or on the status
 * poll — and the page then renders the advertised link, or says honestly that none was found.
 * The installer URL itself is never fetched: the user follows the link.
 */
function CursorInstallerLookup({ apiBase }: { apiBase: string }) {
  const t = useT();
  const [state, setState] = useState<"idle" | "checking" | "done">("idle");
  const [hint, setHint] = useState<CursorLocalInstaller | null>(null);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const check = async () => {
    controller.current?.abort();
    const current = new AbortController();
    controller.current = current;
    setState("checking");
    const result = await loadCursorLocalInstaller(apiBase, current.signal);
    if (current.signal.aborted) return;
    setHint(result);
    setState("done");
  };
  if (state === "done" && hint?.available && hint.url !== null) {
    return (
      <span data-cursor-installer-hint>
        {t("integrations.cursor.installerIntro", { version: hint.version ?? t("integrations.cursor.unknownVersion") })}
        {" "}
        <a href={hint.url} target="_blank" rel="noreferrer" data-cursor-installer-url>{t("integrations.cursor.installerOpen")}</a>
        .
      </span>
    );
  }
  return (
    <>
      {state === "done" && <span data-cursor-installer-unavailable>{t("integrations.cursor.installerUnavailable")} </span>}
      <button type="button" className="btn btn-ghost btn-sm" onClick={() => void check()} disabled={state === "checking"} data-cursor-installer-check>
        {t(state === "checking" ? "integrations.cursor.installerChecking" : "integrations.cursor.installerCheck")}
      </button>
    </>
  );
}

export default function CursorIntegrationPage({ apiBase, active }: { apiBase: string; active: boolean }) {
  const { t, locale } = useI18n();
  // The clock is sampled when a payload arrives, never during render: the "seen within 24h"
  // badge and the relative time must agree with each other and stay stable across re-renders.
  const [sampledAt, setSampledAt] = useState(() => Date.now());
  const fetchStatus = useCallback(
    async (signal: AbortSignal) => {
      const payload = await loadCursorIntegrationStatus(apiBase, signal);
      // The overview paints a null read as "unknown"; the page has room to say why.
      if (!payload) throw new Error("cursor status unavailable");
      setSampledAt(Date.now());
      return payload;
    },
    [apiBase],
  );
  // Polls while the tab is open so "Refresh model list" in Cursor shows up here within seconds.
  const resource = useDataSurface<CursorIntegrationStatus>(
    `integration-cursor-page:${apiBase}`,
    [apiBase],
    fetchStatus,
    { isEmpty: () => false, enabled: active, pollMs: 15_000, pauseWhenHidden: true },
  );
  const status = resource.state.data ?? null;
  const labels = relativeTimeLabelsFromT(t);

  return (
    <section className="integration-native-page cursor-page" aria-labelledby="cursor-integration-title">
      <h3 id="cursor-integration-title">{t("integrations.cursor.title")}</h3>
      <p>{t("integrations.cursor.intro")}</p>

      {resource.state.showError && <Notice tone="err">{t("integrations.cursor.unavailable")}</Notice>}
      {!status && !resource.state.showError && <DataSurfaceSkeleton label={t("integrations.cursor.loading")} rows={4} />}

      {status && (
        <>
          <div className="cursor-card">
            <h4>{t("integrations.cursor.detection")}</h4>
            <DetectionRow labelKey="integrations.cursor.privateInference" installed={status.privateInference.installed} path={status.privateInference.path} version={status.privateInference.version} />
            <DetectionRow labelKey="integrations.cursor.regular" installed={status.regularCursor.installed} path={status.regularCursor.path} version={null} />
            {!status.privateInference.installed && (
              <Notice tone="warn">
                {t(status.regularCursor.installed ? "integrations.cursor.regularOnly" : "integrations.cursor.nothingFound")}
                {" "}
                <a href={status.guideUrl} target="_blank" rel="noreferrer" data-cursor-guide="notice">{t("integrations.cursor.guide")}</a>
                {status.regularCursor.installed && (
                  <>
                    {" "}
                    <span data-cursor-installer>
                      <CursorInstallerLookup apiBase={apiBase} />
                    </span>
                  </>
                )}
              </Notice>
            )}
          </div>

          <div className="cursor-card">
            <h4>{t("integrations.cursor.gateway")}</h4>
            <p className="muted">{t("integrations.cursor.gatewayHint")}</p>
            <CopyValue label={t("integrations.cursor.baseUrl")} value={status.gateway.baseUrl} />
            {status.gateway.apiKeyMode === "placeholder"
              ? <CopyValue label={t("integrations.cursor.apiKey")} value={status.gateway.placeholder} />
              : (
                <div className="cursor-gateway-row">
                  <span className="cursor-gateway-label">{t("integrations.cursor.apiKey")}</span>
                  <span className="cursor-gateway-value">{t("integrations.cursor.apiKeyCredential")}</span>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => navigateHash("integrations/keys")}>
                    {t("integrations.tab.keys")}
                  </button>
                </div>
              )}
          </div>

          <div className="cursor-card" data-seen={status.lastSeen ? "true" : "false"}>
            <h4>{t("integrations.cursor.connection")}</h4>
            {status.lastSeen
              ? (
                <p>
                  <StatusPill surface="legacy" tone={sampledAt - status.lastSeen.at < CURSOR_SEEN_WINDOW_MS ? "ok" : "muted"}>
                    {t("integrations.cursor.seen", { time: formatRelativeTime(status.lastSeen.at, labels, sampledAt), ua: status.lastSeen.userAgent })}
                  </StatusPill>
                </p>
              )
              : <p className="muted">{t("integrations.cursor.neverSeen")}</p>}
          </div>

          <div className="cursor-card">
            <h4>{t("integrations.cursor.models")}</h4>
            <p className="muted">
              {status.effortTable.source === "bundle"
                ? t("integrations.cursor.ladderFromBundle", {
                    version: status.effortTable.version ?? t("integrations.cursor.unknownVersion"),
                  })
                : t("integrations.cursor.ladderFromStatic")}
            </p>
            <table className="cursor-model-table">
              <thead>
                <tr>
                  <th>{t("integrations.cursor.colModel")}</th>
                  <th>{t("integrations.cursor.colReasoning")}</th>
                  <th>{t("integrations.cursor.colContext")}</th>
                </tr>
              </thead>
              <tbody>
                {status.models.map(model => (
                  <tr key={model.id}>
                    <td><code>{model.id}</code></td>
                    <td>
                      {model.reasoning
                        ? model.reasoning.join(" · ")
                        : (
                          <>
                            <span
                              role="note"
                              className="cursor-no-control"
                              title={t("integrations.cursor.noControlTitle")}
                              aria-label={t("integrations.cursor.noControlTitle")}
                            >
                              {t("integrations.cursor.noControl")}
                            </span>
                            {model.effortRows.length > 0
                              ? (
                                <span className="cursor-effort-rows">
                                  {t(
                                    model.effortRows.length === 1
                                      ? "integrations.cursor.effortRowsOne"
                                      : "integrations.cursor.effortRowsMany",
                                    { n: model.effortRows.length },
                                  )}
                                </span>
                              )
                              : <span className="cursor-effort-rows muted">{t("integrations.cursor.effortRowsOff")}</span>}
                          </>
                        )}
                    </td>
                    <td>{model.context ? `${formatTokens(model.context.defaultWindow, locale)} · ${formatTokens(model.context.longWindow, locale)}` : t("integrations.cursor.singleWindow")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {status.models.some(model => model.tableLess) && (
              <p className="muted" data-cursor-tableless-hint>{t("integrations.cursor.tableLessHint")}</p>
            )}
          </div>

          <p>
            <a href={status.guideUrl} target="_blank" rel="noreferrer">{t("integrations.cursor.guide")}</a>
          </p>
        </>
      )}
    </section>
  );
}
