import { useCallback } from "react";
import ClientMark from "../../components/ClientMark";
import { INTEGRATION_MARKS } from "../../components/integration-marks";
import { useDataSurface } from "../../data-surface";
import { navigateHash } from "../../hash-routing";
import { useT, type TKey } from "../../i18n/shared";
import { loadGatewayClientOverview, type GatewayClientId, type GatewayClientState } from "./gateway-clients-api";

const clients: readonly { id: GatewayClientId; label: TKey }[] = [
  { id: "antigravity", label: "gatewayClients.overviewDesktop" },
  { id: "agy", label: "gatewayClients.overviewCli" },
];
const badges: Record<GatewayClientState, { key: TKey; visual: "current" | "absent" | "stale" }> = {
  connected: { key: "gatewayClients.connected", visual: "current" },
  disconnected: { key: "gatewayClients.notConnected", visual: "absent" },
  drifted: { key: "integrations.state.stale", visual: "stale" },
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
    <section aria-labelledby="gateway-client-overview-title">
      <div className="connect-catalog-head">
        <h3 id="gateway-client-overview-title">{t("gatewayClients.overviewTitle")}</h3>
      </div>
      <p className="page-sub">{t("gatewayClients.overviewHint")}</p>
      <ul className="integration-cards">
        {clients.map(({ id, label }) => {
          // On error, keep the navigation available but do not assert a stale connection state.
          const status = !view.showError && !view.refreshing ? view.data?.[id] : undefined;
          const badge = status
            ? status.overridden
              ? { key: "gatewayClients.overviewOverride" as const, visual: "stale" }
              : badges[status.state]
            : { key: (view.showSkeleton || view.refreshing) ? "common.loading" as const : "gatewayClients.overviewUnknown" as const, visual: "unknown" };
          return (
            <li className="integration-card" key={id} data-tone={badge.visual === "stale" ? "attention" : undefined}>
              <div className="integration-card-head">
                <ClientMark src={INTEGRATION_MARKS.antigravity ?? null} label={t(label)} size={20} />
                <h4>
                  <button type="button" className="integration-card-link" onClick={openAntigravitySetup}>
                    {t(label)}
                  </button>
                </h4>
              </div>
              {id === "antigravity" && <p className="integration-meta">{t("gatewayClients.noteAgyFollowsApp")}</p>}
              <div className="integration-card-actions">
                <span className="badge" data-integration-state={badge.visual}>{t(badge.key)}</span>
                <button type="button" className="btn btn-ghost btn-sm" onClick={openAntigravitySetup} tabIndex={-1}>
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
