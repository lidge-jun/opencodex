import { useCallback } from "react";
import type { GatewayClientId } from "../../../../src/integrations/client-contract";
import type { UnifiedIntegrationState } from "../../../../src/integrations/unified-state";
import ClientMark from "../../components/ClientMark";
import { INTEGRATION_MARKS } from "../../components/integration-marks";
import { StatusPill, type StatusPillTone } from "../../components/shared/StatusPill";
import { useDataSurface } from "../../data-surface";
import { navigateHash } from "../../hash-routing";
import { useT, type TKey } from "../../i18n/translation-context";
import { loadGatewayClientOverview } from "./gateway-clients-api";

const clients: readonly { id: GatewayClientId; label: TKey }[] = [
  { id: "antigravity", label: "gatewayClients.overviewDesktop" },
  { id: "agy", label: "gatewayClients.overviewCli" },
];
const GATEWAY_BADGE_TONE: Record<UnifiedIntegrationState, { key: TKey; visual: "current" | "absent" | "stale"; tone: StatusPillTone }> = {
  on: { key: "gatewayClients.connected", visual: "current", tone: "ok" },
  off: { key: "gatewayClients.notConnected", visual: "absent", tone: "muted" },
  modified: { key: "integrations.state.modified", visual: "stale", tone: "warn" },
  conflict: { key: "integrations.state.conflict", visual: "stale", tone: "warn" },
  recovering: { key: "integrations.state.recovering", visual: "stale", tone: "warn" },
  unavailable: { key: "integrations.state.unavailable", visual: "absent", tone: "muted" },
};
const openAntigravitySetup = () => { navigateHash("integrations/antigravity"); };

/** A read-only catalog. Gateway states are not installation counts or bulk file operations. */
export default function GatewayClientsOverview({ apiBase, active }: { apiBase: string; active: boolean }) {
  const t = useT();
  const fetchStatuses = useCallback((signal: AbortSignal) => loadGatewayClientOverview(apiBase, signal), [apiBase]);
  const resource = useDataSurface(
    `integration-gateway-overview:${apiBase}`, [apiBase], fetchStatuses, { enabled: active, isEmpty: () => false },
  );
  const view = resource.state;
  return (
    <section className="gateway-clients-overview" aria-labelledby="gateway-client-overview-title">
      <div className="connect-catalog-head">
        <h3 id="gateway-client-overview-title">{t("gatewayClients.overviewTitle")}</h3>
      </div>
      <p className="page-sub">{t("gatewayClients.overviewHint")}</p>
      <ul className="integration-cards">
        {clients.map(({ id, label }) => {
          // On error, keep the navigation available but do not assert a stale connection state.
          const status = !view.showError ? view.data?.[id] : undefined;
          const badge = status
            ? status.state === "recovering" || status.state === "unavailable"
              ? GATEWAY_BADGE_TONE[status.state]
              : status.overridden
              ? { key: "gatewayClients.overviewOverride" as const, visual: "stale", tone: "warn" as StatusPillTone }
              : GATEWAY_BADGE_TONE[status.state]
            : {
              key: view.showSkeleton ? "common.loading" as const : "gatewayClients.overviewUnknown" as const,
              visual: "unknown",
              tone: "muted" as StatusPillTone,
            };
          return (
            <li className="integration-card" key={id} data-tone={badge.visual === "stale" ? "attention" : undefined}>
              <div className="integration-card-head">
                <ClientMark src={INTEGRATION_MARKS.antigravity ?? null} label={t(label)} size={20} />
                <h4>
                  <button type="button" className="integration-card-link" onClick={openAntigravitySetup}>
                    {t(label)}
                  </button>
                </h4>
                <StatusPill surface="legacy" tone={badge.tone} dataState={badge.visual}>{t(badge.key)}</StatusPill>
              </div>
              {id === "antigravity" && <p className="integration-meta">{t("gatewayClients.noteAgyFollowsApp")}</p>}
              <div className="integration-card-actions">
                <button type="button" className="btn btn-ghost btn-sm" onClick={openAntigravitySetup} tabIndex={-1} aria-hidden="true">
                  {t("integrations.action.settings")}
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
